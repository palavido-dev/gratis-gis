// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ArchiveError } from './archive-format.js';
import { ZipReader } from './zip-reader.js';

/**
 * A one-entry zip with a hand-made central directory, so the ZIP64
 * extra block can be made short, long or lying. The entry's 32-bit sizes
 * are 0xffffffff, so the reader must take them from the extra block.
 */
function zipWithExtra(extra: Buffer): Buffer {
  const name = Buffer.from('a.txt');
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);

  const cen = Buffer.alloc(46 + name.length + extra.length);
  cen.writeUInt32LE(0x02014b50, 0);
  cen.writeUInt32LE(0xffffffff, 20);
  cen.writeUInt32LE(0xffffffff, 24);
  cen.writeUInt16LE(name.length, 28);
  cen.writeUInt16LE(extra.length, 30);
  cen.writeUInt32LE(0, 42);
  name.copy(cen, 46);
  extra.copy(cen, 46 + name.length);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cen.length, 12);
  eocd.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, cen, eocd]);
}

function zip64Extra(declaredLen: number, values: bigint[]): Buffer {
  const b = Buffer.alloc(4 + values.length * 8);
  b.writeUInt16LE(0x0001, 0);
  b.writeUInt16LE(declaredLen, 2);
  values.forEach((v, i) => b.writeBigUInt64LE(v, 4 + i * 8));
  return b;
}

describe('ZipReader ZIP64 extra field', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zip-reader-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function open(buf: Buffer): Promise<ZipReader> {
    const path = join(dir, `z-${Math.random().toString(36).slice(2)}.zip`);
    await writeFile(path, buf);
    return ZipReader.open(path);
  }

  it('reads both sizes from a complete block', async () => {
    const r = await open(zipWithExtra(zip64Extra(16, [10n, 7n])));
    expect(r.entry('a.txt')).toMatchObject({ size: 10, compressedSize: 7 });
  });

  it('refuses a block too short for the fields the entry needs', async () => {
    // Needs two 8-byte values; the block holds one.
    await expect(open(zipWithExtra(zip64Extra(8, [10n])))).rejects.toMatchObject({
      name: 'ArchiveError',
      code: 'corrupt',
    });
  });

  it('refuses a block that claims more bytes than the entry has', async () => {
    await expect(open(zipWithExtra(zip64Extra(4000, [10n, 7n])))).rejects.toBeInstanceOf(ArchiveError);
  });

  it('refuses a block that runs off the end of the directory instead of a RangeError', async () => {
    // Declared long enough, but the directory ends after four bytes.
    const short = Buffer.alloc(4);
    short.writeUInt16LE(0x0001, 0);
    short.writeUInt16LE(16, 2);
    await expect(open(zipWithExtra(short))).rejects.toBeInstanceOf(ArchiveError);
  });
});
