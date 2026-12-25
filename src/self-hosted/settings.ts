/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getPool, withTransaction } from './database';
import { Actor, logAction } from './audit';
import { NotFoundError } from '../utils/errors';

export type Settings = Readonly<{
  defaultQuotaMb: number;
  expiryDays: number;
}>;

export type AllowedGroup = Readonly<{
  name: string;
  quotaMb: number | null;
}>;

// The quota of the user in the table alias `u`, given the settings in `s`. It's
// the one set for this user if any, or the largest of their groups' quotas.
export const QUOTA_MB_EXPRESSION = `
  coalesce(
    u.quota_mb,
    (
      SELECT CASE
        WHEN bool_or(coalesce(g.quota_mb, s.default_quota_mb) = 0) THEN 0
        ELSE max(coalesce(g.quota_mb, s.default_quota_mb))
      END
      FROM allowed_groups g WHERE g.name = ANY (u.groups)
    ),
    s.default_quota_mb
  )`;

export function quotaMbToBytes(quotaMb: number): number | null {
  return quotaMb === 0 ? null : quotaMb * 1024 * 1024;
}

export async function getSettings(): Promise<Settings> {
  const { rows } = await getPool().query(
    `SELECT default_quota_mb AS "defaultQuotaMb", expiry_days AS "expiryDays"
     FROM settings`
  );
  return rows[0];
}

export async function updateSettings(
  settings: Settings,
  actor: Actor
): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(
      'UPDATE settings SET default_quota_mb = $1, expiry_days = $2',
      [settings.defaultQuotaMb, settings.expiryDays]
    );
    await logAction(client, actor, 'settings.update', settings);
  });
}

export async function isAnyGroupAllowed(
  groups: ReadonlyArray<string>
): Promise<boolean> {
  const { rows } = await getPool().query(
    'SELECT EXISTS (SELECT 1 FROM allowed_groups WHERE name = ANY ($1)) AS allowed',
    [groups]
  );
  return rows[0].allowed;
}

export async function listAllowedGroups(): Promise<AllowedGroup[]> {
  const { rows } = await getPool().query(
    'SELECT name, quota_mb AS "quotaMb" FROM allowed_groups ORDER BY name'
  );
  return rows;
}

export async function setAllowedGroup(
  group: AllowedGroup,
  actor: Actor
): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO allowed_groups (name, quota_mb) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET quota_mb = excluded.quota_mb`,
      [group.name, group.quotaMb]
    );
    await logAction(client, actor, 'group.update', group);
  });
}

export async function removeAllowedGroup(
  name: string,
  actor: Actor
): Promise<void> {
  await withTransaction(async (client) => {
    const { rowCount } = await client.query(
      'DELETE FROM allowed_groups WHERE name = $1',
      [name]
    );
    if (!rowCount) {
      throw new NotFoundError('This group was not allowed.');
    }
    await logAction(client, actor, 'group.remove', { name });
  });
}
