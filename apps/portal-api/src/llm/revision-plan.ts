// SPDX-License-Identifier: AGPL-3.0-or-later
import type { MapData, MapLayerRenderer } from '@gratis-gis/shared-types';

import {
  HEX,
  MAX_NOT_DONE,
  MAX_PITCH,
  UnusablePlanError,
  asRecord,
  extractJsonObject,
  parseExtrusion,
  parseRenderer,
  readAngle,
  soft,
  text,
  type BuildExtrusion,
  type BuildLayer,
  type BuildRenderer,
  type FieldInfo,
  type PlanNote,
} from './build-plan.js';

/** The revision shape a stored or edited revision is read back under. */
export const REVISION_VERSION = 1;
const MAX_LAYER_CHANGES = 12;
const DEFAULT_3D_PITCH = 55;

/** A map layer the revision may change, with what its data holds. */
export interface RevisableLayer {
  /** The map layer's id inside the map. */
  id: string;
  title: string;
  info: FieldInfo;
}

export interface LayerChange {
  layerId: string;
  /** One new color for the layer, or null to leave it. */
  color: string | null;
  /** A new style, or null to leave it. */
  renderer: BuildRenderer | null;
  /** A new 3D height, 'off' to flatten the layer, or null to leave it. */
  extrusion: BuildExtrusion | 'off' | null;
}

export interface MapRevision {
  version: typeof REVISION_VERSION;
  summary: string;
  /** A new map title, or null. */
  title: string | null;
  pitch: number | null;
  bearing: number | null;
  layers: LayerChange[];
  /** What was asked for and not done, with who said so. */
  notDone: PlanNote[];
}

/**
 * Read a revision from model text or from a client's edited copy, with
 * every check. Anything it cannot use is left out with a note, so one
 * bad part does not lose the others.
 */
export function parseRevision(raw: string, known: Map<string, RevisableLayer>): MapRevision {
  const root = asRecord(extractJsonObject(raw));
  if (!root) throw new UnusablePlanError('The model did not return a change.');
  const notDone: PlanNote[] = [];

  const rawLayers = Array.isArray(root.layers) ? root.layers.slice(0, MAX_LAYER_CHANGES) : [];
  const layers: LayerChange[] = [];
  const seen = new Set<string>();
  for (const entry of rawLayers) {
    const row = asRecord(entry);
    if (!row) continue;
    const layerId = text(row.layerId, 80);
    const target = known.get(layerId);
    if (!target) {
      notDone.push({
        source: 'server',
        text: `A change named a layer "${layerId}" that is not in this map. It was left out.`,
      });
      continue;
    }
    if (seen.has(layerId)) continue;
    seen.add(layerId);
    const label = target.title;
    const color = soft(
      () => {
        if (row.color === undefined || row.color === null) return null;
        const value = text(row.color, 7);
        if (!HEX.test(value)) throw new UnusablePlanError(`The color for "${label}" was not a hex color like #21466e.`);
        return value.toLowerCase();
      },
      null,
      notDone,
    );
    const renderer =
      row.renderer === undefined || row.renderer === null
        ? null
        : soft(() => parseRenderer(row.renderer, label, target.info), null, notDone);
    const extrusion =
      row.extrusion === undefined || row.extrusion === null
        ? null
        : row.extrusion === 'off'
          ? ('off' as const)
          : soft(
              () =>
                parseExtrusion(row.extrusion, label, { geometry: target.info.geometry } as BuildLayer, target.info),
              null,
              notDone,
            );
    if (color || renderer || extrusion) layers.push({ layerId, color, renderer, extrusion });
  }

  const title = text(root.title, 120) || null;
  const pitch = soft(
    () => (root.pitch === undefined || root.pitch === null ? null : readAngle(root.pitch, 0, MAX_PITCH, 'pitch', 0)),
    null,
    notDone,
  );
  const bearing = soft(
    () => (root.bearing === undefined || root.bearing === null ? null : readAngle(root.bearing, -180, 180, 'bearing', 0)),
    null,
    notDone,
  );

  // The server's own notes are worked out again, never taken from a client.
  const modelNotes: PlanNote[] = [];
  for (const entry of Array.isArray(root.notDone) ? root.notDone.slice(0, MAX_NOT_DONE) : []) {
    const line = typeof entry === 'string' ? text(entry, 200) : '';
    if (line) modelNotes.push({ source: 'model', text: line });
  }
  return {
    version: REVISION_VERSION,
    summary: text(root.summary, 400),
    title,
    pitch,
    bearing,
    layers,
    notDone: [...notDone, ...modelNotes].slice(0, 16),
  };
}

