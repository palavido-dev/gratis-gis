// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Body, Controller, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsArray, IsBoolean, IsObject, IsOptional, IsString, IsUUID, MaxLength, ArrayMaxSize } from 'class-validator';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { McpCreatable } from '../auth/mcp-decorators.js';
import { OsmService } from '../osm/osm.service.js';
import { runOsmQuery } from '../osm/osm-query.run.js';
import { OsmSaveAsLayerService } from '../osm/save-as-layer.service.js';
import { AssistantCreateService, callerOf } from './assistant-create.service.js';

class OsmLayerDto {
  @IsString() @MaxLength(200) title!: string;
  @IsOptional() @IsString() @MaxLength(3500) description?: string;
  @IsObject() query!: Record<string, unknown>;
  @IsOptional() @IsUUID('loose') folderId?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsUUID('loose', { each: true }) shareWithGroups?: string[];
  @IsOptional() @IsBoolean() dryRun?: boolean;
  @IsOptional() @IsString() @MaxLength(100) requestId?: string;
}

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
