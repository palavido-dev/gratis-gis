// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import type { NumberFormat } from '@gratis-gis/shared-types';

import { AREA_ID_RE } from '../area-of-interest/area-input.js';

/**
 * The body of POST /whats-here/report (#796), checked by hand like
 * area-input.ts: the shape is nested and a 400 that names the bad part
 * is worth more here than a generic validator message.
 *
 * The client sends what to report on and how to present it. It never
 * sends the numbers: the server reads every layer again under the
 * caller's own access, so a report always says what the caller could
 * see at the moment it was made.
 */

export const REPORT_AREA_UNITS = [
  'square-meters',
  'hectares',
  'square-kilometers',
  'square-feet',
  'acres',
  'square-miles',
] as const;
export const REPORT_LENGTH_UNITS = ['meters', 'kilometers', 'feet', 'miles'] as const;
export type ReportAreaUnit = (typeof REPORT_AREA_UNITS)[number];
export type ReportLengthUnit = (typeof REPORT_LENGTH_UNITS)[number];

/** Layers one report covers. Real screening maps run to dozens of
 *  layers (49 in #796), so this guards against abuse rather than
 *  limiting a real report. Same value as in lib/whats-here.ts. */
export const MAX_REPORT_LAYERS = 200;
/** Largest map picture, as a data URL. A 1600 px JPEG is ~400 KB. */
export const MAX_MAP_IMAGE_CHARS = 6 * 1024 * 1024;
/** Picked shapes named in the report. */
export const MAX_PICKED_LABELS = 200;

/** Every label the report prints, in the caller's language. */
export const REPORT_LABEL_KEYS = [
  'title',
  'generated',
  'area',
  'distance',
  'onlyInside',
  'place',
  'picked',
  'layer',
  'count',
  'areaCol',
  'lengthCol',
  'percentCol',
  'nothingIn',
  'breakdownBy',
  'noValue',
  'unavailable',
  'truncated',
  // "Total {label}", for a number field the report adds up.
  'totalOf',
  'sumNote',
  // "Average {label}", "Minimum {label}", "Maximum {label}" (#853).
  'averageOf',
  'minOf',
  'maxOf',
  // "{label} weighted by {weight}".
  'weightedBy',
  // Counting only the part inside (#862): the line under a layer and
  // the footnote saying how amounts were scaled.
  'insideLayer',
  'insideNote',
  // "{n} of {m}", the features with a value out of those found.
  'nOfM',
  // Travel-time bands: the column heading, "{from} to {to} min" and
  // "Total (within {count} min)".
  'bandsTime',
  'bandsRange',
  'bandsTotal',
] as const;
export type ReportLabels = Record<(typeof REPORT_LABEL_KEYS)[number], string>;

export interface ReportLayerRequest {
  itemId: string;
  layerKey: string;
  title: string;
  breakdownField?: string;
  /** Number fields to add up, in the order they were picked. */
  sumFields?: string[];
  /** The author's label and number format for a total (#858). */
  fields?: ReportFieldSetting[];
  /** Count only the part of each polygon inside the area (#862). */
  countPart?: 'whole' | 'inside';
}

/** What a number field reports: its total, average, smallest or
 *  largest value (#853). Total when none is given. */
export const REPORT_STATS = ['total', 'average', 'min', 'max'] as const;
export type ReportStat = (typeof REPORT_STATS)[number];

export interface ReportFieldSetting {
  name: string;
  label?: string;
  format?: NumberFormat;
  stats?: ReportStat[];
  /** Field the average is weighted by. */
  weightBy?: string;
  /** An amount spread over each polygon, scaled when counting only
   *  the part inside (#862). */
  amount?: boolean;
}

/** Number fields one layer adds up, at most. Same cap as the panel. */
export const MAX_SUM_FIELDS = 10;

export interface ReportRequest {
  areaId: string;
  distanceMeters: number;
  layers: ReportLayerRequest[];
  areaUnit: ReportAreaUnit;
  lengthUnit: ReportLengthUnit;
  paper: 'letter' | 'a4';
  locale: string;
  /** IANA zone the "made" time is printed in. */
  timeZone: string;
  labels: ReportLabels;
  title?: string;
  place?: string;
  picked: string[];
  mapImage?: string;
  /** Travel-time bands, smallest first. A band with no areaId is empty. */
  bands?: ReportBand[];
  bandsTotal?: { areaId: string; minutes: number };
}

export interface ReportBand {
  from: number;
  to: number;
  areaId?: string;
}

/** Bands one report may carry. */
export const MAX_REPORT_BANDS = 8;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_.]{0,99}$/;
// BCP 47 enough for Intl: "en", "en-US", "pt-BR", "zh-Hant-TW".
const LOCALE_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/;
const IMAGE_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/;

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function bad(msg: string): never {
  throw new BadRequestException(msg);
}

