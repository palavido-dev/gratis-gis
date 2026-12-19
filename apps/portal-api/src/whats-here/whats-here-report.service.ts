// SPDX-License-Identifier: AGPL-3.0-or-later
import { tableHiddenByAreaLimit } from '../data-layer/layer-access.js';
import { HttpException, Injectable, NotFoundException } from '@nestjs/common';
import type { FeatureField } from '@gratis-gis/shared-types';
import type { ItemShare } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AreaOfInterestService } from '../area-of-interest/area-of-interest.service.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import type { AggregateOp } from '../engine/data-layer.js';
import { TileCacheAbortedError, TileCacheOverloadError } from '../engine/tile-cache.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { publicTierGeoLimit, PUBLIC_TIER_SELECT } from '../public/public-geo-limit.js';
import { ReportsService } from '../reports/reports.service.js';
import { reencodeReportMapImage } from './map-image.js';
import { renderWhatsHereReport, type ReportLayer, type ReportRow } from './report-html.js';
import { parseBatchRequest, type BatchEntry } from './batch-request.js';
import { parseReportRequest, type ReportLayerRequest, type ReportRequest } from './report-request.js';

/** Breakdown rows per layer, the same cap the panel shows. */
const BREAKDOWN_LIMIT = 50;
/** The engine's per request aggregate limit (AGG_MAX_AGGS). */
const AGG_BATCH = 8;
/** Layers read at once while building one report. */
const REPORT_CONCURRENCY = 4;

/** One entry of a combined aggregate answer: the same groups the single
 *  layer route returns, or why this layer could not be read. */
export type BatchResult =
  | {
      ok: true;
      groups: Array<{ key: Record<string, string | null>; values: Record<string, number | null> }>;
      truncated: boolean;
    }
  | { ok: false; status: number; message: string };

interface V3Layer {
  id: string;
  geometryType?: string | null;
  editingPolicy?: 'all-rows' | 'own-rows-only';
  fields?: FeatureField[];
}

/** What one layer may be read as, for the signed-in or anonymous caller. */
interface LayerAccess {
  /** The organization that owns the layer, for the anonymous render's share. */
  orgId?: string;
  layer: V3Layer;
  geoLimit: unknown;
  ownRowsOnly?: { userId: string };
  /** Reads a pick list the way this caller may. */
  readPickList: (id: string) => Promise<unknown>;
}

/**
 * The What's Here PDF (#796).
 *
 * The client says what to report on; this reads every number again
 * under the caller's own access, exactly as the panel's aggregate
 * reads did (share geo limits and own-rows scope for a signed-in
 * caller, the public tier clip for an anonymous one on a public app).
 * A layer the caller cannot read is named as unavailable rather than
 * dropped, so a report never looks complete when it is not.
 */
@Injectable()
export class WhatsHereReportService {
  constructor(
    private readonly areas: AreaOfInterestService,
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly v3: DataLayerFeaturesService,
    private readonly reports: ReportsService,
  ) {}

