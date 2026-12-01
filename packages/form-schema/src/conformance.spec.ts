// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Conformance cases: the frozen answers two different JavaScript
 * engines must give for the same form and response.
 *
 * The web client and the server run this package as TypeScript. The
 * Android app runs the same code as the field engine bundle inside
 * QuickJS, a different engine with its own idea of case mapping,
 * number formatting and string length. Every case in
 * `conformance/cases/*.json` holds a form, a response and what the
 * TypeScript implementation says about them. This spec checks the
 * TypeScript against the files; `clients/android/core/engine`
 * (`ConformanceTest`, an instrumented test) checks the bundle against
 * the very same files. See `conformance/README.md`.
 *
 * A case may change only in a commit that bumps ENGINE_VERSION, because
 * a changed answer is a change in what a form evaluates to. The lock
 * file `conformance/cases.lock.json` records the version and a hash of
 * the cases, and this spec fails if the cases moved without the version.
 *
 * To add or refresh cases: `pnpm -C packages/form-schema conformance:write`.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  ENGINE_VERSION,
  applyCalculations,
  evaluateFormState,
  validate,
  type FormSchema,
  type Response,
} from './index.js';

interface Expected {
  /** Question path (`g[0].child` inside a repeat) to visible. */
  visible: Record<string, boolean>;
  /** Question path to required. */
  required: Record<string, boolean>;
  /** The whole response after every `calculate` has run. */
  calculated: Record<string, unknown>;
  /** What `validate` reports, in order. */
  violations: Array<{ questionId: string; message: string }>;
}

interface ConformanceCase {
  name: string;
  description: string;
  form: FormSchema;
  response: Response;
  expected?: Expected;
}

interface Lock {
  engineVersion: number;
  sha256: string;
  caseCount: number;
}

const conformanceDir = join(__dirname, '..', 'conformance');
const casesDir = join(conformanceDir, 'cases');
const lockFile = join(conformanceDir, 'cases.lock.json');
const WRITE = process.env.CONFORMANCE_WRITE === '1';

/** Through JSON and back, the way the bundle receives and returns data. */
function wire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * The four answers a case records. Everything is evaluated against the
 * response as given; `calculated` is the response after calculations,
 * not an input to the other three.
 */
export function evaluateCase(form: FormSchema, response: Response): Expected {
  const f = wire(form);
  const r = wire(response);
  const state = evaluateFormState(f, r);
  const visible: Record<string, boolean> = {};
  const required: Record<string, boolean> = {};
  for (const q of state.questions) {
    visible[q.path] = q.visible;
    required[q.path] = q.required;
  }
  return wire({
    visible,
    required,
    calculated: applyCalculations(f, r),
    violations: validate(f, r).errors.map((e) => ({
      questionId: e.questionId,
      message: e.message,
    })),
  });
}

