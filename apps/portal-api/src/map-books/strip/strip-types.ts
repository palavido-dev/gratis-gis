// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared types for strip map page cutting (map books, slice M1b).
//
// Kept in this folder on purpose: the grid and feature page math (slice
// M1) lives elsewhere and nothing here imports from it, so the two can
// land in either order.

/** A point or vector in a local plane, meters, x east and y north. */
export interface Vec {
  x: number;
  y: number;
}

import type { LonLat, PageFrame } from '@gratis-gis/shared-types';

export type { LonLat };

/** Which way the line runs on the page. */
export type StripDirection = 'across' | 'down';

/** Which end of a line is page 1. */
export type StripStartEnd = 'west' | 'north' | 'auto' | 'as-drawn';

export interface StripParams {
  /** Ground width of the map frame on the page, meters. */
  frameWidthM: number;
  /** Ground height of the map frame on the page, meters. */
  frameHeightM: number;
  /** "across" keeps the line running along the width, "down" along the height. Default across. */
  direction?: StripDirection;
  /** Share of the frame length kept as overlap at each end of a page. Default 0.1. */
  overlapFraction?: number;
  /** The line must stay inside this central share of the page height. Default 0.8. */
  bandFraction?: number;
  /** A page is never shortened below this share of the full page length. Default 0.4. */
  minLengthFraction?: number;
  /** Which end is page 1. Default west. */
  startEnd?: StripStartEnd;
  /** Swap the start end after the rule above is applied. */
  reverse?: boolean;
  /** Number of the first page. Default 1. */
  firstPageNumber?: number;
  /** Stop and report once a book would pass this many pages. */
  maxPages?: number;
  /** Longest stretch of one line cut in a single local frame, meters. Default 200000. */
  maxRunLengthM?: number;
  /** Give up with a StripTimeoutError once Date.now() passes this. */
  deadline?: number;
}

/** A bad setting passed to the cutter (as opposed to any other RangeError). */
export class StripInputError extends RangeError {}

/** Planning ran past its deadline. */
export class StripTimeoutError extends Error {}

export interface StripLineInput {
  /** Optional id, echoed back on the strip. */
  id?: string | undefined;
  /** Optional name for the "Line 2 of 5: name" header label. */
  name?: string | undefined;
  /** Vertices as [lon, lat]. */
  coordinates: LonLat[];
}

export type StripWarningCode =
  /** The line leaves the central band of the page (sharp bend, hairpin, tight spiral). */
  | 'line_off_center'
  /** Not enough room for the usual overlap along the line. */
  | 'overlap_reduced'
  /** The line just past the page cut is not fully inside the page. */
  | 'overlap_clipped'
  /** A gap may open between this page and a neighbor at the cut. */
  | 'cut_gap';

/** Where one page hands over to the next, perpendicular to the line. */
export interface StripCut {
  /** The cut point on the line. */
  point: LonLat;
  /** Both ends of the match line, half a page height from the line each side. */
  segment: [LonLat, LonLat];
  /** Distance along the strip, meters. */
  distanceM: number;
}

export interface StripPage {
  /** Number in the whole book (continues across strips). */
  pageNumber: number;
  /** 0 based index of the strip (line) this page belongs to. */
  stripIndex: number;
  /** 1 based position inside its strip. */
  indexInStrip: number;
  /** Page numbers of the neighbors along the line, null at the ends. */
  previousPage: number | null;
  nextPage: number | null;
  /** Center of the map frame. */
  center: LonLat;
  /**
   * Map bearing to render this page with: the compass direction (degrees
   * clockwise from true north, 0 to 360) that points up on the page.
   */
  mapBearingDeg: number;
  /** Compass direction of the chord the page was cut along (reading direction). */
  chordAzimuthDeg: number;
  /** Frame corners on the ground, in page order: top left, top right, bottom right, bottom left. */
  corners: [LonLat, LonLat, LonLat, LonLat];
  /** Ground size of the frame on the page, meters. */
  frameWidthM: number;
  frameHeightM: number;
  /** The part of the line this page is responsible for, meters along the strip. */
  startDistanceM: number;
  endDistanceM: number;
  /** The cut with the previous / next page, null at the ends of the line. */
  startCut: StripCut | null;
  endCut: StripCut | null;
  /** Overlap actually available beyond each cut along the page, meters. */
  overlapStartM: number;
  overlapEndM: number;
  warnings: StripWarningCode[];
}

export interface Strip {
  /** 0 based index of the line in the input. */
  index: number;
  id?: string | undefined;
  name?: string | undefined;
  /** "Line 2 of 5" style position, 1 based, and the total. */
  lineNumber: number;
  lineCount: number;
  /** The line as used, ordered so that page 1 is at its start. */
  coordinates: LonLat[];
  /** Length of the line, meters. */
  lengthM: number;
  pages: StripPage[];
  /** Why the line produced no pages, when it did not. */
  skipped?: 'too_few_points' | 'zero_length';
}

export interface StripBook {
  strips: Strip[];
  pages: StripPage[];
  /** True when maxPages was reached and cutting stopped early. */
  exceededMaxPages: boolean;
}

/** Page frame (the shared map book shape) for one strip page, so strip pages feed the back index and feature lookup. */
export function stripPageToFrame(page: StripPage, scaleDen: number): PageFrame {
  return {
    page: page.pageNumber,
    id: `s${page.stripIndex + 1}p${page.indexInStrip}`,
    center: page.center,
    ring: page.corners.slice(),
    bearing: page.mapBearingDeg,
    scaleDen,
    widthM: page.frameWidthM,
    heightM: page.frameHeightM,
  };
}
