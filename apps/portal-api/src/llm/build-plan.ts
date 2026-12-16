// SPDX-License-Identifier: AGPL-3.0-or-later
import { CLASS_BREAK_RAMPS, DEFAULT_CLASS_BREAK_RAMP } from '@gratis-gis/shared-types';

import {
  MAX_CLASSES,
  MIN_CLASSES,
  type BreakMethod,
} from '../util/class-breaks.js';

/**
 * The model proposes a plan. This module is the only thing that
 * turns that text into items: unknown keys are dropped, ids the
 * caller cannot see are refused, and every string is bounded.
 * The service then creates from the parsed plan, never from the
 * raw model text.
 */

export type LayerGeometry = 'point' | 'line' | 'polygon';

export interface CatalogLayer {
  id: string;
  title: string;
  layerKey: string;
  geometry: LayerGeometry;
  fields: string[];
  /**
   * Field name to its type (`number`, `string`, ...). A field that is
   * missing here is known by name only, so it cannot be classed by value.
   */
  fieldTypes?: Record<string, string>;
}

export interface BuildField {
  name: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'date';
}

export interface BuildLayer {
  ref: string;
  title: string;
  geometry: LayerGeometry;
  fields: BuildField[];
  /** Set when the plan reuses a catalog layer instead of creating one. */
  reuse: { itemId: string; layerKey: string } | null;
}

/**
 * How a map layer is colored. The model names the field and the
 * count; the numbers (the breaks, the distinct values) are measured
 * from the data afterwards, never taken from the model.
 */
export type BuildRenderer =
  | { kind: 'simple' }
  | {
      kind: 'class-breaks';
      field: string;
      classes: number;
      method: BreakMethod;
      ramp: string;
    }
  | { kind: 'unique-values'; field: string; maxValues: number };

/** 3D height for a polygon layer, from a numeric field. */
export interface BuildExtrusion {
  field: string;
  unit: 'meters' | 'feet';
}

export interface BuildMapLayer {
  ref: string;
  color: string;
  renderer: BuildRenderer;
  extrusion: BuildExtrusion | null;
}

export interface BuildMap {
  title: string;
  center: [number, number];
  zoom: number;
  /** Degrees from straight down. 0 is a flat map. */
  pitch: number;
  /** Degrees clockwise from north. */
  bearing: number;
  layers: BuildMapLayer[];
}

export type BuildQuestionType =
  | 'text'
  | 'multiline'
  | 'number'
  | 'integer'
  | 'date'
  | 'email'
  | 'geopoint'
  | 'select-one';

export interface BuildQuestion {
  id: string;
  type: BuildQuestionType;
  label: string;
  required: boolean;
  choices: Array<{ value: string; label: string }>;
}

export interface BuildForm {
  title: string;
  /** Ref of a layer in this plan. Null means the form gets its own submissions layer. */
  layerRef: string | null;
  questions: BuildQuestion[];
}

/** The widgets a plan may put in an app. Anything else is refused. */
export const APP_WIDGETS = [
  'whats-here',
  'search',
  'legend',
  'layer-list',
  'attribute-table',
  'measure',
  'print',
  'basemap-gallery',
] as const;
export type AppWidget = (typeof APP_WIDGETS)[number];

/**
 * Widgets only the custom app template has. The simple viewer cannot
 * hold them, so asking for one makes the app a custom app.
 */
export const CUSTOM_ONLY_WIDGETS: ReadonlySet<AppWidget> = new Set<AppWidget>([
  'whats-here',
  'search',
  'layer-list',
  'basemap-gallery',
]);

/**
 * One widget in the app. An object, not a bare name, so a widget can
 * carry its own settings: an attribute table says which layer it shows.
 */
export interface BuildWidget {
  kind: AppWidget;
  /** Ref of a layer in this plan. Only an attribute table reads it. */
  layerRef?: string;
}

export interface BuildApp {
  title: string;
  /** Empty means the plain viewer with its default tools. */
  widgets: BuildWidget[];
}

/**
 * Something left out or changed, and who said so. The model's own
 * list of what it could not do is `model`; what the parser or the
 * build found is `server`. A preview shows the two differently: "you
 * asked for this" against "the data could not support this".
 */
