// SPDX-License-Identifier: AGPL-3.0-or-later
import { featureCanon, valueCanon } from './drawing-canon.js';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  DRAWING_AREA_UNITS,
  DRAWING_LENGTH_UNITS,
  defaultDrawingSetTitle,
  nextDrawingSetColor,
  type DrawingDimensions,
  type DrawingFeature,
  type DrawingSet,
} from '@gratis-gis/shared-types';

import { PrismaService } from '../prisma/prisma.service.js';
import { SharingService } from './sharing.service.js';
import { withLockedItem } from './item-data-lock.js';
import { refuseAccess } from '../common/org-not-found.js';
import type { AuthUser } from '../auth/auth-sync.service.js';

/**
 * Service for drawings on a `map` item (#154 Phase 1).
 *
 * Drawings live inline on the map's `data.drawings` JSON array. This
 * service is the only write path: every mutation reads the item,
 * checks permissions against the caller (signed-in user or null
 * anonymous), modifies the array, and writes the whole `data` blob
 * back via Prisma. Permissions are checked on a plain read; the change
 * itself is applied to the data read again under the item's row lock
 * (withLockedItem), inside the transaction that writes it, so two
 * concurrent edits to different drawing sets, or a drawing edit and a
 * map Save, don't clobber each other.
 *
 * Permission posture (different from item edit because the WHOLE
 * point is letting non-editors mark up):
 *   - LIST / READ: anyone who can read the item (canRead). Anonymous
 *     allowed when the item is public.
 *   - CREATE a new drawing set: same as read. Anonymous additionally
 *     requires the map to carry `allowAnonymousDrawings: true`.
 *   - UPDATE an existing set: the set's author OR a user with edit
 *     access on the item. Anonymous can update only sets they
 *     authored in the same browser session (cookie token stored on
 *     the set at create time; see assertCanWriteSet).
 *   - DELETE an existing set: same as update.
 *
 * `allowAnonymousDrawings` is a property of the map item itself; the
 * `setAnonymousDrawingsAllowed` method here flips it through this
 * service (which already has the read+modify+write plumbing) and is
 * gated on canEdit.
 */
type AnonymousAuthor = {
  /** Stable per-session token minted by the BFF for anonymous
   *  authors so the same anon can edit their own drawings on
   *  return visits. */
  token: string;
  /** Display label, e.g. "Anonymous reviewer 1". */
  display: string;
};

export type DrawingsAuthor =
  | { kind: 'user'; user: AuthUser }
  | { kind: 'anonymous'; anon: AnonymousAuthor }
  | { kind: 'unknown' };

interface MapDataLike {
  drawings?: DrawingSet[];
  allowAnonymousDrawings?: boolean;
  [k: string]: unknown;
}

