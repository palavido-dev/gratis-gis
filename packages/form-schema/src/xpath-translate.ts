// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * XLSForm expressions (the XPath subset Survey123 and ODK forms use) to the
 * form expression tree.
 *
 * Only shapes that are PROVEN equal are translated. Proof is
 * `xpath-translate.differential.spec.ts`: every shape below runs in our
 * evaluator and in a reference XPath evaluator (Enketo's
 * openrosa-xpath-evaluator, a test-only dependency) over generated answers
 * (unanswered, blank, numeric text, zero, negatives, multi-select arrays,
 * dates). A shape that the reference disagrees with is refused here, with a
 * reason the person can read, never translated approximately.
 *
 * Why so strict: our evaluator differs from XPath where answers are empty
 * (ours stores null, XPath reads ''), where numbers are compared, and where a
 * select-many is a list. A wrong translation is worse than none: a wrongly
 * false `relevant` hides a question and the hidden answer is then cleared.
 *
 * The expression tree cannot nest arithmetic inside a comparison (an operand
 * is a reference, a literal or a function call), so expressions that need it
 * are reported, not approximated.
 */

import type { BuiltinName, Expression, Operand, QuestionType } from './index';
import type { ChoiceFilter } from './choice-filter';
import { matchAnchoredPattern } from './pattern';

export type Translated<T> = { ok: true; value: T } | { ok: false; reason: string };

/** What the translator knows about the form being built. */
export interface TranslateEnv {
  /** The question id for an XLSForm name, when it is a question at the same level. */
  idOf(name: string): string | undefined;
  /** The type of a question id. */
  typeOf(id: string): QuestionType | undefined;
  /** The question the expression sits on (what `.` means). */
  selfId?: string | undefined;
  /**
   * Why a question's value is not what the spreadsheet computed (its
   * calculation was not carried, or its list did not come with the file), or
   * undefined when it can be relied on. A rule that reads such a question is
   * refused, so it never runs on a value that is blank in the new form.
   */
  blocked?(id: string): string | undefined;
}

/** Longest logic cell translated, and deepest nesting, so a hostile sheet cannot hang the import. */
export const MAX_LOGIC_LENGTH = 2000;
export const MAX_LOGIC_DEPTH = 64;
const TOO_BIG = 'Too long or too deeply nested to translate.';

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

type Node =
  | { t: 'ref'; name: string }
  | { t: 'self' }
  | { t: 'str'; v: string }
  | { t: 'num'; v: number }
  | { t: 'bin'; op: string; l: Node; r: Node }
  | { t: 'neg'; e: Node }
  | { t: 'call'; name: string; args: Node[] };

class Unsupported extends Error {}

