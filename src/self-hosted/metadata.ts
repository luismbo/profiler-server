/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Context } from 'koa';

import { BadRequestError } from '../utils/errors';

const MAX_LENGTH = 1000;

// Header values can't hold arbitrary characters, so the frontend encodes them
// with encodeURIComponent.
function getEncodedHeader(ctx: Context, header: string): string | null {
  let value;
  try {
    value = decodeURIComponent(ctx.get(header));
  } catch {
    throw new BadRequestError(`The header '${header}' is badly encoded.`);
  }
  // PostgreSQL doesn't support the null character.
  return value.replaceAll('\0', '').slice(0, MAX_LENGTH) || null;
}

export function getProfileMetadata(ctx: Context): {
  name: string | null;
  product: string | null;
} {
  return {
    name: getEncodedHeader(ctx, 'x-profile-name'),
    product: getEncodedHeader(ctx, 'x-profile-product'),
  };
}