export interface PlanNote {
  source: 'model' | 'server';
  text: string;
}

/** The plan shape a stored or edited plan is read back under. */
export const PLAN_VERSION = 1;

export interface BuildPlan {
  version: typeof PLAN_VERSION;
  summary: string;
  layers: BuildLayer[];
  map: BuildMap | null;
  form: BuildForm | null;
  app: BuildApp | null;
  /**
   * Things the description asked for that this plan cannot do. Shown to
   * the user after the build so nothing is dropped without a word.
   */
  notDone: PlanNote[];
}

export class UnusablePlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnusablePlanError';
  }
}

const FIELD_NAME = /^[a-z][a-z0-9_]{0,40}$/;
export const HEX = /^#[0-9a-fA-F]{6}$/;
const QUESTION_TYPES = new Set<BuildQuestionType>([
  'text',
  'multiline',
  'number',
  'integer',
  'date',
  'email',
  'geopoint',
  'select-one',
]);
const FIELD_TYPES = new Set<BuildField['type']>([
  'string',
  'number',
  'boolean',
  'date',
]);
const GEOMETRIES = new Set<LayerGeometry>(['point', 'line', 'polygon']);
const COLORS = ['#21466e', '#c2410c', '#0f766e', '#7c3aed', '#b45309'];

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function text(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function slug(value: string, fallback: string): string {
  const out = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|(?<!_)_+$/g, '')
    .slice(0, 40);
  if (!out || !/^[a-z]/.test(out)) return fallback;
  return out;
}

/** Pull a JSON object out of a chat reply, including a fenced block. */
export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1]!.trim() : trimmed;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new UnusablePlanError('The model did not return a plan.');
  }
  const slice = body.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch {
    // Models often leave a trailing comma or a stray comment line. Repair
    // only those, and never inside a string; anything else is refused.
    const repaired = repairJson(slice);
    try {
      return JSON.parse(repaired);
    } catch {
      throw new UnusablePlanError(
        'The model plan was not valid JSON. Try again, or ask for a smaller plan.',
      );
    }
  }
}

/** Drop whole-line // comments and trailing commas, outside strings only. */
const MAX_REPAIR_CHARS = 200_000;

function repairJson(input: string): string {
  // A model reply is bounded by its token cap; refuse anything far larger.
  if (input.length > MAX_REPAIR_CHARS) {
    throw new UnusablePlanError('The model plan was too large to read.');
  }
  const src = input.slice(0, MAX_REPAIR_CHARS);
  let out = '';
  let inStr = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inStr) {
      out += ch;
      if (ch === '\\') out += src[++i] ?? '';
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '/' && src[i + 1] === '/' && /(^|\n)[ \t]*$/.test(out)) {
      while (i < src.length && src[i] !== '\n') i++;
      out += '\n';
    } else if (ch === ',' && /^\s*[}\]]/.test(src.slice(i + 1))) {
      // trailing comma
    } else out += ch;
  }
  return out;
}

export const TRUNCATED_PLAN_MESSAGE =
  'The model ran out of room before it finished the plan. Ask for a smaller build, or build it in two steps.';

/** One thing the model needs to know before it can plan. */
export interface ClarifyQuestion {
  id: string;
  text: string;
  /** Short suggested answers. Empty means free text only. A person can always type their own. */
  choices: string[];
}

export type BuildReply =
  | { kind: 'plan'; plan: BuildPlan }
  | { kind: 'questions'; questions: ClarifyQuestion[] };

export const MAX_QUESTIONS = 3;
const MAX_CHOICES = 5;

/**
 * Read the model's reply as either questions or a plan. Questions are
 * taken only when asked for (`allowQuestions`: the first round, with
 * no answers yet) and only when the reply has no layer or form, so a
 * model that asks and plans in one breath gets its plan. A reply that
 * is only questions after the person already answered is not a plan,
 * and is refused like any other unusable reply.
 */
export function parseBuildReply(
  raw: string,
  catalog: CatalogLayer[],
  allowQuestions: boolean,
): BuildReply {
  if (allowQuestions) {
    const root = asRecord(extractJsonObject(raw));
    const questions = root ? readQuestions(root.questions) : [];
    const hasPlanParts =
      root !== null &&
      ((Array.isArray(root.layers) && root.layers.length > 0) || asRecord(root.form) !== null);
    if (questions.length > 0 && !hasPlanParts) return { kind: 'questions', questions };
  }
  return { kind: 'plan', plan: parseBuildPlan(raw, catalog) };
}

