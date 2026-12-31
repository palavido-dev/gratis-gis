// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Engine versioning for the form evaluator.
 *
 * The web client and the server always run the same build of this
 * package, so they cannot disagree about what a form means. A native
 * client does not have that property: it carries whatever build of
 * the evaluator it was installed with, and keeps carrying it for
 * months after the server has moved on. When authoring gains a
 * question type, an expression operator or a builtin, an older
 * evaluator would silently mis-evaluate a form that uses it, and
 * nothing in the repo would notice because every commit was green
 * on its own. See docs/mobile-field-app.md, "Engine versioning".
 *
 * The mechanism is a table lookup, not a heuristic:
 *
 *   - `ENGINE_VERSION` is bumped in any commit that changes what a
 *     form evaluates to. New question types, operators and builtins
 *     are registered below with the version they were introduced in.
 *   - `requiredEngineVersion(form)` walks a form and returns the
 *     highest version anything in it needs. The server stamps that
 *     onto the form at save so a client learns it from the listing
 *     without opening each form.
 *   - A client whose `ENGINE_VERSION` is below the stamped value must
 *     not evaluate the form. Anything it does not recognise resolves
 *     to `ENGINE_VERSION + 1`, so an unknown feature always reads as
 *     "newer than me" rather than "unversioned".
 *
 * Do not stamp the server's current `ENGINE_VERSION` instead of the
 * walked value: that would force an app update on every deploy for
 * forms that use nothing new.
 */

import { UNCAPTURABLE_QUESTION_TYPES } from './index';
import type {
  BuiltinName,
  Expression,
  FormSchema,
  FormSchemaVersion,
  Operand,
  Question,
  QuestionType,
} from './index';

/**
 * Bump when evaluation behaviour changes. Additions register their
 * introduction version in the tables below. A behavioural change to
 * an existing feature bumps this AND registers the change in
 * `BEHAVIOUR_ENGINE_VERSION`, with a rule in the walker that says
 * which forms are affected. Bumping without registering leaves every
 * stamp where it was, and then no client is ever gated.
 *
 * History:
 *   2: a required signature is validated (signature left the
 *      UNCAPTURABLE set). A v1 evaluator passes a form whose required
 *      signature is empty, and the server then refuses it.
 *   3: the answer of a hidden question no longer counts when another
 *      question's `visibleIf` or `required` is evaluated, and pruning
 *      repeats until nothing more is hidden (#1002). A v2 evaluator
 *      keeps a child visible and required after its parent is hidden
 *      with a stale answer, and the server then drops the child.
 *   4: a repeating group's minimum number of entries (`repeat.min`) is
 *      enforced by `validate`. A v3 evaluator accepts a record with
 *      fewer entries than the owner asked for.
 *   5: `feature.validate` enforces a decimal field's precision and scale
 *      (#1263). A v4 engine accepts a value with too many digits that the
 *      server now refuses. No form is stamped for this: it is a layer
 *      rule, so nothing is registered in the tables below.
 *   6: layer rules (`rules.apply`, `rules.validate`): a layer's own
 *      calculations and constraints run on the device. A v5 engine does
 *      not have the surface; the app gates on it per layer, so nothing
 *      is stamped on forms.
 *   7: layer rules gain the `link` kind (fill a parent key from the
 *      feature a point falls in), spatial sources, `needsChoice` in the
 *      `rules.apply` result and `geometryChanged` / `timeZone` inputs.
 *      A v6 engine does not know `link`, so the app gates per layer.
 *   8: a conformance case for lookups over pick lists with extra columns
 *      (`rules-lookup-pick-list-columns`). No behaviour changed; the bump
 *      records that a device must pass the case before it runs rules from
 *      pick lists.
 *   9: `rules.apply` takes `parentKeyColumn`, the layer's parent link
 *      column. The engine counts it as a string field, so a rule may read
 *      it though the layer does not declare it. Every app passes it
 *      whenever the layer has a parent link. A v8 engine fails closed on
 *      such a rule ("could not be checked"), so the app gates on it.
 *  10: a required map question is enforced (path and area left the
 *      UNCAPTURABLE set; the rest follow). A v9 engine skips a required
 *      path or area, so the form is accepted on the device and then
 *      refused by the server. Only forms with a required map question
 *      are stamped (`required-map-capture`). The stricter shape checks
 *      (`map-answers.ts`) need no registration: an older engine never
 *      produces these answers.
 *  11: a required area buffer is enforced (it left the UNCAPTURABLE set
 *      once both phones could place one). A v10 engine skips a required
 *      buffer, so the form is accepted on the device and then refused by
 *      the server. Only forms with a required area buffer are stamped 11;
 *      the restamp pass runs again at this version.
 *  12: a required pick a feature is enforced (it left the UNCAPTURABLE
 *      set once both phones could choose one). A v11 engine skips a
 *      required pick, so the form is accepted on the device and then
 *      refused by the server. Only forms with a required pick a feature
 *      are stamped 12; the restamp pass runs again at this version.
 *  13: a required route is enforced (it left the UNCAPTURABLE set once
 *      the web and both phones could plan one, and the set is now empty).
 *      A v12 engine skips a required route, so the form is accepted on the
 *      device and then refused by the server. Only forms with a required
 *      route are stamped 13; the restamp pass runs again at this version.
 *
 * Not yet a number: a question's `choiceFilter` narrows its choices from an
 * earlier answer. `evaluateFormState` reports the allowed choices, but until
 * web, Android and iPhone all render them, a form that uses a filter is
 * stamped CHOICE_FILTER_ENGINE_VERSION (a fixed number no real engine reaches), so every client refuses
 * it with the update message instead of offering the whole list. The slice
 * that makes the last client honour the filter takes the next real number.
 */
