// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The state of a move to GratisGIS, kept per layer on the item (server owned, see item-data-lock.ts).
// The rules live here as plain functions so the add-in and the tests read one table.
//
// Each step names the state the client saw (`from`), so two people or a retry cannot race. The steps copied,
// verified and switched record what the layer looked like (copy job, syncVersion, attachment edits) and the
// next step is refused when the layer no longer matches: a verified label cannot outlive the data it
// described, and nothing is marked copied without a finished copy.

import { ROW_HASH_SPEC } from './row-hash.js';
import type {
  DataLayerMoveEvidence,
  DataLayerMoveState,
  DataLayerMoveStateName,
  DataLayerMoveStep,
  DataLayerMoveSummary,
} from '@gratis-gis/shared-types';

export const MOVE_STATES: readonly DataLayerMoveStateName[] = [
  'copying',
  'copied',
  'verified',
  'switched',
  'switchedBack',
  'abandoned',
];

/** Where each state may go next. A layer nobody has moved may only start copying. */
const NEXT: Readonly<Record<DataLayerMoveStateName | 'none', readonly DataLayerMoveStateName[]>> = {
  none: ['copying'],
  // Copying again is a restart or a resume. A copy that stopped part way stays here, which is how the layer
  // stays marked incomplete.
  copying: ['copying', 'copied', 'abandoned'],
  copied: ['copying', 'verified', 'abandoned'],
  // A late edit in the source sends a verified layer back to copying.
  verified: ['copying', 'switched', 'abandoned'],
  switched: ['switchedBack'],
  switchedBack: ['copying'],
  // A dead copy: the history stays, the layer counts as not moved, and the person may start again.
  abandoned: ['copying'],
};

/** States a person leaves with no run to name: nothing is running. */
const FRESH_START: ReadonlySet<DataLayerMoveStateName | 'none'> = new Set(['none', 'abandoned', 'switchedBack']);

const HISTORY_LIMIT = 100;
const NOTE_LIMIT = 500;
const SOURCE_POINT_LIMIT = 200;
/** Someone else's copy that was active within this long needs an explicit take over. */
export const TAKE_OVER_AFTER_MS = 60 * 60 * 1000;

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

/** A refusal the person can act on: the step is not allowed from here, or the layer changed. */
export class MoveTransitionError extends Error {}

/** The client's view was out of date: the layer is not in the state it said. */
export class MoveStaleError extends MoveTransitionError {}

const REFUSALS: Partial<Record<DataLayerMoveStateName, string>> = {
  copied: 'A layer is marked copied only after a copy of it has been started.',
  verified: 'A layer can be marked verified only after it has been copied.',
  switched: 'A layer can be switched only after its copy has been verified. A copy that is still running or not yet checked is incomplete.',
  switchedBack: 'Only a layer that has been switched can be switched back.',
  abandoned: 'Only a copy that has been started, and not switched, can be abandoned.',
};

/** The row hash spec this server knows. A client that compared with another one is refused. */
export const MOVE_HASH_SPEC = String(ROW_HASH_SPEC);

/** What the server read from the layer and its copy job when the step arrived. */
export interface MoveFacts {
  /** The number of live rows in the layer now. Verified is refused unless the client compared exactly these. */
  liveRows: number;
  /** A fresh id for a new copy run (the caller makes it, so this module stays pure). */
  newRunId: string;
  /** The layer's syncVersion now. */
  syncVersion: number;
  /** The layer's attachmentEdits now. */
  attachmentEdits: number;
  /** The layer's copy point job, when it has one. */
  copyJobId?: string;
  /** The syncVersion and attachmentEdits the last copy stamped at its commit. Copied is refused when the layer has moved on from them. */
  copyPointSyncVersion?: number;
  copyPointAttachmentEdits?: number;
  /** That job, when found on this layer. */
  job?: { status: string; startedAt: string } | null;
}

export interface MoveRequest {
  to: DataLayerMoveStateName;
  /** The state the client last saw: 'none' for a layer with no move. */
  from: DataLayerMoveStateName | 'none';
  /** Explicit choice to continue another person's copy that was active in the last hour. */
  takeOver?: boolean;
  /** The run id from the copying step. Needed on every step of a run. */
  runId?: string;
  note?: string;
  summary?: DataLayerMoveSummary;
  /** Where the source stood before the export read anything. Kept on the copied step. */
  sourcePoint?: string;
  /** A repeat from copied or verified names the run it leaves in runId and may propose the id of the new run here. */
  nextRunId?: string;
}

