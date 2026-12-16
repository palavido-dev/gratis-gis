// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  CLASS_BREAK_RAMPS,
  DEFAULT_LAYER_ACCESS,
  DEFAULT_LAYER_INTERACTIONS,
  DEFAULT_LAYER_LABELS,
  DEFAULT_LAYER_POPUP,
  DEFAULT_LAYER_SCALE,
  DEFAULT_LAYER_SEARCH,
  DEFAULT_LAYER_STYLE,
  UNIQUE_VALUE_PALETTE,
  sampleRamp,
  type DataLayerDataV3,
  type FeatureField,
  type MapData,
  type MapLayer,
  type MapLayerRenderer,
} from '@gratis-gis/shared-types';
import type { FormSchema, Question } from '@gratis-gis/form-schema';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { hasCapability } from '../auth/capabilities.js';
import { ItemsService } from '../items/items.service.js';
import { AiConfigService } from './ai-config.service.js';
import { isAiBuildDisabled } from './ai-env.js';
import {
  AiProviderClient,
  ProviderCallError,
  providerErrorBody,
} from './ai-provider.client.js';
import { AiQuotaService } from './ai-quota.service.js';
import { aiNotConfigured } from './ai-draft.service.js';
import { BUILD_MAX_OUTPUT_TOKENS } from './providers.js';
import { AiLayerStatsService } from './ai-layer-stats.service.js';
import { buildAppData } from './build-app.js';
import { computeStops } from '../util/class-breaks.js';
import {
  parseBuildPlan,
  type BuildMapLayer,
  type BuildReply,
  type ClarifyQuestion,
  MAX_QUESTIONS,
  type PlanNote,
  PLAN_VERSION,
  parseBuildReply,
  TRUNCATED_PLAN_MESSAGE,
  toWirePlan,
  UnusablePlanError,
  type BuildForm,
  type BuildLayer,
  type BuildPlan,
  type BuildQuestion,
  type CatalogLayer,
} from './build-plan.js';

export interface BuiltItem {
  id: string;
  type: string;
  title: string;
}

export interface BuildResult {
  summary: string;
  plan: BuildPlan;
  created: BuiltItem[];
  /** What was asked for and not done, from the plan and from the build. */
  notDone: PlanNote[];
}

/** What a preview answers: the plan to look at, or questions to answer first. */
export type BuildPreview =
  | {
      kind: 'plan';
      /** The plan as the person edits it; send it back to approve. */
      plan: Record<string, unknown>;
      /** Left out or changed so far, with who said so. */
      notes: PlanNote[];
    }
  | { kind: 'questions'; questions: ClarifyQuestion[] };

/** One question the model asked and what the person said. */
export interface BuildAnswer {
  question: string;
  answer: string;
}

export const MAX_ANSWER_CHARS = 300;

const INSTRUCTION_MAX = 4000;
const CATALOG_FIELDS = 40;
/** Longest plan an approve call reads, in JSON characters. */
const PLAN_MAX_CHARS = 60_000;

@Injectable()
export class AiBuildService {
  constructor(
    private readonly items: ItemsService,
    private readonly config: AiConfigService,
    private readonly client: AiProviderClient,
    private readonly quota: AiQuotaService,
    private readonly stats: AiLayerStatsService,
  ) {}

  /** Plan and create in one call. Kept for callers that do not preview. */
  async build(user: AuthUser, rawInstruction: string): Promise<BuildResult> {
    const { reply } = await this.planFromModel(user, rawInstruction, [], false);
    if (reply.kind !== 'plan') throw new Error('unreachable: questions were not asked for');
    return this.create(user, reply.plan);
  }

  /**
   * Ask the model for a plan and return it for the person to look at.
   * Nothing is created. The plan goes back in the wire shape, so what
   * the person edits is what `approve` reads, with the same checks.
   */
  async preview(
    user: AuthUser,
    rawInstruction: string,
    rawAnswers: BuildAnswer[] = [],
  ): Promise<BuildPreview> {
    const answers = rawAnswers
      .slice(0, MAX_QUESTIONS)
      .map((entry) => ({
        question: String(entry.question ?? '').trim().slice(0, 200),
        answer: String(entry.answer ?? '').trim().slice(0, MAX_ANSWER_CHARS),
      }))
      .filter((entry) => entry.question && entry.answer);
    const { reply } = await this.planFromModel(
      user,
      rawInstruction,
      answers,
      // Any answers sent, even blank ones, end the questions.
      rawAnswers.length === 0,
    );
    if (reply.kind === 'questions') return reply;
    return { kind: 'plan', plan: toWirePlan(reply.plan), notes: reply.plan.notDone };
  }

