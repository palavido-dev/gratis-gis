// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Differential proof for the XLSForm translator.
 *
 * Each XLSForm expression below is translated, then evaluated in our engine
 * and (the original text) in a reference XPath evaluator, Enketo's
 * openrosa-xpath-evaluator, over generated answers: unanswered, blank,
 * numeric text, zero, negatives, multiple-choice lists, dates. The two must
 * agree on every combination or the shape is not allowed to translate.
 *
 * The reference evaluator is a test-only dependency (Apache-2.0). It is never
 * bundled.
 */
import { evaluate, type Expression, type QuestionType, type Response } from './index.js';
import { translateBoolean, translateCalculation, type TranslateEnv } from './xpath-translate.js';

// A plain XML DOM and DOM-style XPath for the reference evaluator (see the helper).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const refDom = require('../conformance/reference-dom.cjs') as { parse(xml: string): Document };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const orxe = require('openrosa-xpath-evaluator') as () => {
  evaluate(expr: string, ctx: unknown, ns: unknown, type: number): {
    resultType: number;
    booleanValue: boolean;
    numberValue: number;
    stringValue: string;
  };
};

const dayMs = 86_400_000;
const iso = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const now = Date.now();
const POOL: Partial<Record<QuestionType, unknown[]>> = {
  integer: [null, 0, 5, -3, 17, 18, 100, 2.5, '5', '-3', '2.5'],
  number: [null, 0, 5, -3, 17, 18, 100, 2.5, -2.5, -0.5, 0.5, 1.5, -1.5, '5', '-3', '2.5'],
  text: [null, '', ' ', '  ', 'abc', '5', '05', '-1', '5.0', '10', '9', 'Yes', 'a b', 'ab', 'abc', 'a1', '12', '3.5', '007', 'ab\n', '\n12', '12\n', '😀', '😀😀', 'a😀', 'a\rb', 'abc\r', 'a\u2028b', 'a\u00a0b', 'a\tb', '\u3000', 'x\u2003y', ' a '],
  'select-one': [null, '', 'a', 'b', 'yes'],
  'select-many': [null, [], ['a'], ['a', 'b'], ['b']],
  date: [null, '', iso(new Date(now)), iso(new Date(now - dayMs)), iso(new Date(now + dayMs))],
};

const xml = (r: Response): string =>
  '<data>' +
  Object.entries(r)
    .map(([k, v]) => {
      const s = v === null || v === undefined ? '' : Array.isArray(v) ? v.join(' ') : String(v);
      // The XML parser turns a literal carriage return, NEL (U+0085) or line separator (U+2028)
      // into a line feed; send them as character references so the reference sees the real text.
      return `<${k}>${s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/[\r\u0085\u2028]/g, (c) => `&#${c.charCodeAt(0)};`)}</${k}>`;
    })
    .join('') +
  '</data>';

function reference(src: string, r: Response, selfId: string | undefined): { s: string; b: boolean } {
  const doc = refDom.parse(xml(r));
  const ctx = selfId ? (doc.getElementsByTagName(selfId)[0] ?? doc.documentElement) : doc.documentElement;
  const expr = src.replace(/\$\{([^}]+)\}/g, (_m, n: string) => `/data/${n.trim()}`);
  const res = orxe().evaluate(expr, ctx, null, 0);
  // Boolean and string readings of the same result.
  // A path result is a node set: read the first node's text, as XPath does.
  if (res.resultType >= 4 && res.resultType <= 7) {
    const r2 = res as unknown as { iterateNext?: () => Node | null; snapshotItem?: (i: number) => Node | null };
    const node = r2.iterateNext ? r2.iterateNext() : (r2.snapshotItem?.(0) ?? null);
    const text = node?.textContent ?? '';
    return { b: node !== null, s: text };
  }
  switch (res.resultType) {
    case 3: return { b: res.booleanValue, s: String(res.booleanValue) };
    case 1: return { b: !Number.isNaN(res.numberValue) && res.numberValue !== 0, s: Number.isNaN(res.numberValue) ? '' : String(res.numberValue) };
    default: return { b: res.stringValue !== '', s: res.stringValue };
  }
}

