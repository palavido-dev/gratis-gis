// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Pure helpers for Admin > Get map data (design: plan/tile-download-design.md).
 * The service runs the pmtiles CLI; this file holds everything about its
 * arguments and output that can be checked without running it.
 */

/** Bounds in degrees: west, south, east, north. */
import { resolve, sep } from 'node:path';

export type Bbox = [number, number, number, number];

/** Highest detail an admin may ask for. 15 is building outlines. */
export const MAX_ZOOM_LIMIT = 15;
export const DEFAULT_MAX_ZOOM = 14;

/** Extra room asked of the disk beyond the archive itself. */
export const DISK_MARGIN = 1.1;

export class TileDownloadInputError extends Error {}

/** A bbox from request input, or an error naming what is wrong. */
export function parseBbox(input: unknown): Bbox {
  if (!Array.isArray(input) || input.length !== 4 || input.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
    throw new TileDownloadInputError('Pick an area on the map first.');
  }
  const [w, s, e, n] = input as number[];
  if (w! < -180 || e! > 180 || s! < -85.06 || n! > 85.06) {
    throw new TileDownloadInputError('The area must be within -180 to 180 degrees east-west and -85 to 85 north-south.');
  }
  if (w! >= e! || s! >= n!) {
    throw new TileDownloadInputError('The area is empty. West must be less than east and south less than north.');
  }
  return [w!, s!, e!, n!];
}

export function parseMaxZoom(input: unknown): number {
  if (input === undefined || input === null || input === '') return DEFAULT_MAX_ZOOM;
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 || input > MAX_ZOOM_LIMIT) {
    throw new TileDownloadInputError(`Highest detail must be a whole number from 1 to ${MAX_ZOOM_LIMIT}.`);
  }
  return input;
}

/**
 * A file name for the archive: lowercase letters, digits and dashes,
 * ending in .pmtiles. Anything else becomes a dash, so the name can never
 * reach outside the import folder. Plain loops, not regular expressions
 * that backtrack, because the input comes from a request.
 */
export function safeArchiveName(input: unknown, fallback: string): string {
  const raw = (typeof input === 'string' ? input.slice(0, 200) : '').trim().toLowerCase();
  const stem = raw.endsWith('.pmtiles') ? raw.slice(0, -'.pmtiles'.length) : raw;
  let out = '';
  for (const ch of stem) {
    const ok = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
    if (ok) out += ch;
    else if (out.length > 0 && !out.endsWith('-')) out += '-';
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  out = out.slice(0, 80);
  while (out.endsWith('-')) out = out.slice(0, -1);
  return `${out || fallback}.pmtiles`;
}

/** `name` inside `dir`, or an error. The check is on the resolved path, so no name can climb out. */
export function pathInside(dir: string, name: string): string {
  const root = resolve(dir);
  const full = resolve(root, name);
  if (!full.startsWith(root + sep)) throw new TileDownloadInputError('That name is not allowed.');
  return full;
}

/** The pmtiles extract arguments for an area. Always from zoom 0, so the zoomed-out map works. */
export function extractArgs(source: string, output: string, bbox: Bbox, maxZoom: number, dryRun: boolean): string[] {
  return [
    'extract',
    source,
    output,
    `--bbox=${bbox.map((n) => Number(n.toFixed(6))).join(',')}`,
    '--minzoom=0',
    `--maxzoom=${maxZoom}`,
    ...(dryRun ? ['--dry-run'] : []),
  ];
}

const UNITS: Record<string, number> = { B: 1, kB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15 };

/** "1.1 kB" -> 1100. The tool prints decimal (SI) units. */
export function humanToBytes(text: string): number | null {
  const m = /^\s*([\d.]+)\s*([kMGTP]?B)\s*$/.exec(text);
  if (!m) return null;
  const unit = UNITS[m[2]!];
  const n = Number(m[1]);
  return unit && Number.isFinite(n) ? Math.round(n * unit) : null;
}

export interface DryRunResult {
  tiles: number;
  /** Size of the archive that would be written. */
  bytes: number;
}

/**
 * Read a `--dry-run` result. Both lines must be there: a changed tool
 * output returns null rather than a zero that would pass every size check.
 */
export function parseDryRun(output: string): DryRunResult | null {
  const t = /Region tiles\s+(\d+)/i.exec(output);
  const b = /for an archive size of\s+([\d.]+\s*[kMGTP]?B)/i.exec(output);
  if (!t?.[1] || !b?.[1]) return null;
  const bytes = humanToBytes(b[1]);
  const tiles = Number.parseInt(t[1], 10);
  if (bytes === null || !Number.isFinite(tiles)) return null;
  return { tiles, bytes };
}

/** The latest percent in the tool's progress output (it redraws one line with carriage returns). */
export function parseProgressPercent(output: string): number | null {
  const all = [...output.matchAll(/(\d{1,3})%/g)];
  const last = all[all.length - 1]?.[1];
  if (!last) return null;
  const n = Number.parseInt(last, 10);
  return n >= 0 && n <= 100 ? n : null;
}

/**
 * Free space a download needs on the import folder's disk. When the file
 * is imported afterwards, tile storage usually shares that disk and holds
 * a second copy while the first still exists, so ask for about twice.
 */
export function requiredDiskBytes(archiveBytes: number, importWhenDone = false): number {
  const copies = importWhenDone ? 2 * DISK_MARGIN : DISK_MARGIN;
  return Math.ceil(archiveBytes * copies) + 256 * 1024 * 1024;
}
