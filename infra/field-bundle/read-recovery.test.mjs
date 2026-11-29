// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { readOfflineRecovery, readZip, safeZipName } from './read-recovery.mjs';

// A valid bundle written by Python's zipfile (deflate), as an operator
// would get from a real phone export.
const dir = mkdtempSync(join(tmpdir(), 'gg-field-'));
const manifest = {
  kind: 'gratisgis-offline-recovery',
  version: 1,
  dataCollectionId: 'dep-1',
  records: [{ id: 'q1', op: 'insert', globalId: 'g1', geometry: { type: 'Point', coordinates: [1, 2] } }],
  files: [{ path: 'files/b1/photo.bin', blobId: 'b1', fileName: 'photo.bin' }],
};
writeFileSync(join(dir, 'pending-edits.json'), JSON.stringify(manifest));
writeFileSync(join(dir, 'photo.bin'), Buffer.from([1, 2, 3, 4]));
execFileSync('python3', ['-c', `
import zipfile, sys
root, dest = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dest, 'w', zipfile.ZIP_DEFLATED) as z:
    z.write(root + '/pending-edits.json', 'pending-edits.json')
    z.write(root + '/photo.bin', 'files/b1/photo.bin')
`, dir, join(dir, 'bundle.zip')]);
const restored = readOfflineRecovery(readFileSync(join(dir, 'bundle.zip')));
assert.equal(restored.records[0].globalId, 'g1');
assert.equal(restored.records[0].geometry.coordinates[0], 1);
assert.deepEqual([...restored.files[0].bytes], [1, 2, 3, 4]);
assert.match(restored.note, /never saved this bundle/);

/**
 * Minimal zip writer for hostile fixtures. Each entry can override the
 * method, the stored CRC, and the declared uncompressed size.
 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const raw = Buffer.from(e.data);
    const method = e.method ?? 0;
    const body = e.body ?? (method === 8 ? deflateRawSync(raw) : raw);
    const crc = e.crc ?? crc32(raw) >>> 0;
    const size = e.size ?? raw.length;
    const name = Buffer.from(e.name, 'utf8');
    const flags = e.flags ?? 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const dirBytes = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(dirBytes.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dirBytes, eocd]);
}

const refuses = (zip, pattern, limits) => assert.throws(() => readZip(zip, limits), pattern);

// The JS fixture writer itself produces a zip the reader accepts, both
// stored (what the field app writes) and deflated.
const ok = readZip(makeZip([
  { name: 'pending-edits.json', data: JSON.stringify(manifest) },
  { name: 'files/b1/photo.bin', data: [1, 2, 3, 4], method: 8 },
]));
assert.deepEqual([...ok.get('files/b1/photo.bin')], [1, 2, 3, 4]);

// Path traversal and other unsafe names.
for (const bad of ['../outside.txt', 'files/../../etc/passwd', '/abs.txt', 'C:/x.txt', 'files\\x.txt', 'a//b', './x', 'nul\0.txt']) {
  assert.equal(safeZipName(bad), false, bad);
  refuses(makeZip([{ name: bad, data: 'x' }]), /unsafe entry name/);
}
// The exporter's own rule allows dots inside a name.
assert.equal(safeZipName('files/b1/site..north.jpg'), true);

// A manifest that points at an unsafe path is refused even if the zip
// entry names are fine.
assert.throws(
  () => readOfflineRecovery(makeZip([
    { name: 'pending-edits.json', data: JSON.stringify({ ...manifest, files: [{ path: '../x' }] }) },
  ])),
  /unsafe file path/,
);

// Methods other than store and deflate.
refuses(makeZip([{ name: 'a.bin', data: 'abc', method: 12 }]), /compression method 12/);
// Encrypted entries.
refuses(makeZip([{ name: 'a.bin', data: 'abc', flags: 1 }]), /encrypted/);
// CRC mismatch: same length, changed payload, and a zero CRC.
refuses(makeZip([{ name: 'a.bin', data: 'abc', body: Buffer.from('abd') }]), /CRC-32/);
refuses(makeZip([{ name: 'a.bin', data: 'abc', crc: 0 }]), /CRC-32/);
refuses(makeZip([{ name: 'a.bin', data: 'abc', method: 8, crc: 0 }]), /CRC-32/);
// Duplicate names.
refuses(makeZip([{ name: 'a.bin', data: 'a' }, { name: 'a.bin', data: 'b' }]), /appears twice/);

// Zip bomb: a 4 MiB run of zeros deflates to a few KB. Declaring its
// real size trips the per-entry cap before inflating; understating it
// trips maxOutputLength during inflate.
const zeros = Buffer.alloc(4 * 1024 * 1024);
refuses(makeZip([{ name: 'bomb.bin', data: zeros, method: 8 }]), /larger than 1048576 bytes/, { maxEntryBytes: 1024 * 1024 });
refuses(makeZip([{ name: 'bomb.bin', data: zeros, method: 8, size: 1024 }]), /does not inflate to its declared size/);
// The total cap applies across entries.
refuses(
  makeZip([{ name: 'a.bin', data: Buffer.alloc(600) }, { name: 'b.bin', data: Buffer.alloc(600) }]),
  /add up to more than 1000 bytes/,
  { maxTotalBytes: 1000 },
);
// A stored entry whose declared size disagrees with its bytes.
refuses(makeZip([{ name: 'a.bin', data: 'abc', size: 2 }]), /mismatched sizes/);

console.log('field bundle import ok');