function text(v: unknown, name: string, max: number, required = false): string | undefined {
  if (v === undefined || v === null || v === '') {
    if (required) bad(`${name} is required.`);
    return undefined;
  }
  if (typeof v !== 'string') bad(`${name} must be text.`);
  if (v.length > max) bad(`${name} is longer than ${max} characters.`);
  return v;
}

function parseFieldSettings(raw: unknown, where: string): ReportFieldSetting[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SUM_FIELDS) {
    bad(`${where} must be a list of at most ${MAX_SUM_FIELDS} entries.`);
  }
  return raw.map((r, j): ReportFieldSetting => {
    if (!r || typeof r !== 'object') bad(`${where}[${j}] must be an object.`);
    const f = r as Record<string, unknown>;
    if (typeof f.name !== 'string' || !FIELD_RE.test(f.name)) bad(`${where}[${j}].name is not a field name.`);
    const label = text(f.label, `${where}[${j}].label`, 100);
    let format: NumberFormat | undefined;
    if (f.format !== undefined && f.format !== null) {
      if (typeof f.format !== 'object' || Array.isArray(f.format)) bad(`${where}[${j}].format must be an object.`);
      const n = f.format as Record<string, unknown>;
      const decimals = n.decimals;
      if (decimals !== undefined && (typeof decimals !== 'number' || !Number.isFinite(decimals) || decimals < 0 || decimals > 20)) {
        bad(`${where}[${j}].format.decimals must be 0 to 20.`);
      }
      const prefix = text(n.prefix, `${where}[${j}].format.prefix`, 20);
      const suffix = text(n.suffix, `${where}[${j}].format.suffix`, 20);
      format = {
        ...(decimals !== undefined ? { decimals: decimals as number } : {}),
        ...(n.grouping === false ? { grouping: false } : {}),
        ...(n.compact === true ? { compact: true } : {}),
        ...(prefix ? { prefix } : {}),
        ...(suffix ? { suffix } : {}),
      };
    }
    let stats: ReportStat[] | undefined;
    if (f.stats !== undefined && f.stats !== null) {
      if (
        !Array.isArray(f.stats) ||
        f.stats.length === 0 ||
        !f.stats.every((x) => (REPORT_STATS as readonly unknown[]).includes(x))
      ) {
        bad(`${where}[${j}].stats must be a list of ${REPORT_STATS.join(', ')}.`);
      }
      stats = REPORT_STATS.filter((x) => (f.stats as unknown[]).includes(x));
    }
    const weightBy = text(f.weightBy, `${where}[${j}].weightBy`, 100);
    if (weightBy !== undefined && !FIELD_RE.test(weightBy)) bad(`${where}[${j}].weightBy is not a field name.`);
    return {
      name: f.name,
      ...(label ? { label } : {}),
      ...(format ? { format } : {}),
      ...(stats ? { stats } : {}),
      ...(weightBy ? { weightBy } : {}),
      ...(f.amount === true ? { amount: true } : {}),
    };
  });
}