@Injectable()
export class DrawingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sharing: SharingService,
  ) {}

  async list(
    user: AuthUser | null,
    mapId: string,
  ): Promise<DrawingSet[]> {
    const { data } = await this.loadMapForRead(user, mapId);
    const sets = data.drawings ?? [];
    if (user) return sets.map(publicDrawingSet);
    // A reader who is not signed in gets names, not user ids: a set
    // written by a signed-in person loses its authorId (the key is
    // removed, not nulled) and shows the person's full name, or
    // "Member", never the login name that older sets stored.
    const authorIds = Array.from(
      new Set(sets.map((s) => s.authorId).filter((id): id is string => typeof id === 'string')),
    );
    const names = new Map<string, string>();
    if (authorIds.length > 0) {
      const rows = await this.prisma.user.findMany({
        where: { id: { in: authorIds } },
        select: { id: true, fullName: true },
      });
      for (const r of rows) names.set(r.id, r.fullName?.trim() || 'Member');
    }
    return sets.map((s) => anonymousDrawingSet(publicDrawingSet(s), names));
  }

  /**
   * The saved-at stamp of one markup set, read without loading the map's
   * data or its shares. Used only by the live room's periodic look, which
   * already passed the read check when its people joined. Returns null
   * when the map or set is gone.
   */
  async setStamp(mapId: string, setId: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<Array<{ stamp: string | null }>>`
      SELECT jsonb_path_query_first(
               data_json,
               '$.drawings[*] ? (@.id == $id).updatedAt',
               jsonb_build_object('id', ${setId}::text)
             ) #>> '{}' AS stamp
        FROM item
       WHERE id = ${mapId}::uuid AND deleted_at IS NULL AND type = 'map'`;
    return rows[0]?.stamp ?? null;
  }

  async create(
    author: DrawingsAuthor,
    mapId: string,
    input: {
      title?: string;
      color?: string;
      features?: DrawingFeature[];
    },
  ): Promise<DrawingSet> {
    const { data, item } = await this.loadMapForWrite(author, mapId);
    if (author.kind === 'anonymous' && data.allowAnonymousDrawings !== true) {
      throw new ForbiddenException(
        'Anonymous markup is not enabled on this map',
      );
    }
    const authorId =
      author.kind === 'user' ? author.user.id : null;
    const authorDisplay = await this.resolveAuthorDisplay(author);
    return this.mutateMapData(item.id, (fresh) => {
      const sets = fresh.drawings ?? [];
      if (sets.length >= DRAWING_LIMITS.MAX_SETS_PER_MAP) {
        throw new BadRequestException(
          `This map already has ${sets.length} drawing sets ` +
            `(maximum ${DRAWING_LIMITS.MAX_SETS_PER_MAP}). ` +
            'Delete an existing set before adding a new one.',
        );
      }
      const usedColors = sets.map((s) => s.color);
      const now = new Date().toISOString();
      const next: DrawingSet = {
        id: randomUUID(),
        authorId,
        authorDisplay,
        ...(author.kind === 'anonymous'
          ? { anonymousAuthorToken: author.anon.token }
          : {}),
        title:
          typeof input.title === 'string' && input.title.trim().length > 0
            ? input.title.trim().slice(0, 200)
            : defaultDrawingSetTitle(authorDisplay),
        color: validateHexColor(input.color) ?? nextDrawingSetColor(usedColors),
        visible: true,
        features: sanitizeFeatures(input.features ?? []),
        createdAt: now,
        updatedAt: now,
      };
      assertDrawingsSize(next, [...sets, next], { all: sets });
      return {
        data: { ...fresh, drawings: [...sets, next] },
        result: publicDrawingSet(next),
      };
    });
  }

  async update(
    author: DrawingsAuthor,
    mapId: string,
    drawingId: string,
    patch: {
      title?: string;
      color?: string;
      visible?: boolean;
      features?: DrawingFeature[];
      /**
       * Features to add to the set as stored under the lock. A client
       * that sent the whole array built from its own copy lost
       * features: two pins dropped in quick succession were both
       * built from the same base, so the second PATCH erased the
       * first, and an editor's stale page erased a reviewer's pins.
       */
      appendFeatures?: DrawingFeature[];
      /**
       * Changes to apply to the features as stored under the lock: those
       * added or edited (by id) and the ids removed. A shared drawing room
       * saves with this, not with `features`, so a room on another API
       * instance that saved meanwhile is not overwritten. When given, it
       * is applied instead of `features` and `appendFeatures`.
       */
      featureChanges?: FeatureChanges;
    },
  ): Promise<DrawingSet> {
    const { data, item } = await this.loadMapForWrite(author, mapId);
    const found = (data.drawings ?? []).find((s) => s.id === drawingId);
    if (!found) throw new NotFoundException('Drawing set not found');
    // Who wrote a set never changes, so this check also holds for the
    // copy read under the lock below.
    await this.assertCanWriteSet(author, item, found);
    return this.mutateMapData(item.id, (fresh) => {
      const sets = fresh.drawings ?? [];
      const idx = sets.findIndex((s) => s.id === drawingId);
      if (idx < 0) throw new NotFoundException('Drawing set not found');
      const existing = sets[idx]!;
      const baseFeatures = Array.isArray(patch.features)
        ? sanitizeFeatures(patch.features)
        : existing.features;
      let features: DrawingFeature[] | null = Array.isArray(patch.features)
        ? baseFeatures
        : null;
      if (patch.featureChanges) {
        features = applyFeatureChanges(existing.features, patch.featureChanges);
      } else if (Array.isArray(patch.appendFeatures) && patch.appendFeatures.length > 0) {
        const added = sanitizeFeatures(patch.appendFeatures);
        const known = new Set(baseFeatures.map((f) => f.id));
        // A retried append must not add the same feature twice.
        const fresh = added.filter((f) => !known.has(f.id));
        if (baseFeatures.length + fresh.length > MAX_FEATURES_PER_SET) {
          throw new BadRequestException(
            `A markup set holds at most ${MAX_FEATURES_PER_SET} features.`,
          );
        }
        features = [...baseFeatures, ...fresh];
      }
      const updated: DrawingSet = {
        ...existing,
        ...(typeof patch.title === 'string'
          ? { title: patch.title.trim().slice(0, 200) }
          : {}),
        ...(validateHexColor(patch.color)
          ? { color: validateHexColor(patch.color)! }
          : {}),
        ...(typeof patch.visible === 'boolean'
          ? { visible: patch.visible }
          : {}),
        ...(features !== null ? { features } : {}),
        updatedAt: new Date().toISOString(),
      };
      const nextSets = sets.slice();
      nextSets[idx] = updated;
      assertDrawingsSize(updated, nextSets, { set: existing, all: sets });
      return {
        data: { ...fresh, drawings: nextSets },
        result: publicDrawingSet(updated),
      };
    });
  }

  async remove(
    author: DrawingsAuthor,
    mapId: string,
    drawingId: string,
  ): Promise<void> {
    const { data, item } = await this.loadMapForWrite(author, mapId);
    const sets = data.drawings ?? [];
    const existing = sets.find((s) => s.id === drawingId);
    if (!existing) return; // idempotent delete
    await this.assertCanWriteSet(author, item, existing);
    await this.mutateMapData(item.id, (fresh) => {
      const current = fresh.drawings ?? [];
      if (!current.some((s) => s.id === drawingId)) return null;
      return {
        data: { ...fresh, drawings: current.filter((s) => s.id !== drawingId) },
        result: undefined,
      };
    });
  }

  /**
   * Load a drawing set and assert the author may write it. Used by
   * Phase 1.5 promote so the promote module can reuse the same
   * author-or-editor gate without reimplementing share lookups.
   */
  async requireWritableSet(
    author: DrawingsAuthor,
    mapId: string,
    drawingId: string,
  ): Promise<DrawingSet> {
    const { data, item } = await this.loadMapForWrite(author, mapId);
    const set = (data.drawings ?? []).find((s) => s.id === drawingId);
    if (!set) throw new NotFoundException('Drawing set not found');
    await this.assertCanWriteSet(author, item, set);
    return set;
  }

  /**
   * Toggle the map's `allowAnonymousDrawings` flag. Gated on
   * canEdit (signed-in only). The flag is what unlocks the
   * manager-redline workflow for unauthenticated viewers; we
   * default it off so a sloppy share doesn't accidentally invite
   * the open internet to draw on a private parcel map.
   */
  async setAnonymousDrawingsAllowed(
    user: AuthUser,
    mapId: string,
    allowed: boolean,
  ): Promise<void> {
    const item = await this.loadMapItem(mapId);
    const shares = await this.prisma.itemShare.findMany({
      where: { itemId: mapId },
    });
    if (!this.sharing.canEdit(user, item, shares)) {
      refuseAccess(user, item, 'Map not found', 'You do not have edit permission on this map');
    }
    await this.mutateMapData(item.id, (fresh) => ({
      data: { ...fresh, allowAnonymousDrawings: allowed },
      result: undefined,
    }));
  }

  /**
   * Apply `change` to the map's data as read under the row lock and
   * write the result in the same transaction. `change` returns null
   * for "nothing to write".
   */
  private async mutateMapData<T>(
    mapId: string,
    change: (fresh: MapDataLike) => { data: MapDataLike; result: T } | null,
  ): Promise<T> {
    return withLockedItem(this.prisma, mapId, async (tx, locked) => {
      if (!locked) throw new NotFoundException('Map not found');
      const out = change((locked.data ?? {}) as MapDataLike);
      if (out === null) return undefined as T;
      // Keep the item's version where it was. Markup is not an edit of
      // the map, and a map builder open on this item guards its Save
      // with the updatedAt it loaded; letting every markup write bump
      // it made that Save fail as "changed elsewhere" until a reload
      // threw the unsaved work away. A map Save never overwrites
      // markup anyway: it carries the stored sets over under the same
      // lock (carryMapDrawingsFrom).
      await tx.item.update({
        where: { id: mapId },
        data: {
          data: out.data as object,
          ...(Number.isFinite(locked.updatedAtMs)
            ? { updatedAt: new Date(locked.updatedAtMs) }
            : {}),
        },
      });
      return out.result;
    });
  }

  // ---- internal helpers ------------------------------------------------

  /**
   * Resolve a friendly display name for the author. Falls back to
   * the user's row in the portal db so a fresh JWT (which carries
   * only username + email) can still surface a real display name
   * if one is set on the profile. Anonymous authors use the label
   * supplied at construction; unknown authors are refused upstream.
   */
  private async resolveAuthorDisplay(author: DrawingsAuthor): Promise<string> {
    if (author.kind === 'anonymous') return author.anon.display;
    if (author.kind === 'unknown') return 'Reviewer';
    const user = author.user;
    const row = await this.prisma.user.findFirst({
      where: { id: user.id },
      select: { fullName: true, username: true },
    });
    const display =
      (row?.fullName && row.fullName.trim().length > 0 ? row.fullName : null) ??
      row?.username ??
      user.username ??
      'Reviewer';
    return display.slice(0, 200);
  }

  private async loadMapForRead(
    user: AuthUser | null,
    mapId: string,
  ): Promise<{ data: MapDataLike; item: Awaited<ReturnType<DrawingsService['loadMapItem']>> }> {
    const item = await this.loadMapItem(mapId);
    if (user) {
      const shares = await this.prisma.itemShare.findMany({
        where: { itemId: mapId },
      });
      if (!this.sharing.canRead(user, item, shares)) {
        throw new NotFoundException('Map not found');
      }
    } else if (item.access !== 'public') {
      // Anonymous reads on a non-public item: return NotFound rather
      // than Forbidden so the existence of private maps doesn't leak.
      throw new NotFoundException('Map not found');
    }
    return { data: (item.data ?? {}) as MapDataLike, item };
  }

  private async loadMapForWrite(
    author: DrawingsAuthor,
    mapId: string,
  ): Promise<{ data: MapDataLike; item: Awaited<ReturnType<DrawingsService['loadMapItem']>> }> {
    if (author.kind === 'unknown') {
      throw new ForbiddenException('Sign in to create a markup');
    }
    if (author.kind === 'user') {
      return this.loadMapForRead(author.user, mapId);
    }
    return this.loadMapForRead(null, mapId);
  }

  private async loadMapItem(mapId: string) {
    const item = await this.prisma.item.findFirst({
      where: { id: mapId, type: 'map', deletedAt: null },
    });
    if (!item) throw new NotFoundException('Map not found');
    return item;
  }

  private async assertCanWriteSet(
    author: DrawingsAuthor,
    item: Awaited<ReturnType<DrawingsService['loadMapItem']>>,
    set: DrawingSet,
  ): Promise<void> {
    if (author.kind === 'user') {
      // Author of the set always allowed; otherwise must have edit
      // access on the item.
      if (set.authorId === author.user.id) return;
      const shares = await this.prisma.itemShare.findMany({
        where: { itemId: item.id },
      });
      if (this.sharing.canEdit(author.user, item, shares)) return;
      throw new ForbiddenException(
        "You can only edit your own drawing sets on this map",
      );
    }
    if (author.kind === 'anonymous') {
      // Anonymous can only edit sets they authored, proven by the
      // cookie token stored at create. There is no display-name
      // fallback: the display is derived from the first 6 hex of the
      // token and is shown to everyone, so a forged cookie could match
      // it. Token-less legacy sets are left to the map's editors.
      if (set.authorId !== null) {
        throw new ForbiddenException(
          'You can only edit drawing sets you created in this session',
        );
      }
      if (
        typeof set.anonymousAuthorToken === 'string' &&
        set.anonymousAuthorToken.length > 0 &&
        set.anonymousAuthorToken === author.anon.token
      ) {
        return;
      }
      throw new ForbiddenException(
        'You can only edit drawing sets you created in this session',
      );
    }
    throw new ForbiddenException('Sign in to edit a markup');
  }
}

