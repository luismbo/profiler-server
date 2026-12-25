/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Access tokens let scripts act on behalf of a user, without a session.

import crypto from 'crypto';

import { BadRequestError, NotFoundError } from '../utils/errors';
import { Actor, logAction } from './audit';
import { getPool, withTransaction } from './database';

export const TOKEN_SCOPES = ['upload', 'full'] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

export const MAX_TOKEN_DAYS = 365;
const MAX_TOKENS_PER_USER = 20;

// We only learn about changes to a user's groups, or that they left, when they
// log in. That's why tokens stop working when their owner doesn't.
export const MAX_DAYS_WITHOUT_LOGIN = 90;

// This makes leaked tokens easy to recognize.
const PREFIX = 'profiler_';

function hashToken(token: string): Buffer {
  // These are long and random, so they don't need a slow hash.
  return crypto.createHash('sha256').update(token).digest();
}

export type TokenOwner = Readonly<{
  id: string;
  username: string;
  groups: ReadonlyArray<string>;
  isBlocked: boolean;
  scope: TokenScope;
}>;

/**
 * Returns null if this token isn't valid.
 */
export async function useAccessToken(
  token: string
): Promise<TokenOwner | null> {
  const { rows } = await getPool().query(
    `SELECT t.id AS token_id, t.scope, u.id, u.username, u.groups, u.is_blocked
     FROM access_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.hash = $1 AND t.expires_at > now()
       AND u.last_seen_at > now() - make_interval(days => $2)`,
    [hashToken(token), MAX_DAYS_WITHOUT_LOGIN]
  );
  if (!rows.length) {
    return null;
  }
  const { token_id, scope, id, username, groups, is_blocked } = rows[0];
  await getPool().query(
    `UPDATE access_tokens SET last_used_at = now()
     WHERE id = $1 AND
       (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [token_id]
  );
  return { id, username, groups, isBlocked: is_blocked, scope };
}

export async function listAccessTokens(userId: string) {
  const { rows } = await getPool().query(
    `SELECT id, name, scope, created_at AS "createdAt",
       expires_at AS "expiresAt", last_used_at AS "lastUsedAt"
     FROM access_tokens WHERE user_id = $1 ORDER BY id DESC`,
    [userId]
  );
  return { total: rows.length, items: rows };
}

/**
 * Returns the new token, which can't be retrieved later.
 */
export async function createAccessToken(
  user: Actor,
  name: string,
  scope: TokenScope,
  days: number
): Promise<string> {
  const token = PREFIX + crypto.randomBytes(32).toString('base64url');
  await withTransaction(async (client) => {
    // Simultaneous requests wait here, so that they can't exceed the limit.
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [
      user.id,
    ]);
    await client.query(
      'DELETE FROM access_tokens WHERE user_id = $1 AND expires_at < now()',
      [user.id]
    );
    const { rows } = await client.query(
      'SELECT count(*) AS count FROM access_tokens WHERE user_id = $1',
      [user.id]
    );
    if (Number(rows[0].count) >= MAX_TOKENS_PER_USER) {
      throw new BadRequestError(
        `You can't have more than ${MAX_TOKENS_PER_USER} access tokens. Revoke one first.`
      );
    }
    await client.query(
      `INSERT INTO access_tokens (user_id, name, hash, scope, expires_at)
       VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))`,
      [user.id, name, hashToken(token), scope, days]
    );
    await logAction(client, user, 'token.create', { name, scope, days });
  });
  return token;
}

export async function revokeAccessToken(
  user: Actor,
  tokenId: string
): Promise<void> {
  await withTransaction(async (client) => {
    const { rows } = await client.query(
      `DELETE FROM access_tokens WHERE id::text = $1 AND user_id = $2
       RETURNING name`,
      [tokenId, user.id]
    );
    if (!rows.length) {
      throw new NotFoundError('This access token does not exist.');
    }
    await logAction(client, user, 'token.revoke', { name: rows[0].name });
  });
}
