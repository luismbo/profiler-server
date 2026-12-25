/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { config } from '../config';
import { NotFoundError, QuotaExceededError } from '../utils/errors';
import { Actor, AuditAction, logAction } from './audit';
import { getPool, withTransaction } from './database';
import { FilesystemStorage } from './filesystem-storage';
import { QUOTA_MB_EXPRESSION, quotaMbToBytes } from './settings';
import type { PageOptions } from './params';

// Several requests from the same user in this interval count as one view.
const VIEW_INTERVAL = '30 minutes';

// How long profiles stay in the trash.
export const TRASH_DAYS = 7;

// When the profile in the table alias `p` expires given the settings in `s`, or
// NULL if it doesn't. This doesn't matter for profiles in the trash.
const EXPIRES_AT_EXPRESSION = `
  CASE WHEN NOT p.is_kept AND s.expiry_days > 0 THEN
    greatest(p.created_at, p.last_viewed_at, p.restored_at) + make_interval(days => s.expiry_days)
  END`;

export type NewProfile = Readonly<{
  token: string;
  ownerId: string;
  name: string | null;
  product: string | null;
  sizeBytes: number;
}>;

/**
 * Adds a profile that has already been stored. This throws if it doesn't fit in
 * the owner's quota, in which case the caller has to delete its file.
 */
