// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  mentionsOldName,
  renameInTemplate,
  rewriteFieldReferences,
  type FieldRenameTarget,
} from './field-rename-references.js';

const ITEM = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const t: FieldRenameTarget = { itemId: ITEM, layerId: 'L1', from: 'status', to: 'condition', onlyLayer: false };

describe('renameInTemplate', () => {
  it('follows plain and formatted placeholders only', () => {
    expect(renameInTemplate('{{status}} / {{ status | upper }} / {{status_x}} / status', 'status', 'condition')).toBe(
      '{{condition}} / {{ condition | upper }} / {{status_x}} / status',
    );
  });
});

function mapWith(layer: Record<string, unknown>) {
  return { type: 'map', data: { layers: [layer] } };
}
const base = (over: Record<string, unknown> = {}) => ({
  id: 'a',
  source: { kind: 'data-layer', itemId: ITEM, layerKey: 'L1' },
  renderer: { kind: 'unique-values', field: 'status', categories: [] },
  filter: { combinator: 'all', clauses: [{ field: 'status', op: '==', value: 'x' }, { field: '_global_id', op: 'in', value: '1' }] },
  timeFilter: null,
  popup: { enabled: true, mode: 'picked', fields: ['name', 'status'], titleTemplate: '{{status}}', bodyTemplate: '' },
  labels: { enabled: true, template: '{{ status }}' },
  search: { enabled: true, fields: ['status'], labelTemplate: '' },
  style: { point: { heightField: 'status' } },
  ...over,
});

describe('rewriteFieldReferences: maps', () => {
  it('moves every place a layer names the field', () => {
    const out = rewriteFieldReferences(mapWith(base()), t);
    expect(out.changed).toBe(true);
    const l = (out.data as { layers: Array<Record<string, unknown>> }).layers[0] as any;
    expect(l.renderer.field).toBe('condition');
    expect(l.filter.clauses[0].field).toBe('condition');
    expect(l.filter.clauses[1].field).toBe('_global_id');
    expect(l.popup.fields).toEqual(['name', 'condition']);
    expect(l.popup.titleTemplate).toBe('{{condition}}');
    expect(l.labels.template).toBe('{{ condition }}');
    expect(l.search.fields).toEqual(['condition']);
    expect(l.style.point.heightField).toBe('condition');
  });

  it('moves the names a feature panel layout holds', () => {
    const panel = {
      headerPhoto: 'first',
      subtitleTemplate: '{{status}} \u00b7 {{ id }}',
      keyFacts: [{ field: 'status' }, { field: 'acres' }],
      tabs: [{ id: 't', label: 'x', fields: ['name', 'status'] }, { id: 'u', label: 'y', fields: ['acres'] }],
      source: { mode: 'fields', textField: 'status', dateField: 'sale_date' },
    };
    const layer = base({ popup: { enabled: true, mode: 'panel', fields: [], titleTemplate: '{{status}}', bodyTemplate: '', panel } });
    const out = rewriteFieldReferences(mapWith(layer), t);
    expect(out.changed).toBe(true);
    const p = ((out.data as { layers: Array<Record<string, any>> }).layers[0] as any).popup.panel;
    expect(((out.data as any).layers[0] as any).popup.titleTemplate).toBe('{{condition}}');
    expect(p.subtitleTemplate).toBe('{{condition}} \u00b7 {{ id }}');
    expect(p.keyFacts).toEqual([{ field: 'condition' }, { field: 'acres' }]);
    expect(p.tabs[0].fields).toEqual(['name', 'condition']);
    expect(p.tabs[1].fields).toEqual(['acres']);
    expect(p.source).toEqual({ mode: 'fields', textField: 'condition', dateField: 'sale_date' });
    expect(out.changes.join(' ')).toMatch(/panel/);
  });

  it('does not touch the input', () => {
    const input = mapWith(base());
    const copy = JSON.stringify(input);
    rewriteFieldReferences(input, t);
    expect(JSON.stringify(input)).toBe(copy);
  });

  it('leaves layers of another layer or item alone', () => {
    const other = base({ source: { kind: 'data-layer', itemId: OTHER, layerKey: 'L1' } });
    const sibling = base({ source: { kind: 'data-layer', itemId: ITEM, layerKey: 'L2' } });
    expect(rewriteFieldReferences({ type: 'map', data: { layers: [other, sibling] } }, t).changed).toBe(false);
  });

  it('treats a missing layerKey as the item\'s only layer', () => {
    const noKey = base({ source: { kind: 'data-layer', itemId: ITEM } });
    expect(rewriteFieldReferences(mapWith(noKey), t).changed).toBe(false);
    expect(rewriteFieldReferences(mapWith(noKey), { ...t, onlyLayer: true }).changed).toBe(true);
  });

  it('moves the parent key of a relate that points at the layer', () => {
    const child = base({
      renderer: { kind: 'simple' },
      filter: null,
      popup: { enabled: false, mode: 'all', fields: [], titleTemplate: '', bodyTemplate: '' },
      labels: { enabled: false, template: '' },
      search: { enabled: false, fields: [], labelTemplate: '' },
      style: {},
      source: {
        kind: 'data-layer',
        itemId: OTHER,
        layerKey: 'C',
        via: { myField: 'status', parentField: 'status', parentItemId: ITEM, parentLayerId: 'L1' },
      },
    });
    const out = rewriteFieldReferences(mapWith(child), t);
    const via = (out.data as any).layers[0].source.via;
    expect(via.parentField).toBe('condition');
    expect(via.myField).toBe('status');
  });

  it('reports no change when nothing names the field', () => {
    const l = base({ renderer: { kind: 'simple' }, filter: null, popup: { enabled: false, mode: 'all', fields: [], titleTemplate: '', bodyTemplate: '' }, labels: { enabled: false, template: '' }, search: { enabled: false, fields: [], labelTemplate: '' }, style: {} });
    expect(rewriteFieldReferences(mapWith(l), t).changed).toBe(false);
  });
});

