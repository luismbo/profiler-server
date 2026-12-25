/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Pool, PoolClient } from 'pg';

import { getPool } from './database';

export type Actor = Readonly<{ id: string; username: string }>;

// This is who deletes expired profiles.
export const SYSTEM_ACTOR: Actor = { id: '', username: 'system' };

export type AuditAction =
  // These two move a profile to the trash.
  | 'profile.delete'
  | 'profile.expire'
  | 'profile.restore'
  // It was deleted for good.
  | 'profile.purge'
  // An administrator opened the profile of somebody else.
  | 'profile.open'
  | 'user.block'
  | 'user.unblock'
  | 'user.quota'
  | 'user.transfer'
  | 'group.update'
  | 'group.remove'
  | 'settings.update'
  | 'token.create'
  | 'token.revoke';

export async function logAction(
  client: Pool | PoolClient,
  actor: Actor,
  action: AuditAction,
  details: Record<string, unknown>
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (actor_id, actor_username, action, details)
     VALUES ($1, $2, $3, $4)`,
    [actor.id, actor.username, action, JSON.stringify(details)]
  );
}

export async function listAuditLog(limit: number, offset: number) {
  const [count, list] = await Promise.all([
    getPool().query('SELECT count(*) AS count FROM audit_log'),
    getPool().query(
      `SELECT created_at AS "createdAt", actor_username AS actor, action, details
       FROM audit_log ORDER BY id DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    ),
  ]);
  return { total: Number(count.rows[0].count), items: list.rows };
}
