// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DataLayerMoveState } from '@gratis-gis/shared-types';

import { isIncompleteMove, MoveTransitionError, nextMoveStates, stepMoveState } from './move-state.js';

const who = { id: 'u1', name: 'matt' };
const t0 = new Date('2026-12-24T10:00:00Z');

function walk(...states: Array<Parameters<typeof stepMoveState>[1]>): DataLayerMoveState {
  let cur: DataLayerMoveState | undefined;
  for (const s of states) cur = stepMoveState(cur, s, who, t0);
  return cur!;
}

describe('move state', () => {
  it('starts only by copying, and goes forward one step at a time', () => {
    expect(nextMoveStates(undefined)).toEqual(['copying']);
    const s = walk('copying', 'copied', 'verified', 'switched');
    expect(s.state).toBe('switched');
    expect(s.history.map((h) => h.state)).toEqual(['copying', 'copied', 'verified', 'switched']);
    expect(s.history[0]).toMatchObject({ by: 'u1', byName: 'matt', at: '2026-12-24T10:00:00.000Z' });
  });

  it('refuses a step that skips ahead, and says why in plain words', () => {
    expect(() => stepMoveState(undefined, 'verified', who, t0)).toThrow(MoveTransitionError);
    expect(() => stepMoveState(undefined, 'switched', who, t0)).toThrow(/not been moved yet/);
    expect(() => walk('copying', 'switched')).toThrow(/still running or not yet checked is incomplete/);
    expect(() => walk('copying', 'copied', 'switched')).toThrow(/verified/);
    expect(() => walk('copying', 'copied', 'verified', 'switchedBack')).toThrow(/switched can be switched back/);
  });

  it('keeps a copy that stopped part way marked copying, and lets it resume', () => {
    const s = walk('copying');
    expect(isIncompleteMove(s)).toBe(true);
    expect(nextMoveStates(s)).toEqual(['copying', 'copied']);
    expect(walk('copying', 'copying', 'copied').state).toBe('copied');
    expect(isIncompleteMove(walk('copying', 'copied'))).toBe(false);
  });

  it('sends a verified layer back to copying when the source changed, and a switched one only back', () => {
    expect(walk('copying', 'copied', 'verified', 'copying').state).toBe('copying');
    expect(() => walk('copying', 'copied', 'verified', 'switched', 'copying')).toThrow(/cannot go to copying/);
    expect(walk('copying', 'copied', 'verified', 'switched', 'switchedBack', 'copying').state).toBe('copying');
  });

  it('keeps a trimmed note and the last hundred steps', () => {
    const s = stepMoveState(undefined, 'copying', who, t0, '  gap rows read as the instant after  ');
    expect(s.history[0]!.note).toBe('gap rows read as the instant after');
    let cur: DataLayerMoveState | undefined = s;
    for (let i = 0; i < 150; i++) cur = stepMoveState(cur, 'copying', who, t0);
    expect(cur!.history).toHaveLength(100);
  });
});