const product = (pools: unknown[][]): unknown[][] =>
  pools.reduce<unknown[][]>((acc, p) => acc.flatMap((a) => p.map((v) => [...a, v])), [[]]);

interface Case {
  /** Answers on which a known, accepted difference may show (see ACCEPTED below). */
  accept?: boolean;
  xpath: string;
  types: Record<string, QuestionType>;
  self?: string;
}

function run(c: Case, kind: 'bool' | 'calc'): { translated: boolean; reason?: string; mismatches: string[] } {
  const env: TranslateEnv = {
    idOf: (n) => (c.types[n] ? n : undefined),
    typeOf: (id) => c.types[id],
    selfId: c.self,
  };
  const t = kind === 'bool' ? translateBoolean(c.xpath, env) : translateCalculation(c.xpath, env);
  if (!t.ok) return { translated: false, reason: t.reason, mismatches: [] };
  const ids = Object.keys(c.types);
  const pools = ids.map((id) => POOL[c.types[id]!] ?? [null]);
  const mismatches: string[] = [];
  for (const combo of product(pools)) {
    const resp: Response = Object.fromEntries(ids.map((id, i) => [id, combo[i]]));
    // An emoji is two characters to the reference and one to RE2; accepted and pinned below.
    if (c.accept && Object.values(resp).some((v) => typeof v === 'string' && /[\u{10000}-\u{10FFFF}]/u.test(v))) continue;
    const ref = reference(c.xpath, resp, c.self);
    let ours: unknown;
    try { ours = evaluate(t.value as Expression, resp); } catch (e) { ours = `THROW ${String(e)}`; }
    if (kind === 'bool') {
      if (Boolean(ours) !== ref.b) mismatches.push(`${JSON.stringify(resp)} ours=${String(Boolean(ours))} reference=${String(ref.b)}`);
    } else {
      const o = ours === null || ours === undefined ? '' : String(ours);
      const a = Number(o), b = Number(ref.s);
      const same = o === ref.s || (o !== '' && ref.s !== '' && Math.abs(a - b) < 1e-9);
      if (!same) mismatches.push(`${JSON.stringify(resp)} ours=${JSON.stringify(o)} reference=${JSON.stringify(ref.s)}`);
    }
  }
  return { translated: true, mismatches };
}

const T = (types: Record<string, QuestionType>, self?: string) => ({ types, ...(self ? { self } : {}) });

