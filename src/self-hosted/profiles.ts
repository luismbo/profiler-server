/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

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

export async function insertProfile(profile: NewProfile): Promise<void> {
  await getPool().query(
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
