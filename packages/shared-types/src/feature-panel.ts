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
 *   - Fields starting with an underscore (system columns such as _edited_by) are never shown, wherever the
 *     owner named them: key facts, tabs, templates and source fields all skip them.
 *   - When the layer's schema is given, properties the schema does not declare are never shown. Without a
 *     schema (the tile-side hover preview) the properties themselves are used.
 *   - The date shown with a source is the date the owner typed (or a date
 *     field the owner named). A last-edit time is never shown as the source
 *     date; it comes back as its own `edited` value.
 *   - A layer imported from a file, with no source set, shows
 *     "Imported from <file>, <day>" (kind `imported`), never "Data as of".
 *   - Nothing is invented: no source and nothing imported means `source` is
 *     null and the panel shows no source line.
 *   - Empty values are left out, and so is any tab left with nothing in it.
 *
 * Everything locale-dependent that could differ between runtimes is either defined here or handed back
 * structured for each app to format with its own locale:
 *   - Dates come back as `{ precision, value }` ("day" 2026-10-12, "month" 2026-10, or free "text"), never as
 *     finished English. A time of day with an offset becomes the calendar day in the required `timeZone`; one
 *     with no offset is read as UTC.
 *   - Numbers round half away from zero (2.5 gives 3, -2.5 gives -3). "Short" numbers are defined below (K, M, B,
 *     one decimal unless set, round half up, rescale at 999.95K), not left to each platform's compact format.
 *     A number with no decimals set prints the shortest digits that read back the same (0.1+0.2 prints
 *     0.30000000000000004). Separators come from the locale.
 *   - Yes/No come back as a `bool` row for the app to translate; the first tab's name is a key, not English.
 *
 * Related records and attachments are not here: they are loaded by each app
 * and drawn as extra tabs after the ones this returns.
 */
import type { FeatureField } from './data-layer';
import type { MapLayerPopup } from './map';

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
/** System columns (_created_by, _edited_at...) are never shown through the panel. */
export function isSystemField(name: string): boolean {
  return name.startsWith('_');
}

/**
 * Whether owners can pick the feature panel layout in the popup settings. Off until the web app, the Android
 * app and the iPhone app can all show the panel, so an owner never sets up a layout some viewers would not see.
 * A layer that already has the panel (set through the API) still shows its settings.
 */
export const FEATURE_PANEL_SETUP_VISIBLE = false;

/** New layers start on the panel. Tied to the setup switch so neither can go live before every app can show it. */
export const NEW_LAYERS_START_ON_PANEL: boolean = FEATURE_PANEL_SETUP_VISIBLE;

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
  for (const n of templateRefs(popup.titleTemplate)) if (!isSystemField(n)) out.add(n);
  const p = popup.panel;
  if (!p) return [...out];
  for (const n of templateRefs(p.subtitleTemplate)) if (!isSystemField(n)) out.add(n);
  for (const f of p.keyFacts ?? []) if (f?.field && !isSystemField(f.field)) add(f.field);
  return [...out];
}

function templateRefs(t: string | undefined): string[] {
  return parseTemplate(t).flatMap((seg) => (seg.ref === undefined ? [] : [seg.ref]));
}

/** A piece of a template: typed text, or a `{{field}}` placeholder (`ref` is the field name). */
interface TemplateSegment {
  text: string;
  ref?: string;
}

const isSpace = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';

/**
 * Splits a template into typed text and `{{field}}` placeholders. A placeholder is `{{`, a field name with no
 * spaces, braces or bars, an optional `| formatter` part, then `}}`. One linear pass, so no input can make it slow.
 */
