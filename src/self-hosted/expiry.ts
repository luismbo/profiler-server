/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getLogger } from '../log';
import { SYSTEM_ACTOR } from './audit';
import { deleteProfile, getExpiredTokens } from './profiles';

const CHECK_INTERVAL_MS = 60 * 60 * 1000;

export async function deleteExpiredProfiles(): Promise<number> {
  const log = getLogger('self-hosted.expiry');
  let count = 0;
  for (const token of await getExpiredTokens()) {
    try {
      if (await deleteProfile(token, SYSTEM_ACTOR, 'profile.expire')) {
        count++;
      }
    } catch (error) {
      log.error('delete_error', String(error));
    }
  }
  if (count) {
    log.info('deleted', `Deleted ${count} expired profiles.`);
  }
  return count;
}

/**
 * Regularly deletes expired profiles. Returns a function that stops this.
 */
export function scheduleExpiry(): () => void {
  const run = () =>
    deleteExpiredProfiles().catch((error) => {
      getLogger('self-hosted.expiry').error('expiry_error', String(error));
    });
  const interval = setInterval(run, CHECK_INTERVAL_MS);
  run();
  return () => clearInterval(interval);
}
