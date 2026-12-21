// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';

/**
 * A person's own offline area (one they chose on the phone) has an id
 * that starts with this. Owner-drawn areas have uuid ids, so the prefix
 * is how the item-save prune and the file route tell them apart without
 * a join.
 */
export const PERSONAL_AREA_PREFIX = 'u-';

/** Most personal areas one person keeps on one collection. */
export const PERSONAL_AREAS_PER_USER = 20;
/** Most of one person's personal builds that may be queued or running. */
export const PERSONAL_ACTIVE_BUILDS = 2;
/** Days an unused personal area is kept. */
export const PERSONAL_AREA_KEEP_DAYS = 30;

/** Degrees. Boxes are rounded outward to this grid so near-identical boxes become one. */
const SNAP = 0.01;

/**
 * Round a box outward to a fixed grid. Two crews who drag the box over
 * the same park end up with the same box, so they share one built file
 * instead of making two. Outward, so the person never loses ground they
 * drew.
 */
export function snapBbox(
  bbox: [number, number, number, number],
): [number, number, number, number] {
  const down = (v: number) => Math.floor(v / SNAP + 1e-9) * SNAP;
  const up = (v: number) => Math.ceil(v / SNAP - 1e-9) * SNAP;
  const r = (v: number) => Math.round(v * 100) / 100;
  return [
    Math.max(-180, r(down(bbox[0]))),
    Math.max(-90, r(down(bbox[1]))),
    Math.min(180, r(up(bbox[2]))),
    Math.min(90, r(up(bbox[3]))),
  ];
}

/**
 * The same snapped box and detail levels always give the same id. The
 * imagery level joins the key only when it is set, so an area chosen
 * before imagery had its own level keeps its id.
 */
export function personalAreaId(
  bbox: [number, number, number, number],
  maxZoom: number,
  imageryMaxZoom?: number,
): string {
  const key = `${bbox.join(',')}|${maxZoom}` + (imageryMaxZoom === undefined ? '' : `|i${imageryMaxZoom}`);
  return PERSONAL_AREA_PREFIX + createHash('sha256').update(key).digest('hex').slice(0, 20);
}

export function isPersonalAreaId(id: string): boolean {
  return id.startsWith(PERSONAL_AREA_PREFIX);
}

/** The imagery level the phone apps ask for at Standard detail (Close up asks for 18). */
export const OFFLINE_STANDARD_IMAGERY_ZOOM = 16;

/** The requested level, held to the source's own deepest level (never below [floor]). */
export function clampZoom(requested: number, ceiling: number | undefined, floor: number): number {
  return Math.max(floor, ceiling === undefined ? requested : Math.min(requested, ceiling));
}
