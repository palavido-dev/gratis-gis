// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Two helpers for the feature panel's owner settings, kept apart from `feature-panel.ts` because the
 * phone apps bundle that file and neither of these is needed there:
 *
 *   - `panelConfigIssues`: the shape check the server runs on a saved panel layout.
 *   - `suggestPanel`: the "Suggest a panel" starting point for a layer, from its field list.
 */
import type { FeatureField } from './data-layer';
import {
  PANEL_MAX_KEY_FACTS,
  PANEL_MAX_TABS,
  type PanelHeaderPhoto,
  type PanelKeyFact,
  type PanelTab,
  type PopupPanelConfig,
} from './feature-panel';

/**
 * Whether owners can pick the feature panel layout in the popup settings. Off until the web app, the Android
 * app and the iPhone app can all show the panel, so an owner never sets up a layout some viewers would not see.
 * A layer that already has the panel (set through the API) still shows its settings.
 */
export const FEATURE_PANEL_SETUP_VISIBLE = false;

const HEADER_PHOTOS: readonly PanelHeaderPhoto[] = ['first', 'newest', 'none'];
const SOURCE_MODES = ['typed', 'fields', 'none'] as const;
const MAX_TEXT = 300;
const MAX_FIELD_NAME = 120;
const MAX_TAB_FIELDS = 200;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * What is wrong with a popup's panel layout, as short sentences with the path; empty when it is fine.
 * Only a `mode: 'panel'` popup is checked. Unknown extra keys are ignored (a newer app may write them).
 */
export function panelConfigIssues(popup: unknown): string[] {
  const out: string[] = [];
  if (!isRecord(popup) || popup.mode !== 'panel') return out;
  const panel = popup.panel;
  if (panel === undefined) return out;
  if (!isRecord(panel)) return ['popup.panel must be an object'];

  const text = (v: unknown, path: string, max = MAX_TEXT): void => {
    if (v === undefined) return;
    if (typeof v !== 'string') out.push(`${path} must be text`);
    else if (v.length > max) out.push(`${path} is longer than ${max} characters`);
  };
  const fieldName = (v: unknown, path: string): void => {
    if (typeof v !== 'string' || v === '') out.push(`${path} must be a field name`);
    else if (v.length > MAX_FIELD_NAME) out.push(`${path} is too long`);
  };

  if (panel.headerPhoto !== undefined && !HEADER_PHOTOS.includes(panel.headerPhoto as PanelHeaderPhoto)) {
    out.push('popup.panel.headerPhoto must be first, newest or none');
  }
  text(panel.subtitleTemplate, 'popup.panel.subtitleTemplate');

  if (!Array.isArray(panel.keyFacts)) out.push('popup.panel.keyFacts must be a list');
  else {
    if (panel.keyFacts.length > PANEL_MAX_KEY_FACTS) out.push(`popup.panel.keyFacts holds at most ${PANEL_MAX_KEY_FACTS}`);
    panel.keyFacts.forEach((k, i) => {
      const at = `popup.panel.keyFacts[${i}]`;
      if (!isRecord(k)) {
        out.push(`${at} must be an object`);
        return;
      }
      fieldName(k.field, `${at}.field`);
      text(k.label, `${at}.label`);
      text(k.prefix, `${at}.prefix`, 20);
      text(k.suffix, `${at}.suffix`, 20);
      if (k.decimals !== undefined && !(Number.isInteger(k.decimals) && (k.decimals as number) >= 0 && (k.decimals as number) <= 20)) {
        out.push(`${at}.decimals must be a whole number from 0 to 20`);
      }
      for (const flag of ['grouping', 'compact'] as const) {
        if (k[flag] !== undefined && typeof k[flag] !== 'boolean') out.push(`${at}.${flag} must be true or false`);
      }
    });
  }

  if (!Array.isArray(panel.tabs)) out.push('popup.panel.tabs must be a list');
  else {
    if (panel.tabs.length > PANEL_MAX_TABS) out.push(`popup.panel.tabs holds at most ${PANEL_MAX_TABS}`);
    const ids = new Set<string>();
    panel.tabs.forEach((tab, i) => {
      const at = `popup.panel.tabs[${i}]`;
      if (!isRecord(tab)) {
        out.push(`${at} must be an object`);
        return;
      }
      if (typeof tab.id !== 'string' || tab.id === '') out.push(`${at}.id must be text`);
      else if (ids.has(tab.id)) out.push(`${at}.id repeats another tab`);
      else ids.add(tab.id);
      text(tab.label, `${at}.label`, 80);
      if (!Array.isArray(tab.fields)) out.push(`${at}.fields must be a list`);
      else {
        if (tab.fields.length > MAX_TAB_FIELDS) out.push(`${at}.fields is too long`);
        tab.fields.forEach((f, j) => fieldName(f, `${at}.fields[${j}]`));
      }
    });
  }

  if (panel.source !== undefined) {
    const s = panel.source;
    if (!isRecord(s)) out.push('popup.panel.source must be an object');
    else {
      if (!SOURCE_MODES.includes(s.mode as (typeof SOURCE_MODES)[number])) out.push('popup.panel.source.mode must be typed, fields or none');
      text(s.text, 'popup.panel.source.text');
      text(s.asOf, 'popup.panel.source.asOf', 10);
      if (s.textField !== undefined) fieldName(s.textField, 'popup.panel.source.textField');
      if (s.dateField !== undefined) fieldName(s.dateField, 'popup.panel.source.dateField');
    }
  }
  return out;
}