// Shapes that must translate AND agree everywhere.
const PROVEN_BOOL: Array<[string, Case]> = [
  ["text = 'lit'", { xpath: "${t} = 'Yes'", ...T({ t: 'text' }) }],
  ["text != 'lit'", { xpath: "${t} != 'Yes'", ...T({ t: 'text' }) }],
  ["select_one = 'lit'", { xpath: "${s} = 'a'", ...T({ s: 'select-one' }) }],
  ["select_one != 'lit'", { xpath: "${s} != 'a'", ...T({ s: 'select-one' }) }],
  ["text = ''", { xpath: "${t} = ''", ...T({ t: 'text' }) }],
  ["text != ''", { xpath: "${t} != ''", ...T({ t: 'text' }) }],
  ["select_one != ''", { xpath: "${s} != ''", ...T({ s: 'select-one' }) }],
  ["select_many != ''", { xpath: "${m} != ''", ...T({ m: 'select-many' }) }],
  ["select_many = ''", { xpath: "${m} = ''", ...T({ m: 'select-many' }) }],
  ["number != ''", { xpath: "${n} != ''", ...T({ n: 'integer' }) }],
  ["number = ''", { xpath: "${n} = ''", ...T({ n: 'integer' }) }],
  ["date != ''", { xpath: "${d} != ''", ...T({ d: 'date' }) }],
  ['number = 5', { xpath: '${n} = 5', ...T({ n: 'integer' }) }],
  ['number != 5', { xpath: '${n} != 5', ...T({ n: 'integer' }) }],
  ['number < 18', { xpath: '${n} < 18', ...T({ n: 'integer' }) }],
  ['number >= 18', { xpath: '${n} >= 18', ...T({ n: 'integer' }) }],
  ['number > 0', { xpath: '${n} > 0', ...T({ n: 'number' }) }],
  ['literal on the left', { xpath: '18 <= ${n}', ...T({ n: 'integer' }) }],
  ['. >= 0 and . <= 100', { xpath: '. >= 0 and . <= 100', ...T({ n: 'integer' }, 'n') }],
  ['ref ordering', { xpath: '${a} < ${b}', ...T({ a: 'integer', b: 'integer' }) }],
  ['and', { xpath: "${s} = 'a' and ${n} >= 18", ...T({ s: 'select-one', n: 'integer' }) }],
  ['or', { xpath: "${s} = 'a' or ${n} < 18", ...T({ s: 'select-one', n: 'integer' }) }],
  ['not()', { xpath: "not(${s} = 'a')", ...T({ s: 'select-one' }) }],
  ['selected()', { xpath: "selected(${m}, 'a')", ...T({ m: 'select-many' }) }],
  ['not(selected())', { xpath: "not(selected(${m}, 'a'))", ...T({ m: 'select-many' }) }],
  ['selected() on select_one', { xpath: "selected(${s}, 'a')", ...T({ s: 'select-one' }) }],
  ['count-selected', { xpath: 'count-selected(${m}) >= 2', ...T({ m: 'select-many' }) }],
  ['count-selected =', { xpath: 'count-selected(${m}) = 0', ...T({ m: 'select-many' }) }],
  ['string-length', { xpath: 'string-length(${t}) <= 3', ...T({ t: 'text' }) }],
  ['string-length >', { xpath: 'string-length(.) > 0', ...T({ t: 'text' }, 't') }],
  ['contains', { xpath: "contains(${t}, 'b')", ...T({ t: 'text' }) }],
  ['starts-with', { xpath: "starts-with(${t}, 'a')", ...T({ t: 'text' }) }],
  ['ends-with', { xpath: "ends-with(${t}, 'c')", ...T({ t: 'text' }) }],
  ['regex digits', { xpath: "regex(., '^[0-9]+$')", ...T({ t: 'text' }, 't') }],
  ['regex dot', { xpath: "regex(${t}, '^.{1,5}$')", accept: true, ...T({ t: 'text' }) }],
  ['regex dot star', { xpath: "regex(${t}, '^.*$')", accept: true, ...T({ t: 'text' }) }],
  ['regex negated class', { xpath: "regex(${t}, '^[^0-9]{1,3}$')", accept: true, ...T({ t: 'text' }) }],
  ['regex not digit', { xpath: "regex(${t}, '^\\D{1,3}$')", accept: true, ...T({ t: 'text' }) }],
  ['regex not word', { xpath: "regex(${t}, '^\\W{2}$')", accept: true, ...T({ t: 'text' }) }],
  ['regex space', { xpath: "regex(${t}, '^\\s+$')", ...T({ t: 'text' }) }],
  ['regex not space', { xpath: "regex(${t}, '^\\S+$')", ...T({ t: 'text' }) }],
  ['regex email shape', { xpath: "regex(${t}, '^[^@\\s]+@[^@\\s]+$')", accept: true, ...T({ t: 'text' }) }],
  ['regex padded', { xpath: "regex(${t}, '^\\s*\\d+\\s*$')", ...T({ t: 'text' }) }],
  ['regex may be empty', { xpath: "regex(${t}, '^[0-9]*$')", ...T({ t: 'text' }) }],
  ['regex groups', { xpath: "regex(${t}, '^(ab|Yes)[a-z ]{0,2}$')", ...T({ t: 'text' }) }],
  ['regex not', { xpath: "not(regex(${t}, '^\\d\\.?\\d*$'))", ...T({ t: 'text' }) }],
  ['regex select_one', { xpath: "regex(${s}, '^(a|b)$')", ...T({ s: 'select-one' }) }],
  ['date <= today()', { xpath: '. <= today()', ...T({ d: 'date' }, 'd') }],
  ['date > today()', { xpath: '${d} > today()', ...T({ d: 'date' }) }],
];

