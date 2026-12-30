// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Carries a layer field rename into the saved items that name the field.
//
// A rename changes the field in the layer's own schema and moves the
// stored values (see field-rename.ts). A map that colours, filters, labels
// or pops up that field, a form question that writes to it, an editor that
// lists it as editable, or an app widget that charts it would otherwise
// keep pointing at a name the layer no longer has. This walks a saved item
// and returns a copy that follows the rename, plus a short note for each
// kind of change so the author can see what moved.
//
// Pure: no database, no request. The caller finds the items that refer to
// the layer and saves what comes back.

/** The layer and field a rename applies to. */
export interface FieldRenameTarget {
  /** The data layer item that owns the layer. */
  itemId: string;
  /** The layer's id inside that item (what a `layerKey` holds). */
  layerId: string;
  from: string;
  to: string;
  /**
   * True when the item has exactly one layer. A reference with no
   * layerKey names "the" layer of the item, which is only unambiguous
   * then.
   */
  onlyLayer: boolean;
}

export interface FieldRenameOutcome {
  /** The item data after the rename. Equal to the input when nothing changed. */
  data: unknown;
  /** Short plain notes, one per kind of change ("2 map layers: filters"). */
  changes: string[];
  /** True when `data` differs from the input. */
  changed: boolean;
  /**
   * For a derived layer built on the renamed layer: the columns of its
   * output that changed name (the field itself when it passes through, and
   * a joined copy of it), so what reads the derived layer must follow too.
   * Absent for every other item.
   */
  carryOn?: Array<{ from: string; to: string }>;
}

type Json = Record<string, unknown>;

const MAX_DEPTH = 64;

