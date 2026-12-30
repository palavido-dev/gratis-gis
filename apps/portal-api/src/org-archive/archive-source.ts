// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Prisma } from '@prisma/client';

import type { DataLayerEngine } from '../engine/data-layer.js';
import { isMultiTenant } from '../common/tenancy.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ObjectKeyRefusedError, parseObjectKey } from '../storage/object-keys.js';
import type { ArchiveSource } from './archive-builder.js';
import { ARCHIVED_OBJECT_KINDS } from './object-refs.js';
import type { LayerBatchFeature } from './layer-parquet.js';

/**
 * What the archive reads, scoped to one organization.
 *
 * Every query carries `orgId`: directly on tables that have it, through
 * the item, the user or the group on the ones that do not. The builder
 * only ever sees what comes back from here, and layer features are read
 * only for an item id that this org owns.
 */

const PAGE = 200;
const SMALL_PAGE = 1000;
const FEATURE_PAGE = 5000;

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export function createArchiveSource(
  prisma: PrismaService,
  engine: Pick<DataLayerEngine, 'iterateFeatures'>,
  openObject: ArchiveSource['openObject'],
  orgId: string,
): ArchiveSource {
  const itemWhere: Prisma.ItemWhereInput = { orgId, deletedAt: null };

  return {
    async org() {
      const o = await prisma.organization.findFirst({ where: { id: orgId } });
      if (!o) throw new Error('The organization no longer exists.');
      const templates = await prisma.notificationTemplate.findMany({
        where: { orgId },
        orderBy: [{ type: 'asc' }, { channel: 'asc' }],
      });
      return {
        id: o.id,
        slug: o.slug,
        name: o.name,
        settings: {
          landingTitle: o.landingTitle,
          landingSubtitle: o.landingSubtitle,
          landingHeroImageUrl: o.landingHeroImageUrl,
          landingShowPublicItems: o.landingShowPublicItems,
          landingFeaturedItemIds: o.landingFeaturedItemIds,
          osmOverpassEndpoint: o.osmOverpassEndpoint,
          timeZone: o.timeZone,
          embedOrigins: o.embedOrigins,
          onboarding: o.onboarding,
          dismissedSeedKinds: o.dismissedSeedKinds,
        },
        notificationTemplates: templates.map((t) => ({
          type: t.type,
          channel: t.channel,
          subject: t.subject,
          bodyText: t.bodyText,
          bodyHtml: t.bodyHtml,
        })),
      };
    },

    async users() {
      const rows = await prisma.user.findMany({
        where: { orgId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: { capabilityOverrides: true },
      });
      return rows.map((u) => ({
        id: u.id,
        username: u.username,
        email: u.email,
        fullName: u.fullName,
        orgRole: u.orgRole,
        avatarUrl: u.avatarUrl,
        createdAt: u.createdAt.toISOString(),
        lastSeenAt: iso(u.lastSeenAt),
        disabledAt: iso(u.disabledAt),
        deletedAt: iso(u.deletedAt),
        kind: u.kind === 'service' ? ('service' as const) : ('person' as const),
        serviceNote: u.serviceNote,
        serviceContactId: u.serviceContactId,
        capabilityOverrides: u.capabilityOverrides
          .map((c) => ({ capability: c.capability, enabled: c.enabled, note: c.note }))
          .sort((a, b) => a.capability.localeCompare(b.capability)),
      }));
    },

    async groups() {
      const rows = await prisma.group.findMany({
        where: { orgId, deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: { members: { where: { user: { orgId } } } },
      });
      return rows.map((g) => ({
        id: g.id,
        title: g.title,
        description: g.description,
        access: g.access,
        ownerId: g.ownerId,
        thumbnailUrl: g.thumbnailUrl,
        createdAt: g.createdAt.toISOString(),
        members: g.members
          .map((m) => ({ userId: m.userId, role: m.role, joinedAt: m.joinedAt.toISOString() }))
          .sort((a, b) => a.userId.localeCompare(b.userId)),
      }));
    },

    itemCount: () => prisma.item.count({ where: itemWhere }),

    async *items() {
      let after: string | undefined;
      for (;;) {
        const rows = await prisma.item.findMany({
          where: itemWhere,
          orderBy: { id: 'asc' },
          take: PAGE,
          ...(after ? { cursor: { id: after }, skip: 1 } : {}),
          include: { shares: true },
        });
        if (rows.length === 0) return;
        yield rows.map((r) => ({
          id: r.id,
          ownerId: r.ownerId,
          type: r.type,
          title: r.title,
          description: r.description,
          tags: r.tags,
          thumbnailUrl: r.thumbnailUrl,
          thumbnailDesign: r.thumbnailDesign,
          license: r.license,
          data: r.data,
          storageRef: r.storageRef,
          access: r.access,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
          bbox: r.bbox,
          bboxSrs: r.bboxSrs,
          publicGeoBoundaryId: r.publicGeoBoundaryId,
          orgGeoBoundaryId: r.orgGeoBoundaryId,
          seedKind: r.seedKind,
          shares: r.shares
            .map((s) => ({
              principalType: s.principalType,
              principalId: s.principalId,
              permission: s.permission,
              createdAt: s.createdAt.toISOString(),
              geoLimit: s.geoLimit,
              geoBoundaryId: s.geoBoundaryId,
              rowScope: s.rowScope,
              editRowScope: s.editRowScope,
              expiresAt: iso(s.expiresAt),
            }))
            .sort((a, b) =>
              `${a.principalType}:${a.principalId}`.localeCompare(
                `${b.principalType}:${b.principalId}`,
              ),
            ),
        }));
        after = rows[rows.length - 1]!.id;
        if (rows.length < PAGE) return;
      }
    },

    async *layerFeatures(itemId, layerId, isTable): AsyncGenerator<LayerBatchFeature[]> {
      // Only an item of this org is ever read, whatever the caller passes.
      const mine = await prisma.item.count({ where: { id: itemId, ...itemWhere } });
      if (mine !== 1) throw new Error('Item is not part of this export');
      for await (const batch of engine.iterateFeatures({
        itemId,
        layerId,
        pageSize: FEATURE_PAGE,
        ...(isTable ? { isTable: true } : {}),
      })) {
        yield batch.map((f) => ({
          id: f.id,
          geometry: f.geometry,
          properties: f.properties,
        }));
      }
    },

    async *attachments(itemId) {
      let after: string | undefined;
      for (;;) {
        const rows = await prisma.featureAttachment.findMany({
          where: { itemId, item: itemWhere },
          orderBy: { id: 'asc' },
          take: SMALL_PAGE,
          ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        });
        if (rows.length === 0) return;
        yield rows.map((a) => ({
          id: a.id,
          layerId: a.layerId,
          featureId: a.featureId,
          fileName: a.fileName,
          mime: a.mime,
          sizeBytes: a.sizeBytes,
          storageKey: a.storageKey,
          createdAt: a.createdAt.toISOString(),
          createdBy: a.createdBy,
        }));
        after = rows[rows.length - 1]!.id;
        if (rows.length < SMALL_PAGE) return;
      }
    },

    async commentThreads(itemId) {
      const rows = await prisma.commentThread.findMany({
        where: { itemId, item: itemWhere },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: { comments: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
      });
      return rows.map((t) => ({
        id: t.id,
        parentKind: t.parentKind,
        parentId: t.parentId,
        resolved: t.resolved,
        resolvedBy: t.resolvedBy,
        resolvedAt: iso(t.resolvedAt),
        createdBy: t.createdBy,
        createdAt: t.createdAt.toISOString(),
        updatedAt: t.updatedAt.toISOString(),
        comments: t.comments.map((c) => ({
          id: c.id,
          authorId: c.authorId,
          body: c.body,
          createdAt: c.createdAt.toISOString(),
          editedAt: iso(c.editedAt),
        })),
      }));
    },

    async *submissions(itemId) {
      let after: string | undefined;
      for (;;) {
        const rows = await prisma.formSubmission.findMany({
          where: { formId: itemId, orgId },
          orderBy: { id: 'asc' },
          take: SMALL_PAGE,
          ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        });
        if (rows.length === 0) return;
        yield rows.map((r) => ({
          id: r.id,
          clientId: r.clientId,
          schemaVersion: r.schemaVersion,
          response: r.response,
          submittedBy: r.submittedBy,
          capturedAt: r.capturedAt.toISOString(),
          createdAt: r.createdAt.toISOString(),
        }));
        after = rows[rows.length - 1]!.id;
        if (rows.length < SMALL_PAGE) return;
      }
    },

    async keyListing() {
      const rows = await prisma.apiKey.findMany({
        where: { user: { orgId } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      // Never the token hash.
      return rows.map((k) => ({
        id: k.id,
        userId: k.userId,
        name: k.name,
        prefix: k.prefix,
        readOnly: k.readOnly,
        expiresAt: iso(k.expiresAt),
        revokedAt: iso(k.revokedAt),
        createdAt: k.createdAt.toISOString(),
      }));
    },

    async mapIcons() {
      const rows = await prisma.mapIconUpload.findMany({
        where: { orgId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      return rows.map((r) => ({
        id: r.id,
        storageKey: r.storageKey,
        label: r.label,
        fileName: r.fileName,
        sizeBytes: r.sizeBytes,
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
      }));
    },

    async *auditEvents() {
      let after: string | undefined;
      for (;;) {
        const rows = await prisma.adminAuditEvent.findMany({
          where: { orgId },
          orderBy: [{ at: 'asc' }, { id: 'asc' }],
          take: SMALL_PAGE,
          ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        });
        if (rows.length === 0) return;
        yield rows.map((e) => ({
          id: e.id,
          at: e.at.toISOString(),
          actorUserId: e.actorUserId,
          action: e.action,
          targetType: e.targetType,
          targetId: e.targetId,
          outcome: e.outcome,
          detail: e.detail,
        }));
        after = rows[rows.length - 1]!.id;
        if (rows.length < SMALL_PAGE) return;
      }
    },

    async *ledgerObjectKeys() {
      let after: string | undefined;
      for (;;) {
        const rows = await prisma.storageObject.findMany({
          where: { orgId, deletedAt: null, kind: { in: [...ARCHIVED_OBJECT_KINDS] } },
          orderBy: { key: 'asc' },
          take: SMALL_PAGE,
          select: { key: true },
          ...(after ? { cursor: { key: after }, skip: 1 } : {}),
        });
        if (rows.length === 0) return;
        yield rows.map((r) => r.key);
        after = rows[rows.length - 1]!.key;
        if (rows.length < SMALL_PAGE) return;
      }
    },

    async otherOrgItemIds(candidates) {
      if (candidates.length === 0) return [];
      const rows = await prisma.item.findMany({
        where: { id: { in: candidates }, orgId: { not: orgId }, access: 'public', deletedAt: null },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    },

    async openObject(key) {
      // An older-layout key (no org in its path) is the usage ledger's to
      // attribute. On a multi-org install it goes in the archive only when
      // the ledger records it under this org. The general owner check lets
      // an unrecorded older key through until the ledger's first fill; an
      // archive is stricter, because the key may come from any text field.
      const parsed = parseObjectKey(key);
      if (parsed && parsed.orgId === null && isMultiTenant()) {
        const row = await prisma.storageObject.findFirst({
          where: { key, orgId, deletedAt: null },
          select: { key: true },
        });
        if (!row) throw new ObjectKeyRefusedError();
      }
      return openObject(key);
    },
  };
}
