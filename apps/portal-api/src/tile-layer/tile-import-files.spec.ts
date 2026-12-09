// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The import folder (#1373) is the only place the server reads from:
// listing shows plain tile files only, and a request cannot name a
// path, a symlink or anything outside the folder.

import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ImportFileError,
  importDirFromEnv,
  listImportFiles,
  resolveImportFile,
} from './tile-import-files.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'tile-import-'));
  const dir = join(root, 'in');
  mkdirSync(dir);
  writeFileSync(join(dir, 'world.pmtiles'), 'abcd');
  writeFileSync(join(dir, 'notes.txt'), 'x');
  writeFileSync(join(dir, '.hidden.pmtiles'), 'x');
  mkdirSync(join(dir, 'sub.pmtiles'));
  writeFileSync(join(root, 'secret.pmtiles'), 'outside');
  symlinkSync(join(root, 'secret.pmtiles'), join(dir, 'link.pmtiles'));
  return { root, dir };
}

describe('importDirFromEnv', () => {
  it('is off when unset or blank', () => {
    expect(importDirFromEnv({})).toBeNull();
    expect(importDirFromEnv({ PORTAL_TILE_IMPORT_DIR: '  ' })).toBeNull();
    expect(importDirFromEnv({ PORTAL_TILE_IMPORT_DIR: '/tile-import' })).toBe('/tile-import');
  });
});

describe('listImportFiles', () => {
  it('lists regular tile files only', async () => {
    const { dir } = setup();
    const files = await listImportFiles(dir);
    expect(files.map((f) => f.name)).toEqual(['world.pmtiles']);
    expect(files[0]!.sizeBytes).toBe(4);
  });

  it('says so when the folder cannot be read', async () => {
    await expect(listImportFiles('/nonexistent-tile-import')).rejects.toBeInstanceOf(ImportFileError);
  });
});

describe('resolveImportFile', () => {
  it('resolves a plain file in the folder', async () => {
    const { dir } = setup();
    const r = await resolveImportFile(dir, 'world.pmtiles');
    expect(r.sizeBytes).toBe(4);
    expect(r.path.endsWith('world.pmtiles')).toBe(true);
  });

  it.each([
    '../secret.pmtiles',
    '..',
    '/etc/passwd',
    'sub/../world.pmtiles',
    'a\\b.pmtiles',
    'bad\0.pmtiles',
    '.hidden.pmtiles',
    'notes.txt',
    '',
    42,
    null,
  ])('refuses %p', async (name) => {
    const { dir } = setup();
    await expect(resolveImportFile(dir, name)).rejects.toBeInstanceOf(ImportFileError);
  });

  it('refuses a symlink, a folder and a missing file', async () => {
    const { dir } = setup();
    await expect(resolveImportFile(dir, 'link.pmtiles')).rejects.toBeInstanceOf(ImportFileError);
    await expect(resolveImportFile(dir, 'sub.pmtiles')).rejects.toBeInstanceOf(ImportFileError);
    await expect(resolveImportFile(dir, 'gone.pmtiles')).rejects.toMatchObject({ status: 404 });
  });
});
