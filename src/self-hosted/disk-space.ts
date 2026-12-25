/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Warns administrators when the volume holding the profiles is almost full.

import fs from 'fs';

import { config } from '../config';
import { getLogger } from '../log';

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Consider that there's enough space again only when it's this much above the
// limit, so that being around it doesn't cause many alerts.
const RECOVERY_RATIO = 1.2;

export type DiskSpace = Readonly<{
  freeBytes: number;
  totalBytes: number;
  isLow: boolean;
}>;

export async function getDiskSpace(): Promise<DiskSpace> {
  const { bavail, blocks, bsize } = await fs.promises.statfs(
    config.storagePath
  );
  return {
    freeBytes: bavail * bsize,
    totalBytes: blocks * bsize,
    isLow: getFreePercent(bavail, blocks) < config.lowDiskPercent,
  };
}

function getFreePercent(free: number, total: number): number {
  return (free / total) * 100;
}

async function sendAlert(text: string): Promise<void> {
  if (!config.alertWebhookUrl) {
    return;
  }
  const response = await fetch(config.alertWebhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`The webhook answered with status ${response.status}.`);
  }
}

/**
 * Returns a function that checks the space, and sends an alert when it becomes
 * low, once a day while it stays so, and when there's enough again.
 */
export function createDiskSpaceCheck(
  getSpace: () => Promise<DiskSpace> = getDiskSpace
) {
  const log = getLogger('self-hosted.disk-space');
  let lastAlertTime: number | null = null;

  return async () => {
    const { freeBytes, totalBytes, isLow } = await getSpace();
    const percent = getFreePercent(freeBytes, totalBytes);
    const gib = (freeBytes / 1024 ** 3).toFixed(1);
    const link = config.publicUrl ? ` ${config.publicUrl}/manage/admin/` : '';
    const now = Date.now();

    // The time only changes once the alert was sent, otherwise the next check
    // tries again.
    if (isLow) {
      if (
        lastAlertTime === null ||
        now - lastAlertTime >= REMINDER_INTERVAL_MS
      ) {
        const text = `The Firefox Profiler is running out of disk space: ${gib} GiB free (${percent.toFixed(1)}%).${link}`;
        log.warn('low_disk_space', text);
        await sendAlert(text);
        lastAlertTime = now;
      }
    } else if (
      lastAlertTime !== null &&
      percent >= config.lowDiskPercent * RECOVERY_RATIO
    ) {
      const text = `The Firefox Profiler has enough disk space again: ${gib} GiB free (${percent.toFixed(1)}%).`;
      log.info('enough_disk_space', text);
      await sendAlert(text);
      lastAlertTime = null;
    }
  };
}

/**
 * Regularly checks the space. Returns a function that stops this.
 */
export function scheduleDiskSpaceCheck(): () => void {
  const check = createDiskSpaceCheck();
  const run = () =>
    check().catch((error) => {
      // Don't log the URL of the webhook, which is usually secret.
      getLogger('self-hosted.disk-space').error(
        'check_error',
        String(error?.message)
      );
    });
  const interval = setInterval(run, CHECK_INTERVAL_MS);
  run();
  return () => clearInterval(interval);
}