export const ENGINE_VERSION = 13;

/**
 * The stamp of a form that uses a `choiceFilter`, until every client shows
 * narrowed lists. A fixed number, not ENGINE_VERSION + 1: the stamp is saved,
 * and a computed one would read as a real engine the day ENGINE_VERSION
 * reaches it, opening filtered forms on clients that still show every choice.
 * The slice that makes the last client honour filters replaces this with the
 * next real number (and restamps).
 */
export const CHOICE_FILTER_ENGINE_VERSION = 1000;

/**
 * Behaviour changes to features that already existed, keyed by a
 * name the walker uses, with the version the new behaviour arrived
 * in. Only forms that actually use the changed behaviour need it, so
 * an app update is not forced for forms that do not.
 */
export const BEHAVIOUR_ENGINE_VERSION = {
  /** A signature question with `required` set (true or an expression). */
  'required-signature': 2,
  /** A question's `visibleIf` or `required` reads a question that has its own `visibleIf` or is inside a group that has one. */
  'depends-on-hidden': 3,
  /** A repeating group with `repeat.min` above zero. */
  'repeat-minimum': 4,
  /** A path, area, area buffer, pick a feature or route question with `required` set, once its type can be captured. */
  'required-map-capture': 10,
} as const;

/**
 * The version that enforces a required map question (path, area, area buffer, pick a feature, route). It is in the table
 * above as `'required-map-capture'`: path and area left `UNCAPTURABLE_QUESTION_TYPES` with it. A type still in the set is
 * never asked for by the engine, so the walker rule below stamps nothing for it until it leaves.
 *
 * The rule, once live: a form with a required map question at any depth (groups and repeats too) needs this version, so
 * only those forms are refused by an older app ("update the app"). A form whose map questions are optional is untouched:
 * an old app leaves them empty and the server accepts the record. The stricter shape checks (`map-answers.ts`) need no
 * registration, since an older engine never produces these answers.
 */
export const REQUIRED_MAP_CAPTURE_ENGINE_VERSION = 10;

/** The version each map type needs once it is capturable: a type switched on later gets its own, so forms are restamped. */
export const REQUIRED_MAP_CAPTURE_BY_TYPE: Readonly<Record<string, number>> = {
  geotrace: 10,
  geoshape: 10,
  'area-buffer': 11,
  'pick-feature': 12,
  route: 13,
};

const MAP_QUESTION_TYPES: ReadonlySet<string> = new Set(['geotrace', 'geoshape', 'route', 'area-buffer', 'pick-feature']);

export type ExpressionOp = Expression['op'];

/** Version each question type first evaluated correctly. */
export const QUESTION_TYPE_ENGINE_VERSION: Readonly<Record<QuestionType, number>> = {
  text: 1,
  multiline: 1,
  email: 1,
  url: 1,
  phone: 1,
  regex: 1,
  number: 1,
  integer: 1,
  boolean: 1,
  'select-one': 1,
  'select-many': 1,
  'matrix-single': 1,
  'matrix-multi': 1,
  'matrix-dropdown': 1,
  'matrix-rating': 1,
  ranking: 1,
  date: 1,
  time: 1,
  datetime: 1,
  name: 1,
  address: 1,
  photo: 1,
  audio: 1,
  video: 1,
  barcode: 1,
  sketch: 1,
  file: 1,
  'image-choice': 1,
  'image-display': 1,
  'image-hotspot': 1,
  signature: 1,
  geopoint: 1,
  geotrace: 1,
  geoshape: 1,
  'pick-feature': 1,
  route: 1,
  'area-buffer': 1,
  rating: 1,
  likert: 1,
  nps: 1,
  slider: 1,
  calculated: 1,
  note: 1,
  divider: 1,
  acknowledge: 1,
  hidden: 1,
  page: 1,
  group: 1,
};

