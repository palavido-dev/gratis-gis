// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as Y from 'yjs';
import type { DrawingFeature } from '@gratis-gis/shared-types';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { DrawingsService } from '../items/drawings.service.js';
import { featureCanon } from '../items/drawing-canon.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { mintConnectionId } from './connection-id.js';
import { TICKET_TTL_MS, mintStoredTicket, packUser, takeStoredTicket, unpackUser } from './ticket-store.js';
import { SharingService } from '../items/sharing.service.js';
import { DRAWINGS_WS_MAX_UPDATES_PER_SEC } from './drawings-collab-frame.js';
import {
  runAsSystem,
  runInTenantContext,
  tenantContextForCaller,
} from '../common/tenant-context.js';

/**
 * Ephemeral Yjs rooms for markup co-editing
 * (R1-presence-crdt / presence-crdt-defaults-2026-11-03).
 *
 * Signed-in writers (set author or map editor) and canRead observers.
 * Source of truth remains `item.data.drawings`; rooms snapshot back
 * on a debounce and on disconnect. In-memory only (no Redis).
 */
const SNAPSHOT_DEBOUNCE_MS = 1_500;
const ROOM_IDLE_MS = 60_000;
/**
 * How often a room looks at the store for what another instance's room
 * saved, when nothing here is waiting to be saved. Without it a room where
 * nobody has changed anything keeps showing the old copy.
 */
export const COLLAB_SYNC_MS = 4_000;
/**
 * When the last person leaves and the final save fails, the room is kept
 * and the save tried again after each of these waits, then given up on.
 */
export const COLLAB_FINAL_SAVE_RETRY_MS = [5_000, 15_000, 45_000];
/**
 * How often every peer's access is checked again. Access is decided
 * at ticket mint; without a re-check a writer whose share was removed
 * kept reading and writing for as long as the tab stayed open.
 */
export const COLLAB_REAUTH_MS = 15_000;
/**
 * Encoded size one room's doc may reach. The REST path caps a set at
 * 1 MB of JSON; the CRDT carries some overhead on top. Without a cap
 * any writer could grow the in-memory doc until the API ran out of
 * memory.
 */
export const COLLAB_MAX_DOC_BYTES = 2 * 1024 * 1024;
/** Connections one room accepts. */
export const COLLAB_MAX_PEERS = 50;

export type CollabRole = 'writer' | 'observer';

export interface CollabTicketIssue {
  ticket: string;
  connectionId: string;
  role: CollabRole;
  expiresInMs: number;
  wsPath: string;
}

interface CollabTicketRecord {
  user: AuthUser;
  mapId: string;
  drawingSetId: string;
  role: CollabRole;
  connectionId: string;
}

interface Peer {
  connectionId: string;
  user: AuthUser;
  role: CollabRole;
  send: (msg: unknown) => void;
  /** Closes the peer's socket. Absent in unit tests. */
  close?: () => void;
  updateTimestamps: number[];
}

interface CollabRoom {
  mapId: string;
  drawingSetId: string;
  doc: Y.Doc;
  peers: Map<string, Peer>;
  snapshotTimer: ReturnType<typeof setTimeout> | null;
  lastActivityAt: number;
  /**
   * The last writer who changed the doc. A snapshot needs a writer's
   * identity, and the last writer may already have left by the time
   * the debounce fires or the room empties.
   */
  lastWriter: AuthUser | null;
  /** True when the doc has changes no snapshot has saved yet. */
  dirty: boolean;
  /**
   * What this room last loaded from or saved to the store, by feature id. A save sends only the difference from it, so a room never
   * overwrites what another instance's room stored meanwhile.
   */
  baseline: Map<string, DrawingFeature>;
  /** Saves of one room run one after the other, in the order asked. */
  saveChain: Promise<void>;
  /** A periodic look is queued or running. */
  looking: boolean;
  /** The set's `updatedAt` as of the last save or look at the store. */
  syncedAt: string | null;
  syncTimer: ReturnType<typeof setInterval> | null;
  /** Failed final saves so far, after the last person left. */
  finalFailures: number;
  /** Upper bound on the encoded doc size; recomputed when near the cap. */
  approxBytes: number;
  reauthTimer: ReturnType<typeof setInterval> | null;
}

