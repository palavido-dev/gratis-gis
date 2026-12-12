// SPDX-License-Identifier: AGPL-3.0-or-later
// Sign and Asset Inspection: points with a retroreflectivity Inspections table.
import {
  makeRng, daysAgo, isoDate, isoDateTime, besideLine,
  text, num, int, bool, date, dateTime, coded, range,
  ref, val, call, eq, neq, gte, lt, and, or, oneOf, ladder,
  mapLayer,
} from '../lib/util.mjs';
import { STREETS, INSPECTORS } from '../lib/places.mjs';

const SIGN_CODES = [
  ['R1-1', 'R1-1 Stop'], ['R1-2', 'R1-2 Yield'], ['R2-1', 'R2-1 Speed limit'],
  ['R3-1', 'R3-1 No right turn'], ['R7-8', 'R7-8 Reserved parking (accessible)'],
  ['W11-2', 'W11-2 Pedestrian crossing'], ['W3-1', 'W3-1 Stop ahead'], ['W14-3', 'W14-3 No passing zone'],
  ['S1-1', 'S1-1 School'], ['D3-1', 'D3-1 Street name'], ['D1-1', 'D1-1 Destination'],
];
const CATEGORY_BY_PREFIX = { R: 'Regulatory', W: 'Warning', S: 'School', D: 'Guide' };
const CONDITIONS = ['Good', 'Faded', 'Damaged', 'Obstructed', 'Missing'];
const SHEETING = ['Engineering grade (Type I)', 'High intensity (Type III)', 'Diamond grade (Type XI)'];
const MOUNTS = ['Post', 'Mast arm', 'Wall'];
const first = (c) => ({ op: 'eq', left: call('substring', ref('sign_code'), val(0), val(1)), right: val(c) });
const COND_COLORS = [['Good', '#2e7d32'], ['Faded', '#f9a825'], ['Obstructed', '#1e88e5'], ['Damaged', '#ef6c00'], ['Missing', '#c62828']];