function readQuestions(value: unknown): ClarifyQuestion[] {
  if (!Array.isArray(value)) return [];
  const out: ClarifyQuestion[] = [];
  for (const entry of value.slice(0, MAX_QUESTIONS)) {
    const row = asRecord(entry);
    const questionText = text(row ? row.text : entry, 200);
    if (!questionText) continue;
    const choices: string[] = [];
    for (const choice of Array.isArray(row?.choices) ? (row.choices as unknown[]).slice(0, MAX_CHOICES) : []) {
      const label = text(choice, 80);
      if (label && !choices.includes(label)) choices.push(label);
    }
    out.push({ id: `q${out.length + 1}`, text: questionText, choices });
  }
  return out;
}

export function parseBuildPlan(raw: string, catalog: CatalogLayer[]): BuildPlan {
  const root = asRecord(extractJsonObject(raw));
  if (!root) throw new UnusablePlanError('The model plan was not an object.');

  const catalogById = new Map(catalog.map((layer) => [layer.id, layer]));
  const layers: BuildLayer[] = [];
  const seenRefs = new Set<string>();
  const rawLayers = Array.isArray(root.layers) ? root.layers.slice(0, 4) : [];

  for (const entry of rawLayers) {
    const row = asRecord(entry);
    if (!row) continue;
    const title = text(row.title, 120);
    const ref = slug(text(row.ref, 40) || title, `layer_${layers.length + 1}`);
    if (seenRefs.has(ref)) continue;
    seenRefs.add(ref);

    const reuseId = text(row.reuseItemId, 80);
    const known = reuseId ? catalogById.get(reuseId) : undefined;
    if (reuseId && !known) {
      throw new UnusablePlanError('The plan named a layer this account cannot use.');
    }
    if (known) {
      layers.push({
        ref,
        title: title || known.title,
        geometry: known.geometry,
        fields: [],
        reuse: { itemId: known.id, layerKey: known.layerKey },
      });
      continue;
    }

    const geometry = text(row.geometry, 16);
    if (!GEOMETRIES.has(geometry as LayerGeometry)) continue;
    const fields: BuildField[] = [];
    const seenFields = new Set<string>();
    const rawFields = Array.isArray(row.fields) ? row.fields.slice(0, 12) : [];
    for (const field of rawFields) {
      const f = asRecord(field);
      if (!f) continue;
      const label = text(f.label, 80);
      const name = slug(text(f.name, 40) || label, '');
      const type = text(f.type, 16);
      if (!name || !FIELD_NAME.test(name) || seenFields.has(name)) continue;
      if (!FIELD_TYPES.has(type as BuildField['type'])) continue;
      seenFields.add(name);
      fields.push({ name, label: label || name, type: type as BuildField['type'] });
    }
    if (!title) continue;
    layers.push({
      ref,
      title,
      geometry: geometry as LayerGeometry,
      fields,
      reuse: null,
    });
  }

  const notDone: PlanNote[] = [];
  const layerRefs = new Set(layers.map((layer) => layer.ref));
  const fieldsByRef = new Map<string, FieldInfo>();
  for (const layer of layers) {
    fieldsByRef.set(layer.ref, fieldInfo(layer, catalogById));
  }
  let map: BuildMap | null = null;
  const rawMap = asRecord(root.map);
  if (rawMap) {
    const title = text(rawMap.title, 120);
    const mapLayers: BuildMapLayer[] = [];
    const rawMapLayers = Array.isArray(rawMap.layers) ? rawMap.layers.slice(0, 4) : [];
    for (const entry of rawMapLayers) {
      const row = asRecord(entry);
      if (!row) continue;
      const ref = text(row.ref, 40);
      if (!layerRefs.has(ref)) continue;
      const color = text(row.color, 7);
      const layer = layers.find((candidate) => candidate.ref === ref)!;
      const info = fieldsByRef.get(ref)!;
      mapLayers.push({
        ref,
        color: HEX.test(color) ? color : COLORS[mapLayers.length % COLORS.length]!,
        renderer: soft(() => parseRenderer(row.renderer, ref, info), { kind: 'simple' }, notDone),
        extrusion: soft(() => parseExtrusion(row.extrusion, ref, layer, info), null, notDone),
      });
    }
    if (mapLayers.length === 0) {
      for (const layer of layers) {
        mapLayers.push({
          ref: layer.ref,
          color: COLORS[mapLayers.length % COLORS.length]!,
          renderer: { kind: 'simple' },
          extrusion: null,
        });
      }
    }
    const center = readCenter(rawMap.center);
    const zoomRaw = typeof rawMap.zoom === 'number' ? rawMap.zoom : 10;
    const hasExtrusion = mapLayers.some((layer) => layer.extrusion);
    if (title && mapLayers.length > 0) {
      map = {
        title,
        center,
        zoom: Math.min(18, Math.max(1, Math.round(zoomRaw))),
        pitch: soft(
          () => readAngle(rawMap.pitch, 0, MAX_PITCH, 'pitch', hasExtrusion ? DEFAULT_3D_PITCH : 0),
          hasExtrusion ? DEFAULT_3D_PITCH : 0,
          notDone,
        ),
        bearing: soft(() => readAngle(rawMap.bearing, -180, 180, 'bearing', 0), 0, notDone),
        layers: mapLayers,
      };
    }
  }

  let form: BuildForm | null = null;
  const rawForm = asRecord(root.form);
  if (rawForm) {
    const title = text(rawForm.title, 120);
    const layerRefRaw = text(rawForm.layerRef, 40);
    const layerRef = layerRefs.has(layerRefRaw) ? layerRefRaw : null;
    const questions: BuildQuestion[] = [];
    const seenQ = new Set<string>();
    const rawQuestions = Array.isArray(rawForm.questions)
      ? rawForm.questions.slice(0, 12)
      : [];
    for (const entry of rawQuestions) {
      const row = asRecord(entry);
      if (!row) continue;
      const label = text(row.label, 120);
      const type = text(row.type, 20);
      if (!label || !QUESTION_TYPES.has(type as BuildQuestionType)) continue;
      const id = slug(text(row.id, 40) || label, `q_${questions.length + 1}`);
      if (seenQ.has(id)) continue;
      seenQ.add(id);
      const choices: Array<{ value: string; label: string }> = [];
      if (type === 'select-one' && Array.isArray(row.choices)) {
        for (const choice of row.choices.slice(0, 12)) {
          const c = asRecord(choice);
          if (!c) continue;
          const choiceLabel = text(c.label, 80);
          const value = slug(text(c.value, 40) || choiceLabel, '');
          if (!choiceLabel || !value) continue;
          choices.push({ value, label: choiceLabel });
        }
      }
      if (type === 'select-one' && choices.length === 0) continue;
      questions.push({
        id,
        type: type as BuildQuestionType,
        label,
        required: row.required === true,
        choices,
      });
    }
    if (title && questions.length > 0) {
      form = { title, layerRef, questions };
    }
  }

  let app: BuildApp | null = null;
  const rawApp = asRecord(root.app);
  if (rawApp && map) {
    const title = text(rawApp.title, 120);
    if (title) {
      const widgets = parseWidgets(rawApp.widgets, layerRefs, notDone);
      const kinds = widgets.map((widget) => widget.kind);
      if (kinds.some((kind) => CUSTOM_ONLY_WIDGETS.has(kind)) && kinds.includes('measure')) {
        // The custom app template has no measure tool. Say so, not nothing.
        notDone.push({
          source: 'server',
          text: 'The measure tool: an app with What\'s Here, search, a layer list or a basemap gallery cannot hold it yet. Add it in the app builder if you need it.',
        });
        widgets.splice(kinds.indexOf('measure'), 1);
      }
      app = { title, widgets };
    }
  }
  for (const entry of Array.isArray(root.notDone) ? root.notDone.slice(0, MAX_NOT_DONE) : []) {
    const record = asRecord(entry);
    // A note the server tagged as its own is worked out again from the plan
    // below, so one sent back by a client is not carried twice.
    if (record && record.source === 'server') continue;
    const line = text(record ? record.text : entry, 200);
    if (line) notDone.push({ source: 'model', text: line });
  }

  if (layers.length === 0 && !form) {
    throw new UnusablePlanError(
      'The plan did not include a layer or a form to create.',
    );
  }

  return {
    version: PLAN_VERSION,
    summary: text(root.summary, 400) || 'Build from your description.',
    layers,
    map,
    form,
    app,
    notDone: notDone.slice(0, MAX_NOTES),
  };
}

