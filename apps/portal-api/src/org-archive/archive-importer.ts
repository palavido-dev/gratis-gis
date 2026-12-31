// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { isMultiTenant } from '../common/tenancy.js';
import { runAsOrg, runAsSystem } from '../common/tenant-context.js';
import { CopyWriter } from '../engine/copy-writer.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { normalizeOrgState, orgStateAllows } from '../org-state/org-state.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { orgOwner } from '../storage/object-keys.js';
import { StorageService, type AssetKind } from '../storage/storage.service.js';
import {
  ARCHIVE_FORMAT,
  ArchiveError,
  checkReadableVersion,
  isSafeEntryPath,
  sha256Hex,
  type ArchiveManifest,
} from './archive-format.js';
import { LAYER_MARKS, collectionUsesLayerMarks, stampCollectorMapLayers } from '../data-layer/collection-provenance.js';
import { checkImportedItem, cleanImportedItemData } from './archive-item-check.js';
import { mapRulesFor, recomputeBuffers } from '../data-layer/map-answer-write.js';
import { endRepeatForMentionsIn } from '../data-layer/move-repeat-db.js';
import type {
  ArchiveAttachmentRow,
  ArchiveGroup,
  ArchiveItemFile,
  ArchiveMapIconRow,
  ArchiveOrgFile,
  ArchiveSubmissionRow,
  ArchiveUser,
} from './archive-types.js';
import {
  parseAttachmentRow,
  parseGroups,
  parseItemFile,
  parseMapIcons,
  parseOrgFile,
  parseSubmissionRow,
  parseThreads,
  parseUsers,
} from './archive-validate.js';
import { readLayerParquet } from './layer-parquet.js';
import { keyKind, rewriteJson, rewriteString, withLayerFormKeysRewritten, type Rewriter } from './object-refs.js';
import { ZipReader } from './zip-reader.js';
import { serviceEmail } from '../auth/service-account.js';

/**
 * Imports an organization archive (RB-20, #863).
 *
 * Order of work, and what it promises:
 *
 *  1. Read the manifest, refuse a newer major version, and check the
 *     SHA-256 of every file against the manifest. A damaged archive
 *     stops here, before anything is written.
 *  2. Read every JSON file and check it (ids, enums, sizes).
 *  3. Build the id map before writing: ids are kept where free and given
 *     a fresh value on a clash, and every reference is rewritten with
 *     the map. People are matched by email.
 *  4. A dry run stops here and reports what would happen.
 *  5. Stored files are uploaded under new keys, then one transaction
 *     writes people, groups, items, sharing, attachments, comments and
 *     form answers, then each layer's features are loaded with COPY.
 *  6. If anything fails after step 5 began, what was created is removed
 *     again (items, groups and people this import made, their features
 *     and uploaded files), so a failed import leaves the install as it
 *     was.
 *
 * Works the same on a single-org install, which is the self-host
 * migration path, and on a multi-org install, where every row carries
 * the target org id and the work runs inside that org.
 */

const BATCH = 500;
const FEATURE_BATCH = 2000;
const EXAMPLES = 20;

export interface ImportOptions {
  archivePath: string;
  /** Target org. Optional on a single-org install with exactly one org. */
  intoOrgId?: string;
  /** False writes. The default is a dry run. */
  apply: boolean;
  workDir?: string;
  log?: (message: string) => void;
  /** Import an archive again although this organization already took it in. */
  allowRepeat?: boolean;
  /**
   * Also remove what a killed import of ANY archive left in this
   * organization, not only of this archive. Without it those are listed
   * in the report and left alone.
   */
  resume?: boolean;
}

export interface ImportCounts {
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
  formSubmissions: number;
  mapIcons: number;
}

export interface ImportReport {
  dryRun: boolean;
  archive: {
    version: string;
    createdAt: string;
    sourceOrg: { slug: string; name: string };
    bytes: number;
  };
  target: {
    orgId: string;
    slug: string;
    name: string;
    itemsBefore: number;
    tenancy: 'single' | 'multi';
  };
  checksums: { filesChecked: number; bytesChecked: number };
  willCreate: ImportCounts;
  matched: { users: number; starterItems: number; examples: string[] };
  idClashes: { items: number; groups: number; users: number };
  renamedUsernames: number;
  usersCreatedDisabled: number;
  /** Service accounts that came in; archives hold no keys, so each needs new ones. */
  serviceAccountsNeedKeys: number;
  organizationSettings: { applied: boolean; reason: string };
  skipped: Array<{ what: string; count: number; why: string }>;
  warnings: string[];
  /** Set after a real import. */
  result?: { created: ImportCounts; featuresLoaded: number };
}

interface Loaded {
  reader: ZipReader;
  manifest: ArchiveManifest;
  org: ArchiveOrgFile;
  users: ArchiveUser[];
  groups: ArchiveGroup[];
  mapIcons: ArchiveMapIconRow[];
  itemEntries: Array<{ id: string; path: string }>;
  items: Array<{
    file: ArchiveItemFile;
    attachments: number;
    threads: number;
    submissions: number;
  }>;
}

interface IdMaps {
  ids: Map<string, string>;
  userTarget: Map<string, string>;
  /** Users this import creates (archive id to row data). */
  newUsers: Array<{ user: ArchiveUser; id: string; username: string }>;
  skipItems: Set<string>;
  clashes: { items: number; groups: number; users: number };
  renamed: number;
  matchedUsers: number;
  matchedStarters: number;
  examples: string[];
}

/** An import with no heartbeat for this long is taken to have been killed. */
const IMPORT_STALE_MS = 5 * 60 * 1000;
const IMPORT_BEAT_MS = 30 * 1000;

interface Created {
  userIds: string[];
  groupIds: string[];
  itemIds: string[];
  keys: string[];
  scopes: string[];
  mapIconIds: string[];
}