export function parseReportRequest(body: unknown): ReportRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('Send a JSON object.');
  const b = body as Record<string, unknown>;

  if (typeof b.areaId !== 'string' || !AREA_ID_RE.test(b.areaId)) {
    bad('areaId must be an id returned by POST /api/areas-of-interest.');
  }
  const distance = b.distanceMeters ?? 0;
  if (typeof distance !== 'number' || !Number.isFinite(distance) || distance < 0) {
    bad('distanceMeters must be a number of meters, 0 or more.');
  }

  if (!Array.isArray(b.layers) || b.layers.length === 0) bad('Pick at least one layer.');
  if (b.layers.length > MAX_REPORT_LAYERS) bad(`A report covers at most ${MAX_REPORT_LAYERS} layers.`);
  const layers = b.layers.map((raw, i): ReportLayerRequest => {
    if (!raw || typeof raw !== 'object') bad(`layers[${i}] must be an object.`);
    const l = raw as Record<string, unknown>;
    if (typeof l.itemId !== 'string' || !UUID_RE.test(l.itemId)) bad(`layers[${i}].itemId must be a UUID.`);
    if (typeof l.layerKey !== 'string' || !KEY_RE.test(l.layerKey)) bad(`layers[${i}].layerKey is not a layer key.`);
    const title = text(l.title, `layers[${i}].title`, 200, true)!;
    const field = text(l.breakdownField, `layers[${i}].breakdownField`, 100);
    // One field, or two separated by a comma (Detail by, then by).
    if (field !== undefined) {
      const names = field.split(',');
      if (names.length > 2 || names.some((n) => !FIELD_RE.test(n))) {
        bad(`layers[${i}].breakdownField must be one or two field names.`);
      }
    }
    const rawSums = l.sumFields ?? [];
    if (!Array.isArray(rawSums) || rawSums.length > MAX_SUM_FIELDS) {
      bad(`layers[${i}].sumFields must be a list of at most ${MAX_SUM_FIELDS} field names.`);
    }
    const sumFields = rawSums.map((f, j) => {
      if (typeof f !== 'string' || !FIELD_RE.test(f)) bad(`layers[${i}].sumFields[${j}] is not a field name.`);
      return f;
    });
    const fields = parseFieldSettings(l.fields, `layers[${i}].fields`);
    if (l.countPart !== undefined && l.countPart !== 'whole' && l.countPart !== 'inside') {
      bad(`layers[${i}].countPart must be "whole" or "inside".`);
    }
    return {
      itemId: l.itemId,
      layerKey: l.layerKey,
      title,
      ...(fields.length > 0 ? { fields } : {}),
      ...(l.countPart === 'inside' ? { countPart: 'inside' as const } : {}),
      ...(field ? { breakdownField: field } : {}),
      ...(sumFields.length > 0 ? { sumFields: [...new Set(sumFields)] } : {}),
    };
  });

  if (!REPORT_AREA_UNITS.includes(b.areaUnit as ReportAreaUnit)) bad('areaUnit is not a known unit.');
  if (!REPORT_LENGTH_UNITS.includes(b.lengthUnit as ReportLengthUnit)) bad('lengthUnit is not a known unit.');
  const paper = b.paper === undefined ? 'letter' : b.paper;
  if (paper !== 'letter' && paper !== 'a4') bad('paper must be letter or a4.');
  const locale = b.locale === undefined ? 'en-US' : b.locale;
  if (typeof locale !== 'string' || !LOCALE_RE.test(locale)) bad('locale is not a language tag.');

  const timeZone = b.timeZone === undefined ? 'UTC' : b.timeZone;
  if (typeof timeZone !== 'string' || timeZone.length > 64 || !validZone(timeZone)) {
    bad('timeZone is not a known time zone.');
  }

  if (!b.labels || typeof b.labels !== 'object') bad('labels is required.');
  const rawLabels = b.labels as Record<string, unknown>;
  const labels = Object.fromEntries(
    REPORT_LABEL_KEYS.map((k) => [k, text(rawLabels[k], `labels.${k}`, 300, true)!]),
  ) as ReportLabels;

  const picked = b.picked === undefined ? [] : b.picked;
  if (!Array.isArray(picked) || picked.length > MAX_PICKED_LABELS) {
    bad(`picked must be a list of at most ${MAX_PICKED_LABELS} names.`);
  }
  const pickedNames = picked.map((p, i) => text(p, `picked[${i}]`, 200, true)!);

  const mapImage = text(b.mapImage, 'mapImage', MAX_MAP_IMAGE_CHARS);
  if (mapImage !== undefined && !IMAGE_RE.test(mapImage)) {
    bad('mapImage must be a PNG or JPEG data URL.');
  }

  let bands: ReportBand[] | undefined;
  let bandsTotal: { areaId: string; minutes: number } | undefined;
  if (b.bands !== undefined && b.bands !== null) {
    if (!Array.isArray(b.bands) || b.bands.length > MAX_REPORT_BANDS) {
      bad(`bands must be a list of at most ${MAX_REPORT_BANDS} entries.`);
    }
    bands = b.bands.map((raw, i): ReportBand => {
      if (!raw || typeof raw !== 'object') bad(`bands[${i}] must be an object.`);
      const x = raw as Record<string, unknown>;
      for (const k of ['from', 'to'] as const) {
        const v = x[k];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100_000) {
          bad(`bands[${i}].${k} must be a number of minutes.`);
        }
      }
      if (x.areaId !== undefined && (typeof x.areaId !== 'string' || !AREA_ID_RE.test(x.areaId))) {
        bad(`bands[${i}].areaId is not an area id.`);
      }
      return {
        from: x.from as number,
        to: x.to as number,
        ...(typeof x.areaId === 'string' ? { areaId: x.areaId } : {}),
      };
    });
    const t = b.bandsTotal as Record<string, unknown> | undefined;
    if (!t || typeof t !== 'object' || typeof t.areaId !== 'string' || !AREA_ID_RE.test(t.areaId)) {
      bad('bandsTotal.areaId is not an area id.');
    }
    if (typeof t.minutes !== 'number' || !Number.isFinite(t.minutes) || t.minutes < 0 || t.minutes > 100_000) {
      bad('bandsTotal.minutes must be a number of minutes.');
    }
    bandsTotal = { areaId: t.areaId, minutes: t.minutes };
  }

  const title = text(b.title, 'title', 200);
  const place = text(b.place, 'place', 500);
  return {
    areaId: b.areaId,
    distanceMeters: distance,
    layers,
    areaUnit: b.areaUnit as ReportAreaUnit,
    lengthUnit: b.lengthUnit as ReportLengthUnit,
    paper,
    locale,
    timeZone,
    labels,
    picked: pickedNames,
    ...(title ? { title } : {}),
    ...(place ? { place } : {}),
    ...(mapImage ? { mapImage } : {}),
    ...(bands && bands.length > 1 && bandsTotal ? { bands, bandsTotal } : {}),
  };
}
