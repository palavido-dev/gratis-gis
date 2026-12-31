// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Plain-words text for form answers that are stored as objects or lists of
 * points, for the response email. Returns null for any other answer so the
 * caller keeps its own handling. The email is English.
 */

const NAME_ORDER = ['prefix', 'first', 'middle', 'last', 'suffix'];

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const CAP = 500;
function cap(t: string): string {
  return t.length > CAP ? `${t.slice(0, CAP - 3)}...` : t;
}

function labelLookup(raw: unknown): Map<string, string> {
  const m = new Map<string, string>();
  if (!Array.isArray(raw)) return m;
  for (const r of raw) {
    if (isObject(r) && typeof r.id === 'string' && typeof r.label === 'string') m.set(r.id, r.label);
    else if (isObject(r) && typeof r.value === 'string' && typeof r.label === 'string') m.set(r.value, r.label);
  }
  return m;
}

function cell(v: unknown, cols: Map<string, string>, colDefs: unknown): string {
  const one = (x: unknown) => cols.get(String(x)) ?? String(x);
  if (isObject(v)) {
    // matrix-dropdown: { columnValue: choiceValue }, each column has its own choices.
    const defs = Array.isArray(colDefs) ? colDefs.filter(isObject) : [];
    return Object.entries(v)
      .filter(([, c]) => c !== null && c !== undefined && c !== '')
      .map(([k, c]) => {
        const def = defs.find((d) => d.value === k);
        const choice = labelLookup(def?.choices).get(String(c)) ?? String(c);
        return `${cols.get(k) ?? k}: ${choice}`;
      })
      .join(', ');
  }
  return Array.isArray(v) ? v.map(one).join(', ') : one(v);
}

export function describeObjectAnswer(
  type: string,
  value: unknown,
  q: { rows?: unknown; columns?: unknown } = {},
): string | null {
  if (type === 'geopoint' && isObject(value) && typeof value.lat === 'number' && typeof value.lng === 'number') {
    const acc = typeof value.accuracy === 'number' ? ` (accurate to about ${Math.round(value.accuracy)} m)` : '';
    return cap(`${value.lat.toFixed(5)}, ${value.lng.toFixed(5)}${acc}`);
  }
  if (type === 'name' && isObject(value)) {
    const parts = NAME_ORDER.map((k) => value[k]).filter((p): p is string => typeof p === 'string' && p.trim() !== '');
    return parts.length ? cap(parts.join(' ')) : null;
  }
  if (type === 'address' && isObject(value)) {
    const get = (k: string) => (typeof value[k] === 'string' ? (value[k] as string).trim() : '');
    const cityLine = [get('city'), [get('region'), get('postal')].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    const parts = [get('street1'), get('street2'), cityLine, get('country')].filter(Boolean);
    return parts.length ? cap(parts.join(', ')) : null;
  }
  if (type === 'image-hotspot' && Array.isArray(value) && value.every((p) => isObject(p) && typeof p.x === 'number')) {
    if (value.length === 0) return null;
    return value.length === 1 ? '1 point marked' : `${value.length} points marked`;
  }
  if (type.startsWith('matrix-') && isObject(value)) {
    const rows = labelLookup(q.rows);
    const cols = labelLookup(q.columns);
    const parts = Object.entries(value)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${rows.get(k) ?? k}: ${cell(v, cols, q.columns)}`)
      .filter((t) => !t.endsWith(': '));
    return parts.length ? cap(parts.join('; ')) : null;
  }
  return null;
}

/** Last resort for an object no rule above knows: "key: value" pairs, never raw JSON braces. */
export function describeUnknownObject(value: object): string | null {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === null || v === undefined || v === '') continue;
    parts.push(`${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  }
  return parts.length ? parts.join('; ') : null;
}