function normalizeCreated(raw: unknown): Created {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const list = (k: string): string[] =>
    Array.isArray(rec[k])
      ? (rec[k] as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
  return {
    userIds: list('userIds'),
    groupIds: list('groupIds'),
    itemIds: list('itemIds'),
    keys: list('keys'),
    scopes: list('scopes'),
    mapIconIds: list('mapIconIds'),
  };
}

function sniffContentType(head: Buffer): string {
  if (head.length >= 4 && head[0] === 0x89 && head.toString('latin1', 1, 4) === 'PNG')
    return 'image/png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8) return 'image/jpeg';
  if (head.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
  if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp';
  const text = head.toString('utf8', 0, 256).trimStart().toLowerCase();
  if (text.startsWith('<svg') || (text.startsWith('<?xml') && text.includes('<svg')))
    return 'image/svg+xml';
  return 'application/octet-stream';
}

@Injectable()
export class ArchiveImportService {
  private readonly log = new Logger(ArchiveImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly engine: DataLayerEngine,
  ) {}

  // ---- reading and checking ----

  /** Open an archive and check its version, shape and every checksum. */
  async load(
    archivePath: string,
    say: (m: string) => void,
  ): Promise<{ loaded: Loaded; checked: { files: number; bytes: number } }> {
    const reader = await ZipReader.open(archivePath);
    try {
      if (!reader.has('manifest.json')) {
        throw new ArchiveError(
          'This is not a GratisGIS organization archive (no manifest.json).',
          'not_an_archive',
        );
      }
      const manifest = await reader.json<ArchiveManifest>('manifest.json');
      if (!manifest || manifest.format !== ARCHIVE_FORMAT) {
        throw new ArchiveError('This is not a GratisGIS organization archive.', 'not_an_archive');
      }
      checkReadableVersion(manifest.version);
      if (
        !Array.isArray(manifest.entries) ||
        !Array.isArray(manifest.layers) ||
        !Array.isArray(manifest.objects)
      ) {
        throw new ArchiveError('The manifest is incomplete.', 'corrupt');
      }

      // Every listed file must exist, be a safe path, and match its size and checksum.
      let bytes = 0;
      const listed = new Set<string>();
      for (const e of manifest.entries) {
        if (!e || typeof e.path !== 'string' || !isSafeEntryPath(e.path)) {
          throw new ArchiveError('The manifest lists an unsafe file path.', 'unsafe');
        }
        if (listed.has(e.path))
          throw new ArchiveError(`The manifest lists ${e.path} twice.`, 'corrupt');
        listed.add(e.path);
        const entry = reader.entry(e.path);
        if (entry.size !== e.size) {
          throw new ArchiveError(`${e.path} is not the size the manifest says.`, 'corrupt');
        }
        const hash = createHash('sha256');
        for await (const chunk of await reader.stream(e.path)) hash.update(chunk as Buffer);
        if (hash.digest('hex') !== e.sha256) {
          throw new ArchiveError(
            `${e.path} does not match its checksum. The archive is damaged.`,
            'corrupt',
          );
        }
        bytes += e.size;
      }
      say(`Checked ${manifest.entries.length} files (${bytes} bytes): all checksums match.`);

      const org = parseOrgFile(await reader.json('org.json'));
      const users = parseUsers(await reader.json('users.json'));
      const groups = parseGroups(await reader.json('groups.json'));
      const mapIcons = parseMapIcons(await reader.json('map-icons.json'));

      const itemEntries: Array<{ id: string; path: string }> = [];
      for (const e of manifest.entries) {
        const m = /^items\/([0-9a-f-]{36})\/item\.json$/.exec(e.path);
        if (m) itemEntries.push({ id: m[1]!, path: e.path });
      }
      const items: Loaded['items'] = [];
      for (const ie of itemEntries) {
        const file = parseItemFile(await reader.json(ie.path), ie.path);
        if (file.id !== ie.id)
          throw new ArchiveError(`${ie.path} holds a different item id.`, 'corrupt');
        for (const l of file.layers) {
          if (!listed.has(l.entry))
            throw new ArchiveError(
              `${ie.path} names a layer file the manifest does not list.`,
              'corrupt',
            );
        }
        items.push({
          file,
          attachments: 0,
          threads: 0,
          submissions: 0,
        });
      }
      return {
        loaded: { reader, manifest, org, users, groups, mapIcons, itemEntries, items },
        checked: { files: manifest.entries.length, bytes },
      };
    } catch (err) {
      await reader.close().catch(() => undefined);
      throw err;
    }
  }

  // ---- target ----

  private async resolveTarget(intoOrgId: string | undefined) {
    const multi = isMultiTenant();
    let org;
    if (intoOrgId) {
      org = await runAsSystem(
        'org-import',
        async () => await this.prisma.organization.findFirst({ where: { id: intoOrgId } }),
      );
      if (!org) throw new ArchiveError(`No organization has the id ${intoOrgId}.`, 'target');
    } else {
      if (multi) {
        throw new ArchiveError(
          'This install serves many organizations. Name the target with --into-org <id>.',
          'target',
        );
      }
      const all = await runAsSystem(
        'org-import',
        async () => await this.prisma.organization.findMany({ take: 2 }),
      );
      if (all.length !== 1) {
        throw new ArchiveError(
          all.length === 0
            ? 'This install has no organization yet. Start it once and sign in, then import.'
            : 'This install has more than one organization. Name the target with --into-org <id>.',
          'target',
        );
      }
      org = all[0]!;
    }
    const state = normalizeOrgState(org.state);
    if (!orgStateAllows(state, 'write', { isAdmin: true })) {
      throw new ArchiveError(
        `The target organization is ${state} and cannot take new data.`,
        'target',
      );
    }
    const itemsBefore = await runAsOrg(
      org.id,
      async () => await this.prisma.item.count({ where: { orgId: org.id, deletedAt: null } }),
    );
    return { org, itemsBefore, tenancy: (multi ? 'multi' : 'single') as 'single' | 'multi' };
  }

  // ---- id map ----

  private async freeIds(model: 'item' | 'group' | 'user', ids: string[]): Promise<Set<string>> {
    const taken = new Set<string>();
    for (let i = 0; i < ids.length; i += 1000) {
      const chunk = ids.slice(i, i + 1000);
      const rows = await runAsSystem(
        'org-import',
        async () =>
          await (model === 'item'
            ? this.prisma.item.findMany({ where: { id: { in: chunk } }, select: { id: true } })
            : model === 'group'
              ? this.prisma.group.findMany({ where: { id: { in: chunk } }, select: { id: true } })
              : this.prisma.user.findMany({ where: { id: { in: chunk } }, select: { id: true } })),
      );
      for (const r of rows) taken.add(r.id);
    }
    return taken;
  }

  private async buildIdMaps(l: Loaded, targetOrgId: string): Promise<IdMaps> {
    const ids = new Map<string, string>();
    const userTarget = new Map<string, string>();
    const skipItems = new Set<string>();
    const examples: string[] = [];
    const clashes = { items: 0, groups: 0, users: 0 };
    let matchedStarters = 0;

    // Built-in starters (basemaps, templates) the org already has are reused, not copied.
    const starters = await runAsOrg(
      targetOrgId,
      async () =>
        await this.prisma.item.findMany({
          where: { orgId: targetOrgId, deletedAt: null, seedKind: { not: null } },
          select: { id: true, type: true, seedKind: true },
        }),
    );
    const starterBy = new Map(starters.map((s) => [`${s.type}/${s.seedKind}`, s.id]));

    const itemIds = l.items.map((i) => i.file.id);
    const takenItems = await this.freeIds('item', itemIds);
    const usedNew = new Set<string>();
    const fresh = () => {
      let v = randomUUID();
      while (usedNew.has(v)) v = randomUUID();
      usedNew.add(v);
      return v;
    };
    for (const { file } of l.items) {
      const starter = file.seedKind ? starterBy.get(`${file.type}/${file.seedKind}`) : undefined;
      if (starter) {
        ids.set(file.id, starter);
        skipItems.add(file.id);
        matchedStarters += 1;
      } else if (takenItems.has(file.id)) {
        ids.set(file.id, fresh());
        clashes.items += 1;
      } else {
        ids.set(file.id, file.id);
      }
    }

    const takenGroups = await this.freeIds(
      'group',
      l.groups.map((g) => g.id),
    );
    for (const g of l.groups) {
      if (takenGroups.has(g.id)) {
        ids.set(g.id, fresh());
        clashes.groups += 1;
      } else ids.set(g.id, g.id);
    }

    // People: matched by email inside the target org, otherwise created.
    const existing = await runAsOrg(
      targetOrgId,
      async () =>
        await this.prisma.user.findMany({
          // People only: a service account has a generated address and must never be matched to someone in an archive.
          where: { orgId: targetOrgId, deletedAt: null, kind: 'person' },
          select: { id: true, email: true },
          orderBy: { createdAt: 'asc' },
        }),
    );
    const byEmail = new Map<string, string>();
    for (const u of existing)
      if (!byEmail.has(u.email.toLowerCase())) byEmail.set(u.email.toLowerCase(), u.id);
    const takenUsers = await this.freeIds(
      'user',
      l.users.map((u) => u.id),
    );
    const usernames = await runAsSystem('org-import', async () => {
      const found = new Set<string>();
      const names = l.users.map((u) => u.username);
      for (let i = 0; i < names.length; i += 1000) {
        const rows = await this.prisma.user.findMany({
          where: { username: { in: names.slice(i, i + 1000) } },
          select: { username: true },
        });
        for (const r of rows) found.add(r.username);
      }
      return found;
    });
    const newUsers: IdMaps['newUsers'] = [];
    let matchedUsers = 0;
    let renamed = 0;
    for (const u of l.users) {
      // A service account is never matched to a person by address.
      const hit = u.deletedAt || u.kind === 'service' ? undefined : byEmail.get(u.email.toLowerCase());
      if (hit) {
        userTarget.set(u.id, hit);
        ids.set(u.id, hit);
        matchedUsers += 1;
        if (examples.length < EXAMPLES) examples.push(u.email);
        continue;
      }
      let id = u.id;
      if (takenUsers.has(u.id)) {
        id = fresh();
        clashes.users += 1;
      }
      let username = u.username;
      if (usernames.has(username)) {
        // Usernames are unique across the whole install, so a taken one is renamed.
        let n = 1;
        for (;;) {
          const candidate = `${u.username}.imported${n === 1 ? '' : n}`;
          const inDb = usernames.has(candidate)
            ? true
            : (await runAsSystem(
                'org-import',
                async () =>
                  await this.prisma.user.findFirst({
                    where: { username: candidate },
                    select: { id: true },
                  }),
              )) !== null;
          if (!inDb) {
            username = candidate;
            break;
          }
          usernames.add(candidate);
          n += 1;
        }
        renamed += 1;
      }
      usernames.add(username);
      ids.set(u.id, id);
      userTarget.set(u.id, id);
      newUsers.push({ user: u, id, username });
    }
    return {
      ids,
      userTarget,
      newUsers,
      skipItems,
      clashes,
      renamed,
      matchedUsers,
      matchedStarters,
      examples,
    };
  }

  // ---- the report ----

  async run(opts: ImportOptions): Promise<ImportReport> {
    const say = opts.log ?? ((m: string) => this.log.log(m));
    const { loaded, checked } = await this.load(opts.archivePath, say);
    const { reader, manifest } = loaded;
    const workDir = opts.workDir ?? (await mkdtemp(join(tmpdir(), 'org-import-')));
    const ownsWorkDir = opts.workDir === undefined;
    try {
      const target = await this.resolveTarget(opts.intoOrgId);
      const sourceHash = sha256Hex(
        JSON.stringify([
          manifest.createdAt,
          manifest.organization.id,
          manifest.entries.map((e) => e.sha256),
        ]),
      );
      const journalNote = await this.settlePriorRuns(target.org.id, sourceHash, opts, say);
      const maps = await this.buildIdMaps(loaded, target.org.id);

      // Per-item counts, from the files themselves.
      for (const it of loaded.items) {
        const base = `items/${it.file.id}`;
        if (reader.has(`${base}/attachments.jsonl`)) {
          for await (const _row of this.lines(reader, `${base}/attachments.jsonl`)) {
            void _row;
            it.attachments += 1;
          }
        }
        if (reader.has(`${base}/comments.json`)) {
          it.threads = parseThreads(
            await reader.json(`${base}/comments.json`),
            `${base}/comments.json`,
          ).length;
        }
        if (reader.has(`${base}/submissions.jsonl`)) {
          for await (const _row of this.lines(reader, `${base}/submissions.jsonl`)) {
            void _row;
            it.submissions += 1;
          }
        }
      }

      const warnings = [...manifest.warnings];
      if (journalNote) warnings.push(journalNote);
      const created = loaded.items.filter((i) => !maps.skipItems.has(i.file.id));
      // The same checks a person's save goes through. A forged archive is
      // refused here, in the dry run too, before anything is written.
      for (const it of created) {
        await checkImportedItem({ type: it.file.type, title: it.file.title, data: it.file.data });
      }
      const sum = (f: (i: Loaded['items'][number]) => number) =>
        created.reduce((n, i) => n + f(i), 0);
      const sharesCount = sum((i) => i.file.shares.length);
      const willCreate: ImportCounts = {
        users: maps.newUsers.length,
        groups: loaded.groups.length,
        groupMembers: loaded.groups.reduce((n, g) => n + g.members.length, 0),
        items: created.length,
        layers: sum((i) => i.file.layers.length),
        features: sum((i) => i.file.layers.reduce((n, l) => n + l.featureCount, 0)),
        attachments: sum((i) => i.attachments),
        objects: manifest.objects.length,
        objectBytes: manifest.objects.reduce((n, o) => n + o.size, 0),
        shares: sharesCount,
        commentThreads: sum((i) => i.threads),
        comments: manifest.counts?.comments ?? 0,
        formSubmissions: sum((i) => i.submissions),
        mapIcons: loaded.mapIcons.length,
      };
      const settingsApply = target.itemsBefore === 0;
      const skipped: ImportReport['skipped'] = [
        {
          what: 'API keys',
          count: manifest.counts?.apiKeys ?? 0,
          why: 'A key cannot be recreated without its secret. Create new keys after the import.',
        },
        {
          what: 'Audit log events',
          count: manifest.counts?.auditEvents ?? 0,
          why: 'Kept in the archive (audit.jsonl). The new install starts its own log.',
        },
        ...manifest.exclusions.map((e) => ({ what: e.what, count: 0, why: e.why })),
      ];
      if (manifest.externalReferences.length > 0) {
        warnings.push(
          `${manifest.externalReferences.length} item(s) of other organizations are named by these items. They were not exported, and the references may not resolve here.`,
        );
      }
      const report: ImportReport = {
        dryRun: !opts.apply,
        archive: {
          version: manifest.version,
          createdAt: manifest.createdAt,
          sourceOrg: { slug: manifest.organization.slug, name: manifest.organization.name },
          bytes: reader.fileSize,
        },
        target: {
          orgId: target.org.id,
          slug: target.org.slug,
          name: target.org.name,
          itemsBefore: target.itemsBefore,
          tenancy: target.tenancy,
        },
        checksums: { filesChecked: checked.files, bytesChecked: checked.bytes },
        willCreate,
        matched: {
          users: maps.matchedUsers,
          starterItems: maps.matchedStarters,
          examples: maps.examples,
        },
        idClashes: maps.clashes,
        renamedUsernames: maps.renamed,
        usersCreatedDisabled: maps.newUsers.filter((u) => !u.user.deletedAt && u.user.kind !== 'service').length,
        // Service accounts come in as they were, with no keys (keys are never in an archive): make new ones.
        serviceAccountsNeedKeys: maps.newUsers.filter((u) => !u.user.deletedAt && u.user.kind === 'service').length,
        organizationSettings: settingsApply
          ? {
              applied: true,
              reason: 'The target has no items yet, so the archive settings are applied.',
            }
          : {
              applied: false,
              reason: `The target already has ${target.itemsBefore} item(s), so its own settings are kept.`,
            },
        skipped,
        warnings,
      };
      if (!opts.apply) return report;

      const outcome = await this.apply(
        loaded,
        maps,
        target.org.id,
        sourceHash,
        settingsApply,
        workDir,
        say,
        report,
      );
      report.result = outcome;
      return report;
    } finally {
      await reader.close().catch(() => undefined);
      if (ownsWorkDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async *lines(reader: ZipReader, path: string): AsyncGenerator<unknown> {
    const rl = createInterface({ input: await reader.stream(path), crlfDelay: Infinity });
    let n = 0;
    for await (const line of rl) {
      if (!line.trim()) continue;
      n += 1;
      try {
        yield JSON.parse(line);
      } catch {
        throw new ArchiveError(`${path} line ${n} is not valid JSON.`, 'corrupt');
      }
    }
  }

  // ---- writing ----

  /**
   * Look at earlier runs of this same archive into this organization.
   * A finished one stops a second copy by accident. One still marked
   * running with a live heartbeat stops two imports at once. One that
   * stopped beating was killed, and what it left is removed first (when
   * applying) so the rerun does not duplicate it.
   */
  private async settlePriorRuns(
    orgId: string,
    sourceHash: string,
    opts: ImportOptions,
    say: (m: string) => void,
  ): Promise<string | null> {
    const rows = await runAsOrg(
      orgId,
      async () =>
        await this.prisma.orgImport.findMany({
          where: { orgId, sourceHash },
          orderBy: { startedAt: 'asc' },
        }),
    );
    const done = rows.find((r) => r.state === 'complete');
    if (done && !opts.allowRepeat) {
      throw new ArchiveError(
        `This archive was already imported into this organization on ${done.finishedAt?.toISOString() ?? done.startedAt.toISOString()}. Importing it again makes a second copy. Add --again to do that on purpose.`,
        'target',
      );
    }
    const running = rows.filter((r) => r.state === 'running');
    const live = running.find((r) => Date.now() - r.heartbeatAt.getTime() < IMPORT_STALE_MS);
    if (live) {
      throw new ArchiveError(
        'An import of this archive into this organization started less than five minutes ago and may still be running. Wait for it, or try again later.',
        'target',
      );
    }
    const notes: string[] = [];
    if (running.length > 0) {
      if (!opts.apply) {
        notes.push(
          'An earlier import of this archive was interrupted. Applying this one removes what it left behind first.',
        );
      } else {
        for (const r of running) {
          say('An earlier import of this archive was interrupted. Removing what it left behind.');
          await this.cleanRun(orgId, r, say);
        }
      }
    }
    // Killed imports of other archives into this organization. They are not
    // this archive's to remove unless the operator says so.
    const others = await runAsOrg(
      orgId,
      async () =>
        await this.prisma.orgImport.findMany({
          where: {
            orgId,
            state: 'running',
            sourceHash: { not: sourceHash },
            heartbeatAt: { lt: new Date(Date.now() - IMPORT_STALE_MS) },
          },
          orderBy: { startedAt: 'asc' },
        }),
    );
    if (others.length > 0) {
      if (opts.apply && opts.resume) {
        for (const r of others) {
          say(`Removing what the interrupted import ${r.id} (another archive) left behind.`);
          await this.cleanRun(orgId, r, say);
        }
      } else {
        const list = others.map((r) => `${r.id} (started ${r.startedAt.toISOString()})`).join(', ');
        notes.push(
          `Interrupted import(s) of another archive left data in this organization: ${list}. Add --resume with --apply to remove what they left; without it they are left alone.`,
        );
      }
    }
    return notes.length > 0 ? notes.join(' ') : null;
  }

  private async cleanRun(
    orgId: string,
    r: { id: string; created: unknown },
    say: (m: string) => void,
  ): Promise<void> {
    const c = normalizeCreated(r.created);
    const keys = await runAsOrg(
      orgId,
      async () =>
        await this.prisma.orgImportKey.findMany({
          where: { importId: r.id, orgId },
          select: { key: true },
        }),
    );
    c.keys = [...new Set([...c.keys, ...keys.map((k) => k.key)])];
    await this.rollback(orgId, c, say);
    await runAsOrg(
      orgId,
      async () =>
        await this.prisma.orgImport.update({
          where: { id: r.id },
          data: { state: 'rolled_back', finishedAt: new Date() },
        }),
    );
  }

  private async apply(
    l: Loaded,
    maps: IdMaps,
    orgId: string,
    sourceHash: string,
    applySettings: boolean,
    workDir: string,
    say: (m: string) => void,
    report: ImportReport,
  ): Promise<{ created: ImportCounts; featuresLoaded: number }> {
    const created: Created = {
      userIds: [],
      groupIds: [],
      itemIds: [],
      keys: [],
      scopes: [],
      mapIconIds: [],
    };
    // The journal names only what exists. It starts empty. People, groups,
    // items and map icons are added in the transaction that creates them,
    // layer scopes just before a layer's features are copied, and every
    // stored file as it goes up. The ids an import plans to use are not
    // listed: a killed run never made them, and another import may hold
    // them by the time this one is cleaned up.
    const journalState: Created = {
      userIds: [],
      groupIds: [],
      itemIds: [],
      keys: [],
      scopes: [],
      mapIconIds: [],
    };
    const journal = await runAsOrg(
      orgId,
      async () =>
        await this.prisma.orgImport.create({
          data: { orgId, sourceHash, state: 'running', created: journalState as never },
        }),
    );
    const beat = setInterval(() => {
      runAsOrg(
        orgId,
        async () =>
          await this.prisma.orgImport.update({
            where: { id: journal.id },
            data: { heartbeatAt: new Date() },
          }),
      ).catch(() => undefined);
    }, IMPORT_BEAT_MS);
    beat.unref();
    try {
      const result = await runAsOrg(orgId, async () => {
        const objects = await this.uploadObjects(l, maps, orgId, workDir, created, say, journal.id);
        const rw: Rewriter = { objects, ids: maps.ids };
        const counts = await this.writeRows(
          l,
          maps,
          rw,
          orgId,
          applySettings,
          created,
          say,
          report,
          { id: journal.id, state: journalState },
        );
        const featuresLoaded = await this.loadFeatures(l, maps, orgId, created, say, objects, {
          id: journal.id,
          state: journalState,
        });
        counts.features = featuresLoaded;
        counts.objects = objects.size;
        return { created: counts, featuresLoaded };
      });
      await runAsOrg(
        orgId,
        async () =>
          await this.prisma.orgImport.update({
            where: { id: journal.id },
            data: { state: 'complete', finishedAt: new Date() },
          }),
      );
      return result;
    } catch (err) {
      say(
        `The import failed (${err instanceof Error ? err.message : String(err)}). Removing what it created.`,
      );
      await this.rollback(orgId, created, say);
      await runAsOrg(
        orgId,
        async () =>
          await this.prisma.orgImport.update({
            where: { id: journal.id },
            data: { state: 'rolled_back', finishedAt: new Date() },
          }),
      ).catch(() => undefined);
      throw err;
    } finally {
      clearInterval(beat);
    }
  }

  private async uploadObjects(
    l: Loaded,
    maps: IdMaps,
    orgId: string,
    workDir: string,
    created: Created,
    say: (m: string) => void,
    journalId: string,
  ): Promise<Map<string, { key: string; url: string }>> {
    const out = new Map<string, { key: string; url: string }>();
    // Which item an attachment belongs to, so storage use is counted against it.
    const keyItem = new Map<string, string>();
    for (const it of l.items) {
      const p = `items/${it.file.id}/attachments.jsonl`;
      if (!l.reader.has(p)) continue;
      for await (const raw of this.lines(l.reader, p)) {
        const row = parseAttachmentRow(raw, p);
        keyItem.set(row.storageKey, maps.ids.get(it.file.id) ?? it.file.id);
      }
    }
    let n = 0;
    for (const obj of l.manifest.objects) {
      n += 1;
      if (!isSafeEntryPath(obj.entry))
        throw new ArchiveError('The manifest names an unsafe object path.', 'unsafe');
      const kind = keyKind(obj.key);
      const local = join(workDir, `object-${n}`);
      await rm(local, { force: true });
      // The first bytes are taken as they stream past, so the file is not opened a second time.
      let head: Buffer = Buffer.alloc(0);
      const peek = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          if (head.length < 512) head = Buffer.concat([head, chunk]).subarray(0, 512);
          cb(null, chunk);
        },
      });
      await pipeline(
        await l.reader.stream(obj.entry),
        peek,
        createWriteStream(local, { flags: 'wx', mode: 0o600 }),
      );
      try {
        const contentType = sniffContentType(head);
        const itemId = keyItem.get(obj.key) ?? null;
        let res: { key: string; publicUrl: string };
        if (kind === 'map-icon' && obj.key.endsWith('.png')) {
          const { readFile } = await import('node:fs/promises');
          res = await this.storage.uploadBuffer(
            'map-icon',
            { orgId },
            await readFile(local),
            contentType,
            '.png',
          );
        } else {
          res = await this.storage.uploadLocalFile(
            kind as AssetKind,
            { orgId },
            local,
            contentType,
            { itemId },
          );
        }
        created.keys.push(res.key);
        out.set(obj.key, { key: res.key, url: res.publicUrl });
        // Named in the journal as soon as it is stored, so a kill leaves at
        // most the one file that was going up at that moment.
        await this.prisma.orgImportKey.create({
          data: { importId: journalId, orgId, key: res.key },
        });
      } finally {
        await rm(local, { force: true });
      }
      if (n % 200 === 0) say(`Uploaded ${n} of ${l.manifest.objects.length} stored files.`);
    }
    if (l.manifest.objects.length > 0) say(`Uploaded ${l.manifest.objects.length} stored files.`);
    return out;
  }

  private async freeRowIds(
    table: 'featureAttachment' | 'commentThread' | 'comment' | 'formSubmission' | 'mapIconUpload',
    ids: string[],
  ) {
    const taken = new Set<string>();
    for (let i = 0; i < ids.length; i += 1000) {
      const chunk = ids.slice(i, i + 1000);
      const rows = await runAsSystem('org-import', async () => {
        const where = { id: { in: chunk } };
        const select = { id: true };
        switch (table) {
          case 'featureAttachment':
            return await this.prisma.featureAttachment.findMany({ where, select });
          case 'commentThread':
            return await this.prisma.commentThread.findMany({ where, select });
          case 'comment':
            return await this.prisma.comment.findMany({ where, select });
          case 'formSubmission':
            return await this.prisma.formSubmission.findMany({ where, select });
          default:
            return await this.prisma.mapIconUpload.findMany({ where, select });
        }
      });
      for (const r of rows) taken.add(r.id);
    }
    return (id: string) => (taken.has(id) ? randomUUID() : id);
  }

  private async writeRows(
    l: Loaded,
    maps: IdMaps,
    rw: Rewriter,
    orgId: string,
    applySettings: boolean,
    created: Created,
    say: (m: string) => void,
    report: ImportReport,
    journal: { id: string; state: Created },
  ): Promise<ImportCounts> {
    const counts: ImportCounts = {
      users: 0,
      groups: 0,
      groupMembers: 0,
      items: 0,
      layers: 0,
      features: 0,
      attachments: 0,
      objects: 0,
      objectBytes: 0,
      shares: 0,
      commentThreads: 0,
      comments: 0,
      formSubmissions: 0,
      mapIcons: 0,
    };
    const warn = (m: string) => {
      if (report.warnings.length < 500) report.warnings.push(m);
    };
    const mapUser = (id: string | null): string | null =>
      id === null ? null : (maps.userTarget.get(id) ?? null);
    const adminUser =
      l.users.find((u) => u.orgRole === 'admin' && u.kind !== 'service' && maps.userTarget.has(u.id) && !u.deletedAt) ??
      l.users.find((u) => u.kind !== 'service' && maps.userTarget.has(u.id));
    let fallbackOwner = adminUser ? maps.userTarget.get(adminUser.id)! : null;
    if (!fallbackOwner) {
      const any = await this.prisma.user.findFirst({
        where: { orgId, deletedAt: null, disabledAt: null, kind: 'person' },
        orderBy: { createdAt: 'asc' },
      });
      fallbackOwner = any?.id ?? null;
    }
    if (!fallbackOwner)
      throw new ArchiveError(
        'The archive has no people and the target has none to own the items.',
        'corrupt',
      );
    const owner = (id: string | null): string => mapUser(id) ?? fallbackOwner!;
    const now = new Date();
    const jsonOrNull = (v: unknown) =>
      v === null || v === undefined ? Prisma.JsonNull : (v as Prisma.InputJsonValue);
    const rewrite = <T>(v: T): T => rewriteJson(v, rw);
    const rewriteStr = (s: string | null): string | null =>
      s === null ? null : rewriteString(s, rw);
    const itemIdOf = (old: string): string => maps.ids.get(old) ?? old;
    const uploadedKeys = new Set([...rw.objects.values()].map((o) => o.key));
    // A collection made under the rule that follows the map's marks arrives marked again. Its map's ticks
    // arrive without a name and count only for the layers in the collection's own record, which is
    // restamped below, so it comes back as open as it was. An older collection arrives with no marker.
    const cleanData = (f: {
      type: string;
      title: string;
      data: unknown;
      ownerId?: string | null;
    }): Prisma.InputJsonValue => {
      const cleaned = cleanDataBase(f);
      if (f.type === 'data_collection' && collectionUsesLayerMarks(f.data)) {
        return { ...(cleaned as Record<string, Prisma.InputJsonValue>), [LAYER_MARKS]: 'map' } as Prisma.InputJsonValue;
      }
      return cleaned;
    };
    const cleanDataBase = (f: {
      type: string;
      title: string;
      data: unknown;
    }): Prisma.InputJsonValue => {
      const { data, clearedKeys } = cleanImportedItemData(
        { type: f.type, data: f.type === 'data_collection' ? withLayerFormKeysRewritten(rewrite(f.data), rw) : rewrite(f.data) },
        uploadedKeys,
      );
      if (clearedKeys > 0) {
        warn(
          `"${f.title}" named ${clearedKeys} stored file(s) that are not in the archive. The reference was cleared.`,
        );
      }
      // A collection that uses a map records the layers that map draws, as
      // imported, so it arrives working as it was set up.
      if (f.type === 'data_collection') {
        const mapId = (data as { mapId?: unknown } | null)?.mapId;
        if (typeof mapId === 'string' && mapId.length > 0) {
          const mapFile = l.items.find((i) => i.file.type === 'map' && itemIdOf(i.file.id) === mapId);
          if (!mapFile) {
            warn(
              `"${f.title}" uses a map that is not in this archive, so collecting through it stays switched off until its owner saves its settings again.`,
            );
          }
          return stampCollectorMapLayers(data, mapFile ? rewrite(mapFile.file.data) : null) as Prisma.InputJsonValue;
        }
      }
      return data;
    };

    try {
      await this.prisma.$transaction(
        async (tx) => {
          // Organization settings.
          if (applySettings) {
            const s = l.org.settings;
            await tx.organization.update({
              where: { id: orgId },
              data: {
                landingTitle: s.landingTitle,
                landingSubtitle: s.landingSubtitle,
                landingHeroImageUrl: rewriteStr(s.landingHeroImageUrl),
                landingShowPublicItems: s.landingShowPublicItems,
                landingFeaturedItemIds: s.landingFeaturedItemIds.map((x) => maps.ids.get(x) ?? x),
                osmOverpassEndpoint: s.osmOverpassEndpoint,
                timeZone: s.timeZone,
                embedOrigins: s.embedOrigins,
                onboarding: jsonOrNull(s.onboarding) as Prisma.InputJsonValue,
                dismissedSeedKinds: s.dismissedSeedKinds,
              },
            });
            for (const t of l.org.notificationTemplates) {
              await tx.notificationTemplate.upsert({
                where: {
                  orgId_type_channel: { orgId, type: t.type as never, channel: t.channel as never },
                },
                create: {
                  orgId,
                  type: t.type as never,
                  channel: t.channel as never,
                  subject: t.subject,
                  bodyText: t.bodyText,
                  bodyHtml: t.bodyHtml,
                },
                update: { subject: t.subject, bodyText: t.bodyText, bodyHtml: t.bodyHtml },
              });
            }
          }

          // People: created disabled, until someone invites them.
          for (let i = 0; i < maps.newUsers.length; i += BATCH) {
            const chunk = maps.newUsers.slice(i, i + BATCH);
            await tx.user.createMany({
              data: chunk.map(({ user: u, id, username }) => ({
                id,
                orgId,
                username,
                // A service account never keeps an address from the archive (outside input): it gets one that cannot receive mail.
                email: u.kind === 'service' ? serviceEmail(id) : u.email,
                fullName: u.fullName,
                // An archive is outside input: a service account never comes in as an admin.
                orgRole: u.kind === 'service' && u.orgRole !== 'contributor' ? 'viewer' : u.orgRole,
                kind: u.kind,
                serviceNote: u.kind === 'service' ? u.serviceNote : null,
                avatarUrl: rewriteStr(u.avatarUrl),
                createdAt: new Date(u.createdAt),
                lastSeenAt: null,
                // A service account needs no invitation (it has no sign-in), so it never waits as an
                // imported invite. It comes in as it was. Its keys are not in an archive: make new ones.
                disabledAt: u.kind === 'service' ? (u.disabledAt ? new Date(u.disabledAt) : null) : u.deletedAt ? null : now,
                // No sign-in account yet: waits for an invite, and the
                // Keycloak sync must not treat the row as removed.
                pendingInviteAt: u.kind === 'service' || u.deletedAt ? null : now,
                deletedAt: u.deletedAt ? new Date(u.deletedAt) : null,
              })),
            });
            created.userIds.push(...chunk.map((c) => c.id));
          }
          // A service account keeps its contact when that person came in too (set after all rows exist).
          for (const { user: u, id } of maps.newUsers) {
            // The contact must be a live person in the archive; otherwise leave it empty so the list shows no contact.
            const named = u.kind === 'service' && u.serviceContactId !== null ? l.users.find((x) => x.id === u.serviceContactId) : undefined;
            const contact = named && named.kind === 'person' && !named.deletedAt ? maps.userTarget.get(named.id) : undefined;
            if (contact !== undefined && contact !== id) await tx.user.update({ where: { id }, data: { serviceContactId: contact } });
          }
          counts.users = maps.newUsers.length;
          const overrides = maps.newUsers.flatMap(({ user: u, id }) =>
            u.capabilityOverrides.map((c) => ({
              userId: id,
              capability: c.capability,
              enabled: c.enabled,
              note: c.note,
              grantedBy: fallbackOwner!,
            })),
          );
          for (let i = 0; i < overrides.length; i += BATCH) {
            await tx.userCapabilityOverride.createMany({ data: overrides.slice(i, i + BATCH) });
          }

          // Groups.
          for (let i = 0; i < l.groups.length; i += BATCH) {
            const chunk = l.groups.slice(i, i + BATCH);
            await tx.group.createMany({
              data: chunk.map((g) => ({
                id: itemIdOf(g.id),
                orgId,
                title: g.title,
                description: g.description,
                access: g.access,
                ownerId: owner(g.ownerId),
                thumbnailUrl: rewriteStr(g.thumbnailUrl),
                createdAt: new Date(g.createdAt),
              })),
            });
            created.groupIds.push(...chunk.map((g) => itemIdOf(g.id)));
          }
          counts.groups = l.groups.length;
          const members = l.groups.flatMap((g) =>
            g.members
              .filter((m) => mapUser(m.userId) !== null)
              .map((m) => ({
                groupId: itemIdOf(g.id),
                userId: mapUser(m.userId)!,
                role: m.role,
                joinedAt: new Date(m.joinedAt),
              })),
          );
          for (let i = 0; i < members.length; i += BATCH) {
            await tx.groupMember.createMany({
              data: members.slice(i, i + BATCH),
              skipDuplicates: true,
            });
          }
          counts.groupMembers = members.length;

          // Items. Their settings are rewritten so every reference points at the new ids and keys.
          const fresh = l.items.filter((i) => !maps.skipItems.has(i.file.id));
          for (let i = 0; i < fresh.length; i += BATCH) {
            const chunk = fresh.slice(i, i + BATCH);
            // An imported item that names a layer already here ends that layer's repeat copy flag for good.
            // The cleaned data is made once per item: making it twice would repeat its warnings in the report.
            const cleaned = chunk.map(({ file: f }) => cleanData(f));
            for (const [k, { file: f }] of chunk.entries()) await endRepeatForMentionsIn(tx, orgId, itemIdOf(f.id), cleaned[k]);
            await tx.item.createMany({
              data: chunk.map(({ file: f }, k) => ({
                id: itemIdOf(f.id),
                orgId,
                ownerId: owner(f.ownerId),
                type: f.type as never,
                title: f.title,
                description: f.description,
                tags: f.tags,
                thumbnailUrl: rewriteStr(f.thumbnailUrl),
                thumbnailDesign: jsonOrNull(f.thumbnailDesign),
                license: f.license,
                data: cleaned[k]!,
                storageRef: rewriteStr(f.storageRef),
                access: f.access,
                createdAt: new Date(f.createdAt),
                updatedAt: new Date(f.updatedAt),
                bbox: f.bbox,
                bboxSrs: f.bboxSrs,
                publicGeoBoundaryId: f.publicGeoBoundaryId ? itemIdOf(f.publicGeoBoundaryId) : null,
                orgGeoBoundaryId: f.orgGeoBoundaryId ? itemIdOf(f.orgGeoBoundaryId) : null,
                seedKind: f.seedKind,
              })),
            });
            created.itemIds.push(...chunk.map((c) => itemIdOf(c.file.id)));
          }
          counts.items = fresh.length;
          say(`Created ${counts.users} people, ${counts.groups} groups, ${counts.items} items.`);

          // Sharing, attachments, comments and form answers, item by item.
          const shareRows: Prisma.ItemShareCreateManyInput[] = [];
          const flushShares = async () => {
            for (let i = 0; i < shareRows.length; i += BATCH) {
              await tx.itemShare.createMany({
                data: shareRows.slice(i, i + BATCH),
                skipDuplicates: true,
              });
            }
            counts.shares += shareRows.length;
            shareRows.length = 0;
          };
          for (const it of fresh) {
            const f = it.file;
            const newItemId = itemIdOf(f.id);
            for (const s of f.shares) {
              const principal = maps.ids.get(s.principalId);
              if (!principal) {
                warn(
                  `A share of "${f.title}" names someone who is not in the archive and was skipped.`,
                );
                continue;
              }
              shareRows.push({
                itemId: newItemId,
                principalType: s.principalType,
                principalId: principal,
                permission: s.permission,
                createdAt: new Date(s.createdAt),
                geoLimit: jsonOrNull(s.geoLimit),
                geoBoundaryId: s.geoBoundaryId ? itemIdOf(s.geoBoundaryId) : null,
                rowScope: s.rowScope,
                editRowScope: s.editRowScope,
                expiresAt: s.expiresAt ? new Date(s.expiresAt) : null,
              });
            }
            if (shareRows.length >= BATCH) await flushShares();

            const base = `items/${f.id}`;
            // Attachments.
            if (l.reader.has(`${base}/attachments.jsonl`)) {
              let page: ArchiveAttachmentRow[] = [];
              const flush = async () => {
                if (page.length === 0) return;
                const pick = await this.freeRowIds(
                  'featureAttachment',
                  page.map((r) => r.id),
                );
                const rows: Prisma.FeatureAttachmentCreateManyInput[] = [];
                for (const r of page) {
                  const obj = rw.objects.get(r.storageKey);
                  if (!obj) {
                    warn(
                      `An attachment of "${f.title}" (${r.fileName}) has no file in the archive and was skipped.`,
                    );
                    continue;
                  }
                  rows.push({
                    id: pick(r.id),
                    itemId: newItemId,
                    layerId: r.layerId,
                    featureId: r.featureId,
                    fileName: r.fileName,
                    mime: r.mime,
                    sizeBytes: r.sizeBytes,
                    storageKey: obj.key,
                    storageUrl: obj.url,
                    createdAt: new Date(r.createdAt),
                    createdBy: owner(r.createdBy),
                  });
                }
                await tx.featureAttachment.createMany({ data: rows });
                counts.attachments += rows.length;
                page = [];
              };
              for await (const raw of this.lines(l.reader, `${base}/attachments.jsonl`)) {
                page.push(parseAttachmentRow(raw, `${base}/attachments.jsonl`));
                if (page.length >= BATCH) await flush();
              }
              await flush();
            }

            // Comments.
            if (l.reader.has(`${base}/comments.json`)) {
              const threads = parseThreads(
                await l.reader.json(`${base}/comments.json`),
                `${base}/comments.json`,
              );
              const tPick = await this.freeRowIds(
                'commentThread',
                threads.map((t) => t.id),
              );
              const cPick = await this.freeRowIds(
                'comment',
                threads.flatMap((t) => t.comments.map((c) => c.id)),
              );
              for (const t of threads) {
                const tid = tPick(t.id);
                await tx.commentThread.create({
                  data: {
                    id: tid,
                    itemId: newItemId,
                    parentKind: t.parentKind,
                    parentId: rewriteString(t.parentId, rw),
                    resolved: t.resolved,
                    resolvedBy: t.resolvedBy ? owner(t.resolvedBy) : null,
                    resolvedAt: t.resolvedAt ? new Date(t.resolvedAt) : null,
                    createdBy: owner(t.createdBy),
                    createdAt: new Date(t.createdAt),
                    updatedAt: new Date(t.updatedAt),
                    comments: {
                      create: t.comments.map((c) => ({
                        id: cPick(c.id),
                        authorId: owner(c.authorId),
                        body: c.body,
                        createdAt: new Date(c.createdAt),
                        editedAt: c.editedAt ? new Date(c.editedAt) : null,
                      })),
                    },
                  },
                });
                counts.commentThreads += 1;
                counts.comments += t.comments.length;
              }
            }

            // Form answers.
            if (l.reader.has(`${base}/submissions.jsonl`)) {
              let page: ArchiveSubmissionRow[] = [];
              const flush = async () => {
                if (page.length === 0) return;
                const pick = await this.freeRowIds(
                  'formSubmission',
                  page.map((r) => r.id),
                );
                await tx.formSubmission.createMany({
                  data: page.map((r) => ({
                    id: pick(r.id),
                    formId: newItemId,
                    orgId,
                    clientId: r.clientId,
                    schemaVersion: r.schemaVersion,
                    response: rewrite(r.response) as Prisma.InputJsonValue,
                    submittedBy: mapUser(r.submittedBy),
                    capturedAt: new Date(r.capturedAt),
                    createdAt: new Date(r.createdAt),
                    verifiedAttachmentKeys: [],
                  })),
                  skipDuplicates: true,
                });
                counts.formSubmissions += page.length;
                page = [];
              };
              for await (const raw of this.lines(l.reader, `${base}/submissions.jsonl`)) {
                page.push(parseSubmissionRow(raw, `${base}/submissions.jsonl`));
                if (page.length >= BATCH) await flush();
              }
              await flush();
            }
          }
          await flushShares();

          // Map icons.
          const iconPick = await this.freeRowIds(
            'mapIconUpload',
            l.mapIcons.map((m) => m.id),
          );
          for (const m of l.mapIcons) {
            const obj = rw.objects.get(m.storageKey);
            if (!obj) {
              warn(`The map icon "${m.label}" has no file in the archive and was skipped.`);
              continue;
            }
            const id = iconPick(m.id);
            await tx.mapIconUpload.create({
              data: {
                id,
                storageKey: obj.key,
                storageUrl: obj.url,
                label: m.label,
                fileName: m.fileName,
                sizeBytes: m.sizeBytes,
                orgId,
                createdBy: owner(m.createdBy),
                createdAt: new Date(m.createdAt),
              },
            });
            created.mapIconIds.push(id);
            counts.mapIcons += 1;
          }
          // Saved in the same transaction as the rows, so the journal names
          // these rows exactly when they exist.
          journal.state.userIds = [...created.userIds];
          journal.state.groupIds = [...created.groupIds];
          journal.state.itemIds = [...created.itemIds];
          journal.state.mapIconIds = [...created.mapIconIds];
          await tx.orgImport.update({
            where: { id: journal.id },
            data: { created: journal.state as never },
          });
        },
        { timeout: 6 * 60 * 60 * 1000, maxWait: 60_000 },
      );
    } catch (err) {
      // A rolled-back transaction leaves no rows, so none are listed: the
      // failure cleanup must not delete rows this run never made.
      for (const list of [
        created.userIds,
        created.groupIds,
        created.itemIds,
        created.mapIconIds,
        journal.state.userIds,
        journal.state.groupIds,
        journal.state.itemIds,
        journal.state.mapIconIds,
      ])
        list.length = 0;
      throw err;
    }
    say(
      `Wrote ${counts.shares} shares, ${counts.attachments} attachments, ${counts.commentThreads} comment threads, ${counts.formSubmissions} form answers.`,
    );
    return counts;
  }

  private async loadFeatures(
    l: Loaded,
    maps: IdMaps,
    orgId: string,
    created: Created,
    say: (m: string) => void,
    objects: Rewriter['objects'],
    journal: { id: string; state: Created },
  ): Promise<number> {
    // Object keys only: bare ids in user data that happen to match a
    // remapped id must be left alone.
    const photoRw: Rewriter = { objects, ids: new Map() };
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) throw new Error('DATABASE_URL is not set; features cannot be loaded.');
    let total = 0;
    for (const it of l.items) {
      if (maps.skipItems.has(it.file.id)) continue;
      const itemId = maps.ids.get(it.file.id) ?? it.file.id;
      const ownerRow = await this.prisma.item.findFirst({
        where: { id: itemId, orgId },
        select: { ownerId: true },
      });
      if (!ownerRow) throw new Error(`Item ${itemId} was not created.`);
      for (const layer of it.file.layers) {
        if (layer.featureCount === 0) continue;
        const scope = this.engine.scope(itemId, layer.id);
        // Journaled before the first row is copied, so a kill mid-layer can
        // be cleaned up. The item is already committed, so it is named in
        // the journal and these rows are this run's own.
        created.scopes.push(scope);
        journal.state.scopes.push(scope);
        await this.prisma.orgImport.update({
          where: { id: journal.id },
          data: { created: journal.state as never },
        });
        // An area buffer's polygon is always worked out here from its point and distance: a file someone uploaded may
        // carry any polygon, and a genuine archive gets the same one back.
        const bufferRules = mapRulesFor(
          (
            await this.prisma.$queryRaw<Array<{ data: unknown }>>(
              Prisma.sql`SELECT data_json AS data FROM item WHERE org_id = ${orgId}::uuid AND type = 'form' AND deleted_at IS NULL AND data_json @> ${JSON.stringify({ linkedLayerId: itemId })}::jsonb ORDER BY id LIMIT 200`,
            )
          ).map((r) => r.data),
          layer.id,
        );
        const writer = new CopyWriter(databaseUrl, { orgId });
        let closed = false;
        let loaded = 0;
        try {
          await writer.start();
          const local = join(await mkdtemp(join(tmpdir(), 'org-import-layer-')), 'layer.parquet');
          try {
            await pipeline(await l.reader.stream(layer.entry), createWriteStream(local));
            await readLayerParquet({
              filePath: local,
              idColumn: layer.idColumn,
              geometryColumn: layer.geometryColumn,
              columns: layer.columns,
              batchSize: FEATURE_BATCH,
              onBatch: async (batch) => {
                await this.engine.copyFeaturesCreate(
                  batch.map((f) => ({
                    itemId,
                    layerId: layer.id,
                    principal: { sub: ownerRow.ownerId, displayName: '' },
                    globalId: f.globalId,
                    properties: recomputeBuffers(bufferRules, rewriteJson(f.properties, photoRw) as Record<string, unknown>),
                    geometry: f.geometry as never,
                  })),
                  writer,
                );
                loaded += batch.length;
              },
            });
          } finally {
            await rm(join(local, '..'), { recursive: true, force: true });
          }
          if (loaded !== layer.featureCount) {
            throw new ArchiveError(
              `Layer "${layer.name}" of "${it.file.title}" holds ${loaded} features but the manifest says ${layer.featureCount}.`,
              'corrupt',
            );
          }
          await writer.sealCopy();
          await this.engine.commitCopiedLayer(writer, {
            itemId,
            layerId: layer.id,
            removedEntityIds: [],
            authorSub: ownerRow.ownerId,
          });
          await writer.commit();
          closed = true;
        } finally {
          if (!closed) await writer.abort();
          await writer.close();
        }
        total += loaded;
        say(`Loaded ${loaded} features into "${it.file.title}" / ${layer.name}.`);
      }
    }
    return total;
  }

  /** Remove what a failed import created. Best effort, reported, never silent. */
  private async rollback(orgId: string, c: Created, say: (m: string) => void): Promise<void> {
    const attempt = async (what: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (err) {
        say(
          `Could not remove ${what}: ${err instanceof Error ? err.message : String(err)}. Remove it by hand.`,
        );
      }
    };
    await runAsOrg(orgId, async () => {
      if (c.scopes.length > 0) {
        await attempt(
          'imported features',
          () =>
            this.prisma.$executeRaw`DELETE FROM observation WHERE scope = ANY(${c.scopes}::text[])`,
        );
        await attempt(
          'imported feature ids',
          () =>
            this.prisma.$executeRaw`DELETE FROM feature_oid WHERE scope = ANY(${c.scopes}::text[])`,
        );
        await attempt(
          'imported search values',
          () =>
            this.prisma.$executeRaw`DELETE FROM feature_search WHERE scope = ANY(${c.scopes}::text[])`,
        );
      }
      if (c.itemIds.length > 0) {
        await attempt('imported items', () =>
          this.prisma.item.deleteMany({ where: { id: { in: c.itemIds }, orgId } }),
        );
      }
      if (c.mapIconIds.length > 0) {
        await attempt('imported map icons', () =>
          this.prisma.mapIconUpload.deleteMany({ where: { id: { in: c.mapIconIds }, orgId } }),
        );
      }
      if (c.groupIds.length > 0) {
        await attempt('imported groups', () =>
          this.prisma.group.deleteMany({ where: { id: { in: c.groupIds }, orgId } }),
        );
      }
      if (c.userIds.length > 0) {
        await attempt('imported people', () =>
          this.prisma.user.deleteMany({ where: { id: { in: c.userIds }, orgId } }),
        );
      }
      for (const key of c.keys) {
        await attempt(`stored file ${key}`, () => this.storage.deleteObject(key, orgOwner(orgId)));
      }
    });
  }
}