  async pdf(
    user: AuthUser | null,
    body: unknown,
    clientAddress?: string,
  ): Promise<{ pdf: Buffer; fileName: string }> {
    const req = parseReportRequest(body);
    // A signed-in caller's area is their org's. A signed-out caller's is
    // read once, as the org that saved it (which may not be the org of
    // the layers), and its shape is handed to the engine.
    const area = (await this.areas.resolve(req.areaId))!;
    const areaId = area.id;
    const squareMeters =
      area.squareMeters ??
      (
        await this.prisma.areaOfInterest.findFirst({
          where: { id: areaId },
          select: { squareMeters: true },
        })
      )?.squareMeters;
    if (squareMeters === undefined)
      throw new NotFoundException('This area has expired. Pick it again.');

    // A few at a time, in order: a screening map can have dozens of
    // layers, and the aggregate lane is shared with every dashboard on
    // the server, so not all of them at once either.
    const layers: ReportLayer[] = new Array(req.layers.length);
    // The organization of the first public layer read, to charge an
    // anonymous render to (see ReportsService.pdf).
    const seen: { orgId?: string } = {};
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < req.layers.length) {
        const i = next++;
        layers[i] = await this.screen(user, req.layers[i]!, areaId, area.geometry, seen);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(REPORT_CONCURRENCY, req.layers.length) }, worker),
    );
    if (req.bands && req.bandsTotal) await this.addBands(user, req, layers, seen);

    const mapImage = req.mapImage ? await reencodeReportMapImage(req.mapImage) : undefined;
    const title = req.title?.trim() || req.labels.title;
    const html = renderWhatsHereReport({
      title,
      generatedAt: new Date(),
      locale: req.locale,
      timeZone: req.timeZone,
      labels: req.labels,
      areaSquareMeters: squareMeters,
      distanceMeters: req.distanceMeters,
      picked: req.picked,
      areaUnit: req.areaUnit,
      lengthUnit: req.lengthUnit,
      layers,
      ...(req.place ? { place: req.place } : {}),
      ...(mapImage ? { mapImage } : {}),
    });
    const pdf = await this.reports.pdf(
      html,
      { size: req.paper, orientation: 'portrait' },
      {
        anonymous: user === null,
        ...(user === null && clientAddress ? { clientAddress } : {}),
        ...(user ? { orgId: user.orgId } : seen.orgId ? { orgId: seen.orgId } : {}),
      },
    );
    return { pdf, fileName: title };
  }

  /**
   * Travel-time bands (#1547): each layer that was found gets a row
   * per band and a total, read again on the server from the band areas
   * the panel registered, with the layer's added-up figures. A band whose area
   * has expired is left out; a band with no area is empty and reads 0.
   */
  private async addBands(
    user: AuthUser | null,
    req: ReportRequest,
    layers: ReportLayer[],
    seen: { orgId?: string },
  ): Promise<void> {
    const bands = req.bands!;
    const total = await this.areas.resolve(req.bandsTotal!.areaId);
    if (!total) return;
    const resolved = await Promise.all(
      bands.map(async (b) => ({ b, area: b.areaId ? await this.areas.resolve(b.areaId) : null })),
    );
    const targets = layers
      .map((layer, i) => ({ layer, req: req.layers[i]! }))
      .filter((x) => x.layer.total && x.layer.total.count > 0);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < targets.length) {
        const { layer, req: lr } = targets[next++]!;
        // Same figures as the layer's own row (added-up fields, their
        // labels and stats, inside-only counting), but no breakdown: a
        // band row is one line per time, as in the panel.
        const { breakdownField: _unused, ...plain } = lr;
        void _unused;
        const rows: Array<{ from: number; to: number; row: ReportRow }> = [];
        for (const { b, area } of resolved) {
          if (!b.areaId) {
            rows.push({ from: b.from, to: b.to, row: { value: null, count: 0, measure: null } });
            continue;
          }
          if (!area) continue;
          const s = await this.screen(user, plain, area.id, area.geometry, seen);
          if (!s.total) continue;
          rows.push({ from: b.from, to: b.to, row: s.total });
        }
        const t = await this.screen(user, plain, total.id, total.geometry, seen);
        if (!t.total) continue;
        layer.bands = { rows, total: t.total, totalMinutes: req.bandsTotal!.minutes };
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(REPORT_CONCURRENCY, targets.length) }, worker),
    );
  }

  private async screen(
    user: AuthUser | null,
    req: ReportLayerRequest,
    areaOfInterestId: string,
    areaGeometry: string | undefined,
    seen: { orgId?: string },
  ): Promise<ReportLayer> {
    let access: LayerAccess;
    try {
      access = user ? await this.signedIn(user, req) : await this.anonymous(req);
      if (!user && access.orgId && !seen.orgId) seen.orgId = access.orgId;
    } catch {
      // Not found, not shared, or not a data layer: all read the same
      // to the caller, and none of them stops the rest of the report.
      return { title: req.title, geometry: null };
    }
    const gt = access.layer.geometryType;
    const geometry = gt === 'point' || gt === 'line' || gt === 'polygon' ? gt : null;
    // A table has no shape to cut by the area.
    if (!geometry) return { title: req.title, geometry: null };
    const op: AggregateOp | null =
      geometry === 'polygon' ? 'area' : geometry === 'line' ? 'length' : null;
    const aggs: Array<{ op: AggregateOp; field?: string; weight?: string; as: string }> = [
      { op: 'count', as: 'count' },
    ];
    if (op) aggs.push({ op, as: 'measure' });
    // Only plain number fields still on the layer: a field may have
    // been removed or retyped since the panel was opened.
    const sumFields = (req.sumFields ?? [])
      .map((name) => access.layer.fields?.find((f) => f.name === name))
      .filter(
        (f): f is FeatureField =>
          !!f &&
          f.type === 'number' &&
          f.domain?.type !== 'coded-value' &&
          f.domain?.type !== 'coded-value-ref',
      );
    // One figure per field and chosen stat (#853), in a fixed order so
    // the heading list lines up with the values. An average also asks
    // how many features had a value, for "n of m".
    const byName = new Map((req.fields ?? []).map((f) => [f.name, f]));
    const known = new Set((access.layer.fields ?? []).map((f) => f.name));
    const figures: Array<{
      field: FeatureField;
      kind: 'total' | 'average' | 'min' | 'max';
      weight?: FeatureField;
    }> = [];
    for (const f of sumFields) {
      const set = byName.get(f.name);
      const kinds = set?.stats ?? ['total'];
      const weight =
        set?.weightBy && known.has(set.weightBy)
          ? access.layer.fields?.find((x) => x.name === set.weightBy && x.type === 'number')
          : undefined;
      for (const kind of kinds) {
        figures.push({ field: f, kind, ...(kind === 'average' && weight ? { weight } : {}) });
      }
    }
    // Count only the part inside (#862): polygons only, amounts scaled
    // by the share of each polygon inside, and rates averaged by the
    // area inside. Points and lines are unaffected.
    const inside = req.countPart === 'inside' && geometry === 'polygon';
    if (inside) aggs.push({ op: 'areaWhole', as: 'areaWhole' });
    figures.forEach((g, i) => {
      const isAmount = byName.get(g.field.name)?.amount === true;
      const spec =
        g.kind === 'total' && inside && isAmount
          ? { op: 'sumInside' as const, field: g.field.name }
          : g.kind === 'average' && inside && !isAmount && !g.weight
            ? { op: 'avgInside' as const, field: g.field.name }
            : g.kind === 'total'
              ? { op: 'sum' as const, field: g.field.name }
              : g.kind === 'min'
                ? { op: 'min' as const, field: g.field.name }
                : g.kind === 'max'
                  ? { op: 'max' as const, field: g.field.name }
                  : g.weight
                    ? { op: 'wavg' as const, field: g.field.name, weight: g.weight.name }
                    : { op: 'avg' as const, field: g.field.name };
      aggs.push({ ...spec, as: `fig_${i}` });
      if (g.kind === 'average') {
        aggs.push({
          op: 'countValues',
          field: g.field.name,
          ...(g.weight ? { weight: g.weight.name } : {}),
          as: `n_${i}`,
        });
      }
    });
    const base = {
      aggs,
      areaOfInterestId,
      ...(areaGeometry !== undefined ? { areaOfInterestGeometry: areaGeometry } : {}),
      ...(access.geoLimit ? { geoLimit: access.geoLimit } : {}),
      ...(access.ownRowsOnly ? { ownRowsOnly: access.ownRowsOnly } : {}),
    };
    const toRow = (values: Record<string, number | null>, value: string | null): ReportRow => ({
      value,
      count: values.count ?? 0,
      measure: op ? (values.measure ?? 0) : null,
      ...(figures.length > 0
        ? {
            sums: figures.map((_, i) => values[`fig_${i}`] ?? null),
            counts: figures.map((g, i) => (g.kind === 'average' ? (values[`n_${i}`] ?? 0) : null)),
          }
        : {}),
    });

    const whole = await this.aggregateBatched(req, base);
    const out: ReportLayer = {
      title: req.title,
      geometry,
      total: toRow(whole.groups[0]?.values ?? {}, null),
      ...(inside
        ? {
            part: 'inside' as const,
            ...(whole.groups[0]?.values.areaWhole
              ? {
                  insideShare: Math.min(
                    1,
                    (whole.groups[0].values.measure ?? 0) / whole.groups[0].values.areaWhole,
                  ),
                }
              : {}),
          }
        : {}),
      ...(figures.length > 0
        ? {
            sumLabels: figures.map(
              (g) =>
                byName.get(g.field.name)?.label?.trim() || g.field.label?.trim() || g.field.name,
            ),
            sumFormats: figures.map((g) => byName.get(g.field.name)?.format),
            sumKinds: figures.map((g) => g.kind),
            sumWeights: figures.map((g) => g.weight?.label?.trim() || g.weight?.name),
          }
        : {}),
    };

    const wanted = (req.breakdownField ?? '').split(',').filter(Boolean).slice(0, 2);
    const fieldsFound = wanted
      .map((n) => access.layer.fields?.find((f) => f.name === n))
      .filter((f): f is FeatureField => f !== undefined);
    // A field that is not on the layer is left out rather than refused:
    // the layer may have changed since the panel was opened.
    if (fieldsFound.length > 0 && out.total!.count > 0) {
      const grouped = await this.aggregateBatched(req, {
        ...base,
        groupBy: fieldsFound.map((f) => f.name),
        limit: BREAKDOWN_LIMIT,
      });
      const labelMaps = await Promise.all(fieldsFound.map((f) => this.labelsFor(f, access)));
      out.breakdown = {
        fieldLabel: fieldsFound.map((f) => f.label?.trim() || f.name).join(' / '),
        truncated: grouped.truncated,
        rows: grouped.groups
          .map((g) => {
            const parts = fieldsFound.map((f, i) => {
              const code = g.key[f.name] ?? null;
              return code === null ? null : (labelMaps[i]!.get(code) ?? code);
            });
            const label = parts.every((p) => p === null) ? null : parts.map((p) => p ?? '').join(' · ');
            return toRow(g.values, label);
          })
          // Largest share first, as in the panel.
          .sort((a, b) => (b.measure ?? b.count) - (a.measure ?? a.count)),
      };
    }
    return out;
  }

  /**
   * One aggregate call per AGG_BATCH figures. The engine takes at most
   * eight per request, and a few fully configured fields (all four
   * statistics and a count) exceed that, so the list is cut into
   * batches that each start with `count` and the results are joined on
   * the group key. The engine's limit stays as it is.
   */
  private async aggregateBatched(
    req: ReportLayerRequest,
    base: Parameters<DataLayerFeaturesService['aggregateFeatures']>[2],
  ) {
    const [lead, ...rest] = base.aggs;
    const batches: Array<typeof base.aggs> = [];
    for (let i = 0; i < Math.max(rest.length, 1); i += AGG_BATCH - 1) {
      batches.push([lead!, ...rest.slice(i, i + AGG_BATCH - 1)]);
    }
    const results = await Promise.all(
      batches.map((aggs) => this.v3.aggregateFeatures(req.itemId, req.layerKey, { ...base, aggs })),
    );
    const [first, ...others] = results;
    for (const other of others) {
      const by = new Map(other.groups.map((g) => [JSON.stringify(g.key), g.values]));
      for (const g of first!.groups) {
        Object.assign(g.values, by.get(JSON.stringify(g.key)) ?? {});
      }
    }
    return first!;
  }

  /**
   * Every per-layer aggregate the panel needs for one area, in one
   * request. Each entry is read under the caller's own access exactly
   * as the single layer route does (share geo limits and own-rows scope
   * when signed in, the public tier clip when anonymous), so a layer
   * the caller cannot read comes back as a failed entry rather than as
   * numbers, and never stops the others.
   */
  async aggregateBatch(
    user: AuthUser | null,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<{ results: BatchResult[] }> {
    const req = parseBatchRequest(body);
    const area = await this.areas.resolve(req.areaId);
    if (!area) throw new NotFoundException('This area has expired. Pick it again.');
    const results: BatchResult[] = new Array(req.entries.length);
    // One access lookup per layer for the whole call: a layer appears up
    // to eight times (figure chunks and a breakdown), and each entry of
    // it should read under the same scope snapshot.
    const access = new Map<string, Promise<LayerAccess>>();
    // The aggregate lane is shared with every dashboard. When the
    // client hangs up, or the lane is full, stop taking entries rather
    // than keep feeding it (and rather than mark each layer unreadable).
    let stop: Error | null = null;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < req.entries.length && !stop && !signal?.aborted) {
        const i = next++;
        try {
          results[i] = await this.batchEntry(user, req.entries[i]!, area.id, area.geometry, access, signal);
        } catch (err) {
          if (err instanceof TileCacheOverloadError || err instanceof TileCacheAbortedError) {
            stop = stop ?? err;
            return;
          }
          throw err;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(REPORT_CONCURRENCY, req.entries.length) }, worker),
    );
    if (stop) throw stop;
    if (signal?.aborted) throw new TileCacheAbortedError();
    return { results };
  }

  private async batchEntry(
    user: AuthUser | null,
    e: BatchEntry,
    areaOfInterestId: string,
    areaGeometry: string | undefined,
    accessByLayer: Map<string, Promise<LayerAccess>>,
    signal: AbortSignal | undefined,
  ): Promise<BatchResult> {
    try {
      const key = `${e.itemId}|${e.layerKey}`;
      let pending = accessByLayer.get(key);
      if (!pending) {
        const req = { itemId: e.itemId, layerKey: e.layerKey } as ReportLayerRequest;
        pending = user ? this.signedIn(user, req) : this.anonymous(req);
        accessByLayer.set(key, pending);
      }
      const access = await pending;
      // Group and aggregate fields must name real fields on this layer,
      // the same rule the single layer route applies: a misspelled one
      // is a 400, not a silent zero.
      const known = new Set((access.layer.fields ?? []).map((f) => f.name));
      const named = [
        ...(e.groupBy ?? []),
        ...e.aggs.flatMap((a) => [a.field, a.weight]).filter((n): n is string => !!n),
      ];
      const bad = named.find((n) => !known.has(n));
      if (bad) return { ok: false, status: 400, message: `"${bad}" is not a field on this layer.` };
      const out = await this.v3.aggregateFeatures(e.itemId, e.layerKey, {
        aggs: e.aggs.map((a) => ({
          op: a.op,
          ...(a.field ? { field: a.field } : {}),
          ...(a.weight ? { weight: a.weight } : {}),
          as: a.as,
        })),
        ...(e.groupBy ? { groupBy: e.groupBy } : {}),
        ...(e.limit !== undefined ? { limit: e.limit } : {}),
        areaOfInterestId,
        ...(areaGeometry !== undefined ? { areaOfInterestGeometry: areaGeometry } : {}),
        ...(access.geoLimit ? { geoLimit: access.geoLimit } : {}),
        ...(access.ownRowsOnly ? { ownRowsOnly: access.ownRowsOnly } : {}),
        ...(signal ? { signal } : {}),
      });
      return { ok: true, groups: out.groups, truncated: out.truncated };
    } catch (err) {
      // Not a verdict on this layer: the caller stops the whole call.
      if (err instanceof TileCacheOverloadError || err instanceof TileCacheAbortedError) throw err;
      // Not found, not shared and not a data layer all read the same.
      if (err instanceof HttpException) {
        const status = err.getStatus();
        return { ok: false, status, message: status === 404 ? 'Not found.' : err.message };
      }
      return { ok: false, status: 500, message: 'This layer could not be read.' };
    }
  }

  /** The same read scope the signed-in aggregate route resolves. */
  private async signedIn(user: AuthUser, req: ReportLayerRequest): Promise<LayerAccess> {
    const item = await this.items.get(user, req.itemId);
    if (item.type !== 'data_layer') throw new NotFoundException();
    const layer = readLayer(item.data, req.layerKey);
    const shares = (item as typeof item & { shares?: ItemShare[] }).shares ?? [];
    const scope = await this.sharing.featureScopeFor(user, item, shares, {
      action: 'read',
      layerPolicy: layer.editingPolicy ?? 'all-rows',
    });
    if (tableHiddenByAreaLimit(layer.geometryType, scope.geoLimit)) throw new NotFoundException();
    return {
      layer,
      geoLimit: scope.geoLimit,
      ...(scope.rowScope === 'own' ? { ownRowsOnly: { userId: user.id } } : {}),
      readPickList: async (id) => (await this.items.get(user, id)).data,
    };
  }

  /** The same rule the public aggregate mirror applies. */
  private async anonymous(req: ReportLayerRequest): Promise<LayerAccess> {
    const item = await this.prisma.item.findFirst({
      where: { id: req.itemId, type: 'data_layer', access: 'public', deletedAt: null },
      select: { id: true, data: true, ...PUBLIC_TIER_SELECT },
    });
    if (!item) throw new NotFoundException();
    const layer = readLayer(item.data, req.layerKey);
    return {
      orgId: item.orgId,
      layer,
      geoLimit: await publicTierGeoLimit(this.prisma, item.publicGeoBoundaryId, item.orgId),
      readPickList: async (id) => {
        const pl = await this.prisma.item.findFirst({
          where: { id, access: 'public', deletedAt: null },
          select: { data: true },
        });
        if (!pl) throw new NotFoundException();
        return pl.data;
      },
    };
  }

  /** Code to label, so a breakdown reads like the form that wrote it. */
  private async labelsFor(field: FeatureField, access: LayerAccess): Promise<Map<string, string>> {
    const d = field.domain;
    if (d?.type === 'coded-value') return new Map(d.values.map((v) => [String(v.code), v.label]));
    if (d?.type === 'coded-value-ref') {
      try {
        const data = (await access.readPickList(d.pickListItemId)) as {
          entries?: Array<{ code?: unknown; label?: unknown }>;
        } | null;
        return new Map(
          (data?.entries ?? [])
            .filter((e) => typeof e.label === 'string')
            .map((e) => [String(e.code), e.label as string]),
        );
      } catch {
        // A pick list the caller cannot read leaves the codes.
      }
    }
    return new Map();
  }
}

function readLayer(data: unknown, layerKey: string): V3Layer {
  const d = data as { version?: number; layers?: V3Layer[] } | null;
  if (d?.version !== 3) throw new NotFoundException();
  const layer = d.layers?.find((l) => l.id === layerKey);
  if (!layer) throw new NotFoundException();
  return layer;
}