describe('rewriteFieldReferences: forms', () => {
  const form = (qs: unknown[], extra: Record<string, unknown> = {}) => ({
    type: 'form',
    data: { questions: qs, linkedLayerId: ITEM, linkedLayerKey: 'L1', ...extra },
  });
  it('rewrites an explicit column and makes an implicit one explicit', () => {
    const out = rewriteFieldReferences(
      form([
        { id: 'q1', type: 'text', bindTo: { column: 'status' } },
        { id: 'status', type: 'text' },
        { id: 'other', type: 'text', bindTo: { column: 'name' } },
        { id: 'grp', type: 'group', children: [{ id: 'q9', type: 'text', bindTo: { column: 'status' } }] },
      ]),
      t,
    );
    const qs = (out.data as any).questions;
    expect(qs[0].bindTo.column).toBe('condition');
    expect(qs[1].id).toBe('status');
    expect(qs[1].bindTo.column).toBe('condition');
    expect(qs[2].bindTo.column).toBe('name');
    expect(qs[3].children[0].bindTo.column).toBe('condition');
  });
  it('ignores a form linked to another layer', () => {
    const f = { type: 'form', data: { questions: [{ id: 'status', type: 'text' }], linkedLayerId: OTHER } };
    expect(rewriteFieldReferences(f, t).changed).toBe(false);
  });
  it('follows a repeat group bound to the layer item', () => {
    const f = {
      type: 'form',
      data: {
        questions: [{ id: 'r', type: 'repeat', children: [{ id: 'c', type: 'text', bindTo: { layerItemId: ITEM, layerKey: 'L1', column: 'status' } }] }],
        linkedLayerId: OTHER,
      },
    };
    expect((rewriteFieldReferences(f, t).data as any).questions[0].children[0].bindTo.column).toBe('condition');
  });
});

describe('rewriteFieldReferences: editors and apps', () => {
  it('moves editable fields and template presets', () => {
    const e = {
      type: 'editor',
      data: {
        targets: [
          { dataLayerId: ITEM, layerKey: 'L1', editableFields: ['name', 'status'], templates: [{ id: 't', presetAttributes: { status: 'ok', name: 'n' } }] },
          { dataLayerId: OTHER, layerKey: 'L1', editableFields: ['status'], templates: [] },
        ],
      },
    };
    const d = rewriteFieldReferences(e, t).data as any;
    expect(d.targets[0].editableFields).toEqual(['name', 'condition']);
    expect(d.targets[0].templates[0].presetAttributes).toEqual({ condition: 'ok', name: 'n' });
    expect(d.targets[1].editableFields).toEqual(['status']);
  });

  it('moves widget fields only for widgets bound to the layer', () => {
    const app = {
      type: 'web_app',
      data: {
        template: 'custom',
        config: {
          template: 'custom',
          custom: {
            sources: [
              { id: 's1', layer: { dataLayerId: ITEM, layerKey: 'L1' }, where: { combinator: 'all', clauses: [{ field: 'status', op: '==', value: 'a' }] } },
              { id: 's2', layer: { dataLayerId: OTHER, layerKey: 'L1' } },
            ],
            pages: [
              {
                id: 'p',
                title: 'P',
                widgets: [
                  { id: 'w1', kind: 'chart', config: { sourceId: 's1', groupBy: 'x', field: 'status', valueField: 'status' } },
                  { id: 'w2', kind: 'chart', config: { sourceId: 's2', field: 'status' } },
                  { id: 'w3', kind: 'chart', config: { sourceId: 's2', field: 'z', selectionTarget: { sourceId: 's1', field: 'status' } } },
                ],
              },
            ],
          },
        },
      },
    };
    const out = rewriteFieldReferences(app, t);
    const c = (out.data as any).config.custom;
    expect(c.sources[0].where.clauses[0].field).toBe('condition');
    expect(c.pages[0].widgets[0].config.field).toBe('condition');
    expect(c.pages[0].widgets[0].config.valueField).toBe('condition');
    expect(c.pages[0].widgets[1].config.field).toBe('status');
    expect(c.pages[0].widgets[2].config.selectionTarget.field).toBe('condition');
  });
});

