// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Starting points for an empty dashboard, drawn only from fields the
 * layer really has. Nothing is invented: a suggestion names a field
 * that exists, and a layer with nothing suitable gets none.
 */
export interface SuggestField {
  name: string;
  label?: string | undefined;
  type?: string | undefined;
  /** 'coded-value' / 'coded-value-ref' mark a pick list. */
  domainType?: string | undefined;
}

/** What to offer; the caller words it in the person's language. */
export interface KpiSuggestion {
  kind: 'count-by' | 'avg' | 'sum';
  field: string;
  /** The field's own label (or name), as the person knows it. */
  fieldLabel: string;
}

/**
 * Which data source a widget reads: its own source id when it has one,
 * otherwise the legacy index into the app's sources, the same order
 * the runtime uses.
 */
export function widgetSourceId(
  cfg: { sourceId?: string | undefined; targetIndex?: number | undefined },
  sourceIds: readonly string[],
): string | undefined {
  if (cfg.sourceId !== undefined) return cfg.sourceId;
  if (typeof cfg.targetIndex === 'number') return sourceIds[cfg.targetIndex];
  return undefined;
}

/** Numbers that are really identifiers, years or codes. */
const NOT_A_MEASURE =
  /(^|[_\s-])(id|uuid|guid|oid|objectid|globalid|gid|fid|fk|year|yr|zip|zipcode|postal|code|phone|lat|lon|lng|latitude|longitude|x|y|no|num)([_\s-]|$)|^_/i;

const MAX_SUGGESTIONS = 3;

export function suggestMeasures(fields: readonly SuggestField[]): KpiSuggestion[] {
  const label = (f: SuggestField) => f.label?.trim() || f.name;
  const hasPickList = (f: SuggestField) =>
    f.domainType === 'coded-value' || f.domainType === 'coded-value-ref';
  // A field with a pick list is a category, whatever its storage type:
  // a number with a pick list is counted by, never averaged or added.
  const pickLists = fields.filter(
    (f) =>
      hasPickList(f) &&
      (f.type === 'string' || f.type === 'number') &&
      !f.name.startsWith('_'),
  );
  const numbers = fields.filter(
    (f) =>
      f.type === 'number' &&
      !hasPickList(f) &&
      !NOT_A_MEASURE.test(f.name) &&
      !NOT_A_MEASURE.test(label(f)),
  );
  const make = (kind: KpiSuggestion['kind'], f: SuggestField): KpiSuggestion => ({
    kind,
    field: f.name,
    fieldLabel: label(f),
  });
  const out: KpiSuggestion[] = [];
  if (pickLists[0]) out.push(make('count-by', pickLists[0]));
  if (numbers[0]) out.push(make('avg', numbers[0]));
  const n = numbers[1] ?? numbers[0];
  if (n) out.push(make('sum', n));
  if (out.length < MAX_SUGGESTIONS && pickLists[1]) out.push(make('count-by', pickLists[1]));
  return out.slice(0, MAX_SUGGESTIONS);
}