/** The editable form of a revision: what a client sends back to approve. */
export function toWireRevision(revision: MapRevision): Record<string, unknown> {
  return {
    version: revision.version,
    summary: revision.summary,
    title: revision.title,
    pitch: revision.pitch,
    bearing: revision.bearing,
    layers: revision.layers,
    notDone: revision.notDone.filter((note) => note.source === 'model').map((note) => note.text),
  };
}

/** True when a revision would change nothing. */
export function isEmptyRevision(revision: MapRevision): boolean {
  return (
    revision.layers.length === 0 &&
    revision.title === null &&
    revision.pitch === null &&
    revision.bearing === null
  );
}

/** A revision that, against this map, changes nothing at all. */
export function changesNothing(changes: RevisionChange[]): boolean {
  return changes.length === 0;
}

/**
 * The map as it would be after the revision. Works on a copy and
 * touches only what the revision names. `measured` holds the styles
 * worked out from the data, by layer id; a style that could not be
 * measured is missing and the layer keeps what it had.
 */
export function applyRevision(
  data: MapData,
  revision: MapRevision,
  measured: Map<string, MapLayerRenderer | null>,
  notes: PlanNote[],
): MapData {
  const next = structuredClone(data);
  if (revision.pitch !== null) next.pitch = revision.pitch;
  if (revision.bearing !== null) next.bearing = revision.bearing;
  let raised = false;
  for (const change of revision.layers) {
    const layer = next.layers.find((entry) => entry.id === change.layerId);
    if (!layer) continue;
    if (change.color) {
      layer.style.point.color = change.color;
      layer.style.line.color = change.color;
      layer.style.polygon.fillColor = change.color;
      layer.style.polygon.strokeColor = change.color;
    }
    if (change.renderer) {
      if (change.renderer.kind === 'simple') {
        layer.renderer = { kind: 'simple' };
      } else {
        const got = measured.get(change.layerId);
        if (got) layer.renderer = got;
        else {
          notes.push({
            source: 'server',
            text: `The style for "${layer.title}" could not be worked out from its data, so it was left as it was.`,
          });
        }
      }
    }
    if (change.extrusion === 'off') {
      if (layer.style.polygon.extrusion) layer.style.polygon.extrusion.enabled = false;
    } else if (change.extrusion) {
      layer.style.polygon.extrusion = {
        enabled: true,
        heightField: change.extrusion.field,
        heightMultiplier: change.extrusion.unit === 'feet' ? 0.3048 : 1,
      };
      raised = true;
    }
  }
  // A raised layer seen from straight above looks flat.
  if (raised && revision.pitch === null && !(next.pitch && next.pitch > 0)) {
    next.pitch = DEFAULT_3D_PITCH;
  }
  return next;
}

/** How a layer is raised: by which field, in which unit. */
export interface RaisedValue {
  field: string;
  /** 'scaled' is any other multiplier, such as one set by hand in the map editor. */
  unit: 'meters' | 'feet' | 'scaled';
  multiplier: number;
}

/** What a layer's style is, in terms a person can read and a client can translate. */
export interface StyleValue {
  kind: 'simple' | 'class-breaks' | 'unique-values';
  field?: string;
  /** Number of classes, for class breaks. */
  classes?: number;
}

