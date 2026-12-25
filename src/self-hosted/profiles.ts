/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { config } from '../config';
import { QuotaExceededError } from '../utils/errors';
import { getPool } from './database';
import type { User } from './auth';

// Several requests from the same user in this interval count as one view.
const VIEW_INTERVAL = '30 minutes';

export type NewProfile = Readonly<{
  token: string;
  ownerId: string;
  name: string | null;
  product: string | null;
  sizeBytes: number;
}>;

/**
 * Returns the space a user can take in bytes, or null if it's unlimited.
 */
function getQuotaBytes(): number | null {
  return config.defaultQuotaMb ? config.defaultQuotaMb * 1024 * 1024 : null;
}

/**
 * Adds a profile that has already been stored. This throws if it doesn't fit in
 * the owner's quota, in which case the caller has to delete its file.
 */
export async function insertProfile(profile: NewProfile): Promise<void> {
  const quotaBytes = getQuotaBytes();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    // Simultaneous uploads from the same user wait for each other here, so that
    // each one takes the previous ones into account.
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [
      profile.ownerId,
    ]);
    const { rows } = await client.query(
      `INSERT INTO profiles (token, owner_id, name, product, size_bytes)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING size_bytes + (
         SELECT coalesce(sum(size_bytes), 0) FROM profiles WHERE owner_id = $2
       ) AS used_bytes`,
      [
        profile.token,
        profile.ownerId,
        profile.name,
        profile.product,
        profile.sizeBytes,
      ]
    );
    if (quotaBytes !== null && Number(rows[0].used_bytes) > quotaBytes) {
      throw new QuotaExceededError(
        'This profile does not fit in your storage quota.'
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export type Usage = Readonly<{
  profileCount: number;
  usedBytes: number;
  quotaBytes: number | null;
}>;

export async function getUsage(userId: string): Promise<Usage> {
  const { rows } = await getPool().query(
    `SELECT count(*) AS count, coalesce(sum(size_bytes), 0) AS used_bytes
     FROM profiles WHERE owner_id = $1`,
    [userId]
  );
  return {
    profileCount: Number(rows[0].count),
    usedBytes: Number(rows[0].used_bytes),
    quotaBytes: getQuotaBytes(),
  };
}

// The keys are the values accepted by the API.
const SORT_EXPRESSIONS = {
  created: 'created_at',
  size: 'size_bytes',
  views: 'view_count',
  viewed: 'last_viewed_at',
  name: 'lower(name)',
};
export type ProfileSort = keyof typeof SORT_EXPRESSIONS;

export function isProfileSort(value: string): value is ProfileSort {
  return Object.hasOwn(SORT_EXPRESSIONS, value);
}

export type ProfileListOptions = Readonly<{
  ownerId: string;
  search: string;
  sort: ProfileSort;
  descending: boolean;
  limit: number;
  offset: number;
}>;

export type ListedProfile = Readonly<{
  token: string;
  name: string | null;
  product: string | null;
  sizeBytes: number;
  createdAt: Date;
  viewCount: number;
  lastViewedAt: Date | null;
}>;

export async function listProfiles(
  options: ProfileListOptions
): Promise<{ total: number; profiles: ListedProfile[] }> {
  const { ownerId, search, sort, descending, limit, offset } = options;
  const where = `owner_id = $1 AND
    ($2 = '' OR strpos(lower(concat_ws(' ', name, product)), lower($2)) > 0)`;
  const [count, list] = await Promise.all([
    getPool().query(`SELECT count(*) AS count FROM profiles WHERE ${where}`, [
      ownerId,
      search,
    ]),
    getPool().query(
      `SELECT * FROM profiles WHERE ${where}
       ORDER BY ${SORT_EXPRESSIONS[sort]} ${descending ? 'DESC' : 'ASC'}
         NULLS LAST, token
       LIMIT $3 OFFSET $4`,
      [ownerId, search, limit, offset]
    ),
  ]);
  return {
    total: Number(count.rows[0].count),
    profiles: list.rows.map((row) => ({
      token: row.token,
      name: row.name,
      product: row.product,
      sizeBytes: Number(row.size_bytes),
      createdAt: row.created_at,
      viewCount: row.view_count,
      lastViewedAt: row.last_viewed_at,
    })),
  };
}

export async function getProfileOwnerId(token: string): Promise<string | null> {
  const { rows } = await getPool().query(
    'SELECT owner_id FROM profiles WHERE token = $1',
    [token]
  );
  return rows.length ? rows[0].owner_id : null;
}

export async function recordView(token: string, userId: string): Promise<void> {
  await getPool().query(
    `WITH counted AS (
       INSERT INTO profile_views AS v (profile_token, user_id) VALUES ($1, $2)
       ON CONFLICT (profile_token, user_id) DO UPDATE SET last_counted_at = now()
         WHERE v.last_counted_at < now() - $3::interval
       RETURNING 1
     )
     UPDATE profiles
     SET last_viewed_at = now(),
         view_count = view_count + (SELECT count(*) FROM counted)
     WHERE token = $1`,
    [token, userId, VIEW_INTERVAL]
  );
}

/**
 * Deletes the profile's row and logs the deletion. The caller is responsible for
 * deleting its file.
 */
export async function deleteProfileRow(
  token: string,
  actor: User
): Promise<void> {
  await getPool().query(
    `WITH deleted AS (
       DELETE FROM profiles WHERE token = $1
       RETURNING token, owner_id, name, size_bytes
     )
     INSERT INTO audit_log (actor_id, actor_username, action, details)
     SELECT $2, $3, 'profile.delete', to_jsonb(deleted) FROM deleted`,
    [token, actor.id, actor.username]
  );
}
