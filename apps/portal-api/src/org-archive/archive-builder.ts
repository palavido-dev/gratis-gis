// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import type { Readable } from 'node:stream';

import { deriveExportFields } from '../data-layer/export-fields.js';
import { layerDefs, redactSecrets } from '../org-export/export-builder.js';
import { ZipWriter } from '../org-export/zip-writer.js';
import { keyMayBelongToOrg } from '../storage/object-keys.js';
import {
  ARCHIVE_EXCLUSIONS,
  ARCHIVE_FORMAT,
  ARCHIVE_VERSION,
  hashingTap,
  sha256Hex,
  type ArchiveCounts,
  type ArchiveEntryInfo,
  type ArchiveLayerInfo,
  type ArchiveManifest,
  type ArchiveObjectInfo,
} from './archive-format.js';
import type {
  ArchiveApiKeyRow,
  ArchiveAttachmentRow,
  ArchiveAuditRow,
  ArchiveCommentThread,
  ArchiveGroup,
  ArchiveItemFile,
  ArchiveMapIconRow,
  ArchiveOrgFile,
  ArchiveSubmissionRow,
  ArchiveUser,
} from './archive-types.js';
import { writeLayerParquet, type LayerBatchFeature } from './layer-parquet.js';
import { ARCHIVED_OBJECT_KINDS, findUuids, keyKind, keysIn, walkStrings } from './object-refs.js';

/**
 * Builds the organization archive (RB-20, #863).
 *
 * Database-free and Nest-free: everything it reads comes through
 * `ArchiveSource`, which the worker backs with queries that all carry
 * the org id. Spec files run it on fixtures.
 *
 * Work is staged one item at a time into `stateDir` (the item's JSON,
 * its GeoParquet layer files, its attachment index, comments and form
 * answers) and each finished item is recorded in `done.jsonl`. Run
 * again on the same `stateDir` after a crash, and finished items are
 * not read again. The zip is then assembled from the staged files,
 * followed by the stored objects, followed by the manifest with every
 * file's size and SHA-256. Nothing is held in memory per feature, so a
 * layer of millions of rows costs the same memory as a small one.
 *
 * What a resume does not save: the stored objects are copied from
 * storage again, and the zip is written again from the start.
 */

export interface ArchiveStoredObject {
  body: Readable;
  size: number | null;
}

export type ArchiveItemRow = Omit<ArchiveItemFile, 'layers'>;

export interface ArchiveSource {
  org(): Promise<ArchiveOrgFile>;
  users(): Promise<ArchiveUser[]>;
  groups(): Promise<ArchiveGroup[]>;
  itemCount(): Promise<number>;
  /** Items in a stable order, a page at a time. */
  items(): AsyncIterable<ArchiveItemRow[]>;
  layerFeatures(
    itemId: string,
    layerId: string,
    isTable: boolean,
  ): AsyncIterable<LayerBatchFeature[]>;
  attachments(itemId: string): AsyncIterable<ArchiveAttachmentRow[]>;
  commentThreads(itemId: string): Promise<ArchiveCommentThread[]>;
  submissions(itemId: string): AsyncIterable<ArchiveSubmissionRow[]>;
  keyListing(): Promise<ArchiveApiKeyRow[]>;
  mapIcons(): Promise<ArchiveMapIconRow[]>;
  auditEvents(): AsyncIterable<ArchiveAuditRow[]>;
  /** Keys the storage ledger lists for this org, of the kinds an archive carries. */
  ledgerObjectKeys(): AsyncIterable<string[]>;
  /** Of these ids, the ones that are items of some other organization. */
  otherOrgItemIds(candidates: string[]): Promise<string[]>;
  /** Open a stored object. Throws when it is missing or not this org's. */
  openObject(key: string): Promise<ArchiveStoredObject>;
}

export interface BuildArchiveArgs {
  source: ArchiveSource;
  /** Holds staged files and the done ledger. Reuse it to resume. */
  stateDir: string;
  zipPath: string;
  portalVersion?: string | null;
  now?: Date;
  progress?: (done: number, total: number, note: string) => void | Promise<void>;
  /** Test hook. */
  zip64Threshold?: number;
  /** Test hook: called after each item is staged. */
  afterItem?: (itemId: string) => void | Promise<void>;
}

