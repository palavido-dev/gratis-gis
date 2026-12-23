#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Removes what seed.mjs made: trashes then purges each item in the state file.
//
//   node tools/loadtest/cleanup.mjs --key-file ./admin.key [--state path]

import { readFileSync } from 'node:fs';
import { Api, confirmHost, itemId, parseArgs, readKeys } from './lib.mjs';

const opts = parseArgs(process.argv.slice(2), {
  keyFile: { default: process.env.LOADTEST_ADMIN_KEY_FILE },
  state: { default: 'tools/loadtest/results/state.json' },
  confirmHost: { default: process.env.LOADTEST_CONFIRM_HOST },
});
if (!opts.keyFile) {
  console.error('Usage: cleanup.mjs --key-file <file> --confirm-host <host> [--state path]');
  process.exit(2);
}
const state = JSON.parse(readFileSync(opts.state, 'utf8'));
confirmHost(state.base, opts.confirmHost, 'Cleanup');
const api = new Api({ base: state.base, key: readKeys(opts.keyFile)[0] });
let failed = 0;
// Newest first: the collection, then the map, then the layer.
for (const raw of [...state.created].reverse()) {
  const id = itemId(raw);
  try {
    await api.del(`/items/${id}`);
  } catch (e) {
    if (!/404/.test(String(e.message))) { console.error(`trash ${id}: ${e.message}`); failed++; continue; }
  }
  try {
    await api.del(`/items/${id}/purge`);
    console.log(`removed ${id}`);
  } catch (e) {
    console.error(`purge ${id}: ${e.message}`);
    failed++;
  }
}
if (!failed) console.log('Now run Admin, purge orphaned uploads, to free the photo files, and check the storage page.');
process.exit(failed ? 1 : 0);