/** The panel issues of every layer in a map's saved data, as one sentence each with the layer's place in the list. */
export function mapPanelIssues(data: unknown): string[] {
  const layers = isRecord(data) && Array.isArray(data.layers) ? data.layers : [];
  const out: string[] = [];
  layers.forEach((layer, i) => {
    if (!isRecord(layer) || !isRecord(layer.popup)) return;
    for (const issue of panelConfigIssues(layer.popup)) out.push(`layers[${i}].${issue}`);
  });
  return out;
}

/* ---------- Key fact formats ---------- */

/**
 * The few ways an owner can show a number in a key fact. Each one is a preset of the detailed settings
 * (decimals, before and after text, thousands separator, short form); `custom` is whatever else the detailed
 * settings add up to.
 */
export type PanelFactFormat = 'asStored' | 'number' | 'currency' | 'percent' | 'short' | 'custom';

const FORMAT_KEYS = ['decimals', 'grouping', 'compact', 'prefix', 'suffix'] as const;

/** Which preset a key fact's settings amount to. */
export function factFormatOf(k: PanelKeyFact): PanelFactFormat {
  const has = (key: (typeof FORMAT_KEYS)[number]) => k[key] !== undefined && k[key] !== false && k[key] !== '';
  if (!FORMAT_KEYS.some(has)) return 'asStored';
  if (k.compact === true && !has('decimals') && !has('grouping') && !has('prefix') && !has('suffix')) return 'short';
  if (k.suffix === '%' && !has('prefix') && !has('grouping') && !has('compact')) return 'percent';
  if (k.prefix !== undefined && k.prefix !== '' && k.grouping === true && k.decimals === 0 && !has('suffix') && !has('compact')) return 'currency';
  if (k.grouping === true && !has('decimals') && !has('prefix') && !has('suffix') && !has('compact')) return 'number';
  return 'custom';
}

/** The key fact with a preset applied; the field and caption stay, the detailed settings are replaced. */
export function applyFactFormat(k: PanelKeyFact, format: Exclude<PanelFactFormat, 'custom'>, currencySymbol = '$'): PanelKeyFact {
  const base: PanelKeyFact = { field: k.field };
  if (k.label !== undefined) base.label = k.label;
  switch (format) {
    case 'number':
      return { ...base, grouping: true };
    case 'currency':
      return { ...base, prefix: currencySymbol, grouping: true, decimals: 0 };
    case 'percent':
      return { ...base, suffix: '%' };
    case 'short':
      return { ...base, compact: true };
    default:
      return base;
  }
}

