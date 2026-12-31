// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

import {
  ENGINE_VERSION,
  SURFACE_NAMES,
  call,
  type CallResult,
} from './index';

/**
 * The bundle is what ships, so the bundle is what gets tested. The
 * suite builds it, loads it into a bare `node:vm` context that has
 * only ES builtins (no console, no timers, no TextEncoder, no fetch),
 * and checks that every surface function answers through the string
 * entry point with the same result the TypeScript gives directly.
 * That is the closest Node gets to the embedded engine on the phone.
 */

const pkgDir = join(__dirname, '..');
const distFile = join(pkgDir, 'dist', 'gratis-field-engine.js');
const manifestFile = join(pkgDir, 'dist', 'engine-version.json');

interface EngineGlobal {
  call(name: string, argsJson: string): string;
  SURFACE_NAMES: string[];
  ENGINE_VERSION: number;
}

let engine: EngineGlobal;
let source: string;

beforeAll(() => {
  execFileSync(process.execPath, [join(pkgDir, 'build.mjs')], { stdio: 'pipe' });
  source = readFileSync(distFile, 'utf8');
  // A context created from an empty object has the ES builtins and
  // nothing else. If the bundle touches `console`, `setTimeout`,
  // `TextEncoder` or any host object, evaluation throws here.
  const context = vm.createContext({});
  vm.runInContext(source, context, { filename: 'gratis-field-engine.js' });
  engine = vm.runInContext('GratisFieldEngine', context) as EngineGlobal;
});

function viaBundle(name: string, args: unknown): CallResult {
  return JSON.parse(engine.call(name, JSON.stringify(args))) as CallResult;
}

function viaTs(name: string, args: unknown): CallResult {
  return JSON.parse(call(name, JSON.stringify(args))) as CallResult;
}

