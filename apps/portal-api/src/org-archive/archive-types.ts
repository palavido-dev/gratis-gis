// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ArchiveLayerInfo } from './archive-format.js';

/**
 * Shapes of the JSON files in an organization archive. Dates are ISO
 * strings. Ids are the ones the source install used. See
 * docs/org-archive-format.md.
 */

export interface ArchiveOrgFile {
  id: string;
  slug: string;
  name: string;
  /** Landing page, time zone, embed origins and the like. Operator-owned fields are left out. */
  settings: {
    landingTitle: string | null;
    landingSubtitle: string | null;
    landingHeroImageUrl: string | null;
    landingShowPublicItems: boolean;
    landingFeaturedItemIds: string[];
    osmOverpassEndpoint: string | null;
    timeZone: string | null;
    embedOrigins: string[];
    onboarding: unknown;
    dismissedSeedKinds: string[];
  };
  notificationTemplates: Array<{
    type: string;
    channel: string;
    subject: string;
    bodyText: string;
    bodyHtml: string;
  }>;
}

export interface ArchiveUser {
  id: string;
  username: string;
  email: string;
  fullName: string;
  orgRole: 'guest' | 'viewer' | 'contributor' | 'admin';
  avatarUrl: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  disabledAt: string | null;
  deletedAt: string | null;
  /** 'service' for an account made for a script. Absent in older archives, which hold people only. */
  kind: 'person' | 'service';
  serviceNote: string | null;
  /** The person who answered for a service account, when the archive names one. */
  serviceContactId: string | null;
  capabilityOverrides: Array<{ capability: string; enabled: boolean; note: string | null }>;
}

export interface ArchiveGroup {
  id: string;
  title: string;
  description: string;
  access: 'private' | 'org' | 'public';
  ownerId: string;
  thumbnailUrl: string | null;
  createdAt: string;
  members: Array<{ userId: string; role: 'member' | 'admin'; joinedAt: string }>;
}

export interface ArchiveShare {
  principalType: 'user' | 'group';
  principalId: string;
  permission: 'view' | 'download' | 'edit' | 'admin';
  createdAt: string;
  geoLimit: unknown;
  geoBoundaryId: string | null;
  rowScope: 'all' | 'own';
  editRowScope: 'all' | 'own' | null;
  expiresAt: string | null;
}

export interface ArchiveItemFile {
  id: string;
  ownerId: string;
  type: string;
  title: string;
  description: string;
  tags: string[];
  thumbnailUrl: string | null;
  thumbnailDesign: unknown;
  license: string | null;
  /** Item settings with credential-looking values removed. */
  data: unknown;
  storageRef: string | null;
  access: 'private' | 'org' | 'public';
  createdAt: string;
  updatedAt: string;
  bbox: number[];
  bboxSrs: string | null;
  publicGeoBoundaryId: string | null;
  orgGeoBoundaryId: string | null;
  seedKind: string | null;
  shares: ArchiveShare[];
  layers: ArchiveLayerInfo[];
}

export interface ArchiveAttachmentRow {
  id: string;
  layerId: string;
  featureId: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  storageKey: string;
  createdAt: string;
  createdBy: string;
}

export interface ArchiveCommentThread {
  id: string;
  parentKind: 'map' | 'layer' | 'feature' | 'drawing';
  parentId: string;
  resolved: boolean;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  comments: Array<{
    id: string;
    authorId: string;
    body: string;
    createdAt: string;
    editedAt: string | null;
  }>;
}

export interface ArchiveSubmissionRow {
  id: string;
  clientId: string;
  schemaVersion: number;
  response: unknown;
  submittedBy: string | null;
  capturedAt: string;
  createdAt: string;
}

export interface ArchiveApiKeyRow {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  readOnly: boolean;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface ArchiveMapIconRow {
  id: string;
  storageKey: string;
  label: string;
  fileName: string;
  sizeBytes: number;
  createdBy: string;
  createdAt: string;
}

export interface ArchiveAuditRow {
  id: string;
  at: string;
  actorUserId: string | null;
  action: string;
  targetType: string;
  targetId: string;
  outcome: string;
  detail: unknown;
}
