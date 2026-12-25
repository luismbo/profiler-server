/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Users are authenticated by oauth2-proxy, which describes them in request
// headers. Nothing else may be able to reach this server, otherwise these
// headers could be forged. Scripts use access tokens instead, which this server
// checks itself.

import type { Context } from 'koa';

import { config } from '../config';
import { TokenScope, useAccessToken } from './access-tokens';
import { getPool } from './database';
import { isAnyGroupAllowed } from './settings';
import {
  AccessDeniedError,
  BadRequestError,
  UnauthenticatedError,
} from '../utils/errors';

export type User = Readonly<{
  id: string;
  username: string;
  // This is always false with access tokens, so that they can't do more than
  // regular users.
  isAdmin: boolean;
  // Administrators are audited even when using an access token.
  isAudited: boolean;
  usesToken: boolean;
}>;

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

// What can be done with access tokens. Anything else is refused, in particular
// creating other tokens.
const TOKEN_ROUTES: Record<TokenScope, RegExp[]> = {
  upload: [/^POST \/compressed-store$/],
  full: [
    /^POST \/compressed-store$/,
    /^(GET|HEAD|DELETE) \/profile\/[a-z0-9]+$/,
    /^GET \/(me|my-profiles)$/,
  ],
};

async function getTokenUser(ctx: Context, authorization: string) {
  const [, token] = /^Bearer (\S+)$/i.exec(authorization) ?? [];
  const owner = token ? await useAccessToken(token) : null;
  if (!owner) {
    throw new UnauthenticatedError(
      'This access token is not valid. It may have expired or been revoked, or its owner did not log in for a long time.'
    );
  }
  const isAudited = await checkAccess(owner.groups, owner.isBlocked);
  const route = `${ctx.method} ${ctx.path}`;
  if (!TOKEN_ROUTES[owner.scope].some((regexp) => regexp.test(route))) {
    throw new AccessDeniedError('This access token does not allow this.');
  }
  const { id, username } = owner;
  return { id, username, isAdmin: false, isAudited, usesToken: true };
}

/**
 * Throws if the user can't use this service. Returns whether they're an
 * administrator.
 */
async function checkAccess(
  groups: ReadonlyArray<string>,
  isBlocked: boolean
): Promise<boolean> {
  if (isBlocked) {
    throw new AccessDeniedError('Your account has been blocked.');
  }
  const isAdmin = groups.some((group) => config.adminGroups.includes(group));
  if (!isAdmin && !(await isAnyGroupAllowed(groups))) {
    throw new AccessDeniedError(
      'Your account is not in a group that is allowed to use this service.'
    );
  }
  return isAdmin;
}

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

  const authorization = ctx.get('authorization');
  const id = ctx.get('x-forwarded-user');
  if (authorization) {
    if (id) {
      throw new BadRequestError(
        'Access tokens and sessions can not be used together.'
      );
    }
    const user: User = await getTokenUser(ctx, authorization);
    ctx.state.user = user;
    await next();
    return;
  }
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

  const isAdmin = await checkAccess(groups, false);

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

  const user: User = {
    id,
    username,
    isAdmin,
    isAudited: isAdmin,
    usesToken: false,
  };
  ctx.state.user = user;
  await next();
}