  /**
   * Create what an approved, possibly edited, plan describes. The plan
   * is read like model text: parsed again with every check, against the
   * layers this caller can read now. A reuse id the caller cannot see
   * is refused, so an edited plan can reach nothing more than the model
   * could. No model call is made, so no quota is spent.
   */
  async approve(user: AuthUser, wire: unknown): Promise<BuildResult> {
    this.assertMayBuild(user);
    const raw = JSON.stringify(wire ?? null);
    if (raw.length > PLAN_MAX_CHARS) {
      throw new BadRequestException('That plan is too large to approve.');
    }
    // A plan made by another version of this feature is not read under this
    // one's rules. Missing counts as a different version.
    const version = (wire as { version?: unknown } | null)?.version;
    if (wire && typeof wire === 'object' && version !== PLAN_VERSION) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'ai_plan_version',
        error: 'Bad Request',
        message: 'This plan was made by a different version of the builder. Ask for a new plan.',
      });
    }
    // The layers the plan reuses are checked one by one, as this caller. The
    // catalog the model saw holds only the 30 most recent layers, and an
    // older one that the person can read is still theirs to reuse.
    const catalog = await this.catalogFor(user, reuseIds(wire));
    return this.create(
      user,
      this.parse(() => parseBuildPlan(raw, catalog), 400),
    );
  }

  /** The named data layers this caller can read, by direct lookup. */
  private async catalogFor(user: AuthUser, ids: string[]): Promise<CatalogLayer[]> {
    const out: CatalogLayer[] = [];
    for (const id of ids) {
      try {
        const item = await this.items.get(user, id);
        if (item.type !== 'data_layer' || item.orgId !== user.orgId) continue;
        const layer = readCatalogLayer({ id: item.id, title: item.title, data: item.data });
        if (layer) out.push(layer);
      } catch (err) {
        // A layer that is missing or not readable is left out, and the
        // parser then refuses the plan that names it.
        if (err instanceof NotFoundException || err instanceof ForbiddenException) continue;
        throw err;
      }
    }
    return out;
  }

  private assertMayBuild(user: AuthUser): void {
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Creating items requires the contributor or admin role.',
      );
    }
    if (isAiBuildDisabled()) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'ai_build_disabled',
        error: 'Forbidden',
        message:
          'AI build is disabled on this portal. Draft and ask-a-layer may still be available.',
      });
    }
  }

  private async planFromModel(
    user: AuthUser,
    rawInstruction: string,
    answers: BuildAnswer[],
    allowQuestions = true,
  ): Promise<{ reply: BuildReply; catalog: CatalogLayer[] }> {
    const instruction = rawInstruction.trim();
    if (!instruction || instruction.length > INSTRUCTION_MAX) {
      throw new BadRequestException(
        `Describe what to build in 1 to ${INSTRUCTION_MAX} characters.`,
      );
    }
    this.assertMayBuild(user);

    const stored = await this.config.loadUsable(user.orgId);
    if (!stored) throw aiNotConfigured();

    // A question round and a plan each spend one use.
    await this.quota.consume(user);

    const catalog = await this.catalog(user);
    const prompt = renderBuildPrompt(catalog, instruction, answers, allowQuestions);
    let text: string;
    let truncated = false;
    try {
      ({ text, truncated } = await this.client.completeDetailed(stored, prompt, {
        maxTokens: BUILD_MAX_OUTPUT_TOKENS,
        timeoutMs: 120_000,
      }));
    } catch (err) {
      if (err instanceof ProviderCallError) {
        throw new BadGatewayException(
          providerErrorBody(err, user.orgRole === 'admin'),
        );
      }
      throw err;
    }
    // Questions only on the first round: once the person has answered, the
    // next reply has to be the plan.
    const reply = this.parse(() => {
      try {
        return parseBuildReply(text, catalog, allowQuestions);
      } catch (err) {
        // A reply cut off at the output limit cannot parse; say why.
        if (truncated && err instanceof UnusablePlanError) {
          throw new UnusablePlanError(TRUNCATED_PLAN_MESSAGE);
        }
        throw err;
      }
    }, 502);
    return { reply, catalog };
  }

  /** Run a parse. A refusal is the model's fault (502) or the client's (400). */
  private parse<T>(read: () => T, status: 400 | 502): T {
    try {
      return read();
    } catch (err) {
      if (err instanceof UnusablePlanError) {
        const body = {
          statusCode: status,
          code: 'ai_plan_unusable',
          message: err.message,
        };
        throw status === 400
          ? new BadRequestException({ ...body, error: 'Bad Request' })
          : new BadGatewayException({ ...body, error: 'Bad Gateway' });
      }
      throw err;
    }
  }

  private async create(user: AuthUser, plan: BuildPlan): Promise<BuildResult> {
    const notes: PlanNote[] = [];
    const created = await this.apply(user, plan, notes);
    return {
      summary: plan.summary,
      plan,
      created,
      notDone: [...plan.notDone, ...notes],
    };
  }

  private async catalog(user: AuthUser): Promise<CatalogLayer[]> {
    const rows = (await this.items.list(user, {
      type: 'data_layer',
      limit: 30,
    })) as unknown as Array<{ id: string; title: string; data: unknown }>;
    const out: CatalogLayer[] = [];
    for (const row of rows) {
      const layer = readCatalogLayer(row);
      if (layer) out.push(layer);
    }
    return out;
  }

  /**
   * Create everything the plan names. Items are created one at a
   * time, so a failure part way leaves the earlier ones behind and a
   * retry would make them again. On failure, move what this call made
   * to the trash (restorable) before passing the error on.
   */
  private async apply(
    user: AuthUser,
    plan: BuildPlan,
    notes: PlanNote[] = [],
  ): Promise<BuiltItem[]> {
    const created: BuiltItem[] = [];
    try {
      return await this.applyInto(user, plan, created, notes);
    } catch (err) {
      for (const item of [...created].reverse()) {
        await this.items.remove(user, item.id).catch(() => undefined);
      }
      throw err;
    }
  }

  private async applyInto(
    user: AuthUser,
    plan: BuildPlan,
    created: BuiltItem[],
    notes: PlanNote[],
  ): Promise<BuiltItem[]> {
    const resolved = new Map<
      string,
      { itemId: string; layerKey: string; title: string; isNew: boolean }
    >();

    for (const layer of plan.layers) {
      if (layer.reuse) {
        resolved.set(layer.ref, {
          itemId: layer.reuse.itemId,
          layerKey: layer.reuse.layerKey,
          title: layer.title,
          isNew: false,
        });
        continue;
      }
      const item = await this.items.create(user, {
        type: 'data_layer',
        title: layer.title,
        description: plan.summary,
        data: layerData(layer) as unknown as Prisma.InputJsonValue,
      });
      const layerKey = layer.ref;
      resolved.set(layer.ref, {
        itemId: item.id,
        layerKey,
        title: layer.title,
        isNew: true,
      });
      created.push({ id: item.id, type: 'data_layer', title: layer.title });
    }

    let mapId: string | null = null;
    if (plan.map) {
      const layers: MapLayer[] = [];
      const placed = new Set<string>();
      for (const entry of plan.map.layers) {
        const target = resolved.get(entry.ref);
        if (!target || placed.has(entry.ref)) continue;
        placed.add(entry.ref);
        // The plan ref is unique (seenRefs); the layer key is not, as
        // two reused items can both call their first layer `sites`.
        layers.push(
          await this.styledMapLayer(user, entry, target, notes),
        );
      }
      if (layers.length > 0) {
        const data: MapData = {
          version: 1,
          basemap: '',
          center: plan.map.center,
          zoom: plan.map.zoom,
          bearing: plan.map.bearing,
          pitch: plan.map.pitch,
          layers,
          search: { enabled: true, geocoding: true },
        };
        const item = await this.items.create(user, {
          type: 'map',
          title: plan.map.title,
          description: plan.summary,
          data: data as unknown as Prisma.InputJsonValue,
        });
        mapId = item.id;
        created.push({ id: item.id, type: 'map', title: plan.map.title });
      }
    }

    if (plan.form) {
      const linked = plan.form.layerRef
        ? resolved.get(plan.form.layerRef) ?? null
        : null;
      const data = formData(plan.form, linked);
      const item = await this.items.create(user, {
        type: 'form',
        title: plan.form.title,
        description: plan.summary,
        data: data as unknown as Prisma.InputJsonValue,
      });
      await this.items.update(user, item.id, {
        data: { ...data, id: item.id } as unknown as Prisma.InputJsonValue,
      });
      created.push({ id: item.id, type: 'form', title: plan.form.title });
    }

    if (plan.app && mapId) {
      const targets = [...resolved.values()].map((layer) => ({
        dataLayerId: layer.itemId,
        layerKey: layer.layerKey,
      }));
      const data = buildAppData(
        plan.app,
        mapId,
        targets,
        [...resolved.keys()],
      );
      const item = await this.items.create(user, {
        type: 'web_app',
        title: plan.app.title,
        description: plan.summary,
        data: data as unknown as Prisma.InputJsonValue,
      });
      created.push({ id: item.id, type: 'web_app', title: plan.app.title });
    }

    return created;
  }

  /**
   * One map layer with the style the plan asked for. Class breaks and
   * colored values are measured from the layer's rows here. When they
   * cannot be (a layer made empty by this build, no spread in the
   * numbers, a read that failed) the layer keeps a simple style and
   * the reason goes to the user, never nowhere.
   */
  private async styledMapLayer(
    user: AuthUser,
    entry: BuildMapLayer,
    target: { itemId: string; layerKey: string; title: string; isNew: boolean },
    notes: PlanNote[],
  ): Promise<MapLayer> {
    const layer = mapLayer(entry.ref, target, entry.color);
    const wanted = entry.renderer;
    if (wanted.kind !== 'simple') {
      const measured = await this.measuredRenderer(user, entry, target, notes);
      if (measured) layer.renderer = measured;
    }
    if (entry.extrusion) {
      layer.style.polygon.extrusion = {
        enabled: true,
        heightField: entry.extrusion.field,
        heightMultiplier: entry.extrusion.unit === 'feet' ? 0.3048 : 1,
      };
    }
    return layer;
  }

  async measuredRenderer(
    user: AuthUser,
    entry: Pick<BuildMapLayer, 'renderer'>,
    target: { itemId: string; layerKey: string; title: string; isNew: boolean },
    notes: PlanNote[],
  ): Promise<MapLayerRenderer | null> {
    const wanted = entry.renderer;
    if (wanted.kind === 'simple') return null;
    const what =
      wanted.kind === 'class-breaks'
        ? `Color "${target.title}" in classes by ${wanted.field}`
        : `Color "${target.title}" by ${wanted.field}`;
    if (target.isNew) {
      notes.push({ source: 'server', text: `${what}: the layer was created empty, so there is nothing to measure. Style it by hand once it has data.` });
      return null;
    }
    if (wanted.kind === 'unique-values') {
      const found = await this.stats.commonValues(
        user,
        target.itemId,
        target.layerKey,
        wanted.field,
        wanted.maxValues,
      );
      if (!found || found.values.length === 0) {
        notes.push({ source: 'server', text: `${what}: the values could not be read, so the layer has one color.` });
        return null;
      }
      if (found.truncated) {
        notes.push({ source: 'server', text: `${what}: only the ${found.values.length} most common values got their own color.` });
      }
      return {
        kind: 'unique-values',
        field: wanted.field,
        categories: found.values.map((value, index) => ({
          value,
          color: UNIQUE_VALUE_PALETTE[index % UNIQUE_VALUE_PALETTE.length]!,
        })),
      };
    }
    const histogram = await this.stats.histogram(
      user,
      target.itemId,
      target.layerKey,
      wanted.field,
    );
    if (!histogram) {
      notes.push({ source: 'server', text: `${what}: the values could not be read, so the layer has one color.` });
      return null;
    }
    const stops = computeStops({
      method: wanted.method,
      classes: wanted.classes,
      min: histogram.min,
      max: histogram.max,
      bins: histogram.bins,
    });
    if (stops.length === 0) {
      notes.push({ source: 'server', text: `${what}: the values do not vary enough to split, so the layer has one color.` });
      return null;
    }
    if (stops.length + 1 < wanted.classes) {
      notes.push({ source: 'server', text: `${what}: asked for ${wanted.classes} classes, the data supports ${stops.length + 1}.` });
    }
    return {
      kind: 'class-breaks',
      field: wanted.field,
      stops,
      colors: sampleRamp(CLASS_BREAK_RAMPS[wanted.ramp]!, stops.length + 1),
    };
  }
}

