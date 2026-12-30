// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Conformance cases for narrowed choice lists: the frozen answers every
 * engine (TypeScript, the Android bundle in QuickJS, the iPhone bundle in
 * JavaScriptCore) must give. A case holds a form, a response and, for a
 * clearing case, the person's change as `before` and `after`.
 *
 * `expected.state` has one entry per filtered question path: the allowed
 * choice indexes, whether the list waits on an earlier answer, and the
 * answers outside the list. `expected.cleared` is `clearNarrowedAnswers`.
 *
 * Same rules as `cases/`: they change only in a commit that bumps
 * ENGINE_VERSION; `pnpm -C packages/form-schema conformance:write` rewrites
 * the expected blocks and `filter-cases.lock.json`.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ENGINE_VERSION, clearNarrowedAnswers, evaluateFormState, type FormSchema, type Response } from './index.js';

export interface FilterExpected {
  state: Record<string, { allowed: number[]; waiting: boolean; outside?: string[] }>;
  cleared?: { response: Response; notes: Array<{ path: string; id: string; removed: string[] }> };
}
interface FilterCase {
  name: string;
  description: string;
  form: FormSchema;
  response: Response;
  change?: { before: Response; after: Response };
  expected?: FilterExpected;
}

const dir = join(__dirname, '..', 'conformance');
const casesDir = join(dir, 'filter-cases');
const lockFile = join(dir, 'filter-cases.lock.json');
const WRITE = process.env.CONFORMANCE_WRITE === '1';
const wire = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function evaluateFilterCase(c: Pick<FilterCase, 'form' | 'response' | 'change'>): FilterExpected {
  const form = wire(c.form);
  const response = wire(c.response);
  const state: FilterExpected['state'] = {};
  for (const q of evaluateFormState(form, response).questions) {
    if (!q.allowedChoices) continue;
    state[q.path] = {
      allowed: q.allowedChoices,
      waiting: q.waitingOnEarlier === true,
      ...(q.outsideList ? { outside: q.outsideList } : {}),
    };
  }
  const out: FilterExpected = { state };
  if (c.change) out.cleared = clearNarrowedAnswers(form, wire(c.change.before), wire(c.change.after));
  return wire(out);
}

const files = (): string[] => readdirSync(casesDir).filter((f) => f.endsWith('.json')).sort();
const read = (f: string): FilterCase => JSON.parse(readFileSync(join(casesDir, f), 'utf8')) as FilterCase;
function hash(): string {
  const h = createHash('sha256');
  for (const f of files()) {
    h.update(f);
    h.update('\0');
    h.update(readFileSync(join(casesDir, f), 'utf8').replace(/\r\n/g, '\n'));
    h.update('\0');
  }
  return h.digest('hex');
}
const readLock = (): { engineVersion: number; sha256: string; caseCount: number } | null => {
  try { return JSON.parse(readFileSync(lockFile, 'utf8')); } catch { return null; }
};

if (WRITE) {
  describe('filter conformance (write mode)', () => {
    it('recomputes every expected block and the lock', () => {
      const before = readLock();
      for (const f of files()) {
        const c = read(f);
        writeFileSync(join(casesDir, f), JSON.stringify({ ...c, expected: evaluateFilterCase(c) }, null, 2) + '\n');
      }
      const sha256 = hash();
      if (before && before.sha256 !== sha256 && before.engineVersion === ENGINE_VERSION) {
        throw new Error('The filter cases changed but ENGINE_VERSION is unchanged. Bump it in the same commit (git checkout packages/form-schema/conformance undoes the rewrite).');
      }
      writeFileSync(lockFile, JSON.stringify({ engineVersion: ENGINE_VERSION, sha256, caseCount: files().length }, null, 2) + '\n');
    });
  });
} else {
  describe('filter conformance cases', () => {
    it('has cases', () => expect(files().length).toBeGreaterThanOrEqual(10));
    it.each(files())('%s: TypeScript gives the recorded answers', (f) => {
      const c = read(f);
      expect(c.name).toBe(f.replace(/\.json$/, ''));
      expect(c.expected).toBeDefined();
      expect(evaluateFilterCase(c)).toEqual(c.expected);
    });
    it('are frozen: they change only with an ENGINE_VERSION bump', () => {
      const lock = readLock();
      expect(lock).not.toBeNull();
      if (lock && lock.engineVersion !== ENGINE_VERSION) {
        throw new Error(`ENGINE_VERSION is ${ENGINE_VERSION} but the filter lock says ${lock.engineVersion}. Run conformance:write and commit the lock with the bump.`);
      }
      if (lock && lock.sha256 !== hash()) {
        throw new Error('The filter cases changed but ENGINE_VERSION is unchanged. Bump it, then run conformance:write.');
      }
      expect(lock?.caseCount).toBe(files().length);
    });
  });
}