describe('more places', () => {
  it('follows chart group-by, weight-by and the Arcade spellings', () => {
    const app = {
      type: 'web_app',
      data: { pages: [{ id: 'p', title: 'P', widgets: [{ id: 'c', config: { sourceId: 's1', groupBy: 'status', weightBy: 'status' } }] }], sources: [{ id: 's1', layer: { dataLayerId: ITEM, layerKey: 'L1' } }] },
    };
    const d = rewriteFieldReferences(app, t).data as any;
    expect(d.pages[0].widgets[0].config).toMatchObject({ groupBy: 'condition', weightBy: 'condition' });
    const m = mapWith(base({ expressions: [{ name: 'e', expression: '$feature.status + $feature["status"] + $feature[\'status\'] + {{status}} + $feature.status_x' }] }));
    const e = (rewriteFieldReferences(m, t).data as any).layers[0].expressions[0].expression;
    expect(e).toBe('$feature.condition + $feature["condition"] + $feature[\'condition\'] + {{condition}} + $feature.status_x');
  });

  it('follows a geocoder built on the layer', () => {
    const g = {
      type: 'geocoding_service',
      data: { sourceLayerId: ITEM, sourceSublayerId: 'L1', searchFields: [{ name: 'status' }, { name: 'x' }], resultFields: ['status'], labelTemplate: '{status}, {x} {{status}}' },
    };
    const d = rewriteFieldReferences(g, t).data as any;
    expect(d.searchFields[0].name).toBe('condition');
    expect(d.resultFields).toEqual(['condition']);
    expect(d.labelTemplate).toBe('{condition}, {x} {{status}}');
    expect(rewriteFieldReferences({ ...g, data: { ...g.data, sourceSublayerId: 'L2' } }, t).changed).toBe(false);
  });
});

