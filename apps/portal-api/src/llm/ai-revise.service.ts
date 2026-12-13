// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { MapData, MapLayerRenderer, WebAppData } from '@gratis-gis/shared-types';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { hasCapability } from '../auth/capabilities.js';
import { DataSnapshotService } from '../items/data-snapshot.service.js';
import { ItemsService } from '../items/items.service.js';
import { AiBuildService } from './ai-build.service.js';
import { AiConfigService } from './ai-config.service.js';
import { aiNotConfigured } from './ai-draft.service.js';
import { isAiBuildDisabled } from './ai-env.js';
import { AiProviderClient, ProviderCallError, providerErrorBody } from './ai-provider.client.js';
import { AiQuotaService } from './ai-quota.service.js';
import {
  applyAppRevision,
  describeAppChanges,
  isEmptyAppRevision,
  isRevisableApp,
  parseAppRevision,
  toWireAppRevision,
  widgetKindsOf,
} from './app-revision.js';
import { APP_WIDGETS, UnusablePlanError, type FieldInfo, type PlanNote } from './build-plan.js';
import {
  REVISION_VERSION,
  applyRevision,
  describeChanges,
  isEmptyRevision,
  parseRevision,
  toWireRevision,
  type RevisionChange,
  type MapRevision,
  type RevisableLayer,
} from './revision-plan.js';

/** Marks the snapshot an AI change takes first, so undo knows which ones are its own. */
export const UNDO_NOTE = 'ai-revise:';
const INSTRUCTION_MAX = 2000;
const MAX_LAYERS = 12;
const MAX_FIELDS = 40;
const REVISION_MAX_CHARS = 20_000;

export interface RevisionPreview {
  itemId: string;
  /** The map's updatedAt when the change was worked out; send it back to approve. */
  baseUpdatedAt: string;
  /** The change as the person approves it. */
  revision: Record<string, unknown>;
  /** Every value that would change in the map, by path. */
  changes: RevisionChange[];
  notes: PlanNote[];
}

export interface RevisionResult {
  itemId: string;
  /** The saved state before this change, for undo. Null if it could not be found. */
  snapshotId: string | null;
  /** The item's updatedAt after this change; send it back to undo. */
  updatedAt: string;
  changes: RevisionChange[];
  notes: PlanNote[];
}

interface Subject {
  /** The map's or app's updatedAt when the change was worked out. */
  updatedAt: string;
  prompt: (instruction: string) => { system: string; user: string };
  prepare: (raw: string, status: 400 | 502) => Promise<{
    wire: Record<string, unknown>;
    next: unknown;
    title: string | null;
    empty: boolean;
    changes: RevisionChange[];
    notes: PlanNote[];
  }>;
}

interface Prepared {
  updatedAt: string;
  title: string;
  data: MapData;
  next: MapData;
  revision: MapRevision;
  notes: PlanNote[];
}

/**
 * Change a map that already exists, in place. The model proposes a
 * small change to what the map holds (style, color, 3D, camera), the
 * person sees every value that would change, and approving writes it
 * to the same item, so links, embeds and shares keep working. Nothing
 * is created. Approve makes no model call and reads the change again
 * as the caller, with the same checks.
 */
@Injectable()
export class AiReviseService {
  constructor(
    private readonly items: ItemsService,
    private readonly config: AiConfigService,
    private readonly client: AiProviderClient,
    private readonly quota: AiQuotaService,
    private readonly builds: AiBuildService,
    private readonly snapshots: DataSnapshotService,
  ) {}

  async preview(user: AuthUser, itemId: string, rawInstruction: string): Promise<RevisionPreview> {
    const instruction = rawInstruction.trim();
    if (!instruction || instruction.length > INSTRUCTION_MAX) {
      throw new BadRequestException(`Describe the change in 1 to ${INSTRUCTION_MAX} characters.`);
    }
    this.assertMayRevise(user);
    // Edit access is checked before any model call or use is spent.
    await this.items.assertCanConfigure(user, itemId);
    const stored = await this.config.loadUsable(user.orgId);
    if (!stored) throw aiNotConfigured();
    const item = await this.items.get(user, itemId);
    const subject = await this.subjectOf(user, item);

    await this.quota.consume(user);
    let reply: string;
    try {
      reply = await this.client.complete(stored, subject.prompt(instruction));
    } catch (err) {
      if (err instanceof ProviderCallError) {
        throw new BadGatewayException(providerErrorBody(err, user.orgRole === 'admin'));
      }
      throw err;
    }
    const prepared = await subject.prepare(reply, 502);
    return {
      itemId,
      baseUpdatedAt: subject.updatedAt,
      revision: prepared.wire,
      changes: prepared.changes,
      notes: prepared.notes,
    };
  }