interface DoneItem {
  itemId: string;
  files: ArchiveEntryInfo[];
  layers: ArchiveLayerInfo[];
  keys: string[];
  uuids: string[];
  counts: {
    features: number;
    attachments: number;
    shares: number;
    threads: number;
    comments: number;
    submissions: number;
  };
  warnings: string[];
}

const MAX_WARNINGS = 500;
const MAX_UUIDS_PER_ITEM = 2000;

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || '_';
}

async function writeText(
  stateDir: string,
  rel: string,
  text: string | Buffer,
): Promise<ArchiveEntryInfo> {
  const buf = typeof text === 'string' ? Buffer.from(text, 'utf8') : text;
  const abs = join(stateDir, ...rel.split('/'));
  mkdirSync(join(abs, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(abs, buf, { mode: 0o600 });
  return { path: rel, size: buf.length, sha256: sha256Hex(buf) };
}

/** Write JSON lines to a staged file, hashing as they go. */
class LineFile {
  private readonly out;
  private readonly tap = hashingTap();
  private written = false;
  constructor(
    private readonly abs: string,
    readonly rel: string,
  ) {
    mkdirSync(join(abs, '..'), { recursive: true });
    this.out = createWriteStream(abs);
    this.tap.stream.pipe(this.out);
  }
  async write(rows: unknown[]): Promise<void> {
    if (rows.length === 0) return;
    this.written = true;
    const text = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
    if (!this.tap.stream.write(text)) await once(this.tap.stream, 'drain');
  }
  get isEmpty(): boolean {
    return !this.written;
  }
  async close(): Promise<ArchiveEntryInfo> {
    this.tap.stream.end();
    await once(this.out, 'finish');
    const r = this.tap.result();
    return { path: this.rel, size: r.size, sha256: r.sha256 };
  }
}

/**
 * Pass feature batches through unchanged while noting every storage key
 * found in the features' attributes. Form photos captured on the map
 * path have no attachment row and live only as descriptors there, so
 * without this the archive carries the links but not the files.
 */
export async function* collectPhotoKeys(
  batches: AsyncIterable<LayerBatchFeature[]>,
  keys: Set<string>,
): AsyncGenerator<LayerBatchFeature[]> {
  for await (const batch of batches) {
    for (const f of batch) {
      if (f.properties) for (const k of keysIn(f.properties)) keys.add(k);
    }
    yield batch;
  }
}

async function stageItem(
  args: BuildArchiveArgs,
  item: ArchiveItemRow,
  orgId: string,
  workDir: string,
): Promise<DoneItem> {
  const { source, stateDir } = args;
  const files: ArchiveEntryInfo[] = [];
  const warnings: string[] = [];
  const warn = (m: string) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(m);
  };
  const base = `items/${item.id}`;
  const keys = new Set<string>();
  const uuids = new Set<string>();

  const data = redactSecrets(item.data);
  for (const k of keysIn([data, item.thumbnailUrl, item.storageRef])) keys.add(k);
  walkStrings(data, (s) => {
    for (const u of findUuids(s)) if (uuids.size < MAX_UUIDS_PER_ITEM) uuids.add(u);
  });
  for (const u of [item.publicGeoBoundaryId, item.orgGeoBoundaryId])
    if (u) uuids.add(u.toLowerCase());

  // Layers.
  const layers: ArchiveLayerInfo[] = [];
  let features = 0;
  if (item.type === 'data_layer') {
    const defs = layerDefs(item.data);
    if (defs.length === 0 && item.data && typeof item.data === 'object') {
      warn(
        `Item "${item.title}" is a data layer in an older data version and its features were not exported.`,
      );
    }
    for (let i = 0; i < defs.length; i++) {
      const def = defs[i]!;
      const isTable = def.geometryType === null;
      let fields = def.fields;
      if (fields.length === 0) {
        fields = await deriveExportFields(source.layerFeatures(item.id, def.id, isTable));
      }
      const entry = `${base}/layers/${String(i).padStart(3, '0')}-${safeName(def.id)}.parquet`;
      const abs = join(stateDir, ...entry.split('/'));
      mkdirSync(join(abs, '..'), { recursive: true });
      const layerWork = join(workDir, `layer-${i}`);
      mkdirSync(layerWork, { recursive: true });
      const written = await writeLayerParquet({
        workDir: layerWork,
        outPath: abs,
        fields,
        hasGeometry: !isTable,
        batches: collectPhotoKeys(source.layerFeatures(item.id, def.id, isTable), keys),
      });
      const st = statSync(abs);
      const sum = await hashFile(abs);
      files.push({ path: entry, size: st.size, sha256: sum });
      if (written.mismatches > 0) {
        warn(
          `Layer "${def.name}" of "${item.title}": ${written.mismatches} value(s) did not fit their field type and were left empty.`,
        );
      }
      if (written.badGeometries > 0) {
        warn(
          `Layer "${def.name}" of "${item.title}": ${written.badGeometries} geometries could not be written and were left empty.`,
        );
      }
      layers.push({
        id: def.id,
        name: def.name,
        geometryType: def.geometryType,
        featureCount: written.rows,
        entry,
        idColumn: written.idColumn,
        geometryColumn: written.geometryColumn,
        columns: written.columns,
      });
      features += written.rows;
    }
  }

  // Attachments.
  let attachmentCount = 0;
  const attachmentFile = new LineFile(
    join(stateDir, ...`${base}/attachments.jsonl`.split('/')),
    `${base}/attachments.jsonl`,
  );
  for await (const page of source.attachments(item.id)) {
    await attachmentFile.write(page);
    attachmentCount += page.length;
    for (const a of page) keys.add(a.storageKey);
  }
  const attInfo = await attachmentFile.close();
  if (attachmentCount > 0) files.push(attInfo);
  else rmFile(join(stateDir, ...attInfo.path.split('/')));

  // Comments.
  const threads = await source.commentThreads(item.id);
  let commentCount = 0;
  if (threads.length > 0) {
    commentCount = threads.reduce((n, t) => n + t.comments.length, 0);
    files.push(await writeText(stateDir, `${base}/comments.json`, JSON.stringify(threads)));
  }

  // Form answers.
  let submissionCount = 0;
  const subFile = new LineFile(
    join(stateDir, ...`${base}/submissions.jsonl`.split('/')),
    `${base}/submissions.jsonl`,
  );
  for await (const page of source.submissions(item.id)) {
    await subFile.write(page);
    submissionCount += page.length;
    for (const row of page) for (const k of keysIn(row.response)) keys.add(k);
  }
  const subInfo = await subFile.close();
  if (submissionCount > 0) files.push(subInfo);
  else rmFile(join(stateDir, ...subInfo.path.split('/')));

  const itemFile: ArchiveItemFile = { ...item, data, layers };
  files.unshift(await writeText(stateDir, `${base}/item.json`, JSON.stringify(itemFile)));

  return {
    itemId: item.id,
    files,
    layers,
    keys: [...keys].filter((k) => keyMayBelongToOrg(k, orgId)),
    uuids: [...uuids],
    counts: {
      features,
      attachments: attachmentCount,
      shares: item.shares.length,
      threads: threads.length,
      comments: commentCount,
      submissions: submissionCount,
    },
    warnings,
  };
}

function rmFile(path: string): void {
  rmSync(path, { force: true });
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function loadDone(stateDir: string): Map<string, DoneItem> {
  const path = join(stateDir, 'done.jsonl');
  const out = new Map<string, DoneItem>();
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let rec: DoneItem;
    try {
      rec = JSON.parse(line) as DoneItem;
    } catch {
      continue; // a line cut short by a crash: that item is staged again
    }
    const ok = rec.files.every((f) => {
      try {
        return statSync(join(stateDir, ...f.path.split('/'))).size === f.size;
      } catch {
        return false;
      }
    });
    if (ok) out.set(rec.itemId, rec);
  }
  return out;
}

export interface BuildArchiveResult {
  manifest: ArchiveManifest;
  bytes: number;
  /** Items read this run (not counting ones a resume skipped). */
  itemsStaged: number;
  itemsResumed: number;
}

export async function buildArchive(args: BuildArchiveArgs): Promise<BuildArchiveResult> {
  const { source, stateDir } = args;
  const now = args.now ?? new Date();
  mkdirSync(stateDir, { recursive: true });
  const warnings: string[] = [];
  const warn = (m: string) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(m);
  };

  const org = await source.org();
  const total0 = await source.itemCount();
  let done = 0;
  let total = total0 + 4;
  const step = async (note: string) => {
    done += 1;
    await args.progress?.(Math.min(done, total), total, note);
  };
  await args.progress?.(0, total, 'Starting');

  // ---- items, staged one at a time ----
  const finished = loadDone(stateDir);
  const records: DoneItem[] = [];
  const itemIds = new Set<string>();
  let staged = 0;
  let resumed = 0;
  const workDir = join(stateDir, 'work');
  for await (const page of source.items()) {
    for (const item of page) {
      itemIds.add(item.id);
      const prior = finished.get(item.id);
      if (prior) {
        records.push(prior);
        resumed += 1;
      } else {
        rmSync(join(stateDir, 'items', item.id), { recursive: true, force: true });
        rmSync(workDir, { recursive: true, force: true });
        mkdirSync(workDir, { recursive: true });
        const rec = await stageItem(args, item, org.id, workDir);
        rmSync(workDir, { recursive: true, force: true });
        appendFileSync(join(stateDir, 'done.jsonl'), JSON.stringify(rec) + '\n');
        records.push(rec);
        staged += 1;
        await args.afterItem?.(item.id);
      }
      await step(`Item ${item.title}`);
    }
  }
  for (const r of records) for (const w of r.warnings) warn(w);

  // ---- organization-level files ----
  const users = await source.users();
  const groups = await source.groups();
  const keyListing = await source.keyListing();
  const mapIcons = await source.mapIcons();
  const orgFiles: ArchiveEntryInfo[] = [];
  orgFiles.push(await writeText(stateDir, 'org.json', JSON.stringify(org)));
  orgFiles.push(await writeText(stateDir, 'users.json', JSON.stringify(users)));
  orgFiles.push(await writeText(stateDir, 'groups.json', JSON.stringify(groups)));
  orgFiles.push(await writeText(stateDir, 'api-keys.json', JSON.stringify(keyListing)));
  orgFiles.push(await writeText(stateDir, 'map-icons.json', JSON.stringify(mapIcons)));
  const audit = new LineFile(join(stateDir, 'audit.jsonl'), 'audit.jsonl');
  let auditCount = 0;
  for await (const page of source.auditEvents()) {
    await audit.write(page);
    auditCount += page.length;
  }
  orgFiles.push(await audit.close());
  await step('Organization settings, people, groups');

  // ---- which objects to carry ----
  const objectKeys = new Set<string>();
  const add = (k: unknown) => {
    if (
      typeof k === 'string' &&
      keyMayBelongToOrg(k, org.id) &&
      ARCHIVED_OBJECT_KINDS.includes(keyKind(k))
    ) {
      objectKeys.add(k);
    }
  };
  for (const r of records) r.keys.forEach(add);
  for (const k of keysIn([
    org.settings.landingHeroImageUrl,
    users.map((u) => u.avatarUrl),
    groups.map((g) => g.thumbnailUrl),
  ]))
    add(k);
  for (const icon of mapIcons) add(icon.storageKey);
  for await (const page of source.ledgerObjectKeys()) page.forEach(add);
  const sortedKeys = [...objectKeys].sort();
  total = total0 + 4 + sortedKeys.length;
  await step('Listing stored files');

  // ---- items of other orgs these items name ----
  const own = new Set<string>([
    ...itemIds,
    ...users.map((u) => u.id),
    ...groups.map((g) => g.id),
    org.id,
  ]);
  const candidates = new Set<string>();
  for (const r of records) for (const u of r.uuids) if (!own.has(u)) candidates.add(u);
  const externalReferences: string[] = [];
  const cand = [...candidates];
  for (let i = 0; i < cand.length; i += 500) {
    externalReferences.push(...(await source.otherOrgItemIds(cand.slice(i, i + 500))));
  }
  externalReferences.sort();

  // ---- zip ----
  const zip = new ZipWriter(args.zipPath, args.zip64Threshold);
  const entries: ArchiveEntryInfo[] = [];
  const objects: ArchiveObjectInfo[] = [];
  let objectBytes = 0;
  try {
    await zip.addBuffer('README.txt', readme(org, now), now);
    const addStaged = async (f: ArchiveEntryInfo) => {
      const abs = join(stateDir, ...f.path.split('/'));
      const tap = hashingTap();
      const src = createReadStream(abs);
      src.on('error', (e) => tap.stream.destroy(e));
      await zip.addStream(f.path, src.pipe(tap.stream), {
        size: f.size,
        mtime: now,
        ...(f.path.endsWith('.parquet') ? { method: 0 as const } : {}),
      });
      const got = tap.result();
      if (got.sha256 !== f.sha256 || got.size !== f.size) {
        throw new Error(`Staged file ${f.path} changed on disk since it was written.`);
      }
      entries.push(f);
    };
    for (const f of orgFiles) await addStaged(f);
    for (const r of records) for (const f of r.files) await addStaged(f);

    let n = 0;
    for (const key of sortedKeys) {
      n += 1;
      try {
        const obj = await source.openObject(key);
        const entry = `objects/${String(n).padStart(8, '0')}`;
        const tap = hashingTap();
        const size = obj.size ?? undefined;
        obj.body.on('error', (e) => tap.stream.destroy(e));
        await zip.addStream(entry, obj.body.pipe(tap.stream), {
          ...(size !== undefined ? { size } : {}),
          method: 0,
          mtime: now,
        });
        const got = tap.result();
        entries.push({ path: entry, size: got.size, sha256: got.sha256 });
        objects.push({ key, kind: keyKind(key), entry, size: got.size });
        objectBytes += got.size;
      } catch (err) {
        const name = (err as { name?: string } | null)?.name ?? '';
        const status = (err as { status?: number } | null)?.status;
        if (
          name === 'NoSuchKey' ||
          name === 'NotFound' ||
          name === 'ObjectKeyRefusedError' ||
          status === 404
        ) {
          warn(
            `The stored file ${key} could not be read (missing or not attributed to this organization) and was left out.`,
          );
        } else {
          throw err;
        }
      }
      await step('Stored files');
    }

    const counts: ArchiveCounts = {
      users: users.length,
      groups: groups.length,
      groupMembers: groups.reduce((c, g) => c + g.members.length, 0),
      items: records.length,
      layers: records.reduce((c, r) => c + r.layers.length, 0),
      features: records.reduce((c, r) => c + r.counts.features, 0),
      attachments: records.reduce((c, r) => c + r.counts.attachments, 0),
      objects: objects.length,
      objectBytes,
      shares: records.reduce((c, r) => c + r.counts.shares, 0),
      commentThreads: records.reduce((c, r) => c + r.counts.threads, 0),
      comments: records.reduce((c, r) => c + r.counts.comments, 0),
      apiKeys: keyListing.length,
      formSubmissions: records.reduce((c, r) => c + r.counts.submissions, 0),
      auditEvents: auditCount,
      mapIcons: mapIcons.length,
    };
    const manifest: ArchiveManifest = {
      format: ARCHIVE_FORMAT,
      version: ARCHIVE_VERSION,
      createdAt: now.toISOString(),
      portalVersion: args.portalVersion ?? null,
      organization: { id: org.id, slug: org.slug, name: org.name },
      counts,
      entries,
      layers: records.flatMap((r) => r.layers.map((l) => ({ ...l, itemId: r.itemId }))),
      objects,
      exclusions: [...ARCHIVE_EXCLUSIONS],
      warnings,
      externalReferences,
    };
    await zip.addBuffer('manifest.json', JSON.stringify(manifest), now);
    const bytes = await zip.finish();
    await args.progress?.(total, total, 'Done');
    return { manifest, bytes, itemsStaged: staged, itemsResumed: resumed };
  } catch (err) {
    zip.abort();
    throw err;
  }
}

function readme(org: { name: string; slug: string }, now: Date): string {
  return [
    'GratisGIS organization archive',
    '==============================',
    '',
    `Organization: ${org.name} (${org.slug})`,
    `Created: ${now.toISOString()}`,
    `Format: ${ARCHIVE_FORMAT} ${ARCHIVE_VERSION}`,
    '',
    'This zip holds everything the organization owns, in plain files:',
    '  manifest.json   what is inside, with the size and SHA-256 of every file, and what is left out',
    '  org.json        settings and notification templates',
    '  users.json      people (no passwords exist to export)',
    '  groups.json     groups and their members',
    '  items/<id>/     each item: item.json (settings, sharing), layers/*.parquet (GeoParquet),',
    '                  attachments.jsonl, comments.json, submissions.jsonl',
    '  objects/        uploaded files, thumbnails and attachments, named in the manifest',
    '  api-keys.json   names and scopes of API keys, never the keys',
    '  audit.jsonl     the organization audit log',
    '',
    'Secrets are never exported. Import it into a GratisGIS install with:',
    '  pnpm --filter portal-api operator org:import --archive <this file> --dry-run',
    '',
    'The format is documented in docs/org-archive-format.md in the GratisGIS repository.',
    '',
  ].join('\n');
}
