// SPDX-License-Identifier: AGPL-3.0-or-later
import { receiptsPanelState } from './submission-receipts-state';

describe('receiptsPanelState', () => {
  it('shows an error alone, never beside "No submissions yet"', () => {
    expect(receiptsPanelState({ loadFailed: true, rowCount: 0 })).toBe('error');
    expect(receiptsPanelState({ loadFailed: true, rowCount: 5 })).toBe('error');
  });
  it('shows the empty note only after a good load with no rows', () => {
    expect(receiptsPanelState({ loadFailed: false, rowCount: 0 })).toBe('empty');
    expect(receiptsPanelState({ loadFailed: false, rowCount: 2 })).toBe('list');
  });
});