function isRecord(v: unknown): v is Json {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function clone<T>(v: T): T {
  return structuredClone(v);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `{{from}}` and `{{ from | formatter }}` follow the rename; other text does not. */
export function renameInTemplate(text: string, from: string, to: string): string {
  const re = new RegExp(`\\{\\{(\\s*)${escapeRegExp(from)}(\\s*)(\\|[^}]*)?\\}\\}`, 'g');
  return text.replace(re, (_m, a: string, b: string, pipe?: string) => `{{${a}${to}${b}${pipe ?? ''}}}`);
}

/**
 * An expression field's text: `{{name}}` placeholders and the Arcade
 * spellings `$feature.name` and `$feature["name"]` / `$feature['name']`.
 */
export function renameInExpression(text: string, from: string, to: string): string {
  const f = escapeRegExp(from);
  let out = renameInTemplate(text, from, to);
  out = out.replace(new RegExp(`(\\$feature\\s*\\.\\s*)${f}(?![A-Za-z0-9_])`, 'g'), (_m, a: string) => `${a}${to}`);
  out = out.replace(
    new RegExp(`(\\$feature\\s*\\[\\s*)(["'])${f}\\2(\\s*\\])`, 'g'),
    (_m, a: string, q: string, c: string) => `${a}${q}${to}${q}${c}`,
  );
  return out;
}

/** Single-brace `{name}` placeholders, as a geocoder's label template uses. */
export function renameInBraces(text: string, from: string, to: string): string {
  return text.replace(new RegExp(`(?<!\\{)\\{(\\s*)${escapeRegExp(from)}(\\s*)\\}(?!\\})`, 'g'), (_m, a: string, b: string) => `{${a}${to}${b}}`);
}

/** Does a template or expression string read the field? */
export function templateMentions(text: string, name: string): boolean {
  return renameInTemplate(text, name, `${name}\u0000`) !== text;
}

/** Collects what changed, by label, so notes read "3 filters" rather than a list of paths. */
class Tally {
  private counts = new Map<string, number>();
  add(label: string, n = 1): void {
    this.counts.set(label, (this.counts.get(label) ?? 0) + n);
  }
  get total(): number {
    let t = 0;
    for (const n of this.counts.values()) t += n;
    return t;
  }
  notes(): string[] {
    return [...this.counts.entries()].map(([label, n]) => (n > 1 ? `${label} (${n})` : label));
  }
}

function renameString(obj: Json, key: string, t: FieldRenameTarget, tally: Tally, label: string): void {
  if (obj[key] === t.from) {
    obj[key] = t.to;
    tally.add(label);
  }
}

function renameTemplateKey(obj: Json, key: string, t: FieldRenameTarget, tally: Tally, label: string): void {
  const v = obj[key];
  if (typeof v !== 'string') return;
  const next = renameInTemplate(v, t.from, t.to);
  if (next !== v) {
    obj[key] = next;
    tally.add(label);
  }
}

function renameStringList(obj: Json, key: string, t: FieldRenameTarget, tally: Tally, label: string): void {
  const v = obj[key];
  if (!Array.isArray(v)) return;
  let hit = false;
  const next = v.map((x) => {
    if (x === t.from) {
      hit = true;
      return t.to;
    }
    return x;
  });
  if (hit) {
    obj[key] = next;
    tally.add(label);
  }
}

/** The feature panel layout: subtitle, key facts, tab field lists and the per-feature source fields. */
function renamePanel(panel: Json, t: FieldRenameTarget, tally: Tally): void {
  renameTemplateKey(panel, 'subtitleTemplate', t, tally, 'panel subtitles');
  if (Array.isArray(panel.keyFacts)) {
    for (const k of panel.keyFacts) if (isRecord(k)) renameString(k, 'field', t, tally, 'panel key facts');
  }
  if (Array.isArray(panel.tabs)) {
    for (const tab of panel.tabs) if (isRecord(tab)) renameStringList(tab, 'fields', t, tally, 'panel tabs');
  }
  if (isRecord(panel.source)) {
    renameString(panel.source, 'textField', t, tally, 'panel sources');
    renameString(panel.source, 'dateField', t, tally, 'panel sources');
  }
}

/** Filter clauses ({field, op, value}) on a filter object; the hidden id field is never renamed. */
function renameFilter(filter: unknown, t: FieldRenameTarget, tally: Tally, label: string): void {
  if (!isRecord(filter)) return;
  const stack: unknown[] = [filter];
  while (stack.length > 0) {
    const f = stack.pop();
    if (!isRecord(f)) continue;
    if (Array.isArray(f.clauses)) {
      for (const c of f.clauses) {
        if (isRecord(c)) renameString(c, 'field', t, tally, label);
      }
    }
    // A scoped filter carries a second filter under `and`.
    if (f.and) stack.push(f.and);
  }
}

/** Does a layer reference (an item id plus an optional layer key) point at the renamed layer? */
function pointsAtLayer(itemId: unknown, layerKey: unknown, t: FieldRenameTarget): boolean {
  if (typeof itemId !== 'string' || itemId.toLowerCase() !== t.itemId.toLowerCase()) return false;
  // A derived layer has one output and no layer id of its own; whatever key a
  // reader names for it (a report template must name one) is that output.
  if (t.layerId === '') return true;
  if (typeof layerKey === 'string' && layerKey.length > 0) return layerKey === t.layerId;
  return t.onlyLayer;
}

// ---------------------------------------------------------------------------
// Maps
// ---------------------------------------------------------------------------

function renameStyleHeightField(style: unknown, t: FieldRenameTarget, tally: Tally, depth = 0): void {
  if (depth > MAX_DEPTH || !isRecord(style)) return;
  for (const [k, v] of Object.entries(style)) {
    if (k === 'heightField') renameString(style, k, t, tally, 'extrusion heights');
    else if (isRecord(v)) renameStyleHeightField(v, t, tally, depth + 1);
  }
}

function renameRenderer(renderer: unknown, t: FieldRenameTarget, tally: Tally): void {
  if (!isRecord(renderer)) return;
  renameString(renderer, 'field', t, tally, 'symbology');
}

function rewriteMap(data: Json, t: FieldRenameTarget, tally: Tally): void {
  const layers = data.layers;
  if (!Array.isArray(layers)) return;
  for (const layer of layers) {
    if (!isRecord(layer)) continue;
    const source = layer.source;
    if (!isRecord(source) || source.kind !== 'data-layer') continue;

    // This layer reads the renamed layer: everything on it that names a field.
    if (pointsAtLayer(source.itemId, source.layerKey, t)) {
      renameRenderer(layer.renderer, t, tally);
      if (Array.isArray(layer.scaledSymbology)) {
        for (const cls of layer.scaledSymbology) {
          if (isRecord(cls)) renameRenderer(cls.renderer, t, tally);
        }
      }
      renameStyleHeightField(layer.style, t, tally);
      renameFilter(layer.filter, t, tally, 'layer filters');
      if (isRecord(layer.timeFilter)) renameString(layer.timeFilter, 'field', t, tally, 'time filters');
      if (isRecord(layer.popup)) {
        renameStringList(layer.popup, 'fields', t, tally, 'popup fields');
        renameTemplateKey(layer.popup, 'titleTemplate', t, tally, 'popup titles');
        renameTemplateKey(layer.popup, 'bodyTemplate', t, tally, 'popup text');
        if (isRecord(layer.popup.panel)) renamePanel(layer.popup.panel, t, tally);
      }
      if (isRecord(layer.labels)) renameTemplateKey(layer.labels, 'template', t, tally, 'labels');
      if (isRecord(layer.search)) {
        renameStringList(layer.search, 'fields', t, tally, 'search fields');
        renameTemplateKey(layer.search, 'labelTemplate', t, tally, 'search results');
      }
      if (Array.isArray(layer.expressions)) {
        for (const e of layer.expressions) {
          if (isRecord(e) && typeof e.expression === 'string') {
            const next = renameInExpression(e.expression, t.from, t.to);
            if (next !== e.expression) {
              e.expression = next;
              tally.add('expression fields');
            }
          }
        }
      }
      if (isRecord(source.via)) renameString(source.via, 'myField', t, tally, 'relates');
    }

    // Another layer relates to this one: the key on the parent side moves.
    const via = source.via;
    if (isRecord(via) && pointsAtLayer(via.parentItemId, via.parentLayerId, t)) {
      renameString(via, 'parentField', t, tally, 'relates');
      renameFilter(via.parentWhere, t, tally, 'relates');
    }
  }
}

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------

interface FormLink {
  itemId: string;
  layerKey?: string;
}

function walkQuestions(
  node: unknown,
  link: FormLink | null,
  t: FieldRenameTarget,
  tally: Tally,
  depth: number,
): void {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(node)) {
    for (const n of node) walkQuestions(n, link, t, tally, depth + 1);
    return;
  }
  if (!isRecord(node)) return;
  let here = link;
  // A form schema names the layer it writes to; every question inherits it.
  if (Array.isArray(node.questions) && typeof node.linkedLayerId === 'string') {
    here = {
      itemId: node.linkedLayerId,
      ...(typeof node.linkedLayerKey === 'string' ? { layerKey: node.linkedLayerKey } : {}),
    };
  }
  if (typeof node.id === 'string' && typeof node.type === 'string' && 'type' in node) {
    const bind = isRecord(node.bindTo) ? node.bindTo : null;
    // A question may write to a different layer item (a repeating group's
    // child table); otherwise it writes to the form's own layer.
    let target: FormLink | null = here;
    if (bind && typeof bind.layerItemId === 'string') {
      target = {
        itemId: bind.layerItemId,
        ...(typeof bind.layerKey === 'string'
          ? { layerKey: bind.layerKey }
          : here && here.itemId.toLowerCase() === bind.layerItemId.toLowerCase() && here.layerKey
            ? { layerKey: here.layerKey }
            : {}),
      };
    } else if (bind && typeof bind.layerKey === 'string' && here) {
      target = { itemId: here.itemId, layerKey: bind.layerKey };
    }
    if (target && pointsAtLayer(target.itemId, target.layerKey, t)) {
      if (bind && bind.column === t.from) {
        bind.column = t.to;
        tally.add('form questions');
      } else if (node.id === t.from && (!bind || typeof bind.column !== 'string')) {
        // The question id is the column when nothing else says so. The id
        // stays (expressions and saved answers use it); the binding is made
        // explicit.
        node.bindTo = { ...(bind ?? {}), column: t.to };
        tally.add('form questions');
      }
    }
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === 'bindTo') continue;
    if (v && typeof v === 'object') walkQuestions(v, here, t, tally, depth + 1);
  }
}