/**
 * Validate a hex color string. Accepts `#rrggbb` and `#rgb`; returns
 * the normalized lowercase form, or null on failure. Used to reject
 * stylesheet-injecting strings before they hit the JSON column.
 */
function validateHexColor(c: string | undefined): string | null {
  if (typeof c !== 'string') return null;
  const trimmed = c.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  if (/^#[0-9a-f]{3}$/.test(trimmed)) {
    return (
      '#' +
      trimmed
        .slice(1)
        .split('')
        .map((ch) => ch + ch)
        .join('')
    );
  }
  return null;
}

/**
 * Hard-cap features per drawing set and sanitize each one so a
 * malformed write can't blow up the item's data blob. Drops
 * unknown geometry types and malformed coordinates, clamps the
 * array length, and stamps a fresh id + timestamps when those are
 * missing or not what they claim to be.
 *
 * Cap rationale: drawings live inline on the map's JSON column and
 * any reader of a public map can add them, so every map open and
 * every later save carries them. The DTO's nested limits never run
 * (the array is not validated element by element), so the service
 * is the only real check. Vertex caps bound one feature, and the
 * byte caps bound one set and all sets on a map.
 */
const MAX_FEATURES_PER_SET = 500;
const MAX_VERTICES_PER_FEATURE = 10_000;
const MAX_SET_BYTES = 1024 * 1024;
const MAX_MAP_DRAWINGS_BYTES = 8 * 1024 * 1024;
const MAX_ID_LENGTH = 64;
const DASH_STYLES = new Set([
  'solid',
  'dash',
  'short-dash',
  'long-dash',
  'dash-dot',
  'dot',
  'dash-dot-dot',
]);