function tokenize(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i += 1; continue; }
    if (c === '$' && src[i + 1] === '{') {
      const end = src.indexOf('}', i);
      if (end < 0) throw new Unsupported('an unclosed ${...} reference');
      out.push(src.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    if (c === "'" || c === '"') {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new Unsupported('an unclosed quote');
      out.push(src.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^[0-9]*\.?[0-9]*/.exec(src.slice(i))![0];
      if (/^[eE]/.test(src.slice(i + m.length))) throw new Unsupported('a number written with an exponent');
      out.push(m);
      i += m.length;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '!=' || two === '<=' || two === '>=') { out.push(two); i += 2; continue; }
    if ('=<>+-*(),.'.includes(c)) { out.push(c); i += 1; continue; }
    const w = /^[A-Za-z_][A-Za-z0-9_.:-]*/.exec(src.slice(i));
    if (w) {
      // A word may end in "-" only inside names like count-selected.
      let word = w[0];
      while (word.endsWith('-') || word.endsWith('.') || word.endsWith(':')) word = word.slice(0, -1);
      out.push(word);
      i += word.length;
      continue;
    }
    throw new Unsupported(`the character "${c}"`);
  }
  return out;
}

function parse(src: string): Node {
  const toks = tokenize(src);
  let p = 0;
  const peek = (): string | undefined => toks[p];
  const next = (): string => {
    const t = toks[p];
    if (t === undefined) throw new Unsupported('an expression that ends too early');
    p += 1;
    return t;
  };
  const eat = (t: string): boolean => (toks[p] === t ? (p += 1, true) : false);
  let depth = 0;

  const or = (): Node => {
    depth += 1;
    if (depth > MAX_LOGIC_DEPTH) throw new Unsupported('nesting that is too deep');
    try { return orInner(); } finally { depth -= 1; }
  };
  const orInner = (): Node => {
    let l = and();
    while (peek() === 'or') { next(); l = { t: 'bin', op: 'or', l, r: and() }; }
    return l;
  };
  const and = (): Node => {
    let l = eq();
    while (peek() === 'and') { next(); l = { t: 'bin', op: 'and', l, r: eq() }; }
    return l;
  };
  const eq = (): Node => {
    let l = rel();
    while (peek() === '=' || peek() === '!=') { const op = next(); l = { t: 'bin', op, l, r: rel() }; }
    return l;
  };
  const rel = (): Node => {
    let l = add();
    while (['<', '<=', '>', '>='].includes(peek() ?? '')) { const op = next(); l = { t: 'bin', op, l, r: add() }; }
    return l;
  };
  const add = (): Node => {
    let l = mul();
    while (peek() === '+' || peek() === '-') { const op = next(); l = { t: 'bin', op, l, r: mul() }; }
    return l;
  };
  const mul = (): Node => {
    let l = unary();
    while (peek() === '*' || peek() === 'div' || peek() === 'mod') { const op = next(); l = { t: 'bin', op, l, r: unary() }; }
    return l;
  };
  const unary = (): Node => {
    let negs = 0;
    while (eat('-')) {
      negs += 1;
      if (negs > MAX_LOGIC_DEPTH) throw new Unsupported('nesting that is too deep');
    }
    let n = primary();
    for (let k = 0; k < negs; k += 1) n = { t: 'neg', e: n };
    return n;
  };
  const primary = (): Node => {
    const t = next();
    if (t === '(') { const e = or(); if (!eat(')')) throw new Unsupported('a missing )'); return e; }
    if (t === '.') return { t: 'self' };
    if (t.startsWith('${')) return { t: 'ref', name: t.slice(2, -1).trim() };
    if (t[0] === "'" || t[0] === '"') return { t: 'str', v: t.slice(1, -1) };
    if (/^[0-9.]/.test(t)) return { t: 'num', v: Number(t) };
    if (/^[A-Za-z_]/.test(t)) {
      if (!eat('(')) throw new Unsupported(`"${t}" (a path or name that is not a \${question})`);
      const args: Node[] = [];
      if (!eat(')')) {
        do args.push(or()); while (eat(','));
        if (!eat(')')) throw new Unsupported('a missing )');
      }
      return { t: 'call', name: t, args };
    }
    throw new Unsupported(`"${t}"`);
  };
  const root = or();
  if (p < toks.length) throw new Unsupported(`"${toks[p]}" where the expression should have ended`);
  return root;
}

// ---------------------------------------------------------------------------
// Translation
// ---------------------------------------------------------------------------

class Refuse extends Error {}
const refuse = (why: string): never => { throw new Refuse(why); };

/** The reason for a function that is not translated. */
function unknownFunction(name: string): string {
  if (name === 'pulldata') {
    return 'pulldata() reads a CSV file that travels with the form, and the import does not bring that file. Add the data as a layer or pick list and look it up.';
  }
  if (name === 'indexed-repeat') return 'indexed-repeat() reads one row of a repeat from outside it, which is not translated.';
  return `The function ${name}() is not translated.`;
}

const NUMERIC = new Set<string>(['integer', 'number', 'decimal', 'slider', 'rating']);
const TEXTUAL = new Set<string>(['text', 'multiline', 'select-one', 'url', 'email', 'phone', 'barcode']);

function describe(n: Node): string {
  switch (n.t) {
    case 'ref': return '${' + n.name + '}';
    case 'self': return '.';
    case 'str': return `'${n.v}'`;
    case 'num': return String(n.v);
    case 'neg': return `-${describe(n.e)}`;
    case 'bin': return `${describe(n.l)} ${n.op} ${describe(n.r)}`;
    case 'call': return `${n.name}(…)`;
  }
}

function translateWith<T>(src: string, run: (ast: Node) => T): Translated<T> {
  if (src.length > MAX_LOGIC_LENGTH) return { ok: false, reason: TOO_BIG };
  try {
    return { ok: true, value: run(parse(src)) };
  } catch (e) {
    if (e instanceof RangeError) return { ok: false, reason: TOO_BIG };
    if (e instanceof Refuse) return { ok: false, reason: e.message };
    if (e instanceof Unsupported) return { ok: false, reason: `Not supported: ${e.message}.` };
    throw e;
  }
}


/**
 * regex(answer, 'pattern'). A spreadsheet regex finds a match ANYWHERE in the
 * answer; ours must match the whole answer. The two agree only for a pattern
 * that pins both ends itself (^...$) and does not branch at the top level, so
 * only those are translated, and only in a small subset that Java, JavaScript
 * and RE2 read the same way. Anything else is listed, not guessed.
 */
function regexPattern(pattern: string): string {
  if (pattern.length > 500) return refuse('The regex() pattern is too long to translate.');
  if (pattern.length < 2 || pattern[0] !== '^') return refuse('regex() is translated only when the pattern starts with ^ and ends with $ (otherwise it matches anywhere, which differs from a whole-answer match).');
  let end = pattern.length - 1;
  if (pattern[end] !== '$') return refuse('regex() is translated only when the pattern starts with ^ and ends with $ (otherwise it matches anywhere, which differs from a whole-answer match).');
  let slashes = 0;
  for (let k = end - 1; k >= 0 && pattern[k] === '\\'; k -= 1) slashes += 1;
  if (slashes % 2 === 1) return refuse('regex() is translated only when the pattern ends with an unescaped $.');
  const body = pattern.slice(1, end);
  // The characters JavaScript's \s covers (the reference). RE2's own \s is ASCII only.
  const SPACE = ' \\t\\n\\x0B\\f\\r\\x{a0}\\x{1680}\\x{2000}-\\x{200a}\\x{2028}\\x{2029}\\x{202f}\\x{205f}\\x{3000}\\x{feff}';
  // JavaScript's . leaves out \n, \r, U+2028 and U+2029; RE2's only leaves out \n.
  const DOT = '[^\\n\\r\\x{2028}\\x{2029}]';
  let out = '';
  let depth = 0;
  let inClass = false;
  for (let k = 0; k < body.length; k += 1) {
    const c = body[k]!;
    if (c === '\\') {
      const e = body[k + 1] ?? '';
      if (!/[dDwWsS.\-+*?()[\]{}|\\/$^]/.test(e)) return refuse(`The escape \\${e} in a regex() pattern is not translated (it can mean different things in different engines).`);
      k += 1;
      if (e === 's') out += inClass ? SPACE : `[${SPACE}]`;
      else if (e === 'S') {
        if (inClass) return refuse('\\S inside a character class in regex() is not translated.');
        out += `[^${SPACE}]`;
      } else out += `\\${e}`;
      continue;
    }
    if (inClass) {
      if (c === '[') return refuse('A nested [ inside a character class in regex() is not translated.');
      if (c === ']') inClass = false;
      out += c;
      continue;
    }
    if (c === '[') { inClass = true; if (body[k + 1] === ':' ) return refuse('POSIX classes in regex() are not translated.'); out += c; continue; }
    if (c === '.') { out += DOT; continue; }
    if (c === '(') {
      if (body[k + 1] === '?') return refuse('Lookahead, lookbehind and other (?...) groups in regex() are not translated.');
      depth += 1;
      out += c;
      continue;
    }
    if (c === ')') { depth -= 1; out += c; continue; }
    if (c === '|' && depth === 0) return refuse('regex() with a top-level | is not translated (the ^ and $ may belong to one side only).');
    if (c === '^' || c === '$') return refuse('^ or $ in the middle of a regex() pattern is not translated.');
    out += c;
  }
  if (inClass || depth !== 0) return refuse('The regex() pattern has unbalanced brackets.');
  for (const m of body.matchAll(/\{(\d+)(?:,(\d*))?\}/g)) {
    if (Number(m[1]) > 1000 || Number(m[2] ?? 0) > 1000) return refuse('The regex() pattern has a repeat count over 1,000, which the matcher does not allow.');
  }
  const result = `^${out}$`;
  if (matchAnchoredPattern(result, '', '') === null) return refuse('The regex() pattern uses something the matcher cannot run safely (lookaround or backreferences, for example).');
  return result;
}

function makeTools(env: TranslateEnv) {
  const idOfNode = (n: Node): string | undefined => {
    if (n.t === 'self') {
      const me = env.selfId ?? refuse('"." used where there is no question to point at.');
      return me;
    }
    if (n.t === 'ref') {
      const id = env.idOf(n.name);
      if (!id) return refuse(`The answer to "${n.name}" is not a question at the same level (a question in a repeat, an unknown name, or one the import skipped).`);
      const why = env.blocked?.(id);
      if (why) return refuse(`The answer to "${n.name}" cannot be relied on here: ${why}`);
      return id;
    }
    return undefined;
  };
  const typeOfRef = (n: Node): QuestionType => {
    const id = idOfNode(n)!;
    return env.typeOf(id) ?? refuse(`The type of \${${n.t === 'ref' ? n.name : '.'}} is not known.`);
  };
  const isRef = (n: Node): boolean => n.t === 'ref' || n.t === 'self';
  const literal = (n: Node): string | number | undefined =>
    n.t === 'str' ? n.v : n.t === 'num' ? n.v : n.t === 'neg' && n.e.t === 'num' ? -n.e.v : undefined;
  const refOp = (n: Node): Operand => ({ ref: idOfNode(n)! });

  /** The test "this answer is empty", right for the answer's type. */
  const isEmpty = (n: Node): Expression => {
    const ty = typeOfRef(n);
    if (NUMERIC.has(ty)) return { op: 'eq', left: refOp(n), right: { value: null } };
    if (TEXTUAL.has(ty) || ty === 'select-many' || ty === 'date') {
      return { op: 'eq', left: { call: 'len', args: [refOp(n)] }, right: { value: 0 } };
    }
    return refuse(`An empty check on a ${ty} answer is not translated.`);
  };
  const notEmpty = (n: Node): Expression => ({ op: 'not', operand: isEmpty(n) });

  const FLIP: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '=': '=', '!=': '!=' };
  const OPNAME: Record<string, 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'> = { '=': 'eq', '!=': 'neq', '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' };

  const compare = (op: string, l: Node, r: Node): Expression => {
    // Put the answer on the left.
    if (!isRef(l) && isRef(r)) return compare(FLIP[op]!, r, l);
    const lit = literal(r);
    if (isRef(l) && lit !== undefined) {
      const ty = typeOfRef(l);
      if ((op === '=' || op === '!=') && lit === '') {
        const empty = isEmpty(l);
        return op === '=' ? empty : { op: 'not', operand: empty };
      }
      if (ty === 'select-many') return refuse('A multiple-choice answer compared with = or an ordering. Only selected() and count-selected() are translated for it.');
      if (op === '=' || op === '!=') {
        if (typeof lit === 'string') {
          if (!NUMERIC.has(ty) && !TEXTUAL.has(ty)) return refuse(`A ${ty} answer compared with text is not translated (its stored form can differ from what the spreadsheet compares).`);
          if (NUMERIC.has(ty) && !/^-?[0-9]+$/.test(lit)) return refuse('A number answer compared with text that is not a whole number.');
          return { op: OPNAME[op]!, left: refOp(l), right: { value: NUMERIC.has(ty) ? lit : lit } };
        }
        if (!NUMERIC.has(ty)) return refuse('A text answer compared as a number (the spreadsheet turns the text into a number, which can differ).');
        return { op: OPNAME[op]!, left: refOp(l), right: { value: lit } };
      }
      // Ordering.
      if (typeof lit !== 'number') return refuse('An ordering against text.');
      if (!NUMERIC.has(ty)) return refuse(ty === 'calculated' ? 'An ordering on a calculated value (it can hold text or a number, and the two compare differently).' : 'An ordering on a text answer (the spreadsheet compares it as a number, which can differ).');
      return { op: 'and', operands: [notEmpty(l), { op: OPNAME[op]!, left: refOp(l), right: { value: lit } }] };
    }
    if (isRef(l) && isRef(r) && ['<', '<=', '>', '>='].includes(op)) {
      if (!NUMERIC.has(typeOfRef(l)) || !NUMERIC.has(typeOfRef(r))) return refuse('An ordering between answers that are not both numbers.');
      return { op: 'and', operands: [notEmpty(l), notEmpty(r), { op: OPNAME[op]!, left: refOp(l), right: refOp(r) }] };
    }
    return refuse(`The comparison "${describe(l)} ${op} ${describe(r)}" is not one of the translated shapes.`);
  };

  const dateCompare = (op: string, l: Node, r: Node): Expression | undefined => {
    // . <= today() on a date answer.
    if (isRef(l) && r.t === 'call' && r.name === 'today' && r.args.length === 0 && ['<', '<=', '>', '>='].includes(op)) {
      if (typeOfRef(l) !== 'date') return refuse('today() compared with an answer that is not a date.');
      return { op: 'and', operands: [notEmpty(l), { op: OPNAME[op]!, left: refOp(l), right: { call: 'today' } }] };
    }
    return undefined;
  };

  const bool = (n: Node): Expression => {
    if (n.t === 'bin') {
      if (n.op === 'and' || n.op === 'or') {
        const parts = [bool(n.l), bool(n.r)].flatMap((e) => (e.op === n.op ? (e as { operands: Expression[] }).operands : [e]));
        return { op: n.op, operands: parts };
      }
      if (OPNAME[n.op]) return dateCompare(n.op, n.l, n.r) ?? compare(n.op, n.l, n.r);
      return refuse(`"${n.op}" produces a number, not a yes/no test.`);
    }
    if (n.t === 'call') {
      const a = n.args;
      switch (n.name) {
        case 'not':
          if (a.length !== 1) return refuse('not() takes one test.');
          return { op: 'not', operand: bool(a[0]!) };
        case 'selected': {
          if (a.length !== 2 || !isRef(a[0]!) || a[1]!.t !== 'str' || a[1]!.v === '') return refuse('selected() is translated for an answer and a fixed non-empty choice only.');
          const ty = typeOfRef(a[0]!);
          if (ty !== 'select-many' && ty !== 'select-one') return refuse('selected() on an answer that is not a choice question.');
          return { op: 'eq', left: { call: 'selected', args: [refOp(a[0]!), { value: a[1]!.v }] }, right: { value: true } };
        }
        case 'regex': {
          const [subj, pat] = a;
          if (a.length !== 2 || !subj || !pat || !isRef(subj) || pat.t !== 'str') return refuse('regex() is translated for an answer and a fixed pattern only.');
          if (!TEXTUAL.has(typeOfRef(subj))) return refuse('regex() on an answer that is not text.');
          const pattern = regexPattern(pat.v);
          const test: Expression = { op: 'matches', left: refOp(subj), right: { value: pattern } };
          // A blank answer is the empty text to the spreadsheet; the pattern may accept it.
          return matchAnchoredPattern(pattern, '', '') === true ? { op: 'or', operands: [isEmpty(subj), test] } : test;
        }
        case 'string-length':
        case 'count-selected':
        case 'contains':
        case 'starts-with':
        case 'ends-with':
          return refuse(`${n.name}() is a value, not a yes/no test, on its own.`);
      }
      return refuse(unknownFunction(n.name));
    }
    return refuse(`"${describe(n)}" is not a yes/no test.`);
  };

  return { bool, isRef, idOfNode, typeOfRef, refOp, literal, compare, notEmpty, dateCompare };
}