function parseTemplate(t: string | undefined): TemplateSegment[] {
  const out: TemplateSegment[] = [];
  if (!t) return out;
  let lit = '';
  let i = 0;
  while (i < t.length) {
    if (t[i] === '{' && t[i + 1] === '{') {
      let j = i + 2;
      while (j < t.length && isSpace(t[j]!)) j++;
      const start = j;
      while (j < t.length && !isSpace(t[j]!) && t[j] !== '}' && t[j] !== '|' && t[j] !== '{') j++;
      const name = t.slice(start, j);
      while (j < t.length && isSpace(t[j]!)) j++;
      if (t[j] === '|') {
        while (j < t.length && t[j] !== '}' && t[j] !== '{') j++;
      }
      if (name !== '' && t[j] === '}' && t[j + 1] === '}') {
        if (lit) out.push({ text: lit });
        lit = '';
        out.push({ text: '', ref: name });
        i = j + 2;
        continue;
      }
    }
    lit += t[i];
    i++;
  }
  if (lit) out.push({ text: lit });
  return out;
}

/* ---------- what the function returns ---------- */

/** A date handed to the app to format: a day (2026-10-12), a month (2026-10) or free text as typed. */
export interface PanelDate {
  precision: 'day' | 'month' | 'text';
  value: string;
}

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
  /**
   * `text` and `number`: show `value` as it is (numbers are already formatted). `date`: `value` is a day
   * (YYYY-MM-DD) or month (YYYY-MM) for the app to format. `bool`: `value` is "true" or "false", for the app
   * to translate as Yes / No.
   */
  kind: 'text' | 'number' | 'date' | 'bool';
  value: string;
  /** Longer than PANEL_LONG_VALUE_CHARS: clamp to two lines with "More". */
  long: boolean;
}

export interface PanelTabModel {
  id: string;
  /** For an owner's tab, its name. For the automatic one, `overview`: the app translates it. */
  label: string;
  labelIsKey: boolean;
  rows: PanelRow[];
  /** The Overview of an unconfigured panel: show the first `previewCount`, then "Show all N fields". */
  previewCount: number | null;
}

export interface PanelSourceModel {
  /** `source`: written by the owner or read from the feature. `imported`: the file the layer was loaded from. */
  kind: 'source' | 'imported';
  /** Source name, or the import file name. May be empty when only a date is known (kind `source`). */
  text: string;
  date: PanelDate | null;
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
  edited: { kind: 'edited' | 'created'; at: PanelDate; by: string | null } | null;
}

export interface BuildPanelInput {
  popup: Pick<MapLayerPopup, 'titleTemplate' | 'panel'>;
  /** The layer's field schema. Empty means "no schema known": the properties themselves are used. */
  fields: FeatureField[];
  props: Record<string, unknown>;
  layerTitle: string;
  /** Where the layer was loaded from, when it was (`DataLayerSource`). */
  imported?: { fileName?: string; importedAt?: string } | null;
  /** Number separators. */
  locale?: string;
  /**
   * IANA zone used to turn a moment into a calendar day. REQUIRED, with no default: an app that forgets it must
   * fail to build, not show an evening record under the next day. The Kotlin and Swift versions must require it too.
   */
  timeZone: string;
  /** Turns a user id into a name. Without it, who edited is left out rather than shown as an id. */
  userName?: (id: string) => string | undefined;
}

/* ---------- the function ---------- */