// Shapes that must be REFUSED, with the reason class.
const REFUSED_BOOL: Array<[string, Case, RegExp]> = [
  ['select_many =', { xpath: "${m} = 'a'", ...T({ m: 'select-many' }) }, /multiple-choice/],
  ['text compared as number', { xpath: '${t} < 5', ...T({ t: 'text' }) }, /text answer/],
  ['text = number', { xpath: '${t} = 5', ...T({ t: 'text' }) }, /text answer/],
  ['number = fractional text', { xpath: "${n} = '5.0'", ...T({ n: 'integer' }) }, /whole number/],
  ['regex unanchored', { xpath: "regex(., '[0-9]+')", ...T({ t: 'text' }, 't') }, /starts with \^/],
  ['regex left anchor only', { xpath: "regex(., '^[0-9]+')", ...T({ t: 'text' }, 't') }, /ends with \$/],
  ['regex top-level or', { xpath: "regex(., '^a|b$')", ...T({ t: 'text' }, 't') }, /top-level/],
  ['regex lookahead', { xpath: "regex(., '^(?=a)a$')", ...T({ t: 'text' }, 't') }, /\(\?/],
  ['regex backreference', { xpath: "regex(., '^(a)\\1$')", ...T({ t: 'text' }, 't') }, /escape/],
  ['regex not-space in a class', { xpath: "regex(., '^[\\S]+$')", ...T({ t: 'text' }, 't') }, /inside a character class/],
  ['regex count too large', { xpath: "regex(., '^a{1,5000}$')", ...T({ t: 'text' }, 't') }, /over 1,000/],
  ['regex on a number', { xpath: "regex(., '^[0-9]+$')", ...T({ n: 'integer' }, 'n') }, /not text/],
  ['out of scope ref', { xpath: "${nope} = 'a'", ...T({ t: 'text' }) }, /not a question at the same level/],
  ['ref = ref', { xpath: '${a} = ${b}', ...T({ a: 'text', b: 'text' }) }, /not one of the translated shapes/],
  ['pulldata', { xpath: "pulldata('f', 'c', 'k', ${t}) = 'x'", ...T({ t: 'text' }) }, /not supported|not translated|not one of/i],
  ['arithmetic in a test', { xpath: '${a} + ${b} > 10', ...T({ a: 'integer', b: 'integer' }) }, /produces a number|not one of the translated/],
  ['count() of a repeat', { xpath: 'count(${rows}) > 1', ...T({ t: 'text' }) }, /not one of the translated shapes/],
  ['bare ref', { xpath: '${t}', ...T({ t: 'text' }) }, /not a yes\/no test/],
];

const PROVEN_CALC: Array<[string, Case]> = [
  ['add', { xpath: '${a} + ${b}', ...T({ a: 'integer', b: 'integer' }) }],
  ['sub literal', { xpath: '${a} - 5', ...T({ a: 'integer' }) }],
  ['mul', { xpath: '${a} * ${b}', ...T({ a: 'number', b: 'number' }) }],
  ['div by literal', { xpath: '${a} div 2', ...T({ a: 'integer' }) }],
  ['concat', { xpath: "concat(${t}, ' - ', ${s})", ...T({ t: 'text', s: 'select-one' }) }],
  ['concat number', { xpath: "concat('n=', ${a})", ...T({ a: 'integer' }) }],
  ['if text', { xpath: "if(${a} >= 18, 'adult', 'minor')", ...T({ a: 'integer' }) }],
  ['if copy', { xpath: "if(${s} = 'a', ${t}, 'none')", ...T({ s: 'select-one', t: 'text' }) }],
  ['copy', { xpath: '${t}', ...T({ t: 'text' }) }],

  ['abs', { xpath: 'abs(${a})', ...T({ a: 'number' }) }],
  ['floor', { xpath: 'floor(${a})', ...T({ a: 'number' }) }],
  ['ceiling', { xpath: 'ceiling(${a})', ...T({ a: 'number' }) }],
  ['string-length', { xpath: 'string-length(${t})', ...T({ t: 'text' }) }],
  ['count-selected', { xpath: 'count-selected(${m})', ...T({ m: 'select-many' }) }],
];

const REFUSED_CALC: Array<[string, Case, RegExp]> = [
  // The reference rounds -2.5 to -3; our engine rounds it to -2 and must not change for existing forms.
  ['round', { xpath: 'round(${a})', ...T({ a: 'number' }) }, /round\(\) rounds negative halves differently/],
  ['text into a number question', { xpath: "if(${s} = 'a', '10', '9')", ...T({ n: 'integer', s: 'select-one' }, 'n') }, /only produce a number/],
  ['concat into a number question', { xpath: "concat(${s}, '1')", ...T({ n: 'integer', s: 'select-one' }, 'n') }, /only produce a number/],
  ['div by answer', { xpath: '${a} div ${b}', ...T({ a: 'integer', b: 'integer' }) }, /Division/],
  ['nested arithmetic', { xpath: '(${a} + ${b}) * 2', ...T({ a: 'integer', b: 'integer' }) }, /nested|no nesting/i],
  ['arithmetic on text', { xpath: '${t} + 1', ...T({ t: 'text' }) }, /not a number/],
  ['concat select_many', { xpath: 'concat(${m}, "x")', ...T({ m: 'select-many' }) }, /multiple-choice/],
  ['pulldata', { xpath: "pulldata('f', 'c', 'k', ${t})", ...T({ t: 'text' }) }, /CSV file/],
  ['indexed-repeat', { xpath: "indexed-repeat(${t}, ${g}, 1)", ...T({ t: 'text' }) }, /not translated|not at the same level/i],
  ['once', { xpath: "once(${t})", ...T({ t: 'text' }) }, /not translated/],
  ['round with places', { xpath: 'round(${a}, 2)', ...T({ a: 'number' }) }, /round\(\)/],
];

describe('the comparison itself', () => {
  // Negative control: an unguarded translation of `${n} < 18` must be caught,
  // or the proofs below would pass for any translation.
  it('catches a translation that is wrong for an unanswered question', () => {
    const wrong: Expression = { op: 'lt', left: { ref: 'n' }, right: { value: 18 } };
    const refAns = reference('${n} < 18', { n: null }, undefined);
    expect(refAns.b).toBe(false);
    expect(Boolean(evaluate(wrong, { n: null }))).toBe(true);
  });
});

describe('XLSForm translation: proven against a reference XPath evaluator', () => {
  it.each(PROVEN_BOOL)('translates and agrees: %s', (_n, c) => {
    const r = run(c, 'bool');
    expect(r.reason).toBeUndefined();
    expect(r.translated).toBe(true);
    expect(r.mismatches.slice(0, 5)).toEqual([]);
  });

  it.each(REFUSED_BOOL)('refuses with a reason: %s', (_n, c, why) => {
    const r = run(c, 'bool');
    expect(r.translated).toBe(false);
    expect(r.reason).toMatch(why);
  });

  it.each(PROVEN_CALC)('calculation agrees: %s', (_n, c) => {
    const r = run(c, 'calc');
    expect(r.reason).toBeUndefined();
    expect(r.translated).toBe(true);
    expect(r.mismatches.slice(0, 5)).toEqual([]);
  });

  it.each(REFUSED_CALC)('calculation refused: %s', (_n, c, why) => {
    const r = run(c, 'calc');
    expect(r.translated).toBe(false);
    expect(r.reason).toMatch(why);
  });
});


describe('regex(): differences accepted on purpose', () => {
  // An emoji is two characters to JavaScript (the reference) and one to RE2, so a length
  // limit written with . counts it as one, which is also what people expect.
  // Any other disagreement fails the proofs above.
  const env = { idOf: (n: string) => (n === 't' ? n : undefined), typeOf: () => 'text' as QuestionType };
  it('counts an emoji as one character for a length limit', () => {
    const t = translateBoolean("regex(${t}, '^.{1,3}$')", env);
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    const resp = { t: '😀😀😀' };
    expect(Boolean(evaluate(t.value, resp))).toBe(true);
    expect(reference("regex(${t}, '^.{1,3}$')", resp, undefined).b).toBe(false);
  });
  it('does not let a carriage return through a dot, like the reference', () => {
    const t = translateBoolean("regex(${t}, '^.{1,5}$')", env);
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    expect(Boolean(evaluate(t.value, { t: 'a\rb' }))).toBe(false);
    expect(reference("regex(${t}, '^.{1,5}$')", { t: 'a\rb' }, undefined).b).toBe(false);
  });
});
