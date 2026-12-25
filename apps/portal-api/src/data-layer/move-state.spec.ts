// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DataLayerMoveState } from '@gratis-gis/shared-types';

import {
  isIncompleteMove,
  MoveStaleError,
  MoveTransitionError,
  nextMoveStates,
  stepMoveState,
  type MoveFacts,
  type MoveRequest,
} from './move-state.js';

const me = { id: 'u1', name: 'matt' };
const you = { id: 'u2', name: 'sam' };
const t0 = new Date('2026-12-24T10:00:00Z');
const mins = (n: number) => new Date(t0.getTime() + n * 60_000);
const JOB = 'job-1';

const done = (over: Partial<MoveFacts> = {}): MoveFacts => ({
  liveRows: 10,
  newRunId: 'run-new',
  syncVersion: 5,
  attachmentEdits: 0,
  copyPointSyncVersion: 5,
  copyPointAttachmentEdits: 0,
  copyJobId: JOB,
  job: { status: 'succeeded', startedAt: mins(100).toISOString() },
  ...over,
});
const summary = { rowsCompared: 10, rowsDiffering: 0, hashSpec: '2' };

type Step = [MoveRequest['to'], Partial<MoveRequest>?, (Partial<MoveFacts> | undefined)?, typeof me?, Date?];

/** Walk steps, each one starting from whatever state the layer is in. */
function walk(...steps: Step[]): DataLayerMoveState {
  let cur: DataLayerMoveState | undefined;
  let n = 0;
  for (const [to, extra, facts, by, at] of steps) {
    const from = cur?.state ?? 'none';
    const base = to === 'verified' ? { summary } : {};
    const run = cur?.runId ? { runId: cur.runId } : {};
    cur = stepMoveState(cur, { to, from, ...run, ...base, ...extra }, by ?? me, at ?? mins(2 + n++), done(facts)).state;
  }
  return cur!;
}

