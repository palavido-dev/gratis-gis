// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  PUBLIC_FEATURE_STREAM_BYTES,
  PUBLIC_FEATURE_STREAM_MS,
  featureStreamBudget,
  parsePagingParams,
  unpagedFeatureReadAllowed,
} from './feature-paging.js';

const CURSOR = '019fd2cb-09b5-7410-8b95-2ae9f635dad7';

describe('parsePagingParams', () => {
  it('returns null when neither param is present, so the read stays whole', () => {
    // This is what every existing caller does, the map renderer
    // included. Anything but null here changes their responses.
    expect(parsePagingParams(undefined, undefined)).toBeNull();
  });

  it('pages on limit alone', () => {
    expect(parsePagingParams('250', undefined)).toEqual({
      pageSize: 250,
      after: null,
    });
  });

  it('pages on cursor alone, at the default size', () => {
    expect(parsePagingParams(undefined, CURSOR)).toEqual({
      pageSize: DEFAULT_PAGE_SIZE,
      after: CURSOR,
    });
  });

  it('treats an empty cursor as the start of the walk', () => {
    expect(parsePagingParams('10', '')).toEqual({ pageSize: 10, after: null });
  });

  // The point of rejecting rather than defaulting: a caller who
  // fat-fingers the limit believes it is holding a bounded read, and
  // would instead receive the whole layer.
  it.each([
    ['abc', 'not a number'],
    ['0', 'below the minimum'],
    ['-5', 'negative'],
    ['1.5', 'fractional'],
    ['', 'empty'],
    [String(MAX_PAGE_SIZE + 1), 'above the maximum'],
  ])('refuses limit=%s (%s)', (limit) => {
    expect(() => parsePagingParams(limit, undefined)).toThrow(
      BadRequestException,
    );
  });

  it('accepts exactly the maximum', () => {
    expect(parsePagingParams(String(MAX_PAGE_SIZE), undefined)).toEqual({
      pageSize: MAX_PAGE_SIZE,
      after: null,
    });
  });

  it('refuses a cursor that is not a feature id', () => {
    // Reaches the engine's ::uuid cast otherwise, turning a caller
    // mistake into a 500.
    expect(() => parsePagingParams(undefined, 'not-a-uuid')).toThrow(
      BadRequestException,
    );
    expect(() =>
      parsePagingParams(undefined, "'; DROP TABLE observation; --"),
    ).toThrow(BadRequestException);
  });
});

describe('unpagedFeatureReadAllowed', () => {
  it('keeps the full stream unless the operator requires pages', () => {
    expect(unpagedFeatureReadAllowed(undefined)).toBe(true);
    expect(unpagedFeatureReadAllowed('')).toBe(true);
    expect(unpagedFeatureReadAllowed('required')).toBe(false);
  });
});

describe('featureStreamBudget', () => {
  it('bounds anonymous reads and leaves signed-in reads alone by default', () => {
    expect(featureStreamBudget('public', {})).toEqual({
      maxBytes: PUBLIC_FEATURE_STREAM_BYTES,
      maxMs: PUBLIC_FEATURE_STREAM_MS,
    });
    expect(featureStreamBudget('signed-in', {})).toEqual({ maxBytes: null, maxMs: null });
  });

  it('applies the shared settings to signed-in reads', () => {
    const env = { GRATIS_FEATURE_QUERY_MAX_BYTES: '1048576', GRATIS_FEATURE_QUERY_MAX_MS: '5000' };
    expect(featureStreamBudget('signed-in', env)).toEqual({ maxBytes: 1048576, maxMs: 5000 });
  });

  it('lets the shared settings tighten the public bound but never loosen it', () => {
    expect(
      featureStreamBudget('public', { GRATIS_FEATURE_QUERY_MAX_BYTES: '1048576', GRATIS_FEATURE_QUERY_MAX_MS: '5000' }),
    ).toEqual({ maxBytes: 1048576, maxMs: 5000 });
    expect(
      featureStreamBudget('public', {
        GRATIS_FEATURE_QUERY_MAX_BYTES: String(PUBLIC_FEATURE_STREAM_BYTES * 8),
        GRATIS_FEATURE_QUERY_MAX_MS: '0',
      }),
    ).toEqual({ maxBytes: PUBLIC_FEATURE_STREAM_BYTES, maxMs: PUBLIC_FEATURE_STREAM_MS });
  });

  it('sets the public bound on its own with the public settings', () => {
    const env = {
      GRATIS_FEATURE_QUERY_MAX_BYTES: '1000',
      GRATIS_PUBLIC_FEATURE_QUERY_MAX_BYTES: '2000',
      GRATIS_PUBLIC_FEATURE_QUERY_MAX_MS: '0',
    };
    expect(featureStreamBudget('public', env)).toEqual({ maxBytes: 2000, maxMs: null });
    expect(featureStreamBudget('signed-in', env)).toEqual({ maxBytes: 1000, maxMs: null });
  });

  it('lifts a bound with 0 and ignores a malformed value', () => {
    expect(featureStreamBudget('public', { GRATIS_PUBLIC_FEATURE_QUERY_MAX_BYTES: '0' }).maxBytes).toBeNull();
    expect(featureStreamBudget('signed-in', { GRATIS_FEATURE_QUERY_MAX_BYTES: '0' }).maxBytes).toBeNull();
    for (const bad of ['-5', '1e9', 'lots', '12.5', ' ']) {
      expect(featureStreamBudget('public', { GRATIS_PUBLIC_FEATURE_QUERY_MAX_MS: bad }).maxMs).toBe(
        PUBLIC_FEATURE_STREAM_MS,
      );
      expect(featureStreamBudget('signed-in', { GRATIS_FEATURE_QUERY_MAX_MS: bad }).maxMs).toBeNull();
    }
  });
});
