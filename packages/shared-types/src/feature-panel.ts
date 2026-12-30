// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The feature panel: the richer view of one tapped feature (a header, up to
 * three key facts, tabs, and a line saying where the data came from).
 *
 * This file holds the settings an owner saves and ONE pure function that
 * turns (settings, field schema, one feature's properties) into a plain
 * description of what to show. The web portal, the Android app and the
 * iPhone app each draw that description, so the three cannot drift apart.
 * Shared example cases live in `fixtures/feature-panel/`.
 *
 * Rules the function holds to:
 *   - The date shown with a source is the date the owner typed (or a date
 *     field the owner named). A last-edit time is never shown as the source
 *     date; it comes back as its own `edited` value.
 *   - A layer imported from a file, with no source set, shows
 *     "Imported from <file>, <day>" (kind `imported`), never "Data as of".
 *   - Nothing is invented: no source and nothing imported means `source` is
 *     null and the panel shows no source line.
 *   - Empty values are left out, and so is any tab left with nothing in it.
 *
 * Related records and attachments are not here: they are loaded by each app
 * and drawn as extra tabs after the ones this returns.
 */
import type { FeatureField } from './data-layer';
import type { MapLayerPopup } from './map';
import { formatFieldNumber, formatNumberValue } from './number-format';
import type { NumberFormat } from './custom-app';

/** The most key facts a panel shows. */
export const PANEL_MAX_KEY_FACTS = 3;
/** The most tabs an owner can add. */
export const PANEL_MAX_TABS = 4;
/** Fields the Overview tab shows before "Show all N fields". */
export const PANEL_OVERVIEW_PREVIEW = 8;
/** A value longer than this is shown clamped to two lines with "More". */
export const PANEL_LONG_VALUE_CHARS = 90;

/**
 * Whether a layer created from now on starts on the panel layout. Layers
 * that already exist are never switched: they keep their saved popup (and
 * layers with no popup block keep today's "all fields" popup). This is the
 * one place to flip the default.
 */
export const NEW_LAYERS_START_ON_PANEL = true;

/** One key fact: a number or a short status, shown large. */
export interface PanelKeyFact {
  /** Field the value comes from. */
  field: string;
  /** Caption under the value. Empty uses the field's display name. */
  label?: string;
  /** Fixed decimals. Unset follows the field's own display setting. */
  decimals?: number;
  /** Thousands separators. Unset follows the field, then off (so a year stays 1987). */
  grouping?: boolean;
  /** Shorten large numbers (80,200,000 becomes 80.2M); the full value opens on tap. */
  compact?: boolean;
  /** Shown before / after a number ("$", " ac"). */
  prefix?: string;
  suffix?: string;
}

/** One tab of fields. */
export interface PanelTab {
  /** Stable id, used by the apps to remember the open tab. */
  id: string;
  label: string;
  fields: string[];
}

/**
 * Where the data came from.
 *   - `typed`: the owner typed `text` and, optionally, `asOf` ("2026-10" or "2026-10-12").
 *   - `fields`: each feature carries its own, read from `textField` and `dateField`.
 *   - `none`: show no source line, even for an imported layer.
 * A panel with no `source` shows the import line when the layer has one.
 */
export interface PanelSource {
  mode: 'typed' | 'fields' | 'none';
  text?: string;
  asOf?: string;
  textField?: string;
  dateField?: string;
}

/**
 * Which attachment photo fills the header. `first` is the oldest, so the header does not change when crews
 * add photos (a reference picture of the asset); `newest` shows the latest (current condition); `none` leaves
 * the header image out.
 */
export type PanelHeaderPhoto = 'first' | 'newest' | 'none';

/** What a panel with no `headerPhoto` set uses. */
export const DEFAULT_PANEL_HEADER_PHOTO: PanelHeaderPhoto = 'first';

export interface PopupPanelConfig {
  /** Which photo fills the header. Unset means DEFAULT_PANEL_HEADER_PHOTO. */
  headerPhoto?: PanelHeaderPhoto;
  /** Second line under the title, `{{field}}` placeholders. */
  subtitleTemplate?: string;
  keyFacts: PanelKeyFact[];
  /** Empty means one automatic Overview tab holding every field. */
  tabs: PanelTab[];
  source?: PanelSource;
}

/** The popup a layer created now starts with. */
export function defaultPopupForNewLayer(): MapLayerPopup {
  if (!NEW_LAYERS_START_ON_PANEL) {
    return { enabled: true, mode: 'all', fields: [], titleTemplate: '', bodyTemplate: '' };
  }
  return {
    enabled: true,
    mode: 'panel',
    fields: [],
    titleTemplate: '',
    bodyTemplate: '',
    panel: { keyFacts: [], tabs: [] },
  };
}

/** Every field name a panel reads, for the tile-side hover preview. */
export function panelFieldRefs(popup: Pick<MapLayerPopup, 'titleTemplate' | 'panel'>): string[] {
  const out = new Set<string>();
  const add = (s?: string): void => {
    if (s) out.add(s);
  };
  for (const n of templateRefs(popup.titleTemplate)) out.add(n);
  const p = popup.panel;
  if (!p) return [...out];
  for (const n of templateRefs(p.subtitleTemplate)) out.add(n);
  for (const f of p.keyFacts ?? []) add(f?.field);
  return [...out];
}

function templateRefs(t: string | undefined): string[] {
  if (!t) return [];
  const out: string[] = [];
  for (const m of t.matchAll(/\{\{\s*([^}|\s]+)\s*(?:\|[^}]*)?\}\}/g)) out.push(m[1]!);
  return out;
}

