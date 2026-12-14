// SPDX-License-Identifier: AGPL-3.0-or-later
// Tidies the two examples that were built by hand before this script existed:
// only their descriptions, tags and sharing change, never their data or structure.

const DESCRIPTIONS = {
  'Crew Daily Check-in (example)': 'A form-only collection with no map. A crew lead starts the day with a check-in: who is on site, a safety checklist, equipment and a note. Shows form-first collecting and drafts.',
  'Stormwater Sampling (example)': 'Sampling sites on the map, a visit record for every trip to a site, and a sample record for every bottle taken on a visit. Shows three levels of related records.',
};

export async function polishExisting(api) {
  console.log('\n== Existing examples');
  for (const [title, description] of Object.entries(DESCRIPTIONS)) {
    const item = await api.findItem('data_collection', title);
    if (!item) { console.log(`  not found: "${title}"`); continue; }
    const full = await api.get(`/items/${item.id}`);
    const tags = [...new Set([...(full.tags ?? []), 'example'])];
    // Shared with the organization, so demo users can collect through it:
    // what collectors may do comes from the collection's own sharing.
    const access = full.access === 'private' ? 'org' : full.access;
    // These predate the collector access setting, which grants nothing
    // until it is set. Demo users collect through the examples.
    const data = full.data?.collectorAccess ? full.data : { ...full.data, collectorAccess: { actions: 'add-edit', rows: 'all' } };
    await api.patch(`/items/${item.id}`, { description, tags, access, data, expectedUpdatedAt: full.updatedAt });
    console.log(`  described "${title}"`);
  }
}
