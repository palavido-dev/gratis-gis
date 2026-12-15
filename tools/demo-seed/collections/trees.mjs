// SPDX-License-Identifier: AGPL-3.0-or-later
// Street Tree Inventory: points with an Inspections table beneath them.
import {
  makeRng, daysAgo, isoDateTime, besideLine,
  text, num, int, bool, dateTime, multi, coded, range, pickRef,
  ref, val, call, eq, gt, gte, lt, and, or, oneOf, ladder,
  mapLayer, CONDITION_COLORS,
} from '../lib/util.mjs';
import { STREETS, INSPECTORS } from '../lib/places.mjs';

const SPECIES = [
  ['Red maple', 'Red maple (Acer rubrum)'],
  ['Willow oak', 'Willow oak (Quercus phellos)'],
  ['Pin oak', 'Pin oak (Quercus palustris)'],
  ['Northern red oak', 'Northern red oak (Quercus rubra)'],
  ['Honeylocust', 'Honeylocust (Gleditsia triacanthos)'],
  ['Callery pear', 'Callery pear (Pyrus calleryana)'],
  ['Ginkgo', 'Ginkgo (Ginkgo biloba)'],
  ['London planetree', 'London planetree (Platanus x acerifolia)'],
  ['Littleleaf linden', 'Littleleaf linden (Tilia cordata)'],
  ['Zelkova', 'Japanese zelkova (Zelkova serrata)'],
  ['Crape myrtle', 'Crape myrtle (Lagerstroemia indica)'],
  ['Eastern redbud', 'Eastern redbud (Cercis canadensis)'],
  ['Tulip poplar', 'Tulip poplar (Liriodendron tulipifera)'],
  ['Sweetgum', 'Sweetgum (Liquidambar styraciflua)'],
];
// The species list carries two extra columns, read from the label's "Common (Latin)" form,
// so a layer rule can fill a tree's names from its species.
const speciesNames = (label) => {
  const m = /^(.*) \((.*)\)$/.exec(label);
  return { common_name: m ? m[1] : label, latin_name: m ? m[2] : '' };
};
const DEFECTS = [
  ['dead_limbs', 'Dead limbs'],
  ['cavity', 'Cavity or decay'],
  ['lean', 'Trunk lean'],
  ['girdling', 'Girdling roots'],
  ['wires', 'In the utility lines'],
  ['heaving', 'Lifting the sidewalk'],
  ['pest', 'Pest or disease'],
];
const ACTIONS = ['None', 'Monitor', 'Prune', 'Remove', 'Stump grind', 'Replant'];
const RISK = ['Low', 'Moderate', 'High', 'Extreme'];
const CONDITIONS = CONDITION_COLORS.map(([c]) => c);

