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
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  exportEpanet,
  prepare,
  runCheck,
  runTrace,
  slicePolyline,
} from '@gratis-gis/network-trace';
import type { GeoFeature, Prepared, TraceRequest } from '@gratis-gis/network-trace';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { currentTenant, tenantOrgId } from '../common/tenant-context.js';
import { resolveV3LayerAccess } from '../data-layer/layer-access.js';
import { DataLayerTablesService } from '../data-layer/tables.service.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { parseNetworkData } from './network-data.js';
import type { NetworkData, NetworkLayerRef, StoredLink } from './network-data.js';

/** Most features read from one layer. A bigger network needs the stored graph of a later release. */
export const MAX_NETWORK_FEATURES = 400_000;
const PAGE = 5000;
const MAX_CONCURRENT_STREAMS = 4;
/**
 * What the cache may hold, counted in pipes + valves + structures across every network. A build is a
 * few hundred bytes a feature, so this keeps the cache to a few hundred MB however many networks exist.
 * A single network larger than this is built for its request and not kept.
 */
export const CACHE_FEATURE_BUDGET = 1_500_000;
/** Builds running at once, across all networks and orgs. The next caller is told to try again. */
export const MAX_CONCURRENT_BUILDS = 4;
/** Builds running at once for one org, so a busy org cannot use up the places of the others. */
export const MAX_CONCURRENT_BUILDS_PER_ORG = 1;
const SAVE_ATTEMPTS = 4;

interface Built {
  stamp: string;
  data: NetworkData;
  prepared: Prepared;
  /** Pipes + valves + structures held, for the cache budget. */
  weight: number;
  /** What the people reading a trace call each pipe and valve, when the network names a label field. */
  labels: { pipes: Map<string, string>; valves: Map<string, string> };
}

/** Feature id to its label, for the features that have one. */
function labelMap(features: readonly GeoFeature[], field: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!field) return out;
  for (const f of features) {
    const v = f.properties?.[field];
    if ((typeof v === 'string' && v.trim() !== '') || typeof v === 'number')
      out.set(f.id, String(v).trim().slice(0, 80));
  }
  return out;
}

/** A pipe part's id is `feature#n` for the second part of a multi-part line; its label is the feature's. */
const featureIdOf = (pipeId: string): string => pipeId.replace(/#\d+$/, '');

/** The labels for just the ids an answer mentions, so a response stays small. */
function labelsFor(built: Built, pipeIds: Iterable<string>, valveIds: Iterable<string>) {
  const pipes: Record<string, string> = {};
  const valves: Record<string, string> = {};
  for (const id of pipeIds) {
    const l = built.labels.pipes.get(featureIdOf(id));
    if (l !== undefined) pipes[id] = l;
  }
  for (const id of valveIds) {
    const l = built.labels.valves.get(id);
    if (l !== undefined) valves[id] = l;
  }
  return { pipes, valves };
}

export interface LinkInput {
  from: { pipeId: string; end: 0 | 1 };
  to: { pipeId: string; end: 0 | 1 } | { pipeId: string; position: number };
}

/**
 * One line of a phone package. JSON leaves U+2028, U+2029 and U+0085 raw inside strings, and some readers
 * (Swift's line splitting among them) treat those as line breaks, so they are written as escapes. The
 * answer parses to the same value.
 */
export function packageLine(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u2028\u2029\u0085]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}

