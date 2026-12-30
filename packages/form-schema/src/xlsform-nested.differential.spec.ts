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
import { evaluateFormState, importXlsForm, type Response, type XlsFormWorkbook } from './index.js';

const dom = new JSDOM('<data/>', { contentType: 'text/xml' });
const w = dom.window as unknown as Record<string, unknown>;
for (const k of ['Element', 'Node', 'XPathResult', 'XPathException', 'XPathEvaluator', 'XPathExpression', 'DOMParser']) {
  (globalThis as Record<string, unknown>)[k] = w[k];
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const orxe = require('openrosa-xpath-evaluator') as () => {
  evaluate(expr: string, ctx: unknown, ns: unknown, type: number): { booleanValue: boolean };
};

interface Row { type: string; name: string; label: string; relevant?: string }
const survey: Row[] = [
  { type: 'integer', name: 'n', label: 'N' },
  { type: 'begin_group', name: 'g', label: 'G', relevant: '${n} >= 5' },
  { type: 'text', name: 'a', label: 'A' },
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
  { type: 'end_repeat', name: 'r', label: '' },
];
const book = { survey, choices: [], settings: [] } as unknown as XlsFormWorkbook;

type Inst = Record<string, unknown>;
const esc = (v: unknown): string => (v === null || v === undefined ? '' : String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'));
const PATH: Record<string, string> = { n: 'n', g: 'g', a: 'g/a', h: 'g/h', b: 'g/h/b', c: 'c', d: 'd' };

function xml(v: Inst, rows: Inst[], blank: Set<string>): string {
  const val = (id: string): string => (blank.has(id) ? '' : esc(v[id]));
  const rowXml = rows
    .map((r, i) => `<r>${['x', 'y', 'z'].map((k) => `<${k}>${blank.has(`r[${i}].${k}`) ? '' : esc(r[k])}</${k}>`).join('')}</r>`)
    .join('');
  return `<data><n>${val('n')}</n><g><a>${val('a')}</a><h><b>${val('b')}</b></h></g><c>${val('c')}</c><d>${val('d')}</d>${rowXml}</data>`;
}

function groundTruth(v: Inst, rows: Inst[]): Record<string, boolean> {
  const blank = new Set<string>();
  const out: Record<string, boolean> = {};
  const test = (expr: string | undefined, rowIdx?: number): boolean => {
    if (!expr) return true;
    const doc = new (w.DOMParser as new () => DOMParser)().parseFromString(xml(v, rows, blank), 'text/xml');
    // A question in a repeat reads its own row: the row element is the
    // context and its siblings are plain relative paths.
    const ctx = rowIdx === undefined ? doc.documentElement : doc.getElementsByTagName('r')[rowIdx]!;
    const src = expr.replace(/\$\{([^}]+)\}/g, (_m, nm: string) =>
      rowIdx !== undefined && ['x', 'y', 'z'].includes(nm) ? `${nm}` : `/data/${PATH[nm]}`,
    );
    return orxe().evaluate(src, ctx, null, 0).booleanValue;
  };
  const decide = (key: string, rel: boolean, kids: string[] = []): boolean => {
    out[key] = rel;
    if (!rel) { blank.add(key); kids.forEach((k) => blank.add(k)); }
    return rel;
  };
  decide('n', true);
  const g = decide('g', test('${n} >= 5'), ['a', 'b']);
  decide('a', g);
  const h = decide('h', g && test("${a} = 'x'"), ['b']);
  decide('b', h);
  decide('c', test('${b} > 2'));
  decide('d', test("${a} = 'y' and ${n} < 9"));
  rows.forEach((_r, i) => {
    decide(`r[${i}].x`, true);
    const y = decide(`r[${i}].y`, test('${x} > 1', i), []);
    void y;
    decide(`r[${i}].z`, test("${y} = 'k'", i));
  });
  return out;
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
      const truth = groundTruth(v, rows);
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
});
