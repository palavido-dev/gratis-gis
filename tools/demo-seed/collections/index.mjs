// SPDX-License-Identifier: AGPL-3.0-or-later
// The registry of example collections. Add a module here and the runner
// (seed.mjs) builds it. Each module is declarative; see lib/build.mjs for
// the contract.
import trees from './trees.mjs';
import signs from './signs.mjs';
import parks from './parks.mjs';
import invasives from './invasives.mjs';
import sidewalks from './sidewalks.mjs';

export const COLLECTIONS = [trees, signs, parks, invasives, sidewalks];
