// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The tools an assistant uses to PLAN an edit of existing data. They exist
 * only on a remote connection that has the edit scope while its org allows
 * it, and each posts to the edit door in portal-api. A plan changes
 * nothing: the person opens the portal, sees what would be written, and
 * approves it there. No tool here applies, approves, cancels or undoes.
 */
import { z } from 'zod';
import { defineTool, type ToolContext } from './registry.js';
import { toUntrustedContent } from './results.js';

const DOOR = '/api/assistant-edit-door';

const itemId = z.string().uuid().describe('data_layer item UUID (from list_items).');
const layerKey = z.string().min(1).max(200).describe('Layer key within the item, exactly as describe_layer gives it.');
const requestId = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe('Any unique text for this request. Repeating it returns the same plan instead of making another.');
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const rowIds = z.array(z.string().uuid()).min(1).max(1000).describe('Feature ids (the id fields of query_features rows), at most 1000.');

const COMMON =
  ' This only PLANS the change and writes nothing: the person must open the portal link in the result and approve it. ' +
  'Tell them that, and tell them what you planned. Use describe_layer first for the real field names. ' +
  'Fields that hold GPS review flags, and system fields, cannot be edited. The layer\'s owner must have turned on "Let assistants plan edits" for the layer, or the plan is refused: if it is, tell the person to ask the owner.';

const ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

async function plan(
  { portal }: ToolContext,
  name: string,
  args: { itemId: string; layerKey: string; requestId?: string | undefined },
  operation: Record<string, unknown>,
) {
  const out = await portal.post(`${DOOR}/plan`, {
    itemId: args.itemId,
    layerKey: args.layerKey,
    operation,
    ...(args.requestId ? { requestId: args.requestId } : {}),
  });
  const rec = (typeof out === 'object' && out !== null ? out : {}) as Record<string, unknown>;
  const batchId = typeof rec.batchId === 'string' ? rec.batchId : undefined;
  return toUntrustedContent(`gratisgis:${name}`, {
    ...rec,
    ...(batchId ? { approveUrl: await portal.webUrl(`/assistant/edits/${batchId}`) } : {}),
  });
}

function planTool<S extends z.ZodType>(def: {
  name: string;
  title: string;
  description: string;
  input: S;
  destructive?: boolean;
  operation: (args: z.infer<S>) => Record<string, unknown>;
}) {
  return defineTool({
    name: def.name,
    calls: [`POST ${DOOR}/plan`],
    remoteCalls: [`POST ${DOOR}/plan`],
    title: def.title,
    description: def.description + COMMON,
    input: def.input,
    write: true,
    annotations: { ...ANNOTATIONS, destructiveHint: def.destructive === true },
    async run(ctx, args) {
      const a = args as { itemId: string; layerKey: string; requestId?: string };
      return await plan(ctx, def.name, a, def.operation(args as z.infer<S>));
    },
  });
}

export const planAddField = planTool({
  name: 'plan_add_field',
  title: 'Plan adding a field',
  description: 'Plan a new empty field on a layer. The name is letters, digits and underscores, starting with a letter.',
  input: z.object({
    itemId,
    layerKey,
    requestId,
    name: z.string().min(1).max(60),
    type: z.enum(['number', 'string', 'boolean']),
    label: z.string().max(120).optional(),
  }),
  operation: (a) => ({ kind: 'add_field', field: { name: a.name, type: a.type, ...(a.label ? { label: a.label } : {}) } }),
});

export const planCalculateField = planTool({
  name: 'plan_calculate_field',
  title: 'Plan calculating a field',
  description:
    'Plan filling or replacing one field on EVERY row of a layer from an expression over the row\'s other fields, written with {{field}} names. Works on layers of any size (200,000 rows and more).',
  input: z.object({
    itemId,
    layerKey,
    requestId,
    field: z.string().min(1).max(60).describe('The field to write.'),
    expression: z.string().min(1).max(2000).describe('For example {{depth}} * 0.3048 or if({{n}} > 3, "high", "low").'),
    outputType: z.enum(['number', 'string', 'boolean']),
  }),
  operation: (a) => ({ kind: 'calculate_field', field: a.field, expression: a.expression, outputType: a.outputType }),
});

