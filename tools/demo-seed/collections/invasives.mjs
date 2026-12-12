// SPDX-License-Identifier: AGPL-3.0-or-later
// Invasive Species Sighting: a form-first collection (no map needed to start).
import {
  makeRng, daysAgo, isoDateTime, besideLine, randomInPolygon,
  text, int, bool, dateTime, multi, coded, range, pickRef,
  ref, val, call, eq, gte, lt, and, or, oneOf, iff, ladder,
  mapLayer,
} from '../lib/util.mjs';
import { STREETS, PARKS, INSPECTORS } from '../lib/places.mjs';

const INSECTS = ['Spotted lanternfly', 'Emerald ash borer', 'Spongy moth'];
const PLANTS = ['Japanese knotweed', 'Kudzu', 'Tree of heaven', 'Garlic mustard', 'Autumn olive', 'Multiflora rose', 'Japanese stiltgrass'];
const SPECIES = [...INSECTS, ...PLANTS];
const STAGES = ['Egg mass', 'Nymph', 'Adult', 'Dead or old damage only'];
const HABITATS = [['roadside', 'Roadside'], ['creek', 'Creek bank'], ['woods', 'Woodland edge'], ['yard', 'Yard or garden'], ['field', 'Open field'], ['trail', 'Trail']];
const URGENCY_COLORS = [['Report within 48 hours', '#c62828'], ['Treat this season', '#ef6c00'], ['Monitor', '#2e7d32']];

