// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Body, Controller, ForbiddenException, InternalServerErrorException, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { McpCreatable } from '../auth/mcp-decorators.js';
import { parseWhere } from '../data-layer/aggregate-params.js';
import { resolveV3LayerAccess } from '../data-layer/layer-access.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { OsmService } from '../osm/osm.service.js';
import { runOsmQuery } from '../osm/osm-query.run.js';
import { OsmSaveAsLayerService } from '../osm/save-as-layer.service.js';
import { AssistantCreateService, callerOf, type CreateKind } from './assistant-create.service.js';

/** Rows an assistant may put into one new layer in a single call. */
export const MAX_ASSISTANT_ROWS = 5000;

class OsmLayerDto {
  @IsString() @MaxLength(200) title!: string;
  @IsOptional() @IsString() @MaxLength(3500) description?: string;
  @IsObject() query!: Record<string, unknown>;
  @IsOptional() @IsUUID('loose') folderId?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsUUID('loose', { each: true }) shareWithGroups?: string[];
  @IsOptional() @IsBoolean() dryRun?: boolean;
  @IsOptional() @IsString() @MaxLength(100) requestId?: string;
}

class RowDto {
  @IsOptional() @IsObject() geometry?: Record<string, unknown> | null;
  @IsOptional() @IsObject() properties?: Record<string, unknown> | null;
}

class GeojsonLayerDto {
  @IsString() @MaxLength(200) title!: string;
  @IsOptional() @IsString() @MaxLength(3500) description?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MAX_ASSISTANT_ROWS) features!: RowDto[];
  @IsOptional() @IsUUID('loose') folderId?: string;
  /** Not allowed for a layer made of rows; refused, so the model is told why. */
  @IsOptional() @IsArray() shareWithGroups?: string[];
  @IsOptional() @IsBoolean() dryRun?: boolean;
  @IsOptional() @IsString() @MaxLength(100) requestId?: string;
}

class QueryLayerDto {
  @IsString() @MaxLength(200) title!: string;
  @IsOptional() @IsString() @MaxLength(3500) description?: string;
  @IsUUID('loose') itemId!: string;
  @IsString() @MaxLength(200) layerKey!: string;
  @IsOptional() @IsObject() where?: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(200) q?: string;
  @IsOptional() @IsArray() @ArrayMinSize(4) @ArrayMaxSize(4) bbox?: number[];
  @IsOptional() @IsInt() @Min(1) @Max(MAX_ASSISTANT_ROWS) limit?: number;
  @IsOptional() @IsUUID('loose') folderId?: string;
  @IsOptional() @IsArray() shareWithGroups?: string[];
  @IsOptional() @IsBoolean() dryRun?: boolean;
  @IsOptional() @IsString() @MaxLength(100) requestId?: string;
}

const SYSTEM_PROPERTY = /^_/;

/**
 * The create door: the only routes an assistant's create credential
 * reaches. Every handler here makes something NEW, owned by the person
 * the assistant acts for, private unless shared to a group they belong
 * to, stamped as assistant-made, counted against the runaway guards and
 * audited. Nothing here changes or deletes existing content, and no
 * handler takes an existing item as a write target (the one planned
 * exception, resuming a batch into an item this connection made while it
 * is still private and unshared, will live here with its own checks).
 *
 * Adding @McpCreatable() anywhere else is a security decision: the route
 * table test lists every handler that carries it.
 */
@ApiExcludeController()
@Controller('assistant-create')
export class AssistantCreateController {
  constructor(
    private readonly door: AssistantCreateService,
    private readonly osm: OsmService,
    private readonly save: OsmSaveAsLayerService,
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly features: DataLayerFeaturesService,
  ) {}