/** A readable caption from a raw field name: assessed_total becomes "Assessed total". */
export function humanizeFieldName(name: string): string {
  const spaced = name.replace(/[_.-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase() : name;
}

const MEASURE = /(length|area|acre|depth|width|height|diameter|distance|volume|weight|size|elevation|slope|count|capacity|flow)/i;
const MONEY = /(value|assessed|price|cost|amount|total|tax|fee|rent|salary|revenue|budget|payment|fine)/i;
const PERCENT = /(^|_)(pct|percent|percentage)($|_)/i;
const AS_STORED = /(^|_)(year|yr|id|code|zip|number|num|no|date|phone)($|_)|(year|yr)$/i;

export interface SuggestFormatOptions {
  /** The organization's currency symbol, when the portal knows it. Without one, money stays a plain number. */
  currencySymbol?: string | undefined;
  /** One real value of the field, to check a percent suggestion against. */
  sample?: unknown;
}

/**
 * The preset that suits a number field, judged by its name: a year or code stays as stored, money gets a
 * currency only when the symbol is known (never an assumed `$`), a percent only when the name says percent and
 * the sample value reads as one (a 0 to 1 ratio would show as "0.25%"), and anything else a plain number with
 * separators. A measure (total_length, area) is never money.
 */
export function suggestFactFormat(name: string, opts: SuggestFormatOptions = {}): Exclude<PanelFactFormat, 'custom'> {
  if (AS_STORED.test(name)) return 'asStored';
  if (PERCENT.test(name)) {
    const v = typeof opts.sample === 'number' ? opts.sample : Number(opts.sample);
    return opts.sample !== undefined && opts.sample !== null && Number.isFinite(v) && Math.abs(v) > 1 && Math.abs(v) <= 100 ? 'percent' : 'number';
  }
  if (MEASURE.test(name)) return 'number';
  if (MONEY.test(name)) return opts.currencySymbol ? 'currency' : 'number';
  return 'number';
}

/* ---------- Suggest a panel ---------- */

const TITLE_HINTS = ['name', 'title', 'label', 'situs', 'address', 'asset_id', 'site_name', 'station', 'id'];
const SUBTITLE_HINTS = ['type', 'category', 'kind', 'status', 'class', 'owner', 'material', 'use'];
const FACT_HINTS = ['acres', 'area', 'value', 'assessed', 'diameter', 'length', 'width', 'depth', 'year', 'count', 'capacity', 'flow', 'zoning', 'condition', 'status', 'material', 'type'];

function rank(name: string, hints: readonly string[]): number {
  const n = name.toLowerCase();
  const exact = hints.indexOf(n);
  if (exact >= 0) return exact;
  const part = hints.findIndex((h) => n.includes(h));
  return part >= 0 ? hints.length + part : Number.MAX_SAFE_INTEGER;
}

export interface PanelSuggestion {
  /** The popup title, `{{field}}` text. */
  titleTemplate: string;
  panel: PopupPanelConfig;
}

/**
 * A reasonable first panel for a layer: a title from the field that looks like a name, a subtitle from a
 * category-like field, up to three key facts from the numbers and short pick-list fields, and the automatic
 * Overview tab for everything else. It is a starting point the owner edits; nothing here is saved by itself.
 * Fields starting with an underscore (system fields) are never used.
 */
export interface SuggestTabNames {
  details: string;
  more: string;
  overview: string;
}

const DEFAULT_TAB_NAMES: SuggestTabNames = { overview: 'Overview', details: 'Details', more: 'More' };
/** More fields than this and a flat list is long, so the suggestion groups them into tabs. */
const SUGGEST_TAB_AT = 9;
const SUGGEST_TAB_SIZE = 8;

export function suggestPanel(
  fields: readonly Pick<FeatureField, 'name' | 'type' | 'label' | 'domain'>[],
  tabNames: SuggestTabNames = DEFAULT_TAB_NAMES,
  opts: { currencySymbol?: string | undefined; sample?: Record<string, unknown> | null | undefined } = {},
): PanelSuggestion {
  const usable = fields.filter((f) => !f.name.startsWith('_') && /^[A-Za-z0-9_.-]+$/.test(f.name));
  const strings = usable.filter((f) => f.type === 'string');
  const best = (list: typeof usable, hints: readonly string[], skip: ReadonlySet<string>) =>
    list
      .filter((f) => !skip.has(f.name))
      .map((f, i) => ({ f, r: rank(f.name, hints), i }))
      .sort((a, b) => a.r - b.r || a.i - b.i)[0];

  const used = new Set<string>();
  const titleField = best(strings.length ? strings : usable, TITLE_HINTS, used)?.f;
  if (titleField) used.add(titleField.name);
  const subField = best(strings, SUBTITLE_HINTS, used);
  const subtitleField = subField && subField.r < Number.MAX_SAFE_INTEGER ? subField.f : undefined;
  if (subtitleField) used.add(subtitleField.name);

  const facts = usable
    .filter((f) => !used.has(f.name) && (f.type === 'number' || (f.type === 'string' && f.domain !== undefined)))
    .map((f, i) => ({ f, r: rank(f.name, FACT_HINTS), i }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .slice(0, PANEL_MAX_KEY_FACTS)
    .map(({ f }): PanelKeyFact => {
      let fact: PanelKeyFact = { field: f.name };
      if (f.type === 'number') {
        fact = applyFactFormat(
          fact,
          suggestFactFormat(f.name, { currencySymbol: opts.currencySymbol, sample: opts.sample?.[f.name] }),
          opts.currencySymbol,
        );
      }
      // A field with no friendly label of its own gets a readable caption instead of its raw name.
      if (!f.label?.trim() || f.label.trim() === f.name) fact.label = humanizeFieldName(f.name);
      return fact;
    });
  for (const k of facts) used.add(k.field);

  // Many fields: group the rest into a few tabs so no one scrolls one long list.
  const rest = usable.filter((f) => !used.has(f.name));
  const tabs: PanelTab[] = [];
  if (rest.length >= SUGGEST_TAB_AT) {
    const names = rest.map((f) => f.name);
    const groups = [names.slice(0, SUGGEST_TAB_SIZE), names.slice(SUGGEST_TAB_SIZE, SUGGEST_TAB_SIZE * 2), names.slice(SUGGEST_TAB_SIZE * 2)];
    const labels = [tabNames.overview, tabNames.details, tabNames.more];
    groups.forEach((g, i) => {
      if (g.length > 0 && tabs.length < PANEL_MAX_TABS) tabs.push({ id: `tab${i + 1}`, label: labels[i]!, fields: g });
    });
    // A fourth group cannot exist (the last takes everything left), but the tab limit stays a hard cap.
  }

  const panel: PopupPanelConfig = { headerPhoto: 'first', keyFacts: facts, tabs };
  if (subtitleField) panel.subtitleTemplate = `{{${subtitleField.name}}}`;
  return { titleTemplate: titleField ? `{{${titleField.name}}}` : '', panel };
}
