// SPDX-License-Identifier: AGPL-3.0-or-later
import { open, type FileHandle } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { crc32, createInflateRaw } from 'node:zlib';

import { ArchiveError } from './archive-format.js';

/**
 * A random-access ZIP reader for organization archives.
 *
 * Reads the central directory once, then streams any entry on request.
 * Handles ZIP64 (sizes, offsets and entry counts), stored and deflated
 * entries, and checks each entry's CRC-32 as it is read, so a damaged
 * file fails with an error instead of yielding wrong bytes.
 *
 * It reads archives this project writes (see zip-writer.ts) and other
 * well-formed zips. It does not read encrypted or multi-disk zips.
 *
 * The file is untrusted input: every size and offset is checked against
 * the file length, and entry names are returned as text, never used as
 * paths here.
 */

const EOCD_SIG = 0x06054b50;
const EOCD64_LOCATOR_SIG = 0x07064b50;
const EOCD64_SIG = 0x06064b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;
const UINT32_MAX = 0xffffffff;
const UINT16_MAX = 0xffff;
/** Largest central directory read into memory. */
const MAX_DIRECTORY_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 5_000_000;

export interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number;
}

export class ZipReader {
  private constructor(
    private readonly handle: FileHandle,
    readonly fileSize: number,
    readonly entries: Map<string, ZipEntry>,
  ) {}

  static async open(path: string): Promise<ZipReader> {
    const handle = await open(path, 'r');
    try {
      const { size } = await handle.stat();
      const entries = await readDirectory(handle, size);
      return new ZipReader(handle, size, entries);
    } catch (err) {
      await handle.close().catch(() => undefined);
      throw err;
    }
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  entry(name: string): ZipEntry {
    const e = this.entries.get(name);
    if (!e) throw new ArchiveError(`The archive has no ${name}.`, 'missing_entry');
    return e;
  }

  /** The bytes of one entry, checked against its CRC-32 at the end. */
  async stream(name: string): Promise<Readable> {
    const e = this.entry(name);
    const dataStart = await this.dataStart(e);
    if (dataStart + e.compressedSize > this.fileSize) {
      throw new ArchiveError(`Entry ${name} runs past the end of the file.`, 'corrupt');
    }
    const raw = Readable.from(this.readRange(dataStart, e.compressedSize));
    let body: Readable;
    if (e.method === 0) body = raw;
    else if (e.method === 8) body = raw.pipe(createInflateRaw());
    else
      throw new ArchiveError(`Entry ${name} uses unsupported compression ${e.method}.`, 'corrupt');
    // The raw stream's error does not travel through pipe().
    raw.on('error', (err) => body.destroy(err));
    let crc = 0;
    let bytes = 0;
    const check = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        crc = crc32(chunk, crc);
        bytes += chunk.length;
        if (bytes > e.size) {
          cb(new ArchiveError(`Entry ${name} is larger than it says.`, 'corrupt'));
          return;
        }
        cb(null, chunk);
      },
      flush(cb) {
        if (bytes !== e.size || crc >>> 0 !== e.crc) {
          cb(new ArchiveError(`Entry ${name} is damaged (checksum mismatch).`, 'corrupt'));
          return;
        }
        cb();
      },
    });
    body.on('error', (err) => check.destroy(err));
    return body.pipe(check);
  }

  /** A small entry as a buffer. Refuses entries over `maxBytes`. */
  async buffer(name: string, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
    const e = this.entry(name);
    if (e.size > maxBytes) {
      throw new ArchiveError(`Entry ${name} is larger than ${maxBytes} bytes.`, 'unsafe');
    }
    const chunks: Buffer[] = [];
    for await (const c of await this.stream(name)) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  async json<T = unknown>(name: string, maxBytes?: number): Promise<T> {
    const text = (await this.buffer(name, maxBytes)).toString('utf8');
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ArchiveError(`Entry ${name} is not valid JSON.`, 'corrupt');
    }
  }

  async close(): Promise<void> {
    await this.handle.close();
  }

  private async dataStart(e: ZipEntry): Promise<number> {
    const header = Buffer.alloc(30);
    await this.readExact(header, e.offset);
    if (header.readUInt32LE(0) !== LOC_SIG) {
      throw new ArchiveError(`Entry ${e.name} has a damaged header.`, 'corrupt');
    }
    return e.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  }

  private async readExact(buf: Buffer, position: number): Promise<void> {
    if (position < 0 || position + buf.length > this.fileSize) {
      throw new ArchiveError('The archive is cut short.', 'corrupt');
    }
    const { bytesRead } = await this.handle.read(buf, 0, buf.length, position);
    if (bytesRead !== buf.length) throw new ArchiveError('The archive is cut short.', 'corrupt');
  }

  private async *readRange(start: number, length: number): AsyncGenerator<Buffer> {
    const CHUNK = 256 * 1024;
    let done = 0;
    while (done < length) {
      const n = Math.min(CHUNK, length - done);
      const buf = Buffer.alloc(n);
      await this.readExact(buf, start + done);
      done += n;
      yield buf;
    }
  }
}