describe('move state', () => {
  it('a new run takes the run id the add-in proposed, and a take-over never reuses the old run id', () => {
    const first = stepMoveState(undefined, { to: 'copying', from: 'none', runId: 'mine' }, me, t0, done());
    expect(first.state.runId).toBe('mine');
    const plain = stepMoveState(undefined, { to: 'copying', from: 'none' }, me, t0, done());
    expect(plain.state.runId).toBe('run-new');
    const taken = stepMoveState(first.state, { to: 'copying', from: 'copying', runId: 'mine', takeOver: true }, you, mins(90), done());
    expect(taken.state.runId).toBe('run-new');
  });

  it('keeps the source point on the copied step only, trimmed to 200 characters', () => {
    const copying = stepMoveState(undefined, { to: 'copying', from: 'none', runId: 'mine' }, me, t0, done()).state;
    const copied = stepMoveState(copying, { to: 'copied', from: 'copying', runId: 'mine', sourcePoint: '  SDE state 4711  ' }, me, mins(5), done());
    expect(copied.state.history.at(-1)!.sourcePoint).toBe('SDE state 4711');
    const edge = stepMoveState(copying, { to: 'copied', from: 'copying', runId: 'mine', sourcePoint: 'x'.repeat(200) }, me, mins(5), done());
    expect(edge.state.history.at(-1)!.sourcePoint).toHaveLength(200);
    expect(() => stepMoveState(copying, { to: 'copied', from: 'copying', runId: 'mine', sourcePoint: 'x'.repeat(201) }, me, mins(5), done())).toThrow(/longer than 200/);
    expect(() => stepMoveState(copying, { to: 'abandoned', from: 'copying', runId: 'mine', sourcePoint: 'p' }, me, mins(5), done())).toThrow(/copied step only/);
    const none = stepMoveState(copying, { to: 'copied', from: 'copying', runId: 'mine' }, me, mins(5), done());
    expect(none.state.history.at(-1)!.sourcePoint).toBeUndefined();
  });

  it('a repeat from copied names the run it leaves and takes the new run id it proposes, once', () => {
    const copying = stepMoveState(undefined, { to: 'copying', from: 'none', runId: 'mine' }, me, t0, done()).state;
    const copied = stepMoveState(copying, { to: 'copied', from: 'copying', runId: 'mine' }, me, mins(5), done()).state;
    const again = stepMoveState(copied, { to: 'copying', from: 'copied', runId: 'mine', nextRunId: 'second' }, me, mins(9), done());
    expect(again.state.runId).toBe('second');
    expect(() => stepMoveState(copied, { to: 'copying', from: 'copied', runId: 'mine', nextRunId: 'mine' }, me, mins(9), done())).not.toThrow();
    const ended = stepMoveState(again.state, { to: 'abandoned', from: 'copying', runId: 'second' }, me, mins(12), done());
    expect(() => stepMoveState(ended.state, { to: 'copying', from: 'abandoned', nextRunId: 'mine' }, me, mins(15), done())).toThrow(/already used/);
  });

  it('refuses copied when a row or a photo was edited after the copy committed, or when the copy point is unknown', () => {
    const copying = stepMoveState(undefined, { to: 'copying', from: 'none', runId: 'mine' }, me, t0, done()).state;
    const req = { to: 'copied' as const, from: 'copying' as const, runId: 'mine' };
    expect(() => stepMoveState(copying, req, me, mins(5), done({ syncVersion: 6 }))).toThrow(/edited after the copy/);
    expect(() => stepMoveState(copying, req, me, mins(5), done({ attachmentEdits: 1 }))).toThrow(/edited after the copy/);
    expect(() => stepMoveState(copying, req, me, mins(5), done({ copyPointSyncVersion: undefined as never }))).toThrow(/edited after the copy/);
    expect(() => stepMoveState(copying, req, me, mins(5), done())).not.toThrow();
  });

  it('refuses a proposed run id the layer has used before', () => {
    const first = stepMoveState(undefined, { to: 'copying', from: 'none', runId: 'mine' }, me, t0, done());
    const abandoned = stepMoveState(first.state, { to: 'abandoned', from: 'copying', runId: 'mine' }, me, mins(5), done());
    expect(() => stepMoveState(abandoned.state, { to: 'copying', from: 'abandoned', runId: 'mine' }, me, mins(9), done())).toThrow(/already used/);
    expect(stepMoveState(abandoned.state, { to: 'copying', from: 'abandoned', runId: 'other' }, me, mins(9), done()).state.runId).toBe('other');
  });

  it('starts only by copying, and goes forward one step at a time', () => {
    expect(nextMoveStates(undefined)).toEqual(['copying']);
    const s = walk(['copying'], ['copied'], ['verified'], ['switched']);
    expect(s.state).toBe('switched');
    expect(s.history.map((h) => h.state)).toEqual(['copying', 'copied', 'verified', 'switched']);
    expect(s.history[0]).toMatchObject({ by: 'u1', byName: 'matt', from: 'none' });
  });

  it('refuses a step that skips ahead, and says why in plain words', () => {
    const bad = (to: MoveRequest['to']) => stepMoveState(undefined, { to, from: 'none' }, me, t0, done());
    expect(() => bad('verified')).toThrow(MoveTransitionError);
    expect(() => bad('switched')).toThrow(/not been moved yet/);
    expect(() => walk(['copying'], ['switched'])).toThrow(/still running or not yet checked is incomplete/);
    expect(() => walk(['copying'], ['copied'], ['switched'])).toThrow(/verified/);
    expect(() => walk(['copying'], ['copied'], ['verified'], ['switchedBack'])).toThrow(/switched can be switched back/);
  });

  it('keeps a copy that stopped part way marked copying, and lets it resume', () => {
    const s = walk(['copying']);
    expect(isIncompleteMove(s)).toBe(true);
    expect(nextMoveStates(s)).toEqual(['copying', 'copied', 'abandoned']);
    expect(walk(['copying'], ['copying'], ['copied']).state).toBe('copied');
  });

  it('sends a verified layer back to copying, and a switched one only back', () => {
    expect(walk(['copying'], ['copied'], ['verified'], ['copying']).state).toBe('copying');
    expect(() => walk(['copying'], ['copied'], ['verified'], ['switched'], ['copying'])).toThrow(/cannot go to copying/);
    expect(walk(['copying'], ['copied'], ['verified'], ['switched'], ['switchedBack'], ['copying']).state).toBe('copying');
  });

  it('keeps a trimmed note and the last hundred steps', () => {
    const s = walk(['copying', { note: '  gap rows read as the instant after  ' }]);
    expect(s.history[0]!.note).toBe('gap rows read as the instant after');
    let cur: DataLayerMoveState | undefined = s;
    for (let i = 0; i < 150; i++) cur = stepMoveState(cur, { to: 'copying', from: 'copying', runId: cur!.runId! }, me, mins(3 + i), done()).state;
    expect(cur!.history).toHaveLength(100);
  });

  // ---- M1: verified is evidence, and it lapses ----------------------------------------------------

  it('refuses copied without a finished copy that started after the copy began', () => {
    expect(() => walk(['copying'], ['copied', {}, { job: null }])).toThrow(/no finished copy/);
    expect(() => walk(['copying'], ['copied', {}, { copyJobId: '' }])).toThrow(/no finished copy/);
    expect(() => walk(['copying'], ['copied', {}, { job: { status: 'running', startedAt: mins(100).toISOString() } }])).toThrow(/no finished copy/);
    expect(() =>
      walk(['copying', {}, undefined, me, mins(10)], ['copied', {}, { job: { status: 'succeeded', startedAt: mins(5).toISOString() } }]),
    ).toThrow(/started before this copy was begun/);
  });

  it('records what the layer looked like on copied, verified and switched', () => {
    const s = walk(['copying'], ['copied'], ['verified'], ['switched']);
    const ev = { copyJobId: JOB, syncVersion: 5, attachmentEdits: 0 };
    expect(s.history[1]!.evidence).toEqual(ev);
    expect(s.history[2]!.evidence).toEqual(ev);
    expect(s.history[2]!.summary).toEqual(summary);
    expect(s.history[3]!.evidence).toEqual(ev);
    expect(s.history[0]!.evidence).toBeUndefined();
  });

  it('refuses verified when the layer changed since it was copied, or without a clean summary', () => {
    expect(() => walk(['copying'], ['copied'], ['verified', {}, { syncVersion: 6 }])).toThrow(/changed since it was copied/);
    expect(() => walk(['copying'], ['copied'], ['verified', {}, { attachmentEdits: 1 }])).toThrow(/changed since it was copied/);
    expect(() => walk(['copying'], ['copied'], ['verified', {}, { copyJobId: 'job-2' }])).toThrow(/changed since it was copied/);
    expect(() => walk(['copying'], ['copied'], ['verified', { summary: { ...summary, hashSpec: '' } }])).toThrow(/needs what was compared/);
    expect(() => walk(['copying'], ['copied'], ['verified', { summary: { ...summary, rowsDiffering: 2 } }])).toThrow(/2 row\(s\) differ/);
  });

  it('refuses a switch when the layer changed since it was verified', () => {
    expect(() => walk(['copying'], ['copied'], ['verified'], ['switched', {}, { syncVersion: 6 }])).toThrow(/changed since it was verified/);
    expect(() => walk(['copying'], ['copied'], ['verified'], ['switched', {}, { attachmentEdits: 3 }])).toThrow(/changed since it was verified/);
  });

  // ---- M2: races and retries -----------------------------------------------------------------------

  it('refuses a step from a state the client did not see, naming the current state and who set it', () => {
    const s = walk(['copying']);
    try {
      stepMoveState(s, { to: 'copied', from: 'none', runId: s.runId! }, you, mins(5), done());
      throw new Error('should refuse');
    } catch (e) {
      expect(e).toBeInstanceOf(MoveStaleError);
      expect((e as Error).message).toMatch(/marked copying \(last step by matt/);
    }
  });

  it('answers a repeated step by the same person without adding anything', () => {
    const s = walk(['copying'], ['copied']);
    const again = stepMoveState(s, { to: 'copied', from: 'copying', runId: s.runId! }, me, mins(9), done());
    expect(again.changed).toBe(false);
    expect(again.state).toBe(s);
    // A different person repeating it is a stale view, not a retry.
    expect(() => stepMoveState(s, { to: 'copied', from: 'copying', runId: s.runId! }, you, mins(9), done())).toThrow(MoveStaleError);
  });

  it('needs an explicit take over for another person\'s recent copy, and records it', () => {
    const s = walk(['copying', {}, undefined, me, mins(2)]);
    const step = (takeOver?: boolean, at = mins(30)) =>
      stepMoveState(s, { to: 'copying', from: 'copying', runId: s.runId!, ...(takeOver ? { takeOver } : {}) }, you, at, done());
    expect(() => step()).toThrow(/takeOver/);
    const taken = step(true).state;
    expect(taken.history.at(-1)).toMatchObject({ by: 'u2', tookOver: true });
    // The step carries no name of the person it was taken from; the history before it says who.
    expect(JSON.stringify(taken.history.at(-1))).not.toMatch(/matt/);
    expect(taken.runId).toBe('run-new');
    // After an hour of nothing it is free to resume.
    expect(step(false, mins(2 + 61)).state.history.at(-1)!.by).toBe('u2');
  });

  it('verified needs the client to have compared every live row, with the spec this portal checks', () => {
    expect(() => walk(['copying'], ['copied'], ['verified', { summary: { ...summary, rowsCompared: 0 } }])).toThrow(/covered 0 rows, but the layer has 10/);
    expect(() => walk(['copying'], ['copied'], ['verified', { summary: { ...summary, rowsCompared: 9 } }])).toThrow(/covered 9 rows/);
    expect(() => walk(['copying'], ['copied'], ['verified', { summary: { ...summary, hashSpec: '1' } }])).toThrow(/hash spec 1/);
  });

  // ---- run id: one person on two computers ---------------------------------------------------------

  it('gives the copying step a run id that every later step must send', () => {
    const s = walk(['copying']);
    expect(s.runId).toBe('run-new');
    // The second computer started its own run from the same person: its id differs, so the first
    // computer's steps are refused.
    const second = stepMoveState(s, { to: 'copying', from: 'copying', runId: 'run-new', takeOver: true }, me, mins(3), done({ newRunId: 'run-2' })).state;
    expect(second.runId).toBe('run-2');
    expect(() => stepMoveState(second, { to: 'copied', from: 'copying', runId: 'run-new' }, me, mins(4), done())).toThrow(/not the copy run you started/);
    expect(() => stepMoveState(second, { to: 'copied', from: 'copying' }, me, mins(4), done())).toThrow(/not the copy run you started/);
    expect(stepMoveState(second, { to: 'copied', from: 'copying', runId: 'run-2' }, me, mins(4), done()).state.state).toBe('copied');
  });

  it('keeps the run when the same person resumes, and starts a new one after a restart or an abandon', () => {
    const s = walk(['copying'], ['copying']);
    expect(s.runId).toBe('run-new');
    const restarted = stepMoveState(walk(['copying'], ['copied']), { to: 'copying', from: 'copied', runId: 'run-new' }, me, mins(9), done({ newRunId: 'run-3' })).state;
    expect(restarted.runId).toBe('run-3');
    const dead = walk(['copying'], ['abandoned']);
    expect(dead.runId).toBeUndefined();
    expect(stepMoveState(dead, { to: 'copying', from: 'abandoned' }, me, mins(9), done({ newRunId: 'run-4' })).state.runId).toBe('run-4');
  });

  // ---- abandoned ------------------------------------------------------------------------------------

  it('lets a dead copy be abandoned and started again, and not a switched one', () => {
    for (const path of [['copying'], ['copying', 'copied'], ['copying', 'copied', 'verified']] as Array<Array<Step[0]>>) {
      const s = walk(...path.map((p) => [p] as Step), ['abandoned']);
      expect(s.state).toBe('abandoned');
      expect(isIncompleteMove(s)).toBe(false);
      expect(nextMoveStates(s)).toEqual(['copying']);
    }
    expect(() => walk(['copying'], ['copied'], ['verified'], ['switched'], ['abandoned'])).toThrow(/cannot go to abandoned/);
    expect(walk(['copying'], ['abandoned'], ['copying']).state).toBe('copying');
  });
});
