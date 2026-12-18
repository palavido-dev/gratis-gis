// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Tap mode: a board of big "tap buttons" in the field apps (#1811).
 *
 * The collection's owner sets up the buttons ("Pothole", "Sign down",
 * "Tree, healthy"). One tap drops a point at the current GPS fix with
 * that button's preset values and no form. The board lives on the
 * collection (`DataCollectionData.tapButtons`), and one board may hold
 * buttons for several layers of the collection.
 *
 * One implementation, used by the portal settings page, the API (to
 * refuse a bad board) and the field engine (so Android and iOS build
 * the same record from the same button).
 *
 * Labels are short and unique inside the collection on purpose, so
 * they can double as spoken commands later (#1814).
 */

import type { FeatureField } from './data-layer';
import { evaluateFix, resolveRequiredAccuracy, type FixVerdict } from './gps-accuracy';
import { classifyGpsField, stampGpsMetadata, type GpsPosition } from './gps-metadata-stamp';
import { isServerStampedField } from './submission-stamp';

export const TAP_MAX_BUTTONS = 40;
export const TAP_MAX_LABEL = 40;
export const TAP_MAX_VALUES = 50;
export const TAP_MAX_TEXT_VALUE = 500;

export type TapButtonSize = 'normal' | 'large';
export const TAP_SIZES: readonly TapButtonSize[] = ['normal', 'large'];

/** A preset value: what a form answer for a text, number, yes/no or pick-list field holds. */
export type TapValue = string | number | boolean | null;

export interface TapButton {
  /** Stable id inside the collection; survives renames. */
  id: string;
  /** Short plain words shown on the button. Unique in the collection. */
  label: string;
  /** Button color as #rrggbb. Absent means the app's accent. */
  color?: string;
  /** `large` is about twice the height of `normal`. Absent means normal. */
  size?: TapButtonSize;
  /** Item id of the data layer the tap adds a record to. */
  dataLayerId: string;
  /** Sublayer key within a v3 data layer. */
  layerKey?: string;
  /** Field name to preset value. Fields not listed stay empty. */
  values: Record<string, TapValue>;
  /** Show the map to confirm the spot before saving (#1813). Off means save at once. */
  confirmOnMap?: boolean;
}

export interface TapBoardSetting {
  buttons: TapButton[];
  /** Open the collection on Tap mode instead of the map or form list. */
  defaultView?: boolean;
}

const HEX = /^#[0-9a-fA-F]{6}$/;

/**
 * A field a tap button may not preset: one the GPS stamp fills (a value already there would win over the
 * fix) or one the server stamps. A tap's accuracy columns must always come from the fix.
 */
export function isTapReservedField(name: string): boolean {
  return classifyGpsField(name) !== null || isServerStampedField(name);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Problems with a stored board, as short English messages. Empty means
 * fit to store. A board with no buttons is valid (Tap mode is off).
 */
export function tapBoardProblems(value: unknown): string[] {
  if (!isPlainObject(value)) return ['tapButtons must be an object.'];
  const out: string[] = [];
  for (const k of Object.keys(value)) {
    if (k !== 'buttons' && k !== 'defaultView') out.push(`tapButtons.${k} is not a known setting.`);
  }
  if (value.defaultView !== undefined && typeof value.defaultView !== 'boolean') {
    out.push('tapButtons.defaultView must be true or false.');
  }
  const buttons = value.buttons;
  if (!Array.isArray(buttons)) {
    out.push('tapButtons.buttons must be a list.');
    return out;
  }
  if (buttons.length > TAP_MAX_BUTTONS) {
    out.push(`A board holds up to ${TAP_MAX_BUTTONS} tap buttons.`);
    return out;
  }
  const ids = new Set<string>();
  const labels = new Set<string>();
  buttons.forEach((b, i) => {
    const at = `Tap button ${i + 1}`;
    if (!isPlainObject(b)) {
      out.push(`${at} must be an object.`);
      return;
    }
    if (typeof b.id !== 'string' || b.id.length === 0 || b.id.length > 64) {
      out.push(`${at} needs an id of up to 64 characters.`);
    } else if (ids.has(b.id)) {
      out.push(`${at} repeats the id ${b.id}.`);
    } else ids.add(b.id);
    const label = typeof b.label === 'string' ? b.label.trim() : '';
    if (label.length === 0 || label.length > TAP_MAX_LABEL) {
      out.push(`${at} needs a label of 1 to ${TAP_MAX_LABEL} characters.`);
    } else {
      const key = label.toLowerCase();
      if (labels.has(key)) out.push(`${at} repeats the label "${label}".`);
      labels.add(key);
    }
    if (b.color !== undefined && (typeof b.color !== 'string' || !HEX.test(b.color))) {
      out.push(`${at} color must look like #1a73e8.`);
    }
    if (b.size !== undefined && !(TAP_SIZES as readonly unknown[]).includes(b.size)) {
      out.push(`${at} size must be normal or large.`);
    }
    if (typeof b.dataLayerId !== 'string' || b.dataLayerId.length === 0) {
      out.push(`${at} needs a layer.`);
    }
    if (b.layerKey !== undefined && typeof b.layerKey !== 'string') {
      out.push(`${at} layerKey must be text.`);
    }
    if (b.confirmOnMap !== undefined && typeof b.confirmOnMap !== 'boolean') {
      out.push(`${at} confirmOnMap must be true or false.`);
    }
    if (!isPlainObject(b.values)) {
      out.push(`${at} values must be an object.`);
    } else {
      const entries = Object.entries(b.values);
      if (entries.length > TAP_MAX_VALUES) out.push(`${at} presets up to ${TAP_MAX_VALUES} fields.`);
      for (const [name, v] of entries) {
        const ok =
          v === null ||
          typeof v === 'boolean' ||
          (typeof v === 'number' && Number.isFinite(v)) ||
          (typeof v === 'string' && v.length <= TAP_MAX_TEXT_VALUE);
        if (!ok) out.push(`${at} has a preset for "${name}" that is not text, a number, yes/no or empty.`);
        else if (isTapReservedField(name)) {
          out.push(`${at} cannot preset "${name}": the GPS fix or the server fills that column.`);
        }
      }
    }
  });
  return out;
}

/** True when `value` is a board the API may store. */
export function isValidTapBoard(value: unknown): value is TapBoardSetting {
  return tapBoardProblems(value).length === 0;
}

/** The buttons of a collection's board, or none when it has no usable board. */
export function collectionTapButtons(
  data: { tapButtons?: TapBoardSetting | null } | null | undefined,
): TapButton[] {
  const board = data?.tapButtons;
  return board && isValidTapBoard(board) ? board.buttons : [];
}

/** True when the collection opens on Tap mode (a usable board with the default flag on). */
export function tapIsDefaultView(
  data: { tapButtons?: TapBoardSetting | null } | null | undefined,
): boolean {
  return collectionTapButtons(data).length > 0 && data?.tapButtons?.defaultView === true;
}

export interface TapFeature {
  geometry: { type: 'Point'; coordinates: [number, number] };
  properties: Record<string, unknown>;
  /** The fix against the requirement in force; `flag` is also stamped into the properties when the layer has the column. */
  verdict: FixVerdict;
  /** The requirement in force in metres (the stricter of the collection's and the device's), or null when none; for the warning's wording. */
  requiredM: number | null;
}

/**
 * The record one tap makes: a point at the fix, the button's presets,
 * and the GPS columns the layer declares (accuracy, below-requirement
 * flag and the rest). A preset for a field the layer does not have is
 * dropped, and so is one for a column the GPS stamp or the server fills, so the
 * accuracy columns always come from the fix. A bad fix is never refused here; it is flagged so the
 * record can be reviewed later.
 */
export function buildTapFeature(a: {
  button: TapButton;
  fields: FeatureField[];
  fix: GpsPosition;
  collectionRequiredM?: number | null;
  userRequiredM?: number | null;
}): TapFeature {
  const names = new Set(a.fields.map((f) => f.name));
  const presets: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a.button.values)) {
    if (names.has(k) && !isTapReservedField(k)) presets[k] = v;
  }
  const required = resolveRequiredAccuracy(a.collectionRequiredM, a.userRequiredM);
  const properties = stampGpsMetadata(a.fields, presets, a.fix, required);
  return {
    geometry: { type: 'Point', coordinates: [a.fix.lon, a.fix.lat] },
    properties,
    verdict: evaluateFix(a.fix.accuracyM, required),
    requiredM: required,
  };
}
