// SPDX-License-Identifier: AGPL-3.0-or-later
import { MAX_BUFFER_DISTANCE_M, bufferDrawProblem, roundCoord } from '@gratis-gis/form-schema';

/**
 * The state of an area-buffer answer on the web form: one point and a distance. The stored polygon is drawn by the
 * server when the record is saved; the circle the person sees while choosing is only a preview of it.
 */
export type LngLat = [number, number];
export interface BufferState {
  point: LngLat;
  meters: number;
}

/** The widest distance a question allows: its own limit, never above what the server will draw. */
export function bufferMax(questionMax?: number): number {
  return Math.min(MAX_BUFFER_DISTANCE_M, questionMax !== undefined && questionMax > 0 ? questionMax : MAX_BUFFER_DISTANCE_M);
}

/** The distance a new buffer starts with: the question's default, else 100 m, within [1, max]. */
export function bufferStart(defaultMeters: number | undefined, max: number): number {
  const d = defaultMeters !== undefined && defaultMeters > 0 ? defaultMeters : 100;
  return Math.max(1, Math.min(d, max));
}

/** The point and distance a stored answer holds, or null when it holds neither (or no usable point). */
export function answerToBuffer(value: unknown): BufferState | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as { input?: unknown; distanceMeters?: unknown };
  const input = v.input as { type?: unknown; coordinates?: unknown } | null | undefined;
  if (!input || input.type !== 'Point' || !Array.isArray(input.coordinates)) return null;
  const [lon, lat] = input.coordinates as unknown[];
  if (typeof lon !== 'number' || typeof lat !== 'number' || !Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  if (typeof v.distanceMeters !== 'number' || !Number.isFinite(v.distanceMeters) || v.distanceMeters <= 0) return null;
  return { point: [lon, lat], meters: v.distanceMeters };
}

/** The answer the form keeps: only what the person chose (the server adds the polygon). */
export function bufferToAnswer(state: BufferState | null): { input: { type: 'Point'; coordinates: LngLat }; distanceMeters: number } | null {
  if (!state) return null;
  return {
    input: { type: 'Point', coordinates: [roundCoord(state.point[0]), roundCoord(state.point[1])] },
    distanceMeters: Math.round(state.meters * 10) / 10,
  };
}

/** Why this buffer cannot be drawn (it crosses the 180 degree line or reaches a pole), or null. */
export function bufferProblem(state: BufferState | null): string | null {
  return state ? bufferDrawProblem(state.point[0], state.point[1], state.meters) : null;
}

const EARTH_RADIUS_M = 6_371_008.8;

/** A closed ring of a circle of `meters` around a point, for the preview (the server draws the stored polygon). */
export function previewRing(state: BufferState, steps = 64): LngLat[] {
  const rad = Math.PI / 180;
  const d = state.meters / EARTH_RADIUS_M;
  const lat1 = state.point[1] * rad;
  const lon1 = state.point[0] * rad;
  const ring: LngLat[] = [];
  for (let i = 0; i < steps; i++) {
    const b = (2 * Math.PI * i) / steps;
    const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b));
    const lon2 = lon1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
    ring.push([lon2 / rad, lat2 / rad]);
  }
  ring.push(ring[0] as LngLat);
  return ring;
}

const FEET = 0.3048;

/** The slider holds a position from 0 to 1 on a log scale, so a small distance is as easy to set as a large one. */
export function metersToSlider(meters: number, max: number): number {
  if (max <= 1) return 1;
  return Math.min(1, Math.max(0, Math.log(Math.max(1, meters)) / Math.log(max)));
}

/**
 * The distance a slider position stands for, in tidy steps of the unit shown: whole metres below 100, then 5, 50 and 500;
 * or whole feet below 100, then 5, 50 and 500 feet, so the slider does not land on 344.5 ft.
 */
export function sliderToMeters(pos: number, max: number, imperial = false): number {
  const m = Math.exp(pos * Math.log(Math.max(1, max)));
  const unit = imperial ? FEET : 1;
  const v = m / unit;
  const step = v < 100 ? 1 : v < 1000 ? 5 : v < 10000 ? 50 : 500;
  const tidy = Math.round(v / step) * step * unit;
  // Rounding in feet can fall a hair under 1 m or over the maximum: the limits win.
  return Math.max(1, Math.min(max, Math.round(tidy * 10) / 10));
}

/** What a typed distance means: metres within [1, max] and whether it had to be pulled in, or null when it is no distance. */
export function parseDistance(text: string, imperial: boolean, max: number): { meters: number; clamped: 'max' | 'min' | null } | null {
  const n = Number(text.trim().replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) return null;
  const meters = Math.round(n * (imperial ? FEET : 1) * 10) / 10;
  if (meters > max) return { meters: max, clamped: 'max' };
  if (meters < 1) return { meters: 1, clamped: 'min' };
  return { meters, clamped: null };
}

/**
 * The distance a point is placed with: the one the person had, unless the question fixes it (then that one, and the
 * person is told it changed when it differs) or lowered its maximum below it (then the maximum, and they are told).
 */
export function distanceForPlacement(current: number, locked: number | null, max: number): { meters: number; note: 'locked' | 'max' | null } {
  if (locked !== null) return { meters: locked, note: Math.round(current * 10) / 10 !== locked ? 'locked' : null };
  if (current > max) return { meters: max, note: 'max' };
  return { meters: current, note: null };
}
