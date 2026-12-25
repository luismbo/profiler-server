/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getLogger } from '../log';
import { SYSTEM_ACTOR } from './audit';
import {
  getExpiredTokens,
  getPurgeableTokens,
  purgeProfile,
  trashProfile,
} from './profiles';

const CHECK_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Moves expired profiles to the trash, and deletes the ones that have been there
 * for long enough.
 */
export async function cleanUpProfiles() {
  const log = getLogger('self-hosted.expiry');

  async function runForEach(
    tokens: string[],
    callback: (token: string) => Promise<boolean>
  ) {
    let count = 0;
    for (const token of tokens) {
      try {
        if (await callback(token)) {
          count++;
        }
      } catch (error) {
        log.error('delete_error', String(error));
      }
    }
    return count;
  }

  const purgedCount = await runForEach(await getPurgeableTokens(), (token) =>
    purgeProfile(token, SYSTEM_ACTOR)
  );
  const expiredCount = await runForEach(await getExpiredTokens(), (token) =>
    trashProfile(token, SYSTEM_ACTOR, 'profile.expire')
  );
  if (purgedCount || expiredCount) {
    log.info('cleaned_up', { purgedCount, expiredCount });
  }
  return { purgedCount, expiredCount };
}

/**
 * Regularly cleans up. Returns a function that stops this.
 */
export function scheduleCleanUp(): () => void {
  const run = () =>
    cleanUpProfiles().catch((error) => {
      getLogger('self-hosted.expiry').error('expiry_error', String(error));
    });
  const interval = setInterval(run, CHECK_INTERVAL_MS);
  run();
  return () => clearInterval(interval);
}