function rewriteForm(data: Json, t: FieldRenameTarget, tally: Tally): void {
  walkQuestions(data, null, t, tally, 0);
}

// ---------------------------------------------------------------------------
// Editor and viewer targets (also found in older app data)
// ---------------------------------------------------------------------------

function walkTargets(node: unknown, t: FieldRenameTarget, tally: Tally, depth: number): void {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(node)) {
    for (const n of node) walkTargets(n, t, tally, depth + 1);
    return;
  }
  if (!isRecord(node)) return;
  if (Array.isArray(node.targets)) {
    for (const target of node.targets) {
      if (!isRecord(target) || !pointsAtLayer(target.dataLayerId, target.layerKey, t)) continue;
      renameStringList(target, 'editableFields', t, tally, 'editable fields');
      if (Array.isArray(target.templates)) {
        for (const tpl of target.templates) {
          if (!isRecord(tpl) || !isRecord(tpl.presetAttributes)) continue;
          const preset = tpl.presetAttributes;
          if (Object.prototype.hasOwnProperty.call(preset, t.from)) {
            tpl.presetAttributes = Object.fromEntries(
              Object.entries(preset).map(([k, v]) => [k === t.from ? t.to : k, v]),
            );
            tally.add('feature templates');
          }
        }
      }
    }
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === 'object') walkTargets(v, t, tally, depth + 1);
  }
}

