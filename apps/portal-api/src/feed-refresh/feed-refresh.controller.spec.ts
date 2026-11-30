// SPDX-License-Identifier: AGPL-3.0-or-later
import { FeedRefreshController } from './feed-refresh.controller.js';

describe('the preview endpoint', () => {
  it('is rate limited, so it cannot be used to make the server fetch without end', () => {
    const handler = FeedRefreshController.prototype.preview;
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(6);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
  });
});
