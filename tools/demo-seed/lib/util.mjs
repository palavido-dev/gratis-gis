// SPDX-License-Identifier: AGPL-3.0-or-later
// Small helpers shared by the demo collections: a seeded random number
// generator (so a rerun builds the same records), geometry helpers, and
// builders for the form-schema expression DSL and for map layers.

// ---------------------------------------------------------------------------
// Seeded randomness
// ---------------------------------------------------------------------------

export function makeRng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rng = {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    float: (lo, hi, places = 1) => Number((lo + next() * (hi - lo)).toFixed(places)),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    /** Pick by weight: weighted([['a', 5], ['b', 1]]). */
    weighted(pairs) {
      const total = pairs.reduce((s, [, w]) => s + w, 0);
      let r = next() * total;
      for (const [v, w] of pairs) {
        r -= w;
        if (r <= 0) return v;
      }
      return pairs[pairs.length - 1][0];
    },
    chance: (p) => next() < p,
    /** n distinct items. */
    sample(arr, n) {
      const copy = [...arr];
      const out = [];
      while (out.length < n && copy.length > 0) {
        out.push(copy.splice(Math.floor(next() * copy.length), 1)[0]);
      }
      return out;
    },
    /** Lowercase UUID with no braces, the shape the server stores. */
    uuid() {
      const h = (n) => Array.from({ length: n }, () => Math.floor(next() * 16).toString(16)).join('');
      return `${h(8)}-${h(4)}-4${h(3)}-${'89ab'[Math.floor(next() * 4)]}${h(3)}-${h(12)}`;
    },
  };
  return rng;
}

// ---------------------------------------------------------------------------
// Dates (relative to the run day so the data always looks recent)
// ---------------------------------------------------------------------------

export function daysAgo(today, n, hour = 10, minute = 0) {
  const d = new Date(today.getTime());
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(hour, minute, 0, 0);
  return d;
}
export const isoDate = (d) => d.toISOString().slice(0, 10);
/** ISO 8601 with an explicit UTC offset, as a date+time field stores it. */
export const isoDateTime = (d) => d.toISOString().replace('.000Z', '+00:00');

// ---------------------------------------------------------------------------
// Geometry (EPSG:4326, lon/lat). Good enough for a demo, not for surveying.
// ---------------------------------------------------------------------------

const M_PER_DEG_LAT = 111320;
export const mPerDegLon = (lat) => 111320 * Math.cos((lat * Math.PI) / 180);

export function offsetMeters([lon, lat], east, north) {
  return [
    Number((lon + east / mPerDegLon(lat)).toFixed(6)),
    Number((lat + north / M_PER_DEG_LAT).toFixed(6)),
  ];
}

export function lengthMeters(line) {
  let sum = 0;
  for (let i = 1; i < line.length; i++) {
    const dx = (line[i][0] - line[i - 1][0]) * mPerDegLon(line[i][1]);
    const dy = (line[i][1] - line[i - 1][1]) * M_PER_DEG_LAT;
    sum += Math.hypot(dx, dy);
  }
  return sum;
}

/** Point a fraction t (0..1) along a polyline, plus the local bearing vector. */
export function along(line, t) {
  const total = lengthMeters(line);
  let want = total * t;
  for (let i = 1; i < line.length; i++) {
    const seg = lengthMeters([line[i - 1], line[i]]);
    if (want <= seg || i === line.length - 1) {
      const f = seg === 0 ? 0 : Math.min(1, want / seg);
      const p = [
        line[i - 1][0] + (line[i][0] - line[i - 1][0]) * f,
        line[i - 1][1] + (line[i][1] - line[i - 1][1]) * f,
      ];
      const dx = (line[i][0] - line[i - 1][0]) * mPerDegLon(p[1]);
      const dy = (line[i][1] - line[i - 1][1]) * M_PER_DEG_LAT;
      const len = Math.hypot(dx, dy) || 1;
      return { point: p, dir: [dx / len, dy / len] };
    }
    want -= seg;
  }
  return { point: line[line.length - 1], dir: [0, 1] };
}

/** A point beside a street: t along it, offset metres to the left (+) or right (-). */
export function besideLine(line, t, offset) {
  const { point, dir } = along(line, t);
  // Left normal of (dx, dy) is (-dy, dx).
  return offsetMeters(point, -dir[1] * offset, dir[0] * offset);
}

