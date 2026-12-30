// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Two helpers for the feature panel's owner settings, kept apart from `feature-panel.ts` because the
 * phone apps bundle that file and neither of these is needed there:
 *
 *   - `panelConfigIssues`: the shape check the server runs on a saved panel layout.
 *   - `suggestPanel`: the "Suggest a panel" starting point for a layer, from its field list.
 */
import type { FeatureField } from './data-layer';
import { PANEL_MAX_KEY_FACTS, PANEL_MAX_TABS, type PanelHeaderPhoto, type PopupPanelConfig } from './feature-panel';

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
export function suggestPanel(fields: readonly Pick<FeatureField, 'name' | 'type' | 'label' | 'domain'>[]): PanelSuggestion {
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
    .map(({ f }) => ({ field: f.name }));

  const panel: PopupPanelConfig = { headerPhoto: 'first', keyFacts: facts, tabs: [] };
  if (subtitleField) panel.subtitleTemplate = `{{${subtitleField.name}}}`;
  return { titleTemplate: titleField ? `{{${titleField.name}}}` : '', panel };
}