/* ---------- what the function returns ---------- */

export interface PanelKeyFactModel {
  label: string;
  /** What shows in the tile. */
  value: string;
  /** The unshortened value, shown on tap. Equal to `value` when not shortened. */
  full: string;
}

export interface PanelRow {
  key: string;
  label: string;
  value: string;
  /** Longer than PANEL_LONG_VALUE_CHARS: clamp to two lines with "More". */
  long: boolean;
}

export interface PanelTabModel {
  id: string;
  label: string;
  rows: PanelRow[];
  /** The Overview of an unconfigured panel: show the first `previewCount`, then "Show all N fields". */
  previewCount: number | null;
}

export interface PanelSourceModel {
  /** `source`: written by the owner or read from the feature. `imported`: the file the layer was loaded from. */
  kind: 'source' | 'imported';
  /** Source name, or the import file name. May be empty when only a date is known (kind `source`). */
  text: string;
  /** The date, formatted. Null when none is known. */
  date: string | null;
}

export interface PanelModel {
  title: string;
  subtitle: string | null;
  keyFacts: PanelKeyFactModel[];
  tabs: PanelTabModel[];
  /** Which attachment photo the app puts in the header; attachments are loaded by each app, not here. */
  headerPhoto: PanelHeaderPhoto;
  /** False when there is one tab or none: draw no tab bar. */
  showTabBar: boolean;
  source: PanelSourceModel | null;
  /**
   * The last edit, kept apart from the source. `created` when the record has only ever been created (no later
   * edit), so an app never calls a creation time "last edited".
   */
  edited: { kind: 'edited' | 'created'; at: string; by: string | null } | null;
}

export interface BuildPanelInput {
  popup: Pick<MapLayerPopup, 'titleTemplate' | 'panel'>;
  /** The layer's field schema. May be empty; fields are then read off the properties. */
  fields: FeatureField[];
  props: Record<string, unknown>;
  layerTitle: string;
  /** Where the layer was loaded from, when it was (`DataLayerSource`). */
  imported?: { fileName?: string; importedAt?: string } | null;
  locale?: string;
  /** IANA zone for times of day; unset uses the viewer's own. */
  timeZone?: string;
  /** Turns a user id into a name. Without it, who edited is left out rather than shown as an id. */
  userName?: (id: string) => string | undefined;
}

/* ---------- the function ---------- */

