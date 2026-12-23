// SPDX-License-Identifier: AGPL-3.0-or-later
import { GateAbortedError, GateTimeoutError, KeyedGate } from './keyed-gate.js';

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('KeyedGate', () => {
  it('runs one holder per key, in arrival order', async () => {
    const gate = new KeyedGate();
    const order: string[] = [];
    const r1 = await gate.acquire('a', { timeoutMs: 1000 });
    const p2 = gate.acquire('a', { timeoutMs: 1000 }).then((r) => { order.push('2'); return r; });
    const p3 = gate.acquire('a', { timeoutMs: 1000 }).then((r) => { order.push('3'); return r; });
    await tick();
    expect(order).toEqual([]);
    expect(gate.waiting('a')).toBe(2);
    r1();
    const r2 = await p2;
    await tick();
    expect(order).toEqual(['2']);
    r2();
    (await p3)();
    expect(order).toEqual(['2', '3']);
    expect(gate.activeKeys).toBe(0);
  });

  it('a busy key does not delay another key', async () => {
    const gate = new KeyedGate();
    const held = await gate.acquire('busy', { timeoutMs: 1000 });
    const other = await gate.acquire('quiet', { timeoutMs: 50 });
    other();
    held();
    expect(gate.activeKeys).toBe(0);
  });

  it('a waiter that times out frees its place and the next one is served', async () => {
    const gate = new KeyedGate();
    const held = await gate.acquire('a', { timeoutMs: 1000 });
    const slow = gate.acquire('a', { timeoutMs: 20 });
    const patient = gate.acquire('a', { timeoutMs: 1000 });
    await expect(slow).rejects.toBeInstanceOf(GateTimeoutError);
    expect(gate.waiting('a')).toBe(1);
    held();
    (await patient)();
    expect(gate.activeKeys).toBe(0);
  });

  it('a waiter whose caller goes away frees its place', async () => {
    const gate = new KeyedGate();
    const held = await gate.acquire('a', { timeoutMs: 1000 });
    const ac = new AbortController();
    const gone = gate.acquire('a', { timeoutMs: 1000, signal: ac.signal });
    const next = gate.acquire('a', { timeoutMs: 1000 });
    ac.abort();
    await expect(gone).rejects.toBeInstanceOf(GateAbortedError);
    held();
    (await next)();
    expect(gate.activeKeys).toBe(0);
  });

  it('refuses at once when the signal is already aborted', async () => {
    const gate = new KeyedGate();
    const ac = new AbortController();
    ac.abort();
    await expect(gate.acquire('a', { timeoutMs: 1000, signal: ac.signal })).rejects.toBeInstanceOf(GateAbortedError);
    expect(gate.activeKeys).toBe(0);
  });

  it('run releases when the work throws, and a double release is harmless', async () => {
    const gate = new KeyedGate();
    await expect(gate.run('a', { timeoutMs: 1000 }, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(gate.activeKeys).toBe(0);
    const r = await gate.acquire('a', { timeoutMs: 1000 });
    const w = gate.acquire('a', { timeoutMs: 1000 });
    r();
    r();
    const rw = await w;
    const w2 = gate.acquire('a', { timeoutMs: 1000 });
    r(); // stale release must not hand the key to w2 while rw holds it
    await tick();
    expect(gate.waiting('a')).toBe(1);
    rw();
    (await w2)();
    expect(gate.activeKeys).toBe(0);
  });

  it('many writers on many keys never deadlock', async () => {
    const gate = new KeyedGate();
    const done: number[] = [];
    await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        gate.run(`k${i % 5}`, { timeoutMs: 5000 }, async () => {
          await tick();
          done.push(i);
        }),
      ),
    );
    expect(done).toHaveLength(200);
    expect(gate.activeKeys).toBe(0);
  });
});