export function readCatalogLayer(row: {
  id: string;
  title: string;
  data?: unknown;
}): CatalogLayer | null {
  const data = row.data as { layers?: unknown } | null;
  const layers = data && Array.isArray(data.layers) ? data.layers : [];
  const first = layers.find(
    (layer): layer is Record<string, unknown> =>
      !!layer && typeof layer === 'object' && !Array.isArray(layer),
  );
  if (!first) return null;
  const geometry = first.geometryType;
  if (geometry !== 'point' && geometry !== 'line' && geometry !== 'polygon') {
    return null;
  }
  const layerKey = typeof first.id === 'string' && first.id ? first.id : 'layer';
  const fields: string[] = [];
  const fieldTypes: Record<string, string> = {};
  for (const field of Array.isArray(first.fields) ? first.fields.slice(0, CATALOG_FIELDS) : []) {
    if (!field || typeof field !== 'object') continue;
    const { name, type } = field as { name?: unknown; type?: unknown };
    if (typeof name !== 'string' || !name) continue;
    fields.push(name);
    if (typeof type === 'string') fieldTypes[name] = type;
  }
  return { id: row.id, title: row.title, layerKey, geometry, fields, fieldTypes };
}

function layerData(layer: BuildLayer): DataLayerDataV3 {
  const fields: FeatureField[] = layer.fields.map((field) => ({
    name: field.name,
    type: field.type,
    label: field.label,
    nullable: true,
    searchable: field.name === 'name',
  }));
  return {
    version: 3,
    storageType: 'postgis',
    layers: [
      {
        id: layer.ref,
        label: layer.title,
        name: layer.ref,
        geometryType: layer.geometry,
        fields,
        editingEnabled: true,
        attachmentsEnabled: false,
      },
    ],
  };
}

