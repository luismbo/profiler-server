/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The routes of the administration page.

import Router from '@koa/router';
import type { Context } from 'koa';
import body from 'koa-json-body';

import { config } from '../config';
import { AccessDeniedError, BadRequestError } from '../utils/errors';
import type { User } from './auth';
import { listAuditLog } from './audit';
import { getDiskSpace } from './disk-space';
import {
  getBody,
  getPageOptions,
  parseBoolean,
  parseInteger,
  parseQuota,
  parseString,
} from './params';
import {
  PROFILE_SORTS,
  countExpiredProfiles,
  emptyTrash,
  getTotalUsage,
  listProfiles,
  trashProfilesOfUser,
} from './profiles';
import {
  getSettings,
  listAllowedGroups,
  removeAllowedGroup,
  setAllowedGroup,
  updateSettings,
} from './settings';
import {
  USER_SORTS,
  listUsers,
  setUserBlocked,
  setUserQuota,
  transferProfiles,
} from './users';

async function requireAdmin(ctx: Context, next: () => Promise<void>) {
  const user: User = ctx.state.user;
  if (!user.isAdmin) {
    throw new AccessDeniedError('Only administrators can do this.');
  }
  ctx.set('Cache-Control', 'no-store');
  await next();
}

export function adminRoutes() {
  const router = new Router({ prefix: '/admin' });
  router.use(requireAdmin);

  router.get('/overview', async (ctx) => {
    const [usage, settings, groups, disk] = await Promise.all([
      getTotalUsage(),
      getSettings(),
      listAllowedGroups(),
      getDiskSpace(),
    ]);
    ctx.body = {
      ...usage,
      disk,
      settings,
      groups,
      adminGroups: config.adminGroups,
    };
  });

  router.put('/settings', body(), async (ctx) => {
    const { defaultQuotaMb, expiryDays } = getBody(ctx);
    await updateSettings(
      {
        defaultQuotaMb: parseInteger(defaultQuotaMb, 'defaultQuotaMb'),
        expiryDays: parseExpiryDays(expiryDays),
      },
      ctx.state.user
    );
    ctx.status = 204;
  });

  // This is for warning administrators before they shorten the expiry.
  router.get('/expiry-preview', async (ctx) => {
    const days = Number(ctx.URL.searchParams.get('days') ?? NaN);
    ctx.body = await countExpiredProfiles(parseExpiryDays(days));
  });

  // The name is in the body, because it can hold any character.
  router.put('/groups', body(), async (ctx) => {
    const { name, quotaMb } = getBody(ctx);
    const group = {
      name: parseString(name, 'name'),
      quotaMb: parseQuota(quotaMb),
    };
    if (group.name.includes(',')) {
      // The proxy separates the names with commas.
      throw new BadRequestError('Names of groups with commas do not work.');
    }
    await setAllowedGroup(group, ctx.state.user);
    ctx.status = 204;
  });

  router.delete('/groups', async (ctx) => {
    const name = parseString(ctx.URL.searchParams.get('name'), 'name');
    await removeAllowedGroup(name, ctx.state.user);
    ctx.status = 204;
  });

  router.get('/users', async (ctx) => {
    ctx.body = await listUsers(getPageOptions(ctx, USER_SORTS, 'size'));
  });

  router.patch('/users/:id', body(), async (ctx) => {
    const { id } = ctx.params;
    const user: User = ctx.state.user;
    const changes = getBody(ctx);
    // Validate everything before changing anything.
    const isBlocked =
      'isBlocked' in changes
        ? parseBoolean(changes.isBlocked, 'isBlocked')
        : null;
    const quotaMb =
      'quotaMb' in changes ? parseQuota(changes.quotaMb) : undefined;
    if (isBlocked && id === user.id) {
      throw new BadRequestError("You can't block yourself.");
    }
    if (isBlocked !== null) {
      await setUserBlocked(id, isBlocked, user);
    }
    if (quotaMb !== undefined) {
      await setUserQuota(id, quotaMb, user);
    }
    ctx.status = 204;
  });

  router.post('/users/:id/transfer', body(), async (ctx) => {
    const to = parseString(getBody(ctx).to, 'to');
    if (to === ctx.params.id) {
      throw new BadRequestError('These profiles already belong to this user.');
    }
    ctx.body = {
      count: await transferProfiles(ctx.params.id, to, ctx.state.user),
    };
  });

  router.delete('/users/:id/profiles', async (ctx) => {
    ctx.body = {
      count: await trashProfilesOfUser(ctx.params.id, ctx.state.user),
    };
  });

  router.get('/profiles', async (ctx) => {
    ctx.body = await listProfiles(
      ctx.URL.searchParams.get('owner'),
      getPageOptions(ctx, PROFILE_SORTS, 'created'),
      { isTrash: false }
    );
  });

  router.get('/trash', async (ctx) => {
    ctx.body = await listProfiles(
      null,
      getPageOptions(ctx, PROFILE_SORTS, 'deleted'),
      { isTrash: true }
    );
  });

  router.delete('/trash', async (ctx) => {
    ctx.body = { count: await emptyTrash(null, ctx.state.user) };
  });

  router.get('/audit-log', async (ctx) => {
    const { limit, offset } = getPageOptions(ctx, { created: '' }, 'created');
    ctx.body = await listAuditLog(limit, offset);
  });

  return router;
}

function parseExpiryDays(value: unknown): number {
  const days = parseInteger(value, 'expiryDays');
  // Dates that are too far overflow in the database.
  if (days > 36500) {
    throw new BadRequestError('Profiles can expire after 100 years at most.');
  }
  return days;
}
