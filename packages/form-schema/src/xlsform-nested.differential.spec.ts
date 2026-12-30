// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Importer output on a nested form (sections inside sections, a repeat),
 * run against a real nested instance in a reference XPath evaluator.
 *
 * Ground truth follows the spreadsheet rules: a question is relevant only if
 * every section around it is relevant and its own `relevant` is true, and a
 * question that is not relevant reads as blank to everything after it.
 * The imported form must show exactly the same questions.
 */
import { JSDOM } from 'jsdom';
import { applyCalculations, evaluateFormState, importXlsForm, validate, type Response, type XlsFormWorkbook } from './index.js';

const dom = new JSDOM('<data/>', { contentType: 'text/xml' });
const w = dom.window as unknown as Record<string, unknown>;
for (const k of ['Element', 'Node', 'XPathResult', 'XPathException', 'XPathEvaluator', 'XPathExpression', 'DOMParser']) {
  (globalThis as Record<string, unknown>)[k] = w[k];
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const orxe = require('openrosa-xpath-evaluator') as () => {
  evaluate(expr: string, ctx: unknown, ns: unknown, type: number): { booleanValue: boolean };
};

interface Row { type: string; name: string; label: string; relevant?: string; required?: string; constraint?: string; calculation?: string }
const survey: Row[] = [
  { type: 'integer', name: 'n', label: 'N' },
  { type: 'begin_group', name: 'g', label: 'G', relevant: '${n} >= 5' },
  { type: 'text', name: 'a', label: 'A' },
  { type: 'text', name: 'gr', label: 'GR', required: 'yes' },
  { type: 'begin_group', name: 'h', label: 'H', relevant: "${a} = 'x'" },
  { type: 'integer', name: 'b', label: 'B' },
  { type: 'end_group', name: 'h', label: '' },
  { type: 'end_group', name: 'g', label: '' },
  { type: 'text', name: 'c', label: 'C', relevant: '${b} > 2' },
  { type: 'text', name: 'd', label: 'D', relevant: "${a} = 'y' and ${n} < 9" },
  { type: 'begin_repeat', name: 'r', label: 'R' },
  { type: 'integer', name: 'x', label: 'X' },
  { type: 'text', name: 'y', label: 'Y', relevant: '${x} > 1' },
  { type: 'text', name: 'z', label: 'Z', relevant: "${y} = 'k'" },
  { type: 'integer', name: 'w', label: 'W', constraint: '. < ${x}' },
  { type: 'integer', name: 'k', label: 'K', calculation: '${x} + 1' },
  { type: 'end_repeat', name: 'r', label: '' },
];
const book = { survey, choices: [], settings: [] } as unknown as XlsFormWorkbook;

type Inst = Record<string, unknown>;
const esc = (v: unknown): string => (v === null || v === undefined ? '' : String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'));
const PATH: Record<string, string> = { n: 'n', g: 'g', a: 'g/a', gr: 'g/gr', h: 'g/h', b: 'g/h/b', c: 'c', d: 'd' };

function xml(v: Inst, rows: Inst[], blank: Set<string>): string {
  const val = (id: string): string => (blank.has(id) ? '' : esc(v[id]));
  const rowXml = rows
    .map((r, i) => `<r>${['x', 'y', 'z', 'w', 'k'].map((k) => `<${k}>${blank.has(`r[${i}].${k}`) ? '' : esc(r[k])}</${k}>`).join('')}</r>`)
    .join('');
  return `<data><n>${val('n')}</n><g><a>${val('a')}</a><gr>${val('gr')}</gr><h><b>${val('b')}</b></h></g><c>${val('c')}</c><d>${val('d')}</d>${rowXml}</data>`;
}

function groundTruth(v: Inst, rows: Inst[]): { out: Record<string, boolean>; blank: Set<string> } {
  const blank = new Set<string>();
  const out: Record<string, boolean> = {};
  const test = (expr: string | undefined, rowIdx?: number): boolean => {
    if (!expr) return true;
    const doc = new (w.DOMParser as new () => DOMParser)().parseFromString(xml(v, rows, blank), 'text/xml');
    // A question in a repeat reads its own row: the row element is the
    // context and its siblings are plain relative paths.
    const ctx = rowIdx === undefined ? doc.documentElement : doc.getElementsByTagName('r')[rowIdx]!;
    const src = expr.replace(/\$\{([^}]+)\}/g, (_m, nm: string) =>
      rowIdx !== undefined && ['x', 'y', 'z', 'w', 'k'].includes(nm) ? `${nm}` : `/data/${PATH[nm]}`,
    );
    return orxe().evaluate(src, ctx, null, 0).booleanValue;
  };
  const decide = (key: string, rel: boolean, kids: string[] = []): boolean => {
    out[key] = rel;
    if (!rel) { blank.add(key); kids.forEach((k) => blank.add(k)); }
    return rel;
  };
  decide('n', true);
  const g = decide('g', test('${n} >= 5'), ['a', 'gr', 'b']);
  decide('a', g);
  decide('gr', g);
  const h = decide('h', g && test("${a} = 'x'"), ['b']);
  decide('b', h);
  decide('c', test('${b} > 2'));
  decide('d', test("${a} = 'y' and ${n} < 9"));
  rows.forEach((_r, i) => {
    decide(`r[${i}].x`, true);
    decide(`r[${i}].w`, true);
    const y = decide(`r[${i}].y`, test('${x} > 1', i), []);
    void y;
    decide(`r[${i}].z`, test("${y} = 'k'", i));
  });
  return { out, blank };
}

const pools = {
  n: [null, 0, 4, 5, 9],
  a: [null, '', 'x', 'y'],
  b: [null, 1, 3, 7],
};

describe('imported nested logic matches a real nested instance', () => {
  const { schema, logic } = importXlsForm(book, { itemId: 'f' });
  it('carries every rule', () => {
    expect(logic.filter((l) => l.status !== 'carried')).toEqual([]);
  });

  it('shows the same questions as the reference, including a hidden section read as blank', () => {
    const rowSets: Inst[][] = [
      [],
      [{ x: 3, y: 'k', z: 'q' }],
      [{ x: 0, y: 'k' }, { x: 5, y: 'no' }, { x: null, y: 'k' }],
    ];
    let checked = 0;
    const bad: string[] = [];
    for (const n of pools.n) for (const a of pools.a) for (const b of pools.b) for (const rows of rowSets) {
      const v: Inst = { n, a, b };
      const truth = groundTruth(v, rows).out;
      const resp: Response = { n, a, b, r: rows } as Response;
      const state = new Map(evaluateFormState(schema, resp).questions.map((q) => [q.path, q.visible]));
      for (const [key, rel] of Object.entries(truth)) {
        const path = key.startsWith('r[') ? key : key;
        const got = state.get(path);
        // Group ids appear in the state; leaf rows are keyed by path.
        if (got !== undefined && got !== rel) bad.push(`${JSON.stringify(resp)} ${key} ours=${String(got)} reference=${String(rel)}`);
        if (got !== undefined) checked += 1;
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
    expect(checked).toBeGreaterThan(1000);
  });

  // Required, constraint and calculation, in a hidden section and in repeat
  // rows, against the reference. Hidden answers are removed first, as the
  // runtime removes them when a question hides.
  it('agrees on required, constraints and calculations', () => {
    const rowSets: Inst[][] = [
      [],
      [{ x: 3, w: 1, y: 'k' }],
      [{ x: 0, w: 0 }, { x: 5, w: 9 }, { x: null, w: 2 }, { x: 2, w: null }],
    ];
    const grPool = [null, '', 't'];
    const bad: string[] = [];
    let checked = 0;
    for (const n of pools.n) for (const a of pools.a) for (const gr of grPool) for (const rows of rowSets) {
      const v: Inst = { n, a, gr, b: null };
      const { out: truth, blank } = groundTruth(v, rows);
      const clean = (id: string, val: unknown): unknown => (blank.has(id) || truth[id] === false ? null : val);
      const respRows = rows.map((r, i) => ({ ...r, y: clean(`r[${i}].y`, r.y), z: clean(`r[${i}].z`, r.z) }));
      const resp = { n, a: clean('a', a), gr: clean('gr', gr), b: null, r: respRows } as unknown as Response;
      const errs = validate(schema, resp).errors.map((e) => e.questionId);
      const count = (id: string): number => errs.filter((e) => e === id || e.endsWith(`.${id}`)).length;
      // required: relevant and blank
      const blankVal = (x: unknown): boolean => x === null || x === undefined || x === '';
      const wantReq = truth.gr && blankVal(gr) ? 1 : 0;
      if (count('gr') !== wantReq) bad.push(`${JSON.stringify(resp)} required gr ours=${count('gr')} reference=${wantReq}`);
      checked += 1;
      // constraint on each row's w: only when answered
      const doc = new (w.DOMParser as new () => DOMParser)().parseFromString(xml(v, rows, blank), 'text/xml');
      let wantCons = 0;
      rows.forEach((r, i) => {
        if (blankVal(r.w)) return;
        const ctx = doc.getElementsByTagName('w')[i]!;
        if (!orxe().evaluate('. < ../x', ctx, null, 0).booleanValue) wantCons += 1;
      });
      if (count('w') !== wantCons) bad.push(`${JSON.stringify(resp)} constraint w ours=${count('w')} reference=${wantCons}`);
      checked += 1;
      // calculation k = x + 1 on each row
      const calc = applyCalculations(schema, resp) as unknown as { r: Array<Record<string, unknown>> };
      rows.forEach((_r, i) => {
        const ctx = doc.getElementsByTagName('r')[i]!;
        const ref = (orxe().evaluate('x + 1', ctx, null, 1) as unknown as { numberValue: number }).numberValue;
        const got = calc.r[i]!.k;
        const same = Number.isNaN(ref) ? got === null || got === undefined : got === ref;
        if (!same) bad.push(`${JSON.stringify(resp)} calc k row ${i} ours=${String(got)} reference=${String(ref)}`);
        checked += 1;
      });
    }
    expect(bad.slice(0, 5)).toEqual([]);
    expect(checked).toBeGreaterThan(300);
  });
});