export function buildPanelModel(input: BuildPanelInput): PanelModel {
  const locale = input.locale ?? 'en';
  const props = input.props ?? {};
  const byName = new Map(input.fields.map((f) => [f.name, f] as const));
  const panel: PopupPanelConfig = input.popup.panel ?? { keyFacts: [], tabs: [] };
  const fmt = (key: string, v: unknown): string => formatValue(byName.get(key), v, locale, input.timeZone);
  const labelOf = (key: string): string => byName.get(key)?.label?.trim() || key;

  const title =
    interpolate(input.popup.titleTemplate, props, fmt).trim() ||
    firstText(input.fields, props, fmt) ||
    input.layerTitle;
  const subtitle = interpolate(panel.subtitleTemplate, props, fmt).trim() || null;

  const keyFacts: PanelKeyFactModel[] = [];
  for (const k of panel.keyFacts ?? []) {
    if (keyFacts.length >= PANEL_MAX_KEY_FACTS) break;
    if (!k || typeof k.field !== 'string') continue;
    const raw = props[k.field];
    if (isEmpty(raw)) continue;
    const f = byName.get(k.field);
    const label = k.label?.trim() || labelOf(k.field);
    const n = asNumber(raw);
    if (n !== null && (f?.type === 'number' || f === undefined)) {
      const nf = (compact: boolean): NumberFormat => {
        const o: NumberFormat = { grouping: k.grouping ?? f?.display?.grouping ?? false, compact };
        const d = k.decimals ?? f?.display?.decimals;
        if (d !== undefined) o.decimals = d;
        if (k.prefix) o.prefix = k.prefix;
        if (k.suffix) o.suffix = k.suffix;
        return o;
      };
      const full = formatNumberValue(n, nf(false), locale);
      keyFacts.push({ label, value: k.compact ? formatNumberValue(n, nf(true), locale) : full, full });
    } else {
      const v = fmt(k.field, raw);
      if (v) keyFacts.push({ label, value: v, full: v });
    }
  }

  const rowsFor = (keys: string[]): PanelRow[] => {
    const rows: PanelRow[] = [];
    for (const key of keys) {
      const raw = props[key];
      if (isEmpty(raw)) continue;
      const value = fmt(key, raw);
      if (!value) continue;
      rows.push({ key, label: labelOf(key), value, long: value.length > PANEL_LONG_VALUE_CHARS });
    }
    return rows;
  };

  let tabs: PanelTabModel[];
  const owned = (panel.tabs ?? []).slice(0, PANEL_MAX_TABS);
  if (owned.length === 0) {
    const keys = input.fields.length
      ? input.fields.map((f) => f.name)
      : Object.keys(props).sort();
    // Fields the schema lacks (a property the tile carries) follow the declared ones.
    const extra = Object.keys(props).filter((k) => !byName.has(k)).sort();
    const all = [...keys, ...(input.fields.length ? extra : [])].filter((k) => !k.startsWith('_'));
    const rows = rowsFor(all);
    tabs = rows.length
      ? [{ id: 'overview', label: 'Overview', rows, previewCount: rows.length > PANEL_OVERVIEW_PREVIEW ? PANEL_OVERVIEW_PREVIEW : null }]
      : [];
  } else {
    tabs = owned
      .map((t) => ({ id: t.id, label: t.label, rows: rowsFor(t.fields ?? []), previewCount: null }))
      .filter((t) => t.rows.length > 0);
  }

  return {
    title,
    subtitle,
    keyFacts,
    tabs,
    headerPhoto: panel.headerPhoto && ['first', 'newest', 'none'].includes(panel.headerPhoto) ? panel.headerPhoto : DEFAULT_PANEL_HEADER_PHOTO,
    showTabBar: tabs.length > 1,
    source: sourceModel(panel.source, props, input.imported, locale, fmt),
    edited: editedModel(props, locale, input.timeZone, input.userName),
  };
}

/* ---------- source, edited ---------- */

function sourceModel(
  cfg: PopupPanelConfig['source'],
  props: Record<string, unknown>,
  imported: BuildPanelInput['imported'],
  locale: string,
  fmt: (k: string, v: unknown) => string,
): PanelSourceModel | null {
  if (cfg?.mode === 'none') return null;
  if (cfg?.mode === 'typed') {
    const text = (cfg.text ?? '').trim();
    const date = formatLooseDate(cfg.asOf, locale);
    return text || date ? { kind: 'source', text, date } : null;
  }
  if (cfg?.mode === 'fields') {
    const rawText = cfg.textField ? props[cfg.textField] : undefined;
    const text = isEmpty(rawText) ? '' : fmt(cfg.textField!, rawText).trim();
    const rawDate = cfg.dateField ? props[cfg.dateField] : undefined;
    const date = isEmpty(rawDate) ? null : formatLooseDate(String(rawDate), locale);
    return text || date ? { kind: 'source', text, date } : null;
  }
  // Nothing set: say where an imported layer came from, as an import.
  if (imported && (imported.fileName || imported.importedAt)) {
    const date = formatLooseDate(imported.importedAt, locale);
    return { kind: 'imported', text: imported.fileName?.trim() || '', date };
  }
  return null;
}