/** Comparisons whose left side is a function of an answer: string-length, count-selected. */
function lengthCompare(env: TranslateEnv, n: Node, tools: ReturnType<typeof makeTools>): Expression | undefined {
  if (n.t !== 'bin' || !['=', '!=', '<', '<=', '>', '>='].includes(n.op)) return undefined;
  const OP: Record<string, 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'> = { '=': 'eq', '!=': 'neq', '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' };
  const FLIP: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '=': '=', '!=': '!=' };
  let call = n.l;
  let lit = n.r;
  let op = n.op;
  if (call.t !== 'call' && lit.t === 'call') { [call, lit] = [lit, call]; op = FLIP[op]!; }
  if (call.t !== 'call' || (call.name !== 'string-length' && call.name !== 'count-selected')) return undefined;
  const num = tools.literal(lit);
  if (typeof num !== 'number') return refuse(`${call.name}() is compared with a fixed number only.`);
  const arg = call.args.length === 1 ? call.args[0]! : undefined;
  if (!arg || !tools.isRef(arg)) return refuse(`${call.name}() is translated for a single answer only.`);
  const ty = tools.typeOfRef(arg);
  if (call.name === 'count-selected') {
    if (ty !== 'select-many') return refuse('count-selected() on an answer that is not a multiple-choice question.');
    return { op: OP[op]!, left: { call: 'count', args: [tools.refOp(arg)] }, right: { value: num } };
  }
  if (!TEXTUAL.has(ty)) return refuse('string-length() is translated for text answers only.');
  return { op: OP[op]!, left: { call: 'len', args: [tools.refOp(arg)] }, right: { value: num } };
}

