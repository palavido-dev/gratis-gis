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

export type KpiSuggestion =
  | { kind: 'count-by'; field: string; text: string }
  | { kind: 'avg' | 'sum'; field: string; text: string };

/** Numbers that are really identifiers, years or codes. */
const NOT_A_MEASURE =
  /(^|[_\s-])(id|uuid|guid|oid|objectid|globalid|gid|fid|fk|year|yr|zip|zipcode|postal|code|phone|lat|lon|lng|latitude|longitude|x|y|no|num)([_\s-]|$)|^_/i;

const MAX_SUGGESTIONS = 3;

export function suggestMeasures(fields: readonly SuggestField[]): KpiSuggestion[] {
  const label = (f: SuggestField) => f.label?.trim() || f.name;
  const pickLists = fields.filter(
    (f) =>
      f.type === 'string' &&
      (f.domainType === 'coded-value' || f.domainType === 'coded-value-ref') &&
      !f.name.startsWith('_'),
  );
  const numbers = fields.filter(
    (f) =>
      f.type === 'number' &&
      !NOT_A_MEASURE.test(f.name) &&
      !NOT_A_MEASURE.test(label(f)),
  );
  const out: KpiSuggestion[] = [];
  if (pickLists[0]) {
    out.push({
      kind: 'count-by',
      field: pickLists[0].name,
      text: `Count by ${label(pickLists[0]).toLowerCase()}`,
    });
  }
  if (numbers[0]) {
    out.push({ kind: 'avg', field: numbers[0].name, text: `Average ${label(numbers[0]).toLowerCase()}` });
  }
  if (numbers[1] ?? numbers[0]) {
    const n = numbers[1] ?? numbers[0]!;
    out.push({ kind: 'sum', field: n.name, text: `Total ${label(n).toLowerCase()}` });
  }
  if (out.length < MAX_SUGGESTIONS && pickLists[1]) {
    out.push({ kind: 'count-by', field: pickLists[1].name, text: `Count by ${label(pickLists[1]).toLowerCase()}` });
  }
  return out.slice(0, MAX_SUGGESTIONS);
}