@Injectable()
export class NetworkService {
  /** Keyed by org and network, so a build made for one org is never served to another. */
  private readonly cache = new Map<string, Built>();
  private cacheWeight = 0;
  /** Instance fields so a spec can shrink them. */
  protected cacheBudget = CACHE_FEATURE_BUDGET;
  protected maxBuilds = MAX_CONCURRENT_BUILDS;
  protected maxBuildsPerOrg = MAX_CONCURRENT_BUILDS_PER_ORG;
  private readonly buildsByOrg = new Map<string, number>();
  /** Builds in flight, by the same key plus stamp: a second caller awaits the first. */
  private readonly building = new Map<string, Promise<Built>>();
  private activeBuilds = 0;
  /** Phone downloads read one page at a time, so they get their own slots and never starve a build. */
  protected maxStreams = MAX_CONCURRENT_STREAMS;
  private activeStreams = 0;

  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly features: DataLayerFeaturesService,
    private readonly tables: DataLayerTablesService,
  ) {}

  /** The network item, readable by the caller, and its settings. */
  private async networkItem(user: AuthUser, id: string, mode: 'read' | 'edit') {
    const item = await this.items.get(user, id);
    if (item.type !== 'network') throw new NotFoundException('Network not found.');
    // Links are stored in the network item's own data, and saving that needs the right to configure the item.
    if (mode === 'edit' && !this.sharing.canConfigure(user, item, item.shares)) {
      throw new ForbiddenException('You can view this network but not change it.');
    }
    return item;
  }

  /**
   * The built network. The caller must be able to read every layer in full: a person who sees only part
   * of a layer (an area or own-rows limit) would get a trace that looks complete and is not.
   */
  private async checkedAccess(
    user: AuthUser,
    id: string,
    mode: 'read' | 'edit',
  ): Promise<{ item: { updatedAt: Date }; data: NetworkData; versions: number[] }> {
    const item = await this.networkItem(user, id, mode);
    const data = parseNetworkData(item.data);
    const refs: { label: string; ref: NetworkLayerRef }[] = [
      { label: 'pipes', ref: data.pipes },
      ...(data.valves ? [{ label: 'valves', ref: data.valves }] : []),
      ...(data.structures ? [{ label: 'structures', ref: data.structures }] : []),
      ...(data.customers ? [{ label: 'customers', ref: data.customers }] : []),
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
          throw new ForbiddenException(
            `You do not have access to the ${label} layer of this network.`,
          );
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
    return { item, data, versions };
  }

  private async built(user: AuthUser, id: string, mode: 'read' | 'edit' = 'read'): Promise<Built> {
    const { item, data, versions } = await this.checkedAccess(user, id, mode);
    // The last part names the shape of the package, so a phone's saved copy is replaced when the header gains a field.
    const stamp = `${item.updatedAt.toISOString()}|${versions.join(',')}|p2`;
    const key = `${tenantOrgId(currentTenant()) ?? user.orgId}:${id}`;
    const hit = this.cache.get(key);
    if (hit && hit.stamp === stamp) {
      // Most recently used goes last.
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    // One build per network and version: ten traces on a cold network wait for the same one.
    const flightKey = `${key}|${stamp}`;
    const running = this.building.get(flightKey);
    if (running) return running;
    const orgKey = tenantOrgId(currentTenant()) ?? user.orgId;
    if (this.activeBuilds >= this.maxBuilds || (this.buildsByOrg.get(orgKey) ?? 0) >= this.maxBuildsPerOrg) {
      throw new ServiceUnavailableException(
        'The network is being prepared. Try again in a moment.',
      );
    }
    this.activeBuilds += 1;
    this.buildsByOrg.set(orgKey, (this.buildsByOrg.get(orgKey) ?? 0) + 1);
    const flight = this.build(key, stamp, data).finally(() => {
      this.activeBuilds -= 1;
      const left = (this.buildsByOrg.get(orgKey) ?? 1) - 1;
      if (left > 0) this.buildsByOrg.set(orgKey, left);
      else this.buildsByOrg.delete(orgKey);
      this.building.delete(flightKey);
    });
    this.building.set(flightKey, flight);
    return flight;
  }

  private async build(key: string, stamp: string, data: NetworkData): Promise<Built> {
    const pipeAttributes = [data.diameterField, data.roughnessField, data.pipeLabelField].filter(
      (f): f is string => f !== undefined,
    );
    const pipeFeatures = await this.readAll(data.pipes, 'pipes', [
      data.reversedField,
      data.pipeLabelField,
      ...pipeAttributes,
    ]);
    const valveFeatures = data.valves
      ? await this.readAll(data.valves, 'valves', [data.valveClosedField, data.valveLabelField])
      : [];
    const labels = {
      pipes: labelMap(pipeFeatures, data.pipeLabelField),
      valves: labelMap(valveFeatures, data.valveLabelField),
    };
    const structureFeatures = data.structures
      ? await this.readAll(data.structures, 'structures')
      : [];
    const customerFeatures = data.customers
      ? await this.readAll(data.customers, 'customers', [data.customerLabelField, ...(data.customerSumFields ?? [])])
      : null;
    const prepared = prepare(
      {
        kind: data.kind,
        customerLabelField: data.customerLabelField,
        ...(data.customerSumFields ? { customerSumFields: data.customerSumFields } : {}),
        ...(data.tolerance !== undefined ? { tolerance: data.tolerance } : {}),
        valveClosedField: data.valveClosedField,
        reversedField: data.reversedField,
        pipeAttributes,
        links: data.links,
      },
      pipeFeatures,
      valveFeatures,
      structureFeatures,
      customerFeatures,
    );
    const built: Built = {
      stamp,
      data,
      prepared,
      weight: pipeFeatures.length + valveFeatures.length + structureFeatures.length + (customerFeatures?.length ?? 0),
      labels,
    };
    this.remember(key, built);
    return built;
  }

  /** Keep a build when it fits the budget, dropping the least recently used to make room. */
  private remember(key: string, built: Built): void {
    const old = this.cache.get(key);
    if (old) {
      this.cacheWeight -= old.weight;
      this.cache.delete(key);
    }
    if (built.weight > this.cacheBudget) return;
    this.cache.set(key, built);
    this.cacheWeight += built.weight;
    for (const [k, v] of this.cache) {
      if (this.cacheWeight <= this.cacheBudget || k === key) break;
      this.cache.delete(k);
      this.cacheWeight -= v.weight;
    }
  }

  /** Geometry and the few setting fields this layer is asked about: nothing else is kept in memory. */
  private async readAll(
    ref: NetworkLayerRef,
    label: string,
    keepFields: (string | undefined)[] = [],
  ): Promise<GeoFeature[]> {
    const keep = keepFields.filter((f): f is string => f !== undefined);
    const out: GeoFeature[] = [];
    for await (const batch of this.features.iterateFeatures(ref.itemId, ref.layerKey, {}, PAGE)) {
      for (const f of batch) {
        const properties: Record<string, unknown> = {};
        for (const name of keep) {
          const v = f.properties?.[name];
          if (v !== undefined) properties[name] = v;
        }
        out.push({ id: f.id, geometry: f.geometry, properties });
      }
      if (out.length > MAX_NETWORK_FEATURES) {
        throw new PayloadTooLargeException(
          `The ${label} layer has more features than one network can hold today.`,
        );
      }
    }
    return out;
  }

  /**
   * The network's data for a phone, as lines of JSON (one header, then pages of features per layer, then
   * an end line), so nothing larger than one page is ever held in memory. Same access rules as a trace.
   * A network over `max` features stops with a `tooLarge` line instead of an end line, so a phone never
   * downloads more than its own cap. The build slot is held until the stream is finished or released.
   */
  async phoneStream(user: AuthUser, id: string, max: number, ifNoneMatch?: string) {
    const { item, data, versions } = await this.checkedAccess(user, id, 'read');
    const stamp = `${item.updatedAt.toISOString()}|${versions.join(',')}`;
    const etag = `"${Buffer.from(stamp).toString('base64url')}"`;
    if (etagMatches(ifNoneMatch, etag)) return { notModified: true as const, etag };
    if (this.activeStreams >= this.maxStreams) {
      throw new ServiceUnavailableException(
        'The network is being prepared. Try again in a moment.',
      );
    }
    this.activeStreams += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.activeStreams -= 1;
    };
    return {
      notModified: false as const,
      etag,
      lines: this.phoneLines(stamp, data, max, release),
      release,
    };
  }

  private async *phoneLines(
    stamp: string,
    data: NetworkData,
    max: number,
    release: () => void,
  ): AsyncGenerator<string> {
    try {
      // Counts first, so a network that is too big for the phone is refused before any feature is read.
      // A count that fails reads as 0 and only means this early refusal is skipped; the stream still stops at `max`.
      const counts: Record<string, number> = {};
      for (const [layer, ref] of [
        ['pipes', data.pipes],
        ['valves', data.valves],
        ['structures', data.structures],
      ] as const) {
        if (ref) counts[layer] = await this.tables.countLiveEntities(ref.itemId, ref.layerKey);
      }
      const expected = Object.values(counts).reduce((a, b) => a + b, 0);
      yield packageLine({
        header: {
          stamp,
          counts,
          config: {
            kind: data.kind,
            ...(data.tolerance !== undefined ? { tolerance: data.tolerance } : {}),
            ...(data.valveClosedField ? { valveClosedField: data.valveClosedField } : {}),
            ...(data.reversedField ? { reversedField: data.reversedField } : {}),
            links: data.links.map(({ createdAt: _a, createdBy: _b, ...rest }) => rest),
          },
          labelFields: {
            ...(data.pipeLabelField ? { pipes: data.pipeLabelField } : {}),
            ...(data.valveLabelField ? { valves: data.valveLabelField } : {}),
          },
          // Where a valve lives, so a phone can open a valve's record from a trace.
          ...(data.valves ? { valvesLayer: { itemId: data.valves.itemId, layerKey: data.valves.layerKey } } : {}),
          dismissed: data.dismissed,
        },
      });
      if (expected > max) {
        yield packageLine({ tooLarge: { limit: max } });
        return;
      }
      let total = 0;
      const layers: {
        layer: string;
        ref: NetworkLayerRef | undefined;
        keep: (string | undefined)[];
      }[] = [
        { layer: 'pipes', ref: data.pipes, keep: [data.reversedField, data.pipeLabelField] },
        { layer: 'valves', ref: data.valves, keep: [data.valveClosedField, data.valveLabelField] },
        { layer: 'structures', ref: data.structures, keep: [] },
      ];
      for (const { layer, ref, keep } of layers) {
        if (!ref) continue;
        for await (const page of this.pages(ref, keep)) {
          total += page.length;
          if (total > max) {
            yield packageLine({ tooLarge: { limit: max } });
            return;
          }
          yield packageLine({ layer, features: page });
        }
      }
      yield packageLine({ end: { features: total } });
    } finally {
      release();
    }
  }

  /** One page of geometry and the named fields at a time. */
  private async *pages(
    ref: NetworkLayerRef,
    keepFields: (string | undefined)[],
  ): AsyncGenerator<GeoFeature[]> {
    const keep = keepFields.filter((f): f is string => f !== undefined);
    let seen = 0;
    for await (const batch of this.features.iterateFeatures(ref.itemId, ref.layerKey, {}, PAGE)) {
      const out: GeoFeature[] = [];
      for (const f of batch) {
        const properties: Record<string, unknown> = {};
        for (const name of keep) {
          const v = f.properties?.[name];
          if (v !== undefined) properties[name] = v;
        }
        out.push({ id: f.id, geometry: f.geometry, properties });
      }
      seen += out.length;
      if (seen > MAX_NETWORK_FEATURES)
        throw new PayloadTooLargeException(
          'This layer has more features than one network can hold today.',
        );
      yield out;
    }
  }

  async trace(user: AuthUser, id: string, req: TraceRequest) {
    const built = await this.built(user, id);
    const { prepared } = built;
    const out = runTrace(prepared, req);
    if (out.ok) {
      const r = out.result;
      const valveIds = [
        ...r.valvesToClose,
        ...r.alreadyClosed,
        ...r.widenedAcross,
        ...r.endOfLine,
      ].map((v) => v.id);
      for (const w of r.warnings) valveIds.push(w.valveId);
      return {
        ...r,
        labels: labelsFor(built, [r.start.pipeId], valveIds),
        skipped: prepared.skipped,
        // Customers and sources are not part of this build yet. Say so rather than look complete.
        notes: { customers: built.data.customers ? 'included' : 'not included', sources: 'not included' },
      };
    }
    if (out.reason === 'waterHasNoDirection') {
      throw new UnprocessableEntityException(
        'Water pipes have no trusted flow direction, so up and downstream are not offered. Use Connected or Shut off.',
      );
    }
    if (out.reason === 'noPipeNearby')
      throw new NotFoundException('There is no pipe near that spot.');
    throw new NotFoundException('That pipe is not in this network.');
  }

  /** The network as an EPANET input file. Water only: EPANET does not model sewers. */
  async exportEpanet(user: AuthUser, id: string) {
    const { prepared, data } = await this.built(user, id);
    const out = exportEpanet(prepared, {
      diameterField: data.diameterField,
      ...(data.diameterUnit ? { diameterUnit: data.diameterUnit } : {}),
      roughnessField: data.roughnessField,
      labelField: data.pipeLabelField,
    });
    if (!out) {
      throw new UnprocessableEntityException(
        'EPANET models water pipes only. Sewer and storm networks cannot be exported to it.',
      );
    }
    return out;
  }

  async check(user: AuthUser, id: string) {
    const built = await this.built(user, id);
    const { prepared, data } = built;
    const out = runCheck(prepared, { dismissed: data.dismissed });
    const pipeIds = new Set<string>();
    const valveIds = new Set<string>();
    for (const f of out.findings) {
      if ('pipeId' in f) pipeIds.add(f.pipeId);
      if ('otherPipeId' in f) pipeIds.add(f.otherPipeId);
      if ('nearestPipeId' in f && f.nearestPipeId) pipeIds.add(f.nearestPipeId);
      if ('valveId' in f) valveIds.add(f.valveId);
    }
    return {
      ...out,
      kind: data.kind,
      dismissedCount: data.dismissed.length,
      labels: labelsFor(built, pipeIds, valveIds),
    };
  }

  /** "Connect them": a virtual join, stored beside the data. The pipes are never edited. */
  async addLink(user: AuthUser, id: string, input: LinkInput): Promise<StoredLink> {
    const { prepared } = await this.built(user, id, 'edit');
    const endPoint = (pipeId: string, end: 0 | 1) => {
      const pts = prepared.pipePoints(pipeId);
      if (!pts || pts.length < 2)
        throw new UnprocessableEntityException('That pipe is not in this network.');
      return end === 0
        ? (pts[0] as { x: number; y: number })
        : (pts[pts.length - 1] as { x: number; y: number });
    };
    if (input.from.pipeId === input.to.pipeId) {
      throw new UnprocessableEntityException('A join needs two different pipes.');
    }
    const fromAt = prepared.toLonLat(endPoint(input.from.pipeId, input.from.end));
    let to: StoredLink['to'];
    if ('end' in input.to) {
      to = {
        pipeId: input.to.pipeId,
        end: input.to.end,
        at: prepared.toLonLat(endPoint(input.to.pipeId, input.to.end)),
      };
    } else {
      const pts = prepared.pipePoints(input.to.pipeId);
      if (!pts || pts.length < 2)
        throw new UnprocessableEntityException('That pipe is not in this network.');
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
      if (data.links.length >= 5000)
        throw new BadRequestException('This network has as many joins as one network can hold.');
      return { ...data, links: [...data.links, link] };
    });
    return link;
  }

  async removeLink(user: AuthUser, id: string, linkId: string): Promise<void> {
    await this.saveData(user, id, (data) => {
      if (!data.links.some((l) => l.id === linkId))
        throw new NotFoundException('That join is not in this network.');
      return { ...data, links: data.links.filter((l) => l.id !== linkId) };
    });
  }

  /** Dismiss a finding ("this dead end is real"), or bring it back. */
  async setDismissed(user: AuthUser, id: string, key: string, dismissed: boolean): Promise<void> {
    if (!/^[a-zA-Z]+:[\w:#.-]{1,280}$/.test(key))
      throw new BadRequestException('That is not a finding key.');
    await this.saveData(user, id, (data) => {
      const has = data.dismissed.includes(key);
      if (dismissed === has) return data;
      return {
        ...data,
        dismissed: dismissed ? [...data.dismissed, key] : data.dismissed.filter((k) => k !== key),
      };
    });
  }

  /**
   * Read-change-write of the item's data with the item's own update, so edit permission, the row lock and
   * the snapshot all apply. `expectedUpdatedAt` makes a concurrent change a 409 that is retried on fresh data.
   */
  private async saveData(
    user: AuthUser,
    id: string,
    change: (data: NetworkData) => NetworkData,
  ): Promise<void> {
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

/**
 * Whether a request's If-None-Match names this ETag. A proxy that compresses the answer may have made the ETag weak
 * (W/ prefix) or added a coding suffix inside the quotes (for example "abc-gzip"), and a phone sends back whatever it
 * was given, so those are ignored when comparing. The header may also list several tags.
 */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const bare = (t: string) =>
    t
      .trim()
      .replace(/^W\//, '')
      .replace(/-(gzip|zstd|br|deflate)"$/, '"');
  const want = bare(etag);
  return header.split(',').some((t) => bare(t) === want);
}
