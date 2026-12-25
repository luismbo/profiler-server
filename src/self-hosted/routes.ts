/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The routes that replace the public service's ones when self-hosting.

import Router from '@koa/router';

import { config } from '../config';
import { getLogger } from '../log';
import {
  AccessDeniedError,
  BadRequestError,
  NotFoundError,
} from '../utils/errors';
import type { User } from './auth';
import { FilesystemStorage } from './filesystem-storage';
import {
  deleteProfileRow,
  getProfileOwnerId,
  getUsage,
  isProfileSort,
  listProfiles,
  recordView,
} from './profiles';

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
    if ((await getProfileOwnerId(profileToken)) === null) {
      throw new NotFoundError('This profile does not exist.');
    }
    const { stream, size } = await storage.openFile(profileToken);

    if (ctx.method === 'GET') {
      const user: User = ctx.state.user;
      try {
        await recordView(profileToken, user.id);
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
    ctx.set('Cache-Control', 'no-store');
    ctx.body = { username, isAdmin, ...(await getUsage(id)) };
  });

  router.get('/my-profiles', async (ctx) => {
    const user: User = ctx.state.user;
    const params = ctx.URL.searchParams;
    const sort = params.get('sort') ?? 'created';
    const limit = Number(params.get('limit') ?? 50);
    const offset = Number(params.get('offset') ?? 0);
    if (!isProfileSort(sort)) {
      throw new BadRequestError(`Profiles can't be sorted by '${sort}'.`);
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new BadRequestError('The limit must be between 1 and 200.');
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new BadRequestError('The offset is invalid.');
    }
    ctx.set('Cache-Control', 'no-store');
    ctx.body = await listProfiles({
      ownerId: user.id,
      search: (params.get('search') ?? '').replaceAll('\0', ''),
      sort,
      descending: params.get('order') !== 'asc',
      limit,
      offset,
    });
  });

  return router;
}

export function deleteProfileRoutes() {
  const router = new Router();

  router.delete('/profile/:profileToken', async (ctx) => {
    const { profileToken } = ctx.params;
    const user: User = ctx.state.user;

    const ownerId = await getProfileOwnerId(profileToken);
    if (ownerId === null) {
      throw new NotFoundError('That profile was most likely already deleted.');
    }
    if (ownerId !== user.id && !user.isAdmin) {
      throw new AccessDeniedError('You can only delete your own profiles.');
    }

    // Delete the file first: if this fails the user can try again, whereas a
    // file without a row would take space forever.
    await new FilesystemStorage(config.storagePath).deleteFile(profileToken);
    await deleteProfileRow(profileToken, user);
    ctx.body = 'Profile successfully deleted.';
  });

  return router;
}