export default {
  key: 'invasives',
  title: 'Invasive Species Sighting',
  entry: 'form',

  pickLists: [
    {
      key: 'species',
      title: 'Invasive species watch list',
      description: 'Insects and plants on the local early detection watch list.',
      entries: SPECIES.map((code) => ({ code, label: code, description: INSECTS.includes(code) ? 'Insect' : 'Plant' })),
    },
  ],

  dataLayer: {
    title: 'Invasive Species Sightings',
    description: 'Reports of invasive insects and plants: what was seen, how much, where, and a photo.',
    tags: ['example', 'invasive species', 'natural resources', 'citizen science'],
    layers: () => [
      {
        id: 'sightings', name: 'sightings', label: 'Sightings', geometryType: 'point',
        editingEnabled: true, attachmentsEnabled: true,
        fields: [
          text('species', 'Species', { domain: pickRef('species'), searchable: true }),
          text('category', 'Kind'),
          text('life_stage', 'Life stage', { domain: coded(STAGES) }),
          int('count_est', 'Number seen', { domain: range(1, 100000) }),
          int('cover_pct', 'Ground cover (%)', { domain: range(0, 100) }),
          multi('habitat', 'Habitat', { domain: coded(HABITATS) }),
          bool('treated', 'Already treated'),
          text('treatment', 'Treatment', { domain: coded(['Pulled by hand', 'Cut and treated stump', 'Herbicide', 'Egg masses scraped', 'Burned or bagged']) }),
          text('urgency', 'What to do'),
          text('reporter', 'Reported by'),
          dateTime('seen_at', 'Seen'),
          text('notes', 'Notes'),
        ],
      },
    ],
  },

  forms: (ctx) => ({
    sightings: {
      title: 'Invasive species sighting form',
      description: 'Report what you found. Insect and plant questions are different, so each only appears for the right species.',
      schema: {
        schemaVersion: 1, id: 'invasive-sighting', title: 'Report an invasive species',
        linkedLayerId: ctx.layerItemId, linkedLayerKey: 'sightings',
        geometryQuestionId: 'location',
        questions: [
          { id: 'intro', type: 'note', label: 'Take a clear photo of the whole plant or insect, then one close up.' },
          { id: 'species', type: 'select-one', label: 'What did you find?', required: true, appearance: 'dropdown', choices: [], pickListId: ctx.pick.species,
            bindTo: { layerKey: 'sightings', column: 'species' } },
          ...ladder({
            id: 'category', label: 'Kind', otherwise: 'Plant',
            rules: [[oneOf('species', INSECTS), 'Insect']],
            bindTo: { layerKey: 'sightings', column: 'category' },
          }),
          { id: 'life_stage', type: 'select-one', label: 'Life stage', required: true, appearance: 'radio',
            choices: STAGES.map((v) => ({ value: v, label: v })), visibleIf: eq('category', 'Insect'),
            bindTo: { layerKey: 'sightings', column: 'life_stage' } },
          { id: 'count_est', type: 'integer', label: 'About how many?', min: 1, max: 100000, required: true, visibleIf: eq('category', 'Insect'),
            bindTo: { layerKey: 'sightings', column: 'count_est' } },
          { id: 'cover_pct', type: 'slider', label: 'How much ground does it cover? (%)', min: 0, max: 100, step: 5, visibleIf: eq('category', 'Plant'),
            bindTo: { layerKey: 'sightings', column: 'cover_pct' } },
          { id: 'habitat', type: 'select-many', label: 'Where is it growing?', choices: HABITATS.map(([value, label]) => ({ value, label })),
            bindTo: { layerKey: 'sightings', column: 'habitat' } },
          { id: 'location', type: 'geopoint', label: 'Location', required: true, capture: 'auto',
            hint: 'Stand next to it and tap Capture location, or move the pin on the map.' },
          { id: 'photos', type: 'photo', label: 'Photos', maxCount: 6, required: true },
          { id: 'treated', type: 'boolean', label: 'Has it already been treated?', trueLabel: 'Yes', falseLabel: 'No',
            bindTo: { layerKey: 'sightings', column: 'treated' } },
          { id: 'treatment', type: 'select-one', label: 'How was it treated?', appearance: 'dropdown', required: eq('treated', true),
            choices: ['Pulled by hand', 'Cut and treated stump', 'Herbicide', 'Egg masses scraped', 'Burned or bagged'].map((v) => ({ value: v, label: v })),
            visibleIf: eq('treated', true), bindTo: { layerKey: 'sightings', column: 'treatment' } },
          ...ladder({
            id: 'urgency', label: 'What happens next', otherwise: 'Monitor',
            rules: [[eq('category', 'Insect'), 'Report within 48 hours'], [gte(ref('cover_pct'), val(50)), 'Treat this season']],
            bindTo: { layerKey: 'sightings', column: 'urgency' },
          }),
          { id: 'reporter', type: 'text', label: 'Your name', bindTo: { layerKey: 'sightings', column: 'reporter' } },
          { id: 'seen_at', type: 'hidden', label: 'Seen', calculate: call('now'), bindTo: { layerKey: 'sightings', column: 'seen_at' } },
          { id: 'notes', type: 'multiline', label: 'Anything else?', rows: 3, bindTo: { layerKey: 'sightings', column: 'notes' } },
        ],
      },
    },
  }),

  map: (ctx) => ({
    title: 'Invasive Species Sightings Map',
    description: 'Sightings colored by what happens next and labeled with the species. Open it to review what the form collected.',
    center: [-78.8685, 38.4495], zoom: 13.8,
    layers: [
      mapLayer({
        id: 'sightings', title: 'Sightings', itemId: ctx.layerItemId, layerKey: 'sightings', geometry: 'point',
        by: 'urgency', categories: URGENCY_COLORS, style: { point: { radius: 8 } },
        label: '{{species}}', labelsMinZoom: 15,
        popupTitle: '{{species}}', popupFields: ['category', 'life_stage', 'count_est', 'cover_pct', 'treated', 'urgency', 'seen_at'],
        searchFields: ['species', 'reporter'],
      }),
    ],
  }),

  collection: (ctx) => ({
    title: 'Invasive Species Sighting',
    description: 'Report an invasive insect or plant from anywhere. Opens straight to the form, no map download. Shows form-first collecting, a location question, required photos, questions that change for insects and plants, and drafts you finish later.',
    tags: ['example', 'invasive species', 'natural resources', 'citizen science'],
    extra: { entry: 'form', targets: [{ dataLayerId: ctx.layerItemId, layerKey: 'sightings' }], gpsAccuracy: { requiredM: 10 }, noMap: true },
  }),

  records(ctx) {
    const rng = makeRng(2026124);
    const sightings = [];
    const natural = PARKS.find((p) => p.kind === 'Natural area');
    const places = [
      () => randomInPolygon(rng, natural.ring),
      () => { const s = rng.pick(STREETS); return besideLine(s.line, rng.float(0.05, 0.95, 3), rng.float(-14, 14, 1)); },
      () => randomInPolygon(rng, rng.pick(PARKS).ring),
    ];
    for (let i = 0; i < 28; i++) {
      const species = rng.weighted([['Spotted lanternfly', 5], ['Emerald ash borer', 2], ['Spongy moth', 2], ['Japanese knotweed', 3], ['Kudzu', 2], ['Tree of heaven', 4], ['Garlic mustard', 3], ['Autumn olive', 2], ['Multiflora rose', 3], ['Japanese stiltgrass', 3]]);
      const insect = INSECTS.includes(species);
      const cover = insect ? null : rng.pick([5, 10, 20, 35, 50, 65, 80]);
      const treated = !insect && rng.chance(0.25);
      sightings.push({
        geometry: { type: 'Point', coordinates: rng.pick(places)() },
        photos: [insect ? 'invasive-insect' : 'invasive-plant'],
        properties: {
          species, category: insect ? 'Insect' : 'Plant',
          life_stage: insect ? rng.pick(STAGES) : null,
          count_est: insect ? rng.pick([1, 3, 8, 15, 40, 120]) : null,
          cover_pct: cover,
          habitat: rng.sample(HABITATS.map(([c]) => c), rng.int(1, 2)),
          treated, treatment: treated ? rng.pick(['Pulled by hand', 'Cut and treated stump', 'Herbicide']) : null,
          urgency: insect ? 'Report within 48 hours' : cover >= 50 ? 'Treat this season' : 'Monitor',
          reporter: rng.pick(INSPECTORS),
          seen_at: isoDateTime(daysAgo(ctx.today, rng.int(1, 120), rng.int(8, 18), rng.int(0, 59))),
          notes: species === 'Spotted lanternfly' ? 'Several on the trunk of a tree of heaven.' : null,
        },
      });
    }
    return { sightings };
  },
};