describe('bundle', () => {
  it('has no imports, requires, or platform globals', () => {
    expect(source).not.toMatch(/\brequire\(/);
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\bconsole\./);
    expect(source).not.toMatch(/\bsetTimeout\b/);
    expect(source).not.toMatch(/\bTextEncoder\b/);
    expect(source).not.toMatch(/\bfetch\(/);
    expect(source).not.toMatch(/\bprocess\.env\b/);
    // URL is not an ECMAScript builtin; QuickJS on Android has none.
    expect(source).not.toMatch(/\bnew URL\(/);
  });

  it('exposes the same surface and version as the TypeScript', () => {
    expect(engine.ENGINE_VERSION).toBe(ENGINE_VERSION);
    expect([...engine.SURFACE_NAMES]).toEqual(SURFACE_NAMES);
  });

  it('writes a manifest that matches the file beside it', () => {
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as {
      engineVersion: number;
      file: string;
      sha256: string;
      bytes: number;
    };
    expect(manifest.engineVersion).toBe(ENGINE_VERSION);
    expect(manifest.file).toBe('gratis-field-engine.js');
    const bytes = readFileSync(distFile);
    expect(manifest.bytes).toBe(bytes.length);
    expect(manifest.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  });

  it('stays small', () => {
    // Guard against the bundle silently swallowing something large (a
    // whole package index, a data table). Raise deliberately. 208 KB to 300 KB
    // for the expression language (layer rules, engine version 6). 300 KB to 330 KB
    // for utility network tracing (network.*).
    expect(Buffer.byteLength(source, 'utf8')).toBeLessThan(330 * 1024);
  });
});

describe('call', () => {
  it('reports an unknown function as data, not an exception', () => {
    const r = viaBundle('nope', {});
    expect(r).toEqual({
      ok: false,
      error: { code: 'unknown-function', message: 'No such function: nope' },
    });
  });

  it('reports malformed JSON as data', () => {
    const r = JSON.parse(engine.call('engine.info', '{not json')) as CallResult;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('bad-argument');
  });

  it('rejects a non-object argument', () => {
    const r = JSON.parse(engine.call('engine.info', '[]')) as CallResult;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('bad-argument');
  });

  it('catches a throwing implementation', () => {
    // `form.validate` with a form whose questions is not an array
    // makes the walker throw; the host must get data back.
    const r = viaBundle('form.validate', { form: { questions: 5 }, response: {} });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('threw');
  });
});

/**
 * One representative argument per surface function. The point is not
 * to test the implementations (their own packages do that) but to
 * prove each one is reachable through the bundle and agrees with the
 * TypeScript on the same input.
 */
const form = {
  schemaVersion: 1,
  id: 'f',
  title: 'T',
  questions: [
    { id: 'kind', type: 'select-one', label: 'Kind', required: true, choices: [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
    ] },
    {
      id: 'count',
      type: 'integer',
      label: 'Count',
      visibleIf: { op: 'eq', left: { ref: 'kind' }, right: { value: 'a' } },
      constraint: { op: 'gte', left: { ref: 'count' }, right: { value: 0 } },
    },
    {
      id: 'double',
      type: 'calculated',
      label: 'Double',
      calculate: { op: 'mul', left: { ref: 'count' }, right: { value: 2 } },
    },
    {
      id: 'insp',
      type: 'group',
      label: 'Inspections',
      repeat: {},
      children: [{ id: 'note', type: 'text', label: 'Note', required: true }],
    },
  ],
};

const fields = [
  { name: 'kind', type: 'string', nullable: false },
  { name: 'count', type: 'integer' },
  { name: 'submitted_at', type: 'datetime' },
  { name: 'submitted_by', type: 'string' },
];

const row = {
  dataLayerId: 'dl',
  layerKey: 'pts',
  globalId: 'g1',
  queuedAt: '2026-09-13T10:00:00.000Z',
  syncStatus: 'failed',
  lastAttemptAt: '2026-09-13T10:00:10.000Z',
  retryCount: 2,
  ownerUserId: 'u1',
};

const netLine = (id: string, a: number[], b: number[]) => ({
  id,
  geometry: { type: 'LineString', coordinates: [a, b] },
  properties: {},
});
const netPipes = [
  netLine('p1', [-80.5, 43.45], [-80.499, 43.45]),
  netLine('p2', [-80.499, 43.45], [-80.498, 43.45]),
  netLine('p3', [-80.498, 43.45], [-80.497, 43.45]),
];
const netValves = [
  { id: 'v1', geometry: { type: 'Point', coordinates: [-80.4992, 43.45] }, properties: {} },
  { id: 'v2', geometry: { type: 'Point', coordinates: [-80.4978, 43.45] }, properties: {} },
];

const cases: Array<[string, unknown]> = [
  ['engine.info', {}],
  ['form.requirement', { form }],
  ['form.validate', { form, response: { kind: 'a', count: -1, insp: [{}] } }],
  ['form.state', { form, response: { kind: 'b', insp: [{ note: 'x' }, {}] } }],
  ['form.applyCalculations', { form, response: { kind: 'a', count: 4 } }],
  ['form.clearNarrowed', { form, before: { kind: 'a' }, after: { kind: 'b' } }],
  ['form.pruneHidden', { form, response: { kind: 'b', count: 4, insp: [{ note: 'x' }] } }],
  [
    'form.fromLayer',
    {
      layer: { key: 'pts', label: 'Points', fields, popup: { hidden: ['count'] } },
      options: { dataLayerId: 'dl', formId: 'pts' },
    },
  ],
  [
    'feature.validate',
    { fields, properties: { kind: 'a', count: '7' }, options: { mode: 'create' } },
  ],
  [
    'feature.stamp',
    {
      fields,
      properties: { kind: 'a' },
      context: { userId: 'u1', capturedAt: '2026-09-13T09:00:00.000Z' },
    },
  ],
  ['feature.isServerStampedField', { name: 'submitted_by' }],
  [
    'geometry.validate',
    { geometry: { type: 'Polygon', coordinates: [[[0, 0], [2, 2], [2, 0], [0, 2], [0, 0]]] }, expected: 'Polygon' },
  ],
  ['geometry.validate', { geometry: { type: 'Point', coordinates: [-117, 34] } }],
  [
    'feature.stampGps',
    {
      fields: [{ name: 'accuracy', label: 'accuracy', type: 'number', nullable: true }],
      properties: { a: 1 },
      geometry: { type: 'Point', coordinates: [-117, 34] },
      fix: {
        lon: -117,
        lat: 34,
        accuracyM: 4,
        altitudeM: null,
        altitudeAccuracyM: null,
        headingDeg: null,
        speedMps: null,
        fixAt: 1790000000000,
      },
    },
  ],
  [
    'tap.build',
    {
      button: { id: 'b1', label: 'Pothole', dataLayerId: 'l1', values: { kind: 'pothole' } },
      fields: [
        { name: 'kind', label: 'kind', type: 'string', nullable: true },
        { name: 'gps_accuracy_m', label: 'acc', type: 'number', nullable: true },
      ],
      fix: {
        lon: -117,
        lat: 34,
        accuracyM: 4,
        altitudeM: null,
        altitudeAccuracyM: null,
        headingDeg: null,
        speedMps: null,
        fixAt: 1790000000000,
      },
      collectionRequiredM: 5,
    },
  ],
  ['tap.validate', { board: { buttons: [] } }],
  [
    'rules.apply',
    {
      rules: [
        {
          id: 'r1',
          kind: 'calculate',
          field: 'common',
          trigger: 'both',
          expression: "lookup(layer('Species'), 'code', {{kind}}, 'common_name')",
        },
        {
          id: 'r2',
          kind: 'constraint',
          trigger: 'both',
          expression: "{{kind}} != 'x'",
          message: 'x is not allowed',
        },
      ],
      fields: [
        { name: 'kind', label: 'kind', type: 'string', nullable: true },
        { name: 'common', label: 'common', type: 'string', nullable: true },
      ],
      properties: { kind: 'a' },
      operation: 'create',
      sources: [
        {
          name: 'Species',
          fields: [
            { name: 'code', type: 'string' },
            { name: 'common_name', type: 'string' },
          ],
          rows: [{ code: 'a', common_name: 'Apple' }],
        },
      ],
    },
  ],
  [
    'rules.validate',
    {
      rules: [{ id: 'r1', kind: 'calculate', field: 'nope', trigger: 'both', expression: '1' }],
      fields: [{ name: 'kind', label: 'kind', type: 'string', nullable: true }],
    },
  ],
  ['gps.accuracy', { accuracyM: 12.4, collectionM: 5, userM: 8 }],
  ['gps.accuracy', { accuracyM: null, collectionM: 5, userM: null }],
  [
    'gnss.parse',
    {
      lines: ['$GPGGA,175959,3355.0,N,11701.0,W,1,7,1.5,100.0,M,,M,,*7C'],
      state: null,
      nowMs: Date.UTC(2026, 10, 23, 18, 0, 0),
    },
  ],
  ['feature.schemaCanonical', { fields }],
  [
    'filter.matches',
    {
      properties: { status: 'open' },
      filter: { combinator: 'all', clauses: [{ field: 'status', op: '!=', value: 'closed' }] },
    },
  ],
  [
    'queue.fold',
    {
      prior: { op: 'insert', geometry: { type: 'Point', coordinates: [0, 0] }, properties: { a: 1 } },
      next: { op: 'update', geometry: null, properties: { b: 2 } },
    },
  ],
  [
    'queue.foldChain',
    {
      chain: [
        { op: 'insert', geometry: null, properties: { a: 1 } },
        { op: 'delete', geometry: null, properties: null },
      ],
    },
  ],
  ['queue.retryDelayMs', { retryCount: 3 }],
  ['queue.isClaimable', { row, nowMs: Date.parse('2026-09-13T10:00:20.000Z') }],
  [
    'queue.isClaimable',
    { row, nowMs: Date.parse('2026-09-13T10:00:20.000Z'), options: { ignoreBackoff: true } },
  ],
  ['queue.isOwnedBy', { row, currentUserId: 'u2' }],
  [
    'queue.chainHeads',
    {
      rows: [row, { ...row, queuedAt: '2026-09-13T09:00:00.000Z', syncStatus: 'pending', retryCount: 0, extra: 'kept' }],
      nowMs: Date.parse('2026-09-13T12:00:00.000Z'),
    },
  ],
  [
    'queue.waitsForParent',
    {
      row: { op: 'insert', dataLayerId: 'dl', layerKey: 'visits', properties: { site_gid: '{ABC}' } },
      unsentInserts: ['x'],
      links: [{ dataLayerId: 'dl', childLayerKey: 'visits', fkColumn: 'site_gid' }],
    },
  ],
  ['sync.outcome', { status: 404, op: 'delete' }],
  ['sync.outcome', { status: 422, op: 'insert' }],
  [
    'sync.isOwnEditEcho',
    {
      edit: { op: 'update', geometry: null, properties: { a: 1 } },
      current: { geometry: null, properties: { a: 1, _observation_id: 'o' } },
    },
  ],
  [
    'sync.deltaNext',
    {
      page: {
        syncVersion: 9,
        changes: [{ observationId: 'o', entity: 'e', kind: 'create', syncVersion: 4 }],
        truncated: true,
        nextSince: 4,
        nextAfter: 'o',
      },
      since: 0,
    },
  ],
  [
    'sync.deltaProperties',
    {
      change: {
        observationId: 'o',
        entity: 'e',
        kind: 'update',
        syncVersion: 4,
        txTime: '2026-11-08T00:00:00.000Z',
        authorSub: 'u',
        properties: { a: 1 },
      },
      prior: { _created_by: 'w', _created_at: '2026-11-01T00:00:00.000Z' },
    },
  ],
  ['message.sanitize', { message: { code: 'sync.rejected', params: { status: 422 } } }],
  ['message.sanitize', { message: 'old client text' }],
  // The network cases run in order: the engine keeps the loaded network.
  ['network.begin', { key: 'n', config: { kind: 'water' } }],
  ['network.add', { key: 'n', layer: 'pipes', features: netPipes }],
  ['network.add', { key: 'n', layer: 'valves', features: netValves }],
  ['network.finish', { key: 'n' }],
  ['network.trace', { key: 'n', request: { kind: 'isolate', at: { point: { lon: -80.4995, lat: 43.45 } } } }],
  ['network.check', { key: 'n' }],
  ['network.unload', { key: 'n' }],
];

describe('surface round-trips through the bundle', () => {
  it.each(cases)('%s', (name, args) => {
    const fromBundle = viaBundle(name, args);
    const fromTs = viaTs(name, args);
    expect(fromBundle.ok).toBe(true);
    expect(fromBundle).toEqual(fromTs);
  });

  it('covers every surface function', () => {
    const covered = new Set(cases.map(([name]) => name));
    expect([...covered].sort()).toEqual(SURFACE_NAMES);
  });

  it('produces the expected shapes on a few spot checks', () => {
    const v = viaBundle('form.validate', {
      form,
      response: { kind: 'a', count: -1, insp: [{}] },
    });
    expect(v.ok && v.result).toEqual({
      ok: false,
      errors: [
        { questionId: 'count', message: 'Value is not valid.' },
        { questionId: 'insp[0].note', message: 'This field is required.' },
      ],
    });

    const s = viaBundle('form.state', { form, response: { kind: 'b', insp: [{}, {}] } });
    expect(s.ok && s.result).toEqual({
      questions: [
        { path: 'kind', id: 'kind', visible: true, required: true, readOnly: false },
        { path: 'count', id: 'count', visible: false, required: false, readOnly: false },
        { path: 'double', id: 'double', visible: true, required: false, readOnly: true },
        { path: 'insp', id: 'insp', visible: true, required: false, readOnly: false },
        { path: 'insp[0].note', id: 'note', visible: true, required: true, readOnly: false },
        { path: 'insp[1].note', id: 'note', visible: true, required: true, readOnly: false },
      ],
    });

    const heads = viaBundle('queue.chainHeads', {
      rows: [row, { ...row, queuedAt: '2026-09-13T09:00:00.000Z', syncStatus: 'pending', retryCount: 0, extra: 'kept' }],
      nowMs: Date.parse('2026-09-13T12:00:00.000Z'),
    });
    // One head per feature, the oldest, with host fields carried through.
    expect(heads.ok && heads.result).toEqual([
      { ...row, queuedAt: '2026-09-13T09:00:00.000Z', syncStatus: 'pending', retryCount: 0, extra: 'kept' },
    ]);

    const wait = (unsentInserts: string[]) =>
      viaBundle('queue.waitsForParent', {
        row: { op: 'insert', dataLayerId: 'dl', layerKey: 'visits', properties: { site_gid: 's1' } },
        unsentInserts,
        links: [{ dataLayerId: 'dl', childLayerKey: 'visits', fkColumn: 'site_gid' }],
      });
    expect(wait(['s1'])).toEqual({ ok: true, result: true });
    expect(wait([])).toEqual({ ok: true, result: false });

    expect(viaBundle('sync.outcome', { status: 404, op: 'delete' })).toEqual({ ok: true, result: 'done' });
    expect(viaBundle('sync.outcome', { status: 422, op: 'insert' })).toEqual({ ok: true, result: 'rejected' });
    expect(
      viaBundle('sync.deltaNext', {
        page: { syncVersion: 9, changes: [], truncated: true, nextSince: 4, nextAfter: 'o' },
        since: 0,
      }),
    ).toEqual({ ok: true, result: { kind: 'next', since: 4, after: 'o', safeCursor: 3 } });
  });
});

/**
 * The shared conformance cases (packages/form-schema/conformance),
 * through the bundle in the bare vm context. The Android emulator
 * test runs the same files through QuickJS; this is the fast check
 * that the bundle, as opposed to the TypeScript, gives the recorded
 * answers, and it runs in the web CI job.
 */
describe('conformance cases through the bundle', () => {
  const casesDir = join(pkgDir, '..', 'form-schema', 'conformance', 'cases');
  const files = readdirSync(casesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  it('finds the cases', () => {
    expect(files.length).toBeGreaterThanOrEqual(20);
  });

  it.each(files)('%s', (file) => {
    const c = JSON.parse(readFileSync(join(casesDir, file), 'utf8')) as {
      form: unknown;
      response: unknown;
      expected: {
        visible: Record<string, boolean>;
        required: Record<string, boolean>;
        calculated: unknown;
        violations: unknown;
      };
    };
    const args = { form: c.form, response: c.response };
    const state = viaBundle('form.state', args);
    const calc = viaBundle('form.applyCalculations', args);
    const val = viaBundle('form.validate', args);
    if (!state.ok || !calc.ok || !val.ok) throw new Error(`${file}: the engine returned an error`);
    const visible: Record<string, boolean> = {};
    const required: Record<string, boolean> = {};
    for (const q of (state.result as { questions: Array<{ path: string; visible: boolean; required: boolean }> })
      .questions) {
      visible[q.path] = q.visible;
      required[q.path] = q.required;
    }
    expect(visible).toEqual(c.expected.visible);
    expect(required).toEqual(c.expected.required);
    expect(calc.result).toEqual(c.expected.calculated);
    expect(
      (val.result as { errors: Array<{ questionId: string; message: string }> }).errors.map((e) => ({
        questionId: e.questionId,
        message: e.message,
      })),
    ).toEqual(c.expected.violations);
  });
});

/**
 * The narrowed-choice-list cases (`form-schema/conformance/filter-cases`)
 * through the bundle: the allowed choices per filtered question and what a
 * change clears. Only this Node test runs them so far: the Android emulator
 * and iPhone engine tests still read `cases` and `feature-cases` only, and
 * each phone slice must add `filter-cases` (and the iOS project resources).
 */
describe('filter conformance cases through the bundle', () => {
  const casesDir = join(pkgDir, '..', 'form-schema', 'conformance', 'filter-cases');
  const files = readdirSync(casesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  it('finds the cases', () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  it.each(files)('%s', (file) => {
    const c = JSON.parse(readFileSync(join(casesDir, file), 'utf8')) as {
      form: unknown;
      response: unknown;
      change?: { before: unknown; after: unknown };
      expected: { state: Record<string, unknown>; cleared?: unknown };
    };
    const state = viaBundle('form.state', { form: c.form, response: c.response });
    if (!state.ok) throw new Error(`${file}: the engine returned an error`);
    const got: Record<string, unknown> = {};
    for (const q of (state.result as {
      questions: Array<{ path: string; allowedChoices?: number[]; waitingOnEarlier?: boolean; outsideList?: string[] }>;
    }).questions) {
      if (!q.allowedChoices) continue;
      got[q.path] = {
        allowed: q.allowedChoices,
        waiting: q.waitingOnEarlier === true,
        ...(q.outsideList ? { outside: q.outsideList } : {}),
      };
    }
    expect(got).toEqual(c.expected.state);
    if (c.change) {
      const cleared = viaBundle('form.clearNarrowed', { form: c.form, before: c.change.before, after: c.change.after });
      if (!cleared.ok) throw new Error(`${file}: the engine returned an error`);
      expect(cleared.result).toEqual(c.expected.cleared);
    }
  });
});

/**
 * The feature conformance cases (`form-schema/conformance/feature-cases`)
 * through the bundle: `feature.validate` for a layer schema and a set of
 * attributes. The TypeScript side and the freeze are checked in
 * `feature-conformance.spec.ts`; the emulator runs the same files through
 * QuickJS.
 */
describe('feature conformance cases through the bundle', () => {
  const casesDir = join(pkgDir, '..', 'form-schema', 'conformance', 'feature-cases');
  const files = readdirSync(casesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  it('finds the cases', () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
  });

  it.each(files)('%s', (file) => {
    const c = JSON.parse(readFileSync(join(casesDir, file), 'utf8')) as {
      call?: string;
      args?: Record<string, unknown>;
      fields: unknown;
      properties: unknown;
      options?: unknown;
      expected: unknown;
    };
    const r = viaBundle(
      c.call ?? 'feature.validate',
      c.args ?? {
        fields: c.fields,
        properties: c.properties,
        options: c.options,
      },
    );
    if (!r.ok) throw new Error(`${file}: the engine returned an error`);
    expect(r.result).toEqual(c.expected);
  });
});