/**
 * One change a person is shown, one line each: a map-wide setting or one
 * thing about one layer. The list is never cut off, since there is at most
 * one line per kind per layer.
 */
export type RevisionChange =
  | { scope: 'app'; what: 'widget-added' | 'widget-removed'; widget: string }
  | { scope: 'item'; what: 'title'; before: string; after: string }
  | { scope: 'map'; what: 'pitch' | 'bearing'; before: number; after: number }
  | { scope: 'layer'; layerId: string; layerTitle: string; what: 'color'; before: string; after: string }
  | { scope: 'layer'; layerId: string; layerTitle: string; what: 'style'; before: StyleValue; after: StyleValue }
  | {
      scope: 'layer';
      layerId: string;
      layerTitle: string;
      what: 'extrusion';
      before: RaisedValue | null;
      after: RaisedValue | null;
    };

function styleOf(renderer: MapData['layers'][number]['renderer']): StyleValue {
  if (renderer.kind === 'class-breaks') {
    return { kind: 'class-breaks', field: renderer.field, classes: renderer.colors.length };
  }
  if (renderer.kind === 'unique-values') return { kind: 'unique-values', field: renderer.field };
  return { kind: 'simple' };
}

function raisedBy(layer: MapData['layers'][number]): RaisedValue | null {
  const extrusion = layer.style.polygon.extrusion;
  if (!extrusion?.enabled) return null;
  return {
    field: extrusion.heightField,
    unit:
      (extrusion.heightMultiplier ?? 1) === 1
        ? 'meters'
        : extrusion.heightMultiplier === 0.3048
          ? 'feet'
          : 'scaled',
    multiplier: extrusion.heightMultiplier ?? 1,
  };
}

/** The four color slots a layer color writes. */
function colorSlots(layer: MapData['layers'][number]): string[] {
  return [
    layer.style.polygon.fillColor,
    layer.style.point.color,
    layer.style.line.color,
    layer.style.polygon.strokeColor,
  ];
}

/** Everything that differs between the map now and the map after the revision. */
export function describeChanges(
  before: MapData,
  after: MapData,
  titleBefore: string,
  titleAfter: string | null,
): RevisionChange[] {
  const out: RevisionChange[] = [];
  if (titleAfter && titleAfter !== titleBefore) {
    out.push({ scope: 'item', what: 'title', before: titleBefore, after: titleAfter });
  }
  if ((before.pitch ?? 0) !== (after.pitch ?? 0)) {
    out.push({ scope: 'map', what: 'pitch', before: before.pitch ?? 0, after: after.pitch ?? 0 });
  }
  if ((before.bearing ?? 0) !== (after.bearing ?? 0)) {
    out.push({ scope: 'map', what: 'bearing', before: before.bearing ?? 0, after: after.bearing ?? 0 });
  }
  for (const layer of after.layers) {
    const old = before.layers.find((entry) => entry.id === layer.id);
    if (!old) continue;
    const ref = { layerId: layer.id, layerTitle: layer.title, scope: 'layer' as const };
    // Every slot a color writes is compared, so a change to only the point or
    // line color still shows. The line names the first slot that moved.
    const slotsBefore = colorSlots(old);
    const slotsAfter = colorSlots(layer);
    const moved = slotsAfter.findIndex((value, index) => value !== slotsBefore[index]);
    if (moved >= 0) {
      out.push({ ...ref, what: 'color', before: slotsBefore[moved]!, after: slotsAfter[moved]! });
    }
    if (JSON.stringify(old.renderer) !== JSON.stringify(layer.renderer)) {
      out.push({ ...ref, what: 'style', before: styleOf(old.renderer), after: styleOf(layer.renderer) });
    }
    if (JSON.stringify(raisedBy(old)) !== JSON.stringify(raisedBy(layer))) {
      out.push({ ...ref, what: 'extrusion', before: raisedBy(old), after: raisedBy(layer) });
    }
  }
  return out;
}
