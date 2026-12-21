// SPDX-License-Identifier: AGPL-3.0-or-later
import { nextValveNumbers } from './network-valve-numbers';

const ids = (...x: string[]) => x.map((id) => ({ id }));
const answer = (close: string[], widened: string[] = [], end: string[] = [], closed: string[] = []) => ({
  valvesToClose: ids(...close),
  widenedAcross: ids(...widened),
  endOfLine: ids(...end),
  alreadyClosed: ids(...closed),
});

describe('nextValveNumbers', () => {
  it('numbers valves in list order, shut-off list first', () => {
    expect(nextValveNumbers({}, answer(['a', 'b'], ['w'], ['e'], ['c']))).toEqual({ a: 1, b: 2, e: 3, w: 4, c: 5 });
  });

  it('keeps every number when a valve is marked stuck and new valves appear', () => {
    const first = nextValveNumbers({}, answer(['a', 'b', 'c']));
    // b will not turn: it moves to the widened list and two valves further out take its place.
    const second = nextValveNumbers(first, answer(['a', 'c', 'x', 'y'], ['b']));
    expect(second).toEqual({ a: 1, b: 2, c: 3, x: 4, y: 5 });
  });

  it('starts again from nothing for a new spot', () => {
    expect(nextValveNumbers({}, answer(['q']))).toEqual({ q: 1 });
  });
});