function roomKey(mapId: string, drawingSetId: string): string {
  return `${mapId}:${drawingSetId}`;
}

@Injectable()
export class DrawingsCollabService {
  private readonly log = new Logger(DrawingsCollabService.name);
  private readonly rooms = new Map<string, CollabRoom>();
  /**
   * Rooms being loaded. Two first joiners used to load two rooms and
   * the second overwrote the first, leaving the first client in a room
   * nobody else could reach. Both now wait on one load.
   */
  private readonly booting = new Map<string, Promise<CollabRoom>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly sharing: SharingService,
    private readonly drawings: DrawingsService,
  ) {}

  /**
   * Mint a collab ticket. Writers must pass assertCanWriteSet;
   * observers need canRead only.
   */
  async mintTicket(
    user: AuthUser,
    mapId: string,
    drawingSetId: string,
  ): Promise<CollabTicketIssue> {
    const set = await this.drawings.requireWritableSet(
      { kind: 'user', user },
      mapId,
      drawingSetId,
    ).catch(async (err) => {
      // Writers get requireWritableSet; observers fall through to
      // canRead + set existence when write ACL fails.
      if (!(err instanceof ForbiddenException || err instanceof NotFoundException)) {
        throw err;
      }
      return null;
    });

    let role: CollabRole = 'writer';
    if (!set) {
      await this.assertCanRead(user, mapId);
      const listed = await this.drawings.list(user, mapId);
      if (!listed.some((s) => s.id === drawingSetId)) {
        throw new NotFoundException('Drawing set not found');
      }
      role = 'observer';
    }

    const connectionId = mintConnectionId();
    const ticket = await mintStoredTicket(this.prisma, 'collab', {
      user: packUser(user),
      mapId,
      drawingSetId,
      role,
      connectionId,
    });
    return {
      ticket,
      connectionId,
      role,
      expiresInMs: TICKET_TTL_MS,
      wsPath:
        `/api/realtime/drawings-ws?mapId=${encodeURIComponent(mapId)}` +
        `&drawingSetId=${encodeURIComponent(drawingSetId)}` +
        `&ticket=${encodeURIComponent(ticket)}`,
    };
  }

  async consumeTicket(
    ticket: string,
    mapId: string,
    drawingSetId: string,
  ): Promise<CollabTicketRecord> {
    const row = (await takeStoredTicket(this.prisma, 'collab', ticket)) as {
      user: Parameters<typeof unpackUser>[0];
      mapId: string;
      drawingSetId: string;
      role: CollabRole;
      connectionId: string;
    } | null;
    if (!row) throw new UnauthorizedException('Invalid or expired ticket');
    if (row.mapId !== mapId || row.drawingSetId !== drawingSetId) {
      throw new UnauthorizedException('Ticket map/set mismatch');
    }
    return { ...row, user: unpackUser(row.user) };
  }

  async join(
    rec: CollabTicketRecord,
    send: (msg: unknown) => void,
    close?: () => void,
  ): Promise<{ connectionId: string; role: CollabRole }> {
    const key = roomKey(rec.mapId, rec.drawingSetId);
    let room = this.rooms.get(key);
    if (!room) {
      let pending = this.booting.get(key);
      if (!pending) {
        pending = this.bootstrapRoom(rec.mapId, rec.drawingSetId, rec.user).finally(
          () => this.booting.delete(key),
        );
        this.booting.set(key, pending);
      }
      const booted = await pending;
      room = this.rooms.get(key);
      if (!room) {
        room = booted;
        this.rooms.set(key, room);
        this.startReauth(room);
        this.startSync(room);
      }
    }
    if (room.peers.size >= COLLAB_MAX_PEERS) {
      throw new ForbiddenException('This markup room is full.');
    }
    room.lastActivityAt = Date.now();
    room.peers.set(rec.connectionId, {
      connectionId: rec.connectionId,
      user: rec.user,
      role: rec.role,
      send,
      ...(close ? { close } : {}),
      updateTimestamps: [],
    });
    const update = Y.encodeStateAsUpdate(room.doc);
    send({
      type: 'sync',
      update: Buffer.from(update).toString('base64'),
      role: rec.role,
    });
    return { connectionId: rec.connectionId, role: rec.role };
  }

  applyUpdate(
    mapId: string,
    drawingSetId: string,
    connectionId: string,
    updateB64: string,
  ): void {
    const room = this.rooms.get(roomKey(mapId, drawingSetId));
    if (!room) throw new NotFoundException('Collab room not found');
    const peer = room.peers.get(connectionId);
    if (!peer) throw new UnauthorizedException('Not in room');
    if (peer.role !== 'writer') {
      throw new ForbiddenException('Observers cannot push CRDT updates');
    }
    this.assertUpdateRate(peer);
    let update: Uint8Array;
    try {
      update = Buffer.from(updateB64, 'base64');
    } catch {
      throw new ForbiddenException('Malformed update');
    }
    if (update.byteLength === 0) return;
    if (room.approxBytes + update.byteLength > COLLAB_MAX_DOC_BYTES) {
      // The running total only grows, so measure the real doc before
      // refusing: overwrites and deletes may have shrunk it.
      room.approxBytes = Y.encodeStateAsUpdate(room.doc).byteLength;
      if (room.approxBytes + update.byteLength > COLLAB_MAX_DOC_BYTES) {
        throw new ForbiddenException(
          'This markup set is too large. Split it into smaller sets or simplify the shapes.',
        );
      }
    }
    Y.applyUpdate(room.doc, update);
    room.approxBytes += update.byteLength;
    room.lastActivityAt = Date.now();
    room.lastWriter = peer.user;
    room.dirty = true;
    for (const [id, other] of room.peers) {
      if (id === connectionId) continue;
      other.send({ type: 'update', update: updateB64 });
    }
    this.scheduleSnapshot(room);
  }

  leave(mapId: string, drawingSetId: string, connectionId: string): void {
    const key = roomKey(mapId, drawingSetId);
    const room = this.rooms.get(key);
    if (!room) return;
    // Any unsaved change was made by a writer recorded in lastWriter,
    // so the final snapshot below can still save it after that writer
    // is gone.
    room.peers.delete(connectionId);
    room.lastActivityAt = Date.now();
    if (room.peers.size === 0) {
      if (room.snapshotTimer) {
        clearTimeout(room.snapshotTimer);
        room.snapshotTimer = null;
      }
      void this.finishRoom(key, room);
    } else {
      this.scheduleSnapshot(room);
    }
    this.pruneIdleRooms();
  }

  /** Test helper: feature count currently in a room doc. */
  debugFeatureCount(mapId: string, drawingSetId: string): number {
    const room = this.rooms.get(roomKey(mapId, drawingSetId));
    if (!room) return 0;
    return room.doc.getMap('features').size;
  }

  private async bootstrapRoom(
    mapId: string,
    drawingSetId: string,
    user: AuthUser,
  ): Promise<CollabRoom> {
    const sets = await this.drawings.list(user, mapId);
    const set = sets.find((s) => s.id === drawingSetId);
    if (!set) throw new NotFoundException('Drawing set not found');
    const doc = new Y.Doc();
    const features = doc.getMap<string>('features');
    const baseline = new Map<string, DrawingFeature>();
    doc.transact(() => {
      for (const f of set.features) {
        features.set(f.id, JSON.stringify(f));
        baseline.set(f.id, f);
      }
    });
    return {
      mapId,
      drawingSetId,
      doc,
      peers: new Map(),
      snapshotTimer: null,
      lastActivityAt: Date.now(),
      lastWriter: null,
      dirty: false,
      baseline,
      saveChain: Promise.resolve(),
      looking: false,
      syncedAt: set.updatedAt ?? null,
      syncTimer: null,
      finalFailures: 0,
      approxBytes: Y.encodeStateAsUpdate(doc).byteLength,
      reauthTimer: null,
    };
  }

  private destroyRoom(key: string, room: CollabRoom): void {
    if (room.snapshotTimer) clearTimeout(room.snapshotTimer);
    if (room.reauthTimer) clearInterval(room.reauthTimer);
    if (room.syncTimer) clearInterval(room.syncTimer);
    room.doc.destroy();
    this.rooms.delete(key);
  }

  private startReauth(room: CollabRoom): void {
    // Started inside the first joiner's request, so the sweep sets its
    // own context rather than keeping that one.
    const timer = setInterval(() => {
      void runAsSystem('collab-reauth', () => this.reauthorize(room));
    }, COLLAB_REAUTH_MS);
    timer.unref?.();
    room.reauthTimer = timer;
  }

  /**
   * Check every peer's access again, the same checks the ticket mint
   * made, and drop the ones that no longer pass. Public for tests.
   */
  async reauthorize(room: CollabRoom | { mapId: string; drawingSetId: string }): Promise<void> {
    const live = this.rooms.get(roomKey(room.mapId, room.drawingSetId));
    if (!live) return;
    for (const peer of [...live.peers.values()]) {
      if (await this.stillAllowed(peer.user, live, peer.role)) continue;
      peer.send({ type: 'error', message: 'Your access to this markup has changed.' });
      peer.close?.();
      this.leave(live.mapId, live.drawingSetId, peer.connectionId);
    }
  }

  private async stillAllowed(
    user: AuthUser,
    room: CollabRoom,
    role: CollabRole,
  ): Promise<boolean> {
    try {
      if (role === 'writer') {
        await this.drawings.requireWritableSet(
          { kind: 'user', user },
          room.mapId,
          room.drawingSetId,
        );
      } else {
        await this.assertCanRead(user, room.mapId);
      }
      return true;
    } catch (err) {
      // Only a definite refusal drops a peer; a database blip should
      // not disconnect everyone.
      return !(err instanceof ForbiddenException || err instanceof NotFoundException);
    }
  }

  private scheduleSnapshot(room: CollabRoom): void {
    if (room.snapshotTimer) clearTimeout(room.snapshotTimer);
    const timer = setTimeout(() => {
      room.snapshotTimer = null;
      void this.snapshotNow(room);
    }, SNAPSHOT_DEBOUNCE_MS);
    // Don't keep the process alive for debounce alone (tests / idle).
    timer.unref?.();
    room.snapshotTimer = timer;
  }

  /** The stamp read failed once already and was logged. */
  private stampFailureLogged = false;

  private startSync(room: CollabRoom): void {
    const timer = setInterval(() => {
      void this.syncFromStore(room);
    }, COLLAB_SYNC_MS);
    timer.unref?.();
    room.syncTimer = timer;
  }

  /**
   * Take in what the store holds that this room did not have, when this
   * room has nothing waiting to be saved. The look runs on the room's save
   * queue, so it never overlaps a save, and it only touches features the
   * room has not changed since it last loaded or saved them. It first reads
   * the set's saved-at stamp alone, and reads the whole set only when that
   * differs from what this room last saw.
   */
  private syncFromStore(room: CollabRoom): Promise<void> {
    if (room.dirty || room.peers.size === 0 || room.looking) return Promise.resolve();
    room.looking = true;
    const run = room.saveChain.then(() => this.lookOnce(room));
    room.saveChain = run.catch(() => undefined);
    return run.finally(() => {
      room.looking = false;
    });
  }

  private async lookOnce(room: CollabRoom): Promise<void> {
    if (room.dirty || room.peers.size === 0) return;
    const peers = [...room.peers.values()];
    try {
      let stamp: string | null | undefined;
      try {
        stamp = await runInTenantContext(tenantContextForCaller(peers[0]!.user), () =>
          this.drawings.setStamp(room.mapId, room.drawingSetId),
        );
      } catch (err) {
        stamp = undefined; // no cheap read: fall back to the full read
        if (!this.stampFailureLogged) {
          this.stampFailureLogged = true;
          this.log.warn(
            `drawings collab: the saved-at read failed, looks use the full read: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      if (stamp !== undefined && stamp !== null && stamp === room.syncedAt) return;
      // The first person may have lost read access: try the next.
      for (const peer of peers) {
        let sets;
        try {
          sets = await runInTenantContext(tenantContextForCaller(peer.user), () =>
            this.drawings.list(peer.user, room.mapId),
          );
        } catch {
          continue;
        }
        const set = sets.find((s) => s.id === room.drawingSetId);
        if (!set) return;
        if (set.updatedAt && set.updatedAt === room.syncedAt) return;
        room.syncedAt = set.updatedAt ?? null;
        // Features equal to the room's baseline have no local change, so
        // they are safe to replace; any other keeps the room's version.
        this.foldIn(room, new Map(room.baseline), set.features, true);
        return;
      }
    } catch {
      /* the next look tries again */
    }
  }

  /**
   * The last person left. Save what is waiting; if that fails, keep the
   * room and try again after a wait, a few times, then say what was
   * dropped. Someone who joins in the meantime keeps the room.
   */
  private async finishRoom(key: string, room: CollabRoom): Promise<void> {
    await this.snapshotNow(room);
    if (room.peers.size > 0 || this.rooms.get(key) !== room) return;
    if (!room.dirty) {
      this.destroyRoom(key, room);
      return;
    }
    const wait = COLLAB_FINAL_SAVE_RETRY_MS[room.finalFailures];
    room.finalFailures += 1;
    if (wait === undefined) {
      this.log.error(
        `drawings collab: dropped unsaved changes after ${room.finalFailures} failed saves map=${room.mapId} set=${room.drawingSetId}`,
      );
      this.destroyRoom(key, room);
      return;
    }
    const timer = setTimeout(() => {
      room.snapshotTimer = null;
      void this.finishRoom(key, room);
    }, wait);
    timer.unref?.();
    room.snapshotTimer = timer;
  }

  /** Saves of one room run one after the other, in the order they were asked. */
  private snapshotNow(room: CollabRoom): Promise<void> {
    const run = room.saveChain.then(() => this.saveOnce(room));
    room.saveChain = run.catch(() => undefined);
    return run;
  }

  private async saveOnce(room: CollabRoom): Promise<void> {
    if (!room.dirty) return;
    // Send only what this room changed since it last loaded or saved, and
    // let the store apply it under its lock. A whole-list save would write
    // over what a room on another instance stored in the meantime. Each
    // changed feature carries the copy this room started from, so that a
    // feature another room changed meanwhile gets only this room's changes.
    const started = featureMapFromDoc(room.doc);
    const upsert: DrawingFeature[] = [];
    const base: Record<string, DrawingFeature> = {};
    for (const [id, f] of started) {
      const was = room.baseline.get(id);
      if (!was || featureCanon(was) !== featureCanon(f)) {
        upsert.push(f);
        if (was) base[id] = was;
      }
    }
    const removeIds = [...room.baseline.keys()].filter((id) => !started.has(id));
    for (const id of removeIds) base[id] = room.baseline.get(id)!;
    if (upsert.length === 0 && removeIds.length === 0) {
      room.dirty = false;
      return;
    }
    // Save as a writer still in the room, else as the last writer to
    // change the doc, who may have left already. Never as an observer:
    // drawings.update would refuse it. Try each in turn, so one writer
    // whose access was removed cannot make every save fail.
    const candidates: AuthUser[] = [];
    for (const p of room.peers.values()) {
      if (p.role === 'writer' && !candidates.some((u) => u.id === p.user.id)) {
        candidates.push(p.user);
      }
    }
    if (room.lastWriter && !candidates.some((u) => u.id === room.lastWriter!.id)) {
      candidates.push(room.lastWriter);
    }
    if (candidates.length === 0) return;
    room.dirty = false;
    let lastErr: unknown = null;
    for (const user of candidates) {
      try {
        const stored = await this.drawings.update(
          { kind: 'user', user },
          room.mapId,
          room.drawingSetId,
          { featureChanges: { upsert, removeIds, base } },
        );
        room.finalFailures = 0;
        room.syncedAt = stored?.updatedAt ?? room.syncedAt;
        if (stored?.features) {
          this.foldIn(room, started, stored.features);
        } else {
          for (const f of upsert) room.baseline.set(f.id, f);
          for (const id of removeIds) room.baseline.delete(id);
        }
        return;
      } catch (err) {
        lastErr = err;
        if (!(err instanceof ForbiddenException || err instanceof NotFoundException)) break;
      }
    }
    room.dirty = true;
    this.log.warn(
      `drawings collab snapshot failed map=${room.mapId} set=${room.drawingSetId}: ${
        lastErr instanceof Error ? lastErr.message : String(lastErr)
      }`,
    );
    // Tell the people in the room, rather than only the server log.
    const message =
      lastErr instanceof BadRequestException
        ? lastErr.message
        : 'Markup changes could not be saved.';
    for (const p of room.peers.values()) {
      p.send({ type: 'error', message });
    }
  }

  /**
   * Make the room match the stored set, for every feature nobody in the
   * room changed while the save was running (`started` is the room as the
   * save began). That takes in what another instance's room added, changed
   * or removed, and the stored form of what this room just sent. A feature
   * someone here changed meanwhile keeps their version and is saved next.
   * What changes is sent to the people in the room as an ordinary update.
   */
  private foldIn(
    room: CollabRoom,
    started: Map<string, DrawingFeature>,
    stored: DrawingFeature[] | null,
    lookOnly = false,
  ): void {
    if (!stored) return;
    const map = room.doc.getMap<string>('features');
    const now = featureMapFromDoc(room.doc);
    const storedById = new Map(stored.map((f) => [f.id, f]));
    const same = (a: DrawingFeature | undefined, b: DrawingFeature | undefined): boolean =>
      a === undefined || b === undefined ? a === b : featureCanon(a) === featureCanon(b);
    const before = Y.encodeStateVector(room.doc);
    let changed = false;
    room.doc.transact(() => {
      const ids = new Set([...storedById.keys(), ...room.baseline.keys(), ...started.keys()]);
      for (const id of ids) {
        const theirs = storedById.get(id);
        if (same(started.get(id), now.get(id)) && !same(now.get(id), theirs)) {
          if (theirs) map.set(id, JSON.stringify(theirs));
          else map.delete(id);
          changed = true;
        }
        // A look leaves the baseline of a feature with unsaved local
        // changes alone, so the next save still sends them against it.
        if (lookOnly && !same(started.get(id), now.get(id))) continue;
        if (theirs) room.baseline.set(id, theirs);
        else room.baseline.delete(id);
      }
    }, 'fold-in');
    if (!changed) return;
    room.approxBytes = Y.encodeStateAsUpdate(room.doc).byteLength;
    const update = Buffer.from(Y.encodeStateAsUpdate(room.doc, before)).toString('base64');
    for (const peer of room.peers.values()) peer.send({ type: 'update', update });
  }

  private assertUpdateRate(peer: Peer): void {
    const now = Date.now();
    peer.updateTimestamps = peer.updateTimestamps.filter((t) => now - t < 1000);
    if (peer.updateTimestamps.length >= DRAWINGS_WS_MAX_UPDATES_PER_SEC) {
      throw new ForbiddenException('Update rate exceeded');
    }
    peer.updateTimestamps.push(now);
  }

  private async assertCanRead(user: AuthUser, mapId: string): Promise<void> {
    const item = await this.prisma.item.findFirst({
      where: { id: mapId, deletedAt: null, type: 'map' },
    });
    if (!item) throw new NotFoundException('Map not found');
    const shares = await this.prisma.itemShare.findMany({
      where: { itemId: mapId },
    });
    if (!this.sharing.canRead(user, item, shares)) {
      throw new NotFoundException('Map not found');
    }
  }

  private pruneIdleRooms(): void {
    const now = Date.now();
    for (const [key, room] of this.rooms) {
      if (room.peers.size > 0) continue;
      if (now - room.lastActivityAt > ROOM_IDLE_MS) {
        this.destroyRoom(key, room);
      }
    }
  }
}

function featureMapFromDoc(doc: Y.Doc): Map<string, DrawingFeature> {
  const out = new Map<string, DrawingFeature>();
  doc.getMap<string>('features').forEach((raw) => {
    try {
      const parsed = JSON.parse(raw) as DrawingFeature;
      if (parsed && typeof parsed.id === 'string') out.set(parsed.id, parsed);
    } catch {
      /* skip corrupt */
    }
  });
  return out;
}

