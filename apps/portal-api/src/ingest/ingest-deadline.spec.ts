// SPDX-License-Identifier: AGPL-3.0-or-later
import { abortWhenCallerLeaves, ingestProbeTimeoutMs, IngestTimeoutException, withIngestDeadline } from './ingest-deadline.js';
import { acquireIngestSlot, ingestSlotHolders, resetIngestSlotsForTests } from './ingest-slots.js';

describe('ingest deadline', () => {
  afterEach(() => resetIngestSlotsForTests());

  it('hands back what the work returns when it finishes in time', async () => {
    await expect(withIngestDeadline(Promise.resolve(7), { ms: 1000, what: 'probe' })).resolves.toBe(7);
  });

  it('gives up on work that never finishes, and a late failure of that work is not an unhandled rejection', async () => {
    let fail!: (e: Error) => void;
    const stuck = new Promise<number>((_, reject) => { fail = reject; });
    await expect(withIngestDeadline(stuck, { ms: 20, what: 'probe' })).rejects.toBeInstanceOf(IngestTimeoutException);
    fail(new Error('late'));
    await new Promise((r) => setTimeout(r, 10));
  });

  it('stops waiting when the caller goes away', async () => {
    const ctl = new AbortController();
    const p = withIngestDeadline(new Promise<number>(() => {}), { ms: 60_000, signal: ctl.signal, what: 'probe' });
    ctl.abort();
    await expect(p).rejects.toMatchObject({ status: 408 });
  });

  it('frees the slot of a request that was given up, and keeps the slot of work that is still inside the limit', async () => {
    const run = async (work: Promise<unknown>, ms: number) => {
      const release = acquireIngestSlot('u', 'probe');
      try { return await withIngestDeadline(work, { ms, what: 'probe' }); } finally { release(); }
    };
    const slow = new Promise((r) => setTimeout(() => r('done'), 50));
    const inside = run(slow, 1000);
    expect(ingestSlotHolders()).toHaveLength(1);
    await inside;
    expect(ingestSlotHolders()).toHaveLength(0);
    await expect(run(new Promise(() => {}), 20)).rejects.toBeInstanceOf(IngestTimeoutException);
    expect(ingestSlotHolders()).toHaveLength(0);
    expect(() => acquireIngestSlot('u')).not.toThrow();
  });

  it('names who holds a slot and for how long', () => {
    acquireIngestSlot('alice', 'stage');
    const [h] = ingestSlotHolders(Date.now() + 90_000);
    expect(h).toMatchObject({ userId: 'alice', label: 'stage', heldSeconds: 90 });
  });

  it('reads the limit from the environment and never goes below a second', () => {
    expect(ingestProbeTimeoutMs({})).toBe(15 * 60 * 1000);
    expect(ingestProbeTimeoutMs({ GG_INGEST_PROBE_TIMEOUT_MS: '120000' } as never)).toBe(120_000);
    expect(ingestProbeTimeoutMs({ GG_INGEST_PROBE_TIMEOUT_MS: '5' } as never)).toBe(15 * 60 * 1000);
  });

  it('fires the signal only when the response closes before it finished', () => {
    const handlers: Record<string, () => void> = {};
    const res = { writableFinished: false, once: (e: string, f: () => void) => { handlers[e] = f; } };
    const signal = abortWhenCallerLeaves({ res })!;
    handlers.close!();
    expect(signal.aborted).toBe(true);
    const done = { writableFinished: true, once: (e: string, f: () => void) => { handlers[e] = f; } };
    const s2 = abortWhenCallerLeaves({ res: done })!;
    handlers.close!();
    expect(s2.aborted).toBe(false);
  });
});