/** The slice of a polyline between t0 and t1, shifted sideways by offset metres. */
export function lineSlice(line, t0, t1, offset, steps = 4) {
  const out = [];
  for (let i = 0; i <= steps; i++) out.push(besideLine(line, t0 + ((t1 - t0) * i) / steps, offset));
  return out;
}

export function pointInPolygon([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function polygonAcres(ring) {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    sum += x1 * mPerDegLon(y1) * (y2 * M_PER_DEG_LAT) - x2 * mPerDegLon(y2) * (y1 * M_PER_DEG_LAT);
  }
  return Math.abs(sum / 2) / 4046.8564224;
}

export function randomInPolygon(rng, ring) {
  const xs = ring.map((p) => p[0]);
  const ys = ring.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  for (let i = 0; i < 200; i++) {
    const p = [rng.float(x0, x1, 6), rng.float(y0, y1, 6)];
    if (pointInPolygon(p, ring)) return p;
  }
  return ring[0];
}

// ---------------------------------------------------------------------------
// Form-schema expression DSL
// ---------------------------------------------------------------------------

export const ref = (id) => ({ ref: id });
export const val = (value) => ({ value });
export const call = (name, ...args) => ({ call: name, args });
export const eq = (id, value) => ({ op: 'eq', left: ref(id), right: val(value) });
export const neq = (id, value) => ({ op: 'neq', left: ref(id), right: val(value) });
export const gt = (left, right) => ({ op: 'gt', left, right });
export const gte = (left, right) => ({ op: 'gte', left, right });
export const lt = (left, right) => ({ op: 'lt', left, right });
export const lte = (left, right) => ({ op: 'lte', left, right });
export const and = (...operands) => ({ op: 'and', operands });
export const or = (...operands) => ({ op: 'or', operands });
export const not = (operand) => ({ op: 'not', operand });
export const iff = (condition, then, otherwise) => ({ op: 'if', condition, then, else: otherwise });
export const mul = (left, right) => ({ op: 'mul', left, right });
export const concat = (...operands) => ({ op: 'concat', operands });
/** True when the answer to id is one of the values. */
export const oneOf = (id, values) => or(...values.map((v) => eq(id, v)));

// ---------------------------------------------------------------------------
// Data-layer field builders
// ---------------------------------------------------------------------------

export const text = (name, label, extra = {}) => ({ name, type: 'string', label, nullable: true, ...extra });
export const num = (name, label, extra = {}) => ({ name, type: 'number', label, nullable: true, ...extra });
export const int = (name, label, extra = {}) => ({
  name, type: 'number', label, nullable: true, storage: { numberKind: 'integer' }, ...extra,
});
export const bool = (name, label, extra = {}) => ({ name, type: 'boolean', label, nullable: true, ...extra });
export const date = (name, label, extra = {}) => ({ name, type: 'date', label, nullable: true, ...extra });
export const dateTime = (name, label, extra = {}) => ({
  name, type: 'date', label, nullable: true, storage: { withTime: true }, ...extra,
});
export const multi = (name, label, extra = {}) => ({ name, type: 'multi_select', label, nullable: true, ...extra });
export const coded = (values) => ({
  type: 'coded-value',
  values: values.map((v) => (Array.isArray(v) ? { code: v[0], label: v[1] } : { code: v, label: v })),
});
export const range = (min, max) => ({ type: 'range', min, max });
/** Resolved to a coded-value-ref once the pick list item exists. */
export const pickRef = (key) => ({ type: 'coded-value-ref', pickList: key });

// ---------------------------------------------------------------------------
// Map layer builder
// ---------------------------------------------------------------------------

const BASE_STYLE = {
  point: {
    color: '#2e7d32', radius: 7, strokeColor: '#ffffff', strokeWidth: 1.5, symbol: 'circle',
    iconName: '', iconSize: 1, iconTint: true, backgroundShape: 'none',
    backgroundFill: '#ffffff', backgroundStrokeColor: '#111827', backgroundStrokeWidth: 1.5,
  },
  line: { color: '#2e7d32', width: 4, dashStyle: 'solid', cap: 'round', join: 'round' },
  polygon: {
    fillColor: '#2e7d32', fillOpacity: 0.3, strokeColor: '#1b5e20', strokeWidth: 2,
    strokeDashStyle: 'solid', strokeCap: 'round', strokeJoin: 'round',
  },
};

/**
 * One map layer drawn from a v3 data-layer sublayer. `by` classifies the
 * symbology (unique values on a field); `label` is a {{field}} template.
 */
export function mapLayer({
  id, title, itemId, layerKey, geometry, by, categories, style = {}, label,
  labelSize = 12, labelsMinZoom = 15, popupFields, popupTitle, searchFields,
}) {
  return {
    id,
    title,
    visible: true,
    opacity: 1,
    source: { kind: 'data-layer', itemId, layerKey },
    legendGeometry: geometry,
    style: {
      point: { ...BASE_STYLE.point, ...(style.point ?? {}) },
      line: { ...BASE_STYLE.line, ...(style.line ?? {}) },
      polygon: { ...BASE_STYLE.polygon, ...(style.polygon ?? {}) },
    },
    renderer: by
      ? { kind: 'unique-values', field: by, categories: categories.map(([value, color]) => ({ value, color })) }
      : { kind: 'simple' },
    popup: {
      enabled: true,
      mode: 'picked',
      fields: popupFields ?? [],
      titleTemplate: popupTitle ?? title,
      bodyTemplate: '',
    },
    interactions: { hoverHighlight: true, editingEnabled: true, selectable: true },
    labels: {
      enabled: Boolean(label),
      template: label ?? '',
      size: labelSize,
      color: '#1f2937',
      haloColor: '#ffffff',
      haloWidth: 1.5,
      placement: geometry === 'line' ? 'line' : 'auto',
      anchor: geometry === 'point' ? 'top' : 'center',
      offsetX: 0,
      offsetY: geometry === 'point' ? 0.6 : 0,
    },
    search: { enabled: Boolean(searchFields), fields: searchFields ?? [], labelTemplate: popupTitle ?? '' },
    filter: null,
    scale: { minZoom: null, maxZoom: null, scaleWithZoom: false, labelsMinZoom, labelsMaxZoom: null },
    access: { policy: 'inherit', entries: [] },
  };
}

export const CONDITION_COLORS = [
  ['Good', '#2e7d32'],
  ['Fair', '#f9a825'],
  ['Poor', '#ef6c00'],
  ['Dead', '#5d4037'],
];

/**
 * A calculated answer that picks the first matching rule, like an if/else-if
 * chain. The form engine's `if` takes plain values in its branches (not
 * another `if`), so the chain is built from hidden steps that each read the
 * step after them. Spread the result into the form's question list: the
 * steps come first and the visible, bound answer last.
 *
 *   ladder({ id: 'size_class', label: 'Size class', bindTo, otherwise: 'Heritage',
 *            rules: [[lt(ref('dbh'), val(6)), 'Small'], [lt(ref('dbh'), val(18)), 'Medium']] })
 */
export function ladder({ id, label, rules, otherwise, bindTo, hint, layout }) {
  const out = [];
  let next = val(otherwise);
  for (let i = rules.length - 1; i >= 0; i--) {
    const [cond, value] = rules[i];
    const stepId = i === 0 ? id : `${id}_step${i}`;
    out.push({
      id: stepId,
      type: 'calculated',
      label: i === 0 ? label : `${label} (step ${i})`,
      format: 'text',
      ...(i === 0 ? { readOnly: true, ...(hint ? { hint } : {}), ...(bindTo ? { bindTo } : {}), ...(layout ? { layout } : {}) } : { visible: false }),
      calculate: iff(cond, val(value), next),
    });
    next = ref(stepId);
  }
  return out;
}

/**
 * Bring the tile settings of an existing data layer item in line with the
 * seed, and nothing else, so a rerun never rewrites a layer people have
 * added real records to. Only sublayers that declare `tiles` are touched.
 */
export async function syncTileSettings(api, itemId, wanted) {
  if (api.dryRun) return;
  const full = await api.get(`/items/${itemId}`);
  const have = full.data?.layers ?? [];
  let changed = false;
  const layers = have.map((l) => {
    const want = wanted.find((w) => w.id === l.id)?.tiles;
    if (!want) return l;
    const merged = { ...(l.tiles ?? {}), ...want };
    if (JSON.stringify(merged) === JSON.stringify(l.tiles ?? null)) return l;
    changed = true;
    return { ...l, tiles: merged };
  });
  if (!changed) return;
  try {
    await api.patch(`/items/${itemId}`, { data: { ...full.data, layers }, expectedUpdatedAt: full.updatedAt });
    console.log('  tile settings updated');
  } catch (err) {
    // Cosmetic: a layer that cannot take the setting must not stop the seed run.
    console.warn(`  tile settings not updated: ${err.message}`);
  }
}