export default {
  key: 'trees',
  title: 'Street Tree Inventory',

  pickLists: [
    {
      key: 'species',
      title: 'Street tree species',
      description: 'Common street trees, with the botanical name in the label. Shared by the tree form and the layer.',
      columns: [{ key: 'common_name', label: 'Common name' }, { key: 'latin_name', label: 'Latin name' }],
      entries: SPECIES.map(([code, label]) => ({ code, label, values: speciesNames(label) })),
    },
  ],

  dataLayer: {
    title: 'Street Tree Inventory',
    description: 'A street tree inventory: every tree with its species, size and condition, and a table of inspections beneath each tree.',
    tags: ['example', 'trees', 'urban forestry'],
    layers: () => [
      {
        id: 'trees', name: 'trees', label: 'Trees', geometryType: 'point',
        editingEnabled: true, attachmentsEnabled: true, childLayerIds: ['inspections'],
        // Picking a species fills its common and Latin names, on the phone with no signal and on the server at save. They always follow the species, so editing a tree's species updates them.
        rules: [
          { id: 'species-common', name: 'Fill common name from species', kind: 'calculate', field: 'common_name', trigger: 'both',
            expression: "lookup(layer('Street tree species'), 'code', {{species}}, 'common_name')", overwrite: 'always', enabled: true },
          { id: 'species-latin', name: 'Fill Latin name from species', kind: 'calculate', field: 'latin_name', trigger: 'both',
            expression: "lookup(layer('Street tree species'), 'code', {{species}}, 'latin_name')", overwrite: 'always', enabled: true },
        ],
        fields: [
          text('tree_id', 'Tree ID', { searchable: true }),
          text('tag', 'Tag number'),
          text('species', 'Species', { domain: pickRef('species'), searchable: true }),
          text('common_name', 'Common name'),
          text('latin_name', 'Latin name'),
          num('dbh_in', 'Trunk diameter (in)', { domain: range(1, 90) }),
          text('size_class', 'Size class'),
          text('condition', 'Condition', { domain: coded(CONDITIONS) }),
          multi('defects', 'Defects', { domain: coded(DEFECTS) }),
          text('site_type', 'Planting site', { domain: coded(['Planting strip', 'Tree pit', 'Park', 'Median']) }),
          bool('overhead_utility', 'Overhead utility lines'),
          text('action_needed', 'Action needed', { domain: coded(ACTIONS) }),
          text('priority', 'Work priority'),
          text('street', 'Street'),
          text('inspector', 'Entered by'),
          dateTime('inventoried_at', 'Inventoried', {}),
          text('notes', 'Notes'),
        ],
      },
      {
        id: 'inspections', name: 'inspections', label: 'Inspections', geometryType: null,
        editingEnabled: true, attachmentsEnabled: true,
        parentLayerId: 'trees', parentFkColumn: 'tree_gid',
        recordName: 'Inspection', onParentDelete: 'delete',
        relatedSortField: 'inspected_at', relatedSummaryField: 'risk',
        fields: [
          dateTime('inspected_at', 'Inspected'),
          text('inspector', 'Inspector'),
          text('condition', 'Condition', { domain: coded(CONDITIONS) }),
          int('canopy_pct', 'Canopy in leaf (%)', { domain: range(0, 100) }),
          text('risk', 'Risk rating', { domain: coded(RISK) }),
          text('work_order', 'Work order'),
          text('notes', 'Notes'),
        ],
      },
    ],
  },

  forms: (ctx) => ({
    trees: {
      title: 'Street tree form',
      description: 'Tree identification, size and condition. Defects and the work needed only appear when the condition calls for them.',
      schema: {
        schemaVersion: 1, id: 'street-tree', title: 'Street tree',
        linkedLayerId: ctx.layerItemId, linkedLayerKey: 'trees',
        questions: [
          { id: 'g_id', type: 'group', label: 'Which tree', children: [
            { id: 'tree_id', type: 'text', label: 'Tree ID', required: true, placeholder: 'T-0001',
              hint: 'The next number on the inventory sheet.', bindTo: { layerKey: 'trees', column: 'tree_id' }, layout: { width: 'half' } },
            { id: 'tag', type: 'barcode', label: 'Tag number', hint: 'Scan the QR on the aluminum tag, if it has one.',
              bindTo: { layerKey: 'trees', column: 'tag' }, layout: { width: 'half' } },
            { id: 'species', type: 'select-one', label: 'Species', required: true, choices: [], pickListId: ctx.pick.species,
              appearance: 'dropdown', bindTo: { layerKey: 'trees', column: 'species' } },
            { id: 'common_name', type: 'text', label: 'Common name', readOnly: true, hint: 'Filled in from the species.',
              bindTo: { layerKey: 'trees', column: 'common_name' }, layout: { width: 'half' } },
            { id: 'latin_name', type: 'text', label: 'Latin name', readOnly: true, hint: 'Filled in from the species.',
              bindTo: { layerKey: 'trees', column: 'latin_name' }, layout: { width: 'half' } },
            { id: 'site_type', type: 'select-one', label: 'Planting site', required: true, appearance: 'radio',
              choices: ['Planting strip', 'Tree pit', 'Park', 'Median'].map((v) => ({ value: v, label: v })),
              bindTo: { layerKey: 'trees', column: 'site_type' } },
          ] },
          { id: 'g_size', type: 'group', label: 'Size', children: [
            { id: 'dbh_in', type: 'number', label: 'Trunk diameter at chest height (in)', min: 1, max: 90, required: true,
              hint: 'Measure 4.5 feet above the ground.', message: 'Trunk diameter should be between 1 and 90 inches.',
              bindTo: { layerKey: 'trees', column: 'dbh_in' } },
            ...ladder({
              id: 'size_class', label: 'Size class', otherwise: 'Heritage (30 in and up)',
              rules: [
                [lt(ref('dbh_in'), val(6)), 'Small (under 6 in)'],
                [lt(ref('dbh_in'), val(18)), 'Medium (6 to 18 in)'],
                [lt(ref('dbh_in'), val(30)), 'Large (18 to 30 in)'],
              ],
              bindTo: { layerKey: 'trees', column: 'size_class' },
            }),
          ] },
          { id: 'g_cond', type: 'group', label: 'Condition', children: [
            { id: 'condition', type: 'select-one', label: 'Overall condition', required: true, appearance: 'radio',
              choices: CONDITIONS.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'trees', column: 'condition' } },
            { id: 'defects', type: 'select-many', label: 'What is wrong with it?', required: true,
              hint: 'Pick everything you can see.', choices: DEFECTS.map(([value, label]) => ({ value, label })),
              visibleIf: oneOf('condition', ['Fair', 'Poor']), bindTo: { layerKey: 'trees', column: 'defects' } },
            { id: 'overhead_utility', type: 'boolean', label: 'Overhead utility lines above the crown?',
              trueLabel: 'Yes', falseLabel: 'No', bindTo: { layerKey: 'trees', column: 'overhead_utility' } },
            { id: 'photos', type: 'photo', label: 'Photos', maxCount: 4,
              hint: 'Required for poor and dead trees.', required: oneOf('condition', ['Poor', 'Dead']) },
          ] },
          { id: 'g_work', type: 'group', label: 'Work', children: [
            { id: 'action_needed', type: 'select-one', label: 'Action needed', appearance: 'dropdown',
              required: oneOf('condition', ['Poor', 'Dead']),
              choices: ACTIONS.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'trees', column: 'action_needed' } },
            ...ladder({
              id: 'priority', label: 'Work priority', otherwise: 'Routine',
              hint: 'Worked out from the condition, the defects and the overhead lines.',
              rules: [
                [eq('condition', 'Dead'), 'Urgent'],
                [and(eq('condition', 'Poor'), gte(call('count', ref('defects')), val(2))), 'High'],
                [or(eq('condition', 'Poor'), and(eq('overhead_utility', true), gt(call('count', ref('defects')), val(0)))), 'Medium'],
              ],
              bindTo: { layerKey: 'trees', column: 'priority' },
            }),
            { id: 'notes', type: 'multiline', label: 'Notes', rows: 3, bindTo: { layerKey: 'trees', column: 'notes' } },
            { id: 'inventoried_at', type: 'hidden', label: 'Inventoried', calculate: call('now'), bindTo: { layerKey: 'trees', column: 'inventoried_at' } },
          ] },
        ],
      },
    },
    inspections: {
      title: 'Tree inspection form',
      description: 'A follow-up inspection of one tree. The risk rating decides which questions come next.',
      schema: {
        schemaVersion: 1, id: 'tree-inspection', title: 'Tree inspection',
        linkedLayerId: ctx.layerItemId, linkedLayerKey: 'inspections',
        questions: [
          { id: 'inspected_at', type: 'datetime', label: 'Inspected', required: true,
            bindTo: { layerKey: 'inspections', column: 'inspected_at' }, layout: { width: 'half' } },
          { id: 'inspector', type: 'text', label: 'Inspector', required: true,
            bindTo: { layerKey: 'inspections', column: 'inspector' }, layout: { width: 'half' } },
          { id: 'condition', type: 'select-one', label: 'Condition', required: true, appearance: 'radio',
            choices: CONDITIONS.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'inspections', column: 'condition' } },
          { id: 'canopy_pct', type: 'slider', label: 'Canopy in leaf (%)', min: 0, max: 100, step: 5,
            bindTo: { layerKey: 'inspections', column: 'canopy_pct' } },
          { id: 'risk', type: 'select-one', label: 'Risk rating', required: true, appearance: 'radio',
            choices: RISK.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'inspections', column: 'risk' } },
          { id: 'risk_note', type: 'note', label: 'High and extreme risk trees need a photo and a work order before you leave the site.',
            visibleIf: oneOf('risk', ['High', 'Extreme']) },
          { id: 'photos', type: 'photo', label: 'Photos', maxCount: 4, required: oneOf('risk', ['High', 'Extreme']) },
          { id: 'work_order', type: 'text', label: 'Work order number', placeholder: 'WO-2026-0000',
            required: oneOf('risk', ['High', 'Extreme']), visibleIf: oneOf('risk', ['Moderate', 'High', 'Extreme']),
            bindTo: { layerKey: 'inspections', column: 'work_order' } },
          { id: 'notes', type: 'multiline', label: 'Notes', rows: 3, bindTo: { layerKey: 'inspections', column: 'notes' } },
        ],
      },
    },
  }),

  map: (ctx) => ({
    title: 'Street Tree Inventory Map',
    description: 'Street trees colored by condition and labeled with their species.',
    center: [-78.8685, 38.4495], zoom: 15.2,
    layers: [
      mapLayer({
        id: 'trees', title: 'Trees', itemId: ctx.layerItemId, layerKey: 'trees', geometry: 'point',
        by: 'condition', categories: CONDITION_COLORS,
        style: { point: { radius: 7 } },
        label: '{{species}}', labelsMinZoom: 14.5,
        popupTitle: '{{tree_id}} {{species}}',
        popupFields: ['condition', 'size_class', 'defects', 'priority', 'action_needed', 'street'],
        searchFields: ['tree_id', 'species', 'street'],
      }),
    ],
  }),

  collection: () => ({
    title: 'Street Tree Inventory',
    description: 'Inventory street trees and inspect them again later. Shows a classified map, a form that asks only what matters for the tree in front of you, an Inspections table under every tree, and a 5 meter GPS requirement.',
    tags: ['example', 'trees', 'urban forestry'],
    extra: { gpsAccuracy: { requiredM: 5 }, ownEditWindow: 'P30D' },
  }),

  records(ctx) {
    const rng = makeRng(2026121);
    const trees = [];
    const inspections = [];
    let n = 0;
    for (const s of STREETS) {
      const count = s.trees;
      for (let i = 0; i < count; i++) {
        n += 1;
        const t = (i + 0.5) / count;
        const side = i % 2 === 0 ? 5.5 : -5.5;
        const species = rng.pick(SPECIES)[0];
        const dbh = rng.weighted([[rng.float(3, 6), 2], [rng.float(6, 18), 5], [rng.float(18, 30), 3], [rng.float(30, 46), 1]]);
        // Index 4 is always a dead tree so every legend class has a record.
        const condition = n === 4 ? 'Dead' : rng.weighted([['Good', 10], ['Fair', 6], ['Poor', 3], ['Dead', 1]]);
        const overhead = rng.chance(0.3);
        const defects = condition === 'Good' || condition === 'Dead'
          ? (condition === 'Dead' ? ['dead_limbs'] : [])
          : rng.sample(DEFECTS.map(([c]) => c), rng.int(1, condition === 'Poor' ? 3 : 2));
        if (condition === 'Dead') { defects.length = 0; }
        const action = condition === 'Dead' ? 'Remove'
          : condition === 'Poor' ? rng.pick(['Prune', 'Remove', 'Monitor'])
            : condition === 'Fair' ? rng.pick(['Monitor', 'Prune', 'None']) : 'None';
        const sizeClass = dbh < 6 ? 'Small (under 6 in)' : dbh < 18 ? 'Medium (6 to 18 in)'
          : dbh < 30 ? 'Large (18 to 30 in)' : 'Heritage (30 in and up)';
        const priority = condition === 'Dead' ? 'Urgent'
          : condition === 'Poor' && defects.length >= 2 ? 'High'
            : condition === 'Poor' || (overhead && defects.length > 0) ? 'Medium' : 'Routine';
        const globalId = rng.uuid();
        trees.push({
          globalId,
          geometry: { type: 'Point', coordinates: besideLine(s.line, t, side) },
          photos: condition === 'Poor' || condition === 'Dead' ? [`tree-${condition.toLowerCase()}`] : (n % 7 === 0 ? ['tree-good'] : []),
          properties: {
            tree_id: `T-${String(n).padStart(4, '0')}`,
            tag: rng.chance(0.6) ? `TRE${rng.int(10000, 99999)}` : null,
            species, ...speciesNames(SPECIES.find(([c]) => c === species)[1]), dbh_in: Number(dbh.toFixed(1)), size_class: sizeClass, condition, defects,
            site_type: s.park ? 'Park' : rng.pick(['Planting strip', 'Planting strip', 'Tree pit']),
            overhead_utility: overhead, action_needed: action, priority,
            street: s.name, inspector: rng.pick(INSPECTORS),
            inventoried_at: isoDateTime(daysAgo(ctx.today, rng.int(20, 200), rng.int(8, 16), rng.int(0, 59))),
            notes: condition === 'Dead' ? 'Standing dead. No leaf-out this spring.'
              : condition === 'Poor' && defects.includes('cavity') ? 'Large cavity on the street side. Recheck after pruning.'
                : defects.includes('heaving') ? 'Roots are lifting the sidewalk panel.' : null,
          },
        });
        const inspCount = condition === 'Good' ? (rng.chance(0.25) ? 1 : 0) : rng.int(1, 3);
        for (let k = 0; k < inspCount; k++) {
          const risk = condition === 'Dead' ? 'Extreme' : condition === 'Poor' ? rng.pick(['Moderate', 'High', 'High'])
            : condition === 'Fair' ? rng.pick(['Low', 'Moderate']) : 'Low';
          inspections.push({
            geometry: null,
            photos: risk === 'High' || risk === 'Extreme' ? ['tree-risk'] : [],
            parent: globalId,
            properties: {
              inspected_at: isoDateTime(daysAgo(ctx.today, rng.int(2, 150), rng.int(8, 16), rng.int(0, 59))),
              inspector: rng.pick(INSPECTORS),
              condition: k === 0 ? condition : rng.pick([condition, 'Fair']),
              canopy_pct: rng.pick([35, 50, 65, 80, 90, 100]),
              risk,
              work_order: risk === 'High' || risk === 'Extreme' ? `WO-2026-${rng.int(1000, 4999)}` : null,
              notes: risk === 'Extreme' ? 'Tag the tree and schedule removal this week.'
                : risk === 'High' ? 'Crown cleaning needed over the sidewalk.' : null,
            },
          });
        }
      }
    }
    return { trees, inspections };
  },
};