function mapLayer(
  id: string,
  target: { itemId: string; layerKey: string; title: string },
  color: string,
): MapLayer {
  return {
    id,
    title: target.title,
    visible: true,
    opacity: 1,
    source: {
      kind: 'data-layer',
      itemId: target.itemId,
      layerKey: target.layerKey,
    },
    style: {
      point: { ...DEFAULT_LAYER_STYLE.point, color },
      line: { ...DEFAULT_LAYER_STYLE.line, color },
      polygon: {
        ...DEFAULT_LAYER_STYLE.polygon,
        fillColor: color,
        strokeColor: color,
      },
    },
    renderer: { kind: 'simple' },
    popup: { ...DEFAULT_LAYER_POPUP },
    interactions: { ...DEFAULT_LAYER_INTERACTIONS },
    labels: { ...DEFAULT_LAYER_LABELS },
    search: { ...DEFAULT_LAYER_SEARCH },
    filter: null,
    scale: { ...DEFAULT_LAYER_SCALE },
    access: { ...DEFAULT_LAYER_ACCESS, entries: [] },
  };
}

function formData(
  form: BuildForm,
  linked: { itemId: string; layerKey: string } | null,
): FormSchema {
  const questions: Question[] = form.questions.map((question) =>
    toQuestion(question),
  );
  const geometry = form.questions.find((question) => question.type === 'geopoint');
  return {
    schemaVersion: 1,
    id: '',
    title: form.title,
    questions,
    ...(geometry ? { geometryQuestionId: geometry.id } : {}),
    ...(linked
      ? { linkedLayerId: linked.itemId, linkedLayerKey: linked.layerKey }
      : {}),
  };
}

