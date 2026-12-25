/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The database holds everything we know about users and profiles, except the
// profile data itself.

import { Pool, PoolClient } from 'pg';

import { config } from '../config';
import { getLogger } from '../log';

// Migrations run in order, once each. Never change one that has been deployed,
// add a new one instead.
const MIGRATIONS: ReadonlyArray<string> = [
  `
  CREATE TABLE users (
    -- The stable identifier given by the identity provider.
    id text PRIMARY KEY,
    username text NOT NULL,
    email text NOT NULL,
    -- The LDAP groups seen in the last request.
    groups text[] NOT NULL,
    is_blocked boolean NOT NULL DEFAULT false,
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE profiles (
    token text PRIMARY KEY,
    owner_id text NOT NULL REFERENCES users (id),
    name text,
    product text,
    -- The compressed size.
    size_bytes bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    view_count integer NOT NULL DEFAULT 0,
    last_viewed_at timestamptz
  );
  CREATE INDEX profiles_owner_id ON profiles (owner_id);

  CREATE TABLE profile_views (
    profile_token text NOT NULL REFERENCES profiles (token) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users (id),
    last_counted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (profile_token, user_id)
  );

  -- There are no foreign keys here, as entries outlive what they refer to.
  CREATE TABLE audit_log (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    actor_id text NOT NULL,
    actor_username text NOT NULL,
    action text NOT NULL,
    details jsonb NOT NULL
  );
  `,
  `
  -- This has a single row. All the quotas are in MiB, and 0 means unlimited.
  CREATE TABLE settings (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    default_quota_mb integer NOT NULL,
    -- Profiles that nobody viewed for this long are deleted. 0 means never.
    expiry_days integer NOT NULL
  );

  CREATE TABLE allowed_groups (
    name text PRIMARY KEY,
    -- NULL means the default quota.
    quota_mb integer
  );

  -- NULL means the quota of the user's groups.
  ALTER TABLE users ADD COLUMN quota_mb integer;

  -- Kept profiles don't expire.
  ALTER TABLE profiles ADD COLUMN is_kept boolean NOT NULL DEFAULT false;
  `,
  `
  CREATE TABLE access_tokens (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id text NOT NULL REFERENCES users (id),
    name text NOT NULL,
    -- The token itself isn't stored.
    hash bytea NOT NULL UNIQUE,
    scope text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    last_used_at timestamptz
  );
  CREATE INDEX access_tokens_user_id ON access_tokens (user_id);
  `,
  `
  -- When the profile was moved to the trash, or NULL if it's not there.
  ALTER TABLE profiles ADD COLUMN deleted_at timestamptz;
  -- The last time it was moved out of the trash, which delays its expiry.
  ALTER TABLE profiles ADD COLUMN restored_at timestamptz;
  `,
];

// An arbitrary number that identifies our advisory lock.
const MIGRATION_LOCK_ID = 7242001;

let _pool: Pool | null = null;

export function getPool(): Pool {
  if (!_pool) {
    _pool = new Pool({
      connectionString: config.databaseUrl,
      connectionTimeoutMillis: 5000,
    });
    // Without a listener, losing an idle connection would crash the process.
    _pool.on('error', (error) => {
      getLogger('self-hosted.database').error(
        'connection_error',
        String(error)
      );
    });
  }
  return _pool;
}

export async function closePool(): Promise<void> {
  const pool = _pool;
  _pool = null;
  await pool?.end();
}

export async function withTransaction<T>(
  callback: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function migrateDatabase(): Promise<void> {
  const log = getLogger('self-hosted.database');
  await withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY)'
    );
    const { rows } = await client.query(
      'SELECT coalesce(max(version), 0) AS version FROM schema_migrations'
    );
    for (let i = rows[0].version; i < MIGRATIONS.length; i++) {
      await client.query(MIGRATIONS[i]);
      await client.query('INSERT INTO schema_migrations VALUES ($1)', [i + 1]);
      log.info('migrated', `Migrated the database to version ${i + 1}.`);
    }

    // The configuration only provides the initial settings.
    const { rowCount } = await client.query(
      `INSERT INTO settings (default_quota_mb, expiry_days) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [config.defaultQuotaMb, config.expiryDays]
    );
    if (rowCount) {
      await client.query(
        'INSERT INTO allowed_groups (name) SELECT DISTINCT unnest($1::text[])',
        [config.allowedGroups]
      );
    }
  });
}
