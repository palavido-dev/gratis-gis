// SPDX-License-Identifier: AGPL-3.0-or-later
import { Logger } from '@nestjs/common';
import type { FeatureRecord } from '@gratis-gis/shared-types';

import type { DataLayerEngine } from '../engine/data-layer.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  layerDefs,
  type ExportAttachment,
  type ExportItem,
  type ExportSource,
  type StoredObject,
} from './export-builder.js';
import { resolveExtraColumns } from '../data-layer/composite-export.js';
import { extractDependencies } from '../items/dependency-extractor.js';

const srcLog = new Logger('OrgExport');

/**
 * What the export reads, scoped to one organization.
 *
 * Every query here carries `orgId` (and `ownerId` for a per-user
 * export). The builder only sees what this returns, and every feature
 * read goes through an item id taken from the org-scoped item list, so
 * an export of one org cannot name another org's item, layer,
 * attachment, user or group.
 */

const FEATURE_PAGE = 5000;
const ATTACHMENT_PAGE = 500;

export interface SourceScope {
  orgId: string;
  scope: 'org' | 'user';
  requestedBy: string;
}

export async function createExportSource(
  prisma: PrismaService,
  engine: Pick<DataLayerEngine, 'iterateFeatures'>,
  openObject: (key: string) => Promise<StoredObject>,
  s: SourceScope,
): Promise<ExportSource> {
  const itemWhere = {
    orgId: s.orgId,
    deletedAt: null,
    ...(s.scope === 'user' ? { ownerId: s.requestedBy } : {}),
  };

  const rows = await prisma.item.findMany({
    where: itemWhere,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: {
      shares: { select: { principalType: true, principalId: true, permission: true } },
      owner: { select: { username: true } },
    },
  });
  const items: ExportItem[] = rows.map((r) => ({
    id: r.id,
    type: r.type,
    title: r.title,
    description: r.description,
    tags: r.tags,
    ownerId: r.ownerId,
    ownerUsername: r.owner?.username ?? null,
    access: r.access,
    license: r.license,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    data: r.data,
    shares: r.shares.map((sh) => ({
      principalType: sh.principalType,
      principalId: sh.principalId,
      permission: sh.permission,
    })),
  }));

  const layerItemIds = new Set(items.filter((i) => i.type === 'data_layer').map((i) => i.id));
  const attachmentWhere = {
    itemId: { in: [...layerItemIds] },
    item: itemWhere,
  };
  const attachmentCount =
    layerItemIds.size === 0 ? 0 : await prisma.featureAttachment.count({ where: attachmentWhere });

  const [users, groups, members] =
    s.scope === 'org'
      ? await Promise.all([
          prisma.user.findMany({
            where: { orgId: s.orgId, deletedAt: null },
            orderBy: { createdAt: 'asc' },
          }),
          prisma.group.findMany({
            where: { orgId: s.orgId, deletedAt: null },
            orderBy: { createdAt: 'asc' },
          }),
          prisma.groupMember.findMany({
            where: { group: { orgId: s.orgId, deletedAt: null }, user: { orgId: s.orgId } },
            orderBy: [{ groupId: 'asc' }, { userId: 'asc' }],
          }),
        ])
      : [[], [], []];

  return {
    items,
    users: users.map((u) => ({
      id: u.id,
      username: u.username,
      email: u.email,
      fullName: u.fullName,
      orgRole: u.orgRole,
      createdAt: u.createdAt,
      lastSeenAt: u.lastSeenAt,
      disabledAt: u.disabledAt,
    })),
    groups: groups.map((g) => ({
      id: g.id,
      title: g.title,
      description: g.description,
      access: g.access,
      ownerId: g.ownerId,
      createdAt: g.createdAt,
    })),
    members: members.map((m) => ({
      groupId: m.groupId,
      userId: m.userId,
      role: m.role,
      joinedAt: m.joinedAt,
    })),
    attachmentCount,

    async layerExtras(item, layerId) {
      if (!layerItemIds.has(item.id)) throw new Error('Item is not part of this export');
      const def = layerDefs(item.data).find((l) => l.id === layerId);
      if (!def) throw new Error('Layer is not part of this item');
      const iterOpts = def.geometryType === null ? { isTable: true } : {};
      return resolveExtraColumns({
        prisma: prisma as unknown as Parameters<typeof resolveExtraColumns>[0]['prisma'],
        orgId: s.orgId,
        itemId: item.id,
        layerKey: layerId,
        declared: def.fields.map((f) => f.name),
        reservedHeaders: [...def.fields.map((f) => f.label || f.name), 'global_id'],
        mapItemIds: (data) => extractDependencies({ type: 'map', data }).itemIds,
        batches: () =>
          engine.iterateFeatures({ itemId: item.id, layerId, pageSize: FEATURE_PAGE, ...iterOpts }) as unknown as AsyncIterable<
            Array<{ properties?: unknown }>
          >,
        log: (m) => srcLog.warn(`${item.id}/${layerId}: ${m}`),
      });
    },

    async *layerFeatures(item, layerId) {
      // Only an item from this export's own list is ever read.
      if (!layerItemIds.has(item.id)) throw new Error('Item is not part of this export');
      const def = layerDefs(item.data).find((l) => l.id === layerId);
      if (!def) throw new Error('Layer is not part of this item');
      for await (const batch of engine.iterateFeatures({
        itemId: item.id,
        layerId,
        pageSize: FEATURE_PAGE,
        ...(def.geometryType === null ? { isTable: true } : {}),
      })) {
        yield batch as unknown as FeatureRecord[];
      }
    },

    async *attachments() {
      if (layerItemIds.size === 0) return;
      let after: string | undefined;
      for (;;) {
        const page = await prisma.featureAttachment.findMany({
          where: attachmentWhere,
          orderBy: { id: 'asc' },
          take: ATTACHMENT_PAGE,
          ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        });
        if (page.length === 0) return;
        yield page.map((a): ExportAttachment => ({
          id: a.id,
          itemId: a.itemId,
          layerId: a.layerId,
          featureId: a.featureId,
          fileName: a.fileName,
          mime: a.mime,
          sizeBytes: a.sizeBytes,
          storageKey: a.storageKey,
          createdAt: a.createdAt,
        }));
        after = page[page.length - 1]!.id;
        if (page.length < ATTACHMENT_PAGE) return;
      }
    },

    openObject,
  };
}