export const planMapValues = planTool({
  name: 'plan_map_values',
  title: 'Plan replacing values by a table',
  description:
    'Plan replacing the values of a field using a lookup table (old value to new value). Rows whose value is not in the table are left alone.',
  input: z.object({
    itemId,
    layerKey,
    requestId,
    field: z.string().min(1).max(60).describe('The field to write.'),
    sourceField: z.string().min(1).max(60).optional().describe('The field whose value is looked up. Default: the same field.'),
    mapping: z.record(z.string(), scalar).describe('Old value to new value. At most 5000 entries.'),
  }),
  operation: (a) => ({
    kind: 'map_values',
    field: a.field,
    ...(a.sourceField ? { sourceField: a.sourceField } : {}),
    mapping: a.mapping,
  }),
});

export const planUpdateWhere = planTool({
  name: 'plan_update_where',
  title: 'Plan setting a value where a condition holds',
  description: 'Plan setting one field to one value on every row where a true/false expression holds, for example {{status}} = "open".',
  input: z.object({
    itemId,
    layerKey,
    requestId,
    field: z.string().min(1).max(60),
    where: z.string().min(1).max(2000),
    value: scalar,
  }),
  operation: (a) => ({ kind: 'update_where', field: a.field, where: a.where, value: a.value }),
});

export const planUpdateRows = planTool({
  name: 'plan_update_rows',
  title: 'Plan changing named rows',
  description:
    'Plan changing fields on rows you name by id (at most 1000). A blank value is refused unless allowClearing is true, and then the person is asked to confirm.',
  input: z.object({
    itemId,
    layerKey,
    requestId,
    ids: rowIds,
    set: z.record(z.string(), scalar).describe('Field name to new value.'),
    allowClearing: z.boolean().optional(),
  }),
  operation: (a) => ({ kind: 'update_rows', ids: a.ids, set: a.set, ...(a.allowClearing ? { allowClearing: true } : {}) }),
});

export const planAddRows = planTool({
  name: 'plan_add_rows',
  title: 'Plan adding rows',
  description:
    'Plan adding new rows to an existing layer (at most 1000). The portal assigns each row its id; do not send one.',
  input: z.object({
    itemId,
    layerKey,
    requestId,
    features: z
      .array(
        z.object({
          properties: z.record(z.string(), z.unknown()),
          geometry: z.record(z.string(), z.unknown()).nullable().optional().describe('GeoJSON geometry, or omit for a row with no location.'),
        }),
      )
      .min(1)
      .max(1000),
  }),
  operation: (a) => ({ kind: 'add_rows', features: a.features }),
});

export const planDeleteRows = planTool({
  name: 'plan_delete_rows',
  title: 'Plan deleting named rows',
  description:
    'Plan deleting rows you name by id (at most 1000). Rows that have related records are not deleted. The person is always asked to confirm a delete, and can undo it afterwards.',
  input: z.object({ itemId, layerKey, requestId, ids: rowIds }),
  destructive: true,
  operation: (a) => ({ kind: 'delete_rows', ids: a.ids }),
});

export const getEditStatus = defineTool({
  name: 'get_edit_status',
  calls: [`POST ${DOOR}/status`],
  remoteCalls: [`POST ${DOOR}/status`],
  title: 'Check a planned edit',
  description:
    'Where a plan you made stands: waiting for the person, queued, running (with rows done), applied, partly applied, or cancelled. Only plans made by this connection.',
  input: z.object({ batchId: z.string().uuid() }),
  write: true,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run({ portal }, args) {
    return toUntrustedContent('gratisgis:get_edit_status', await portal.post(`${DOOR}/status`, { batchId: args.batchId }));
  },
});

export const EDIT_TOOLS = [
  planAddField,
  planCalculateField,
  planMapValues,
  planUpdateWhere,
  planUpdateRows,
  planAddRows,
  planDeleteRows,
  getEditStatus,
];
