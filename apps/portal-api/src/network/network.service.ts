// SPDX-License-Identifier: AGPL-3.0-or-later
// Network items: read the pipe, valve and structure layers as the caller may see
// them, build the graph once per change, and answer traces and checks from it.
// The graph is rebuilt from the layers, so there is nothing stored to go stale. A
// finished build is kept in memory per network and replaced when the network item
// or any of its layers changes.
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { prepare, runCheck, runTrace, slicePolyline } from '@gratis-gis/network-trace';
import type { GeoFeature, Prepared, TraceRequest } from '@gratis-gis/network-trace';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { resolveV3LayerAccess } from '../data-layer/layer-access.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { parseNetworkData } from './network-data.js';
import type { NetworkData, NetworkLayerRef, StoredLink } from './network-data.js';

/** Most features read from one layer. A bigger network needs the stored graph of a later release. */
export const MAX_NETWORK_FEATURES = 400_000;
const PAGE = 5000;
const CACHE_SIZE = 8;
const SAVE_ATTEMPTS = 4;

interface Built {
  stamp: string;
  data: NetworkData;
  prepared: Prepared;
}

export interface LinkInput {
  from: { pipeId: string; end: 0 | 1 };
  to: { pipeId: string; end: 0 | 1 } | { pipeId: string; position: number };
}

