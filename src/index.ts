/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Import dotenv configuration as early as possible, so that other modules that
// depend on environment variables can access the values specified in .env.
import './dotenv';
import { AddressInfo } from 'net';
import { setTimeout } from 'timers/promises';
import { createApp } from './app';
import { config } from './config';
import { getLogger } from './log';
import { closePool, migrateDatabase } from './self-hosted/database';
import { scheduleDiskSpaceCheck } from './self-hosted/disk-space';
import { scheduleCleanUp } from './self-hosted/clean-up';
import { FilesystemStorage } from './self-hosted/filesystem-storage';

const log = getLogger('index');
const app = createApp();

// The database may be starting at the same time as us.
async function migrateDatabaseWhenReady() {
  const maxAttempts = 15;
  for (let attempt = 1; ; attempt++) {
    try {
      await migrateDatabase();
      return;
    } catch (error) {
      if (attempt === maxAttempts) {
        throw error;
      }
      log.warn('database_not_ready', String(error));
      await setTimeout(2000);
    }
  }
}

async function start() {
  if (config.selfHosted) {
    await new FilesystemStorage(config.storagePath).initialize();
    await migrateDatabaseWhenReady();
  }

  const stopTasks = config.selfHosted
    ? [scheduleCleanUp(), scheduleDiskSpaceCheck()]
    : [];
  const server = app.listen(config.httpPort);
  log.info('server_started', { port: (server.address() as AddressInfo).port });

  function gracefulExit() {
    log.info('server_exit', 'Received exit request. Closing app...');

    stopTasks.forEach((stop) => stop());
    server.close((err) => {
      if (err) {
        log.error('server_exit_error', err);
      }
      if (config.selfHosted) {
        closePool();
      }
    });
  }

  process.on('SIGINT', gracefulExit);
  process.on('SIGTERM', gracefulExit);
}

start().catch((error) => {
  log.critical('server_start_error', { error, stack: error.stack });
  process.exit(1);
});
