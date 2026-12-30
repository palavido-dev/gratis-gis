// SPDX-License-Identifier: AGPL-3.0-or-later
import { ItemType } from '@prisma/client';

import { ArchiveError, type ArchiveLayerInfo, type ArchiveColumn } from './archive-format.js';
import type {
  ArchiveAttachmentRow,
  ArchiveCommentThread,
  ArchiveGroup,
  ArchiveItemFile,
  ArchiveMapIconRow,
  ArchiveOrgFile,
  ArchiveShare,
  ArchiveSubmissionRow,
  ArchiveUser,
} from './archive-types.js';

/**
 * Checks on the JSON files of an archive before anything is written.
 *
 * An archive is input from outside, so none of it is trusted: ids must
 * be uuids, enums must be known values, strings must be sensible sizes.
 * A bad value stops the import with a message naming the file and the
 * item, before the first row is written.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_TEXT = 1_000_000;

const bad = (where: string, what: string): never => {
  throw new ArchiveError(`${where}: ${what}`, 'corrupt');
};

function rec(v: unknown, where: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return bad(where, 'expected an object');
  return v as Record<string, unknown>;
}
function arr(v: unknown, where: string, max = 5_000_000): unknown[] {
  if (!Array.isArray(v)) return bad(where, 'expected a list');
  if (v.length > max) return bad(where, 'too many entries');
  return v;
}
function id(v: unknown, where: string): string {
  if (typeof v !== 'string' || !UUID.test(v.toLowerCase())) return bad(where, 'expected an id');
  return v.toLowerCase();
}
function idOrNull(v: unknown, where: string): string | null {
  return v === null || v === undefined ? null : id(v, where);
}
function str(v: unknown, where: string, max = MAX_TEXT): string {
  if (typeof v !== 'string') return bad(where, 'expected text');
  if (v.length > max) return bad(where, 'text is too long');
  return v;
}
function strOrNull(v: unknown, where: string, max = MAX_TEXT): string | null {
  return v === null || v === undefined ? null : str(v, where, max);
}
function bool(v: unknown, where: string, dflt?: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (v === undefined && dflt !== undefined) return dflt;
  return bad(where, 'expected true or false');
}
function int(v: unknown, where: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v))
    return bad(where, 'expected a whole number');
  return v;
}
function date(v: unknown, where: string): string {
  if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) return bad(where, 'expected a date');
  return v;
}
function dateOrNull(v: unknown, where: string): string | null {
  return v === null || v === undefined ? null : date(v, where);
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], where: string): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    return bad(where, `expected one of ${allowed.join(', ')}`);
  }
  return v as T;
}
function strList(v: unknown, where: string): string[] {
  return arr(v ?? [], where, 100_000).map((s, i) => str(s, `${where}[${i}]`, 4096));
}

const ITEM_TYPES = Object.values(ItemType) as string[];

export function parseOrgFile(raw: unknown): ArchiveOrgFile {
  const o = rec(raw, 'org.json');
  const s = rec(o.settings, 'org.json settings');
  return {
    id: id(o.id, 'org.json id'),
    slug: str(o.slug, 'org.json slug', 200),
    name: str(o.name, 'org.json name', 500),
    settings: {
      landingTitle: strOrNull(s.landingTitle, 'landingTitle'),
      landingSubtitle: strOrNull(s.landingSubtitle, 'landingSubtitle'),
      landingHeroImageUrl: strOrNull(s.landingHeroImageUrl, 'landingHeroImageUrl'),
      landingShowPublicItems: bool(s.landingShowPublicItems, 'landingShowPublicItems', true),
      landingFeaturedItemIds: arr(s.landingFeaturedItemIds ?? [], 'landingFeaturedItemIds').map(
        (x, i) => id(x, `landingFeaturedItemIds[${i}]`),
      ),
      osmOverpassEndpoint: strOrNull(s.osmOverpassEndpoint, 'osmOverpassEndpoint'),
      timeZone: strOrNull(s.timeZone, 'timeZone', 100),
      embedOrigins: strList(s.embedOrigins, 'embedOrigins'),
      onboarding: s.onboarding ?? {},
      dismissedSeedKinds: strList(s.dismissedSeedKinds, 'dismissedSeedKinds'),
    },
    notificationTemplates: arr(o.notificationTemplates ?? [], 'notificationTemplates').map(
      (t, i) => {
        const r = rec(t, `notificationTemplates[${i}]`);
        return {
          type: str(r.type, 'template type', 100),
          channel: str(r.channel, 'template channel', 100),
          subject: str(r.subject, 'template subject'),
          bodyText: str(r.bodyText, 'template bodyText'),
          bodyHtml: str(r.bodyHtml, 'template bodyHtml'),
        };
      },
    ),
  };
}

export function parseUsers(raw: unknown): ArchiveUser[] {
  return arr(raw, 'users.json').map((u, i) => {
    const w = `users.json[${i}]`;
    const r = rec(u, w);
    return {
      id: id(r.id, `${w} id`),
      username: str(r.username, `${w} username`, 320),
      email: str(r.email, `${w} email`, 320),
      fullName: str(r.fullName ?? '', `${w} fullName`, 500),
      orgRole: oneOf(r.orgRole, ['viewer', 'contributor', 'admin'] as const, `${w} orgRole`),
      avatarUrl: strOrNull(r.avatarUrl, `${w} avatarUrl`),
      createdAt: date(r.createdAt, `${w} createdAt`),
      lastSeenAt: dateOrNull(r.lastSeenAt, `${w} lastSeenAt`),
      disabledAt: dateOrNull(r.disabledAt, `${w} disabledAt`),
      deletedAt: dateOrNull(r.deletedAt, `${w} deletedAt`),
      kind: r.kind === undefined || r.kind === null ? 'person' : oneOf(r.kind, ['person', 'service'] as const, `${w} kind`),
      serviceNote: strOrNull(r.serviceNote ?? null, `${w} serviceNote`, 2000),
      serviceContactId: r.serviceContactId === undefined || r.serviceContactId === null ? null : id(r.serviceContactId, `${w} serviceContactId`),
      capabilityOverrides: arr(r.capabilityOverrides ?? [], `${w} capabilityOverrides`, 1000).map(
        (c, j) => {
          const cr = rec(c, `${w} capabilityOverrides[${j}]`);
          return {
            capability: str(cr.capability, 'capability', 200),
            enabled: bool(cr.enabled, 'enabled'),
            note: strOrNull(cr.note, 'note', 2000),
          };
        },
      ),
    };
  });
}

export function parseGroups(raw: unknown): ArchiveGroup[] {
  return arr(raw, 'groups.json').map((g, i) => {
    const w = `groups.json[${i}]`;
    const r = rec(g, w);
    return {
      id: id(r.id, `${w} id`),
      title: str(r.title, `${w} title`, 1000),
      description: str(r.description ?? '', `${w} description`),
      access: oneOf(r.access, ['private', 'org', 'public'] as const, `${w} access`),
      ownerId: id(r.ownerId, `${w} ownerId`),
      thumbnailUrl: strOrNull(r.thumbnailUrl, `${w} thumbnailUrl`),
      createdAt: date(r.createdAt, `${w} createdAt`),
      members: arr(r.members ?? [], `${w} members`).map((m, j) => {
        const mr = rec(m, `${w} members[${j}]`);
        return {
          userId: id(mr.userId, `${w} member userId`),
          role: oneOf(mr.role, ['member', 'admin'] as const, `${w} member role`),
          joinedAt: date(mr.joinedAt, `${w} member joinedAt`),
        };
      }),
    };
  });
}

function parseShare(raw: unknown, w: string): ArchiveShare {
  const r = rec(raw, w);
  return {
    principalType: oneOf(r.principalType, ['user', 'group'] as const, `${w} principalType`),
    principalId: id(r.principalId, `${w} principalId`),
    permission: oneOf(
      r.permission,
      ['view', 'download', 'edit', 'admin'] as const,
      `${w} permission`,
    ),
    createdAt: date(r.createdAt, `${w} createdAt`),
    geoLimit: r.geoLimit ?? null,
    geoBoundaryId: idOrNull(r.geoBoundaryId, `${w} geoBoundaryId`),
    rowScope: oneOf(r.rowScope ?? 'all', ['all', 'own'] as const, `${w} rowScope`),
    editRowScope:
      r.editRowScope === null || r.editRowScope === undefined
        ? null
        : oneOf(r.editRowScope, ['all', 'own'] as const, `${w} editRowScope`),
    expiresAt: dateOrNull(r.expiresAt, `${w} expiresAt`),
  };
}

function parseColumn(raw: unknown, w: string): ArchiveColumn {
  const r = rec(raw, w);
  return {
    field: str(r.field, `${w} field`, 1000),
    column: str(r.column, `${w} column`, 1000),
    encoding: oneOf(r.encoding, ['number', 'boolean', 'text', 'json'] as const, `${w} encoding`),
  };
}

export function parseLayerInfo(raw: unknown, w: string): ArchiveLayerInfo {
  const r = rec(raw, w);
  const gt = r.geometryType;
  return {
    id: str(r.id, `${w} id`, 1000),
    name: str(r.name, `${w} name`, 1000),
    geometryType:
      gt === null || gt === undefined
        ? null
        : oneOf(gt, ['point', 'line', 'polygon'] as const, `${w} geometryType`),
    featureCount: int(r.featureCount, `${w} featureCount`),
    entry: str(r.entry, `${w} entry`, 512),
    idColumn: str(r.idColumn, `${w} idColumn`, 1000),
    geometryColumn: strOrNull(r.geometryColumn, `${w} geometryColumn`, 1000),
    columns: arr(r.columns, `${w} columns`, 100_000).map((c, i) =>
      parseColumn(c, `${w} columns[${i}]`),
    ),
  };
}

export function parseItemFile(raw: unknown, where: string): ArchiveItemFile {
  const r = rec(raw, where);
  return {
    id: id(r.id, `${where} id`),
    ownerId: id(r.ownerId, `${where} ownerId`),
    type: oneOf(r.type, ITEM_TYPES, `${where} type`),
    title: str(r.title, `${where} title`, 5000),
    description: str(r.description ?? '', `${where} description`),
    tags: strList(r.tags, `${where} tags`),
    thumbnailUrl: strOrNull(r.thumbnailUrl, `${where} thumbnailUrl`),
    thumbnailDesign: r.thumbnailDesign ?? null,
    license: strOrNull(r.license, `${where} license`, 2000),
    data: r.data ?? {},
    storageRef: strOrNull(r.storageRef, `${where} storageRef`),
    access: oneOf(r.access, ['private', 'org', 'public'] as const, `${where} access`),
    createdAt: date(r.createdAt, `${where} createdAt`),
    updatedAt: date(r.updatedAt, `${where} updatedAt`),
    bbox: arr(r.bbox ?? [], `${where} bbox`, 8).map((n, i) => {
      if (typeof n !== 'number' || !Number.isFinite(n))
        return bad(`${where} bbox[${i}]`, 'expected a number');
      return n;
    }),
    bboxSrs: strOrNull(r.bboxSrs, `${where} bboxSrs`, 100),
    publicGeoBoundaryId: idOrNull(r.publicGeoBoundaryId, `${where} publicGeoBoundaryId`),
    orgGeoBoundaryId: idOrNull(r.orgGeoBoundaryId, `${where} orgGeoBoundaryId`),
    seedKind: strOrNull(r.seedKind, `${where} seedKind`, 500),
    shares: arr(r.shares ?? [], `${where} shares`).map((s, i) =>
      parseShare(s, `${where} shares[${i}]`),
    ),
    layers: arr(r.layers ?? [], `${where} layers`, 10_000).map((l, i) =>
      parseLayerInfo(l, `${where} layers[${i}]`),
    ),
  };
}

export function parseAttachmentRow(raw: unknown, where: string): ArchiveAttachmentRow {
  const r = rec(raw, where);
  return {
    id: id(r.id, `${where} id`),
    layerId: str(r.layerId, `${where} layerId`, 1000),
    featureId: id(r.featureId, `${where} featureId`),
    fileName: str(r.fileName, `${where} fileName`, 2000),
    mime: str(r.mime, `${where} mime`, 500),
    sizeBytes: int(r.sizeBytes, `${where} sizeBytes`),
    storageKey: str(r.storageKey, `${where} storageKey`, 512),
    createdAt: date(r.createdAt, `${where} createdAt`),
    createdBy: id(r.createdBy, `${where} createdBy`),
  };
}

export function parseThreads(raw: unknown, where: string): ArchiveCommentThread[] {
  return arr(raw, where).map((t, i) => {
    const w = `${where}[${i}]`;
    const r = rec(t, w);
    return {
      id: id(r.id, `${w} id`),
      parentKind: oneOf(
        r.parentKind,
        ['map', 'layer', 'feature', 'drawing'] as const,
        `${w} parentKind`,
      ),
      parentId: str(r.parentId, `${w} parentId`, 2000),
      resolved: bool(r.resolved, `${w} resolved`, false),
      resolvedBy: idOrNull(r.resolvedBy, `${w} resolvedBy`),
      resolvedAt: dateOrNull(r.resolvedAt, `${w} resolvedAt`),
      createdBy: id(r.createdBy, `${w} createdBy`),
      createdAt: date(r.createdAt, `${w} createdAt`),
      updatedAt: date(r.updatedAt, `${w} updatedAt`),
      comments: arr(r.comments ?? [], `${w} comments`).map((c, j) => {
        const cr = rec(c, `${w} comments[${j}]`);
        return {
          id: id(cr.id, `${w} comment id`),
          authorId: id(cr.authorId, `${w} comment authorId`),
          body: str(cr.body, `${w} comment body`),
          createdAt: date(cr.createdAt, `${w} comment createdAt`),
          editedAt: dateOrNull(cr.editedAt, `${w} comment editedAt`),
        };
      }),
    };
  });
}

export function parseSubmissionRow(raw: unknown, where: string): ArchiveSubmissionRow {
  const r = rec(raw, where);
  return {
    id: id(r.id, `${where} id`),
    clientId: str(r.clientId, `${where} clientId`, 500),
    schemaVersion: int(r.schemaVersion, `${where} schemaVersion`),
    response: r.response ?? {},
    submittedBy: idOrNull(r.submittedBy, `${where} submittedBy`),
    capturedAt: date(r.capturedAt, `${where} capturedAt`),
    createdAt: date(r.createdAt, `${where} createdAt`),
  };
}

export function parseMapIcons(raw: unknown): ArchiveMapIconRow[] {
  return arr(raw, 'map-icons.json').map((m, i) => {
    const w = `map-icons.json[${i}]`;
    const r = rec(m, w);
    return {
      id: id(r.id, `${w} id`),
      storageKey: str(r.storageKey, `${w} storageKey`, 512),
      label: str(r.label, `${w} label`, 1000),
      fileName: str(r.fileName, `${w} fileName`, 2000),
      sizeBytes: int(r.sizeBytes, `${w} sizeBytes`),
      createdBy: id(r.createdBy, `${w} createdBy`),
      createdAt: date(r.createdAt, `${w} createdAt`),
    };
  });
}
