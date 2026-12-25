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
    await pool.query('TRUNCATE users, profiles, profile_views, audit_log');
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
    expect(listFiles('profiles')).toEqual([]);

    const token2 = await publish(ALICE);
    await get(token2, BOB).expect(200);
    await del(token2, ADMIN).expect(200);

    const { rows } = await pool.query('SELECT * FROM audit_log ORDER BY id');
    expect(rows).toMatchObject([
      { actor_username: 'alice', action: 'profile.delete', details: { token } },
      {
        actor_username: 'admin@example.org',
        action: 'profile.delete',
        details: { token: token2, owner_id: 'alice-id' },
      },
    ]);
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
