// SPDX-License-Identifier: AGPL-3.0-or-later
// Park Amenities Condition Survey: park polygons, amenity points inside them,
// and condition checks beneath each amenity (three levels of related records).
import {
  makeRng, daysAgo, isoDate, isoDateTime, randomInPolygon, polygonAcres,
  text, num, int, bool, date, dateTime, multi, coded, range,
  ref, val, call, eq, lt, gte, or, oneOf, iff,   mapLayer,
} from '../lib/util.mjs';
import { PARKS, INSPECTORS } from '../lib/places.mjs';

const AMENITIES = ['Playground', 'Picnic shelter', 'Bench', 'Trash can', 'Drinking fountain', 'Restroom', 'Basketball court', 'Dog waste station', 'Grill'];
const CONDITIONS = ['Good', 'Fair', 'Poor', 'Out of service'];
const COND_COLORS = [['Good', '#2e7d32'], ['Fair', '#f9a825'], ['Poor', '#ef6c00'], ['Out of service', '#c62828']];
const KIND_COLORS = [['Community', '#66bb6a'], ['Neighborhood', '#9ccc65'], ['Pocket', '#ffd54f'], ['Natural area', '#26a69a']];
const ISSUES = [['graffiti', 'Graffiti'], ['broken', 'Broken part'], ['trash', 'Trash overflow'], ['vandalism', 'Vandalism'], ['water', 'Standing water'], ['hazard', 'Safety hazard']];

