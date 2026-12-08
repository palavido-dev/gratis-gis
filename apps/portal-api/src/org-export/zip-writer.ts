// SPDX-License-Identifier: AGPL-3.0-or-later
import { createWriteStream } from 'node:fs';
import { Readable, Transform, Writable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { constants as zlibConstants, crc32, createDeflateRaw } from 'node:zlib';

/**
 * A streaming ZIP writer for the data export (#869).
 *
 * Entries go to the output file one after another and each is awaited,
 * so the export never holds more than a few chunks in memory and can
 * pull each object out of storage only when its turn comes. Sizes are
 * not known when compressing, so every entry uses a data descriptor
 * (general purpose flag bit 3). ZIP64 is used where the format needs
 * it: an entry that may pass 4 GB, an archive offset past 4 GB, or
 * more than 65,535 entries.
 *
 * Why not a library: the common streaming writers queue entries and
 * give no way to wait until one has been written, so a job that pulls
 * a multi-gigabyte object from storage per entry cannot keep one in
 * flight at a time.
 */

const ZIP32_MAX = 0xffffffff;
const UINT16_MAX = 0xffff;

/** Entries at or above this many bytes are written with ZIP64 fields. */
export const ZIP64_ENTRY_THRESHOLD = 0xf0000000;

interface Entry {
  name: Buffer;
  method: 0 | 8;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number;
  zip64: boolean;
  dosTime: number;
  dosDate: number;
}

/** File types that are already compressed; storing them avoids wasted CPU. */
const STORED_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'zip',
  'gz',
  'laz',
  'copc',
  'pmtiles',
  'mp4',
  'mov',
  'heic',
  'gdbtable',
  'gdbtablx',
]);

export function methodFor(name: string): 0 | 8 {
  const dot = name.lastIndexOf('.');
  const ext = dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
  return STORED_EXTENSIONS.has(ext) ? 0 : 8;
}

function dosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(date.getFullYear(), 1980);
  return {
    dosTime: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    dosDate: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

class Counter extends Transform {
  bytes = 0;
  crc = 0;

  constructor(private readonly track: 'crc' | 'bytes') {
    super();
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void {
    this.bytes += chunk.length;
    if (this.track === 'crc') this.crc = crc32(chunk, this.crc);
    this.push(chunk);
    cb();
  }
}

export interface AddOptions {
  /** Size of the source in bytes when known, used to decide on ZIP64. */
  size?: number;
  mtime?: Date;
  /** Defaults to a choice by file extension. */
  method?: 0 | 8;
}

export class ZipWriter {
  private readonly out: Writable;
  private readonly entries: Entry[] = [];
  private readonly names = new Set<string>();
  private offset = 0;
  private finished = false;

  /**
   * `target` is a file path, or any writable stream (an HTTP response,
   * say) to stream the archive straight into without a temp file. The
   * writer ends a stream it was given, and destroys it on `abort`.
   */
  constructor(
    target: string | Writable,
    private readonly zip64Threshold: number = ZIP64_ENTRY_THRESHOLD,
  ) {
    this.out = typeof target === 'string' ? createWriteStream(target) : target;
  }

  /**
   * Resolve when the output has room again. Rejects when the output
   * closes first (a client that went away), so a write never waits
   * for a drain that will not come.
   */
  private drained(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const out = this.out;
      const done = (err?: Error): void => {
        out.off('drain', onDrain);
        out.off('close', onClose);
        out.off('error', onError);
        if (err) reject(err);
        else resolve();
      };
      const onDrain = (): void => done();
      const onClose = (): void => done(new Error('The zip output closed before it was finished'));
      const onError = (err: Error): void => done(err);
      if (out.destroyed) {
        done(new Error('The zip output closed before it was finished'));
        return;
      }
      out.once('drain', onDrain);
      out.once('close', onClose);
      out.once('error', onError);
    });
  }

  get entryCount(): number {
    return this.entries.length;
  }

  private async write(buf: Buffer): Promise<void> {
    this.offset += buf.length;
    if (!this.out.write(buf)) await this.drained();
  }

  /** Add a small entry held in memory. */
  async addBuffer(name: string, data: Buffer | string, mtime = new Date()): Promise<void> {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    await this.addStream(name, Readable.from([buf]), { size: buf.length, mtime });
  }

  /** Add one entry from a stream, writing it fully before returning. */
  async addStream(name: string, source: Readable, opts: AddOptions = {}): Promise<void> {
    if (this.finished) throw new Error('The zip is already finished');
    const clean = name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (clean.length === 0 || clean.split('/').some((s) => s === '..' || s === '')) {
      throw new Error(`Refusing an unsafe zip entry name: ${name}`);
    }
    if (this.names.has(clean)) throw new Error(`Duplicate zip entry: ${clean}`);
    this.names.add(clean);

    const nameBytes = Buffer.from(clean, 'utf8');
    const method = opts.method ?? methodFor(clean);
    const zip64 = (opts.size ?? 0) >= this.zip64Threshold;
    const { dosTime, dosDate } = dosDateTime(opts.mtime ?? new Date());
    const start = this.offset;

    // Local header. Sizes and CRC follow in the data descriptor.
    const extra = zip64 ? Buffer.alloc(20) : Buffer.alloc(0);
    if (zip64) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(16, 2);
      // Original and compressed size: zero here, real values in the descriptor.
    }
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(zip64 ? 45 : 20, 4);
    header.writeUInt16LE(0x0808, 6); // bit 3 (descriptor) + bit 11 (UTF-8 names)
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(dosTime, 10);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(0, 14);
    header.writeUInt32LE(zip64 ? ZIP32_MAX : 0, 18);
    header.writeUInt32LE(zip64 ? ZIP32_MAX : 0, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(extra.length, 28);
    await this.write(Buffer.concat([header, nameBytes, extra]));

    const reader = new Counter('crc'); // counts and checksums the raw bytes
    const writer = new Counter('bytes'); // counts what lands in the archive
    const sink = new Writable({
      write: (chunk: Buffer, _enc, cb) => {
        this.offset += chunk.length;
        if (this.out.write(chunk)) cb();
        else this.drained().then(() => cb(), (err: Error) => cb(err));
      },
    });
    if (method === 8) {
      await pipeline(
        source,
        reader,
        createDeflateRaw({ level: zlibConstants.Z_DEFAULT_COMPRESSION }),
        writer,
        sink,
      );
    } else {
      await pipeline(source, reader, writer, sink);
    }

    const size = reader.bytes;
    const compressedSize = writer.bytes;
    const crc = reader.crc >>> 0;
    const bigEntry = zip64 || size >= ZIP32_MAX || compressedSize >= ZIP32_MAX;
    if (bigEntry && !zip64) {
      // The size was not known up front (or was wrong) and the entry
      // outgrew 4 GB: a reader cannot parse the descriptor without the
      // ZIP64 marker in the header, so the archive would be unreadable.
      throw new Error(`Entry ${clean} grew past 4 GB without a size hint`);
    }

    const descriptor = Buffer.alloc(zip64 ? 24 : 16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    if (zip64) {
      descriptor.writeBigUInt64LE(BigInt(compressedSize), 8);
      descriptor.writeBigUInt64LE(BigInt(size), 16);
    } else {
      descriptor.writeUInt32LE(compressedSize, 8);
      descriptor.writeUInt32LE(size, 12);
    }
    await this.write(descriptor);

    this.entries.push({
      name: nameBytes,
      method,
      crc,
      compressedSize,
      size,
      offset: start,
      zip64,
      dosTime,
      dosDate,
    });
  }

  /** Write the central directory and close the file. Resolves to the archive size in bytes. */
  async finish(): Promise<number> {
    if (this.finished) throw new Error('The zip is already finished');
    this.finished = true;
    const cdStart = this.offset;
    for (const e of this.entries) {
      const needsOffset = e.offset >= ZIP32_MAX;
      const fields: bigint[] = [];
      if (e.zip64) fields.push(BigInt(e.size), BigInt(e.compressedSize));
      if (needsOffset) fields.push(BigInt(e.offset));
      const extra = Buffer.alloc(fields.length > 0 ? 4 + fields.length * 8 : 0);
      if (fields.length > 0) {
        extra.writeUInt16LE(0x0001, 0);
        extra.writeUInt16LE(fields.length * 8, 2);
        fields.forEach((v, i) => extra.writeBigUInt64LE(v, 4 + i * 8));
      }
      const rec = Buffer.alloc(46);
      rec.writeUInt32LE(0x02014b50, 0);
      rec.writeUInt16LE(e.zip64 || needsOffset ? 45 : 20, 4); // made by
      rec.writeUInt16LE(e.zip64 || needsOffset ? 45 : 20, 6); // needed
      rec.writeUInt16LE(0x0808, 8);
      rec.writeUInt16LE(e.method, 10);
      rec.writeUInt16LE(e.dosTime, 12);
      rec.writeUInt16LE(e.dosDate, 14);
      rec.writeUInt32LE(e.crc, 16);
      rec.writeUInt32LE(e.zip64 ? ZIP32_MAX : e.compressedSize, 20);
      rec.writeUInt32LE(e.zip64 ? ZIP32_MAX : e.size, 24);
      rec.writeUInt16LE(e.name.length, 28);
      rec.writeUInt16LE(extra.length, 30);
      rec.writeUInt16LE(0, 32); // comment
      rec.writeUInt16LE(0, 34); // disk
      rec.writeUInt16LE(0, 36); // internal attributes
      rec.writeUInt32LE(0, 38); // external attributes
      rec.writeUInt32LE(needsOffset ? ZIP32_MAX : e.offset, 42);
      await this.write(Buffer.concat([rec, e.name, extra]));
    }
    const cdSize = this.offset - cdStart;
    const count = this.entries.length;
    const needZip64End = count >= UINT16_MAX || cdStart >= ZIP32_MAX || cdSize >= ZIP32_MAX;
    if (needZip64End) {
      const zip64Start = this.offset;
      const rec = Buffer.alloc(56);
      rec.writeUInt32LE(0x06064b50, 0);
      rec.writeBigUInt64LE(44n, 4);
      rec.writeUInt16LE(45, 12);
      rec.writeUInt16LE(45, 14);
      rec.writeUInt32LE(0, 16);
      rec.writeUInt32LE(0, 20);
      rec.writeBigUInt64LE(BigInt(count), 24);
      rec.writeBigUInt64LE(BigInt(count), 32);
      rec.writeBigUInt64LE(BigInt(cdSize), 40);
      rec.writeBigUInt64LE(BigInt(cdStart), 48);
      await this.write(rec);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeUInt32LE(0, 4);
      locator.writeBigUInt64LE(BigInt(zip64Start), 8);
      locator.writeUInt32LE(1, 16);
      await this.write(locator);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(needZip64End ? UINT16_MAX : count, 8);
    end.writeUInt16LE(needZip64End ? UINT16_MAX : count, 10);
    end.writeUInt32LE(needZip64End ? ZIP32_MAX : cdSize, 12);
    end.writeUInt32LE(needZip64End ? ZIP32_MAX : cdStart, 16);
    end.writeUInt16LE(0, 20);
    await this.write(end);
    this.out.end();
    await finished(this.out, { readable: false });
    return this.offset;
  }

  /** Close the file without a central directory (after a failure). */
  abort(): void {
    this.finished = true;
    this.out.destroy();
  }
}