describe('derived layers and report templates', () => {
  const derived = (pipeline: unknown[], source: unknown = { kind: 'data_layer', itemId: ITEM, layerKey: 'L1' }) => ({
    type: 'derived_layer',
    data: { version: 1, source, pipeline, featureLimit: 10, outputSchema: [], bbox: [] },
  });

  it('follows the source column through the steps that read it', () => {
    const out = rewriteFieldReferences(
      derived([
        { tool: 'filter', params: { expression: '{{status}} == \'a\'' } },
        { tool: 'buffer', params: { mode: 'field', field: 'status', unit: 'meters', cachedMaxMeters: 1 } },
        { tool: 'top-n', params: { field: 'status', n: 3, direction: 'desc' } },
      ]),
      t,
    );
    const p = (out.data as any).pipeline;
    expect(p[0].params.expression).toBe("{{condition}} == 'a'");
    expect(p[1].params.field).toBe('condition');
    expect(p[2].params.field).toBe('condition');
    expect(out.carryOn).toEqual([{ from: 'status', to: 'condition' }]);
  });

  it('stops following the name once a step defines it afresh', () => {
    const out = rewriteFieldReferences(
      derived([
        { tool: 'calculate-field', params: { outputName: 'condition', outputType: 'number', expression: '{{status}} + 1' } },
        { tool: 'top-n', params: { field: 'status', n: 3, direction: 'desc' } },
      ]),
      t,
    );
    const p = (out.data as any).pipeline;
    expect(p[0].params.expression).toBe('{{condition}} + 1');
    expect(p[1].params.field).toBe('status');
    expect(out.carryOn).toEqual([]);
  });

  it('keeps later references to a name a step recalculated in place', () => {
    const out = rewriteFieldReferences(
      derived([
        { tool: 'filter', params: { expression: '{{status}} > 1' } },
        { tool: 'calculate-field', params: { outputName: 'status', outputType: 'number', expression: '{{status}} * 2' } },
        { tool: 'top-n', params: { field: 'status', n: 3, direction: 'desc' } },
      ]),
      t,
    );
    const p = (out.data as any).pipeline;
    expect(p[0].params.expression).toBe('{{condition}} > 1');
    expect(p[1].params.expression).toBe('{{condition}} * 2');
    expect(p[2].params.field).toBe('status');
    expect(out.carryOn).toEqual([{ from: 'status', to: 'condition' }]);
  });

  it('ends the walk at a dissolve', () => {
    const out = rewriteFieldReferences(
      derived([{ tool: 'dissolve', params: {} }, { tool: 'top-n', params: { field: 'status', n: 3, direction: 'desc' } }]),
      t,
    );
    expect(out.changed).toBe(false);
    expect(out.carryOn).toEqual([]);
  });

  it('names the joined column that changes when the renamed layer is joined in', () => {
    const join = { tool: 'spatial-join', params: { otherSource: { kind: 'data_layer', itemId: ITEM, layerKey: 'L1' }, predicate: 'within', attributeStrategy: 'first', attrsToKeep: ['status'], attrPrefix: 'j_' } };
    const out = rewriteFieldReferences(derived([join], { kind: 'data_layer', itemId: OTHER }), t);
    expect(out.carryOn).toEqual([{ from: 'j_status', to: 'j_condition' }]);
  });

  it('follows an aggregate group-by but not its outputs', () => {
    const out = rewriteFieldReferences(
      derived([
        { tool: 'aggregate', params: { groupBy: ['status'], aggs: [{ field: 'status', op: 'count', outputName: 'n' }] } },
        { tool: 'top-n', params: { field: 'status', n: 3, direction: 'desc' } },
      ]),
      t,
    );
    const p = (out.data as any).pipeline;
    expect(p[0].params.groupBy).toEqual(['condition']);
    expect(p[0].params.aggs[0].field).toBe('condition');
    expect(p[1].params.field).toBe('condition');
    expect(out.carryOn).toEqual([{ from: 'status', to: 'condition' }]);
    const dropped = rewriteFieldReferences(
      derived([{ tool: 'aggregate', params: { groupBy: ['name'], aggs: [{ field: 'status', op: 'sum', outputName: 'n' }] } }]),
      t,
    );
    expect(dropped.carryOn).toEqual([]);
    expect((dropped.data as any).pipeline[0].params.aggs[0].field).toBe('condition');
  });

  it('follows the columns a join keeps from the renamed layer, and leaves other sources alone', () => {
    const join = { tool: 'spatial-join', params: { otherSource: { kind: 'data_layer', itemId: ITEM, layerKey: 'L1' }, predicate: 'within', attributeStrategy: 'first', attrsToKeep: ['status', 'x'] } };
    const out = rewriteFieldReferences(derived([join], { kind: 'data_layer', itemId: OTHER }), t);
    expect((out.data as any).pipeline[0].params.attrsToKeep).toEqual(['condition', 'x']);
    expect(rewriteFieldReferences(derived([{ tool: 'top-n', params: { field: 'status', n: 1, direction: 'asc' } }], { kind: 'data_layer', itemId: OTHER }), t).changed).toBe(false);
  });

  it('matches a report on a derived layer whatever key it names', () => {
    const r = { type: 'report_template', data: { sources: [{ itemId: ITEM, layerKey: 'out' }], body: '{{status}}', page: {} } };
    expect(rewriteFieldReferences(r, { ...t, layerId: '', onlyLayer: true }).changed).toBe(true);
  });

  it('follows a report template\'s placeholders and expressions', () => {
    const r = {
      type: 'report_template',
      data: { sources: [{ itemId: ITEM, layerKey: 'L1' }], body: 'A {{status}} B {{= upper({{status}}) + $feature.status }} C {{status_x}}', page: {} },
    };
    expect((rewriteFieldReferences(r, t).data as any).body).toBe('A {{condition}} B {{= upper({{condition}}) + $feature.condition }} C {{status_x}}');
    expect(rewriteFieldReferences({ ...r, data: { ...r.data, sources: [{ itemId: OTHER, layerKey: 'L1' }] } }, t).changed).toBe(false);
  });
});

describe('mentionsOldName', () => {
  it('sees a value, a key and a template, not a longer name', () => {
    expect(mentionsOldName({ a: { field: 'status' } }, 'status')).toBe(true);
    expect(mentionsOldName({ status: 1 }, 'status')).toBe(true);
    expect(mentionsOldName({ text: 'x {{status}}' }, 'status')).toBe(true);
    expect(mentionsOldName({ field: 'status_2' }, 'status')).toBe(false);
  });
});
