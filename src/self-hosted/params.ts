/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Validation of what the management pages send.

import type { Context } from 'koa';

import { BadRequestError } from '../utils/errors';

export type PageOptions<Sort> = Readonly<{
  search: string;
  sort: Sort;
  descending: boolean;
  limit: number;
  offset: number;
}>;

// PostgreSQL integers can't be larger.
const MAX_INTEGER = 2 ** 31 - 1;

export function parseInteger(value: unknown, name: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_INTEGER
  ) {
    throw new BadRequestError(`'${name}' has to be a positive integer.`);
  }
  return value;
}

export function parseString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new BadRequestError(`'${name}' has to be a string.`);
  }
  return value.trim();
}

export function parseBoolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new BadRequestError(`'${name}' has to be a boolean.`);
  }
  return value;
}

export function parseQuota(value: unknown): number | null {
  return value === null ? null : parseInteger(value, 'quotaMb');
}

export function getBody(ctx: Context): Record<string, unknown> {
  const { body } = ctx.request;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('The body has to be a JSON object.');
  }
  return body;
}

export function getPageOptions<Sort extends string>(
  ctx: Context,
  sorts: Record<Sort, string>,
  defaultSort: Sort
): PageOptions<Sort> {
  const params = ctx.URL.searchParams;
  const sort = params.get('sort') ?? defaultSort;
  const limit = Number(params.get('limit') ?? 50);
  if (!Object.hasOwn(sorts, sort)) {
    throw new BadRequestError(`This can't be sorted by '${sort}'.`);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new BadRequestError('The limit has to be between 1 and 200.');
  }
  return {
    search: (params.get('search') ?? '').replaceAll('\0', ''),
    sort: sort as Sort,
    descending: params.get('order') !== 'asc',
    limit,
    offset: parseInteger(Number(params.get('offset') ?? 0), 'offset'),
  };
}