export default {
  key: 'parks',
  title: 'Park Amenities',

  pickLists: [],

  dataLayer: {
    title: 'Park Amenities Survey',
    description: 'Parks, the amenities inside them, and a condition check history under each amenity.',
    tags: ['example', 'parks', 'recreation', 'assets'],
    layers: () => [
      {
        id: 'parks', name: 'parks', label: 'Parks', geometryType: 'polygon',
        // One label point per park, so a park that crosses tile edges is named once.
        tiles: { labelPoints: true },
        editingEnabled: true, attachmentsEnabled: true, childLayerIds: ['amenities'],
        fields: [
          text('park_name', 'Park', { searchable: true }),
          // The park's own id as text, so a link rule can read it as the key.
          text('park_id', 'Park id'),
          text('classification', 'Classification', { domain: coded(KIND_COLORS.map(([k]) => k)) }),
          num('acres', 'Acres'),
          bool('has_restrooms', 'Restrooms'),
          text('hours', 'Hours'),
          text('notes', 'Notes'),
        ],
      },
      {
        id: 'amenities', name: 'amenities', label: 'Amenities', geometryType: 'point',
        editingEnabled: true, attachmentsEnabled: true, childLayerIds: ['checks'],
        parentLayerId: 'parks', parentFkColumn: 'park_gid', recordName: 'Amenity', onParentDelete: 'delete',
        relatedSortField: 'last_serviced', relatedSummaryField: 'amenity_type',
        // Placing an amenity inside a park links it to that park.
        rules: [{
          id: 'park-link', name: 'Link to the park', kind: 'link', expression: '', field: 'park_gid', source: 'Parks', keyField: 'park_id', labelField: 'park_name',
          copy: { park_name: 'park_name' }, trigger: 'both',
        }],
        fields: [
          text('amenity_type', 'Amenity', { domain: coded(AMENITIES), searchable: true }),
          text('park_name', 'Park'),
          text('condition', 'Condition', { domain: coded(CONDITIONS) }),
          text('surface', 'Surface', { domain: coded(['Engineered wood fiber', 'Poured rubber', 'Sand', 'Concrete', 'Asphalt']) }),
          int('equipment_count', 'Pieces of equipment', { domain: range(0, 40) }),
          text('restroom_status', 'Restroom status', { domain: coded(['Open', 'Locked', 'Closed for repair']) }),
          bool('reservable', 'Reservable'),
          bool('working', 'Working'),
          bool('ada_accessible', 'ADA accessible'),
          bool('hazard', 'Safety hazard'),
          text('hazard_note', 'Hazard note'),
          text('needs_attention', 'Needs attention'),
          date('last_serviced', 'Last serviced'),
          text('notes', 'Notes'),
        ],
      },
      {
        id: 'checks', name: 'checks', label: 'Condition checks', geometryType: null,
        editingEnabled: true, attachmentsEnabled: true,
        parentLayerId: 'amenities', parentFkColumn: 'amenity_gid', recordName: 'Condition check', onParentDelete: 'delete',
        relatedSortField: 'checked_at', relatedSummaryField: 'score',
        fields: [
          dateTime('checked_at', 'Checked'),
          text('inspector', 'Inspector'),
          int('score', 'Score (1 to 5)', { domain: range(1, 5) }),
          bool('cleaned', 'Cleaned during visit'),
          multi('issues', 'Issues', { domain: coded(ISSUES) }),
          text('follow_up', 'Follow up'),
          text('notes', 'Notes'),
        ],
      },
    ],
  },

  forms: (ctx) => ({
    amenities: {
      title: 'Park amenity form',
      description: 'One form for every kind of amenity. Questions that only apply to a playground, a restroom or a shelter appear when you pick it.',
      schema: {
        schemaVersion: 1, id: 'park-amenity', title: 'Park amenity',
        linkedLayerId: ctx.layerItemId, linkedLayerKey: 'amenities',
        questions: [
          { id: 'amenity_type', type: 'select-one', label: 'What is it?', required: true, appearance: 'dropdown',
            choices: AMENITIES.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'amenities', column: 'amenity_type' } },
          { id: 'condition', type: 'select-one', label: 'Condition', required: true, appearance: 'radio',
            choices: CONDITIONS.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'amenities', column: 'condition' } },
          { id: 'surface', type: 'select-one', label: 'Surface under the equipment', appearance: 'dropdown', required: eq('amenity_type', 'Playground'),
            choices: ['Engineered wood fiber', 'Poured rubber', 'Sand', 'Concrete', 'Asphalt'].map((v) => ({ value: v, label: v })),
            visibleIf: oneOf('amenity_type', ['Playground', 'Basketball court']), bindTo: { layerKey: 'amenities', column: 'surface' } },
          { id: 'equipment_count', type: 'integer', label: 'Pieces of equipment', min: 0, max: 40,
            visibleIf: eq('amenity_type', 'Playground'), bindTo: { layerKey: 'amenities', column: 'equipment_count' } },
          { id: 'restroom_status', type: 'select-one', label: 'Restroom status', appearance: 'radio', required: eq('amenity_type', 'Restroom'),
            choices: ['Open', 'Locked', 'Closed for repair'].map((v) => ({ value: v, label: v })),
            visibleIf: eq('amenity_type', 'Restroom'), bindTo: { layerKey: 'amenities', column: 'restroom_status' } },
          { id: 'reservable', type: 'boolean', label: 'Can it be reserved?', trueLabel: 'Yes', falseLabel: 'No',
            visibleIf: eq('amenity_type', 'Picnic shelter'), bindTo: { layerKey: 'amenities', column: 'reservable' } },
          { id: 'working', type: 'boolean', label: 'Is it working?', trueLabel: 'Yes', falseLabel: 'No',
            visibleIf: oneOf('amenity_type', ['Drinking fountain', 'Grill']), required: oneOf('amenity_type', ['Drinking fountain', 'Grill']),
            bindTo: { layerKey: 'amenities', column: 'working' } },
          { id: 'ada_accessible', type: 'boolean', label: 'Reachable by wheelchair?', trueLabel: 'Yes', falseLabel: 'No',
            bindTo: { layerKey: 'amenities', column: 'ada_accessible' } },
          { id: 'hazard', type: 'boolean', label: 'Is there a safety hazard?', trueLabel: 'Yes', falseLabel: 'No',
            bindTo: { layerKey: 'amenities', column: 'hazard' } },
          { id: 'hazard_note', type: 'multiline', label: 'Describe the hazard', rows: 3, required: eq('hazard', true),
            visibleIf: eq('hazard', true), bindTo: { layerKey: 'amenities', column: 'hazard_note' } },
          { id: 'photos', type: 'photo', label: 'Photos', maxCount: 4, required: eq('hazard', true),
            hint: 'Required when there is a hazard.' },
          { id: 'voice', type: 'audio', label: 'Voice note', maxDurationSec: 120,
            hint: 'Talk through what you see instead of typing.' },
          { id: 'work_report', type: 'file', label: 'Vendor repair report', hint: 'A PDF from the playground vendor, if there is one.',
            visibleIf: oneOf('condition', ['Poor', 'Out of service']) },
          { id: 'needs_attention', type: 'calculated', label: 'Needs attention', format: 'text', readOnly: true,
            calculate: iff(or(oneOf('condition', ['Poor', 'Out of service']), eq('hazard', true)), val('Yes'), val('No')),
            bindTo: { layerKey: 'amenities', column: 'needs_attention' } },
          { id: 'last_serviced', type: 'date', label: 'Last serviced', max: '2099-12-31', bindTo: { layerKey: 'amenities', column: 'last_serviced' } },
          { id: 'notes', type: 'multiline', label: 'Notes', rows: 3, bindTo: { layerKey: 'amenities', column: 'notes' } },
        ],
      },
    },
    checks: {
      title: 'Condition check form',
      description: 'A quick visit to an amenity: a score, what was wrong, and whether it needs a follow up.',
      schema: {
        schemaVersion: 1, id: 'amenity-check', title: 'Condition check',
        linkedLayerId: ctx.layerItemId, linkedLayerKey: 'checks',
        questions: [
          { id: 'checked_at', type: 'datetime', label: 'Checked', required: true, bindTo: { layerKey: 'checks', column: 'checked_at' } },
          { id: 'inspector', type: 'text', label: 'Inspector', required: true, bindTo: { layerKey: 'checks', column: 'inspector' } },
          { id: 'score', type: 'rating', label: 'Overall score', max: 5, required: true, bindTo: { layerKey: 'checks', column: 'score' } },
          { id: 'issues', type: 'select-many', label: 'Anything wrong?', choices: ISSUES.map(([value, label]) => ({ value, label })),
            bindTo: { layerKey: 'checks', column: 'issues' } },
          { id: 'cleaned', type: 'boolean', label: 'Did you clean it?', trueLabel: 'Yes', falseLabel: 'No',
            visibleIf: oneOf('score', [1, 2, 3]), bindTo: { layerKey: 'checks', column: 'cleaned' } },
          { id: 'photos', type: 'photo', label: 'Photos', maxCount: 4, visibleIf: lt(ref('score'), val(4)) },
          { id: 'follow_up', type: 'calculated', label: 'Follow up', format: 'text', readOnly: true,
            calculate: iff(or(lt(ref('score'), val(3)), gte(call('count', ref('issues')), val(2))), val('Yes'), val('No')),
            bindTo: { layerKey: 'checks', column: 'follow_up' } },
          { id: 'notes', type: 'multiline', label: 'Notes', rows: 2, bindTo: { layerKey: 'checks', column: 'notes' } },
        ],
      },
    },
  }),

  map: (ctx) => ({
    title: 'Park Amenities Map',
    description: 'Parks colored by classification and labeled by name, with each amenity colored by condition.',
    center: [-78.8685, 38.4495], zoom: 13.6,
    layers: [
      mapLayer({
        id: 'amenities', title: 'Amenities', itemId: ctx.layerItemId, layerKey: 'amenities', geometry: 'point',
        by: 'condition', categories: COND_COLORS, style: { point: { radius: 7 } },
        label: '{{amenity_type}}', labelsMinZoom: 14.5,
        popupTitle: '{{amenity_type}} in {{park_name}}', popupFields: ['condition', 'needs_attention', 'ada_accessible', 'hazard', 'last_serviced'],
        searchFields: ['amenity_type', 'park_name'],
      }),
      mapLayer({
        id: 'parks', title: 'Parks', itemId: ctx.layerItemId, layerKey: 'parks', geometry: 'polygon',
        by: 'classification', categories: KIND_COLORS, style: { polygon: { fillOpacity: 0.35, strokeColor: '#1b5e20' } },
        label: '{{park_name}}', labelSize: 18, labelsMinZoom: 12,
        popupTitle: '{{park_name}}', popupFields: ['classification', 'acres', 'has_restrooms', 'hours'],
        searchFields: ['park_name'],
      }),
    ],
  }),

  collection: () => ({
    title: 'Park Amenities Condition Survey',
    description: 'Walk a park, find each amenity and score it. Shows polygon parks with classified colors, amenities inside them, condition checks under each amenity, questions that change with the amenity, a voice note, a file upload, and required photos for hazards.',
    tags: ['example', 'parks', 'recreation', 'assets'],
    extra: { gpsAccuracy: { requiredM: 8 } },
  }),

  records(ctx) {
    const rng = makeRng(2026123);
    const parks = [];
    const amenities = [];
    const checks = [];
    for (const p of PARKS) {
      const parkId = rng.uuid();
      parks.push({
        globalId: parkId, geometry: { type: 'Polygon', coordinates: [p.ring] }, photos: [], key: p.name,
        properties: {
          park_name: p.name, park_id: parkId, classification: p.kind, acres: Number(polygonAcres(p.ring).toFixed(1)),
          has_restrooms: p.restrooms,
          hours: p.kind === 'Natural area' ? 'Dawn to dusk' : '6 AM to 10 PM',
          notes: p.kind === 'Pocket' ? 'Next to the old courthouse lawn. Heavy lunchtime use.' : null,
        },
      });
      const pool = p.kind === 'Community' ? 12 : p.kind === 'Neighborhood' ? 8 : p.kind === 'Pocket' ? 4 : 5;
      for (let i = 0; i < pool; i++) {
        const type = p.kind === 'Pocket' ? rng.pick(['Bench', 'Bench', 'Trash can', 'Drinking fountain'])
          : p.kind === 'Natural area' ? rng.pick(['Bench', 'Trash can', 'Dog waste station'])
            : i === 0 ? 'Playground' : i === 1 && p.restrooms ? 'Restroom' : rng.pick(AMENITIES.filter((a) => a !== 'Restroom'));
        const condition = rng.weighted([['Good', 8], ['Fair', 5], ['Poor', 2], ['Out of service', 1]]);
        const hazard = condition === 'Poor' || condition === 'Out of service' ? rng.chance(0.5) : rng.chance(0.04);
        const id = rng.uuid();
        const props = {
          amenity_type: type, park_name: p.name, condition,
          surface: type === 'Playground' ? rng.pick(['Engineered wood fiber', 'Poured rubber']) : type === 'Basketball court' ? 'Asphalt' : null,
          equipment_count: type === 'Playground' ? rng.int(6, 18) : null,
          restroom_status: type === 'Restroom' ? rng.weighted([['Open', 6], ['Locked', 2], ['Closed for repair', 1]]) : null,
          reservable: type === 'Picnic shelter' ? rng.chance(0.7) : null,
          working: type === 'Drinking fountain' || type === 'Grill' ? condition !== 'Out of service' : null,
          ada_accessible: rng.chance(0.75), hazard,
          hazard_note: hazard ? rng.pick(['Splintered edge on the bench seat.', 'Loose bolt on the slide ladder.', 'Cracked footing, wobbles when pushed.']) : null,
          needs_attention: condition === 'Poor' || condition === 'Out of service' || hazard ? 'Yes' : 'No',
          last_serviced: isoDate(daysAgo(ctx.today, rng.int(10, 320))),
          notes: null,
        };
        amenities.push({
          globalId: id, parent: parkId, geometry: { type: 'Point', coordinates: randomInPolygon(rng, p.ring) },
          photos: hazard ? ['park-hazard'] : (i === 0 ? ['park-playground'] : []), properties: props,
        });
        const cc = rng.int(1, 4);
        for (let k = 0; k < cc; k++) {
          const score = condition === 'Good' ? rng.int(4, 5) : condition === 'Fair' ? rng.int(3, 4) : rng.int(1, 3);
          const issues = score >= 4 ? [] : rng.sample(ISSUES.map(([c]) => c), rng.int(1, 3));
          checks.push({
            geometry: null, parent: id, photos: [],
            properties: {
              checked_at: isoDateTime(daysAgo(ctx.today, rng.int(3, 200), rng.int(7, 17), rng.int(0, 59))),
              inspector: rng.pick(INSPECTORS), score,
              cleaned: score < 4 ? rng.chance(0.6) : null, issues,
              follow_up: score < 3 || issues.length >= 2 ? 'Yes' : 'No',
              notes: issues.includes('graffiti') ? 'Painted over on this visit.' : null,
            },
          });
        }
      }
    }
    return { parks, amenities, checks };
  },
};