/**
 * The plan as a client holds and edits it: the same JSON shape the
 * model writes, so approving an edited plan is parsing it again with
 * the same checks, against the catalog as the approving caller sees
 * it. Nothing a client sends is trusted for more than the model's own
 * text would be. The server's notes are left out; they are worked out
 * again on the way back in.
 */
export function toWirePlan(plan: BuildPlan): Record<string, unknown> {
  return {
    version: plan.version,
    summary: plan.summary,
    layers: plan.layers.map((layer) => ({
      ref: layer.ref,
      title: layer.title,
      geometry: layer.geometry,
      fields: layer.fields,
      reuseItemId: layer.reuse ? layer.reuse.itemId : null,
    })),
    map: plan.map,
    form: plan.form,
    app: plan.app,
    notDone: plan.notDone.filter((note) => note.source === 'model').map((note) => note.text),
  };
}

export const MAX_PITCH = 85;
const DEFAULT_3D_PITCH = 55;
export const MAX_NOT_DONE = 8;
const MAX_NOTES = 16;
const MAX_UNIQUE_VALUES = 12;
const DEFAULT_UNIQUE_VALUES = 8;
const DEFAULT_CLASSES = 5;
const METHODS = new Set<BreakMethod>(['natural', 'quantile', 'equal']);
const APP_WIDGET_SET: ReadonlySet<string> = new Set(APP_WIDGETS);

