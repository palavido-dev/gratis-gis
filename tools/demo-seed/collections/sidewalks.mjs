// SPDX-License-Identifier: AGPL-3.0-or-later
// Sidewalk and ADA Survey: sidewalk lines, curb ramps and barriers.
import {
  makeRng, daysAgo, isoDateTime, lineSlice, besideLine,   text, num, bool, dateTime, coded, range,
  ref, val, eq, lte, gte, and, iff, ladder,
  mapLayer,
} from '../lib/util.mjs';
import { STREETS, INSPECTORS } from '../lib/places.mjs';

const SURFACES = ['Concrete', 'Asphalt', 'Brick', 'Gravel'];
const RAMP_TYPES = ['Perpendicular', 'Parallel', 'Diagonal', 'Blended transition'];
const BARRIERS = ['Utility pole', 'Missing curb ramp', 'Heaved panel', 'Overgrown vegetation', 'Stairs only', 'Parked vehicle zone', 'Narrow passage', 'Sign in path'];
const SEVERITY = ['Minor', 'Moderate', 'Severe'];
const ADA_COLORS = [['Compliant', '#2e7d32'], ['Marginal', '#f9a825'], ['Non-compliant', '#c62828']];
const SEV_COLORS = [['Minor', '#f9a825'], ['Moderate', '#ef6c00'], ['Severe', '#c62828']];

const segmentStatus = (w, cs, rs) =>
  w >= 36 && cs <= 2 && rs <= 5 ? 'Compliant' : w >= 32 && cs <= 3 && rs <= 7 ? 'Marginal' : 'Non-compliant';
const rampStatus = (dw, landing, slope) => (dw && landing && slope <= 8.3 ? 'Compliant' : 'Non-compliant');

