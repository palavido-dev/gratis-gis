// SPDX-License-Identifier: AGPL-3.0-or-later
import type { GeoJsonGeometry } from '@gratis-gis/engine';

/** Source formats a layer can refresh from (#871). */
export const FEED_FORMATS = ['geojson', 'csv', 'kml', 'georss', 'arcgis'] as const;
export type FeedFormat = (typeof FEED_FORMATS)[number];

export const FEED_MODES = ['replace', 'upsert'] as const;
export type FeedMode = (typeof FEED_MODES)[number];

export const FEED_AUTH_PLACEMENTS = ['header', 'query'] as const;
export type FeedAuthPlacement = (typeof FEED_AUTH_PLACEMENTS)[number];

/** Shortest refresh interval. A feed polled every minute is a load, not a feed. */
export const FEED_MIN_INTERVAL_MINUTES = 5;
export const FEED_MAX_INTERVAL_MINUTES = 60 * 24 * 30;

/** Most features one refresh will read. Larger sources need the import wizard. */
export const FEED_MAX_FEATURES = 50_000;

/** Failures in a row before the owner is told. */
export const FEED_NOTIFY_AFTER_FAILURES = 3;

/** One feature read from a feed, before the layer's schema is applied. */
export interface FeedFeature {
  properties: Record<string, unknown>;
  geometry: GeoJsonGeometry | null;
}

/** Options only some formats read. Column names are matched without case. */
export interface FeedOptions {
  /** CSV: column holding the latitude. Detected when absent. */
  latField?: string;
  /** CSV: column holding the longitude. Detected when absent. */
  lonField?: string;
  /** CSV: column holding the shape as WKT. Detected when absent. */
  wktField?: string;
}

export interface ParsedFeed {
  features: FeedFeature[];
  /** Source column names seen, in order, for the field mapper. */
  columns: string[];
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Set a property whose name came from a remote feed or a saved map.
 * A name that could reach the object's prototype is dropped, and the
 * value is defined as an own property rather than assigned.
 */
export function setProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (UNSAFE_KEYS.has(key)) return;
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}
