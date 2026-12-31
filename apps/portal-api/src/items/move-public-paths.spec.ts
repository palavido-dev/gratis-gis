// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Fails when a new file starts deciding on public access. Why it matters: while a layer is being moved to
// GratisGIS it may be half-copied. Everything that goes through the shared access check (SharingService)
// refuses everyone but the owner and the org admins for such a layer. A path that decides on
// `access === 'public'` by itself never asks that check, so the only protection it has is that a move cannot
// start on a layer that is already public or shared (move-start-check.ts).
//
// So a new file that decides on public access is a new way to serve a layer, and whoever adds it has to
// decide, on purpose, that a layer in an open move cannot reach it: either it asks the shared check, or it
// can only ever see layers that were private when their move began. Then add the file to the list below.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '..');
const DECIDES_ON_PUBLIC = /access\s*(===|!==|==)\s*'public'|access:\s*'public'|access: \{ in: \[[^\]]*'public'/;

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'testing' || name === 'node_modules') continue;
      walk(full, out);
    } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
}

/** Source files that decide on public access themselves. Reviewed against a layer in an open move. */
const REVIEWED = [
  'src/admin/admin-branding.controller.ts',
  'src/admin/admin-users.controller.ts',
  'src/area-of-interest/area-of-interest.service.ts',
  // Reads only boundary items (their geometry), never a layer.
  'src/data-layer/collection-setter-limits.ts',
  'src/export-ago/export-extras.ts',
  'src/expressions/expression-data.ts',
  'src/featureserver/featureserver-access.service.ts',
  'src/groups/groups.service.ts',
  'src/import-ago/people.ts',
  'src/items/arcgis-copy-to-data-layer.service.ts',
  'src/items/basemap-key.ts',
  'src/items/comments.service.ts',
  'src/items/default-basemap.ts',
  'src/items/drawings.service.ts',
  'src/items/item-bbox.ts',
  'src/items/items.controller.ts',
  'src/items/items.service.ts',
  'src/items/meta-ui.ts',
  'src/items/move-share-guard.ts',
  'src/items/open-data.ts',
  'src/items/sharing.service.ts',
  'src/items/web-map-json.service.ts',
  'src/ogc-services/wms/wms.service.ts',
  'src/ogc-services/wmts/wmts.service.ts',
  'src/org-archive/archive-source.ts',
  'src/point-cloud/point-cloud.service.ts',
  'src/public/ogc/aardvark.controller.ts',
  'src/public/ogc/citation.controller.ts',
  'src/public/ogc/features.controller.ts',
  'src/public/ogc/records-catalog.controller.ts',
  'src/public/ogc/records-core.ts',
  'src/public/ogc/records.controller.ts',
  'src/public/ogc/styles.controller.ts',
  'src/public/ogc/tiles.controller.ts',
  'src/public/open-data.controller.ts',
  'src/public/open-download.controller.ts',
  'src/public/public-csw.controller.ts',
  'src/public/public-geo-limit.ts',
  'src/public/public-proxy.controller.ts',
  'src/public/public.controller.ts',
  'src/public/stac/stac.controller.ts',
  // Reads a public form's definition only to check that a question is a route question; never a layer's features.
  'src/routing/routing.service.ts',
  'src/storage/storage.controller.ts',
  'src/tile-layer/tile-layer.service.ts',
  'src/tools/recipe-runner.service.ts',
  'src/whats-here/whats-here-report.service.ts',
];

describe('files that decide on public access', () => {
  it('are all reviewed against a layer in an open move', () => {
    const files: string[] = [];
    walk(SRC, files);
    const found = files
      .filter((f) => DECIDES_ON_PUBLIC.test(readFileSync(f, 'utf8')))
      .map((f) => ['src', ...relative(SRC, f).split(sep)].join('/'))
      .sort();
    const unreviewed = found.filter((f) => !REVIEWED.includes(f));
    expect({
      unreviewed,
      hint:
        unreviewed.length > 0
          ? 'A file now decides on public access by itself. A layer in an open move (see items/move-share-guard.ts and data-layer/move-start-check.ts) must not reach it. Make it ask SharingService, or show that it only sees layers that were private when their move began, then add it to REVIEWED.'
          : '',
    }).toEqual({ unreviewed: [], hint: '' });
  });

  it('lists nothing that has gone away, so the list stays honest', () => {
    const files: string[] = [];
    walk(SRC, files);
    const found = new Set(
      files
        .filter((f) => DECIDES_ON_PUBLIC.test(readFileSync(f, 'utf8')))
        .map((f) => ['src', ...relative(SRC, f).split(sep)].join('/')),
    );
    expect(REVIEWED.filter((f) => !found.has(f))).toEqual([]);
  });
});