  async approve(
    user: AuthUser,
    itemId: string,
    wire: unknown,
    baseUpdatedAt: string,
  ): Promise<RevisionResult> {
    this.assertMayRevise(user);
    const raw = JSON.stringify(wire ?? null);
    if (raw.length > REVISION_MAX_CHARS) {
      throw new BadRequestException('That change is too large to approve.');
    }
    if (wire && typeof wire === 'object' && (wire as { version?: unknown }).version !== REVISION_VERSION) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'ai_plan_version',
        error: 'Bad Request',
        message: 'This change was made by a different version of the builder. Ask for a new one.',
      });
    }
    await this.items.assertCanConfigure(user, itemId);
    const item = await this.items.get(user, itemId);
    const subject = await this.subjectOf(user, item);
    const prepared = await subject.prepare(raw, 400);
    if (prepared.empty || prepared.changes.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'ai_revision_empty',
        error: 'Bad Request',
        message: 'That change does not alter anything.',
      });
    }
    // The state before is saved first, with the title, so it can be put back whole. The
    // note carries a token of its own, so the snapshot this change took is found by
    // that note and not guessed as the newest one, which a change racing this one could be.
    const note = `${UNDO_NOTE}${JSON.stringify({ title: item.title, token: randomUUID() })}`;
    const updated = await this.items.update(
      user,
      itemId,
      {
        data: prepared.next as unknown as Prisma.InputJsonValue,
        ...(prepared.title ? { title: prepared.title } : {}),
        // Saved by someone else since the preview is a conflict, not an overwrite.
        expectedUpdatedAt: baseUpdatedAt,
      },
      { snapshotNote: note },
    );
    const mine = (await this.snapshots.list(itemId)).find((row) => row.note === note);
    return {
      itemId,
      snapshotId: mine?.id ?? null,
      updatedAt: stamp((updated as { updatedAt?: Date | string }).updatedAt),
      changes: prepared.changes,
      notes: prepared.notes,
    };
  }

  /**
   * Put an item back as it was before one AI change: its data exactly
   * as saved, and its title. Only a snapshot an AI change made counts,
   * and only while nothing has saved the item since (`baseUpdatedAt`
   * from the change), so undo never overwrites later work. The undo is
   * itself a save that is snapshotted first, as any revert is.
   */
  async undo(
    user: AuthUser,
    itemId: string,
    snapshotId: string,
    baseUpdatedAt: string,
  ): Promise<{ itemId: string; updatedAt: string }> {
    // No model call is made, so an admin turning AI build off does not take undo away.
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException('Changing items with AI requires the contributor or admin role.');
    }
    await this.items.assertCanConfigure(user, itemId);
    const snap = await this.snapshots.get(snapshotId).catch((err: unknown) => {
      if (err instanceof NotFoundException) return null;
      throw err;
    });
    if (!snap || snap.itemId !== itemId || !snap.note?.startsWith(UNDO_NOTE)) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'ai_undo_unavailable',
        error: 'Bad Request',
        message: 'That is not a saved state from an AI change to this item.',
      });
    }
    let title: string | null = null;
    try {
      const saved = JSON.parse(snap.note.slice(UNDO_NOTE.length)) as { title?: unknown };
      if (typeof saved.title === 'string' && saved.title) title = saved.title;
    } catch {
      title = null;
    }
    const updated = await this.items.update(
      user,
      itemId,
      {
        data: snap.data as Prisma.InputJsonValue,
        ...(title ? { title } : {}),
        expectedUpdatedAt: baseUpdatedAt,
      },
      { snapshotNote: `pre-undo of snapshot ${snap.id}` },
    );
    return { itemId, updatedAt: stamp((updated as { updatedAt?: Date | string }).updatedAt) };
  }

  /**
   * What a change to this item is made of: the prompt the model gets
   * and how a reply, or an approved change, becomes the item's next
   * data. A map and an app differ only here.
   */
  private async subjectOf(
    user: AuthUser,
    item: { id: string; type: string; title: string; data: unknown; updatedAt: Date | string },
  ): Promise<Subject> {
    const updatedAt =
      item.updatedAt instanceof Date ? item.updatedAt.toISOString() : String(item.updatedAt);
    if (item.type === 'web_app') {
      if (!isRevisableApp(item.data)) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'ai_revise_unsupported',
          error: 'Bad Request',
          message: 'Only a viewer app or a custom app can be changed this way for now.',
        });
      }
      const data = item.data as WebAppData;
      return {
        updatedAt,
        prompt: (instruction) => renderAppRevisionPrompt(item.title, data, instruction),
        prepare: async (raw, status) => {
          let revision = this.parseOr(() => parseAppRevision(raw), status);
          if (revision.title === item.title) revision = { ...revision, title: null };
          const notes: PlanNote[] = [];
          const next = applyAppRevision(data, revision, notes);
          return {
            wire: toWireAppRevision(revision),
            next,
            title: revision.title,
            empty: isEmptyAppRevision(revision),
            changes: describeAppChanges(data, next, item.title, revision.title),
            notes: revision.notDone.concat(notes),
          };
        },
      };
    }
    const data = this.readMap(item);
    const known = await this.revisable(user, data);
    return {
      updatedAt,
      prompt: (instruction) => renderRevisionPrompt(item.title, data, known, instruction),
      prepare: async (raw, status) => {
        const prepared = await this.prepare(user, item, data, known, raw, status);
        return {
          wire: toWireRevision(prepared.revision),
          next: prepared.next,
          title: prepared.revision.title,
          empty: isEmptyRevision(prepared.revision),
          changes: this.changesOf(prepared),
          notes: prepared.revision.notDone.concat(prepared.notes),
        };
      },
    };
  }

  private parseOr<T>(read: () => T, status: 400 | 502): T {
    try {
      return read();
    } catch (err) {
      if (!(err instanceof UnusablePlanError)) throw err;
      const body = { statusCode: status, code: 'ai_plan_unusable', message: err.message };
      throw status === 400
        ? new BadRequestException({ ...body, error: 'Bad Request' })
        : new BadGatewayException({ ...body, error: 'Bad Gateway' });
    }
  }

  private assertMayRevise(user: AuthUser): void {
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException('Changing items with AI requires the contributor or admin role.');
    }
    if (isAiBuildDisabled()) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'ai_build_disabled',
        error: 'Forbidden',
        message: 'AI build is disabled on this portal.',
      });
    }
  }

  private readMap(item: { type: string; data: unknown }): MapData {
    if (item.type !== 'map') {
      throw new BadRequestException({
        statusCode: 400,
        code: 'ai_revise_unsupported',
        error: 'Bad Request',
        message: 'Only a map or an app can be changed this way for now.',
      });
    }
    const data = item.data as MapData | null;
    if (!data || !Array.isArray(data.layers)) {
      throw new BadRequestException('This map has no layers to change.');
    }
    return data;
  }

  /** The map's layers that read a data layer the caller can read, with their fields. */
  private async revisable(user: AuthUser, data: MapData): Promise<Map<string, RevisableLayer>> {
    const out = new Map<string, RevisableLayer>();
    for (const layer of data.layers.slice(0, MAX_LAYERS)) {
      const source = layer.source as { kind?: string; itemId?: string; layerKey?: string };
      if (source.kind !== 'data-layer' || !source.itemId) continue;
      try {
        const item = await this.items.get(user, source.itemId);
        if (item.type !== 'data_layer' || item.orgId !== user.orgId) continue;
        const info = fieldInfoOf(item.data, source.layerKey);
        if (info) out.set(layer.id, { id: layer.id, title: layer.title, info });
      } catch (err) {
        if (err instanceof NotFoundException || err instanceof ForbiddenException) continue;
        throw err;
      }
    }
    return out;
  }

  private async prepare(
    user: AuthUser,
    item: { id: string; title: string; updatedAt: Date | string },
    data: MapData,
    known: Map<string, RevisableLayer>,
    raw: string,
    status: 400 | 502,
  ): Promise<Prepared> {
    let revision: MapRevision;
    try {
      revision = parseRevision(raw, known);
    } catch (err) {
      if (!(err instanceof UnusablePlanError)) throw err;
      const body = { statusCode: status, code: 'ai_plan_unusable', message: err.message };
      throw status === 400
        ? new BadRequestException({ ...body, error: 'Bad Request' })
        : new BadGatewayException({ ...body, error: 'Bad Gateway' });
    }
    // A title the map already has is not a change.
    if (revision.title === item.title) revision = { ...revision, title: null };
    const notes: PlanNote[] = [];
    const measured = new Map<string, MapLayerRenderer | null>();
    for (const change of revision.layers) {
      if (!change.renderer || change.renderer.kind === 'simple') continue;
      const layer = data.layers.find((entry) => entry.id === change.layerId);
      const source = layer?.source as { itemId?: string; layerKey?: string } | undefined;
      if (!layer || !source?.itemId || !source.layerKey) continue;
      measured.set(
        change.layerId,
        await this.builds.measuredRenderer(
          user,
          { renderer: change.renderer },
          { itemId: source.itemId, layerKey: source.layerKey, title: layer.title, isNew: false },
          notes,
        ),
      );
    }
    const next = applyRevision(data, revision, measured, notes);
    const updatedAt =
      item.updatedAt instanceof Date ? item.updatedAt.toISOString() : String(item.updatedAt);
    return { updatedAt, title: item.title, data, next, revision, notes };
  }

  private changesOf(prepared: Prepared): RevisionChange[] {
    return describeChanges(prepared.data, prepared.next, prepared.title, prepared.revision.title);
  }
}

