/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// These tests need a PostgreSQL database, whose contents will be erased:
//   TEST_DATABASE_URL=postgres://... yarn test

import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import supertest from 'supertest';
import type { Pool } from 'pg';
import type * as Database from '../../src/self-hosted/database';

const { TEST_DATABASE_URL } = process.env;
const describeWithDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const PAYLOAD = gzipSync('{"foo": "aaaa"}');
const ACCEPT = 'application/vnd.firefox-profiler+json;version=1';

const ALICE = {
  'X-Forwarded-User': 'alice-id',
  'X-Forwarded-Preferred-Username': 'alice',
  'X-Forwarded-Email': 'alice@example.org',
  'X-Forwarded-Groups': 'staff,developers',
};
const BOB = {
  'X-Forwarded-User': 'bob-id',
  'X-Forwarded-Email': 'bob@example.org',
  'X-Forwarded-Groups': 'developers',
};
const ADMIN = {
  'X-Forwarded-User': 'admin-id',
  'X-Forwarded-Email': 'admin@example.org',
  'X-Forwarded-Groups': 'admins',
};
const OUTSIDER = {
  'X-Forwarded-User': 'outsider-id',
  'X-Forwarded-Email': 'outsider@example.org',
  'X-Forwarded-Groups': 'staff',
};

