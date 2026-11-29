// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Read a device offline-recovery zip back into records and file bytes.
 * This is the copy the phone exported. It is not a promise that a phone
 * which never saved or uploaded those edits can be restored.
 *
 * The bundle comes from a phone, a USB stick, or an email attachment,
 * so it is untrusted. The reader refuses anything the field app's own
 * exporter (apps/portal-web/src/lib/zip-store.ts) would not write:
 * a compression method other than store or deflate, encrypted or
 * ZIP64 entries, a payload whose CRC-32 or size does not match the
 * directory, an entry or total that is larger than the caps, and an
 * entry name that could climb out of a folder when unpacked. What it
 * returns is still only data: nothing here replays edits.
 */
import { crc32, inflateRawSync } from 'node:zlib';

const MiB = 1024 * 1024;

/** Default caps on uncompressed bytes. Callers can lower or raise them. */
export const DEFAULT_LIMITS = Object.freeze({
  maxEntryBytes: 64 * MiB,
  maxTotalBytes: 1024 * MiB,
  maxEntries: 10_000,
});

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const ZIP64_MARK = 0xffffffff;

function fail(message) {
  throw new Error(`Refusing recovery bundle: ${message}`);
}

function findEocd(buf) {
  // The end record is 22 bytes plus a comment of at most 65535 bytes.
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= stop; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  throw new Error('Not a zip file.');
}

/**
 * True when `name` is a relative forward-slash path that stays inside
 * the folder it is unpacked into. Mirrors the exporter's rule and adds
 * the cases a hand-made zip could carry: backslashes, NUL, a drive
 * letter, and empty segments.
 */
export function safeZipName(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (name.includes('\\') || name.includes('\0')) return false;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false;
  return name.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

export function readZip(bytes, limits = {}) {
  const { maxEntryBytes, maxTotalBytes, maxEntries } = { ...DEFAULT_LIMITS, ...limits };
  const buf = Buffer.from(bytes);
  if (buf.length < 22) throw new Error('Not a zip file.');
  const eocd = findEocd(buf);
  if (buf.readUInt16LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0) {
    fail('multi-part zips are not supported.');
  }
  const count = buf.readUInt16LE(eocd + 10);
  if (count !== buf.readUInt16LE(eocd + 8)) fail('the entry counts disagree.');
  if (count > maxEntries) fail(`it has more than ${maxEntries} entries.`);
  const dirSize = buf.readUInt32LE(eocd + 12);
  const dirStart = buf.readUInt32LE(eocd + 16);
  if (dirStart === ZIP64_MARK || dirStart + dirSize > eocd) fail('the directory is out of bounds.');
  let central = dirStart;

  const files = new Map();
  let total = 0;
  for (let n = 0; n < count; n += 1) {
    if (central + 46 > eocd || buf.readUInt32LE(central) !== CENTRAL_SIG) {
      throw new Error('Bad zip directory.');
    }
    const flags = buf.readUInt16LE(central + 8);
    const method = buf.readUInt16LE(central + 10);
    const crc = buf.readUInt32LE(central + 16);
    const compSize = buf.readUInt32LE(central + 20);
    const size = buf.readUInt32LE(central + 24);
    const nameLen = buf.readUInt16LE(central + 28);
    const extraLen = buf.readUInt16LE(central + 30);
    const commentLen = buf.readUInt16LE(central + 32);
    const local = buf.readUInt32LE(central + 42);
    if (central + 46 + nameLen > eocd) throw new Error('Bad zip directory.');
    const name = buf.subarray(central + 46, central + 46 + nameLen).toString('utf8');

    if (!safeZipName(name)) fail(`unsafe entry name ${JSON.stringify(name)}.`);
    if (files.has(name)) fail(`entry ${name} appears twice.`);
    if (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) fail(`entry ${name} is encrypted.`);
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      fail(`entry ${name} uses compression method ${method}; only store and deflate are allowed.`);
    }
    if (compSize === ZIP64_MARK || size === ZIP64_MARK || local === ZIP64_MARK) {
      fail(`entry ${name} needs ZIP64, which is not supported.`);
    }
    if (method === METHOD_STORE && compSize !== size) fail(`entry ${name} has mismatched sizes.`);
    if (size > maxEntryBytes) fail(`entry ${name} is larger than ${maxEntryBytes} bytes.`);
    total += size;
    if (total > maxTotalBytes) fail(`the files add up to more than ${maxTotalBytes} bytes.`);

    if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOCAL_SIG) {
      fail(`entry ${name} has no local header.`);
    }
    const nameLenLocal = buf.readUInt16LE(local + 26);
    const extraLenLocal = buf.readUInt16LE(local + 28);
    const localName = buf.subarray(local + 30, local + 30 + nameLenLocal).toString('utf8');
    if (localName !== name) fail(`entry ${name} has a different name in its local header.`);
    const dataStart = local + 30 + nameLenLocal + extraLenLocal;
    if (dataStart + compSize > dirStart) fail(`entry ${name} runs past its data.`);
    const compressed = buf.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === METHOD_STORE) {
      data = compressed;
    } else {
      try {
        // maxOutputLength stops a zip bomb at the declared size instead
        // of inflating it into memory first. One byte of headroom lets
        // the length check below report an entry that grew.
        data = inflateRawSync(compressed, { maxOutputLength: size + 1 });
      } catch {
        fail(`entry ${name} does not inflate to its declared size.`);
      }
    }
    if (data.length !== size) fail(`entry ${name} does not match its declared size.`);
    if (crc32(data) >>> 0 !== crc) fail(`entry ${name} fails its CRC-32 check.`);

    files.set(name, data);
    central += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

export function readOfflineRecovery(bytes, limits = {}) {
  const files = readZip(bytes, limits);
  const manifestBytes = files.get('pending-edits.json');
  if (!manifestBytes) throw new Error('The bundle has no pending-edits.json.');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest.kind !== 'gratisgis-offline-recovery' || manifest.version !== 1) {
    throw new Error('This is not a GratisGIS offline recovery bundle.');
  }
  const records = Array.isArray(manifest.records) ? manifest.records : [];
  const restored = [];
  for (const file of manifest.files ?? []) {
    if (!safeZipName(file?.path)) fail('the manifest lists an unsafe file path.');
    const data = files.get(file.path);
    if (!data) throw new Error('A listed file is missing from the bundle.');
    restored.push({ ...file, bytes: data });
  }
  return {
    dataCollectionId: manifest.dataCollectionId,
    records,
    files: restored,
    note: 'Only edits that were in this file are restored. A phone that never saved this bundle still has nothing to recover.',
  };
}