export function buildPanelModel(input: BuildPanelInput): PanelModel {
  const locale = input.locale ?? 'en';
  const tz = input.timeZone;
  if (!tz) throw new Error('buildPanelModel needs a timeZone');
  const props = input.props ?? {};
  const byName = new Map(input.fields.map((f) => [f.name, f] as const));
  const hasSchema = input.fields.length > 0;
  const panel: PopupPanelConfig = input.popup.panel ?? { keyFacts: [], tabs: [] };
  // A field the panel may show: not a system column, and declared when there is a schema.
  const usable = (key: string): boolean => !isSystemField(key) && (!hasSchema || byName.has(key));
  const labelOf = (key: string): string => byName.get(key)?.label?.trim() || key;
  const valueOf = (key: string): Cell | null => {
    if (!usable(key)) return null;
    const raw = props[key];
    return isEmpty(raw) ? null : cell(byName.get(key), raw, locale, tz);
  };
  /** Text for a template: dates as ISO days and booleans as true / false, which need no translation. */
  const textOf = (key: string): string => valueOf(key)?.value ?? '';

  const title =
    interpolate(input.popup.titleTemplate, textOf).trim() ||
    firstText(input.fields, valueOf) ||
    input.layerTitle;
  const subtitle = interpolate(panel.subtitleTemplate, textOf).trim() || null;

  const keyFacts: PanelKeyFactModel[] = [];
  for (const k of panel.keyFacts ?? []) {
    if (keyFacts.length >= PANEL_MAX_KEY_FACTS) break;
    if (!k || typeof k.field !== 'string' || !usable(k.field)) continue;
    const raw = props[k.field];
    if (isEmpty(raw)) continue;
    const f = byName.get(k.field);
    const label = k.label?.trim() || labelOf(k.field);
    const n = asNumber(raw);
    if (n !== null && (f?.type === 'number' || f === undefined)) {
      const decimals = k.decimals ?? f?.display?.decimals;
      const grouping = k.grouping ?? f?.display?.grouping ?? false;
      const fmtOne = (compact: boolean): string =>
        `${k.prefix ?? ''}${compact ? formatCompact(n, decimals, grouping, locale) : formatPlain(n, decimals, grouping, locale)}${k.suffix ?? ''}`;
      const full = fmtOne(false);
      keyFacts.push({ label, value: k.compact ? fmtOne(true) : full, full });
    } else {
      const v = valueOf(k.field);
      if (v) keyFacts.push({ label, value: v.value, full: v.value });
    }
  }

  const rowsFor = (keys: string[]): PanelRow[] => {
    const rows: PanelRow[] = [];
    for (const key of keys) {
      const v = valueOf(key);
      if (!v || !v.value) continue;
      rows.push({ key, label: labelOf(key), kind: v.kind, value: v.value, long: v.value.length > PANEL_LONG_VALUE_CHARS });
    }
    return rows;
  };

  let tabs: PanelTabModel[];
  const owned = (panel.tabs ?? []).slice(0, PANEL_MAX_TABS);
  if (owned.length === 0) {
    const keys = hasSchema ? input.fields.map((f) => f.name) : Object.keys(props).sort();
    const rows = rowsFor(keys);
    tabs = rows.length
      ? [
          {
            id: 'overview',
            label: 'overview',
            labelIsKey: true,
            rows,
            previewCount: rows.length > PANEL_OVERVIEW_PREVIEW ? PANEL_OVERVIEW_PREVIEW : null,
          },
        ]
      : [];
  } else {
    tabs = owned
      .map((t) => ({ id: t.id, label: t.label, labelIsKey: false, rows: rowsFor(t.fields ?? []), previewCount: null }))
      .filter((t) => t.rows.length > 0);
  }

  return {
    title,
    subtitle,
    keyFacts,
    tabs,
    headerPhoto:
      panel.headerPhoto && ['first', 'newest', 'none'].includes(panel.headerPhoto)
        ? panel.headerPhoto
        : DEFAULT_PANEL_HEADER_PHOTO,
    showTabBar: tabs.length > 1,
    source: sourceModel(panel.source, usable, valueOf, input.imported, tz),
    edited: editedModel(props, tz, input.userName),
  };
}

/* ---------- source, edited ---------- */

