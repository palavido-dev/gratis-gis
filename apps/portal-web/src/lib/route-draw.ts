// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  MAX_ROUTE_STOPS,
  MIN_ROUTE_STOPS,
  ROUTE_PROFILES,
  lineLengthMeters,
  roundCoord,
  routeProblem,
  routeProfileOf,
  type RouteProfile,
} from '@gratis-gis/form-schema';

/**
 * The state of a route answer on the web form: numbered stops and a way of travelling. The road line is never made
 * here: the portal draws it when the record is saved, and what the form shows between the stops is a straight line,
 * labelled as one.
 */
export type LngLat = [number, number];
export interface RouteState {
  stops: LngLat[];
  profile: RouteProfile;
}

/** What the portal says about a saved route's line: drawn on roads, still to be drawn, or kept as straight segments. */
export type RouteLineState = 'engine' | 'pending' | 'straight';

const isLngLat = (p: unknown): p is LngLat =>
  Array.isArray(p) && p.length >= 2 && typeof p[0] === 'number' && typeof p[1] === 'number' && Number.isFinite(p[0]) && Number.isFinite(p[1]);

/** The most stops a question allows: its own limit, never above 10. */
export function routeMax(questionMax?: number): number {
  return Math.min(MAX_ROUTE_STOPS, questionMax !== undefined && questionMax >= MIN_ROUTE_STOPS ? Math.floor(questionMax) : MAX_ROUTE_STOPS);
}

/** The fewest stops: the question's own, never below 2 and never above its most. */
export function routeMin(questionMin: number | undefined, max: number): number {
  return Math.min(max, Math.max(MIN_ROUTE_STOPS, questionMin !== undefined ? Math.floor(questionMin) : MIN_ROUTE_STOPS));
}

/**
 * The ways of travelling to offer: the question's own list (in its order) cut down to what the portal can route. When
 * the question names none, everything the portal can route. Never empty unless the portal can route nothing.
 */
export function offeredProfiles(asked: readonly string[] | undefined, available: readonly RouteProfile[]): RouteProfile[] {
  const wanted = (asked ?? []).map(routeProfileOf).filter((p): p is RouteProfile => p !== null);
  const list = wanted.length > 0 ? Array.from(new Set(wanted)) : [...ROUTE_PROFILES];
  return list.filter((p) => available.includes(p));
}

/** The way of travelling a new route starts with: the question's own choice if it is offered, else the first offered. */
export function startProfile(questionProfile: unknown, offered: readonly RouteProfile[]): RouteProfile {
  const own = routeProfileOf(questionProfile);
  if (own !== null && offered.includes(own)) return own;
  return offered[0] ?? 'auto';
}

/** The stops and mode a stored answer holds, or null when it holds no usable stops. */
export function answerToRoute(value: unknown, fallbackProfile: RouteProfile = 'auto'): RouteState | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as { waypoints?: unknown; profile?: unknown };
  if (!Array.isArray(v.waypoints)) return null;
  const stops = v.waypoints.filter(isLngLat).map((p): LngLat => [p[0], p[1]]);
  if (stops.length === 0) return null;
  return { stops, profile: routeProfileOf(v.profile) ?? fallbackProfile };
}

/** The answer the form keeps: only what the person chose (the portal adds the line, its length and its state). */
export function routeToAnswer(state: RouteState | null): { waypoints: LngLat[]; profile: RouteProfile } | null {
  if (!state || state.stops.length === 0) return null;
  return { waypoints: state.stops.map((p): LngLat => [roundCoord(p[0]), roundCoord(p[1])]), profile: state.profile };
}

export function addStop(state: RouteState, point: LngLat, max: number): RouteState {
  if (state.stops.length >= max) return state;
  return { ...state, stops: [...state.stops, point] };
}

export function replaceStop(state: RouteState, index: number, point: LngLat): RouteState {
  if (index < 0 || index >= state.stops.length) return state;
  return { ...state, stops: state.stops.map((p, i) => (i === index ? point : p)) };
}

export function removeStop(state: RouteState, index: number): RouteState {
  if (index < 0 || index >= state.stops.length) return state;
  return { ...state, stops: state.stops.filter((_, i) => i !== index) };
}

/** Moves a stop from one place in the order to another. */
export function moveStop(state: RouteState, from: number, to: number): RouteState {
  const n = state.stops.length;
  if (from === to || from < 0 || to < 0 || from >= n || to >= n) return state;
  const stops = [...state.stops];
  const [moved] = stops.splice(from, 1);
  stops.splice(to, 0, moved!);
  return { ...state, stops };
}

/** Why this route cannot be kept yet (too few stops, two in a row on the same spot), or null. */
export function routeStopsProblem(state: RouteState | null, min: number, max: number, offered: readonly RouteProfile[]): string | null {
  if (!state) return null;
  return routeProblem(routeToAnswer(state), { min, max, profiles: offered });
}

/** The length in metres of the straight segments between the stops, for the readout while no road line exists. */
export function straightLengthMeters(state: RouteState): number {
  return lineLengthMeters(state.stops);
}

/** What the portal has recorded about the line of a saved route, or null for an answer that was never saved. */
export function lineStateOf(value: unknown): RouteLineState | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const s = (value as { routeState?: unknown }).routeState;
  return s === 'engine' || s === 'pending' || s === 'straight' ? s : null;
}

/** The saved road line's length in metres and time in seconds, when the portal drew one. */
export function lineFigures(value: unknown): { meters: number; seconds: number } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as { distanceMeters?: unknown; durationSec?: unknown; routeState?: unknown };
  if (v.routeState !== 'engine') return null;
  if (typeof v.distanceMeters !== 'number' || !Number.isFinite(v.distanceMeters)) return null;
  if (typeof v.durationSec !== 'number' || !Number.isFinite(v.durationSec)) return null;
  return { meters: v.distanceMeters, seconds: v.durationSec };
}

/**
 * Whether a road preview asked for `asked` still belongs on screen: the stops and the way of travelling are the same.
 * An answer that comes back after a stop was added, moved, removed or reordered, or the mode changed, is dropped.
 */
export function previewStillFits(asked: RouteState | null, current: RouteState | null): boolean {
  return JSON.stringify(routeToAnswer(asked)) === JSON.stringify(routeToAnswer(current));
}