@Injectable()
export class NetworkService {
  private readonly cache = new Map<string, Built>();

  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly features: DataLayerFeaturesService,
  ) {}

  /** The network item, readable by the caller, and its settings. */
  private async networkItem(user: AuthUser, id: string, mode: 'read' | 'edit') {
    const item = await this.items.get(user, id);
    if (item.type !== 'network') throw new NotFoundException('Network not found.');
    if (mode === 'edit' && !this.sharing.canEdit(user, item, item.shares)) {
      throw new ForbiddenException('You can view this network but not change it.');
    }
    return item;
  }

  /**
   * The built network. The caller must be able to read every layer in full: a person who sees only part
   * of a layer (an area or own-rows limit) would get a trace that looks complete and is not.
   */
  private async built(user: AuthUser, id: string, mode: 'read' | 'edit' = 'read'): Promise<Built> {
    const item = await this.networkItem(user, id, mode);
    const data = parseNetworkData(item.data);
    const refs: { label: string; ref: NetworkLayerRef }[] = [
      { label: 'pipes', ref: data.pipes },
      ...(data.valves ? [{ label: 'valves', ref: data.valves }] : []),
      ...(data.structures ? [{ label: 'structures', ref: data.structures }] : []),
    ];
    const versions: number[] = [];
    for (const { label, ref } of refs) {
      let access;
      try {
        access = await resolveV3LayerAccess(
          { items: this.items, sharing: this.sharing },
          user,
          ref.itemId,
          ref.layerKey,
          'read',
        );
      } catch (err) {
        if (err instanceof NotFoundException) {
          throw new ForbiddenException(`You do not have access to the ${label} layer of this network.`);
        }
        throw err;
      }
      if (access.geoLimit !== null || access.rowScope === 'own') {
        throw new ForbiddenException(
          `You can see only part of the ${label} layer, so a trace on it could leave pipes out. Ask its owner for full access.`,
        );
      }
      versions.push(await this.features.readLayerSyncVersion(ref.itemId, ref.layerKey));
    }
    const stamp = `${item.updatedAt.toISOString()}|${versions.join(',')}`;
    const hit = this.cache.get(id);
    if (hit && hit.stamp === stamp) {
      // Most recently used goes last.
      this.cache.delete(id);
      this.cache.set(id, hit);
      return hit;
    }
    const pipeFeatures = await this.readAll(data.pipes, 'pipes');
    const valveFeatures = data.valves ? await this.readAll(data.valves, 'valves') : [];
    const structureFeatures = data.structures ? await this.readAll(data.structures, 'structures') : [];
    const prepared = prepare(
      {
        kind: data.kind,
        ...(data.tolerance !== undefined ? { tolerance: data.tolerance } : {}),
        valveClosedField: data.valveClosedField,
        reversedField: data.reversedField,
        links: data.links,
      },
      pipeFeatures,
      valveFeatures,
      structureFeatures,
    );
    const built: Built = { stamp, data, prepared };
    this.cache.set(id, built);
    while (this.cache.size > CACHE_SIZE) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    return built;
  }

  private async readAll(ref: NetworkLayerRef, label: string): Promise<GeoFeature[]> {
    const out: GeoFeature[] = [];
    for await (const batch of this.features.iterateFeatures(ref.itemId, ref.layerKey, {}, PAGE)) {
      for (const f of batch) {
        out.push({ id: f.id, geometry: f.geometry, properties: f.properties });
      }
      if (out.length > MAX_NETWORK_FEATURES) {
        throw new PayloadTooLargeException(`The ${label} layer has more features than one network can hold today.`);
      }
    }
    return out;
  }

  async trace(user: AuthUser, id: string, req: TraceRequest) {
    const { prepared } = await this.built(user, id);
    const out = runTrace(prepared, req);
    if (out.ok) {
      return {
        ...out.result,
        skipped: prepared.skipped,
        // Customers and sources are not part of this build yet. Say so rather than look complete.
        notes: { customers: 'not included', sources: 'not included' },
      };
    }
    if (out.reason === 'waterHasNoDirection') {
      throw new UnprocessableEntityException(
        'Water pipes have no trusted flow direction, so up and downstream are not offered. Use Connected or Shut off.',
      );
    }
    if (out.reason === 'noPipeNearby') throw new NotFoundException('There is no pipe near that spot.');
    throw new NotFoundException('That pipe is not in this network.');
  }

  async check(user: AuthUser, id: string) {
    const { prepared, data } = await this.built(user, id);
    const out = runCheck(prepared, { dismissed: data.dismissed });
    return { ...out, kind: data.kind, dismissedCount: data.dismissed.length };
  }

  /** "Connect them": a virtual join, stored beside the data. The pipes are never edited. */
  async addLink(user: AuthUser, id: string, input: LinkInput): Promise<StoredLink> {
    const { prepared } = await this.built(user, id, 'edit');
    const endPoint = (pipeId: string, end: 0 | 1) => {
      const pts = prepared.pipePoints(pipeId);
      if (!pts || pts.length < 2) throw new UnprocessableEntityException('That pipe is not in this network.');
      return end === 0 ? (pts[0] as { x: number; y: number }) : (pts[pts.length - 1] as { x: number; y: number });
    };
    if (input.from.pipeId === input.to.pipeId) {
      throw new UnprocessableEntityException('A join needs two different pipes.');
    }
    const fromAt = prepared.toLonLat(endPoint(input.from.pipeId, input.from.end));
    let to: StoredLink['to'];
    if ('end' in input.to) {
      to = { pipeId: input.to.pipeId, end: input.to.end, at: prepared.toLonLat(endPoint(input.to.pipeId, input.to.end)) };
    } else {
      const pts = prepared.pipePoints(input.to.pipeId);
      if (!pts || pts.length < 2) throw new UnprocessableEntityException('That pipe is not in this network.');
      const cut = slicePolyline(pts, 0, input.to.position);
      const last = cut[cut.length - 1];
      if (!last) throw new UnprocessableEntityException('That position is not on the pipe.');
      to = { pipeId: input.to.pipeId, position: input.to.position, at: prepared.toLonLat(last) };
    }
    const link: StoredLink = {
      id: randomUUID(),
      from: { pipeId: input.from.pipeId, end: input.from.end, at: fromAt },
      to,
      createdAt: new Date().toISOString(),
      createdBy: user.id,
    };
    await this.saveData(user, id, (data) => {
      if (data.links.length >= 5000) throw new BadRequestException('This network has as many joins as one network can hold.');
      return { ...data, links: [...data.links, link] };
    });
    return link;
  }

  async removeLink(user: AuthUser, id: string, linkId: string): Promise<void> {
    await this.saveData(user, id, (data) => {
      if (!data.links.some((l) => l.id === linkId)) throw new NotFoundException('That join is not in this network.');
      return { ...data, links: data.links.filter((l) => l.id !== linkId) };
    });
  }

  /** Dismiss a finding ("this dead end is real"), or bring it back. */
  async setDismissed(user: AuthUser, id: string, key: string, dismissed: boolean): Promise<void> {
    if (!/^[a-zA-Z]+:[\w:#.-]{1,280}$/.test(key)) throw new BadRequestException('That is not a finding key.');
    await this.saveData(user, id, (data) => {
      const has = data.dismissed.includes(key);
      if (dismissed === has) return data;
      return { ...data, dismissed: dismissed ? [...data.dismissed, key] : data.dismissed.filter((k) => k !== key) };
    });
  }

  /**
   * Read-change-write of the item's data with the item's own update, so edit permission, the row lock and
   * the snapshot all apply. `expectedUpdatedAt` makes a concurrent change a 409 that is retried on fresh data.
   */
  private async saveData(user: AuthUser, id: string, change: (data: NetworkData) => NetworkData): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      const item = await this.networkItem(user, id, 'edit');
      const current = parseNetworkData(item.data);
      const next = change(current);
      if (next === current) return;
      try {
        await this.items.update(user, id, {
          data: next as unknown as Parameters<ItemsService['update']>[2]['data'],
          expectedUpdatedAt: item.updatedAt.toISOString(),
        });
        return;
      } catch (err) {
        if (!(err instanceof ConflictException) || attempt >= SAVE_ATTEMPTS) throw err;
      }
    }
  }
}