// ---------------------------------------------------------------------------
// Custom apps (dashboards and web apps built from widgets)
// ---------------------------------------------------------------------------

/** Widget config keys that hold one field name. */
const WIDGET_FIELD_KEYS: ReadonlySet<string> = new Set([
  'field',
  'valueField',
  'titleField',
  'subtitleField',
  'sortField',
  'detailBy',
  'groupField',
  'labelField',
  'categoryField',
  'timeField',
  'groupBy',
  'weightBy',
]);

/** Widget config keys that hold a list of field names. */
const WIDGET_FIELD_LIST_KEYS: ReadonlySet<string> = new Set([
  'fields',
  'columns',
  'hiddenFields',
  'visibleFields',
  'searchFields',
]);

function renameWidgetConfig(
  node: unknown,
  sourceIds: ReadonlySet<string>,
  t: FieldRenameTarget,
  tally: Tally,
  depth: number,
): void {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(node)) {
    for (const n of node) renameWidgetConfig(n, sourceIds, t, tally, depth + 1);
    return;
  }
  if (!isRecord(node)) return;
  // An object that names a different source reads a different layer.
  if (typeof node.sourceId === 'string' && !sourceIds.has(node.sourceId)) return;
  for (const [k, v] of Object.entries(node)) {
    if (WIDGET_FIELD_KEYS.has(k) && typeof v === 'string') {
      renameString(node, k, t, tally, 'widget fields');
    } else if (WIDGET_FIELD_LIST_KEYS.has(k) && Array.isArray(v)) {
      renameStringList(node, k, t, tally, 'widget fields');
      // WhatsHere style lists: [{ field: 'x' }, ...]
      for (const item of v) {
        if (isRecord(item)) renameWidgetConfig(item, sourceIds, t, tally, depth + 1);
      }
    } else if (/template/i.test(k) && typeof v === 'string') {
      renameTemplateKey(node, k, t, tally, 'widget text');
    } else if (k === 'selectionTarget') {
      // Names its own source, which may be a different one.
      if (isRecord(v) && typeof v.sourceId === 'string' && sourceIds.has(v.sourceId)) {
        renameString(v, 'field', t, tally, 'widget fields');
      }
    } else if (v && typeof v === 'object') {
      renameWidgetConfig(v, sourceIds, t, tally, depth + 1);
    }
  }
}

function rewriteCustomApp(app: Json, t: FieldRenameTarget, tally: Tally): void {
  const sources = Array.isArray(app.sources) ? app.sources : [];
  const legacyTargets = Array.isArray(app.targets) ? app.targets : [];
  const sourceIds = new Set<string>();
  const targetIndexes = new Set<number>();
  for (const s of sources) {
    if (!isRecord(s) || typeof s.id !== 'string' || !isRecord(s.layer)) continue;
    if (pointsAtLayer(s.layer.dataLayerId, s.layer.layerKey, t)) sourceIds.add(s.id);
  }
  legacyTargets.forEach((target, i) => {
    if (isRecord(target) && pointsAtLayer(target.dataLayerId, target.layerKey, t)) targetIndexes.add(i);
  });
  if (sourceIds.size === 0 && targetIndexes.size === 0) return;

  for (const s of sources) {
    if (!isRecord(s) || typeof s.id !== 'string') continue;
    if (sourceIds.has(s.id)) {
      renameFilter(s.where, t, tally, 'source filters');
      if (isRecord(s.via)) renameString(s.via, 'myField', t, tally, 'source relates');
    }
    // A source relating to a renamed one through its parent key.
    if (isRecord(s.via) && typeof s.via.sourceId === 'string' && sourceIds.has(s.via.sourceId)) {
      renameString(s.via, 'parentField', t, tally, 'source relates');
    }
  }

  const pages = Array.isArray(app.pages) ? app.pages : [];
  for (const page of pages) {
    if (!isRecord(page) || !Array.isArray(page.widgets)) continue;
    const stack: unknown[] = [...page.widgets];
    while (stack.length > 0) {
      const w = stack.pop();
      if (!isRecord(w)) continue;
      const cfg = w.config;
      if (isRecord(cfg)) {
        const bySource = typeof cfg.sourceId === 'string' && sourceIds.has(cfg.sourceId);
        const byIndex = typeof cfg.targetIndex === 'number' && targetIndexes.has(cfg.targetIndex);
        if (bySource || byIndex) renameWidgetConfig(cfg, sourceIds, t, tally, 0);
        // A widget that filters another source when clicked.
        if (isRecord(cfg.selectionTarget) && !bySource && !byIndex) {
          const sel = cfg.selectionTarget;
          if (typeof sel.sourceId === 'string' && sourceIds.has(sel.sourceId)) {
            renameString(sel, 'field', t, tally, 'widget fields');
          }
        }
        // Containers nest widgets.
        for (const key of ['children', 'widgets']) {
          const kids = (cfg as Json)[key];
          if (Array.isArray(kids)) stack.push(...kids);
        }
      }
      if (Array.isArray(w.children)) stack.push(...w.children);
    }
  }
}