export interface FieldInfo {
  geometry: LayerGeometry;
  names: Set<string>;
  numeric: Set<string>;
  /** True for a layer the build creates empty, so there is no data to measure yet. */
  isNew: boolean;
}

function fieldInfo(
  layer: BuildLayer,
  catalogById: Map<string, CatalogLayer>,
): FieldInfo {
  if (layer.reuse) {
    const known = catalogById.get(layer.reuse.itemId);
    const names = new Set(known?.fields ?? []);
    const numeric = new Set(
      Object.entries(known?.fieldTypes ?? {})
        .filter(([, type]) => type === 'number')
        .map(([name]) => name),
    );
    return { geometry: layer.geometry, names, numeric, isNew: false };
  }
  return {
    geometry: layer.geometry,
    names: new Set(layer.fields.map((field) => field.name)),
    numeric: new Set(
      layer.fields.filter((field) => field.type === 'number').map((field) => field.name),
    ),
    isNew: true,
  };
}

export function refuse(message: string): never {
  throw new UnusablePlanError(message);
}

function readCount(value: unknown, min: number, max: number, label: string, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    refuse(`The plan gave ${label} that is not a number.`);
  }
  const rounded = Math.round(value);
  if (rounded < min || rounded > max) {
    refuse(`The plan asked for ${rounded} ${label}; the limit is ${min} to ${max}.`);
  }
  return rounded;
}

export function parseRenderer(value: unknown, ref: string, info: FieldInfo): BuildRenderer {
  if (value === undefined || value === null) return { kind: 'simple' };
  const row = asRecord(value);
  if (!row) refuse(`The plan's style for "${ref}" was not an object.`);
  const kind = text(row.kind, 20);
  if (kind === 'simple') return { kind: 'simple' };
  if (kind !== 'class-breaks' && kind !== 'unique-values') {
    refuse(`The plan used a style "${kind}" for "${ref}". Use simple, class-breaks or unique-values.`);
  }
  const field = text(row.field, 60);
  if (!field || !info.names.has(field)) {
    refuse(`The plan styled "${ref}" by "${field}", which is not a field on that layer.`);
  }
  if (kind === 'unique-values') {
    return {
      kind: 'unique-values',
      field,
      maxValues: readCount(row.maxValues, 2, MAX_UNIQUE_VALUES, 'values', DEFAULT_UNIQUE_VALUES),
    };
  }
  if (!info.numeric.has(field)) {
    refuse(`The plan made class breaks from "${field}" on "${ref}", but that field is not a number.`);
  }
  const method = row.method === undefined || row.method === null ? 'natural' : text(row.method, 12);
  if (!METHODS.has(method as BreakMethod)) {
    refuse(`The plan used a break method "${method}". Use natural, quantile or equal.`);
  }
  const ramp = row.ramp === undefined || row.ramp === null ? DEFAULT_CLASS_BREAK_RAMP : text(row.ramp, 24);
  if (!Object.prototype.hasOwnProperty.call(CLASS_BREAK_RAMPS, ramp)) {
    refuse(
      `The plan used a color ramp "${ramp}". Use one of ${Object.keys(CLASS_BREAK_RAMPS).join(', ')}.`,
    );
  }
  return {
    kind: 'class-breaks',
    field,
    classes: readCount(row.classes, MIN_CLASSES, MAX_CLASSES, 'classes', DEFAULT_CLASSES),
    method: method as BreakMethod,
    ramp,
  };
}