/**
 * Nesting depth of `coordinates` for each geometry type: 1 is a
 * position, 2 a list of positions, and so on.
 */
const COORDINATE_DEPTH: Record<string, number> = {
  Point: 1,
  MultiPoint: 2,
  LineString: 2,
  MultiLineString: 3,
  Polygon: 3,
  MultiPolygon: 4,
};

/**
 * Copy `coords` if it is a well formed coordinate array of the given
 * depth with at most `budget.left` positions. Returns null otherwise.
 * Positions keep only their numbers (2 or 3 of them), so no extra
 * keys or strings ride along inside the geometry.
 */
function cleanCoordinates(
  coords: unknown,
  depth: number,
  budget: { left: number },
): unknown[] | null {
  if (!Array.isArray(coords)) return null;
  if (depth === 1) {
    if (coords.length < 2 || coords.length > 3) return null;
    if (!coords.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return null;
    }
    budget.left -= 1;
    return budget.left < 0 ? null : (coords.slice() as number[]);
  }
  const out: unknown[] = [];
  for (const c of coords) {
    const inner = cleanCoordinates(c, depth - 1, budget);
    if (inner === null) return null;
    out.push(inner);
  }
  return out;
}

function isIsoDate(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.length <= 40 &&
    !Number.isNaN(Date.parse(v))
  );
}

