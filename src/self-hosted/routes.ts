/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The routes that replace the public service's ones when self-hosting.

import Router from '@koa/router';
import body from 'koa-json-body';

import { config } from '../config';
import { getLogger } from '../log';
import {
  AccessDeniedError,
  BadRequestError,
  NotFoundError,
} from '../utils/errors';
import {
  MAX_TOKEN_DAYS,
  TOKEN_SCOPES,
  createAccessToken,
  listAccessTokens,
  revokeAccessToken,
} from './access-tokens';
import { logAction } from './audit';
import type { User } from './auth';
import { getPool } from './database';
import { FilesystemStorage } from './filesystem-storage';
import {
  getBody,
  getPageOptions,
  parseBoolean,
  parseInteger,
  parseString,
} from './params';
import {
  PROFILE_SORTS,
  emptyTrash,
  getProfileOwnerId,
  getUsage,
  listProfiles,
  recordView,
  purgeProfile,
  restoreProfile,
  setProfileKept,
  trashProfile,
} from './profiles';
import { getSettings } from './settings';

/**
 * This serves the profile data, which the public service leaves to Google Cloud
 * Storage.
 */
export function readProfileRoutes() {
  const log = getLogger('self-hosted.read');
  const router = new Router();

  router.get('/profile/:profileToken', async (ctx) => {
    const { profileToken } = ctx.params;
    const storage = new FilesystemStorage(config.storagePath);
    const ownerId = await getProfileOwnerId(profileToken);
    if (ownerId === null) {
      throw new NotFoundError('This profile does not exist.');
    }
    const { stream, size } = await storage.openFile(profileToken);

    if (ctx.method === 'GET') {
      const user: User = ctx.state.user;
      try {
        const isNewView = await recordView(profileToken, user.id);
        if (isNewView && user.isAudited && ownerId !== user.id) {
          await logAction(getPool(), user, 'profile.open', {
            token: profileToken,
          });
        }
      } catch (error) {
        // This isn't worth preventing the user from seeing the profile.
        log.error('record_view_error', String(error));
      }
    }

    // Browsers may keep profiles, but have to check with us before using them,
    // so that access control and deletions are effective and views are counted.
    ctx.set('Cache-Control', 'private, no-cache');
    ctx.etag = profileToken;
    ctx.status = 200;
    if (ctx.fresh) {
      stream.destroy();
      ctx.status = 304;
      return;
    }

    ctx.type = 'application/octet-stream';
    ctx.set('Content-Encoding', 'gzip');
    ctx.length = size;
    if (ctx.method === 'HEAD') {
      stream.destroy();
      return;
    }
    ctx.body = stream;
    // Setting a stream as the body removes the length.
    ctx.length = size;
  });

  return router;
}

/**
 * These are for the management page.
 */
export function manageRoutes() {
  const router = new Router();

  router.get('/me', async (ctx) => {
    const { id, username, isAdmin }: User = ctx.state.user;
    const [usage, { expiryDays }] = await Promise.all([
      getUsage(id),
      getSettings(),
    ]);
    ctx.set('Cache-Control', 'no-store');
    ctx.body = { username, isAdmin, expiryDays, ...usage };
  });

  router.get('/my-profiles', async (ctx) => {
    const user: User = ctx.state.user;
    ctx.set('Cache-Control', 'no-store');
    ctx.body = await listProfiles(
      user.id,
      getPageOptions(ctx, PROFILE_SORTS, 'created'),
      { isTrash: false }
    );
  });

  router.get('/trash', async (ctx) => {
    ctx.set('Cache-Control', 'no-store');
    ctx.body = await listProfiles(
      ctx.state.user.id,
      getPageOptions(ctx, PROFILE_SORTS, 'deleted'),
      { isTrash: true }
    );
  });

  router.delete('/trash', async (ctx) => {
    const { user } = ctx.state;
    ctx.body = { count: await emptyTrash(user.id, user) };
  });

  router.post('/trash/:profileToken/restore', async (ctx) => {
    const { profileToken } = ctx.params;
    await checkOwnership(profileToken, ctx.state.user, { isTrash: true });
    await restoreProfile(profileToken, ctx.state.user);
    ctx.status = 204;
  });

  router.delete('/trash/:profileToken', async (ctx) => {
    const { profileToken } = ctx.params;
    await checkOwnership(profileToken, ctx.state.user, { isTrash: true });
    await purgeProfile(profileToken, ctx.state.user);
    ctx.status = 204;
  });

  router.patch('/profile/:profileToken', body(), async (ctx) => {
    const isKept = parseBoolean(getBody(ctx).isKept, 'isKept');
    await checkOwnership(ctx.params.profileToken, ctx.state.user);
    await setProfileKept(ctx.params.profileToken, isKept);
    ctx.status = 204;
  });

  router.get('/access-tokens', async (ctx) => {
    ctx.set('Cache-Control', 'no-store');
    ctx.body = await listAccessTokens(ctx.state.user.id);
  });

  router.post('/access-tokens', body(), async (ctx) => {
    const { name, scope, days } = getBody(ctx);
    const parsedScope = TOKEN_SCOPES.find((other) => other === scope);
    const parsedDays = parseInteger(days, 'days');
    if (!parsedScope) {
      throw new BadRequestError(
        `'scope' has to be one of: ${TOKEN_SCOPES.join(', ')}.`
      );
    }
    if (parsedDays < 1 || parsedDays > MAX_TOKEN_DAYS) {
      throw new BadRequestError(
        `Access tokens can last between 1 and ${MAX_TOKEN_DAYS} days.`
      );
    }
    ctx.set('Cache-Control', 'no-store');
    ctx.body = {
      token: await createAccessToken(
        ctx.state.user,
        parseString(name, 'name').slice(0, 100),
        parsedScope,
        parsedDays
      ),
    };
  });

  router.delete('/access-tokens/:id', async (ctx) => {
    await revokeAccessToken(ctx.state.user, ctx.params.id);
    ctx.status = 204;
  });

  return router;
}

/**
 * Throws unless the user can change this profile.
 */
async function checkOwnership(
  profileToken: string,
  user: User,
  options = { isTrash: false }
) {
  const ownerId = await getProfileOwnerId(profileToken, options);
  if (ownerId === null) {
    throw new NotFoundError('That profile was most likely already deleted.');
  }
  if (ownerId !== user.id && !user.isAdmin) {
    throw new AccessDeniedError('You can only change your own profiles.');
  }
}

export function deleteProfileRoutes() {
  const router = new Router();

  router.delete('/profile/:profileToken', async (ctx) => {
    const { profileToken } = ctx.params;
    const user: User = ctx.state.user;
    await checkOwnership(profileToken, user);
    await trashProfile(profileToken, user, 'profile.delete');
    ctx.body = 'Profile successfully deleted.';
  });

  return router;
}
