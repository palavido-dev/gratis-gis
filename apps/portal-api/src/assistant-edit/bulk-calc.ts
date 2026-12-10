// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  ExpressionError,
  checkExpression,
  evaluateExpressionValue,
  fieldRefTypeFor,
  parseExpression,
  usesDataAccess,
  validateFeatureProperties,
  type FeatureField,
  type FieldRef,
  type ResolvedPickLists,
} from '@gratis-gis/shared-types';

import { coerceOutputValue, stripUnderscoreKeys } from '../data-layer/features.service.js';

/**
 * The pure part of a bulk "calculate a field" operation: check the
 * expression against the layer's declared schema once, then evaluate
 * it over chunks of features. No database, no writes. The plan reads
 * every row through this and only counts; apply runs the same function
 * and writes what it returns, so the preview cannot drift from the run
 * (design note, section 3).
 */

export type CalcOutputType = 'number' | 'string' | 'boolean';

export interface CalcSpec {
  field: string;
  expression: string;
  outputType: CalcOutputType;
}

/** What a non-expression operation (map values, update where) decides for one row. */
export type CustomDecision = { skip: true } | { skip?: false; raw: unknown };

export interface PreparedCalc {
  spec: CalcSpec;
  /** Null for operations that decide each row with `custom` instead of an expression. */
  ast: ReturnType<typeof parseExpression> | null;
  custom?: (f: ChunkFeature) => CustomDecision;
  fields: FeatureField[];
  checkOpts: { fields: FieldRef[]; allowUnknownFields: boolean };
  outputField: FeatureField;
  pickLists: ResolvedPickLists;
  timeZone: string;
}

export const FIELD_NAME = /^[a-z_][a-z0-9_]*$/i;

/** A stable fingerprint of the layer's declared fields (name and type). */
export function schemaHash(fields: readonly FeatureField[]): string {
  const norm = fields.map((f) => `${f.name}:${f.type ?? ''}`).sort();
  return createHash('sha256').update(norm.join('|')).digest('hex').slice(0, 32);
}

/** The target field of a bulk write: it must exist, be named safely and not be protected. */
function bindOutput(
  field: string,
  fields: FeatureField[],
  opts: { protectedFields?: ReadonlySet<string> },
): FeatureField {
  if (!FIELD_NAME.test(field)) {
    throw new BadRequestException('field must match [a-z_][a-z0-9_]* (letters, digits, underscores).');
  }
  if (field.startsWith('_') || opts.protectedFields?.has(field)) {
    throw new BadRequestException(`"${field}" is a system or protected field and cannot be written by an assistant.`);
  }
  if (fields.length === 0) {
    throw new BadRequestException('This layer declares no fields, so there is nothing to check an edit against.');
  }
  const outputField = fields.find((f) => f.name === field);
  if (!outputField) {
    throw new BadRequestException(
      `This layer has no field called "${field}". Valid fields: ${fields.map((f) => f.name).join(', ')}. Add the field first.`,
    );
  }
  return outputField;
}

/** The scalar type a field holds, as the output type of a write. */
export function outputTypeFor(f: FeatureField): CalcOutputType {
  if (f.type === 'number') return 'number';
  if (f.type === 'boolean') return 'boolean';
  return 'string';
}

function expressionOpts(fields: FeatureField[]) {
  return {
    fields: fields.map((f) => ({ name: f.name, type: fieldRefTypeFor(f.type) })),
    allowUnknownFields: false,
  };
}

function parseChecked(expression: string, fields: FeatureField[], label: string) {
  let ast: ReturnType<typeof parseExpression>;
  try {
    ast = parseExpression(expression);
  } catch (err) {
    if (err instanceof ExpressionError) {
      throw new BadRequestException(`${label}: ${err.message} (at character ${err.pos + 1})`);
    }
    throw err;
  }
  if (usesDataAccess(ast)) {
    throw new BadRequestException(
      'Expressions that read related tables, other layers or nearby features are not available for assistant bulk edits yet.',
    );
  }
  const checkOpts = expressionOpts(fields);
  const analysis = checkExpression(ast, checkOpts);
  if (analysis.issues.length > 0) {
    throw new BadRequestException(
      `${label}: ${analysis.issues.map((i) => `${i.message} (at character ${i.pos + 1})`).join('; ')}`,
    );
  }
  return { ast, checkOpts };
}

export interface MapValuesSpec {
  field: string;
  /** The field whose value is looked up; defaults to the target field. */
  sourceField?: string | undefined;
  mapping: Record<string, string | number | boolean | null>;
}

export interface UpdateWhereSpec {
  field: string;
  /** A true/false expression over the row's fields. */
  where: string;
  value: string | number | boolean | null;
}

/** R2 thresholds: replacing more than this share or this many existing values asks once. */
export const OVERWRITE_CONFIRM_SHARE = 0.5;
export const OVERWRITE_CONFIRM_ROWS = 10_000;

export const MAX_MAPPING_ENTRIES = 5_000;