export function parseExtrusion(
  value: unknown,
  ref: string,
  layer: BuildLayer,
  info: FieldInfo,
): BuildExtrusion | null {
  if (value === undefined || value === null) return null;
  const row = asRecord(value);
  if (!row) refuse(`The plan's 3D setting for "${ref}" was not an object.`);
  if (layer.geometry !== 'polygon') {
    refuse(`The plan made "${ref}" 3D, but only polygon layers can be raised.`);
  }
  const field = text(row.field, 60);
  if (!field || !info.names.has(field)) {
    refuse(`The plan raised "${ref}" by "${field}", which is not a field on that layer.`);
  }
  if (!info.numeric.has(field)) {
    refuse(`The plan raised "${ref}" by "${field}", but that field is not a number.`);
  }
  const unit = row.unit === undefined || row.unit === null ? 'meters' : text(row.unit, 10);
  if (unit !== 'meters' && unit !== 'feet') {
    refuse(`The plan gave the height unit "${unit}". Use meters or feet.`);
  }
  return { field, unit };
}

export function readAngle(
  value: unknown,
  min: number,
  max: number,
  label: string,
  fallback: number,
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    refuse(`The plan gave a map ${label} that is not a number.`);
  }
  if (value < min || value > max) {
    refuse(`The plan gave a map ${label} of ${value}; the limit is ${min} to ${max}.`);
  }
  return Math.round(value);
}

/** Run a check that may refuse; on a refusal keep going with a fallback and say why. */
export function soft<T>(read: () => T, fallback: T, notes: PlanNote[]): T {
  try {
    return read();
  } catch (err) {
    if (!(err instanceof UnusablePlanError)) throw err;
    notes.push({ source: 'server', text: `${err.message} It was left out.` });
    return fallback;
  }
}

function parseWidgets(
  value: unknown,
  layerRefs: Set<string>,
  notes: PlanNote[],
): BuildWidget[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    notes.push({
      source: 'server',
      text: 'The plan listed app widgets in a form that was not a list. They were left out.',
    });
    return [];
  }
  const out: BuildWidget[] = [];
  for (const entry of value.slice(0, 16)) {
    const record = asRecord(entry);
    const name = text(record ? record.kind : entry, 24);
    if (!APP_WIDGET_SET.has(name)) {
      notes.push({
        source: 'server',
        text: `The plan asked for an app widget "${name}", which is not one of ${APP_WIDGETS.join(', ')}. It was left out.`,
      });
      continue;
    }
    const kind = name as AppWidget;
    if (out.some((widget) => widget.kind === kind)) continue;
    const layerRef = record ? text(record.layerRef, 40) : '';
    out.push({
      kind,
      ...(kind === 'attribute-table' && layerRef && layerRefs.has(layerRef) ? { layerRef } : {}),
    });
  }
  return out;
}

function readCenter(value: unknown): [number, number] {
  if (!Array.isArray(value) || value.length < 2) return [-98.5795, 39.8283];
  const lng = value[0];
  const lat = value[1];
  if (typeof lng !== 'number' || typeof lat !== 'number') return [-98.5795, 39.8283];
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return [-98.5795, 39.8283];
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) return [-98.5795, 39.8283];
  return [lng, lat];
}
