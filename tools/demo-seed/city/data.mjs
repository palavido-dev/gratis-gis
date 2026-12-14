// SPDX-License-Identifier: AGPL-3.0-or-later
// Layer definitions and records for the city module. Deterministic: the same
// run day gives the same rows (dates are relative to `today`).
import {
  makeRng, daysAgo, isoDateTime, besideLine,
  text, num, int, bool, dateTime, coded, range,
} from '../lib/util.mjs';
import { WARDS, wardOf, FACILITIES, STREETS } from './places.mjs';
import { INSPECTORS } from '../lib/places.mjs';

export const REQUEST_CATEGORIES = [
  ['Pothole', 30], ['Streetlight out', 18], ['Missed trash pickup', 16], ['Graffiti', 7],
  ['Fallen tree or limb', 8], ['Damaged sign', 6], ['Water leak', 7], ['Sidewalk hazard', 8],
];
export const STATUSES = ['Open', 'In progress', 'Closed'];
export const PRIORITIES = ['Low', 'Normal', 'High'];
export const CREWS = ['Streets crew', 'Forestry crew', 'Water crew', 'Sanitation', 'Signs and lighting'];
const CREW_FOR = {
  Pothole: 'Streets crew', 'Streetlight out': 'Signs and lighting', 'Missed trash pickup': 'Sanitation',
  Graffiti: 'Streets crew', 'Fallen tree or limb': 'Forestry crew', 'Damaged sign': 'Signs and lighting',
  'Water leak': 'Water crew', 'Sidewalk hazard': 'Streets crew',
};

export const LAYER_TITLES = {
  wards: 'Town Wards (example data)',
  facilities: 'Public Facilities (example data)',
  hydrants: 'Fire Hydrants (example data)',
  requests: 'Service Requests (example data)',
};

export const wardsLayer = () => [{
  id: 'wards', name: 'wards', label: 'Wards', geometryType: 'polygon', editingEnabled: true,
  // One label point per ward, so a ward that crosses tile edges is named once.
  tiles: { labelPoints: true },
  fields: [
    int('ward_no', 'Ward', { searchable: true }),
    text('name', 'Name', { searchable: true }),
    int('population', 'Population'),
  ],
}];

export const facilitiesLayer = () => [{
  id: 'facilities', name: 'facilities', label: 'Facilities', geometryType: 'point', editingEnabled: true,
  fields: [
    text('name', 'Name', { searchable: true }),
    text('kind', 'Kind', { domain: coded([...new Set(FACILITIES.map((f) => f.kind))]) }),
    bool('staffed', 'Staffed around the clock'),
    text('ward', 'Ward'),
  ],
}];

export const hydrantsLayer = () => [{
  id: 'hydrants', name: 'hydrants', label: 'Hydrants', geometryType: 'point', editingEnabled: true, attachmentsEnabled: true,
  childLayerIds: ['flow_tests'],
  fields: [
    text('hydrant_id', 'Hydrant ID', { searchable: true }),
    text('status', 'Status', { domain: coded(['In service', 'Needs flow test', 'Out of service']) }),
    int('install_year', 'Year installed', { domain: range(1950, 2026) }),
    text('street', 'Street'),
    text('ward', 'Ward'),
  ],
}, {
  id: 'flow_tests', name: 'flow_tests', label: 'Flow tests', geometryType: null, editingEnabled: true,
  parentLayerId: 'hydrants', parentFkColumn: 'hydrant_gid',
  recordName: 'Flow test', onParentDelete: 'delete', relatedSortField: 'tested_at', relatedSummaryField: 'flow_gpm',
  fields: [
    dateTime('tested_at', 'Tested'),
    text('tester', 'Tested by'),
    num('flow_gpm', 'Flow (gpm)', { domain: range(0, 3000) }),
    num('static_psi', 'Static pressure (psi)', { domain: range(0, 150) }),
  ],
}];

export const requestsLayer = () => [{
  id: 'requests', name: 'requests', label: 'Requests', geometryType: 'point', editingEnabled: true, attachmentsEnabled: true,
  childLayerIds: ['work_log'],
  fields: [
    text('request_no', 'Request', { searchable: true }),
    text('category', 'Category', { domain: coded(REQUEST_CATEGORIES.map(([c]) => c)), searchable: true }),
    text('status', 'Status', { domain: coded(STATUSES) }),
    text('priority', 'Priority', { domain: coded(PRIORITIES) }),
    dateTime('reported_at', 'Reported'),
    dateTime('closed_at', 'Closed'),
    int('days_open', 'Days open'),
    text('ward', 'Ward', { searchable: true }),
    text('street', 'Street'),
    text('crew', 'Assigned crew', { domain: coded(CREWS) }),
    text('description', 'What was reported'),
  ],
}, {
  id: 'work_log', name: 'work_log', label: 'Work log', geometryType: null, editingEnabled: true,
  parentLayerId: 'requests', parentFkColumn: 'request_gid',
  recordName: 'Work log entry', onParentDelete: 'delete', relatedSortField: 'logged_at', relatedSummaryField: 'action',
  fields: [
    dateTime('logged_at', 'Logged'),
    text('by', 'By'),
    text('action', 'What was done'),
    num('hours', 'Crew hours', { domain: range(0, 80) }),
  ],
}];

