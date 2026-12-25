// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Finds the tables a layer's rules read, by the name the rule uses.
 * Shared by the write path (rows needed) and the save check (only the
 * shape of the source is needed). A source is a pick list or a data
 * layer the layer's OWNER can read, by title, so two editors are held
 * to the same rules and a rule cannot be used to read what its author
 * could not.
 */
import {
  fieldRefTypeFor,
  pickListRuleRow,
  ruleSourceNames,
  type FeatureField,
  type LayerRule,
  type PickListColumn,
  type PickListEntry,
  type RuleSource,
} from '@gratis-gis/shared-types';
import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { pinFor, validPin, type LayerPins, type RulePin } from './layer-rule-pins.js';

export { ruleSourceNames };

/** The slice of Prisma the label lookup needs. */
export interface RawQueryClient {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

/**
 * Ids of the org's live data layer items that have a sublayer whose label,
 * lower-cased, is one of `labels`. Scoped to the org, uncapped, done in the
 * database; callers apply the owner's visibility on the ids afterwards. The
 * enum value is 'data-layer' (ItemType.data_layer is mapped to it).
 */
export async function itemIdsWithSublayerLabel(
  prisma: RawQueryClient,
  orgId: string,
  labels: readonly string[],
): Promise<string[]> {
  if (labels.length === 0) return [];
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id::text AS id FROM item
    WHERE org_id = ${orgId}::uuid AND type = 'data-layer' AND deleted_at IS NULL
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(data_json->'layers') = 'array' THEN data_json->'layers' ELSE '[]'::jsonb END
        ) l
        WHERE lower(l->>'label') = ANY(${[...labels]}::text[])
      )`;
  return rows.map((r) => r.id);
}

export interface SourceLoaderDeps {
  /** Items matching `where`, newest first (a stable order), at most `take`. */
  findItems(where: Prisma.ItemWhereInput, take: number): Promise<
    Array<{ id: string; title: string; type: string; data: unknown; deletedAt?: Date | null }>
  >;
  visibleWhere(owner: AuthUser): Prisma.ItemWhereInput;
  /**
   * Ids of the org's live data layer items that have a sublayer whose label
   * (lower-cased) is one of `labels`. Done in the database so no cap is needed;
   * visibility is applied afterwards on these ids.
   */
  itemIdsWithSublayerLabel(orgId: string, labels: readonly string[]): Promise<string[]>;
  /**
   * Rows of a layer, or null when it has more than the cap. Omit to
   * load shapes only (the save check needs fields, not rows).
   */
  readFeatures?: (
    itemId: string,
    layerId: string,
  ) => Promise<Array<{ id: unknown; properties: unknown; geometry: unknown }> | null>;
  /**
   * True when `owner` reads only part of this layer (an area or own-rows
   * limit). A rule would read every row, so such a layer is not a source.
   * Omit to skip the check (the save check reads shapes only).
   */
  readsPartOfLayer?: (owner: AuthUser, itemId: string, layerId: string) => Promise<boolean>;
}

/** How one name came out: the source (or none), and the pin it matched. */
export interface ResolvedSource {
  source: RuleSource | null;
  /** What the name resolved to, to record as a pin. Set whenever `source` is set, or the name was unambiguous. */
  pin?: RulePin;
  /**
   * `refused`: the pinned item still exists but fails a check, so nothing is read.
   * `fell-back`: the pinned item is gone or in the trash and the name found exactly one other.
   */
  note?: 'refused' | 'fell-back';
}

/**
 * Resolve each name to a source, or leave it out when the owner cannot
 * read it, it does not exist, or it is over the row cap.
 */
export async function resolveRuleSources(
  deps: SourceLoaderDeps,
  owner: AuthUser,
  names: readonly string[],
  pins: LayerPins = {},
): Promise<Map<string, RuleSource | null>> {
  const detailed = await resolveRuleSourcesDetailed(deps, owner, names, pins);
  const out = new Map<string, RuleSource | null>();
  for (const [name, r] of detailed) out.set(name, r.source);
  return out;
}

/**
 * The same, with what each name matched. A name with a pin is looked up by the
 * pinned id (same org, not trashed, visible to `owner`, still the recorded
 * kind and sublayer) and never by name while that item exists. When the item
 * is gone or in the trash the name is tried, and counts only when it finds
 * exactly one item that passes the same checks.
 */
export async function resolveRuleSourcesDetailed(
  deps: SourceLoaderDeps,
  owner: AuthUser,
  names: readonly string[],
  pins: LayerPins = {},
): Promise<Map<string, ResolvedSource>> {
  const out = new Map<string, ResolvedSource>();
  const byName: string[] = [];
  const fellBack = new Set<string>();
  for (const name of names) {
    const pin = pinFor(pins, name);
    if (!pin) {
      byName.push(name);
      continue;
    }
    const pinned = await resolvePinned(deps, owner, name, pin);
    if (pinned === 'gone') {
      byName.push(name);
      fellBack.add(name);
    } else out.set(name, pinned);
  }
  const named = await resolveByName(deps, owner, byName);
  for (const [name, r] of named) {
    out.set(name, fellBack.has(name) && r.source ? { ...r, note: 'fell-back' } : r);
  }
  return out;
}

async function resolvePinned(
  deps: SourceLoaderDeps,
  owner: AuthUser,
  name: string,
  pin: RulePin,
): Promise<ResolvedSource | 'gone'> {
  // Never look up an item with no id or kind: a missing value in the filter would match anything.
  if (!validPin(pin)) return { source: null, note: 'refused' };
  const here = { id: pin.itemId, orgId: owner.orgId };
  const [live] = await deps.findItems(
    { AND: [{ ...here, type: pin.kind, deletedAt: null }, deps.visibleWhere(owner)] },
    1,
  );
  if (!live) {
    // Gone or trashed (or never in this org): fall back to the name. Still
    // there but not readable, shared, or the recorded kind: an access
    // change, so nothing is read.
    const [any] = await deps.findItems({ ...here }, 1);
    if (!any || any.deletedAt) return 'gone';
    return { source: null, note: 'refused' };
  }
  if (pin.kind === 'pick_list') {
    const source = await buildRuleSource(deps, name, live);
    return source ? { source, pin } : { source: null, note: 'refused' };
  }
  const layer = sublayersOf(live.data).find((l) => l.id === pin.layerId);
  if (!layer) return { source: null, note: 'refused' };
  const source = await buildLayerSource(deps, owner, name, live.id, layer);
  return source ? { source, pin } : { source: null, note: 'refused' };
}

async function resolveByName(
  deps: SourceLoaderDeps,
  owner: AuthUser,
  names: readonly string[],
): Promise<Map<string, ResolvedSource>> {
  const out = new Map<string, ResolvedSource>();
  if (names.length === 0) return out;
  const visible = deps.visibleWhere(owner);
  const byTitle = await deps.findItems(
    {
      AND: [
        {
          OR: names.map((n) => ({ title: { equals: n, mode: 'insensitive' as const } })),
          type: { in: ['pick_list', 'data_layer'] },
          deletedAt: null,
        },
        visible,
      ],
    },
    names.length * 8,
  );
  // Sublayer labels live inside an item's data, so the database finds the items
  // that carry one of the labels; the owner's visibility is applied on those ids.
  const labelIds = await deps.itemIdsWithSublayerLabel(
    owner.orgId,
    names.map((n) => n.toLowerCase()),
  );
  const layerItems =
    labelIds.length === 0
      ? []
      : await deps.findItems({ AND: [{ id: { in: labelIds } }, { type: 'data_layer', deletedAt: null }, visible] }, labelIds.length);
  const layerPin = (itemId: string, layerId: string): RulePin => ({ itemId, kind: 'data_layer', layerId });
  for (const name of names) {
    const lower = name.toLowerCase();
    // Same order as the devices: an exact layer label wins; an item title
    // counts only when it names one layer (every sublayer of an item shares
    // the title, so guessing among them would test the wrong layer).
    const labelled = layerItems.flatMap((item) =>
      sublayersOf(item.data)
        .filter((l) => typeof l.label === 'string' && l.label.toLowerCase() === lower)
        .map((l) => ({ item, layer: l })),
    );
    if (labelled.length > 1) {
      out.set(name, { source: null }); // two layers share the label: refuse to guess
      continue;
    }
    if (labelled.length === 1) {
      const { item, layer } = labelled[0]!;
      out.set(name, {
        source: await buildLayerSource(deps, owner, name, item.id, layer),
        pin: layerPin(item.id, layer.id),
      });
      continue;
    }
    const titled = byTitle.filter((i) => i.title.toLowerCase() === lower);
    const layerTitled = titled.filter((i) => i.type === 'data_layer');
    const picks = titled.filter((i) => i.type === 'pick_list');
    const layerCount = layerTitled.reduce((n, i) => n + sublayersOf(i.data).length, 0);
    if (layerTitled.length > 0) {
      if (layerCount !== 1 || picks.length > 0) {
        out.set(name, { source: null }); // several layers or tables answer to this title
        continue;
      }
      const item = layerTitled[0]!;
      const layer = sublayersOf(item.data)[0]!;
      out.set(name, {
        source: await buildLayerSource(deps, owner, name, item.id, layer),
        pin: layerPin(item.id, layer.id),
      });
      continue;
    }
    if (picks.length === 1) {
      out.set(name, {
        source: await buildRuleSource(deps, name, picks[0]!),
        pin: { itemId: picks[0]!.id, kind: 'pick_list' },
      });
      continue;
    }
    out.set(name, { source: null });
  }
  return out;
}

function sublayersOf(data: unknown): Array<Record<string, unknown> & { id: string }> {
  const d = data as { version?: unknown; layers?: unknown } | null;
  if (!d || d.version !== 3 || !Array.isArray(d.layers)) return [];
  return (d.layers as Array<Record<string, unknown>>).filter(
    (l): l is Record<string, unknown> & { id: string } => !!l && typeof l.id === 'string',
  );
}

async function buildLayerSource(
  deps: SourceLoaderDeps,
  owner: AuthUser,
  name: string,
  itemId: string,
  layer: Record<string, unknown> & { id: string },
): Promise<RuleSource | null> {
  const fields = ((Array.isArray(layer.fields) ? layer.fields : []) as FeatureField[]).map((f) => ({
    name: f.name,
    type: fieldRefTypeFor(f.type),
  }));
  if (!deps.readFeatures) return { name, fields, rows: [], features: [] };
  // A rule reads every row of its source, so a layer the owner sees only
  // part of cannot be one: it would show rows the owner's share hides.
  if (deps.readsPartOfLayer && (await deps.readsPartOfLayer(owner, itemId, layer.id))) return null;
  const feats = await deps.readFeatures(itemId, layer.id);
  if (!feats) return null;
  return {
    name,
    fields,
    rows: [],
    features: feats.map((f) => ({
      id: String(f.id),
      properties: f.properties as Record<string, unknown>,
      geometry: f.geometry,
    })),
  };
}

async function buildRuleSource(
  deps: SourceLoaderDeps,
  name: string,
  item: { id: string; type: string; data: unknown },
): Promise<RuleSource | null> {
  const data = item.data as Record<string, unknown> | null;
  if (!data || typeof data !== 'object') return null;
  if (item.type === 'pick_list') return { ...pickListRuleSource(name, data), itemId: item.id };
  return null;
}

/** A pick list as a rule source: the built-in columns plus the declared extra ones. */
export function pickListRuleSource(name: string, data: Record<string, unknown>): RuleSource {
  const entries = (Array.isArray(data.entries) ? data.entries : []).filter(
    (e): e is PickListEntry => !!e && typeof e === 'object',
  );
  const columns = (Array.isArray(data.columns) ? data.columns : []) as PickListColumn[];
  const keys = new Set<string>(['code', 'label', 'description']);
  for (const c of columns) if (c && typeof c.key === 'string') keys.add(c.key);
  return {
    name,
    fields: [...keys].map((k) => ({ name: k, type: 'string' as const })),
    rows: entries.map((e) => pickListRuleRow(e, columns)),
  };
}