  /** Save an OpenStreetMap query as a new layer. */
  @McpCreatable()
  @Post('layers/osm')
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  async osmLayer(@CurrentUser() user: AuthUser, @Body() dto: OsmLayerDto) {
    const caller = callerOf(user);
    const groups = this.door.assertOwnGroups(user, dto.shareWithGroups);
    await this.door.assertOwnFolder(user, dto.folderId);
    const result = await runOsmQuery(this.osm, user, queryToRaw(dto.query));
    if (result.features.length === 0) {
      throw new BadRequestException(
        'The OSM query matched no features, so there is nothing to save. Widen the area or the presets.',
      );
    }
    if (dto.dryRun === true) {
      return {
        dryRun: true,
        wouldSave: result.features.length,
        truncated: result.truncated,
        title: dto.title,
        folderId: dto.folderId ?? null,
        sharedWith: groups,
        private: groups.length === 0,
      };
    }
    const reserved = await this.door.reserve(caller, dto.requestId);
    if (reserved.kind === 'repeat') return { itemId: reserved.itemId, repeated: true };
    const r = reserved.reservation;
    let saved;
    try {
      const credit = 'Data © OpenStreetMap contributors (ODbL).';
      const base = (dto.description ?? '').trim();
      saved = await this.save.saveOverlayAsLayer({
        user,
        title: dto.title,
        description: base ? `${base}\n\n${credit}` : credit,
        features: result.features,
      });
    } catch (err) {
      await this.door.release(user.orgId, r.eventId);
      await this.door.record(caller, 'failed', { kind: 'osm_layer' }, 'none');
      throw err;
    }
    await this.door.stamp(caller, r, saved.itemId);
    const placed = await this.door.place(caller, saved.itemId, { kind: 'osm_layer', folderId: dto.folderId, groupIds: groups });
    const warnings = [...placed.warnings];
    // Counts are the proof: what the query returned against what landed.
    if (saved.inserted !== result.features.length) {
      warnings.push(`The query returned ${result.features.length} features but ${saved.inserted} were stored.`);
    }
    await this.door.record(
      caller,
      'succeeded',
      { kind: 'osm_layer', rows: saved.inserted, shared: placed.sharedWith.length, batch: r.batchId },
      saved.itemId,
    );
    return {
      ...saved,
      truncated: result.truncated,
      received: result.features.length,
      folderId: placed.folderId,
      sharedWith: placed.sharedWith,
      private: placed.sharedWith.length === 0,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  /** Make a new layer from rows sent in the call (GeoJSON features). Never shared by an assistant. */
  @McpCreatable()
  @Post('layers/geojson')
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  async geojsonLayer(@CurrentUser() user: AuthUser, @Body() dto: GeojsonLayerDto) {
    const caller = callerOf(user);
    this.refuseGroups('geojson_layer', dto.shareWithGroups);
    await this.door.assertOwnFolder(user, dto.folderId);
    const rows = dto.features.map((f, i) => ({
      type: 'Feature' as const,
      id: String(i),
      geometry: (f.geometry ?? null) as never,
      properties: dropSystem(f.properties),
    }));
    return await this.makeRowsLayer(caller, user, 'geojson_layer', dto, rows, false);
  }

  /**
   * Copy the rows a filter selects from a layer the person can read into a
   * new layer of their own. The rows are read here, with the person's own
   * geo limit and own-rows scope, and never pass through the assistant.
   * Needs download permission on the source, since this keeps a copy.
   */
  @McpCreatable()
  @Post('layers/from-query')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async queryLayer(@CurrentUser() user: AuthUser, @Body() dto: QueryLayerDto) {
    const caller = callerOf(user);
    this.refuseGroups('query_layer', dto.shareWithGroups);
    await this.door.assertOwnFolder(user, dto.folderId);
    const access = await resolveV3LayerAccess(
      { items: this.items, sharing: this.sharing },
      user,
      dto.itemId,
      dto.layerKey,
      'read',
    );
    if (!this.sharing.canDownload(user, access.item, access.item.shares ?? [])) {
      throw new ForbiddenException(
        'This layer is shared with the person to view only, not to download, so a copy of its rows cannot be made.',
      );
    }
    const where = dto.where ? parseWhere(JSON.stringify(dto.where)) : undefined;
    const page = (await this.features.pageFeatures(dto.itemId, dto.layerKey, {
      limit: Math.min(dto.limit ?? MAX_ASSISTANT_ROWS, MAX_ASSISTANT_ROWS),
      geometry: 'full',
      ...(access.isTable ? { isTable: true } : {}),
      ...(access.geoLimit ? { geoLimit: access.geoLimit } : {}),
      ...(access.rowScope === 'own' ? { ownRowsOnly: { userId: user.id } } : {}),
      ...(where ? { where } : {}),
      ...(dto.q ? { q: dto.q } : {}),
      ...(dto.bbox && dto.bbox.length === 4 && dto.bbox.every((n) => Number.isFinite(n))
        ? { bbox: dto.bbox as [number, number, number, number] }
        : {}),
    })) as { features?: Array<{ geometry?: unknown; properties?: Record<string, unknown> }>; truncated?: boolean };
    const rows = (page.features ?? []).map((f, i) => ({
      type: 'Feature' as const,
      id: String(i),
      geometry: (f.geometry ?? null) as never,
      properties: dropSystem(f.properties),
    }));
    if (rows.length === 0) {
      throw new BadRequestException('The filter matched no rows the person can see, so there is nothing to copy.');
    }
    const source = access.item.title || 'a layer';
    const note = `Copied from "${plain(source)}" by an assistant. A copy: later changes to the original are not reflected.`;
    return await this.makeRowsLayer(
      caller,
      user,
      'query_layer',
      { ...dto, description: [dto.description?.trim(), note].filter(Boolean).join('\n\n') },
      rows,
      page.truncated === true,
    );
  }

  /** Groups are refused for a layer made of rows, before anything is created. */
  private refuseGroups(kind: CreateKind, groups: string[] | undefined): void {
    if (groups && groups.length > 0) {
      throw new ForbiddenException(
        `A layer made from rows (${kind === 'query_layer' ? 'copied from another layer' : 'sent in the call'}) cannot be shared by an assistant: it may hold data the group could not otherwise see. The person can share it from the portal.`,
      );
    }
  }

  private async makeRowsLayer(
    caller: ReturnType<typeof callerOf>,
    user: AuthUser,
    kind: 'geojson_layer' | 'query_layer',
    dto: { title: string; description?: string | undefined; folderId?: string | undefined; dryRun?: boolean | undefined; requestId?: string | undefined },
    rows: Array<{ type: 'Feature'; id: string; geometry: never; properties: Record<string, unknown> }>,
    truncated: boolean,
  ) {
    if (dto.dryRun === true) {
      return {
        dryRun: true,
        wouldSave: rows.length,
        truncated,
        title: dto.title,
        folderId: dto.folderId ?? null,
        private: true,
      };
    }
    const reserved = await this.door.reserve(caller, dto.requestId);
    if (reserved.kind === 'repeat') return { itemId: reserved.itemId, repeated: true };
    const r = reserved.reservation;
    let saved;
    try {
      saved = await this.save.saveOverlayAsLayer({
        user,
        title: dto.title,
        ...(dto.description ? { description: dto.description } : {}),
        features: rows as never,
      });
    } catch (err) {
      await this.door.release(user.orgId, r.eventId);
      await this.door.record(caller, 'failed', { kind }, 'none');
      throw err;
    }
    await this.door.stamp(caller, r, saved.itemId);
    const placed = await this.door.place(caller, saved.itemId, { kind, folderId: dto.folderId, groupIds: [] });
    const warnings = [...placed.warnings];
    if (saved.inserted !== rows.length) {
      await this.door.record(caller, 'failed', { kind, rows: saved.inserted, sent: rows.length }, saved.itemId);
      throw new InternalServerErrorException(
        `${rows.length} rows were sent but ${saved.inserted} were stored, so the new layer (${saved.itemId}) is incomplete. Treat it as failed and delete it from the portal.`,
      );
    }
    await this.door.record(caller, 'succeeded', { kind, rows: saved.inserted, batch: r.batchId }, saved.itemId);
    return {
      ...saved,
      received: rows.length,
      truncated,
      folderId: placed.folderId,
      private: true,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}

/** The GET /osm/query parameters, from the JSON body shape a caller sends. */
function queryToRaw(q: Record<string, unknown>) {
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined;
  const csv = (v: unknown): string | undefined => (Array.isArray(v) ? v.map(String).join(',') : str(v));
  const json = (v: unknown): string | undefined =>
    v === undefined || v === null ? undefined : typeof v === 'string' ? v : JSON.stringify(v);
  return {
    bboxRaw: csv(q.bbox),
    presetIdsRaw: csv(q.presetIds),
    tagFiltersRaw: json(q.tagFilters),
    limitRaw: str(q.limit),
    modeRaw: str(q.mode),
    anchorPresetId: str(q.anchorPresetId),
    conditionsRaw: json(q.conditions),
    negationsRaw: json(q.negations),
  };
}

/** Row properties without the portal's own columns (ids, audit stamps). */
function dropSystem(props: Record<string, unknown> | null | undefined): Record<string, unknown> {
  // fromEntries defines own properties, so a key like __proto__ stays plain data.
  return Object.fromEntries(
    Object.entries(props ?? {}).filter(([k]) => !SYSTEM_PROPERTY.test(k) && k !== '__proto__'),
  );
}

/** Text safe to put in a description: no control characters, no markup brackets, short. */
function plain(text: string): string {
  const clean = [...text].map((ch) => (ch.charCodeAt(0) < 32 || '<>`'.includes(ch) ? ' ' : ch)).join('');
  return clean.replace(/\s+/g, ' ').trim().slice(0, 120);
}
