// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Feature conformance cases: the frozen answers `feature.validate` gives
 * for one layer schema and one set of attributes.
 *
 * The form cases in `form-schema/conformance/cases` cover the form
 * evaluator. This is the same idea for the layer side: what a save
 * accepts, how a value is coerced (text to number, text to boolean, dates
 * to ISO, domains), and what is refused. The server runs this as
 * TypeScript; the phone runs the bundle in QuickJS, with its own idea of
 * number parsing, `Date` and string length. Each case in
 * `conformance/feature-cases/*.json` holds `fields`, `properties`,
 * `options` and the `expected` result of `feature.validate`.
 *
 * This spec checks the TypeScript against the files and the freeze: a
 * case changes only in a commit that bumps ENGINE_VERSION. The bundle
 * check is in `bundle.spec.ts` and the emulator check is
 * `ConformanceTest.kt`. To add or refresh cases:
 * `pnpm -C packages/field-engine conformance:write`.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ENGINE_VERSION, call } from './index';

interface FeatureCase {
  name: string;
  description: string;
  /** Engine function the case calls. Default `feature.validate`. */
  call?: string;
  /** Arguments for a case with its own `call`; otherwise built from `fields`, `properties` and `options`. */
  args?: unknown;
  fields?: unknown[];
  properties?: Record<string, unknown>;
  options?: Record<string, unknown>;
  expected?: unknown;
}

interface Lock {
  engineVersion: number;
  sha256: string;
  caseCount: number;
}

const conformanceDir = join(__dirname, '..', '..', 'form-schema', 'conformance');
const casesDir = join(conformanceDir, 'feature-cases');
const lockFile = join(conformanceDir, 'feature-cases.lock.json');
const WRITE = process.env.CONFORMANCE_WRITE === '1';

function caseFiles(): string[] {
  return readdirSync(casesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
}

function readCase(file: string): FeatureCase {
  return JSON.parse(readFileSync(join(casesDir, file), 'utf8')) as FeatureCase;
}

/** What the TypeScript says, through JSON the way the bundle answers. */
function evaluate(c: FeatureCase): unknown {
  const r = JSON.parse(
    call(
      c.call ?? 'feature.validate',
      JSON.stringify(
        c.args ?? { fields: c.fields, properties: c.properties, options: c.options },
      ),
    ),
  ) as { ok: boolean; result?: unknown };
  if (!r.ok) throw new Error(`${c.name}: the engine returned an error`);
  return r.result;
}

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

if (WRITE) {
  describe('feature conformance cases (write mode)', () => {
    it('recomputes every expected block and the lock', () => {
      const before = readLock();
      for (const f of caseFiles()) {
        const c = readCase(f);
        writeFileSync(
          join(casesDir, f),
          JSON.stringify({ ...c, expected: evaluate(c) }, null, 2) + '\n',
        );
      }
      const sha256 = casesHash();
      if (before && before.sha256 !== sha256 && before.engineVersion === ENGINE_VERSION) {
        throw new Error(
          `The feature cases changed but ENGINE_VERSION is still ${ENGINE_VERSION}. A case ` +
            'changes only in a commit that bumps ENGINE_VERSION. The files were rewritten; ' +
            '`git checkout packages/form-schema/conformance` undoes it.',
        );
      }
      const lock: Lock = { engineVersion: ENGINE_VERSION, sha256, caseCount: caseFiles().length };
      writeFileSync(lockFile, JSON.stringify(lock, null, 2) + '\n');
    });
  });
} else {
  describe('feature conformance cases', () => {
    const files = caseFiles();

    it('has cases', () => {
      expect(files.length).toBeGreaterThanOrEqual(8);
    });

    it.each(files)('%s: TypeScript gives the recorded answer', (file) => {
      const c = readCase(file);
      expect(c.name).toBe(file.replace(/\.json$/, ''));
      expect(typeof c.description).toBe('string');
      expect(c.expected).toBeDefined();
      expect(evaluate(c)).toEqual(c.expected);
    });

    it('are frozen: they change only with an ENGINE_VERSION bump', () => {
      const lock = readLock();
      expect(lock).not.toBeNull();
      if (lock && lock.engineVersion !== ENGINE_VERSION) {
        throw new Error(
          `ENGINE_VERSION is ${ENGINE_VERSION} but the feature case lock says ${lock.engineVersion}. ` +
            'Run `pnpm -C packages/field-engine conformance:write` and commit the lock with the bump.',
        );
      }
      if (lock && lock.sha256 !== casesHash()) {
        throw new Error(
          lock.engineVersion === ENGINE_VERSION
            ? `The feature cases changed, but ENGINE_VERSION is still ${ENGINE_VERSION}: bump it, ` +
                'then run `pnpm -C packages/field-engine conformance:write`.'
            : 'The feature cases changed with a new ENGINE_VERSION; record it with ' +
                '`pnpm -C packages/field-engine conformance:write`.',
        );
      }
      expect(lock?.caseCount).toBe(files.length);
    });
  });
}