export default {
  key: 'sidewalks',
  title: 'Sidewalk and ADA Survey',

  pickLists: [],

  dataLayer: {
    title: 'Sidewalk and ADA Survey',
    description: 'Sidewalk segments with measured width and slope, curb ramps, and barriers to getting around on foot or in a wheelchair.',
    tags: ['example', 'sidewalks', 'accessibility', 'ADA', 'transportation'],
    layers: () => [
      {
        id: 'segments', name: 'segments', label: 'Sidewalk segments', geometryType: 'line',
        editingEnabled: true, attachmentsEnabled: true,
        fields: [
          text('street', 'Street', { searchable: true }),
          text('side', 'Side of street', { domain: coded(['North', 'South', 'East', 'West']) }),
          text('surface', 'Surface', { domain: coded(SURFACES) }),
          num('width_in', 'Clear width (in)', { domain: range(12, 120) }),
          num('cross_slope_pct', 'Cross slope (%)', { domain: range(0, 20) }),
          num('running_slope_pct', 'Running slope (%)', { domain: range(0, 30) }),
          bool('lifted', 'Panels lifted or cracked'),
          num('lift_in', 'Largest vertical gap (in)', { domain: range(0, 6) }),
          text('ada_status', 'ADA status'),
          text('surveyor', 'Surveyed by'),
          dateTime('surveyed_at', 'Surveyed'),
          text('notes', 'Notes'),
        ],
      },
      {
        id: 'ramps', name: 'ramps', label: 'Curb ramps', geometryType: 'point',
        editingEnabled: true, attachmentsEnabled: true,
        fields: [
          text('street', 'Street'),
          text('ramp_type', 'Ramp type', { domain: coded(RAMP_TYPES) }),
          bool('detectable_warning', 'Detectable warning surface'),
          text('warning_reason', 'Why not'),
          bool('landing_ok', 'Level landing at the top'),
          num('running_slope_pct', 'Ramp slope (%)', { domain: range(0, 30) }),
          text('ramp_status', 'ADA status'),
          text('surveyor', 'Surveyed by'),
          dateTime('surveyed_at', 'Surveyed'),
        ],
      },
      {
        id: 'barriers', name: 'barriers', label: 'Barriers', geometryType: 'point',
        editingEnabled: true, attachmentsEnabled: true,
        fields: [
          text('street', 'Street'),
          text('barrier_type', 'Barrier', { domain: coded(BARRIERS), searchable: true }),
          text('severity', 'Severity', { domain: coded(SEVERITY) }),
          bool('blocks_path', 'Blocks the whole path'),
          num('clear_width_in', 'Width left to pass (in)', { domain: range(0, 120) }),
          num('est_cost', 'Estimated cost to fix ($)', { domain: range(0, 500000) }),
          text('surveyor', 'Surveyed by'),
          dateTime('surveyed_at', 'Surveyed'),
          text('notes', 'Notes'),
        ],
      },
    ],
  },

  forms: (ctx) => ({
    segments: {
      title: 'Sidewalk segment form',
      description: 'Measure width and slope. The ADA status is worked out for you, and the photo is required when the segment fails.',
      schema: {
        schemaVersion: 1, id: 'sidewalk-segment', title: 'Sidewalk segment',
        linkedLayerId: ctx.layerItemId, linkedLayerKey: 'segments',
        questions: [
          { id: 'street', type: 'select-one', label: 'Street', required: true, appearance: 'dropdown',
            choices: STREETS.map((s) => ({ value: s.name, label: s.name })), bindTo: { layerKey: 'segments', column: 'street' }, layout: { width: 'half' } },
          { id: 'side', type: 'select-one', label: 'Side of street', required: true, appearance: 'dropdown',
            choices: ['North', 'South', 'East', 'West'].map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'segments', column: 'side' }, layout: { width: 'half' } },
          { id: 'surface', type: 'select-one', label: 'Surface', required: true, appearance: 'radio',
            choices: SURFACES.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'segments', column: 'surface' } },
          { id: 'width_in', type: 'number', label: 'Narrowest clear width (in)', min: 12, max: 120, required: true,
            hint: 'Guidelines call for at least 36 inches.', message: 'Width should be between 12 and 120 inches.',
            bindTo: { layerKey: 'segments', column: 'width_in' } },
          { id: 'cross_slope_pct', type: 'number', label: 'Cross slope (%)', min: 0, max: 20, required: true,
            hint: 'Across the walking direction. 2 percent or less.', bindTo: { layerKey: 'segments', column: 'cross_slope_pct' }, layout: { width: 'half' } },
          { id: 'running_slope_pct', type: 'number', label: 'Running slope (%)', min: 0, max: 30, required: true,
            hint: 'Along the walking direction. 5 percent or less.', bindTo: { layerKey: 'segments', column: 'running_slope_pct' }, layout: { width: 'half' } },
          { id: 'lifted', type: 'boolean', label: 'Any lifted or cracked panels?', trueLabel: 'Yes', falseLabel: 'No',
            bindTo: { layerKey: 'segments', column: 'lifted' } },
          { id: 'lift_in', type: 'number', label: 'Largest vertical gap (in)', min: 0, max: 6, required: eq('lifted', true), visibleIf: eq('lifted', true),
            hint: 'A gap over 1/2 inch is a trip hazard.', bindTo: { layerKey: 'segments', column: 'lift_in' } },
          ...ladder({
            id: 'ada_status', label: 'ADA status', otherwise: 'Non-compliant',
            hint: 'Compliant, Marginal or Non-compliant, from the width and the slopes.',
            rules: [
              [and(gte(ref('width_in'), val(36)), lte(ref('cross_slope_pct'), val(2)), lte(ref('running_slope_pct'), val(5))), 'Compliant'],
              [and(gte(ref('width_in'), val(32)), lte(ref('cross_slope_pct'), val(3)), lte(ref('running_slope_pct'), val(7))), 'Marginal'],
            ],
            bindTo: { layerKey: 'segments', column: 'ada_status' },
          }),
          { id: 'photos', type: 'photo', label: 'Photos', maxCount: 4, required: eq('ada_status', 'Non-compliant'),
            hint: 'Required when the segment is non-compliant.' },
          { id: 'notes', type: 'multiline', label: 'Notes', rows: 3, bindTo: { layerKey: 'segments', column: 'notes' } },
          { id: 'surveyed_at', type: 'hidden', label: 'Surveyed', calculate: { call: 'now', args: [] }, bindTo: { layerKey: 'segments', column: 'surveyed_at' } },
        ],
      },
    },
    ramps: {
      title: 'Curb ramp form',
      description: 'Check one curb ramp. Missing detectable warnings have to be explained.',
      schema: {
        schemaVersion: 1, id: 'curb-ramp', title: 'Curb ramp',
        linkedLayerId: ctx.layerItemId, linkedLayerKey: 'ramps',
        questions: [
          { id: 'ramp_type', type: 'select-one', label: 'Ramp type', required: true, appearance: 'dropdown',
            choices: RAMP_TYPES.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'ramps', column: 'ramp_type' } },
          { id: 'detectable_warning', type: 'boolean', label: 'Detectable warning surface (truncated domes)?', trueLabel: 'Yes', falseLabel: 'No', required: true,
            bindTo: { layerKey: 'ramps', column: 'detectable_warning' } },
          { id: 'warning_reason', type: 'select-one', label: 'Why not?', required: true, appearance: 'radio',
            visibleIf: eq('detectable_warning', false),
            choices: ['Never installed', 'Worn off', 'Damaged', 'Under construction'].map((v) => ({ value: v, label: v })),
            bindTo: { layerKey: 'ramps', column: 'warning_reason' } },
          { id: 'landing_ok', type: 'boolean', label: 'Level landing at the top?', trueLabel: 'Yes', falseLabel: 'No', required: true,
            bindTo: { layerKey: 'ramps', column: 'landing_ok' } },
          { id: 'running_slope_pct', type: 'number', label: 'Ramp slope (%)', min: 0, max: 30, required: true, hint: '8.3 percent (1:12) or less.',
            bindTo: { layerKey: 'ramps', column: 'running_slope_pct' } },
          { id: 'ramp_status', type: 'calculated', label: 'ADA status', format: 'text', readOnly: true,
            calculate: iff(and(eq('detectable_warning', true), eq('landing_ok', true), lte(ref('running_slope_pct'), val(8.3))), val('Compliant'), val('Non-compliant')),
            bindTo: { layerKey: 'ramps', column: 'ramp_status' } },
          { id: 'photos', type: 'photo', label: 'Photos', maxCount: 3, required: eq('ramp_status', 'Non-compliant') },
          { id: 'surveyed_at', type: 'hidden', label: 'Surveyed', calculate: { call: 'now', args: [] }, bindTo: { layerKey: 'ramps', column: 'surveyed_at' } },
        ],
      },
    },
    barriers: {
      title: 'Barrier form',
      description: 'Record something in the way. A severe barrier needs a photo, and a blocked path asks how much room is left.',
      schema: {
        schemaVersion: 1, id: 'sidewalk-barrier', title: 'Barrier',
        linkedLayerId: ctx.layerItemId, linkedLayerKey: 'barriers',
        questions: [
          { id: 'barrier_type', type: 'select-one', label: 'What is in the way?', required: true, appearance: 'dropdown',
            choices: BARRIERS.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'barriers', column: 'barrier_type' } },
          { id: 'severity', type: 'select-one', label: 'How bad is it?', required: true, appearance: 'radio',
            choices: SEVERITY.map((v) => ({ value: v, label: v })), bindTo: { layerKey: 'barriers', column: 'severity' } },
          { id: 'blocks_path', type: 'boolean', label: 'Does it block the whole path?', trueLabel: 'Yes', falseLabel: 'No',
            bindTo: { layerKey: 'barriers', column: 'blocks_path' } },
          { id: 'clear_width_in', type: 'number', label: 'Width left to pass (in)', min: 0, max: 120, visibleIf: eq('blocks_path', false),
            hint: 'Under 36 inches will not fit a wheelchair.', bindTo: { layerKey: 'barriers', column: 'clear_width_in' } },
          { id: 'photos', type: 'photo', label: 'Photos', maxCount: 4, required: eq('severity', 'Severe') },
          { id: 'est_cost', type: 'number', label: 'Estimated cost to fix', currency: 'USD', min: 0, max: 500000,
            bindTo: { layerKey: 'barriers', column: 'est_cost' } },
          { id: 'notes', type: 'multiline', label: 'Notes', rows: 3, bindTo: { layerKey: 'barriers', column: 'notes' } },
          { id: 'surveyed_at', type: 'hidden', label: 'Surveyed', calculate: { call: 'now', args: [] }, bindTo: { layerKey: 'barriers', column: 'surveyed_at' } },
        ],
      },
    },
  }),

  map: (ctx) => ({
    title: 'Sidewalk and ADA Survey Map',
    description: 'Sidewalks colored by ADA status, curb ramps by compliance and barriers by severity.',
    center: [-78.8685, 38.4495], zoom: 15.2,
    layers: [
      mapLayer({
        id: 'segments', title: 'Sidewalk segments', itemId: ctx.layerItemId, layerKey: 'segments', geometry: 'line',
        by: 'ada_status', categories: ADA_COLORS, style: { line: { width: 5 } },
        label: '{{street}}', labelsMinZoom: 14.5, labelSize: 11,
        popupTitle: '{{street}} {{side}} side', popupFields: ['ada_status', 'surface', 'width_in', 'cross_slope_pct', 'running_slope_pct', 'lifted'],
        searchFields: ['street'],
      }),
      mapLayer({
        id: 'ramps', title: 'Curb ramps', itemId: ctx.layerItemId, layerKey: 'ramps', geometry: 'point',
        by: 'ramp_status', categories: [['Compliant', '#2e7d32'], ['Non-compliant', '#c62828']], style: { point: { radius: 6, strokeColor: '#111827' } },
        label: '{{ramp_type}}', labelsMinZoom: 15.5,
        popupTitle: 'Curb ramp, {{street}}', popupFields: ['ramp_status', 'ramp_type', 'detectable_warning', 'warning_reason', 'running_slope_pct'],
      }),
      mapLayer({
        id: 'barriers', title: 'Barriers', itemId: ctx.layerItemId, layerKey: 'barriers', geometry: 'point',
        by: 'severity', categories: SEV_COLORS, style: { point: { radius: 8 } },
        label: '{{barrier_type}}', labelsMinZoom: 14.5,
        popupTitle: '{{barrier_type}}', popupFields: ['severity', 'blocks_path', 'clear_width_in', 'est_cost', 'street'],
        searchFields: ['barrier_type', 'street'],
      }),
    ],
  }),

  collection: () => ({
    title: 'Sidewalk and ADA Survey',
    description: 'Survey sidewalks, curb ramps and barriers for accessibility. Shows line, point and barrier layers on one map, measurements with limits, an ADA status that is calculated for you, questions that only appear when they apply, required photos for failures, and streaming line capture.',
    tags: ['example', 'sidewalks', 'accessibility', 'ADA', 'transportation'],
    extra: { gpsAccuracy: { requiredM: 3 } },
  }),

  records(ctx) {
    const rng = makeRng(2026125);
    const segments = [];
    const ramps = [];
    const barriers = [];
    for (const s of STREETS) {
      const per = Math.max(3, Math.round(s.trees / 2));
      for (const side of [1, -1]) {
        for (let i = 0; i < per; i++) {
          const t0 = i / per + 0.01;
          const t1 = (i + 1) / per - 0.01;
          const surface = rng.weighted([['Concrete', 9], ['Brick', 2], ['Asphalt', 1]]);
          const good = rng.chance(0.55);
          const width = good ? rng.int(48, 72) : rng.int(26, 44);
          const cs = good ? rng.float(0.5, 2, 1) : rng.float(1.5, 4.5, 1);
          const rs = good ? rng.float(0.5, 4.5, 1) : rng.float(3, 9, 1);
          const lifted = !good && rng.chance(0.6);
          const status = segmentStatus(width, cs, rs);
          const dir = Math.abs(s.line[0][0] - s.line[1][0]) > Math.abs(s.line[0][1] - s.line[1][1]) ? ['North', 'South'] : ['East', 'West'];
          segments.push({
            geometry: { type: 'LineString', coordinates: lineSlice(s.line, t0, t1, side * 4.5) },
            photos: status === 'Non-compliant' ? ['sidewalk-bad'] : [],
            properties: {
              street: s.name, side: side > 0 ? dir[0] : dir[1], surface, width_in: width,
              cross_slope_pct: cs, running_slope_pct: rs, lifted, lift_in: lifted ? rng.float(0.5, 2.5, 1) : null,
              ada_status: status, surveyor: rng.pick(INSPECTORS),
              surveyed_at: isoDateTime(daysAgo(ctx.today, rng.int(2, 90), rng.int(8, 16), rng.int(0, 59))),
              notes: lifted && surface === 'Brick' ? 'Roots are pushing the bricks up near the tree pit.' : null,
            },
          });
          if (i === 0 || rng.chance(0.4)) {
            const dw = rng.chance(0.65);
            const landing = rng.chance(0.8);
            const slope = rng.float(5, 11, 1);
            ramps.push({
              geometry: { type: 'Point', coordinates: besideLine(s.line, t0 - 0.01, side * 6) },
              photos: rampStatus(dw, landing, slope) === 'Compliant' ? [] : ['ramp-bad'],
              properties: {
                street: s.name, ramp_type: rng.pick(RAMP_TYPES), detectable_warning: dw,
                warning_reason: dw ? null : rng.pick(['Never installed', 'Worn off']),
                landing_ok: landing, running_slope_pct: slope, ramp_status: rampStatus(dw, landing, slope),
                surveyor: rng.pick(INSPECTORS),
                surveyed_at: isoDateTime(daysAgo(ctx.today, rng.int(2, 90), rng.int(8, 16), rng.int(0, 59))),
              },
            });
          }
          if (!good && rng.chance(0.55)) {
            const type = rng.pick(BARRIERS);
            const severity = rng.weighted([['Minor', 4], ['Moderate', 4], ['Severe', 2]]);
            const blocks = severity === 'Severe' ? rng.chance(0.6) : false;
            barriers.push({
              geometry: { type: 'Point', coordinates: besideLine(s.line, (t0 + t1) / 2, side * 4.5) },
              photos: severity === 'Severe' ? ['barrier-severe'] : [],
              properties: {
                street: s.name, barrier_type: type, severity, blocks_path: blocks,
                clear_width_in: blocks ? null : rng.int(18, 40),
                est_cost: rng.pick([250, 600, 1200, 3500, 8000, 15000]),
                surveyor: rng.pick(INSPECTORS),
                surveyed_at: isoDateTime(daysAgo(ctx.today, rng.int(2, 90), rng.int(8, 16), rng.int(0, 59))),
                notes: type === 'Heaved panel' ? 'Vertical gap over an inch at the joint.' : null,
              },
            });
          }
        }
      }
    }
    return { segments, ramps, barriers };
  },
};