/** Version each expression operator first evaluated correctly. */
export const EXPRESSION_OP_ENGINE_VERSION: Readonly<Record<ExpressionOp, number>> = {
  eq: 1,
  neq: 1,
  gt: 1,
  gte: 1,
  lt: 1,
  lte: 1,
  and: 1,
  or: 1,
  not: 1,
  in: 1,
  between: 1,
  matches: 1,
  add: 1,
  sub: 1,
  mul: 1,
  div: 1,
  concat: 1,
  if: 1,
};

/** Version each builtin first evaluated correctly. */
export const BUILTIN_ENGINE_VERSION: Readonly<Record<BuiltinName, number>> = {
  today: 1,
  now: 1,
  len: 1,
  sum: 1,
  count: 1,
  coalesce: 1,
  lower: 1,
  upper: 1,
  trim: 1,
  contains: 1,
  starts_with: 1,
  ends_with: 1,
  substring: 1,
  abs: 1,
  round: 1,
  floor: 1,
  ceil: 1,
  min_of: 1,
  max_of: 1,
  selected: 1,
};

/** Version each form schema version first loaded correctly. */
export const FORM_SCHEMA_ENGINE_VERSION: Readonly<Record<FormSchemaVersion, number>> = {
  1: 1,
};

export interface EngineRequirement {
  /** Highest engine version anything in the form needs. */
  version: number;
  /**
   * Features this build does not recognise, as `kind:name` strings
   * (`question-type:foo`, `op:bar`, `builtin:baz`,
   * `schema-version:2`). Non-empty means `version` is
   * `ENGINE_VERSION + 1` and the form came from a newer server. Kept
   * so a client can say what it did not understand.
   */
  unknown: string[];
}

/** The version an unknown feature resolves to: always newer than us. */
const UNKNOWN_VERSION = ENGINE_VERSION + 1;

/**
 * Walk a form and report the engine version it needs. Tolerant of
 * malformed input: anything that is not the shape we expect counts as
 * unknown rather than throwing, because this runs on a client against
 * whatever the server sent.
 */