function sourceModel(
  cfg: PopupPanelConfig['source'],
  usable: (k: string) => boolean,
  valueOf: (k: string) => Cell | null,
  imported: BuildPanelInput['imported'],
  tz: string,
): PanelSourceModel | null {
  if (cfg?.mode === 'none') return null;
  if (cfg?.mode === 'typed') {
    const text = (cfg.text ?? '').trim();
    const date = parseLooseDate(cfg.asOf, tz);
    return text || date ? { kind: 'source', text, date } : null;
  }
  if (cfg?.mode === 'fields') {
    const text = cfg.textField && usable(cfg.textField) ? (valueOf(cfg.textField)?.value ?? '').trim() : '';
    const d = cfg.dateField && usable(cfg.dateField) ? valueOf(cfg.dateField) : null;
    const date = d ? (d.kind === 'date' ? { precision: dayOrMonth(d.value), value: d.value } : parseLooseDate(d.value, tz)) : null;
    return text || date ? { kind: 'source', text, date } : null;
  }
  // Nothing set: say where an imported layer came from, as an import.
  if (imported && (imported.fileName || imported.importedAt)) {
    return { kind: 'imported', text: imported.fileName?.trim() || '', date: parseLooseDate(imported.importedAt, tz) };
  }
  return null;
}

function dayOrMonth(v: string): 'day' | 'month' {
  return /^\d{4}-\d{2}$/.test(v) ? 'month' : 'day';
}

function editedModel(
  props: Record<string, unknown>,
  tz: string,
  userName: BuildPanelInput['userName'],
): PanelModel['edited'] {
  const editedAt = props['_edited_at'];
  const createdAt = props['_created_at'];
  // An edit stamp equal to the creation stamp means nobody has edited it since.
  const edited = !isEmpty(editedAt) && !(editedAt === createdAt && props['_edited_by'] === props['_created_by']);
  const at = edited ? editedAt : !isEmpty(createdAt) ? createdAt : isEmpty(editedAt) ? null : editedAt;
  if (at === null) return null;
  const date = parseLooseDate(String(at), tz);
  if (!date) return null;
  const id = edited ? props['_edited_by'] : props['_created_by'];
  const by = typeof id === 'string' && id && userName ? (userName(id) ?? null) : null;
  return { kind: edited ? 'edited' : 'created', at: date, by };
}

/* ---------- values ---------- */

interface Cell {
  kind: PanelRow['kind'];
  value: string;
}

function isEmpty(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && /^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?$/i.test(v.trim())) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** One value as a cell: pick-list label, formatted number, date or bool kind, else text. */
function cell(f: FeatureField | undefined, v: unknown, locale: string, tz: string): Cell {
  if (f?.domain?.type === 'coded-value') {
    const hit = f.domain.values.find((c) => String(c.code) === String(v));
    if (hit) return { kind: 'text', value: hit.label };
  }
  if (Array.isArray(v)) return { kind: 'text', value: v.map((x) => String(x)).join(', ') };
  if (f?.type === 'number') {
    const n = asNumber(v);
    if (n !== null) {
      const d = f.display;
      return { kind: 'number', value: formatPlain(n, d?.decimals, d?.grouping === true, locale) };
    }
  }
  if (f?.type === 'boolean' || typeof v === 'boolean') {
    if (v === true || v === 'true') return { kind: 'bool', value: 'true' };
    if (v === false || v === 'false') return { kind: 'bool', value: 'false' };
  }
  if (f?.type === 'date' && typeof v === 'string') {
    const d = parseLooseDate(v, tz);
    if (d && d.precision !== 'text') return { kind: 'date', value: d.value };
  }
  return { kind: 'text', value: String(v) };
}

function firstText(fields: FeatureField[], valueOf: (k: string) => Cell | null): string {
  for (const f of fields) {
    if (f.type !== 'string' || isSystemField(f.name)) continue;
    const v = valueOf(f.name);
    if (v) return v.value.trim();
  }
  return '';
}

/** Characters that only join one part of a line to the next ("A · B", "A - B", "A, B"). */
const JOINERS = new Set([' ', '\t', '\n', '\r', '\u00a0', '\u00b7', '\u2022', '|', '/', ',', ';', '-', '\u2013', '\u2014', ':']);

function stripLeadingJoiners(s: string): string {
  let i = 0;
  while (i < s.length && JOINERS.has(s[i]!)) i++;
  return s.slice(i);
}

