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
  collectDataRefs,
  fieldRefTypeFor,
  pickListRuleRow,
  parseExpression,
  type FeatureField,
  type LayerRule,
  type PickListColumn,
  type PickListEntry,
  type RuleSource,
} from '@gratis-gis/shared-types';
import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../auth/auth-sync.service.js';

/** Names of the tables a set of rules reads. */
export function ruleSourceNames(rules: readonly LayerRule[]): string[] {
  const names = new Set<string>();
  for (const rule of rules) {
    if (rule.enabled === false) continue;
    if (rule.kind === 'link') {
      if (rule.source) names.add(rule.source);
      continue;
    }
    try {
      for (const r of collectDataRefs(parseExpression(rule.expression))) {
        if (r.kind === 'layer') names.add(r.name);
      }
    } catch {
      // An unparseable rule is reported by validateLayerRules.
    }
  }
  return [...names];
}

export interface SourceLoaderDeps {
  findItems(where: Prisma.ItemWhereInput, take: number): Promise<
    Array<{ id: string; title: string; type: string; data: unknown }>
  >;
  visibleWhere(owner: AuthUser): Prisma.ItemWhereInput;
  /**
   * Rows of a layer, or null when it has more than the cap. Omit to
   * load shapes only (the save check needs fields, not rows).
   */
  readFeatures?: (
    itemId: string,
    layerId: string,
  ) => Promise<Array<{ id: unknown; properties: unknown; geometry: unknown }> | null>;
}

/**
 * Resolve each name to a source, or leave it out when the owner cannot
 * read it, it does not exist, or it is over the row cap.
 */
export async function resolveRuleSources(
  deps: SourceLoaderDeps,
  owner: AuthUser,
  names: readonly string[],
): Promise<Map<string, RuleSource | null>> {
  const out = new Map<string, RuleSource | null>();
  if (names.length === 0) return out;
  const items = await deps.findItems(
    {
      AND: [
        {
          OR: names.map((n) => ({ title: { equals: n, mode: 'insensitive' as const } })),
          type: { in: ['pick_list', 'data_layer'] },
          deletedAt: null,
        },
        deps.visibleWhere(owner),
      ],
    },
    names.length * 4,
  );
  for (const name of names) {
    const item = items.find((i) => i.title.toLowerCase() === name.toLowerCase());
    out.set(name, item ? await buildRuleSource(deps, name, item) : null);
  }
  return out;
}

async function buildRuleSource(
  deps: SourceLoaderDeps,
  name: string,
  item: { id: string; type: string; data: unknown },
): Promise<RuleSource | null> {
  const data = item.data as Record<string, unknown> | null;
  if (!data || typeof data !== 'object') return null;
  if (item.type === 'pick_list') return pickListRuleSource(name, data);
  const layers = data.version === 3 && Array.isArray(data.layers) ? (data.layers as Array<Record<string, unknown>>) : [];
  const layer = layers[0];
  if (!layer || typeof layer.id !== 'string') return null;
  const fields = ((Array.isArray(layer.fields) ? layer.fields : []) as FeatureField[]).map((f) => ({
    name: f.name,
    type: fieldRefTypeFor(f.type),
  }));
  if (!deps.readFeatures) return { name, fields, rows: [], features: [] };
  const feats = await deps.readFeatures(item.id, layer.id);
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
