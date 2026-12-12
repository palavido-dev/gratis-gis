// SPDX-License-Identifier: AGPL-3.0-or-later
// Steps that need something on the server beyond content: report templates
// (always run), and two background jobs that run only when asked for:
//   --travel-time   fire station response areas (needs a routing region)
//   --map-book      a six-page map book of the town. Map books are on by default; the
//                   Explorer map's basemap must allow bulk tile downloads, so run it as
//                   --map-book --basemap "Streets (hosted)" (OpenStreetMap is refused
//                   at the plan step).
// Each job is queued, watched until it finishes, and its result is reported.
import { BOUNDARY_RING, FACILITIES } from './places.mjs';

const REQUEST_REPORT = `# Service request {{request_no}}

**{{category}}** on **{{street}}**, {{ward}}

| | |
|---|---|
| Status | {{status}} |
| Priority | {{priority}} |
| Reported | {{reported_at}} |
| Closed | {{closed_at}} |
| Days open | {{days_open}} |
| Assigned crew | {{crew}} |

## What was reported

{{description}}

## Photos

{{photos}}

*Example data for an invented town.*
`;

export async function reportTemplates(api, { requestsId, treesLayerTitle = 'Street Tree Inventory', access }) {
  console.log('\n== Report templates');
  await api.upsertItem('report_template', {
    title: 'Service request report (example data)', access, tags: ['example', 'city', 'report'],
    description: 'One page per service request, as a PDF. Open any request on the Service Requests layer and choose Report.',
    data: { version: 1, sources: [{ itemId: requestsId, layerKey: 'requests' }], body: REQUEST_REPORT, page: { size: 'letter', orientation: 'portrait' }, fileName: 'service-request' },
  });
  const trees = await api.findItem('data_layer', treesLayerTitle);
  if (!trees) { console.log(`  skip tree report: "${treesLayerTitle}" not found`); return; }
  await api.upsertItem('report_template', {
    title: 'Street tree inspection report (example data)', access, tags: ['example', 'report', 'trees'],
    description: 'A one-page inspection report for a street tree, with its photos.',
    data: {
      version: 1, sources: [{ itemId: trees.id, layerKey: 'trees' }], page: { size: 'letter', orientation: 'portrait' }, fileName: 'tree-report',
      body: '# Street tree inspection\n\n| | |\n|---|---|\n| Tree | {{tag}} |\n| Species | {{species}} |\n| Condition | {{condition}} |\n| Street | {{street}} |\n\n{{photos}}\n\n*Example data for an invented town.*\n',
    },
  });
}

async function watch(api, path, done, label) {
  for (let i = 0; i < 120; i++) {
    const r = await api.get(path);
    const job = r.job ?? r;
    if (done(job)) { console.log(`  ${label}: ${job.state}${job.error ? ` (${job.error})` : ''}`); return job; }
    await new Promise((res) => setTimeout(res, 5000));
  }
  console.log(`  ${label}: still running after 10 minutes; check the job in the portal`);
  return null;
}

/** Drive-time areas around the fire stations: 4, 6 and 8 minutes. */
export async function travelTime(api) {
  console.log('\n== Travel time areas (fire stations)');
  const points = FACILITIES.filter((f) => f.kind === 'Fire station')
    .map((f, i) => ({ id: `station-${i + 1}`, label: f.name, lon: f.at[0], lat: f.at[1] }));
  if (api.dryRun) { console.log(`  [dry run] ${points.length} stations`); return; }
  const TITLE = 'Fire station response areas (example data)';
  const existing = await api.findItem('data_layer', TITLE);
  if (existing) { console.log(`  skip: "${TITLE}" already exists`); return; }
  const r = await api.post('/travel-time-jobs', {
    title: TITLE, mode: 'auto', direction: 'from', minutes: [4, 6, 8], points,
  });
  console.log(`  queued job ${r.job.id}, result item ${r.targetItemId}`);
  const job = await watch(api, `/travel-time-jobs/${r.job.id}`, (j) => ['succeeded', 'failed', 'cancelled'].includes(j.state), 'travel time');
  if (job?.state === 'succeeded') console.log(`  drawn ${job.drawn}, skipped ${JSON.stringify(job.skipped)}`);
}

/** A small book of the town on the Explorer map: 1 inch = 500 ft on letter landscape. */
export async function mapBook(api, { mapId, requestsId }) {
  console.log('\n== Map book (town atlas)');
  if (api.dryRun) { console.log('  [dry run] one map book'); return; }
  const body = {
    title: 'Harlow Falls atlas (example data)', mapId, paper: { size: 'letter', orientation: 'landscape' },
    system: 'imperial', scaleUnits: 500, overlap: 0.1,
    source: { kind: 'area', polygons: [[BOUNDARY_RING]] }, exclude: [],
    cover: { subtitle: 'Example data for an invented town' }, adjacentLabels: true, locale: 'en',
    index: { layout: 'auto', layers: [{ itemId: requestsId, layerKey: 'requests', field: 'street' }] },
  };
  const plan = await api.post('/map-books/plan', body);
  console.log(`  plan: ${plan.pageCount ?? '?'} pages at ${plan.scaleLabel ?? '?'}`);
  const r = await api.post('/map-books', body);
  const job = await watch(api, `/map-books/${r.job.id}`, (j) => ['succeeded', 'failed', 'cancelled', 'expired'].includes(j.state), 'map book');
  if (job?.state === 'succeeded') {
    console.log(`  ${job.pageCount} pages, ${job.sizeBytes} bytes, scale ${job.scaleLabel}`);
    const link = await api.post(`/map-books/${job.id}/download-link`, {});
    console.log(`  download (15 minutes): ${link.url}`);
  }
}