/** Replace values of a field by a lookup table: rows whose value is not in the table are left alone. */
export function prepareMapValues(
  spec: MapValuesSpec,
  fields: FeatureField[],
  pickLists: ResolvedPickLists,
  timeZone: string,
  opts: { protectedFields?: ReadonlySet<string> } = {},
): PreparedCalc {
  const outputField = bindOutput(spec.field, fields, opts);
  const source = spec.sourceField ?? spec.field;
  if (!fields.some((f) => f.name === source)) {
    throw new BadRequestException(`This layer has no field called "${source}" to read values from.`);
  }
  const entries = Object.entries(spec.mapping ?? {});
  if (entries.length === 0) throw new BadRequestException('mapping needs at least one entry.');
  if (entries.length > MAX_MAPPING_ENTRIES) {
    throw new BadRequestException(`mapping may hold at most ${MAX_MAPPING_ENTRIES} entries.`);
  }
  for (const [, v] of entries) {
    if (v !== null && !['string', 'number', 'boolean'].includes(typeof v)) {
      throw new BadRequestException('mapping values must be text, numbers, true/false or null.');
    }
  }
  const table = new Map<string, unknown>(entries);
  const outputType = outputTypeFor(outputField);
  return {
    spec: { field: spec.field, expression: '', outputType },
    ast: null,
    custom: (f) => {
      const v = f.properties[source];
      if (isEmpty(v)) return { skip: true };
      const key = String(v);
      return table.has(key) ? { raw: table.get(key) } : { skip: true };
    },
    fields,
    checkOpts: expressionOpts(fields),
    outputField,
    pickLists,
    timeZone,
  };
}

/** Set a field to one value on every row where a true/false expression holds. */
export function prepareUpdateWhere(
  spec: UpdateWhereSpec,
  fields: FeatureField[],
  pickLists: ResolvedPickLists,
  timeZone: string,
  opts: { protectedFields?: ReadonlySet<string> } = {},
): PreparedCalc {
  const outputField = bindOutput(spec.field, fields, opts);
  if (spec.value !== null && !['string', 'number', 'boolean'].includes(typeof spec.value)) {
    throw new BadRequestException('value must be text, a number, true/false or null.');
  }
  const { ast, checkOpts } = parseChecked(spec.where, fields, 'where');
  const outputType = outputTypeFor(outputField);
  return {
    spec: { field: spec.field, expression: spec.where, outputType },
    ast: null,
    custom: (f) => {
      const hit = evaluateExpressionValue(ast, {
        ...checkOpts,
        properties: f.properties,
        geometry: (f.geometry ?? null) as never,
        as: 'boolean',
        timeZone,
      });
      return hit === true ? { raw: spec.value } : { skip: true };
    },
    fields,
    checkOpts,
    outputField,
    pickLists,
    timeZone,
  };
}

/** Check a calculation and bind it to the live schema; throws a 400 with the reason. */
export function prepareCalc(
  spec: CalcSpec,
  fields: FeatureField[],
  pickLists: ResolvedPickLists,
  timeZone: string,
  opts: { protectedFields?: ReadonlySet<string> } = {},
): PreparedCalc {
  const outputField = bindOutput(spec.field, fields, opts);
  const { ast, checkOpts } = parseChecked(spec.expression, fields, 'expression');
  return { spec, ast, fields, checkOpts, outputField, pickLists, timeZone };
}

export interface ChunkFeature {
  id: string;
  properties: Record<string, unknown>;
  geometry: unknown;
}

export type RowOutcome =
  | { kind: 'change'; id: string; head: string | undefined; before: unknown; after: unknown; properties: Record<string, unknown>; geometry: unknown }
  | { kind: 'unchanged'; id: string }
  | { kind: 'error'; id: string; reason: string };

const isEmpty = (v: unknown): boolean => v === null || v === undefined || v === '';

export function valuesEqual(a: unknown, b: unknown): boolean {
  if (isEmpty(a) && isEmpty(b)) return true;
  return a === b;
}

/** Evaluate the calculation for one chunk. A row the field cannot hold is an error and is not written. */
export function evaluateChunk(p: PreparedCalc, features: readonly ChunkFeature[]): RowOutcome[] {
  const out: RowOutcome[] = [];
  for (const f of features) {
    const before = f.properties[p.spec.field];
    let raw: unknown;
    try {
      if (p.custom) {
        const d = p.custom(f);
        if (d.skip) {
          out.push({ kind: 'unchanged', id: f.id });
          continue;
        }
        raw = d.raw;
      } else raw = evaluateExpressionValue(p.ast!, {
        ...p.checkOpts,
        properties: f.properties,
        geometry: (f.geometry ?? null) as never,
        as: p.spec.outputType,
        timeZone: p.timeZone,
      });
    } catch (err) {
      out.push({ kind: 'error', id: f.id, reason: err instanceof Error ? err.message : 'The expression failed on this row.' });
      continue;
    }
    // A missing result stays null: never turned into 0 or "".
    const coerced = coerceOutputValue(raw, p.spec.outputType);
    let value: unknown = coerced;
    if (coerced !== null) {
      const check = validateFeatureProperties(
        [p.outputField],
        { [p.spec.field]: coerced },
        { mode: 'patch', pickLists: p.pickLists, roundComputed: [p.spec.field] },
      );
      if (!check.ok) {
        out.push({ kind: 'error', id: f.id, reason: check.violations[0]?.message ?? 'The field cannot hold this value.' });
        continue;
      }
      value = check.value[p.spec.field];
    }
    if (valuesEqual(before, value)) {
      out.push({ kind: 'unchanged', id: f.id });
      continue;
    }
    const head = f.properties['_observation_id'];
    out.push({
      kind: 'change',
      id: f.id,
      head: typeof head === 'string' ? head : undefined,
      before,
      after: value,
      properties: { ...stripUnderscoreKeys(f.properties), [p.spec.field]: value },
      geometry: f.geometry ?? null,
    });
  }
  return out;
}