async function readDirectory(handle: FileHandle, size: number): Promise<Map<string, ZipEntry>> {
  if (size < 22) throw new ArchiveError('This is not a zip file.', 'not_an_archive');
  // The end record sits in the last 22 + 65535 bytes.
  const tailLen = Math.min(size, 22 + UINT16_MAX);
  const tail = Buffer.alloc(tailLen);
  await handle.read(tail, 0, tailLen, size - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ArchiveError('This is not a zip file.', 'not_an_archive');
  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);

  if (count === UINT16_MAX || cdSize === UINT32_MAX || cdOffset === UINT32_MAX) {
    const locAt = eocd - 20;
    if (locAt < 0 || tail.readUInt32LE(locAt) !== EOCD64_LOCATOR_SIG) {
      throw new ArchiveError('The zip needs ZIP64 but has no ZIP64 end record.', 'corrupt');
    }
    const recOffset = Number(tail.readBigUInt64LE(locAt + 8));
    const rec = Buffer.alloc(56);
    if (recOffset < 0 || recOffset + 56 > size) {
      throw new ArchiveError('The zip directory is damaged.', 'corrupt');
    }
    await handle.read(rec, 0, 56, recOffset);
    if (rec.readUInt32LE(0) !== EOCD64_SIG) {
      throw new ArchiveError('The zip directory is damaged.', 'corrupt');
    }
    count = Number(rec.readBigUInt64LE(32));
    cdSize = Number(rec.readBigUInt64LE(40));
    cdOffset = Number(rec.readBigUInt64LE(48));
  }
  if (count > MAX_ENTRIES) throw new ArchiveError('The archive lists too many files.', 'unsafe');
  if (cdSize > MAX_DIRECTORY_BYTES)
    throw new ArchiveError('The zip directory is too large.', 'unsafe');
  if (cdOffset + cdSize > size) throw new ArchiveError('The zip directory is damaged.', 'corrupt');

  const dir = Buffer.alloc(cdSize);
  if (cdSize > 0) await handle.read(dir, 0, cdSize, cdOffset);
  const entries = new Map<string, ZipEntry>();
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > dir.length || dir.readUInt32LE(p) !== CEN_SIG) {
      throw new ArchiveError('The zip directory is damaged.', 'corrupt');
    }
    const method = dir.readUInt16LE(p + 10);
    const crc = dir.readUInt32LE(p + 16);
    let compressedSize = dir.readUInt32LE(p + 20);
    let entrySize = dir.readUInt32LE(p + 24);
    const nameLen = dir.readUInt16LE(p + 28);
    const extraLen = dir.readUInt16LE(p + 30);
    const commentLen = dir.readUInt16LE(p + 32);
    let offset = dir.readUInt32LE(p + 42);
    const nameEnd = p + 46 + nameLen;
    const extraEnd = nameEnd + extraLen;
    if (extraEnd + commentLen > dir.length) {
      throw new ArchiveError('The zip directory is damaged.', 'corrupt');
    }
    const name = dir.toString('utf8', p + 46, nameEnd);
    // ZIP64 extra: the fields present are those whose 32-bit value is 0xffffffff, in this order.
    let q = nameEnd;
    while (q + 4 <= extraEnd) {
      const id = dir.readUInt16LE(q);
      const len = dir.readUInt16LE(q + 2);
      if (id === 0x0001) {
        // Each field read must lie inside this extra block. A crafted
        // block that is too short would otherwise throw a RangeError, or
        // read the next entry's bytes as a size.
        const end = q + 4 + len;
        let r = q + 4;
        const next = (): number => {
          if (r + 8 > end || end > extraEnd) {
            throw new ArchiveError('The zip directory is damaged.', 'corrupt');
          }
          const v = Number(dir.readBigUInt64LE(r));
          r += 8;
          return v;
        };
        if (entrySize === UINT32_MAX) entrySize = next();
        if (compressedSize === UINT32_MAX) compressedSize = next();
        if (offset === UINT32_MAX) offset = next();
      }
      q += 4 + len;
    }
    if (!name.endsWith('/')) {
      if (entries.has(name)) throw new ArchiveError(`The zip lists ${name} twice.`, 'corrupt');
      entries.set(name, { name, method, crc, compressedSize, size: entrySize, offset });
    }
    p = extraEnd + commentLen;
  }
  return entries;
}