function findCustomApps(node: unknown, out: Json[], depth: number): void {
  if (depth > 8 || !isRecord(node)) return;
  if (Array.isArray(node.pages)) {
    out.push(node);
    return;
  }
  for (const v of Object.values(node)) findCustomApps(v, out, depth + 1);
}

// ---------------------------------------------------------------------------
// Geocoders
// ---------------------------------------------------------------------------

function rewriteGeocoder(data: Json, t: FieldRenameTarget, tally: Tally): void {
  if (!pointsAtLayer(data.sourceLayerId, data.sourceSublayerId, t)) return;
  if (Array.isArray(data.searchFields)) {
    for (const f of data.searchFields) {
      if (isRecord(f)) renameString(f, 'name', t, tally, 'search fields');
    }
  }
  renameStringList(data, 'resultFields', t, tally, 'result fields');
  if (typeof data.labelTemplate === 'string') {
    const next = renameInBraces(data.labelTemplate, t.from, t.to);
    if (next !== data.labelTemplate) {
      data.labelTemplate = next;
      tally.add('result labels');
    }
  }
}

// ---------------------------------------------------------------------------
// Derived layers and report templates
// ---------------------------------------------------------------------------

/**
 * Walks a derived layer's steps in order. While `renaming` holds, the old
 * name in a step means the source column and follows the rename. A step
 * that defines the old name afresh (recalculating a field in place) ends
 * `renaming` but not `live`: the source column still flows through, under
 * the new name. A step that defines the NEW name, or drops attributes,
 * ends both. Returns the output columns that changed name.
 */
function rewriteDerivedLayer(
  data: Json,
  t: FieldRenameTarget,
  tally: Tally,
): Array<{ from: string; to: string }> {
  const source = data.source;
  const pipeline = Array.isArray(data.pipeline) ? data.pipeline : [];
  let live = isRecord(source) && pointsAtLayer(source.itemId, source.layerKey, t);
  let renaming = live;
  const extra: Array<{ from: string; to: string }> = [];
  const expr = (params: Json) => {
    if (typeof params.expression !== 'string') return;
    const next = renameInExpression(params.expression, t.from, t.to);
    if (next !== params.expression) {
      params.expression = next;
      tally.add('derived layer steps');
    }
  };
  // A step that writes a column of this name: returns whether it was the old or the new one.
  const defines = (name: unknown) => {
    if (name === t.from) renaming = false;
    else if (name === t.to) {
      renaming = false;
      live = false;
    }
  };
  for (const step of pipeline) {
    if (!isRecord(step) || !isRecord(step.params)) continue;
    const params = step.params;
    // A join keeps columns of ANOTHER layer; those follow only when that
    // layer is the renamed one, and the joined copy is named with a prefix.
    if (
      step.tool === 'spatial-join' &&
      isRecord(params.otherSource) &&
      pointsAtLayer(params.otherSource.itemId, params.otherSource.layerKey, t)
    ) {
      if (Array.isArray(params.attrsToKeep) && params.attrsToKeep.includes(t.from)) {
        const prefix =
          typeof params.attrPrefix === 'string' && params.attrPrefix.length > 0
            ? params.attrPrefix
            : 'joined_';
        extra.push({ from: `${prefix}${t.from}`, to: `${prefix}${t.to}` });
      }
      renameStringList(params, 'attrsToKeep', t, tally, 'derived layer steps');
    }
    if (!live) continue;
    switch (step.tool) {
      case 'buffer':
      case 'top-n':
      case 'contour':
        if (renaming) renameString(params, 'field', t, tally, 'derived layer steps');
        break;
      case 'filter':
        if (renaming) expr(params);
        break;
      case 'calculate-field':
        if (renaming) expr(params);
        defines(params.outputName);
        break;
      case 'calculate-geometry':
        defines(params.fieldName);
        break;
      case 'aggregate': {
        const groupBy = Array.isArray(params.groupBy) ? params.groupBy : [];
        const keeps = renaming && groupBy.includes(t.from);
        if (renaming) {
          renameStringList(params, 'groupBy', t, tally, 'derived layer steps');
          if (Array.isArray(params.aggs)) {
            for (const a of params.aggs) {
              if (isRecord(a)) renameString(a, 'field', t, tally, 'derived layer steps');
            }
          }
        }
        // An aggregate keeps only its group-by columns and its outputs.
        const outputs = Array.isArray(params.aggs)
          ? params.aggs.map((a) => (isRecord(a) ? a.outputName : undefined))
          : [];
        live = live && keeps && !outputs.includes(t.to);
        renaming = live && !outputs.includes(t.from);
        break;
      }
      case 'dissolve':
        // Drops every attribute.
        live = false;
        renaming = false;
        break;
      default:
        break;
    }
  }
  return [...(live ? [{ from: t.from, to: t.to }] : []), ...extra];
}

