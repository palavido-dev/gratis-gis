// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The setup form of a layer's web feed (#871): what the form holds,
 * how it becomes the request the API takes, and how a saved feed
 * becomes a form again. Kept apart from the component so it can be
 * tested without a browser.
 */

export const FEED_FORMATS = ['geojson', 'csv', 'kml', 'georss', 'arcgis'] as const;
export type FeedFormat = (typeof FEED_FORMATS)[number];
export type FeedMode = 'replace' | 'upsert';
export type FeedAuthPlacement = 'header' | 'query';

/** Refresh intervals the form offers, in minutes. */
export const FEED_INTERVALS = [15, 60, 360, 1440, 10080] as const;

export interface FeedView {
  url: string;
  format: FeedFormat;
  authPlacement: FeedAuthPlacement | null;
  authName: string | null;
  hasSecret: boolean;
  intervalMinutes: number;
  mode: FeedMode;
  keyField: string | null;
  removeMissing: boolean;
  maxDropPercent: number;
  fieldMap: Record<string, string> | null;
  options: { latField?: string; lonField?: string; wktField?: string } | null;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: 'ok' | 'skipped' | 'failed' | null;
  lastAdded: number;
  lastUpdated: number;
  lastRemoved: number;
  lastUnchanged: number;
  lastError: string | null;
  lastNote: string | null;
  failureCount: number;
  nextRunAt: string;
  running: boolean;
}

export interface FeedForm {
  url: string;
  format: FeedFormat;
  mode: FeedMode;
  keyField: string;
  removeMissing: boolean;
  maxDropPercent: string;
  intervalMinutes: number;
  /** '' means no key. */
  authPlacement: FeedAuthPlacement | '';
  authName: string;
  /** Typed in this session. Empty keeps the stored key. */
  secret: string;
  latField: string;
  lonField: string;
  wktField: string;
  /** Source column to layer field, set by the field mapper. Null leaves it to automatic matching. */
  fieldMap: Record<string, string> | null;
}

export const EMPTY_FEED_FORM: FeedForm = {
  url: '',
  format: 'geojson',
  mode: 'upsert',
  keyField: '',
  removeMissing: false,
  maxDropPercent: '50',
  intervalMinutes: 60,
  authPlacement: '',
  authName: '',
  secret: '',
  latField: '',
  lonField: '',
  wktField: '',
  fieldMap: null,
};

export function formFromFeed(feed: FeedView): FeedForm {
  return {
    url: feed.url,
    format: feed.format,
    mode: feed.mode,
    keyField: feed.keyField ?? '',
    removeMissing: feed.removeMissing,
    maxDropPercent: String(feed.maxDropPercent),
    intervalMinutes: feed.intervalMinutes,
    authPlacement: feed.authPlacement ?? '',
    authName: feed.authName ?? '',
    secret: '',
    latField: feed.options?.latField ?? '',
    lonField: feed.options?.lonField ?? '',
    wktField: feed.options?.wktField ?? '',
    fieldMap: feed.fieldMap,
  };
}

/** Options the format reads, with blanks left out. Null when there are none. */
function optionsOf(form: FeedForm): Record<string, string> | null {
  if (form.format !== 'csv') return null;
  const out: Record<string, string> = {};
  if (form.latField.trim()) out.latField = form.latField.trim();
  if (form.lonField.trim()) out.lonField = form.lonField.trim();
  if (form.wktField.trim()) out.wktField = form.wktField.trim();
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * The body of the save request. A key typed in this session is sent;
 * left empty it is left out, so the stored key stays. Removing the key
 * settings (no placement) clears it.
 */
export function saveBody(form: FeedForm): Record<string, unknown> {
  const drop = Number.parseInt(form.maxDropPercent, 10);
  const body: Record<string, unknown> = {
    url: form.url.trim(),
    format: form.format,
    intervalMinutes: form.intervalMinutes,
    mode: form.mode,
    keyField: form.mode === 'upsert' && form.keyField ? form.keyField : null,
    removeMissing: form.mode === 'upsert' ? form.removeMissing : false,
    maxDropPercent: Number.isFinite(drop) ? drop : 50,
    fieldMap: form.fieldMap && Object.keys(form.fieldMap).length > 0 ? form.fieldMap : null,
    options: optionsOf(form),
    authPlacement: form.authPlacement === '' ? null : form.authPlacement,
    authName: form.authPlacement === '' ? null : form.authName.trim(),
  };
  if (form.authPlacement !== '' && form.secret !== '') body.secret = form.secret;
  return body;
}

/** The body of the check request: the address and how to read it, never the field map. */
export function previewBody(form: FeedForm): Record<string, unknown> {
  const body: Record<string, unknown> = {
    url: form.url.trim(),
    format: form.format,
    options: optionsOf(form),
    authPlacement: form.authPlacement === '' ? null : form.authPlacement,
    authName: form.authPlacement === '' ? null : form.authName.trim(),
  };
  if (form.authPlacement !== '' && form.secret !== '') body.secret = form.secret;
  return body;
}

/** Why the form cannot be saved yet, as a message key, or null when it can. */
export function formProblem(form: FeedForm, hasStoredSecret: boolean): string | null {
  if (!/^https?:\/\//i.test(form.url.trim())) return 'layerFeed.problemUrl';
  if (form.mode === 'upsert' && !form.keyField) return 'layerFeed.problemKey';
  if (form.authPlacement !== '') {
    if (!form.authName.trim()) return 'layerFeed.problemKeyName';
    if (form.secret === '' && !hasStoredSecret) return 'layerFeed.problemKeyValue';
  }
  return null;
}

export type FeedHealth = 'never' | 'running' | 'paused' | 'ok' | 'skipped' | 'failed';

/** One word for the status line. */
export function feedHealth(feed: FeedView): FeedHealth {
  if (feed.running) return 'running';
  if (!feed.enabled) return 'paused';
  if (feed.lastStatus === null) return 'never';
  return feed.lastStatus;
}