function toQuestion(question: BuildQuestion): Question {
  const base = {
    id: question.id,
    label: question.label,
    required: question.required,
  };
  if (question.type === 'select-one') {
    return { ...base, type: 'select-one', choices: question.choices };
  }
  if (question.type === 'geopoint') {
    return { ...base, type: 'geopoint', capture: 'auto' };
  }
  if (question.type === 'multiline') {
    return { ...base, type: 'multiline', rows: 3 };
  }
  return { ...base, type: question.type };
}

export function renderBuildPrompt(
  catalog: CatalogLayer[],
  instruction: string,
  answers: BuildAnswer[] = [],
  allowQuestions = true,
): {
  system: string;
  user: string;
} {
  const lines = catalog.map((layer) => {
    const fields = layer.fields
      .map((name) => {
        const type = layer.fieldTypes?.[name];
        return type ? `${name}:${type}` : name;
      })
      .join(',');
    return `- ${layer.id} | ${layer.title} | ${layer.geometry} | key=${layer.layerKey} | fields=${fields || '(none)'}`;
  });
  return {
    system: [
      'You plan GratisGIS items from a description. Reply with one JSON object and no other text.',
      'Shape: {"summary":"","layers":[{"ref":"slug","title":"","geometry":"point|line|polygon","fields":[{"name":"snake","label":"","type":"string|number|boolean|date"}],"reuseItemId":null}],"map":{"title":"","center":[lng,lat],"zoom":12,"pitch":0,"bearing":0,"layers":[{"ref":"slug","color":"#21466e","renderer":null,"extrusion":null}]},"form":{"title":"","layerRef":"slug","questions":[{"id":"slug","type":"text|multiline|number|integer|date|email|geopoint|select-one","label":"","required":true,"choices":[{"value":"a","label":"A"}]}]},"app":{"title":"","widgets":[]},"notDone":[]}',
      'Reuse an existing layer by setting reuseItemId to an id from the catalog. Leave it null to create a new empty layer. Never invent an id.',
      'Include a map when the description is about a map or an app. Include a form when the description collects information. Include an app when the description asks for an app or a viewer. Omit a section by setting it to null.',
      'At most 4 layers, 12 fields, and 12 questions. Field and question ids are lowercase snake_case.',
      'WHAT YOU CAN SET. Map layer renderer: null (one color), {"kind":"class-breaks","field":"<number field>","classes":2-9,"method":"natural|quantile|equal","ramp":"Blues|Greens|Oranges|Reds|Viridis|Spectral"}, or {"kind":"unique-values","field":"<field>","maxValues":2-12}. Name only fields the catalog or your own layer lists, and class-breaks only on a number field. Never write the break values or the colors yourself: they are measured from the data.',
      'Map 3D: set "pitch" (0 to 85, 55 is a good 3D view) and, on a polygon layer, "extrusion":{"field":"<number field>","unit":"meters|feet"} to raise each shape by that field. Without a height field you cannot make a layer 3D. "bearing" is -180 to 180.',
      'App widgets, any of: whats-here, search, legend, layer-list, attribute-table, measure, print, basemap-gallery. Use whats-here when the description asks what is around, near or inside something. An empty list gives the plain viewer. Measure cannot be combined with whats-here, search, layer-list or basemap-gallery.',
      !allowQuestions
        ? 'Do not ask any questions. Reply with the plan.'
        : 'If the description is ambiguous in a way that changes what you would build (two fields could both be the height, or it is not clear which layer), reply instead with {"questions":[{"text":"...","choices":["..."]}]}: 1 to 3 questions, each with 2 to 5 short choices, and nothing else. Ask only when you must. Never ask about something you can reasonably choose.',
      'WHAT YOU CANNOT DO. Everything else: custom icons or labels, filters, charts, popups, editing rules, sharing, themes, scheduled work, and any field that is not in the lists above. Do not guess. Put each such request in "notDone" as one short sentence, such as "Color the roads by speed limit: there is no speed field". Never leave a request out without saying so.',
    ].join('\n'),
    user:
      `Existing layers:\n${lines.join('\n') || '(none)'}\n\nRequest:\n${instruction}` +
      (answers.length > 0
        ? `\n\nAnswers to your questions:\n${answers.map((a) => `Q: ${a.question}\nA: ${a.answer}`).join('\n')}`
        : ''),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The layer ids a plan reuses, as plain text ids only, at most as many as a plan may hold. */
function reuseIds(wire: unknown): string[] {
  const layers = (wire as { layers?: unknown } | null)?.layers;
  if (!Array.isArray(layers)) return [];
  const out: string[] = [];
  for (const layer of layers.slice(0, 4)) {
    const id = (layer as { reuseItemId?: unknown } | null)?.reuseItemId;
    if (typeof id === 'string' && UUID.test(id) && !out.includes(id)) out.push(id);
  }
  return out;
}
