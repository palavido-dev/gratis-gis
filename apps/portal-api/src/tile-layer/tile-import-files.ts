// SPDX-License-Identifier: AGPL-3.0-or-later
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';

import { detectOriginalFormat } from './tile-conversion.js';

/**
 * The import folder (#1373). An operator sets PORTAL_TILE_IMPORT_DIR
 * to one folder inside the container (mounted read-only is best).
 * Nothing outside it is ever read: the page lists that folder only,
 * names come from the listing, a request names a file and never a
 * path, and a symlink is neither listed nor followed.
 */

export interface ImportFile {
  name: string;
  sizeBytes: number;
  modifiedAt: string;
}

/** A file changed more recently than this may still be copying in. */
export const SETTLE_MS = 60_000;

export class ImportFileError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404,
  ) {
    super(message);
    this.name = 'ImportFileError';
  }
}

/** The folder from the environment, or null when the feature is off. */
export function importDirFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = (env.PORTAL_TILE_IMPORT_DIR ?? '').trim();
  return dir.length > 0 ? dir : null;
}

function isTileFileName(name: string): boolean {
  try {
    detectOriginalFormat(name);
    return true;
  } catch {
    return false;
  }
}

/** Regular files directly inside `dir` that GratisGIS could turn into a tile layer. */
export async function listImportFiles(dir: string): Promise<ImportFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    throw new ImportFileError('The import folder cannot be read.', 404);
  }
  const out: ImportFile[] = [];
  for (const name of names) {
    if (name.startsWith('.') || !isTileFileName(name)) continue;
    try {
      const st = await lstat(join(dir, name));
      if (!st.isFile()) continue; // symlinks, folders, devices
      out.push({ name, sizeBytes: st.size, modifiedAt: st.mtime.toISOString() });
    } catch {
      // Vanished between the listing and the stat.
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Absolute path of one file in the folder. `name` must be a bare
 * file name that is a regular file there, and its real path must sit
 * under the folder's real path.
 */
export async function resolveImportFile(
  dir: string,
  name: unknown,
): Promise<{ path: string; sizeBytes: number; mtimeMs: number }> {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > 255 ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    name.startsWith('.') ||
    !isTileFileName(name)
  ) {
    throw new ImportFileError('That is not a file in the import folder.', 400);
  }
  // Use the folder's own listing entry, never the requested text, to build
  // the path: the name must match an entry that is really there.
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    throw new ImportFileError('The import folder cannot be read.', 404);
  }
  const entry = entries.find((e) => e === name);
  if (entry === undefined) throw new ImportFileError('That file is not in the import folder.', 404);
  const path = join(dir, entry);
  try {
    const st = await lstat(path);
    if (!st.isFile()) throw new ImportFileError('That is not a file in the import folder.', 400);
    const root = await realpath(dir);
    const real = await realpath(path);
    if (!real.startsWith(root + sep)) {
      throw new ImportFileError('That is not a file in the import folder.', 400);
    }
    return { path: real, sizeBytes: st.size, mtimeMs: st.mtimeMs };
  } catch (err) {
    if (err instanceof ImportFileError) throw err;
    throw new ImportFileError('That file is not in the import folder.', 404);
  }
}