/**
 * Refuse a drawing write that would make one set, or all sets on the
 * map together, larger than the caps above. A write that does not
 * grow an already oversized map is let through, so markup saved
 * before the cap can still be trimmed or hidden.
 */
function assertDrawingsSize(
  set: DrawingSet,
  all: DrawingSet[],
  before: { set?: DrawingSet; all: DrawingSet[] },
): void {
  const setBytes = JSON.stringify(set).length;
  const beforeSetBytes = before.set ? JSON.stringify(before.set).length : 0;
  if (setBytes > MAX_SET_BYTES && setBytes > beforeSetBytes) {
    throw new BadRequestException(
      'This drawing set is too large. Split it into smaller sets or simplify the shapes.',
    );
  }
  const allBytes = JSON.stringify(all).length;
  if (
    allBytes > MAX_MAP_DRAWINGS_BYTES &&
    allBytes > JSON.stringify(before.all).length
  ) {
    throw new BadRequestException(
      'This map has too much markup. Delete or simplify some drawing sets first.',
    );
  }
}

/**
 * Changes a shared drawing room makes to a set. `base` holds, by feature
 * id, the copy the room started from for each feature it edits or removes.
 * With it, an edit lands on a feature that another room changed meanwhile
 * as only the fields this room changed, and a removal of a feature that
 * was changed meanwhile is refused. Without it, the change is applied as
 * given.
 */
export interface FeatureChanges {
  upsert: DrawingFeature[];
  removeIds: string[];
  base?: Record<string, DrawingFeature>;
}

