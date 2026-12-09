// SPDX-License-Identifier: AGPL-3.0-or-later
import { z } from 'zod';
import { resolveLayer } from './layer-resolve.js';
import { READ_ONLY, defineTool } from './registry.js';
import { toUntrustedContent } from './results.js';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const TOOLS_CHECKED_MAX = 60;
const FETCH_CONCURRENCY = 6;

/** point, line or polygon for a layer's geometry type; undefined for a table. */
function family(geometryType: unknown): 'point' | 'line' | 'polygon' | undefined {
  const g = String(geometryType ?? '').toLowerCase();
  if (g.includes('point')) return 'point';
  if (g.includes('line')) return 'line';
  if (g.includes('poly')) return 'polygon';
  return undefined;
}

async function inBatches<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

export const listToolsForLayer = defineTool({
  name: 'list_tools_for_layer',
  calls: [
    'GET /api/items',
    'GET /api/items/:id',
  ],
  title: 'Find tools that can run on a layer',
  description:
    'List portal Tool items (saved recipes) that can take a given layer as input, with their ' +
    'parameters, so run_tool is discoverable. A tool matches when it has a layer input that ' +
    'accepts this layer\'s geometry type (or any), or is built for this very layer. Returns ' +
    '{tools:[{id, title, description, why, parameters:[{name, kind, label, required, hint}]}]}. ' +
    'Pass the parameter names to run_tool; feature-source values look like ' +
    '{kind:"data_layer", itemId, layerKey}. Tools that need no layer (OSM lookups, a clicked ' +
    'point) are not listed here: use list_items type=tool for those.',
  input: z.object({
    itemId: z.string().uuid().describe('The data_layer item.'),
    layerKey: z.string().optional().describe('Required when the item holds several layers.'),
  }),
  annotations: READ_ONLY,
  async run(ctx, args) {
    const r = await resolveLayer(ctx.portal, args.itemId, args.layerKey);
    const fam = family(r.layer.geometryType);
    const listing = await ctx.portal.getWithHeaders(
      `/api/items?type=tool&limit=${TOOLS_CHECKED_MAX}`,
    );
    const rows = (Array.isArray(listing.body) ? listing.body : []).filter(isRec);
    const totalHeader = Number(listing.headers.get('x-total-count'));
    const total = Number.isFinite(totalHeader) ? totalHeader : rows.length;

    const details = await inBatches(rows, FETCH_CONCURRENCY, async (row) => {
      try {
        return await ctx.portal.get(`/api/items/${String(row.id)}`);
      } catch {
        return null;
      }
    });

    const tools: Rec[] = [];
    for (const item of details) {
      if (!isRec(item) || !isRec(item.data) || !isRec(item.data.action)) continue;
      const action = item.data.action;
      if (action.kind !== 'recipe') continue;
      const params = (Array.isArray(action.parameters) ? action.parameters : []).filter(isRec);
      let why: string | undefined;
      for (const p of params) {
        if (p.kind !== 'feature-source' || !isRec(p.binding)) continue;
        const b = p.binding;
        const g = p.geometryType;
        const geomOk = g === undefined || g === 'any' || fam === undefined || g === fam;
        if (b.mode === 'hardcoded') {
          const v = isRec(b.value) ? b.value : {};
          if (v.itemId === args.itemId && (v.layerKey === undefined || v.layerKey === r.layer.id)) {
            why = `Built for this layer (${String(p.label ?? p.name)}).`;
            break;
          }
        } else if ((b.mode === 'runtime-host' || b.mode === 'runtime-selection') && geomOk) {
          why = `Takes a layer as "${String(p.name)}" (${g ?? 'any'} geometry).`;
          break;
        }
      }
      if (!why) continue;
      tools.push({
        id: item.id,
        title: item.title,
        description: item.description,
        why,
        output: isRec(action.output) ? action.output.kind : undefined,
        parameters: params
          .filter((p) => !(isRec(p.binding) && p.binding.mode === 'hardcoded'))
          .map((p) => ({
            name: p.name,
            kind: p.kind,
            label: p.label,
            required: p.required,
            hint: p.hint,
          })),
      });
    }
    return toUntrustedContent('gratisgis:list_tools_for_layer', {
      itemId: args.itemId,
      layerKey: r.layer.id,
      geometryType: r.layer.geometryType ?? null,
      tools,
      ...(total > rows.length
        ? { note: `Only the first ${rows.length} of ${total} tools were checked. Use list_items type=tool with a query to narrow.` }
        : {}),
    });
  },
});