export async function insertProfile(profile: NewProfile): Promise<void> {
  await withTransaction(async (client) => {
    // Simultaneous uploads from the same user wait for each other here, so that
    // each one takes the previous ones into account.
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [
      profile.ownerId,
    ]);
    await client.query(
      `INSERT INTO profiles (token, owner_id, name, product, size_bytes)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        profile.token,
        profile.ownerId,
        profile.name,
        profile.product,
        profile.sizeBytes,
      ]
    );
    const { rows } = await client.query(
      `SELECT ${QUOTA_MB_EXPRESSION} AS quota_mb,
         (SELECT sum(size_bytes) FROM profiles WHERE owner_id = u.id) AS used_bytes
       FROM users u CROSS JOIN settings s WHERE u.id = $1`,
      [profile.ownerId]
    );
    const quotaBytes = quotaMbToBytes(rows[0].quota_mb);
    if (quotaBytes !== null && Number(rows[0].used_bytes) > quotaBytes) {
      throw new QuotaExceededError(
        'This profile does not fit in your storage quota.'
      );
    }
  });
}

export type Usage = Readonly<{
  profileCount: number;
  // This includes the trash.
  usedBytes: number;
  trashCount: number;
  trashBytes: number;
  quotaBytes: number | null;
}>;

const USAGE_COLUMNS = `
  count(*) FILTER (WHERE deleted_at IS NULL) AS profile_count,
  count(*) FILTER (WHERE deleted_at IS NOT NULL) AS trash_count,
  coalesce(sum(size_bytes), 0) AS used_bytes,
  coalesce(sum(size_bytes) FILTER (WHERE deleted_at IS NOT NULL), 0) AS trash_bytes`;

function parseUsage(row: Record<string, string>) {
  return {
    profileCount: Number(row.profile_count),
    usedBytes: Number(row.used_bytes),
    trashCount: Number(row.trash_count),
    trashBytes: Number(row.trash_bytes),
  };
}

export async function getUsage(userId: string): Promise<Usage> {
  const { rows } = await getPool().query(
    `SELECT ${QUOTA_MB_EXPRESSION} AS quota_mb, usage.*
     FROM users u CROSS JOIN settings s CROSS JOIN (
       SELECT ${USAGE_COLUMNS} FROM profiles WHERE owner_id = $1
     ) usage
     WHERE u.id = $1`,
    [userId]
  );
  return {
    ...parseUsage(rows[0]),
    quotaBytes: quotaMbToBytes(rows[0].quota_mb),
  };
}

export async function getTotalUsage() {
  const { rows } = await getPool().query(
    `SELECT (SELECT count(*) FROM users) AS user_count,
       ${USAGE_COLUMNS} FROM profiles`
  );
  return {
    userCount: Number(rows[0].user_count),
    ...parseUsage(rows[0]),
  };
}

// The keys are the values accepted by the API.
export const PROFILE_SORTS = {
  created: 'p.created_at',
  size: 'p.size_bytes',
  views: 'p.view_count',
  viewed: 'p.last_viewed_at',
  expires: 'expires_at',
  deleted: 'p.deleted_at',
  name: 'lower(p.name)',
  owner: 'lower(u.username)',
};
export type ProfileSort = keyof typeof PROFILE_SORTS;

/**
 * Lists the profiles of a user, or of everybody when ownerId is null. This is
 * either the ones in the trash or the other ones.
 */
export async function listProfiles(
  ownerId: string | null,
  options: PageOptions<ProfileSort>,
  { isTrash }: { isTrash: boolean }
) {
  const { search, sort, descending, limit, offset } = options;
  const from = `
    FROM profiles p JOIN users u ON u.id = p.owner_id CROSS JOIN settings s
    WHERE p.deleted_at IS ${isTrash ? 'NOT NULL' : 'NULL'}
      AND ($1::text IS NULL OR p.owner_id = $1) AND ($2 = '' OR
      strpos(lower(concat_ws(' ', p.name, p.product)), lower($2)) > 0)`;
  const [count, list] = await Promise.all([
    getPool().query(`SELECT count(*) AS count ${from}`, [ownerId, search]),
    getPool().query(
      `SELECT p.*, u.username, ${EXPIRES_AT_EXPRESSION} AS expires_at,
         p.deleted_at + make_interval(days => ${TRASH_DAYS}) AS purged_at ${from}
       ORDER BY ${PROFILE_SORTS[sort]} ${descending ? 'DESC' : 'ASC'}
         NULLS LAST, p.token
       LIMIT $3 OFFSET $4`,
      [ownerId, search, limit, offset]
    ),
  ]);
  return {
    total: Number(count.rows[0].count),
    items: list.rows.map((row) => ({
      token: row.token,
      owner: row.username,
      name: row.name,
      product: row.product,
      sizeBytes: Number(row.size_bytes),
      createdAt: row.created_at,
      viewCount: row.view_count,
      lastViewedAt: row.last_viewed_at,
      isKept: row.is_kept,
      expiresAt: row.expires_at,
      deletedAt: row.deleted_at,
      // When it will be deleted for good.
      purgedAt: row.purged_at,
    })),
  };
}

/**
 * Returns null if there's no such profile, or if it's in the trash. With isTrash
 * it's the other way around: only the trash is considered.
 */
export async function getProfileOwnerId(
  token: string,
  { isTrash } = { isTrash: false }
): Promise<string | null> {
  const { rows } = await getPool().query(
    `SELECT owner_id FROM profiles
     WHERE token = $1 AND (deleted_at IS NOT NULL) = $2`,
    [token, isTrash]
  );
  return rows.length ? rows[0].owner_id : null;
}

/**
 * Returns whether this counted as a new view.
 */
export async function recordView(
  token: string,
  userId: string
): Promise<boolean> {
  const { rows } = await getPool().query(
    `WITH counted AS (
       INSERT INTO profile_views AS v (profile_token, user_id) VALUES ($1, $2)
       ON CONFLICT (profile_token, user_id) DO UPDATE SET last_counted_at = now()
         WHERE v.last_counted_at < now() - $3::interval
       RETURNING 1
     )
     UPDATE profiles
     SET last_viewed_at = now(),
         view_count = view_count + (SELECT count(*) FROM counted)
     WHERE token = $1
     RETURNING (SELECT count(*) FROM counted) AS counted`,
    [token, userId, VIEW_INTERVAL]
  );
  return rows.length > 0 && Number(rows[0].counted) > 0;
}

export async function setProfileKept(
  token: string,
  isKept: boolean
): Promise<void> {
  await getPool().query('UPDATE profiles SET is_kept = $2 WHERE token = $1', [
    token,
    isKept,
  ]);
}

function getAuditDetails(row: {
  token: string;
  name: string | null;
  owner: string;
  size_bytes: string;
}) {
  const { token, name, owner, size_bytes } = row;
  return { token, name, owner, sizeBytes: Number(size_bytes) };
}

/**
 * Moves a profile to the trash. Returns false if there's no such profile, or if
 * it isn't expired and `action` is 'profile.expire'.
 */
export async function trashProfile(
  token: string,
  actor: Actor,
  action: AuditAction & ('profile.delete' | 'profile.expire')
): Promise<boolean> {
  return withTransaction(async (client) => {
    // Checking the expiry again matters: the profile may just have been viewed.
    const { rows } = await client.query(
      `UPDATE profiles p SET deleted_at = now() FROM users u, settings s
       WHERE p.token = $1 AND u.id = p.owner_id AND p.deleted_at IS NULL
         AND ($2 OR ${EXPIRES_AT_EXPRESSION} < now())
       RETURNING p.token, p.name, p.size_bytes, u.username AS owner`,
      [token, action === 'profile.delete']
    );
    if (!rows.length) {
      return false;
    }
    await logAction(client, actor, action, getAuditDetails(rows[0]));
    return true;
  });
}

/**
 * Moves a profile out of the trash. Returns false if it isn't there.
 */
export async function restoreProfile(
  token: string,
  actor: Actor
): Promise<boolean> {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE profiles p SET deleted_at = NULL, restored_at = now()
       FROM users u
       WHERE p.token = $1 AND u.id = p.owner_id AND p.deleted_at IS NOT NULL
       RETURNING p.token, p.name, p.size_bytes, u.username AS owner`,
      [token]
    );
    if (!rows.length) {
      return false;
    }
    await logAction(client, actor, 'profile.restore', getAuditDetails(rows[0]));
    return true;
  });
}