/**
 * The stored features after `changes`. Removed ids are dropped, upserted
 * features replace the stored ones of the same id or are added, and what
 * is not named stays as it is. A feature removed in one room and edited in
 * another comes out edited (the edit wins over the removal).
 */
export function applyFeatureChanges(
  existing: DrawingFeature[],
  changes: FeatureChanges,
): DrawingFeature[] {
  // Counted before any cut, so extras are refused, not dropped silently.
  if (!Array.isArray(changes.upsert) || changes.upsert.length > MAX_FEATURES_PER_SET) {
    throw new BadRequestException(
      `A markup set holds at most ${MAX_FEATURES_PER_SET} features.`,
    );
  }
  // The body comes from a client: take only what has the right shape.
  const base: Record<string, DrawingFeature> =
    changes.base && typeof changes.base === 'object' && !Array.isArray(changes.base)
      ? changes.base
      : {};
  const removeIds = Array.isArray(changes.removeIds)
    ? changes.removeIds.filter((id) => typeof id === 'string')
    : [];
  const stored = new Map(existing.map((f) => [f.id, f]));
  const unchanged = (id: string): boolean => {
    const s = stored.get(id);
    const b = base[id];
    return !s || !b || typeof b !== 'object' || featureCanon(s) === featureCanon(b);
  };
  const gone = new Set(removeIds.filter((id) => unchanged(id)));
  const resolved = changes.upsert.map((u) => {
    const s = stored.get(u.id);
    const b = base[u.id];
    if (!s || !b || typeof b !== 'object' || featureCanon(s) === featureCanon(b)) return u;
    // Changed elsewhere since this room's copy: put on only what this room changed.
    const merged: Record<string, unknown> = { ...s };
    const mine = u as unknown as Record<string, unknown>;
    const was = b as unknown as Record<string, unknown>;
    for (const k of new Set([...Object.keys(mine), ...Object.keys(was)])) {
      if (k === 'id' || k === 'updatedAt') continue;
      if (valueCanon(mine[k]) === valueCanon(was[k])) continue;
      if (k in mine) merged[k] = mine[k];
      else delete merged[k];
    }
    return merged as unknown as DrawingFeature;
  });
  const added = sanitizeFeatures(resolved);
  const replaced = new Map(added.map((f) => [f.id, f]));
  const kept = existing
    .filter((f) => !gone.has(f.id) || replaced.has(f.id))
    .map((f) => replaced.get(f.id) ?? f);
  const known = new Set(kept.map((f) => f.id));
  const out = [...kept, ...added.filter((f) => !known.has(f.id))];
  if (out.length > MAX_FEATURES_PER_SET) {
    throw new BadRequestException(
      `A markup set holds at most ${MAX_FEATURES_PER_SET} features.`,
    );
  }
  return out;
}

function sanitizeFeatures(features: DrawingFeature[]): DrawingFeature[] {
  if (!Array.isArray(features)) return [];
  const now = new Date().toISOString();
  return features
    .slice(0, MAX_FEATURES_PER_SET)
    .map((f) => sanitizeFeature(f, now))
    .filter((f): f is DrawingFeature => f !== null);
}

const ALLOWED_KINDS = new Set([
  'pin',
  'line',
  'polygon',
  'text',
  'arrow',
  'circle',
]);

const ALLOWED_GEOMETRY_TYPES = new Set([
  'Point',
  'LineString',
  'Polygon',
  // MultiPoint / MultiLineString / MultiPolygon are not authored by
  // the toolbar today but accepting them costs nothing if a future
  // tool wants them; the renderer already handles the multi-* forms.
  'MultiPoint',
  'MultiLineString',
  'MultiPolygon',
]);

