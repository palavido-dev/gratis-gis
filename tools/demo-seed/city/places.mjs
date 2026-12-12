// SPDX-License-Identifier: AGPL-3.0-or-later
// The made-up city that ties the demo together. It is drawn around the same
// small downtown as the field collections (lib/places.mjs): one study area,
// split into four wards, with a few public buildings. Names, people and
// addresses are invented.

import { STREETS } from '../lib/places.mjs';

// Study area: a rectangle around downtown, larger than every collection.
export const BOUNDARY_RING = [
  [-78.8850, 38.4380], [-78.8540, 38.4380], [-78.8540, 38.4625], [-78.8850, 38.4625], [-78.8850, 38.4380],
];

const SPLIT_LON = -78.8690;
const SPLIT_LAT = 38.4500;
const [W, E, S, N] = [-78.8850, -78.8540, 38.4380, 38.4625];
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];

export const WARDS = [
  { no: 1, name: 'Ward 1 (Northwest)', member: 'Councilmember R. Alvarez', population: 4180, ring: rect(W, SPLIT_LAT, SPLIT_LON, N) },
  { no: 2, name: 'Ward 2 (Northeast)', member: 'Councilmember T. Okafor', population: 3920, ring: rect(SPLIT_LON, SPLIT_LAT, E, N) },
  { no: 3, name: 'Ward 3 (Southwest)', member: 'Councilmember P. Lindqvist', population: 4410, ring: rect(W, S, SPLIT_LON, SPLIT_LAT) },
  { no: 4, name: 'Ward 4 (Southeast)', member: 'Councilmember D. Haverford', population: 3740, ring: rect(SPLIT_LON, S, E, SPLIT_LAT) },
];

export function wardOf([lon, lat]) {
  const north = lat >= SPLIT_LAT;
  const east = lon >= SPLIT_LON;
  return WARDS[north ? (east ? 1 : 0) : east ? 3 : 2];
}

export const FACILITIES = [
  { name: 'Station 1 (Main Street)', kind: 'Fire station', at: [-78.8692, 38.4462], staffed: true },
  { name: 'Station 2 (Riverside)', kind: 'Fire station', at: [-78.8780, 38.4560], staffed: true },
  { name: 'Station 3 (Maple Hill)', kind: 'Fire station', at: [-78.8590, 38.4420], staffed: false },
  { name: 'Police headquarters', kind: 'Police', at: [-78.8665, 38.4478], staffed: true },
  { name: 'Central Library', kind: 'Library', at: [-78.8728, 38.4490], staffed: true },
  { name: 'Mason Street Elementary', kind: 'School', at: [-78.8650, 38.4540], staffed: true },
  { name: 'Liberty Middle School', kind: 'School', at: [-78.8735, 38.4445], staffed: true },
  { name: 'Valley Regional Hospital', kind: 'Hospital', at: [-78.8610, 38.4590], staffed: true },
  { name: 'Public Works Yard', kind: 'Public works', at: [-78.8800, 38.4410], staffed: true },
  { name: 'City Hall', kind: 'Government', at: [-78.8695, 38.4492], staffed: true },
];

export { STREETS };