/** relevant, constraint, required or read_only. */
export function translateBoolean(src: string, env: TranslateEnv): Translated<Expression> {
  const tools = makeTools(env);
  const go = (n: Node): Expression => {
    if (n.t === 'bin' && (n.op === 'and' || n.op === 'or')) {
      const parts = [go(n.l), go(n.r)].flatMap((e) => (e.op === n.op ? (e as { operands: Expression[] }).operands : [e]));
      return { op: n.op, operands: parts };
    }
    if (n.t === 'call' && n.name === 'not' && n.args.length === 1) return { op: 'not', operand: go(n.args[0]!) };
    const len = lengthCompare(env, n, tools);
    if (len) return len;
    if (n.t === 'call' && ['contains', 'starts-with', 'ends-with'].includes(n.name)) {
      const [a, b] = n.args;
      if (n.args.length !== 2 || !a || !b || !tools.isRef(a) || b.t !== 'str' || b.v === '') return refuse(`${n.name}() is translated for an answer and a fixed non-empty text only.`);
      if (!TEXTUAL.has(tools.typeOfRef(a))) return refuse(`${n.name}() on an answer that is not text.`);
      const call: BuiltinName = n.name === 'contains' ? 'contains' : n.name === 'starts-with' ? 'starts_with' : 'ends_with';
      return { op: 'eq', left: { call, args: [tools.refOp(a), { value: b.v }] }, right: { value: true } };
    }
    return tools.bool(n);
  };
  return translateWith(src, go);
}

