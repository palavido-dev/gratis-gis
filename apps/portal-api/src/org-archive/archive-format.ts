// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';

/**
 * The organization archive format (RB-20, #863).
 *
 * One zip holds everything an organization owns, in files that can be
 * read without GratisGIS. docs/org-archive-format.md is the reference;
 * this file holds the constants both the writer and the reader use.
 *
 * Versioning: `version` is "major.minor". A reader accepts any minor of
 * a major it knows, and refuses a higher major. A writer bumps the
 * minor for added files or fields and the major for anything a reader
 * of the old major would misread.
 */

export const ARCHIVE_FORMAT = 'gratisgis-org-archive';
export const ARCHIVE_MAJOR = 1;
export const ARCHIVE_MINOR = 0;
export const ARCHIVE_VERSION = `${ARCHIVE_MAJOR}.${ARCHIVE_MINOR}`;

/** Name of the export format that selects this archive in an export job. */
export const ARCHIVE_EXPORT_FORMAT = 'archive';

export class ArchiveError extends Error {
  constructor(
    message: string,
    readonly code:
      'not_an_archive' | 'newer_version' | 'corrupt' | 'missing_entry' | 'unsafe' | 'target',
  ) {
    super(message);
    this.name = 'ArchiveError';
  }
}

/** One file of the archive as the manifest lists it. */
export interface ArchiveEntryInfo {
  path: string;
  size: number;
  sha256: string;
}

export interface ArchiveLayerInfo {
  id: string;
  name: string;
  geometryType: 'point' | 'line' | 'polygon' | null;
  featureCount: number;
  /** Zip path of the GeoParquet file. */
  entry: string;
  /** Columns of that file, in order, and how each is stored. */
  idColumn: string;
  geometryColumn: string | null;
  columns: ArchiveColumn[];
}

export interface ArchiveColumn {
  /** The layer field this column holds. */
  field: string;
  /** Column name in the parquet file. */
  column: string;
  /**
   * How the value is stored. `number` and `boolean` are native columns.
   * `text` holds the value as written. `json` holds JSON text and is used
   * for multi-select fields and for any value that is not a plain scalar.
   */
  encoding: 'number' | 'boolean' | 'text' | 'json';
}

export interface ArchiveObjectInfo {
  /** The key the object had on the source install. */
  key: string;
  kind: string;
  /** Zip path of the stored bytes. Size and checksum are in `entries`. */
  entry: string;
  size: number;
}

export interface ArchiveExclusion {
  what: string;
  why: string;
}

export interface ArchiveCounts {
  users: number;
  groups: number;
  groupMembers: number;
  items: number;
  layers: number;
  features: number;
  attachments: number;
  objects: number;
  objectBytes: number;
  shares: number;
  commentThreads: number;
  comments: number;
  apiKeys: number;
  formSubmissions: number;
  auditEvents: number;
  mapIcons: number;
}

export interface ArchiveManifest {
  format: typeof ARCHIVE_FORMAT;
  version: string;
  createdAt: string;
  /** Version of the portal that wrote it, when known. */
  portalVersion: string | null;
  organization: { id: string; slug: string; name: string };
  counts: ArchiveCounts;
  /** Every file of the archive except this one, with size and SHA-256. */
  entries: ArchiveEntryInfo[];
  layers: Array<ArchiveLayerInfo & { itemId: string }>;
  objects: ArchiveObjectInfo[];
  /** What is deliberately not in the archive, and why. */
  exclusions: ArchiveExclusion[];
  /** Things in the archive that were not exported whole, for the reader to know. */
  warnings: string[];
  /**
   * Items of other organizations that this organization's items name.
   * Only the id is kept. The data was not exported.
   */
  externalReferences: string[];
}

/** What the archive deliberately leaves out. Listed in every manifest. */
export const ARCHIVE_EXCLUSIONS: readonly ArchiveExclusion[] = [
  {
    what: 'Stored credentials (ItemCredential), AI provider keys, ArcGIS Online tokens and connections',
    why: 'Secrets are never exported. Enter them again after import.',
  },
  {
    what: 'API key secrets',
    why: 'Only the name, prefix, scope and dates of each key are listed. A key cannot be recreated without its secret.',
  },
  {
    what: 'Values in item settings whose name looks like a password, key or token',
    why: 'They show "[removed]". This goes by the name, so check item settings before sharing an archive.',
  },
  {
    what: 'Items in the trash, and edit history of features',
    why: 'Only current data is exported.',
  },
  {
    what: 'Item revert points (data snapshots)',
    why: 'Not part of format 1.0.',
  },
  {
    what: 'Tile pyramids, search indexes, offline packages, cached embeddings, generated thumbnails',
    why: 'They are rebuilt by the normal jobs.',
  },
  {
    what: 'Usage totals, storage ledger rows, rate limits, notifications and their preferences, run histories',
    why: 'Counted again on the new install, or only meaningful on the old one.',
  },
  {
    what: 'Plan, region, lifecycle state and billing references of the organization',
    why: 'They belong to the install that hosts the organization, not to its content.',
  },
  {
    what: 'Other organizations items, even when shared in',
    why: 'They belong to someone else. Public ones are listed by id in externalReferences.',
  },
];

/** Reader's decision on a manifest's version string. */
export function checkReadableVersion(version: unknown): { major: number; minor: number } {
  if (typeof version !== 'string' || !/^\d{1,4}\.\d{1,4}$/.test(version)) {
    throw new ArchiveError('The archive has no valid version.', 'not_an_archive');
  }
  const [major, minor] = version.split('.').map(Number) as [number, number];
  if (major > ARCHIVE_MAJOR) {
    throw new ArchiveError(
      `This archive is format ${version}, newer than this portal reads (${ARCHIVE_VERSION}). Update the portal and try again.`,
      'newer_version',
    );
  }
  return { major, minor };
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * A pass-through that hashes and counts what flows through it. Read
 * `result()` after the stream has ended.
 */
export function hashingTap(): {
  stream: Transform;
  result(): { sha256: string; size: number };
} {
  const hash = createHash('sha256');
  let size = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      size += chunk.length;
      cb(null, chunk);
    },
  });
  return { stream, result: () => ({ sha256: hash.digest('hex'), size }) };
}

/** Hash a stream to its end. */
export async function hashStream(source: Readable): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of source) {
    const buf = chunk as Buffer;
    hash.update(buf);
    size += buf.length;
  }
  return { sha256: hash.digest('hex'), size };
}

/** A path inside the archive that is safe to use as a relative file path. */
export function isSafeEntryPath(path: string): boolean {
  if (path.length === 0 || path.length > 512 || path.startsWith('/') || path.includes('\\')) {
    return false;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f]/.test(path)) return false;
  return path.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}