function sanitizeFeature(
  raw: DrawingFeature,
  now: string,
): DrawingFeature | null {
  if (!raw || typeof raw !== 'object') return null;
  if (!ALLOWED_KINDS.has(raw.kind)) return null;
  const geom = raw.geometry as { type?: string } | null | undefined;
  if (!geom || typeof geom !== 'object' || typeof geom.type !== 'string') {
    return null;
  }
  if (!ALLOWED_GEOMETRY_TYPES.has(geom.type)) return null;
  const coordinates = cleanCoordinates(
    (geom as { coordinates?: unknown }).coordinates,
    COORDINATE_DEPTH[geom.type]!,
    { left: MAX_VERTICES_PER_FEATURE },
  );
  if (coordinates === null) return null;
  return {
    id:
      typeof raw.id === 'string' &&
      raw.id.length > 0 &&
      raw.id.length <= MAX_ID_LENGTH
        ? raw.id
        : randomUUID(),
    kind: raw.kind,
    geometry: { type: geom.type, coordinates } as DrawingFeature['geometry'],
    ...(raw.style ? { style: clampStyle(raw.style) } : {}),
    ...(typeof raw.label === 'string'
      ? { label: raw.label.slice(0, 500) }
      : {}),
    ...(typeof raw.note === 'string'
      ? { note: raw.note.slice(0, 2000) }
      : {}),
    ...cleanDimensions(raw.dimensions),
    createdAt: isIsoDate(raw.createdAt) ? raw.createdAt : now,
    updatedAt: now,
  };
}

/**
 * Keep only the known flags and units. Returns nothing when neither
 * label is on, so a shape with labels turned off stores no key.
 */
function cleanDimensions(raw: unknown): { dimensions?: DrawingDimensions } {
  if (!raw || typeof raw !== 'object') return {};
  const d = raw as Record<string, unknown>;
  const out: DrawingDimensions = {};
  if (d.lengths === true) out.lengths = true;
  if (d.area === true) out.area = true;
  if (!out.lengths && !out.area) return {};
  if ((DRAWING_LENGTH_UNITS as readonly unknown[]).includes(d.lengthUnit)) {
    out.lengthUnit = d.lengthUnit as NonNullable<DrawingDimensions['lengthUnit']>;
  }
  if ((DRAWING_AREA_UNITS as readonly unknown[]).includes(d.areaUnit)) {
    out.areaUnit = d.areaUnit as NonNullable<DrawingDimensions['areaUnit']>;
  }
  return { dimensions: out };
}

function clampStyle(s: NonNullable<DrawingFeature['style']>): NonNullable<DrawingFeature['style']> {
  const out: NonNullable<DrawingFeature['style']> = {};
  if (validateHexColor(s.color)) out.color = validateHexColor(s.color)!;
  if (typeof s.strokeWidth === 'number') {
    out.strokeWidth = Math.min(Math.max(s.strokeWidth, 0), 24);
  }
  if (typeof s.dashStyle === 'string' && DASH_STYLES.has(s.dashStyle)) {
    out.dashStyle = s.dashStyle;
  }
  if (typeof s.fillOpacity === 'number') {
    out.fillOpacity = Math.min(Math.max(s.fillOpacity, 0), 1);
  }
  return out;
}

export const DRAWING_LIMITS = {
  MAX_FEATURES_PER_SET,
  MAX_SETS_PER_MAP: 64,
  MAX_VERTICES_PER_FEATURE,
  MAX_SET_BYTES,
  MAX_MAP_DRAWINGS_BYTES,
};

/**
 * Strip the server-only ownership token before a DrawingSet leaves
 * the API. The browser identifies its own sets via the cookie +
 * authorDisplay; it never needs the raw token in JSON.
 */
function publicDrawingSet(set: DrawingSet): DrawingSet {
  if (set.anonymousAuthorToken === undefined) return set;
  const { anonymousAuthorToken: _token, ...rest } = set;
  return rest;
}

/**
 * A drawing set as a reader who is not signed in sees it. A set by a
 * signed-in person has its `authorId` key deleted. It must not become
 * null: the markup panel reads "authorId is null and the name matches
 * this browser's cookie" as "mine". The author name is replaced by the
 * person's full name (or "Member"), and a default title built from the
 * old name follows it. Sets by anonymous visitors (authorId null) stay
 * as they are.
 */
export function anonymousDrawingSet(set: DrawingSet, names: Map<string, string>): DrawingSet {
  if (typeof set.authorId !== 'string') return set;
  const { authorId, ...rest } = set;
  const display = names.get(authorId) ?? 'Member';
  const oldPrefix = `${set.authorDisplay}'s markup `;
  const title =
    typeof set.title === 'string' && set.title.startsWith(oldPrefix)
      ? `${display}'s markup ${set.title.slice(oldPrefix.length)}`
      : set.title;
  return { ...rest, authorDisplay: display, title } as unknown as DrawingSet;
}
