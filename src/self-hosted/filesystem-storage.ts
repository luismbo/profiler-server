/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Stores profiles as files in a directory. Uploads are written to a temporary
// file which is only moved to its final name once it's complete, so that a
// partial profile is never served.

import fs from 'fs';
import path from 'path';
import { Writable } from 'stream';

import { BadRequestError, NotFoundError } from '../utils/errors';

// The alphabet and length of the tokens generated in routes/publish.ts. Tokens
// come from URLs and are used as file names, so they have to be checked.
const TOKEN_REGEXP = /^[0-9a-z]{39}$/;

class AtomicFileWriteStream extends Writable {
  _finalPath: string;
  _tmpPath: string;
  _file: fs.promises.FileHandle | null = null;

  constructor(tmpPath: string, finalPath: string) {
    super();
    this._tmpPath = tmpPath;
    this._finalPath = finalPath;
  }

  _construct(callback: (error?: Error | null) => void) {
    fs.promises.open(this._tmpPath, 'wx').then((file) => {
      this._file = file;
      callback();
    }, callback);
  }

  _write(
    chunk: Buffer,
    _encoding: string,
    callback: (error?: Error | null) => void
  ) {
    // Unlike write(), appendFile() always writes the whole chunk.
    this._file!.appendFile(chunk).then(() => callback(), callback);
  }

  _final(callback: (error?: Error | null) => void) {
    this._commit().then(() => callback(), callback);
  }

  async _commit() {
    const file = this._file!;
    await file.sync();
    this._file = null;
    await file.close();
    await fs.promises.rename(this._tmpPath, this._finalPath);
  }

  _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void
  ): void {
    this._cleanUp().then(
      () => callback(error),
      (cleanUpError) => callback(error ?? cleanUpError)
    );
  }

  async _cleanUp() {
    if (this._file) {
      await this._file.close();
      this._file = null;
    }
    // This is a no-op after a successful upload, as the file has been moved.
    await fs.promises.rm(this._tmpPath, { force: true });
  }
}

export class FilesystemStorage {
  _profilesPath: string;
  _tmpPath: string;

  constructor(storagePath: string) {
    this._profilesPath = path.join(storagePath, 'profiles');
    this._tmpPath = path.join(storagePath, 'tmp');
  }

  /**
   * This has to be called at startup, before accepting requests.
   */
  async initialize(): Promise<void> {
    await fs.promises.mkdir(this._profilesPath, { recursive: true });
    await fs.promises.mkdir(this._tmpPath, { recursive: true });

    // Remove what's left of the uploads interrupted by a crash. Recent files
    // may be uploads handled by another replica.
    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of await fs.promises.readdir(this._tmpPath)) {
      const tmpFile = path.join(this._tmpPath, name);
      const stat = await fs.promises.stat(tmpFile).catch(() => null);
      if (stat && stat.mtimeMs < oneDayAgo) {
        await fs.promises.rm(tmpFile, { force: true });
      }
    }
  }

  _getProfilePath(profileToken: string): string {
    if (!TOKEN_REGEXP.test(profileToken)) {
      throw new BadRequestError('The profile token is invalid.');
    }
    return path.join(this._profilesPath, profileToken);
  }

  async ping(): Promise<void> {
    await fs.promises.access(
      this._profilesPath,
      fs.constants.R_OK | fs.constants.W_OK
    );
  }

  getWriteStreamForFile(profileToken: string): Writable {
    return new AtomicFileWriteStream(
      path.join(this._tmpPath, profileToken),
      this._getProfilePath(profileToken)
    );
  }

  async openFile(
    profileToken: string
  ): Promise<{ stream: fs.ReadStream; size: number }> {
    const profilePath = this._getProfilePath(profileToken);
    let file;
    try {
      file = await fs.promises.open(profilePath, 'r');
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        throw new NotFoundError('This profile does not exist.');
      }
      throw error;
    }
    const { size } = await file.stat();
    return { stream: file.createReadStream(), size };
  }

  async deleteFile(profileToken: string): Promise<void> {
    await fs.promises.rm(this._getProfilePath(profileToken), { force: true });
  }
}