function stripTrailingJoiners(s: string): string {
  let i = s.length;
  while (i > 0 && JOINERS.has(s[i - 1]!)) i--;
  return s.slice(0, i);
}

/**
 * `{{field}}` placeholders, plain text out. A `| formatter` part is ignored; the apps escape the text themselves.
 * When a field comes out empty, the joining characters next to it go too, so "{{owner}} · Parcel {{id}}" with no
 * owner reads "Parcel 12", not "· Parcel 12". A typed label before the empty field ("Owner: {{owner}} - Parcel")
 * keeps its separator, so the label can't end up next to the wrong value. Other typed text is kept as typed.
 * The phone apps copy this rule step by step, so change it only with the shared cases beside it.
 */
function interpolate(template: string | undefined, textOf: (k: string) => string): string {
  const segs = parseTemplate(template).map((seg) => ({
    text: seg.ref === undefined ? seg.text : textOf(seg.ref),
    isRef: seg.ref !== undefined,
  }));
  // Whether any text follows each segment, worked out once from the right.
  const after: boolean[] = new Array(segs.length).fill(false);
  let seen = false;
  for (let k = segs.length - 1; k >= 0; k--) {
    after[k] = seen;
    if (segs[k]!.text.trim() !== '') seen = true;
  }
  const isEmpty = (x: { text: string }): boolean => x.text.trim() === '';
  const joinerOnly = (x: { text: string }): boolean => stripLeadingJoiners(x.text) === '';
  // Rule 1: an empty field with text after it takes the joiner that follows it, unless a typed label
  // leads the part. Walk left past empty fields and joiner-only text: reaching the start, or a filled
  // field after crossing a joiner, means the joiner is spare; reaching typed words means keep it.
  // One pass, keeping what the walk to the left would have found: what the part so far starts with
  // ('start', a 'filled' field, or typed 'letters') and whether a joiner sits between that and here.
  let lead: 'start' | 'filled' | 'letters' = 'start';
  let crossed = false;
  for (let k = 0; k < segs.length; k++) {
    const seg = segs[k]!;
    if (!seg.isRef) {
      if (joinerOnly(seg)) {
        if (seg.text !== '') crossed = true;
      } else {
        lead = 'letters';
      }
      continue;
    }
    if (!isEmpty(seg)) {
      lead = 'filled';
      crossed = false;
      continue;
    }
    const next = segs[k + 1];
    if (!after[k] || !next || next.isRef) continue;
    if (lead === 'start' || (lead === 'filled' && crossed)) next.text = stripLeadingJoiners(next.text);
  }
  // Rule 2: when only empty fields and joiners come after the last filled field or typed words,
  // the joiners left at the end have nothing to join.
  let sawEmptyField = false;
  let tail = segs.length;
  while (tail > 0) {
    const x = segs[tail - 1]!;
    if (x.isRef ? isEmpty(x) : joinerOnly(x)) {
      if (x.isRef) sawEmptyField = true;
      tail--;
    } else break;
  }
  if (sawEmptyField) {
    const lastKept = segs[tail - 1];
    if (lastKept && !lastKept.isRef) lastKept.text = stripTrailingJoiners(lastKept.text);
    for (let m = tail; m < segs.length; m++) if (!segs[m]!.isRef) segs[m]!.text = '';
  }
  return segs.map((x) => x.text).join('');
}

/* ---------- numbers ---------- */

type NumOpts = Intl.NumberFormatOptions & { roundingMode?: string };

function nf(locale: string, o: NumOpts): Intl.NumberFormat {
  try {
    return new Intl.NumberFormat(locale, o);
  } catch {
    return new Intl.NumberFormat('en', o);
  }
}

function clampD(d: number): number {
  return Math.min(20, Math.max(0, Math.floor(d)));
}