function editedModel(
  props: Record<string, unknown>,
  locale: string,
  timeZone: string | undefined,
  userName: BuildPanelInput['userName'],
): PanelModel['edited'] {
  const editedAt = props['_edited_at'];
  const createdAt = props['_created_at'];
  // An edit stamp equal to the creation stamp means nobody has edited it since.
  const edited = !isEmpty(editedAt) && !(editedAt === createdAt && props['_edited_by'] === props['_created_by']);
  const at = edited ? editedAt : !isEmpty(createdAt) ? createdAt : isEmpty(editedAt) ? null : editedAt;
  if (at === null) return null;
  const text = formatLooseDate(String(at), locale, timeZone);
  if (!text) return null;
  const id = edited ? props['_edited_by'] : props['_created_by'];
  const by = typeof id === 'string' && id && userName ? (userName(id) ?? null) : null;
  return { kind: edited ? 'edited' : 'created', at: text, by };
}

/* ---------- formatting helpers ---------- */

function isEmpty(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && /^[-+]?\d*\.?\d+(e[-+]?\d+)?$/i.test(v.trim())) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** A value as the person reads it: pick-list label, formatted number or date, yes/no, else text. */
function formatValue(f: FeatureField | undefined, v: unknown, locale: string, timeZone?: string): string {
  if (isEmpty(v)) return '';
  if (f?.domain?.type === 'coded-value') {
    const hit = f.domain.values.find((c) => String(c.code) === String(v));
    if (hit) return hit.label;
  }
  if (Array.isArray(v)) return v.map((x) => String(x)).join(', ');
  const num = formatFieldNumber(v, f, locale);
  if (num !== null) return num;
  if (f?.type === 'boolean' || typeof v === 'boolean') {
    return v === true || v === 'true' ? 'Yes' : v === false || v === 'false' ? 'No' : String(v);
  }
  if (f?.type === 'date' && typeof v === 'string') return formatLooseDate(v, locale, timeZone) ?? v;
  return String(v);
}

function firstText(
  fields: FeatureField[],
  props: Record<string, unknown>,
  fmt: (k: string, v: unknown) => string,
): string {
  for (const f of fields) {
    if (f.type !== 'string' || f.name.startsWith('_')) continue;
    const v = props[f.name];
    if (!isEmpty(v)) return fmt(f.name, v).trim();
  }
  return '';
}

/** `{{field}}` placeholders, plain text out. A `| formatter` part is ignored; the apps escape the text themselves. */
function interpolate(
  template: string | undefined,
  props: Record<string, unknown>,
  fmt: (k: string, v: unknown) => string,
): string {
  if (!template) return '';
  return template.replace(/\{\{\s*([^}|\s]+)\s*(?:\|[^}]*)?\}\}/g, (_m, name: string) =>
    isEmpty(props[name]) ? '' : fmt(name, props[name]),
  );
}

/**
 * "2026-10" -> "Oct 2026"; "2026-10-12" -> "Oct 12, 2026"; a full time with an offset ->
 * the day in `timeZone` (or the viewer's own). Anything it cannot read is returned as typed,
 * so a free-form date the owner wrote is never lost. Null when empty.
 */
export function formatLooseDate(v: string | undefined, locale = 'en', timeZone?: string): string | null {
  const s = (v ?? '').trim();
  if (!s) return null;
  try {
    let m = /^(\d{4})-(\d{2})$/.exec(s);
    if (m) {
      return new Intl.DateTimeFormat(locale, { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(
        new Date(Date.UTC(+m[1]!, +m[2]! - 1, 1)),
      );
    }
    m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (m) {
      return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(
        new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)),
      );
    }
    // Midnight UTC is how a plain date is stored on some layers: show it as that day.
    if (/^\d{4}-\d{2}-\d{2}T00:00(:00(\.0+)?)?(Z|\+00:00)$/.test(s)) return formatLooseDate(s.slice(0, 10), locale);
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
      const d = new Date(s);
      if (!Number.isNaN(d.getTime())) {
        return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone }).format(d);
      }
    }
  } catch {
    /* fall through to the text as typed */
  }
  return s;
}