export function engineRequirement(form: FormSchema): EngineRequirement {
  const unknown = new Set<string>();
  let version = 1;

  const need = (v: number | undefined, label: string): void => {
    if (v === undefined) {
      unknown.add(label);
      version = Math.max(version, UNKNOWN_VERSION);
    } else {
      version = Math.max(version, v);
    }
  };

  const walkOperand = (operand: Operand | undefined): void => {
    if (!operand || typeof operand !== 'object') return;
    if ('call' in operand) {
      const name = operand.call as string;
      need(
        Object.prototype.hasOwnProperty.call(BUILTIN_ENGINE_VERSION, name)
          ? BUILTIN_ENGINE_VERSION[name as BuiltinName]
          : undefined,
        `builtin:${name}`,
      );
      for (const arg of operand.args ?? []) walkOperand(arg);
    }
    // `ref` and `value` operands carry no versioned feature.
  };

  const walkExpression = (expr: Expression | undefined): void => {
    if (!expr || typeof expr !== 'object' || typeof expr.op !== 'string') return;
    const op = expr.op as string;
    need(
      Object.prototype.hasOwnProperty.call(EXPRESSION_OP_ENGINE_VERSION, op)
        ? EXPRESSION_OP_ENGINE_VERSION[op as ExpressionOp]
        : undefined,
      `op:${op}`,
    );
    switch (expr.op) {
      case 'and':
      case 'or':
        for (const e of expr.operands ?? []) walkExpression(e);
        return;
      case 'not':
        walkExpression(expr.operand);
        return;
      case 'between':
        walkOperand(expr.value);
        walkOperand(expr.min);
        walkOperand(expr.max);
        return;
      case 'concat':
        for (const o of expr.operands ?? []) walkOperand(o);
        return;
      case 'if':
        walkExpression(expr.condition);
        walkOperand(expr.then);
        walkOperand(expr.else);
        return;
      case 'eq':
      case 'neq':
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
      case 'in':
      case 'matches':
      case 'add':
      case 'sub':
      case 'mul':
      case 'div':
        walkOperand(expr.left);
        walkOperand(expr.right);
        return;
      default:
        // Unknown op: already recorded above; its shape is unknown
        // too, so there is nothing further to walk.
        return;
    }
  };

  // Questions that can be hidden: their own `visibleIf` or `visible:
  // false`, or a group above them with one. A v2 evaluator reads their
  // stale answers, so a `visibleIf` or `required` that refers to one
  // of them needs v3 (#1002).
  const conditional = new Set<string>();
  const markConditional = (qs: unknown, inherited: boolean): void => {
    if (!Array.isArray(qs)) return;
    for (const q of qs as Question[]) {
      if (!q || typeof q !== 'object') continue;
      const here = inherited || q.visibleIf !== undefined || q.visible === false;
      if (here && typeof q.id === 'string') conditional.add(q.id);
      markConditional((q as { children?: unknown }).children, here);
    }
  };
  markConditional(form?.questions, false);

  const refsConditional = (node: unknown): boolean => {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(refsConditional);
    const o = node as Record<string, unknown>;
    if (typeof o.ref === 'string' && conditional.has(o.ref)) return true;
    return Object.values(o).some(refsConditional);
  };

  const walkQuestion = (q: Question): void => {
    if (!q || typeof q !== 'object') return;
    if (
      refsConditional(q.visibleIf) ||
      (typeof q.required === 'object' && refsConditional(q.required))
    ) {
      need(BEHAVIOUR_ENGINE_VERSION['depends-on-hidden'], 'behaviour:depends-on-hidden');
    }
    const type = q.type as string;
    need(
      Object.prototype.hasOwnProperty.call(QUESTION_TYPE_ENGINE_VERSION, type)
        ? QUESTION_TYPE_ENGINE_VERSION[type as QuestionType]
        : undefined,
      `question-type:${type}`,
    );
    if (type === 'signature' && q.required !== undefined && q.required !== false) {
      need(BEHAVIOUR_ENGINE_VERSION['required-signature'], 'behaviour:required-signature');
    }
    if (
      MAP_QUESTION_TYPES.has(type) &&
      !UNCAPTURABLE_QUESTION_TYPES.has(type as QuestionType) &&
      q.required !== undefined &&
      q.required !== false
    ) {
      need(REQUIRED_MAP_CAPTURE_BY_TYPE[type] ?? ENGINE_VERSION, 'behaviour:required-map-capture');
    }
    if ((q as { choiceFilter?: unknown }).choiceFilter !== undefined) {
      // Not yet honoured by every client: newer than any engine (see the history note above).
      need(CHOICE_FILTER_ENGINE_VERSION, 'behaviour:choice-filter');
    }
    const repeatMin = (q as { repeat?: { min?: unknown } }).repeat?.min;
    if (typeof repeatMin === 'number' && repeatMin > 0) {
      need(BEHAVIOUR_ENGINE_VERSION['repeat-minimum'], 'behaviour:repeat-minimum');
    }
    walkExpression(q.visibleIf);
    if (typeof q.required === 'object') walkExpression(q.required);
    walkExpression(q.constraint);
    if (typeof q.readOnly === 'object') walkExpression(q.readOnly);
    walkExpression(q.calculate);
    // Only groups nest today (pages are markers). Read `children`
    // off the raw object rather than the narrowed type so a future
    // nesting container is still walked instead of silently skipped.
    const children = (q as { children?: unknown }).children;
    if (Array.isArray(children)) {
      for (const child of children) walkQuestion(child as Question);
    }
  };

  const schemaVersion = form?.schemaVersion as number | undefined;
  need(
    schemaVersion !== undefined &&
      Object.prototype.hasOwnProperty.call(FORM_SCHEMA_ENGINE_VERSION, schemaVersion)
      ? FORM_SCHEMA_ENGINE_VERSION[schemaVersion as FormSchemaVersion]
      : undefined,
    `schema-version:${String(schemaVersion)}`,
  );
  for (const q of form?.questions ?? []) walkQuestion(q);

  return { version, unknown: [...unknown].sort() };
}

/** Highest engine version the form needs. See {@link engineRequirement}. */
export function requiredEngineVersion(form: FormSchema): number {
  return engineRequirement(form).version;
}

/** True when this build of the evaluator can run the form. */
export function engineSupports(form: FormSchema): boolean {
  return requiredEngineVersion(form) <= ENGINE_VERSION;
}