/** Round half away from zero to `d` places, on the decimal text so 1.005 and 0.125 behave. */
export function roundHalfAway(n: number, d: number): number {
  const sign = n < 0 ? -1 : 1;
  const a = Math.abs(n);
  const r = Number(`${Math.round(Number(`${a}e${d}`))}e-${d}`);
  return Number.isFinite(r) ? sign * r : n;
}

/**
 * A number with the owner's decimals (or the shortest digits that read back the same), grouping on or off, and
 * the locale's separators. Rounds half away from zero.
 */
function formatPlain(n: number, decimals: number | undefined, grouping: boolean, locale: string): string {
  const o: NumOpts = { useGrouping: grouping, roundingMode: 'halfExpand' };
  if (decimals !== undefined && Number.isFinite(decimals)) {
    const d = clampD(decimals);
    o.minimumFractionDigits = d;
    o.maximumFractionDigits = d;
    return nf(locale, o).format(roundHalfAway(n, d) + 0);
  }
  o.maximumFractionDigits = 20;
  return nf(locale, o).format(n);
}

/**
 * The short form: K (thousands), M, B, then the number divided down and rounded half up to `decimals` places
 * (one when unset, trailing zeros dropped). 999,950 reads 1M, not 1,000K. Under 1,000 it is the plain number.
 * The letters are not translated.
 */
function formatCompact(n: number, decimals: number | undefined, grouping: boolean, locale: string): string {
  const d = decimals !== undefined && Number.isFinite(decimals) ? clampD(decimals) : 1;
  const units: Array<[number, string]> = [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ];
  const a = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  let idx = units.findIndex(([u]) => a >= u);
  if (idx < 0) return formatPlain(n, decimals === undefined ? undefined : d, grouping, locale);
  let scaled = roundHalfAway(a / units[idx]![0], d);
  if (scaled >= 1000 && idx > 0) {
    idx -= 1;
    scaled = roundHalfAway(a / units[idx]![0], d);
  }
  const body = nf(locale, { useGrouping: grouping, minimumFractionDigits: 0, maximumFractionDigits: d }).format(scaled);
  return `${sign}${body}${units[idx]![1]}`;
}

/* ---------- dates ---------- */

/**
 * "2026-10" is a month; "2026-10-12" a day; a time of day with an offset becomes the calendar day in `tz`; a time
 * of day with no offset is read as UTC (its date part). Anything else comes back as the text as typed. Null when empty.
 */
export function parseLooseDate(v: string | undefined, tz: string): PanelDate | null {
  const s = (v ?? '').trim();
  if (!s) return null;
  const ymd = (y: string, m: string, d: string): boolean => {
    const dt = new Date(Date.UTC(+y, +m - 1, +d));
    return dt.getUTCFullYear() === +y && dt.getUTCMonth() === +m - 1 && dt.getUTCDate() === +d;
  };
  let m = /^(\d{4})-(\d{2})$/.exec(s);
  if (m && +m[2]! >= 1 && +m[2]! <= 12) return { precision: 'month', value: s };
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m && ymd(m[1]!, m[2]!, m[3]!)) return { precision: 'day', value: s };
  m = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (m && ymd(m[1]!, m[2]!, m[3]!)) {
    const off = m[4];
    if (!off) return { precision: 'day', value: `${m[1]}-${m[2]}-${m[3]}` };
    // Midnight UTC is how a plain date is stored on some layers: it is that day in any zone.
    if (/T00:00(:00(\.0+)?)?(Z|[+-]00:?00)$/.test(s)) return { precision: 'day', value: `${m[1]}-${m[2]}-${m[3]}` };
    const t = new Date(s);
    if (!Number.isNaN(t.getTime())) {
      try {
        const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(t);
        const g = (k: string): string => parts.find((p) => p.type === k)?.value ?? '';
        return { precision: 'day', value: `${g('year')}-${g('month')}-${g('day')}` };
      } catch {
        return { precision: 'day', value: t.toISOString().slice(0, 10) };
      }
    }
  }
  return { precision: 'text', value: s };
}