const DESCRIPTIONS = {
  Pothole: ['Deep pothole in the travel lane', 'Pothole near the crosswalk', 'Cracked pavement breaking apart'],
  'Streetlight out': ['Light out for a week', 'Light flickers at night', 'Pole light dark on the whole block'],
  'Missed trash pickup': ['Bins not emptied on pickup day', 'Recycling skipped'],
  Graffiti: ['Tagging on a retaining wall', 'Paint on a utility box'],
  'Fallen tree or limb': ['Large limb across the sidewalk', 'Tree leaning over the road after wind'],
  'Damaged sign': ['Stop sign bent over', 'Street name sign missing'],
  'Water leak': ['Water running in the gutter', 'Wet spot growing near the curb'],
  'Sidewalk hazard': ['Raised slab that trips walkers', 'Missing section of sidewalk'],
};

/** Records for all four layers. `today` is a Date. */
export function cityRecords(today) {
  const rng = makeRng(2026);
  const wardRows = WARDS.map((w) => ({
    globalId: rng.uuid(),
    geometry: { type: 'Polygon', coordinates: [w.ring] },
    properties: { ward_no: w.no, name: w.name, population: w.population },
  }));

  const facilityRows = FACILITIES.map((f) => ({
    globalId: rng.uuid(),
    geometry: { type: 'Point', coordinates: f.at },
    properties: { name: f.name, kind: f.kind, staffed: f.staffed, ward: wardOf(f.at).name },
  }));

  const hydrants = [];
  let h = 0;
  for (const s of STREETS) {
    const n = 12;
    for (let i = 0; i < n; i++) {
      const pt = besideLine(s.line, (i + 0.5) / n, rng.pick([-8, 8]));
      h += 1;
      const roll = rng.next();
      const status = roll < 0.82 ? 'In service' : roll < 0.95 ? 'Needs flow test' : 'Out of service';
      const gid = rng.uuid();
      hydrants.push({
        globalId: gid, geometry: { type: 'Point', coordinates: pt },
        properties: {
          hydrant_id: `H-${String(h).padStart(3, '0')}`, status, install_year: rng.int(1962, 2022),
          street: s.name, ward: wardOf(pt).name,
        },
        tests: status === 'Out of service' ? [] : Array.from({ length: rng.int(1, 3) }, (_, k) => ({
          globalId: rng.uuid(),
          properties: {
            tested_at: isoDateTime(daysAgo(today, 120 + k * 365 + rng.int(0, 90), 9, 30)),
            tester: rng.pick(INSPECTORS), flow_gpm: rng.int(650, 1650), static_psi: rng.int(48, 92),
          },
        })),
      });
    }
  }

  const requests = [];
  const N = 320;
  for (let i = 0; i < N; i++) {
    const category = rng.weighted(REQUEST_CATEGORIES);
    // More recent requests are more often still open; older ones are closed.
    const age = Math.floor(Math.pow(rng.next(), 1.4) * 540) + 1;
    const stillOpen = age < 6 ? rng.chance(0.85) : age < 30 ? rng.chance(0.35) : rng.chance(0.04);
    const status = !stillOpen ? 'Closed' : rng.chance(0.55) ? 'In progress' : 'Open';
    const reportedAt = daysAgo(today, age, rng.int(7, 19), rng.pick([0, 12, 25, 41, 52]));
    let closedAt = null;
    let daysOpen = age;
    if (status === 'Closed') {
      const took = Math.min(age, Math.max(1, Math.round(rng.float(1, 14, 0) * (category === 'Pothole' ? 1.5 : 1))));
      closedAt = new Date(reportedAt.getTime() + took * 86400000);
      daysOpen = took;
    }
    const s = rng.pick(STREETS);
    const t = rng.float(0.03, 0.97, 3);
    const pt = besideLine(s.line, t, rng.pick([-14, -6, 6, 14]));
    const priority = category === 'Water leak' || category === 'Fallen tree or limb' ? rng.weighted([['High', 6], ['Normal', 3]])
      : rng.weighted([['Low', 4], ['Normal', 8], ['High', 2]]);
    const gid = rng.uuid();
    requests.push({
      globalId: gid, geometry: { type: 'Point', coordinates: pt },
      properties: {
        request_no: `SR-${String(1000 + i)}`, category, status, priority,
        reported_at: isoDateTime(reportedAt), ...(closedAt ? { closed_at: isoDateTime(closedAt) } : {}),
        days_open: daysOpen, ward: wardOf(pt).name, street: s.name, crew: CREW_FOR[category],
        description: rng.pick(DESCRIPTIONS[category]),
      },
      log: status === 'Open' ? [] : [
        { globalId: rng.uuid(), properties: { logged_at: isoDateTime(new Date(reportedAt.getTime() + 86400000)), by: rng.pick(INSPECTORS), action: 'Inspected and scheduled', hours: 0.5 } },
        ...(status === 'Closed' ? [{ globalId: rng.uuid(), properties: { logged_at: isoDateTime(closedAt), by: rng.pick(INSPECTORS), action: 'Work completed', hours: rng.float(0.5, 6, 1) } }] : []),
      ],
    });
  }
  return { wardRows, facilityRows, hydrants, requests, today };
}
