// SPDX-License-Identifier: AGPL-3.0-or-later

import { analysisFailure } from './analysis-failure';

describe('analysisFailure', () => {
  it('returns the stamped reason for a failed layer', () => {
    expect(
      analysisFailure({ processingState: 'failed', processingError: 'No lines.' }),
    ).toBe('No lines.');
  });
  it('falls back to a plain sentence when no reason was stamped', () => {
    expect(analysisFailure({ processingState: 'failed' })).toContain('did not finish');
  });
  it('is null for a healthy layer or odd input', () => {
    expect(analysisFailure({ version: 3, layers: [] })).toBeNull();
    expect(analysisFailure(null)).toBeNull();
    expect(analysisFailure('x')).toBeNull();
  });
});
