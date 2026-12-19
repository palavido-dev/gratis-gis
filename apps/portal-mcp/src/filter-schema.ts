// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The attribute filter the query tools take: the portal's own
 * MapLayerFilter (`combinator` plus `clauses`), spelled out so a model
 * does not have to learn it from error messages. portal-api's `where`
 * parameter parses the same shape for the map, the attribute table and
 * the aggregate endpoint, so a filter means the same thing everywhere.
 */
import { z } from 'zod';
import { listFieldNames, SYNTHETIC_COLUMNS, type LayerInfo } from './layer-resolve.js';

export const FILTER_OPS = [
  '==',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'contains',
  'not-contains',
  'is-null',
  'is-not-null',
] as const;

const clause = z
  .object({
    field: z.string().min(1).describe('A field name from describe_layer. Case sensitive.'),
    op: z
      .enum(FILTER_OPS)
      .describe(
        '== and != compare text exactly or numbers numerically. > >= < <= need a number or a ' +
          'date written YYYY-MM-DD. contains is a case-insensitive text match. is-null and ' +
          'is-not-null take no value.',
      ),
    value: z
      .union([z.string(), z.number()])
      .optional()
      .describe('What to compare against. Numbers may be sent as numbers. Omit for is-null and is-not-null.'),
  })
  .refine(
    (c) => c.op === 'is-null' || c.op === 'is-not-null' || c.value !== undefined,
    { message: 'value is required unless op is is-null or is-not-null', path: ['value'] },
  );

export const whereSchema = z
  .object({
    combinator: z
      .enum(['all', 'any'])
      .optional()
      .describe('all (default): every clause must match (AND). any: at least one (OR).'),
    clauses: z.array(clause).min(1).max(20),
  })
  .describe(
    'Attribute filter. Example: {"clauses":[{"field":"acres","op":">","value":5},' +
      '{"field":"city","op":"==","value":"Elkins"}]}',
  );

export type Where = z.infer<typeof whereSchema>;

/** The wire form portal-api parses: values are always strings. */
export function whereToParam(where: Where): string {
  return JSON.stringify({
    combinator: where.combinator ?? 'all',
    clauses: where.clauses.map((c) =>
      c.op === 'is-null' || c.op === 'is-not-null'
        ? { field: c.field, op: c.op, value: '' }
        : { field: c.field, op: c.op, value: String(c.value) },
    ),
  });
}

/**
 * Check field names before a round trip, with the real names in the
 * message. Returns an error string, or null when every field exists.
 */
export function unknownFieldError(
  layer: LayerInfo,
  names: readonly string[],
  what: string,
  allowSynthetic = false,
): string | null {
  const known = new Set(layer.fields.map((f) => f.name));
  if (allowSynthetic) for (const s of SYNTHETIC_COLUMNS) known.add(s);
  const bad = names.filter((n) => !known.has(n));
  if (bad.length === 0) return null;
  const extra = allowSynthetic ? ` (and ${SYNTHETIC_COLUMNS.join(', ')})` : '';
  return (
    `${what}: ${bad.map((b) => `"${b}"`).join(', ')} ${bad.length === 1 ? 'is' : 'are'} not ` +
    `${bad.length === 1 ? 'a field' : 'fields'} on layer "${layer.id}". ` +
    `Fields: ${listFieldNames(layer)}${extra}.`
  );
}

export function whereFieldNames(where: Where): string[] {
  return where.clauses.map((c) => c.field);
}