function rewriteReportTemplate(data: Json, t: FieldRenameTarget, tally: Tally): void {
  const sources = Array.isArray(data.sources) ? data.sources : [];
  if (!sources.some((s) => isRecord(s) && pointsAtLayer(s.itemId, s.layerKey, t))) return;
  if (typeof data.body !== 'string') return;
  const next = renameInExpression(data.body, t.from, t.to);
  if (next !== data.body) {
    data.body = next;
    tally.add('report text');
  }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** Item types this module rewrites. */
export const REWRITTEN_TYPES: ReadonlySet<string> = new Set([
  'map',
  'form',
  'editor',
  'web_app',
  'dashboard',
  'geocoding_service',
  'derived_layer',
  'report_template',
]);

/**
 * The item data after a field rename, for one item that refers to the
 * layer. Types that carry field names this module does not follow are
 * left alone (see `mentionsOldName`).
 */
export function rewriteFieldReferences(
  item: { type: string; data: unknown },
  target: FieldRenameTarget,
): FieldRenameOutcome {
  if (!REWRITTEN_TYPES.has(item.type) || !isRecord(item.data)) {
    return { data: item.data, changes: [], changed: false };
  }
  const data = clone(item.data);
  const tally = new Tally();
  let carryOn: Array<{ from: string; to: string }> | undefined;
  switch (item.type) {
    case 'derived_layer':
      carryOn = rewriteDerivedLayer(data, target, tally);
      break;
    case 'report_template':
      rewriteReportTemplate(data, target, tally);
      break;
    case 'map':
      rewriteMap(data, target, tally);
      break;
    case 'form':
      rewriteForm(data, target, tally);
      break;
    case 'editor':
      walkTargets(data, target, tally, 0);
      break;
    case 'geocoding_service':
      rewriteGeocoder(data, target, tally);
      break;
    case 'web_app':
    case 'dashboard': {
      walkTargets(data, target, tally, 0);
      const apps: Json[] = [];
      findCustomApps(data, apps, 0);
      for (const app of apps) rewriteCustomApp(app, target, tally);
      break;
    }
  }
  const through = carryOn === undefined ? {} : { carryOn };
  if (tally.total === 0) return { data: item.data, changes: [], changed: false, ...through };
  return { data, changes: tally.notes(), changed: true, ...through };
}

/**
 * For an item this module cannot follow (a derived layer's steps, a
 * print or report template, a tool): does its saved data still use the old
 * name as a value or in a `{{name}}` template? A hit means the author
 * should look, since a plain name can also be something unrelated.
 */
export function mentionsOldName(data: unknown, name: string): boolean {
  const stack: Array<{ v: unknown; d: number }> = [{ v: data, d: 0 }];
  while (stack.length > 0) {
    const { v, d } = stack.pop()!;
    if (d > MAX_DEPTH) continue;
    if (typeof v === 'string') {
      if (v === name || templateMentions(v, name)) return true;
    } else if (Array.isArray(v)) {
      for (const x of v) stack.push({ v: x, d: d + 1 });
    } else if (isRecord(v)) {
      for (const [k, x] of Object.entries(v)) {
        if (k === name) return true;
        stack.push({ v: x, d: d + 1 });
      }
    }
  }
  return false;
}
