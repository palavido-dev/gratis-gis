// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What the Receipts panel shows. One state at a time: a failed load
 * must not also say "No submissions yet", which would be untrue.
 */
export function receiptsPanelState(args: {
  loadFailed: boolean;
  rowCount: number;
}): 'error' | 'empty' | 'list' {
  if (args.loadFailed) return 'error';
  return args.rowCount === 0 ? 'empty' : 'list';
}
