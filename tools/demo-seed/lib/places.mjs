// SPDX-License-Identifier: AGPL-3.0-or-later
// Where the demo data sits: a few streets and parks in a small downtown.
// The streets are approximate centerlines, and the parks and the people
// are made up. Nothing here describes a real agency's assets.

export const INSPECTORS = ['J. Ortiz', 'A. Nguyen', 'R. Patel', 'M. Brooks', 'S. Whitfield'];

export const STREETS = [
  { name: 'Main Street', trees: 9, line: [[-78.8690, 38.4425], [-78.8689, 38.4500], [-78.8687, 38.4580]] },
  { name: 'Market Street', trees: 7, line: [[-78.8765, 38.4472], [-78.8690, 38.4474], [-78.8610, 38.4477]] },
  { name: 'Liberty Street', trees: 6, line: [[-78.8730, 38.4432], [-78.8727, 38.4500], [-78.8725, 38.4560]] },
  { name: 'Mason Street', trees: 6, line: [[-78.8652, 38.4432], [-78.8648, 38.4500], [-78.8646, 38.4560]] },
  { name: 'Water Street', trees: 6, line: [[-78.8745, 38.4506], [-78.8670, 38.4509], [-78.8600, 38.4512]] },
];

// Rough park outlines, closed rings in lon/lat.
export const PARKS = [
  {
    name: 'Riverside Park', kind: 'Community', restrooms: true,
    ring: [[-78.8815, 38.4572], [-78.8782, 38.4575], [-78.8770, 38.4592], [-78.8790, 38.4604], [-78.8818, 38.4596], [-78.8815, 38.4572]],
  },
  {
    name: 'Maple Hill Park', kind: 'Neighborhood', restrooms: false,
    ring: [[-78.8598, 38.4408], [-78.8575, 38.4406], [-78.8568, 38.4420], [-78.8580, 38.4430], [-78.8600, 38.4424], [-78.8598, 38.4408]],
  },
  {
    name: 'Founders Commons', kind: 'Pocket', restrooms: false,
    ring: [[-78.86935, 38.44915], [-78.86880, 38.44915], [-78.86880, 38.44955], [-78.86935, 38.44955], [-78.86935, 38.44915]],
  },
  {
    name: 'Creekside Natural Area', kind: 'Natural area', restrooms: false,
    ring: [[-78.8700, 38.4395], [-78.8660, 38.4392], [-78.8648, 38.4408], [-78.8672, 38.4418], [-78.8702, 38.4412], [-78.8700, 38.4395]],
  },
];
