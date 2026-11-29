// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { ZipWriter, methodFor } from './zip-writer.js';

describe('ZipWriter', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zip-spec-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const python = (script: string, path: string): string =>
    execFileSync('python3', ['-I', '-c', script, path], { encoding: 'utf8' });

  it('writes an archive a standard reader accepts, with the right bytes', async () => {
    const path = join(dir, 'a.zip');
    const zip = new ZipWriter(path);
    const big = Buffer.alloc(300_000, 'abcdefghij');
    await zip.addBuffer('README.txt', 'hello éè world');
    await zip.addStream(
      'data/big.csv',
      Readable.from([big.subarray(0, 100_000), big.subarray(100_000)]),
    );
    await zip.addBuffer('photo.jpg', Buffer.from([1, 2, 3, 4]));
    await zip.addBuffer('empty.txt', '');
    await zip.finish();

    const out = python(
      'import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\n' +
        'print("|".join(f"{i.filename}:{len(z.read(i))}:{i.compress_type}" for i in z.infolist()))',
      path,
    );
    expect(out.trim()).toBe(
      ['README.txt:16:8', 'data/big.csv:300000:8', 'photo.jpg:4:0', 'empty.txt:0:8'].join('|'),
    );
    // Info-ZIP agrees.
    execFileSync('unzip', ['-tq', path]);
  });

  it('writes ZIP64 fields for large or numerous entries and readers still accept them', async () => {
    const path = join(dir, 'z64.zip');
    // A threshold of 1 byte forces the ZIP64 path for every entry.
    const zip = new ZipWriter(path, 1);
    await zip.addStream('a.txt', Readable.from([Buffer.from('zip64 payload')]), { size: 13 });
    await zip.addStream('b.bin', Readable.from([Buffer.alloc(70_000, 7)]), {
      size: 70_000,
      method: 0,
    });
    await zip.finish();
    const out = python(
      'import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\n' +
        'print(z.read("a.txt").decode(), len(z.read("b.bin")))',
      path,
    );
    expect(out.trim()).toBe('zip64 payload 70000');
    execFileSync('unzip', ['-tq', path]);
  });

  it('uses the ZIP64 end record past 65,535 entries', async () => {
    const path = join(dir, 'many.zip');
    const zip = new ZipWriter(path);
    for (let i = 0; i < 65_600; i += 1) await zip.addBuffer(`f/${i}.txt`, 'x');
    await zip.finish();
    const out = python(
      'import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nprint(len(z.namelist()), z.read("f/65599.txt").decode())',
      path,
    );
    expect(out.trim()).toBe('65600 x');
    execFileSync('unzip', ['-tq', path]);
  }, 120_000);

  it('refuses unsafe and duplicate names', async () => {
    const zip = new ZipWriter(join(dir, 'b.zip'));
    await expect(zip.addBuffer('../evil.txt', 'x')).rejects.toThrow(/unsafe/);
    await expect(zip.addBuffer('a//b.txt', 'x')).rejects.toThrow(/unsafe/);
    await zip.addBuffer('ok.txt', 'x');
    await expect(zip.addBuffer('ok.txt', 'y')).rejects.toThrow(/Duplicate/);
    await zip.finish();
    expect(readFileSync(join(dir, 'b.zip')).length).toBeGreaterThan(0);
  });

  it('stores files that are already compressed', () => {
    expect(methodFor('x/photo.JPG')).toBe(0);
    expect(methodFor('x/data.geojson')).toBe(8);
    expect(methodFor('noext')).toBe(8);
  });
});
