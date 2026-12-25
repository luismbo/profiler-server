/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { config } from '../config';
import { NotFoundError } from '../utils/errors';
import { getPool, withTransaction } from './database';
import { Actor, logAction } from './audit';
import { QUOTA_MB_EXPRESSION, quotaMbToBytes } from './settings';
import type { PageOptions } from './params';

// The keys are the values accepted by the API.
export const USER_SORTS = {
  name: 'lower(username)',
  profiles: 'profile_count',
  size: 'used_bytes',
  seen: 'last_seen_at',
};
export type UserSort = keyof typeof USER_SORTS;

export async function listUsers(options: PageOptions<UserSort>) {
  const { search, sort, descending, limit, offset } = options;
  const where = `($1 = '' OR
    strpos(lower(concat_ws(' ', username, email, array_to_string(groups, ' '))), lower($1)) > 0)`;
  const [count, list] = await Promise.all([
    getPool().query(`SELECT count(*) AS count FROM users WHERE ${where}`, [
      search,
    ]),
    getPool().query(
      `SELECT u.*, ${QUOTA_MB_EXPRESSION} AS effective_quota_mb,
         usage.profile_count, usage.used_bytes
       FROM users u CROSS JOIN settings s CROSS JOIN LATERAL (
         SELECT count(*) FILTER (WHERE deleted_at IS NULL) AS profile_count,
           coalesce(sum(size_bytes), 0) AS used_bytes
         FROM profiles WHERE owner_id = u.id
       ) usage
       WHERE ${where}
       ORDER BY ${USER_SORTS[sort]} ${descending ? 'DESC' : 'ASC'}, u.id
       LIMIT $2 OFFSET $3`,
      [search, limit, offset]
    ),
  ]);
  return {
    total: Number(count.rows[0].count),
    items: list.rows.map((row) => ({
      id: row.id,
      username: row.username,
      email: row.email,
      groups: row.groups,
      isAdmin: row.groups.some((g: string) => config.adminGroups.includes(g)),
      isBlocked: row.is_blocked,
      lastSeenAt: row.last_seen_at,
      profileCount: Number(row.profile_count),
      usedBytes: Number(row.used_bytes),
      // The quota set for this user in particular, or null.
      quotaMb: row.quota_mb,
      quotaBytes: quotaMbToBytes(row.effective_quota_mb),
    })),
  };
}

export async function setUserBlocked(
  id: string,
  isBlocked: boolean,
  actor: Actor
): Promise<void> {
  await withTransaction(async (client) => {
    const { rows } = await client.query(
      'UPDATE users SET is_blocked = $2 WHERE id = $1 RETURNING username',
      [id, isBlocked]
    );
    if (!rows.length) {
      throw new NotFoundError('This user does not exist.');
    }
    await logAction(client, actor, isBlocked ? 'user.block' : 'user.unblock', {
      id,
      username: rows[0].username,
    });
  });
}

export async function setUserQuota(
  id: string,
  quotaMb: number | null,
  actor: Actor
): Promise<void> {
  await withTransaction(async (client) => {
    const { rows } = await client.query(
      'UPDATE users SET quota_mb = $2 WHERE id = $1 RETURNING username',
      [id, quotaMb]
    );
    if (!rows.length) {
      throw new NotFoundError('This user does not exist.');
    }
    await logAction(client, actor, 'user.quota', {
      id,
      username: rows[0].username,
      quotaMb,
    });
  });
}

/**
 * Gives all the profiles of a user to another one, whatever their quota is. The
 * ones in the trash stay there.
 */
export async function transferProfiles(
  fromId: string,
  toId: string,
  actor: Actor
): Promise<number> {
  return withTransaction(async (client) => {
    // This also makes uploads in progress wait, in a consistent order.
    const { rows } = await client.query(
      'SELECT id, username FROM users WHERE id IN ($1, $2) ORDER BY id FOR UPDATE',
      [fromId, toId]
    );
    const from = rows.find(({ id }) => id === fromId);
    const to = rows.find(({ id }) => id === toId);
    if (!from || !to) {
      throw new NotFoundError('This user does not exist.');
    }
    const { rowCount } = await client.query(
      'UPDATE profiles SET owner_id = $2 WHERE owner_id = $1 AND deleted_at IS NULL',
      [fromId, toId]
    );
    const count = rowCount ?? 0;
    await logAction(client, actor, 'user.transfer', {
      from: from.username,
      to: to.username,
      count,
    });
    return count;
  });
}