function who(step: DataLayerMoveStep | undefined): string {
  return step ? `${step.byName ?? step.by} at ${step.at}` : 'nobody';
}

function evidenceNow(f: MoveFacts): DataLayerMoveEvidence {
  return {
    ...(f.copyJobId ? { copyJobId: f.copyJobId } : {}),
    syncVersion: f.syncVersion,
    attachmentEdits: f.attachmentEdits,
  };
}

function sameEvidence(a: DataLayerMoveEvidence | undefined, b: DataLayerMoveEvidence): boolean {
  return !!a && a.copyJobId === b.copyJobId && a.syncVersion === b.syncVersion && a.attachmentEdits === b.attachmentEdits;
}

function lastStep(current: DataLayerMoveState | undefined, state?: DataLayerMoveStateName): DataLayerMoveStep | undefined {
  const h = current?.history ?? [];
  for (let i = h.length - 1; i >= 0; i--) if (!state || h[i]!.state === state) return h[i];
  return undefined;
}

/**
 * The next move state after one step, or a plain refusal. Pure. `changed` is false when the step repeats
 * one the same person already made from the same state (a retry after a lost answer): nothing is added.
 */
export function stepMoveState(
  current: DataLayerMoveState | undefined,
  req: MoveRequest,
  by: { id: string; name?: string },
  now: Date,
  facts: MoveFacts,
): { state: DataLayerMoveState; changed: boolean } {
  const here = current?.state ?? 'none';
  const last = lastStep(current);

  // A retry: this person already took this very step from this very state. Answer as before.
  if (req.to !== req.from && here === req.to && last?.by === by.id && last.from === req.from) {
    return { state: current!, changed: false };
  }
  if (here !== req.from) {
    throw new MoveStaleError(
      `The layer is now ${here === 'none' ? 'not part of a move' : `marked ${here}`} (last step by ${who(last)}), not ${req.from === 'none' ? 'unmoved' : req.from} as your copy of the screen said. Reload it and decide again.`,
    );
  }
  // Every step of a run names the run. A fresh start (from none, abandoned or switched back) has none yet.
  if (current?.runId && !FRESH_START.has(here) && req.runId !== current.runId) {
    throw new MoveStaleError(
      `This is not the copy run you started: the layer's current run was begun by ${who(lastStep(current, 'copying'))}. Reload it and decide again.`,
    );
  }
  if (!NEXT[here].includes(req.to)) {
    const why = REFUSALS[req.to] ?? 'A layer can only start a move by copying.';
    const where = here === 'none' ? 'not been moved yet' : `marked ${here}`;
    throw new MoveTransitionError(`The layer is ${here === 'none' ? where : where}, so it cannot go to ${req.to}. ${why}`);
  }

  const note = req.note?.trim() ?? '';
  const sourcePoint = req.sourcePoint?.trim() ?? '';
  // A cut point is a wrong point, so a long one is refused, not shortened.
  if (sourcePoint.length > SOURCE_POINT_LIMIT) {
    throw new MoveTransitionError(`The source point is longer than ${SOURCE_POINT_LIMIT} characters. Send a shorter one.`);
  }
  if (sourcePoint && req.to !== 'copied') {
    throw new MoveTransitionError('A source point is recorded with the copied step only.');
  }
  let tookOver = false;
  // Another person's copy that was active recently is theirs until someone chooses otherwise.
  if (here === 'copying' && req.to === 'copying' && last && last.by !== by.id) {
    const idle = now.getTime() - new Date(last.at).getTime();
    if (idle < TAKE_OVER_AFTER_MS) {
      if (!req.takeOver) {
        throw new MoveTransitionError(
          `${last.byName ?? last.by} started a copy of this layer at ${last.at} and it was active in the last hour. Taking it over needs an explicit choice (takeOver).`,
        );
      }
      // Who it was taken from is already in the history; naming them here would leak the name.
      tookOver = true;
    }
  }

  // An explicit take over, by anyone (the same person on another computer included), starts a new run, so
  // the other computer's later steps are refused.
  if (req.takeOver && here === 'copying' && req.to === 'copying') tookOver = true;

  let evidence: DataLayerMoveEvidence | undefined;
  let summary: DataLayerMoveSummary | undefined;
  const nowEvidence = evidenceNow(facts);
  if (req.to === 'copied') {
    const started = lastStep(current, 'copying');
    if (!facts.copyJobId || !facts.job || facts.job.status !== 'succeeded') {
      throw new MoveTransitionError('The layer has no finished copy yet. Mark it copied after the copy job has succeeded.');
    }
    if (started && new Date(facts.job.startedAt).getTime() < new Date(started.at).getTime()) {
      throw new MoveTransitionError('The last finished copy started before this copy was begun. Run the copy again, then mark it copied.');
    }
    // Anything edited after the copy committed (a row, or a photo of a person's own) is not part of the copy. The
    // copy's own photos are not counted as edits, so the layer must still stand exactly where the copy left it.
    if (
      facts.copyPointSyncVersion === undefined ||
      facts.copyPointAttachmentEdits === undefined ||
      facts.syncVersion !== facts.copyPointSyncVersion ||
      facts.attachmentEdits !== facts.copyPointAttachmentEdits
    ) {
      throw new MoveTransitionError('The layer was edited after the copy (a row or a photo). Copy it again, then mark it copied.');
    }
    evidence = nowEvidence;
  } else if (req.to === 'verified') {
    const copied = lastStep(current, 'copied');
    if (!sameEvidence(copied?.evidence, nowEvidence)) {
      throw new MoveTransitionError('The layer changed since it was copied (a copy, an edit or an attachment change). Copy it again, then verify.');
    }
    const s = req.summary;
    if (!s || !Number.isInteger(s.rowsCompared) || !Number.isInteger(s.rowsDiffering) || s.rowsCompared < 0 || s.rowsDiffering < 0 || !s.hashSpec) {
      throw new MoveTransitionError('Verified needs what was compared: rows compared, rows differing and the hash spec.');
    }
    if (s.hashSpec !== MOVE_HASH_SPEC) {
      throw new MoveTransitionError(`The comparison used hash spec ${s.hashSpec}, but this portal checks spec ${MOVE_HASH_SPEC}.`);
    }
    if (s.rowsCompared !== facts.liveRows) {
      throw new MoveTransitionError(
        `The comparison covered ${s.rowsCompared} rows, but the layer has ${facts.liveRows} now. Compare every row.`,
      );
    }
    if (s.rowsDiffering > 0) {
      throw new MoveTransitionError(`${s.rowsDiffering} row(s) differ between the source and the copy, so it cannot be marked verified.`);
    }
    evidence = nowEvidence;
    summary = { rowsCompared: s.rowsCompared, rowsDiffering: 0, hashSpec: s.hashSpec };
  } else if (req.to === 'switched') {
    const verified = lastStep(current, 'verified');
    if (!sameEvidence(verified?.evidence, nowEvidence)) {
      throw new MoveTransitionError('The layer changed since it was verified. Verify it again before switching.');
    }
    evidence = nowEvidence;
  }

  // A new run takes the id the add-in proposed, so it can tell its own run from someone else's; a proposal that is
  // the current run's id (a take-over) never counts, and the server picks its own. An id the layer has used before
  // is refused, so a run id never names two runs.
  const proposedRun = req.nextRunId ?? req.runId;
  const proposed = proposedRun && proposedRun !== current?.runId ? proposedRun : undefined;
  if (req.to === 'copying' && proposed && (current?.history ?? []).some((h) => h.runId === proposed)) {
    throw new MoveTransitionError('That copy run id was already used on this layer. Start again with a new one.');
  }
  const resuming = here === 'copying' && req.to === 'copying' && !tookOver && current?.runId;
  const runId =
    req.to === 'copying' ? (resuming ? current!.runId! : (proposed ?? facts.newRunId)) : current?.runId;
  const step: DataLayerMoveStep = {
    state: req.to,
    from: here,
    ...(req.to === 'copying' && runId ? { runId } : {}),
    ...(evidence ? { evidence } : {}),
    ...(summary ? { summary } : {}),
    at: now.toISOString(),
    by: by.id,
    ...(by.name ? { byName: by.name } : {}),
    ...(tookOver ? { tookOver: true } : {}),
    ...(note ? { note: note.slice(0, NOTE_LIMIT) } : {}),
    ...(sourcePoint ? { sourcePoint } : {}),
  };
  const history = [...(current?.history ?? []), step].slice(-HISTORY_LIMIT);
  const endsRun = req.to === 'switchedBack' || req.to === 'abandoned';
  return {
    state: { state: req.to, ...(runId && !endsRun ? { runId } : {}), history },
    changed: true,
  };
}