function fieldInfoOf(data: unknown, layerKey: string | undefined): FieldInfo | null {
  const layers = (data as { layers?: unknown } | null)?.layers;
  if (!Array.isArray(layers)) return null;
  const found = layers.find(
    (layer): layer is Record<string, unknown> =>
      !!layer && typeof layer === 'object' && (layer as { id?: unknown }).id === layerKey,
  );
  if (!found) return null;
  const geometry = found.geometryType;
  if (geometry !== 'point' && geometry !== 'line' && geometry !== 'polygon') return null;
  const names = new Set<string>();
  const numeric = new Set<string>();
  for (const field of Array.isArray(found.fields) ? found.fields.slice(0, MAX_FIELDS) : []) {
    const { name, type } = (field ?? {}) as { name?: unknown; type?: unknown };
    if (typeof name !== 'string' || !name) continue;
    names.add(name);
    if (type === 'number') numeric.add(name);
  }
  return { geometry, names, numeric, isNew: false };
}

export function renderRevisionPrompt(
  title: string,
  data: MapData,
  known: Map<string, RevisableLayer>,
  instruction: string,
): { system: string; user: string } {
  const lines = data.layers.slice(0, MAX_LAYERS).map((layer) => {
    const info = known.get(layer.id)?.info;
    const fields = info
      ? [...info.names].map((name) => (info.numeric.has(name) ? `${name}:number` : name)).join(',')
      : '(cannot be changed)';
    const extrusion = layer.style.polygon.extrusion;
    return `- ${layer.id} | ${layer.title} | ${info?.geometry ?? '?'} | style=${layer.renderer.kind}${
      extrusion?.enabled ? ` | 3D by ${extrusion.heightField}` : ''
    } | fields=${fields}`;
  });
  return {
    system: [
      'You change an existing GratisGIS map. Reply with one JSON object and no other text.',
      'Shape: {"summary":"","title":null,"pitch":null,"bearing":null,"layers":[{"layerId":"id from the list","color":null,"renderer":null,"extrusion":null}],"notDone":[]}',
      'Set only what the person asked to change and leave everything else null. Never repeat a setting that is already right.',
      'renderer: {"kind":"simple"}, {"kind":"class-breaks","field":"<number field>","classes":2-9,"method":"natural|quantile|equal","ramp":"Blues|Greens|Oranges|Reds|Viridis|Spectral"}, or {"kind":"unique-values","field":"<field>","maxValues":2-12}. Name only fields in the list, and class-breaks only on a number field. Never write break values or colors: they are measured from the data.',
      'color: one hex color such as #21466e for the whole layer. extrusion: {"field":"<number field>","unit":"meters|feet"} to raise a polygon layer, or "off" to flatten it. pitch is 0 to 85 and bearing is -180 to 180.',
      'Use only layer ids from the list. Anything else the person asked for (legends, popups, labels, filters, adding layers, apps) goes in "notDone" as one short sentence each. Never leave a request out without saying so.',
    ].join('\n'),
    user: `Map: ${title}\npitch=${data.pitch ?? 0} bearing=${data.bearing ?? 0}\nLayers:\n${lines.join('\n') || '(none)'}\n\nChange requested:\n${instruction}`,
  };
}

function renderAppRevisionPrompt(
  title: string,
  data: WebAppData,
  instruction: string,
): { system: string; user: string } {
  const have = widgetKindsOf(data);
  return {
    system: [
      'You change an existing GratisGIS app. Reply with one JSON object and no other text.',
      `Shape: {"summary":"","title":null,"add":[],"remove":[],"notDone":[]}`,
      `add and remove are lists of widget names, from: ${APP_WIDGETS.join(', ')}. Add only what the person asked for and remove only what they asked to take off. Leave title null unless they asked to rename the app.`,
      'Anything else the person asked for (layout, colors, themes, new pages, other widget settings) goes in "notDone" as one short sentence each. Never leave a request out without saying so.',
    ].join('\n'),
    user: `App: ${title}\nKind: ${data.template === 'custom' ? 'custom app' : 'plain viewer'}\nWidgets now on its first page (the only page you change): ${have.join(', ') || '(none)'}\n\nChange requested:\n${instruction}`,
  };
}

function stamp(value: Date | string | undefined): string {
  return value instanceof Date ? value.toISOString() : String(value ?? '');
}
