/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import nock from 'nock';

describe('disk space alerts', () => {
  const HOUR = 60 * 60 * 1000;

  function setup() {
    process.env.ALERT_WEBHOOK_URL = 'https://alerts.example.org/hook';
    process.env.PUBLIC_URL = 'https://profiler.example.org';
    jest.resetModules();
    const { createDiskSpaceCheck } =
      // The configuration is loaded when importing this.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../src/self-hosted/disk-space');

    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const now = jest.spyOn(Date, 'now').mockReturnValue(0);
    let percent = 50;
    let status = 200;
    const alerts: string[] = [];
    nock('https://alerts.example.org')
      .persist()
      .post('/hook')
      .reply((_uri, body) => {
        alerts.push((body as { text: string }).text);
        return [status];
      });
    const check = createDiskSpaceCheck(async () => ({
      freeBytes: percent * 1024 ** 3,
      totalBytes: 100 * 1024 ** 3,
      isLow: percent < 10,
    }));
    return {
      alerts,
      setStatus: (newStatus: number) => (status = newStatus),
      async checkAt(hours: number, newPercent: number) {
        now.mockReturnValue(hours * HOUR);
        percent = newPercent;
        await check();
        return alerts.length;
      },
    };
  }

  afterEach(() => {
    delete process.env.ALERT_WEBHOOK_URL;
    delete process.env.PUBLIC_URL;
    nock.cleanAll();
  });

  it('alerts once, reminds daily and tells about the recovery', async () => {
    const { alerts, checkAt } = setup();
    expect(await checkAt(0, 50)).toBe(0);
    expect(await checkAt(1, 9)).toBe(1);
    expect(await checkAt(2, 8)).toBe(1);
    // Hovering around the limit isn't a recovery.
    expect(await checkAt(3, 11)).toBe(1);
    expect(await checkAt(4, 9)).toBe(1);
    expect(await checkAt(25, 9)).toBe(2);
    expect(await checkAt(26, 40)).toBe(3);
    expect(await checkAt(27, 40)).toBe(3);
    expect(await checkAt(28, 5)).toBe(4);
    expect(alerts[0]).toBe(
      'The Firefox Profiler is running out of disk space: 9.0 GiB free (9.0%). https://profiler.example.org/manage/admin/'
    );
    expect(alerts[2]).toContain('enough disk space again: 40.0 GiB');
  });

  it('tries again when the webhook fails', async () => {
    const { checkAt, setStatus } = setup();
    setStatus(500);
    await expect(checkAt(0, 5)).rejects.toThrow('status 500');
    setStatus(200);
    expect(await checkAt(1, 5)).toBe(2);
    expect(await checkAt(2, 5)).toBe(2);
  });
});