/** Running counts and the pattern summary for a plan, built a chunk at a time. */
export class PlanAccumulator {
  matched = 0;
  /** Rows of the whole layer that hold a value in the target field now (the denominator for R2). */
  nonEmptyInField = 0;
  willChange = 0;
  unchanged = 0;
  errors = 0;
  overwrites = 0;
  fills = 0;
  clears = 0;
  readonly errorReasons = new Map<string, number>();
  readonly patterns = new Map<string, { before: unknown; after: unknown; n: number }>();
  readonly sample: Array<{ id: string; before: unknown; after: unknown }> = [];
  private static readonly MAX_PATTERNS = 2_000;

  add(outcomes: readonly RowOutcome[], nonEmptyInChunk = 0): void {
    this.nonEmptyInField += nonEmptyInChunk;
    for (const o of outcomes) {
      this.matched += 1;
      if (o.kind === 'unchanged') {
        this.unchanged += 1;
      } else if (o.kind === 'error') {
        this.errors += 1;
        this.errorReasons.set(o.reason, (this.errorReasons.get(o.reason) ?? 0) + 1);
      } else {
        this.willChange += 1;
        if (isEmpty(o.before)) this.fills += 1;
        else if (isEmpty(o.after)) this.clears += 1;
        else this.overwrites += 1;
        const key = JSON.stringify([o.before ?? null, o.after ?? null]);
        const hit = this.patterns.get(key);
        if (hit) hit.n += 1;
        else if (this.patterns.size < PlanAccumulator.MAX_PATTERNS) {
          this.patterns.set(key, { before: o.before ?? null, after: o.after ?? null, n: 1 });
        }
        if (this.sample.length < 10) this.sample.push({ id: o.id, before: o.before ?? null, after: o.after ?? null });
      }
    }
  }

  counts() {
    return {
      matched: this.matched,
      willChange: this.willChange,
      unchanged: this.unchanged,
      errors: this.errors,
      willOverwrite: this.overwrites,
      willFill: this.fills,
      willClear: this.clears,
      nonEmptyInField: this.nonEmptyInField,
    };
  }

  /**
   * Design note R2: one click is needed when the operation would replace more
   * than half of the field's existing values, or more than 10,000 of them.
   * Filling empty cells never asks.
   */
  confirmRequired(): boolean {
    const replaced = this.overwrites + this.clears;
    if (replaced > OVERWRITE_CONFIRM_ROWS) return true;
    return this.nonEmptyInField > 0 && replaced / this.nonEmptyInField > OVERWRITE_CONFIRM_SHARE;
  }

  summary() {
    return {
      topPatterns: [...this.patterns.values()].sort((a, b) => b.n - a.n).slice(0, 10),
      topErrors: [...this.errorReasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, n]) => ({ reason, n })),
      sample: this.sample,
    };
  }
}

/** How many rows of a chunk hold a value in the field. */
export function countNonEmpty(features: readonly ChunkFeature[], field: string): number {
  let n = 0;
  for (const f of features) if (!isEmpty(f.properties[field])) n += 1;
  return n;
}

/**
 * The facts a caller needs to decide auto versus review without parsing
 * anything again (design note R3): is the field free text, how much literal
 * text goes in, and does the expression read another layer (never true in
 * this slice, because such expressions are refused).
 */
export function editFacts(
  p: PreparedCalc,
  op: { kind: string; mapping?: Record<string, unknown>; value?: unknown; expression?: string },
) {
  let literalChars = 0;
  if (op.kind === 'map_values') {
    for (const v of Object.values(op.mapping ?? {})) if (typeof v === 'string') literalChars += v.length;
  } else if (op.kind === 'update_where') {
    if (typeof op.value === 'string') literalChars = op.value.length;
  } else if (typeof op.expression === 'string') {
    literalChars = op.expression.length;
  }
  return {
    outputField: p.spec.field,
    outputFieldType: p.outputField.type,
    freeText: p.outputField.type === 'string' && p.outputField.domain === undefined,
    pickList: p.outputField.domain !== undefined,
    url: /(^|_)(url|link|href|website|web)(_|$)/i.test(p.spec.field),
    literalChars,
    readsOtherLayer: false,
  };
}