/**
 * Deletes a profile of the trash and its file for good. Returns false if it
 * isn't in the trash.
 */
export async function purgeProfile(
  token: string,
  actor: Actor
): Promise<boolean> {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `DELETE FROM profiles p USING users u
       WHERE p.token = $1 AND u.id = p.owner_id AND p.deleted_at IS NOT NULL
       RETURNING p.token, p.name, p.size_bytes, u.username AS owner`,
      [token]
    );
    if (!rows.length) {
      return false;
    }
    await logAction(client, actor, 'profile.purge', getAuditDetails(rows[0]));
    // If this fails the row stays, otherwise the file would be forgotten and
    // take space forever.
    await new FilesystemStorage(config.storagePath).deleteFile(token);
    return true;
  });
}

/**
 * Empties the trash of a user, or of everybody when ownerId is null.
 */
export async function emptyTrash(
  ownerId: string | null,
  actor: Actor
): Promise<number> {
  const { rows } = await getPool().query(
    `SELECT token FROM profiles
     WHERE deleted_at IS NOT NULL AND ($1::text IS NULL OR owner_id = $1)`,
    [ownerId]
  );
  let count = 0;
  for (const { token } of rows) {
    if (await purgeProfile(token, actor)) {
      count++;
    }
  }
  return count;
}

export async function trashProfilesOfUser(
  userId: string,
  actor: Actor
): Promise<number> {
  const user = await getPool().query('SELECT 1 FROM users WHERE id = $1', [
    userId,
  ]);
  if (!user.rowCount) {
    throw new NotFoundError('This user does not exist.');
  }
  const { rows } = await getPool().query(
    'SELECT token FROM profiles WHERE owner_id = $1 AND deleted_at IS NULL',
    [userId]
  );
  let count = 0;
  for (const { token } of rows) {
    if (await trashProfile(token, actor, 'profile.delete')) {
      count++;
    }
  }
  return count;
}

/**
 * Counts the profiles that would be deleted if profiles expired after the given
 * number of days.
 */
export async function countExpiredProfiles(expiryDays: number) {
  const { rows } = await getPool().query(
    `SELECT count(*) AS count, coalesce(sum(size_bytes), 0) AS size_bytes
     FROM profiles p CROSS JOIN (SELECT $1::integer AS expiry_days) s
     WHERE p.deleted_at IS NULL AND ${EXPIRES_AT_EXPRESSION} < now()`,
    [expiryDays]
  );
  return {
    profileCount: Number(rows[0].count),
    sizeBytes: Number(rows[0].size_bytes),
  };
}

export async function getExpiredTokens(): Promise<string[]> {
  const { rows } = await getPool().query(
    `SELECT p.token FROM profiles p CROSS JOIN settings s
     WHERE p.deleted_at IS NULL AND ${EXPIRES_AT_EXPRESSION} < now()`
  );
  return rows.map(({ token }) => token);
}

/**
 * Returns the profiles that have been in the trash for long enough.
 */
export async function getPurgeableTokens(): Promise<string[]> {
  const { rows } = await getPool().query(
    `SELECT token FROM profiles
     WHERE deleted_at < now() - make_interval(days => $1)`,
    [TRASH_DAYS]
  );
  return rows.map(({ token }) => token);
}