// ---------------------------------------------------------------------------
// Calculations
// ---------------------------------------------------------------------------

/** An operand is wrapped so it can stand as a whole calculation. */
const asExpression = (o: Operand): Expression => ({
  op: 'if',
  condition: { op: 'eq', left: { value: true }, right: { value: true } },
  then: o,
  else: { value: null },
});

export function translateCalculation(src: string, env: TranslateEnv): Translated<Expression> {
  const tools = makeTools(env);
  const numericOperand = (n: Node): Operand => {
    const lit = tools.literal(n);
    if (typeof lit === 'number') return { value: lit };
    if (tools.isRef(n)) {
      if (!NUMERIC.has(tools.typeOfRef(n))) return refuse('Arithmetic on an answer that is not a number.');
      return tools.refOp(n);
    }
    return refuse('Arithmetic nested inside other arithmetic or a function (the expression tree has no nesting there).');
  };
  const textOperand = (n: Node): Operand => {
    const lit = tools.literal(n);
    if (lit !== undefined) return { value: lit };
    if (tools.isRef(n)) {
      const ty = tools.typeOfRef(n);
      if (ty === 'select-many') return refuse('Joining a multiple-choice answer.');
      return tools.refOp(n);
    }
    return refuse('A function result inside concat().');
  };
  const operandOf = (n: Node): Operand => {
    const lit = tools.literal(n);
    if (lit !== undefined) return { value: lit };
    if (tools.isRef(n)) return tools.refOp(n);
    return refuse('A nested expression.');
  };
  // A number question must only ever hold numbers: text in it would be
  // compared as text by the engine and as a number by the spreadsheet.
  const selfTy = env.selfId ? env.typeOf(env.selfId) : undefined;
  const numbersOnly = selfTy !== undefined && NUMERIC.has(selfTy);
  const producesNumber = (n: Node): boolean => {
    if (n.t === 'num') return true;
    if (n.t === 'neg') return producesNumber(n.e);
    if (n.t === 'bin') return ['+', '-', '*', 'div'].includes(n.op);
    if (tools.isRef(n)) return NUMERIC.has(tools.typeOfRef(n));
    if (n.t === 'call') {
      if (['floor', 'ceiling', 'abs', 'string-length', 'count-selected'].includes(n.name)) return true;
      if (n.name === 'if' && n.args.length === 3) return producesNumber(n.args[1]!) && producesNumber(n.args[2]!);
    }
    return false;
  };
  const go = (n: Node): Expression => {
    if (numbersOnly && !producesNumber(n)) return refuse('A calculation on a number question can only produce a number here (text in a number answer would be compared as text).');
    if (n.t === 'bin' && ['+', '-', '*', 'div'].includes(n.op)) {
      const op = n.op === '+' ? 'add' : n.op === '-' ? 'sub' : n.op === '*' ? 'mul' : 'div';
      if (op === 'div') {
        const d = tools.literal(n.r);
        if (typeof d !== 'number' || d === 0) return refuse('Division by an answer or by zero. The spreadsheet gives no number where GratisGIS gives blank.');
      }
      return { op, left: numericOperand(n.l), right: numericOperand(n.r) };
    }
    if (n.t === 'call') {
      const a = n.args;
      switch (n.name) {
        case 'concat':
          if (a.length < 1) return refuse('concat() with nothing to join.');
          return { op: 'concat', operands: a.map(textOperand) };
        case 'if': {
          if (a.length !== 3) return refuse('if() takes three parts.');
          const cond = translateBooleanNode(a[0]!);
          return { op: 'if', condition: cond, then: operandOf(a[1]!), else: operandOf(a[2]!) };
        }
        case 'round':
          return refuse('round() rounds negative halves differently here (-2.5 becomes -2, not -3), so it is not translated.');
        case 'floor': case 'ceiling': case 'abs': {
          if (a.length !== 1) return refuse(`${n.name}() with places is not translated.`);
          const call: BuiltinName = n.name === 'ceiling' ? 'ceil' : (n.name as BuiltinName);
          return asExpression({ call, args: [numericOperand(a[0]!)] });
        }
        case 'string-length': {
          const arg = a[0];
          if (a.length !== 1 || !arg || !tools.isRef(arg) || !TEXTUAL.has(tools.typeOfRef(arg))) return refuse('string-length() is translated for one text answer only.');
          return asExpression({ call: 'len', args: [tools.refOp(arg)] });
        }
        case 'count-selected': {
          const arg = a[0];
          if (a.length !== 1 || !arg || !tools.isRef(arg) || tools.typeOfRef(arg) !== 'select-many') return refuse('count-selected() is translated for one multiple-choice answer only.');
          return asExpression({ call: 'count', args: [tools.refOp(arg)] });
        }
      }
      return refuse(unknownFunction(n.name));
    }
    if (tools.isRef(n)) return asExpression(tools.refOp(n));
    const lit = tools.literal(n);
    if (lit !== undefined) return asExpression({ value: lit });
    return refuse(`"${describe(n)}" is not translated.`);
  };
  const translateBooleanNode = (n: Node): Expression => {
    const r = translateBooleanAst(n, env);
    return r;
  };
  return translateWith(src, go);
}

