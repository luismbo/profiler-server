/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Users are authenticated by oauth2-proxy, which describes them in request
// headers. Nothing else may be able to reach this server, otherwise these
// headers could be forged.

import type { Context } from 'koa';

import { config } from '../config';
import { getPool } from './database';
import { isAnyGroupAllowed } from './settings';
import { AccessDeniedError, UnauthenticatedError } from '../utils/errors';

export type User = Readonly<{
  id: string;
  username: string;
  isAdmin: boolean;
}>;

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

export async function authenticate(ctx: Context, next: () => Promise<void>) {
  // The session is held in a cookie, so make sure that other sites can't act on
  // the user's behalf. This complements the cookie's SameSite attribute.
  const fetchSite = ctx.get('sec-fetch-site');
  if (
    !SAFE_METHODS.includes(ctx.method) &&
    fetchSite &&
    fetchSite !== 'same-origin'
  ) {
    throw new AccessDeniedError('Cross-origin requests are not allowed.');
  }

  const id = ctx.get('x-forwarded-user');
  if (!id) {
    throw new UnauthenticatedError('You need to log in.');
  }
  const email = ctx.get('x-forwarded-email');
  const username = ctx.get('x-forwarded-preferred-username') || email || id;
  const groups = ctx
    .get('x-forwarded-groups')
    .split(',')
    .map((group) => group.trim())
    .filter(Boolean);

  const isAdmin = groups.some((group) => config.adminGroups.includes(group));
  if (!isAdmin && !(await isAnyGroupAllowed(groups))) {
    throw new AccessDeniedError(
      'Your account is not in a group that is allowed to use this service.'
    );
  }

  const { rows } = await getPool().query(
    `INSERT INTO users (id, username, email, groups) VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET
       username = excluded.username,
       email = excluded.email,
       groups = excluded.groups,
       last_seen_at = now()
     RETURNING is_blocked`,
    [id, username, email, groups]
  );
  if (rows[0].is_blocked) {
    throw new AccessDeniedError('Your account has been blocked.');
  }

  const user: User = { id, username, isAdmin };
  ctx.state.user = user;
  await next();
}