describeWithDatabase('self-hosted mode', () => {
  let storagePath: string;
  let server: http.Server;
  let pool: Pool;
  let database: typeof Database;

  beforeAll(async () => {
    storagePath = fs.mkdtempSync(path.join(os.tmpdir(), 'profiler-server-'));
    Object.assign(process.env, {
      SELF_HOSTED: 'true',
      STORAGE_PATH: storagePath,
      DATABASE_URL: TEST_DATABASE_URL,
      ALLOWED_GROUPS: 'developers',
      ADMIN_GROUPS: 'admins',
      DEFAULT_QUOTA_MB: '1',
    });

    // The configuration is loaded when importing these modules, so this can't
    // use import declarations.
    /* eslint-disable @typescript-eslint/no-require-imports */
    database = require('../../src/self-hosted/database');
    const { createApp } = require('../../src/app');
    const {
      FilesystemStorage,
    } = require('../../src/self-hosted/filesystem-storage');
    /* eslint-enable @typescript-eslint/no-require-imports */

    pool = database.getPool();
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await database.migrateDatabase();
    await new FilesystemStorage(storagePath).initialize();
    server = http.createServer(createApp().callback());
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
  });

  beforeEach(async () => {
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await pool.query(`
      TRUNCATE users, profiles, profile_views, audit_log, allowed_groups,
        access_tokens;
      UPDATE settings SET default_quota_mb = 1, expiry_days = 180;
      INSERT INTO allowed_groups VALUES ('developers')`);
    for (const dir of ['profiles', 'tmp']) {
      fs.rmSync(path.join(storagePath, dir), { recursive: true });
      fs.mkdirSync(path.join(storagePath, dir));
    }
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await database.closePool();
    fs.rmSync(storagePath, { recursive: true });
  });

  const listFiles = (dir: string) =>
    fs.readdirSync(path.join(storagePath, dir));

  function post(user: Record<string, string>) {
    return supertest(server)
      .post('/compressed-store')
      .set(user)
      .accept(ACCEPT)
      .type('text');
  }

  async function publish(user: Record<string, string>): Promise<string> {
    const { text } = await post(user)
      .set('X-Profile-Name', encodeURIComponent('Démarrage 🚀'))
      .set('X-Profile-Product', 'Firefox')
      .send(PAYLOAD)
      .expect(200);
    return JSON.parse(Buffer.from(text.split('.')[1], 'base64url').toString())
      .profileToken;
  }

  const get = (token: string, user: Record<string, string>) =>
    supertest(server).get(`/profile/${token}`).set(user);

  const del = (token: string, user: Record<string, string>) =>
    supertest(server).delete(`/profile/${token}`).set(user).accept(ACCEPT);

  async function getRow(token: string) {
    const { rows } = await pool.query(
      'SELECT * FROM profiles WHERE token = $1',
      [token]
    );
    return rows[0];
  }

  it('can run the migrations again', async () => {
    await database.migrateDatabase();
  });

  it('stores profiles with their metadata, and serves them', async () => {
    const token = await publish(ALICE);
    expect(listFiles('profiles')).toEqual([token]);
    expect(listFiles('tmp')).toEqual([]);
    expect(await getRow(token)).toMatchObject({
      owner_id: 'alice-id',
      name: 'Démarrage 🚀',
      product: 'Firefox',
      size_bytes: String(PAYLOAD.length),
      view_count: 0,
    });

    // This has been transparently decompressed.
    const response = await get(token, BOB)
      .expect(200)
      .expect('Content-Encoding', 'gzip')
      .expect('Cache-Control', 'private, no-cache');
    expect(response.body.toString()).toBe('{"foo": "aaaa"}');
    await get(token, BOB)
      .set('If-None-Match', response.get('etag')!)
      .expect(304);
    await supertest(server).head(`/profile/${token}`).set(BOB).expect(200);
  });

  it('counts one view per user in a given interval', async () => {
    const token = await publish(ALICE);
    await get(token, BOB).expect(200);
    await get(token, BOB).expect(200);
    await get(token, ADMIN).expect(200);
    expect(await getRow(token)).toMatchObject({ view_count: 2 });

    await pool.query(
      `UPDATE profile_views SET last_counted_at = now() - interval '31 minutes'`
    );
    await get(token, BOB).expect(200);
    expect(await getRow(token)).toMatchObject({ view_count: 3 });
  });

  it('only allows the configured groups', async () => {
    const token = await publish(ALICE);
    await get(token, {}).expect(401);
    await get(token, OUTSIDER).expect(403);
    await post(OUTSIDER).send(PAYLOAD).expect(403);
    await get(token, ADMIN).expect(200);
  });

  it('rejects blocked users', async () => {
    const token = await publish(ALICE);
    await get(token, BOB).expect(200);
    await pool.query(`UPDATE users SET is_blocked = true WHERE id = 'bob-id'`);
    await get(token, BOB).expect(403);
  });

  it('rejects changes coming from other sites', async () => {
    await post(ALICE)
      .set('Sec-Fetch-Site', 'same-site')
      .send(PAYLOAD)
      .expect(403);
    await post(ALICE)
      .set('Sec-Fetch-Site', 'same-origin')
      .send(PAYLOAD)
      .expect(200);
  });

  it('lets owners and admins delete profiles', async () => {
    const token = await publish(ALICE);
    await del(token, BOB).expect(403);
    await del(token, ALICE).expect(200);
    await del(token, ALICE).expect(404);
    await get(token, ALICE).expect(404);

    const token2 = await publish(ALICE);
    await get(token2, BOB).expect(200);
    await del(token2, ADMIN).expect(200);

    const { rows } = await pool.query('SELECT * FROM audit_log ORDER BY id');
    expect(rows).toMatchObject([
      { actor_username: 'alice', action: 'profile.delete', details: { token } },
      {
        actor_username: 'admin@example.org',
        action: 'profile.delete',
        details: { token: token2, owner: 'alice' },
      },
    ]);
  });

  function getJson(url: string, user: Record<string, string>) {
    return supertest(server).get(url).set(user).accept(ACCEPT);
  }

  it('describes the user and their usage', async () => {
    await publish(ALICE);
    await publish(ALICE);
    await publish(BOB);
    const { body } = await getJson('/me', ALICE).expect(200);
    expect(body).toEqual({
      username: 'alice',
      isAdmin: false,
      expiryDays: 180,
      trashCount: 0,
      trashBytes: 0,
      profileCount: 2,
      usedBytes: 2 * PAYLOAD.length,
      quotaBytes: 1024 * 1024,
    });
    expect((await getJson('/me', ADMIN)).body.isAdmin).toBe(true);
  });

  it('lists the profiles of the user', async () => {
    await publish(BOB);
    await getJson('/me', ALICE).expect(200);
    await pool.query(`
      INSERT INTO profiles
        (token, owner_id, name, product, size_bytes, created_at, view_count, last_viewed_at)
      VALUES
        ('a', 'alice-id', 'Beta', 'Firefox', 30, '2026-01-01Z', 5, '2026-02-02Z'),
        ('b', 'alice-id', 'alpha 100%', 'Chrome', 10, '2026-01-02Z', 7, NULL),
        ('c', 'alice-id', NULL, 'Firefox', 20, '2026-01-03Z', 6, '2026-02-01Z')`);

    const list = async (params: string) => {
      const { body } = await getJson(`/my-profiles?${params}`, ALICE).expect(
        200
      );
      return body.items.map((profile: any) => profile.token).join('');
    };
    expect(await list('')).toBe('cba');
    expect(await list('order=asc')).toBe('abc');
    expect(await list('sort=size')).toBe('acb');
    expect(await list('sort=views')).toBe('bca');
    expect(await list('sort=viewed')).toBe('acb');
    expect(await list('sort=viewed&order=asc')).toBe('cab');
    expect(await list('sort=name&order=asc')).toBe('bac');
    expect(await list('search=FIREFOX')).toBe('ca');
    expect(await list('search=0%25')).toBe('b');
    expect(await list('limit=1&offset=1')).toBe('b');

    const { body } = await getJson('/my-profiles?limit=1', ALICE);
    expect(body).toEqual({
      total: 3,
      items: [
        {
          token: 'c',
          owner: 'alice',
          name: null,
          product: 'Firefox',
          sizeBytes: 20,
          createdAt: '2026-01-03T00:00:00.000Z',
          viewCount: 6,
          lastViewedAt: '2026-02-01T00:00:00.000Z',
          isKept: false,
          expiresAt: '2026-07-31T00:00:00.000Z',
          deletedAt: null,
          purgedAt: null,
        },
      ],
    });
  });

  it('rejects invalid listing parameters', async () => {
    for (const params of ['sort=token', 'limit=0', 'limit=x', 'offset=-1']) {
      await getJson(`/my-profiles?${params}`, ALICE).expect(400);
    }
  });

  it('enforces quotas, even with simultaneous uploads', async () => {
    // Two of these fit in the quota.
    const payload = gzipSync(`{"foo": "${'#'.repeat(400 * 1024)}"}`, {
      level: 0,
    });
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => post(ALICE).send(payload))
    );
    expect(responses.map(({ status }) => status).sort()).toEqual([
      200, 200, 507, 507, 507,
    ]);
    expect(listFiles('profiles')).toHaveLength(2);
    expect((await getJson('/me', ALICE)).body.profileCount).toBe(2);

    // Other users aren't affected, and deleting makes room.
    await post(BOB).send(payload).expect(200);
    const { body } = await getJson('/my-profiles', ALICE);
    await del(body.items[0].token, ALICE).expect(200);
    // The trash takes space too.
    await post(ALICE).send(payload).expect(507);
    await supertest(server)
      .delete('/trash')
      .set(ALICE)
      .accept(ACCEPT)
      .expect(200, { count: 1 });
    await post(ALICE).send(payload).expect(200);
  });

  function send(
    method: 'put' | 'patch' | 'post' | 'delete',
    url: string,
    user: Record<string, string>,
    body?: object
  ) {
    return supertest(server)[method](url).set(user).accept(ACCEPT).send(body);
  }

  const getAudit = async () =>
    (await getJson('/admin/audit-log', ADMIN).expect(200)).body.items;

  it('lets users keep their profiles', async () => {
    const token = await publish(ALICE);
    const url = `/profile/${token}`;
    await send('patch', url, BOB, { isKept: true }).expect(403);
    await send('patch', url, ALICE, { isKept: 'yes' }).expect(400);
    await send('patch', url, ALICE, { isKept: true }).expect(204);
    const { body } = await getJson('/my-profiles', ALICE);
    expect(body.items[0]).toMatchObject({ isKept: true, expiresAt: null });
  });

  it('only lets administrators use the administration routes', async () => {
    for (const path of [
      'overview',
      'users',
      'profiles',
      'audit-log',
      'expiry-preview?days=1',
    ]) {
      await getJson(`/admin/${path}`, ALICE).expect(403);
      await getJson(`/admin/${path}`, ADMIN).expect(200);
    }
    await send('put', '/admin/settings', ALICE, {}).expect(403);
    await send('put', '/admin/groups', ALICE, {}).expect(403);
    await send('delete', '/admin/groups?name=developers', ALICE).expect(403);
    await send('patch', '/admin/users/bob-id', ALICE, {}).expect(403);
    await send('post', '/admin/users/bob-id/transfer', ALICE, {}).expect(403);
    await send('delete', '/admin/users/bob-id/profiles', ALICE).expect(403);
  });

  it('gives an overview', async () => {
    await publish(ALICE);
    const { body } = await getJson('/admin/overview', ADMIN).expect(200);
    expect(body).toEqual({
      userCount: 2,
      profileCount: 1,
      usedBytes: PAYLOAD.length,
      trashCount: 0,
      trashBytes: 0,
      disk: {
        freeBytes: expect.any(Number),
        totalBytes: expect.any(Number),
        isLow: expect.any(Boolean),
      },
      settings: { defaultQuotaMb: 1, expiryDays: 180 },
      groups: [{ name: 'developers', quotaMb: null }],
      adminGroups: ['admins'],
    });
  });

  it('changes the allowed groups immediately', async () => {
    await getJson('/me', OUTSIDER).expect(403);
    await send('put', '/admin/groups', ADMIN, {
      name: 'staff',
      quotaMb: 3,
    }).expect(204);
    const { body } = await getJson('/me', OUTSIDER).expect(200);
    expect(body.quotaBytes).toBe(3 * 1024 * 1024);

    await send('delete', '/admin/groups?name=staff', ADMIN).expect(204);
    await getJson('/me', OUTSIDER).expect(403);
    await send('delete', '/admin/groups?name=staff', ADMIN).expect(404);
    await send('put', '/admin/groups', ADMIN, {
      name: 'a,b',
      quotaMb: null,
    }).expect(400);
    expect((await getAudit()).map((entry: any) => entry.action)).toEqual([
      'group.remove',
      'group.update',
    ]);
  });

  it('uses the largest quota of the groups, or the one of the user', async () => {
    const getQuotaMb = async () => {
      const { body } = await getJson('/me', ALICE).expect(200);
      return body.quotaBytes && body.quotaBytes / 1024 / 1024;
    };
    const setGroup = (name: string, quotaMb: number | null) =>
      send('put', '/admin/groups', ADMIN, { name, quotaMb }).expect(204);
    const setUser = (quotaMb: number | null) =>
      send('patch', '/admin/users/alice-id', ADMIN, { quotaMb }).expect(204);

    // Alice is in the groups staff and developers. The default is 1.
    expect(await getQuotaMb()).toBe(1);
    await setGroup('other', 100);
    expect(await getQuotaMb()).toBe(1);
    await setGroup('developers', 5);
    await setGroup('staff', 3);
    expect(await getQuotaMb()).toBe(5);
    await setGroup('staff', 0);
    expect(await getQuotaMb()).toBe(null);
    await setUser(2);
    expect(await getQuotaMb()).toBe(2);
    await setUser(0);
    expect(await getQuotaMb()).toBe(null);
    await setUser(null);
    await setGroup('staff', null);
    await setGroup('developers', null);
    await send('put', '/admin/settings', ADMIN, {
      defaultQuotaMb: 7,
      expiryDays: 0,
    }).expect(204);
    expect(await getQuotaMb()).toBe(7);
  });

  it('lists and blocks users', async () => {
    await publish(ALICE);
    await getJson('/me', BOB).expect(200);
    const { body } = await getJson('/admin/users?limit=1', ADMIN).expect(200);
    expect(body).toEqual({
      total: 3,
      items: [
        {
          id: 'alice-id',
          username: 'alice',
          email: 'alice@example.org',
          groups: ['staff', 'developers'],
          isAdmin: false,
          isBlocked: false,
          lastSeenAt: expect.any(String),
          profileCount: 1,
          usedBytes: PAYLOAD.length,
          quotaMb: null,
          quotaBytes: 1024 * 1024,
        },
      ],
    });
    const search = await getJson('/admin/users?search=BOB@', ADMIN);
    expect(search.body.total).toBe(1);

    const block = (id: string, isBlocked: boolean) =>
      send('patch', `/admin/users/${id}`, ADMIN, { isBlocked });
    await block('bob-id', true).expect(204);
    await getJson('/me', BOB).expect(403);
    await block('bob-id', false).expect(204);
    await getJson('/me', BOB).expect(200);
    await block('admin-id', true).expect(400);
    await block('nobody', true).expect(404);
  });

  it('transfers and deletes the profiles of a user', async () => {
    const token = await publish(ALICE);
    await publish(ALICE);
    await getJson('/me', BOB).expect(200);

    const transfer = (to: string) =>
      send('post', '/admin/users/alice-id/transfer', ADMIN, { to });
    await transfer('nobody').expect(404);
    await transfer('alice-id').expect(400);
    await transfer('bob-id').expect(200, { count: 2 });
    expect((await getJson('/my-profiles', ALICE)).body.total).toBe(0);
    await del(token, ALICE).expect(403);

    const listed = await getJson('/admin/profiles?owner=bob-id', ADMIN);
    expect(listed.body.total).toBe(2);
    expect(listed.body.items[0].owner).toBe('bob@example.org');
    await send('delete', '/admin/users/bob-id/profiles', ADMIN).expect(200, {
      count: 2,
    });
    expect((await getJson('/trash', BOB)).body.total).toBe(2);
    // What's in the trash isn't transferred.
    await send('post', '/admin/users/bob-id/transfer', ADMIN, {
      to: 'alice-id',
    }).expect(200, { count: 0 });
  });

  it('logs when administrators open profiles of other users', async () => {
    const token = await publish(ALICE);
    await get(token, BOB).expect(200);
    await get(token, ADMIN).expect(200);
    await get(token, ADMIN).expect(200);
    await get(await publish(ADMIN), ADMIN).expect(200);
    expect(await getAudit()).toEqual([
      {
        createdAt: expect.any(String),
        actor: 'admin@example.org',
        action: 'profile.open',
        details: { token },
      },
    ]);
  });

  it('deletes expired profiles', async () => {
    const [old, viewed, kept, recent] = [
      await publish(ALICE),
      await publish(ALICE),
      await publish(ALICE),
      await publish(ALICE),
    ];
    await pool.query(
      `UPDATE profiles SET created_at = now() - interval '200 days'
       WHERE token <> $1`,
      [recent]
    );
    await get(viewed, BOB).expect(200);
    await send('patch', `/profile/${kept}`, ALICE, { isKept: true }).expect(
      204
    );

    const preview = async (days: number) =>
      (await getJson(`/admin/expiry-preview?days=${days}`, ADMIN)).body;
    expect(await preview(180)).toEqual({
      profileCount: 1,
      sizeBytes: PAYLOAD.length,
    });
    expect((await preview(300)).profileCount).toBe(0);
    expect((await preview(0)).profileCount).toBe(0);

    const { cleanUpProfiles } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../src/self-hosted/clean-up');
    await pool.query('UPDATE settings SET expiry_days = 0');
    expect((await cleanUpProfiles()).expiredCount).toBe(0);
    await pool.query('UPDATE settings SET expiry_days = 180');
    expect((await cleanUpProfiles()).expiredCount).toBe(1);
    const { body } = await getJson('/trash', ALICE);
    expect(body.items.map((item: any) => item.token)).toEqual([old]);
    expect((await getAudit())[0]).toMatchObject({
      actor: 'system',
      action: 'profile.expire',
      details: { token: old, owner: 'alice' },
    });
  });

  it('rejects invalid administration requests', async () => {
    const settings = (body: object) =>
      send('put', '/admin/settings', ADMIN, body);
    await settings({ defaultQuotaMb: -1, expiryDays: 1 }).expect(400);
    await settings({ defaultQuotaMb: 1.5, expiryDays: 1 }).expect(400);
    await settings({ defaultQuotaMb: 1, expiryDays: 1e6 }).expect(400);
    await settings({ defaultQuotaMb: 1 }).expect(400);
    await settings([]).expect(400);
    await getJson('/admin/expiry-preview', ADMIN).expect(400);
  });

  async function createToken(
    user: Record<string, string>,
    scope: 'upload' | 'full'
  ) {
    const { body } = await send('post', '/access-tokens', user, {
      name: 'CI',
      scope,
      days: 30,
    }).expect(200);
    return { Authorization: `Bearer ${body.token}` };
  }

  it('lets scripts upload with an access token', async () => {
    const token = await createToken(ALICE, 'upload');
    const { body } = await post(token).send(PAYLOAD).expect(200);
    expect(body).toEqual({
      token: expect.any(String),
      path: `/public/${body.token}/`,
    });
    expect((await getRow(body.token)).owner_id).toBe('alice-id');

    // Nothing else is possible.
    await get(body.token, token).expect(403);
    await del(body.token, token).expect(403);
    await getJson('/me', token).expect(403);
    await getJson('/my-profiles', token).expect(403);
  });

  it('limits what full access tokens can do', async () => {
    const own = await publish(ADMIN);
    const other = await publish(ALICE);
    const token = await createToken(ADMIN, 'full');
    await get(own, token).expect(200);
    await get(other, token).expect(200);
    expect((await getJson('/me', token).expect(200)).body.isAdmin).toBe(false);
    expect((await getJson('/my-profiles', token)).body.total).toBe(1);

    await del(other, token).expect(403);
    await del(own, token).expect(200);
    await getJson('/admin/overview', token).expect(403);
    await getJson('/admin/users', token).expect(403);
    await getJson('/access-tokens', token).expect(403);
    await send('post', '/access-tokens', token, {
      name: 'a',
      scope: 'full',
      days: 1,
    }).expect(403);
    expect((await getAudit()).map((entry: any) => entry.action)).toEqual([
      'profile.delete',
      'profile.open',
      'token.create',
    ]);
  });

  it('refuses access tokens that are not valid anymore', async () => {
    const token = await createToken(ALICE, 'full');
    const expectStatus = (status: number) =>
      getJson('/me', token).expect(status);
    await expectStatus(200);

    await getJson('/me', { Authorization: 'Bearer profiler_a' }).expect(401);
    await getJson('/me', { Authorization: 'Basic YTpi' }).expect(401);
    await getJson('/me', { ...token, ...BOB }).expect(400);

    await pool.query('UPDATE users SET is_blocked = true');
    await expectStatus(403);
    await pool.query('UPDATE users SET is_blocked = false');

    await pool.query('DELETE FROM allowed_groups');
    await expectStatus(403);
    await pool.query("INSERT INTO allowed_groups VALUES ('developers')");

    // Using the token doesn't count as logging in.
    await pool.query(
      "UPDATE users SET last_seen_at = now() - interval '89 days'"
    );
    await expectStatus(200);
    await pool.query(
      "UPDATE users SET last_seen_at = last_seen_at - interval '2 days'"
    );
    await expectStatus(401);
    await getJson('/me', ALICE).expect(200);
    await expectStatus(200);

    await pool.query('UPDATE access_tokens SET expires_at = now()');
    await expectStatus(401);
  });

  it('lists and revokes access tokens', async () => {
    const token = await createToken(ALICE, 'full');
    const { body } = await getJson('/access-tokens', ALICE).expect(200);
    expect(body).toEqual({
      total: 1,
      items: [
        {
          id: expect.any(String),
          name: 'CI',
          scope: 'full',
          createdAt: expect.any(String),
          expiresAt: expect.any(String),
          lastUsedAt: null,
        },
      ],
    });
    const { rows } = await pool.query('SELECT * FROM access_tokens');
    expect(JSON.stringify(rows)).not.toContain(token.Authorization.slice(7));

    const url = `/access-tokens/${body.items[0].id}`;
    await send('delete', url, BOB).expect(404);
    await getJson('/me', token).expect(200);
    await send('delete', url, ALICE).expect(204);
    await getJson('/me', token).expect(401);
  });

  it('validates new access tokens', async () => {
    const create = (body: object) =>
      send('post', '/access-tokens', ALICE, {
        name: 'a',
        scope: 'full',
        days: 1,
        ...body,
      });
    await create({ name: ' ' }).expect(400);
    await create({ scope: 'admin' }).expect(400);
    await create({ days: 0 }).expect(400);
    await create({ days: 366 }).expect(400);
    const responses = await Promise.all(
      Array.from({ length: 23 }, () => create({}))
    );
    expect(responses.filter(({ status }) => status === 200).length).toBe(20);
  });

  it('restores deleted profiles', async () => {
    const token = await publish(ALICE);
    await del(token, ALICE).expect(200);
    await get(token, ALICE).expect(404);
    await del(token, ALICE).expect(404);
    await send('patch', `/profile/${token}`, ALICE, { isKept: true }).expect(
      404
    );
    expect((await getJson('/my-profiles', ALICE)).body.total).toBe(0);
    expect((await getJson('/trash', BOB)).body.total).toBe(0);
    const { body } = await getJson('/trash', ALICE).expect(200);
    expect(body.total).toBe(1);
    const { deletedAt, purgedAt } = body.items[0];
    expect(Date.parse(purgedAt) - Date.parse(deletedAt)).toBe(7 * 86400 * 1000);

    // It still takes space.
    expect((await getJson('/me', ALICE)).body).toMatchObject({
      profileCount: 0,
      usedBytes: PAYLOAD.length,
      trashCount: 1,
      trashBytes: PAYLOAD.length,
    });

    const url = `/trash/${token}/restore`;
    await send('post', url, BOB).expect(403);
    await send('post', url, ALICE).expect(204);
    await send('post', url, ALICE).expect(404);
    await get(token, BOB).expect(200);
  });

  it('deletes profiles of the trash for good', async () => {
    const [first, second, third, other] = [
      await publish(ALICE),
      await publish(ALICE),
      await publish(ALICE),
      await publish(BOB),
    ];
    const kept = await publish(ALICE);
    // This is only for profiles in the trash.
    await send('delete', `/trash/${first}`, ALICE).expect(404);
    await del(first, ALICE).expect(200);
    await del(second, ALICE).expect(200);
    await del(third, ALICE).expect(200);
    await del(other, BOB).expect(200);

    await send('delete', `/trash/${first}`, BOB).expect(403);
    const accessToken = await createToken(ALICE, 'full');
    await send('delete', `/trash/${first}`, accessToken).expect(403);
    await send('delete', '/trash', accessToken).expect(403);
    await send('delete', `/trash/${first}`, ALICE).expect(204);
    expect(listFiles('profiles')).not.toContain(first);
    await send('delete', '/trash', ALICE).expect(200, { count: 2 });
    expect(listFiles('profiles').sort()).toEqual([kept, other].sort());

    await getJson('/admin/trash', ALICE).expect(403);
    await send('delete', '/admin/trash', ALICE).expect(403);
    expect((await getJson('/admin/trash', ADMIN)).body.total).toBe(1);
    await send('delete', '/admin/trash', ADMIN).expect(200, { count: 1 });
    expect(listFiles('profiles')).toEqual([kept]);
  });

  it('empties the trash after a week', async () => {
    const [old, recent] = [await publish(ALICE), await publish(ALICE)];
    await del(old, ALICE).expect(200);
    await del(recent, ALICE).expect(200);
    await pool.query(
      "UPDATE profiles SET deleted_at = now() - interval '8 days' WHERE token = $1",
      [old]
    );
    const { cleanUpProfiles } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../src/self-hosted/clean-up');
    expect((await cleanUpProfiles()).purgedCount).toBe(1);
    expect(listFiles('profiles')).toEqual([recent]);
  });

  it('does not expire restored profiles again right away', async () => {
    const token = await publish(ALICE);
    await pool.query(
      "UPDATE profiles SET created_at = now() - interval '1 year'"
    );
    const { cleanUpProfiles } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../src/self-hosted/clean-up');
    expect((await cleanUpProfiles()).expiredCount).toBe(1);
    await send('post', `/trash/${token}/restore`, ALICE).expect(204);
    expect((await cleanUpProfiles()).expiredCount).toBe(0);
    await get(token, ALICE).expect(200);
  });

  it('answers 404 for tokens that do not look like tokens', async () => {
    await get('..%2F..%2Fetc%2Fpasswd', ALICE).expect(404);
  });

  it('keeps nothing of invalid uploads', async () => {
    await post(ALICE).send('aaaa').expect(400);
    await post(ALICE).send(gzipSync('aaaa')).expect(400);
    await post(ALICE).set('X-Profile-Name', '%').send(PAYLOAD).expect(400);
    expect(listFiles('profiles')).toEqual([]);
    expect(listFiles('tmp')).toEqual([]);
  });

  it('keeps nothing of interrupted uploads', async () => {
    // This uses a socket because nock interferes with http.request.
    const { port } = server.address() as net.AddressInfo;
    const socket = net.connect(port, '127.0.0.1');
    const headers = { ...ALICE, Accept: ACCEPT, 'Content-Length': '1000000' };
    socket.write(
      'POST /compressed-store HTTP/1.1\r\nHost: localhost\r\n' +
        Object.entries(headers)
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join('') +
        '\r\n'
    );
    socket.write(PAYLOAD);

    const waitForTmpFiles = async (count: number) => {
      for (let i = 0; i < 100 && listFiles('tmp').length !== count; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(listFiles('tmp')).toHaveLength(count);
    };
    await waitForTmpFiles(1);
    socket.destroy();
    await waitForTmpFiles(0);
    expect(listFiles('profiles')).toEqual([]);
  });

  it('checks its dependencies in the heartbeat', async () => {
    await supertest(server).get('/__heartbeat__').expect(200);
    fs.renameSync(
      path.join(storagePath, 'profiles'),
      path.join(storagePath, 'gone')
    );
    await supertest(server).get('/__heartbeat__').expect(500);
    fs.renameSync(
      path.join(storagePath, 'gone'),
      path.join(storagePath, 'profiles')
    );
  });
});
