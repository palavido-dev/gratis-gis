// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The name shown for a feature that has no name of its own to show (a feature picked on a form, a related row): the same
 * rule on the web and both phones, checked against fixtures/feature-name-cases.json in all three.
 *
 * The first of the layer's fields called name, title, label, site_name or sitename that holds text wins; otherwise the
 * first field, in the layer's own field order (`order`; any other value follows by name), that holds text. Only text names
 * a feature: numbers, yes/no values, system keys (a leading underscore), GUIDs and dates do not, so a bare "7" or a
 * timestamp never stands for a feature. More than 60 characters are cut to 57 and "...". Null when nothing fits.
 */
const NAME_KEYS: ReadonlySet<string> = new Set(['name', 'title', 'label', 'site_name', 'sitename']);
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE_SHAPED = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}.*)?$/;

export function featureName(
  properties: Readonly<Record<string, unknown>> | null | undefined,
  order: readonly string[] = [],
): string | null {
  if (!properties) return null;
  const usable = (v: unknown): string | null => {
    if (typeof v !== 'string') return null;
    const s = v.trim();
    if (s.length === 0 || UUID.test(s) || DATE_SHAPED.test(s)) return null;
    return s.length > 60 ? `${s.slice(0, 57)}...` : s;
  };
  const keys = [...order, ...Object.keys(properties).filter((k) => !order.includes(k)).sort()];
  for (const k of keys) {
    if (!NAME_KEYS.has(k.toLowerCase())) continue;
    const t = usable(properties[k]);
    if (t) return t;
  }
  for (const k of keys) {
    if (k.startsWith('_')) continue;
    const t = usable(properties[k]);
    if (t) return t;
  }
  return null;
}
