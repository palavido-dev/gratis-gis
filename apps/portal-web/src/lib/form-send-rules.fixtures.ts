// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One list of the messages and status codes that decide whether a stored
 * form response was refused or is only waiting. Both copies of the rules
 * are tested against it: the page's (form-offline.ts, in
 * form-offline.spec.ts) and the background sender's (public/sw.js, in
 * sw-forms-drain.spec.ts). Add a case here and both are checked.
 */

/** Stored reasons that are NOT a refusal: the response is only waiting. */
export const WAITING_REASONS: readonly string[] = [
  '502 Bad Gateway',
  '500 {"message":"x"}',
  '503',
  '401 Unauthorized',
  '408 Request Timeout',
  '429 Too Many Requests',
  'Upload failed: HTTP 502',
  'Upload failed: HTTP 503',
  'Upload failed: HTTP 429',
  'Failed to fetch',
  'NetworkError when attempting to fetch resource.',
  'Load failed',
  'The request timed out.',
  'The network connection was lost.',
];

/** Stored reasons that are a real refusal (or say nothing): never sent again by itself. */
export const REFUSAL_REASONS: ReadonlyArray<string | undefined> = [
  '422 {"message":"color is not one of the choices"}',
  'color: not one of the choices',
  '400 Bad Request',
  '409 Conflict',
  'Upload failed: HTTP 403',
  'Upload failed: HTTP 413',
  '422 timed out waiting for the choices',
  'Choice list timed out',
  'color: network error',
  undefined,
  '',
];

export type SendClass = 'ok' | 'signin' | 'retry' | 'refused';

/** What each server status means for a send. */
export const STATUS_CLASSES: ReadonlyArray<readonly [number, SendClass]> = [
  [200, 'ok'],
  [201, 'ok'],
  [401, 'signin'],
  [408, 'retry'],
  [429, 'retry'],
  [500, 'retry'],
  [502, 'retry'],
  [503, 'retry'],
  [504, 'retry'],
  [400, 'refused'],
  [403, 'refused'],
  [404, 'refused'],
  [409, 'refused'],
  [413, 'refused'],
  [422, 'refused'],
];