function translateBooleanAst(n: Node, env: TranslateEnv): Expression {
  const tools = makeTools(env);
  const lc = lengthCompare(env, n, tools);
  if (lc) return lc;
  if (n.t === 'bin' && (n.op === 'and' || n.op === 'or')) {
    const parts = [translateBooleanAst(n.l, env), translateBooleanAst(n.r, env)].flatMap((e) => (e.op === n.op ? (e as { operands: Expression[] }).operands : [e]));
    return { op: n.op, operands: parts };
  }
  if (n.t === 'call' && n.name === 'not' && n.args.length === 1) return { op: 'not', operand: translateBooleanAst(n.args[0]!, env) };
  return tools.bool(n);
}

// ---------------------------------------------------------------------------
// choice_filter
// ---------------------------------------------------------------------------

/**
 * `col=${q}`, `${q}=col`, `col=${q} or col=''`, and ANDs of those, with `col`
 * a column of the choice list. `selected(${q}, col)` for a multiple-choice q.
 */
export function translateChoiceFilter(
  src: string,
  env: TranslateEnv,
  columns: ReadonlySet<string>,
): Translated<ChoiceFilter> {
  if (src.length > MAX_LOGIC_LENGTH) return { ok: false, reason: TOO_BIG };
  try {
    const rules: ChoiceFilter['rules'] = [];
    const sourceOf = (name: string): string => {
      const id = env.idOf(name.trim()) ?? refuse(`The answer to "${name.trim()}" is not a question at the same level.`);
      const why = env.blocked?.(id);
      if (why) refuse(`The answer to "${name.trim()}" cannot be relied on here: ${why}`);
      return id;
    };
    const colOf = (col: string): string => (columns.has(col) ? col : refuse(`The choice list has no "${col}" column.`));
    // Column names are bare words, which the expression parser does not take,
    // so a small dedicated reader handles the filter forms.
    for (const part of src.split(/\s+and\s+/)) {
      const orEmpty = /^\s*([A-Za-z_][\w.-]*)\s*=\s*\$\{([^}]+)\}\s+or\s+\1\s*=\s*(?:''|"")\s*$/.exec(part);
      if (orEmpty) {
        rules.push({ column: colOf(orEmpty[1]!), source: sourceOf(orEmpty[2]!), orEmpty: true });
        continue;
      }
      const simple = /^\s*(?:([A-Za-z_][\w.-]*)\s*=\s*\$\{([^}]+)\}|\$\{([^}]+)\}\s*=\s*([A-Za-z_][\w.-]*))\s*$/.exec(part);
      if (simple) {
        rules.push({ column: colOf((simple[1] ?? simple[4])!), source: sourceOf((simple[2] ?? simple[3])!) });
        continue;
      }
      const sel = /^\s*selected\(\s*\$\{([^}]+)\}\s*,\s*([A-Za-z_][\w.-]*)\s*\)\s*$/.exec(part);
      if (sel) {
        rules.push({ column: colOf(sel[2]!), source: sourceOf(sel[1]!) });
        continue;
      }
      return refuse(
        `The filter part "${part.trim()}" is not one of the translated shapes (column = \${question}, with an optional "or column = ''", or selected(\${question}, column)).`,
      );
    }
    return { ok: true, value: { rules } };
  } catch (e) {
    if (e instanceof Refuse) return { ok: false, reason: e.message };
    throw e;
  }
}
