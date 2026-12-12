// SPDX-License-Identifier: AGPL-3.0-or-later
// Picks the basemap the example maps draw on, so they never render on white.
// Order: --basemap <title or id>, then a self-hosted street basemap ("Streets (hosted)" or
// a title with "street tiles"), then OpenStreetMap. Self-hosted tiles are
// preferred because map books can print them.

export async function findBasemap(api, wanted) {
  if (api.dryRun) return '';
  const res = await api.get('/items?type=basemap&limit=100');
  const list = (Array.isArray(res) ? res : (res.items ?? [])).filter((i) => !i.deletedAt);
  const byId = wanted && list.find((i) => i.id === wanted);
  const byTitle = wanted && list.find((i) => i.title.toLowerCase() === wanted.toLowerCase());
  const own = list.find((i) => /street tiles|streets \(hosted\)/i.test(i.title));
  const osm = list.find((i) => /openstreetmap/i.test(i.title));
  const pick = byId ?? byTitle ?? own ?? osm ?? list[0];
  console.log(pick ? `basemap: "${pick.title}"` : 'basemap: none found, maps keep the portal default');
  return pick?.id ?? '';
}

/** Example maps saved with no basemap get one; maps that chose their own keep it. */
export async function fixExampleMaps(api, basemapId) {
  if (!basemapId || api.dryRun) return;
  console.log('\n== Basemaps on example maps');
  const res = await api.get('/items?mine=true&type=map&limit=100');
  const maps = (Array.isArray(res) ? res : (res.items ?? [])).filter((m) => !m.deletedAt && (m.tags ?? []).includes('example'));
  for (const m of maps) {
    const full = await api.get(`/items/${m.id}`);
    if (full.data?.basemap) continue;
    await api.patch(`/items/${m.id}`, { data: { ...full.data, basemap: basemapId }, expectedUpdatedAt: full.updatedAt });
    console.log(`  basemap set on "${m.title}"`);
  }
}