function caseFiles(): string[] {
  return readdirSync(casesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
}

function readCase(file: string): ConformanceCase {
  return JSON.parse(readFileSync(join(casesDir, file), 'utf8')) as ConformanceCase;
}

/** Hash of every case file, with line endings normalised so a Windows
 *  checkout hashes the same as Linux. */
function casesHash(): string {
  const h = createHash('sha256');
  for (const f of caseFiles()) {
    h.update(f);
    h.update('\0');
    h.update(readFileSync(join(casesDir, f), 'utf8').replace(/\r\n/g, '\n'));
    h.update('\0');
  }
  return h.digest('hex');
}

function readLock(): Lock | null {
  try {
    return JSON.parse(readFileSync(lockFile, 'utf8')) as Lock;
  } catch {
    return null;
  }
}

/** Differences between two JSON values, as readable lines. Used by the
 *  self-check below; the Kotlin test has the same shape of comparison. */
function diff(path: string, want: unknown, got: unknown, out: string[]): void {
  if (JSON.stringify(want) === JSON.stringify(got)) return;
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (isObj(want) && isObj(got)) {
    for (const k of new Set([...Object.keys(want), ...Object.keys(got)])) {
      diff(`${path}.${k}`, want[k], got[k], out);
    }
    return;
  }
  if (Array.isArray(want) && Array.isArray(got) && want.length === got.length) {
    want.forEach((w, i) => diff(`${path}[${i}]`, w, got[i], out));
    return;
  }
  out.push(`${path}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
}

if (WRITE) {
  describe('conformance cases (write mode)', () => {
    it('recomputes every expected block and the lock', () => {
      const before = readLock();
      for (const f of caseFiles()) {
        const c = readCase(f);
        const next = { ...c, expected: evaluateCase(c.form, c.response) };
        writeFileSync(join(casesDir, f), JSON.stringify(next, null, 2) + '\n');
      }
      const sha256 = casesHash();
      if (before && before.sha256 !== sha256 && before.engineVersion === ENGINE_VERSION) {
        throw new Error(
          'The cases changed but ENGINE_VERSION is still ' +
            `${ENGINE_VERSION}. A case changes only in a commit that bumps ` +
            'ENGINE_VERSION in packages/form-schema/src/engine-version.ts ' +
            '(and registers the behaviour change there). The files were ' +
            'rewritten; `git checkout packages/form-schema/conformance` undoes it.',
        );
      }
      const lock: Lock = { engineVersion: ENGINE_VERSION, sha256, caseCount: caseFiles().length };
      writeFileSync(lockFile, JSON.stringify(lock, null, 2) + '\n');
    });
  });
} else {
  describe('conformance cases', () => {
    const files = caseFiles();

    it('has cases', () => {
      expect(files.length).toBeGreaterThanOrEqual(20);
    });

    it.each(files)('%s: TypeScript gives the recorded answers', (file) => {
      const c = readCase(file);
      expect(c.name).toBe(file.replace(/\.json$/, ''));
      expect(typeof c.description).toBe('string');
      expect(c.expected).toBeDefined();
      expect(evaluateCase(c.form, c.response)).toEqual(c.expected);
    });

    it('are frozen: they change only with an ENGINE_VERSION bump', () => {
      const lock = readLock();
      expect(lock).not.toBeNull();
      // Every bump rewrites the lock in the same commit. Without this, an
      // old bump would leave the lock behind and a later case change could
      // go through without a bump of its own.
      if (lock && lock.engineVersion !== ENGINE_VERSION) {
        throw new Error(
          `ENGINE_VERSION is ${ENGINE_VERSION} but the conformance lock says ${lock.engineVersion}. ` +
            'Run `pnpm -C packages/form-schema conformance:write` and commit ' +
            'conformance/cases.lock.json with the bump.',
        );
      }
      const sha256 = casesHash();
      if (lock && lock.sha256 !== sha256) {
        if (lock.engineVersion === ENGINE_VERSION) {
          throw new Error(
            `The conformance cases changed, but ENGINE_VERSION is still ${ENGINE_VERSION}. ` +
              'A changed answer is a change in what a form evaluates to: bump ' +
              'ENGINE_VERSION in packages/form-schema/src/engine-version.ts, ' +
              'then run `pnpm -C packages/form-schema conformance:write`.',
          );
        }
        throw new Error(
          'The conformance cases changed with a new ENGINE_VERSION; record it with ' +
            '`pnpm -C packages/form-schema conformance:write` and commit ' +
            'conformance/cases.lock.json.',
        );
      }
      expect(lock?.caseCount).toBe(files.length);
    });

    it('catches a deliberately broken case', () => {
      const c = readCase('calculate-arithmetic.json');
      const broken = wire(c.expected) as Expected;
      broken.calculated.sum = 11;
      broken.violations.push({ questionId: 'a', message: 'invented' });
      const lines: string[] = [];
      diff('expected', broken, evaluateCase(c.form, c.response), lines);
      expect(lines.length).toBeGreaterThanOrEqual(2);
      const ok: string[] = [];
      diff('expected', c.expected, evaluateCase(c.form, c.response), ok);
      expect(ok).toEqual([]);
    });
  });
}
