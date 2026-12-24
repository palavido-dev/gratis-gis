// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The state of a move to GratisGIS, kept per layer on the item (server owned, see item-data-lock.ts).
// The rules live here as plain functions so the add-in and the tests read one table.

import type {
  DataLayerMoveState,
  DataLayerMoveStateName,
  DataLayerMoveStep,
} from '@gratis-gis/shared-types';

export const MOVE_STATES: readonly DataLayerMoveStateName[] = [
  'copying',
  'copied',
  'verified',
  'switched',
  'switchedBack',
];

/** Where each state may go next. A layer nobody has moved may only start copying. */
const NEXT: Readonly<Record<DataLayerMoveStateName | 'none', readonly DataLayerMoveStateName[]>> = {
  none: ['copying'],
  // Copying again is a restart or a resume. A copy that stopped part way stays here, which is how the layer
  // stays marked incomplete.
  copying: ['copying', 'copied'],
  copied: ['copying', 'verified'],
  // A late edit in the source sends a verified layer back to copying.
  verified: ['copying', 'switched'],
  switched: ['switchedBack'],
  switchedBack: ['copying'],
};

const HISTORY_LIMIT = 100;
const NOTE_LIMIT = 500;

export function isMoveStateName(v: unknown): v is DataLayerMoveStateName {
  return typeof v === 'string' && (MOVE_STATES as readonly string[]).includes(v);
}

/** What a person may do from here, for the screen. */
export function nextMoveStates(current: DataLayerMoveState | undefined): readonly DataLayerMoveStateName[] {
  return NEXT[current?.state ?? 'none'];
}

/** True when the layer must not be offered as moved or switched to. */
export function isIncompleteMove(current: DataLayerMoveState | undefined): boolean {
  return current?.state === 'copying';
}

export class MoveTransitionError extends Error {}

const REFUSALS: Partial<Record<DataLayerMoveStateName, string>> = {
  copied: 'A layer is marked copied only after a copy of it has been started.',
  verified: 'A layer can be marked verified only after it has been copied.',
  switched: 'A layer can be switched only after its copy has been verified. A copy that is still running or not yet checked is incomplete.',
  switchedBack: 'Only a layer that has been switched can be switched back.',
};

/** The next move state after one step, or a plain refusal. Pure. */
export function stepMoveState(
  current: DataLayerMoveState | undefined,
  to: DataLayerMoveStateName,
  who: { id: string; name?: string },
  now: Date,
  note?: string,
): DataLayerMoveState {
  const from = current?.state ?? 'none';
  if (!NEXT[from].includes(to)) {
    const why = REFUSALS[to] ?? 'A layer can only start a move by copying.';
    const where = from === 'none' ? 'not been moved yet' : `${from}`;
    throw new MoveTransitionError(`The layer is ${where === 'not been moved yet' ? where : `marked ${where}`}, so it cannot go to ${to}. ${why}`);
  }
  const step: DataLayerMoveStep = {
    state: to,
    at: now.toISOString(),
    by: who.id,
    ...(who.name ? { byName: who.name } : {}),
    ...(note && note.trim() ? { note: note.trim().slice(0, NOTE_LIMIT) } : {}),
  };
  const history = [...(current?.history ?? []), step].slice(-HISTORY_LIMIT);
  return { state: to, history };
}