export default {
  key: 'signs',
  title: 'Sign Inspection',

  pickLists: [
    {
      key: 'signcodes',
      title: 'Sign codes',
      description: 'The standard sign designations used by the sign inspection form.',
      entries: SIGN_CODES.map(([code, label]) => ({ code, label })),
    },
  ],

  dataLayer: {
    title: 'Sign Inspection',
    description: 'Road signs with their type, mounting and condition, and a table of retroreflectivity readings under each sign.',
    tags: ['example', 'signs', 'assets', 'inspection'],
    layers: () => [
      {
        id: 'signs', name: 'signs', label: 'Signs', geometryType: 'point',
        editingEnabled: true, attachmentsEnabled: true, childLayerIds: ['readings'],
        fields: [
          text('asset_tag', 'Asset tag', { searchable: true }),
          text('sign_code', 'Sign', { domain: coded(SIGN_CODES), searchable: true }),
          text('category', 'Category'),
          int('install_year', 'Year installed', { domain: range(1985, 2026) }),
          text('sheeting', 'Sheeting', { domain: coded(SHEETING) }),
          text('mount', 'Mounted on', { domain: coded(MOUNTS) }),
          num('height_in', 'Height to bottom of sign (in)', { domain: range(0, 240) }),
          text('condition', 'Condition', { domain: coded(CONDITIONS) }),
          bool('replace', 'Replace'),
          date('replace_by', 'Replace by'),
          text('street', 'Street'),
          text('notes', 'Notes'),
        ],
      },
      {
        id: 'readings', name: 'readings', label: 'Readings', geometryType: null,
        editingEnabled: true, attachmentsEnabled: true,
        parentLayerId: 'signs', parentFkColumn: 'sign_gid',
        recordName: 'Reading', onParentDelete: 'delete',
        relatedSortField: 'read_at', relatedSummaryField: 'result',
        fields: [
          dateTime('read_at', 'Read'),
          text('inspector', 'Inspector'),
          num('reading', 'Retroreflectivity (cd/lux/m2)', { domain: range(0, 1000) }),
          text('result', 'Result'),
          text('notes', 'Notes'),
        ],
      },
    ],
  },

  forms: (ctx) => ({
    signs: {
      title: 'Sign form',
      description: 'Scan the asset tag, pick the sign, note its condition. Damage questions appear only when the sign is not in good shape.',
      schema: {
        schemaVersion: 1, id: 'sign-inspection', title: 'Sign inspection',
        linkedLayerId: ctx.layerItemId, linkedLayerKey: 'signs',
        questions: [
          { id: 'asset_tag', type: 'barcode', label: 'Asset tag', required: true, formats: ['qr', 'code128'],
            hint: 'Scan the tag on the post. Type it in if the tag is unreadable.',
            bindTo: { layerKey: 'signs', column: 'asset_tag' } },
          { id: 'sign_code', type: 'select-one', label: 'Sign', required: true, appearance: 'dropdown', choices: [], pickListId: ctx.pick.signcodes,
            bindTo: { layerKey: 'signs', column: 'sign_code' } },
          ...ladder({
            id: 'category', label: 'Category', otherwise: 'Guide',
            rules: [[first('R'), 'Regulatory'], [first('W'), 'Warning'], [first('S'), 'School']],
            bindTo: { layerKey: 'signs', column: 'category' },
          }),
          { id: 'install_year', type: 'integer', label: 'Year installed', min: 1985, max: 2026,
            message: 'Enter a year between 1985 and 2026.', bindTo: { layerKey: 'signs', column: 'install_year' }, layout: { width: 'half' } },
          { id: 'mount', type: 'select-one', label: 'Mounted on', appearance: 'radio',
            choices: MOUNTS.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'signs', column: 'mount' } },
          { id: 'sheeting', type: 'select-one', label: 'Sheeting', appearance: 'dropdown',
            choices: SHEETING.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'signs', column: 'sheeting' } },
          { id: 'height_in', type: 'number', label: 'Height to bottom of sign (in)', min: 0, max: 240,
            hint: 'Seven feet (84 in) is the usual minimum over a sidewalk.',
            bindTo: { layerKey: 'signs', column: 'height_in' } },
          { id: 'height_note', type: 'note', label: 'This sign is mounted lower than 84 inches. Take a photo of the clearance.',
            visibleIf: and(lt(ref('height_in'), val(84)), neq('mount', 'Mast arm')) },
          { id: 'condition', type: 'select-one', label: 'Condition', required: true, appearance: 'radio',
            choices: CONDITIONS.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'signs', column: 'condition' } },
          { id: 'photos', type: 'photo', label: 'Photos', maxCount: 4,
            hint: 'Required when the sign is faded, damaged, obstructed or missing.',
            required: oneOf('condition', ['Faded', 'Damaged', 'Obstructed', 'Missing']) },
          { id: 'replace', type: 'boolean', label: 'Replace this sign?', trueLabel: 'Yes', falseLabel: 'No',
            visibleIf: oneOf('condition', ['Faded', 'Damaged', 'Missing']), required: oneOf('condition', ['Faded', 'Damaged', 'Missing']),
            bindTo: { layerKey: 'signs', column: 'replace' } },
          { id: 'replace_by', type: 'date', label: 'Replace by', visibleIf: eq('replace', true), required: eq('replace', true),
            bindTo: { layerKey: 'signs', column: 'replace_by' } },
          { id: 'notes', type: 'multiline', label: 'Notes', rows: 3, bindTo: { layerKey: 'signs', column: 'notes' } },
          { id: 'signed', type: 'signature', label: 'Inspector signature',
            hint: 'Only needed on a sign you are marking for replacement.', visibleIf: eq('replace', true) },
        ],
      },
    },
    readings: {
      title: 'Retroreflectivity reading form',
      description: 'A handheld retroreflectometer reading. The result is worked out from the reading.',
      schema: {
        schemaVersion: 1, id: 'sign-reading', title: 'Retroreflectivity reading',
        linkedLayerId: ctx.layerItemId, linkedLayerKey: 'readings',
        questions: [
          { id: 'read_at', type: 'datetime', label: 'Read', required: true, bindTo: { layerKey: 'readings', column: 'read_at' } },
          { id: 'inspector', type: 'text', label: 'Inspector', required: true, bindTo: { layerKey: 'readings', column: 'inspector' } },
          { id: 'reading', type: 'number', label: 'Reading (cd/lux/m2)', min: 0, max: 1000, required: true,
            message: 'The meter reads 0 to 1000.', bindTo: { layerKey: 'readings', column: 'reading' } },
          ...ladder({
            id: 'result', label: 'Result', otherwise: 'Replace',
            rules: [[gte(ref('reading'), val(120)), 'Pass'], [gte(ref('reading'), val(80)), 'Marginal']],
            bindTo: { layerKey: 'readings', column: 'result' },
          }),
          { id: 'result_note', type: 'note', label: 'Under 80 fails the minimum. Mark the sign for replacement on its own form.',
            visibleIf: lt(ref('reading'), val(80)) },
          { id: 'notes', type: 'multiline', label: 'Notes', rows: 2, bindTo: { layerKey: 'readings', column: 'notes' } },
        ],
      },
    },
  }),

  map: (ctx) => ({
    title: 'Sign Inspection Map',
    description: 'Signs colored by condition and labeled with their sign code.',
    center: [-78.8685, 38.4495], zoom: 15.2,
    layers: [
      mapLayer({
        id: 'signs', title: 'Signs', itemId: ctx.layerItemId, layerKey: 'signs', geometry: 'point',
        by: 'condition', categories: COND_COLORS, style: { point: { radius: 7 } },
        label: '{{sign_code}}', labelsMinZoom: 16.5,
        popupTitle: '{{asset_tag}} {{sign_code}}',
        popupFields: ['category', 'condition', 'install_year', 'sheeting', 'mount', 'replace_by'],
        searchFields: ['asset_tag', 'sign_code', 'street'],
      }),
    ],
  }),

  collection: () => ({
    title: 'Sign Inspection',
    description: 'Inspect road signs against their asset tag. Shows barcode scanning, a sign list that fills in the category for you, damage questions that appear only when needed, required photos, a signature, and retroreflectivity readings kept as related records.',
    tags: ['example', 'signs', 'assets', 'inspection'],
    extra: { gpsAccuracy: { requiredM: 3 } },
  }),

  records(ctx) {
    const rng = makeRng(2026122);
    const signs = [];
    const readings = [];
    let n = 0;
    for (const s of STREETS) {
      const count = Math.max(4, s.trees - 2);
      for (let i = 0; i < count; i++) {
        n += 1;
        const [code] = rng.pick(SIGN_CODES);
        // Sign 5 is always missing so every legend class has a record.
        const condition = n === 5 ? 'Missing' : rng.weighted([['Good', 12], ['Faded', 4], ['Obstructed', 2], ['Damaged', 3], ['Missing', 1]]);
        const replace = ['Faded', 'Damaged', 'Missing'].includes(condition) ? rng.chance(0.8) : false;
        const globalId = rng.uuid();
        const mount = code === 'D3-1' ? 'Mast arm' : rng.weighted([['Post', 8], ['Mast arm', 2], ['Wall', 1]]);
        signs.push({
          globalId,
          geometry: { type: 'Point', coordinates: besideLine(s.line, (i + 0.5) / count + rng.float(-0.03, 0.03, 3), i % 2 ? 7 : -7) },
          photos: condition === 'Good' ? [] : ['sign-damaged'],
          properties: {
            asset_tag: `SGN-${String(1000 + n * 7).padStart(5, '0')}`,
            sign_code: code, category: CATEGORY_BY_PREFIX[code[0]],
            install_year: rng.int(1998, 2025), sheeting: rng.pick(SHEETING), mount,
            height_in: mount === 'Mast arm' ? rng.int(180, 210) : rng.weighted([[rng.int(84, 96), 8], [rng.int(60, 80), 1]]),
            condition, replace,
            replace_by: replace ? isoDate(daysAgo(ctx.today, -rng.int(14, 90))) : null,
            street: s.name,
            notes: condition === 'Obstructed' ? 'Tree limb covers the lower half. Trim before replacing.'
              : condition === 'Damaged' ? 'Bent post after a vehicle strike.' : null,
          },
        });
        const rc = condition === 'Missing' ? 0 : rng.int(1, 3);
        for (let k = 0; k < rc; k++) {
          const base = condition === 'Good' ? rng.int(130, 360) : condition === 'Faded' ? rng.int(40, 95) : rng.int(70, 200);
          readings.push({
            geometry: null, parent: globalId, photos: [],
            properties: {
              read_at: isoDateTime(daysAgo(ctx.today, rng.int(5, 220), rng.int(8, 15), rng.int(0, 59))),
              inspector: rng.pick(INSPECTORS), reading: base,
              result: base >= 120 ? 'Pass' : base >= 80 ? 'Marginal' : 'Replace',
              notes: base < 80 ? 'Below minimum. Marked for replacement.' : null,
            },
          });
        }
      }
    }
    return { signs, readings };
  },
};
