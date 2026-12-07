// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import { cleanImportedItemData } from '../org-archive/archive-item-check.js';
import {
  APP_PACKAGE_FORMAT,
  CURRENT_CUSTOM_APP_VERSION,
  migrateCustomAppData,
  type AppPackage,
  type CustomAppData,
} from '@gratis-gis/shared-types';

import { collectFieldsBySource } from './app-package-fields.js';
import { parseAppPackage } from './app-package-parse.js';
import { rewriteAppForImport } from './app-package-rewrite.js';
import { sanitizeAppValue } from './app-package-sanitize.js';
import { checkLayers, fitPackageToLimit } from './app-package.service.js';

const LAYER_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const LAYER_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const MAP = 'cccccccc-0000-4000-8000-00000000000c';
const THEME = 'dddddddd-0000-4000-8000-00000000000d';
const LOGO = 'eeeeeeee-0000-4000-8000-00000000000e';
const NEW_A = '11111111-0000-4000-8000-00000000000a';
const NEW_MAP = '22222222-0000-4000-8000-00000000000c';
const NEW_LOGO = '33333333-0000-4000-8000-00000000000e';

function app(): CustomAppData {
  return {
    version: 5,
    mapId: MAP,
    themePresetId: THEME,
    targets: [
      { dataLayerId: LAYER_A, layerKey: 'sites' },
      { dataLayerId: LAYER_B, layerKey: 'visits' },
    ],
    sources: [
      { id: 's1', layer: { dataLayerId: LAYER_A, layerKey: 'sites' } },
      {
        id: 's2',
        layer: { dataLayerId: LAYER_B, layerKey: 'visits' },
        via: { sourceId: 's1', parentField: 'site_id', myField: 'site' },
      },
    ],
    header: {
      logo: { asset: { kind: 'file-item', itemId: LOGO, cachedUrl: 'https://old.example/item-file/o/x/y' } },
    },
    pages: [
      {
        id: 'p1',
        title: 'Home',
        widgets: [
          {
            id: 'w1',
            kind: 'chart',
            layout: { col: 1, row: 1, colSpan: 10, rowSpan: 10 },
            config: { kind: 'chart', sourceId: 's1', targetIndex: 0, groupBy: 'status', valueField: 'acres' },
          },
          {
            id: 'w2',
            kind: 'indicator',
            layout: { col: 1, row: 1, colSpan: 10, rowSpan: 10 },
            config: { kind: 'indicator', sourceId: 's2', targetIndex: 1, valueField: 'count_seen' },
          },
          {
            id: 'w3',
            kind: 'map',
            layout: { col: 1, row: 1, colSpan: 10, rowSpan: 10 },
            config: { kind: 'map', mapId: MAP },
          },
        ],
      },
    ],
  } as unknown as CustomAppData;
}

describe('sanitizeAppValue', () => {
  it('removes credentials and person fields wherever they sit, and keeps layerKey', () => {
    const { value, report } = sanitizeAppValue({
      layerKey: 'sites',
      token: 'abc',
      nested: { ownerId: 'u1', apiKey: 'k', email: 'a@b.org', keep: 1 },
      list: [{ Access_Token: 'z' }, { fine: true }],
    });
    expect(JSON.stringify(value)).not.toMatch(/abc|u1|a@b\.org|"z"/);
    expect(value).toMatchObject({ layerKey: 'sites', nested: { keep: 1 }, list: [{}, { fine: true }] });
    expect(report.removedKeys).toBe(5);
  });

  it('takes credentials out of web addresses and leaves the rest', () => {
    const { value, report } = sanitizeAppValue({
      a: 'https://user:pw@tiles.example/x?token=SECRET&layer=roads',
      b: 'https://tiles.example/x?layer=roads',
      c: 'not a url?token=1',
    });
    expect(value).toEqual({
      a: 'https://tiles.example/x?layer=roads',
      b: 'https://tiles.example/x?layer=roads',
      c: 'not a url?token=1',
    });
    expect(report.scrubbedUrls).toBe(1);
  });

  it('keeps a bare origin as written', () => {
    const { value } = sanitizeAppValue({ u: 'https://tiles.example?key=1' });
    expect(value).toEqual({ u: 'https://tiles.example' });
  });
});

describe('collectFieldsBySource', () => {
  it('reads field settings, filters, and relates per source', () => {
    const a = app();
    a.sources![0]!.where = { combinator: 'all', clauses: [{ field: 'region', op: '==', value: 'x' }] };
    const fields = collectFieldsBySource(a);
    expect([...fields.get('s1')!].sort()).toEqual(['acres', 'region', 'site_id', 'status']);
    expect([...fields.get('s2')!].sort()).toEqual(['count_seen', 'site']);
  });

  it('finds widgets nested in containers and tabs', () => {
    const a = app();
    a.pages[0]!.widgets.push({
      id: 'c1',
      kind: 'container',
      layout: { col: 1, row: 1, colSpan: 1, rowSpan: 1 },
      config: {
        kind: 'container',
        widgets: [
          { id: 'n1', kind: 'filter', layout: { col: 1, row: 1, colSpan: 1, rowSpan: 1 }, config: { kind: 'filter', sourceId: 's2', field: 'inner' } },
        ],
      },
    } as never);
    expect(collectFieldsBySource(a).get('s2')!.has('inner')).toBe(true);
  });
});

describe('checkLayers', () => {
  const dep = {
    layers: [{ key: 'sites', label: 'Sites', fields: [] }],
    fieldsUsed: [{ layerKey: 'sites', fields: ['status', 'Acres', 'gone'] }],
  };
  it('matches by key, then by name, and lists missing fields', () => {
    const byKey = checkLayers(dep, [{ key: 'sites', label: 'X', fields: [{ name: 'status', type: 'string' }, { name: 'acres', type: 'double' }] }]);
    expect(byKey).toEqual([{ layerKey: 'sites', matchedLayerKey: 'sites', matchedLayerLabel: 'X', missingFields: ['gone'] }]);
    const byName = checkLayers(dep, [{ key: 'k2', label: 'sites', fields: [] }]);
    expect(byName[0]).toMatchObject({ matchedLayerKey: 'k2', missingFields: ['status', 'Acres', 'gone'] });
  });
  it('reports no match when the item has no such layer', () => {
    expect(checkLayers(dep, [{ key: 'other', label: 'Other', fields: [] }])[0]).toMatchObject({ matchedLayerKey: null });
  });
});

describe('rewriteAppForImport', () => {
  const labelFor = () => 'a layer';

  it('swaps ids, maps layer keys, and rewrites a file link', () => {
    const out = rewriteAppForImport(
      app(),
      new Map([
        [LAYER_A, { newId: NEW_A, layerKeys: new Map([['sites', 'sites2']]) }],
        [LAYER_B, { newId: null }],
        [MAP, { newId: NEW_MAP }],
        [THEME, { newId: null }],
        [LOGO, { newId: NEW_LOGO }],
      ]),
      { createdFiles: new Map([[LOGO, { newId: NEW_LOGO, url: 'https://new.example/f', fileName: 'logo.png' }]]), labelFor },
    );
    const json = JSON.stringify(out.app);
    expect(json).not.toContain(LAYER_A);
    expect(json).not.toContain('old.example');
    expect(out.app.mapId).toBe(NEW_MAP);
    expect(out.app.themePresetId).toBeUndefined();
    expect(out.app.sources).toEqual([{ id: 's1', layer: { dataLayerId: NEW_A, layerKey: 'sites2' } }]);
    expect(out.app.targets).toEqual([{ dataLayerId: NEW_A, layerKey: 'sites2' }]);
    expect(out.app.header!.logo!.asset).toEqual({
      kind: 'file-item',
      itemId: NEW_LOGO,
      cachedUrl: 'https://new.example/f',
      cachedFileName: 'logo.png',
    });
  });

  it('removes a skipped source and the source related through it, and unbinds its widgets', () => {
    const out = rewriteAppForImport(
      app(),
      new Map([
        [LAYER_A, { newId: null }],
        [LAYER_B, { newId: NEW_A }],
        [MAP, { newId: NEW_MAP }],
      ]),
      { createdFiles: new Map(), labelFor },
    );
    expect(out.app.sources).toEqual([]);
    expect(out.app.targets).toEqual([]);
    expect(out.removedSources.map((s) => s.id).sort()).toEqual(['s1', 's2']);
    const widgets = out.app.pages[0]!.widgets as unknown as Array<{ config: { sourceId?: string; targetIndex?: number } }>;
    // The id stays and no longer exists; the index fallback is switched off.
    expect(widgets[0]!.config).toMatchObject({ sourceId: 's1', targetIndex: -1 });
    expect(widgets[1]!.config).toMatchObject({ sourceId: 's2', targetIndex: -1 });
  });

  it('drops a reference the package never listed', () => {
    const a = app();
    a.mapId = 'ffffffff-0000-4000-8000-00000000000f';
    const out = rewriteAppForImport(
      a,
      new Map([
        [LAYER_A, { newId: NEW_A }],
        [LAYER_B, { newId: NEW_A }],
        [MAP, { newId: NEW_MAP }],
        [THEME, { newId: null }],
        [LOGO, { newId: null }],
      ]),
      { createdFiles: new Map(), labelFor },
    );
    expect(out.app.mapId).toBeUndefined();
    expect(out.droppedItemIds).toContain('ffffffff-0000-4000-8000-00000000000f');
    expect(out.app.header!.logo).toEqual({});
  });

  it('removes a source whose layer has no match in the chosen item', () => {
    const out = rewriteAppForImport(
      app(),
      new Map([
        [LAYER_A, { newId: NEW_A, layerKeys: new Map<string, string | null>([['sites', null]]) }],
        [LAYER_B, { newId: NEW_A }],
        [MAP, { newId: NEW_MAP }],
      ]),
      { createdFiles: new Map(), labelFor },
    );
    expect(out.app.sources).toEqual([]);
  });
});

describe('parseAppPackage', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  function pkg(over: Partial<Record<keyof AppPackage | string, unknown>> = {}): unknown {
    return {
      format: APP_PACKAGE_FORMAT,
      formatVersion: 1,
      exportedAt: '2026-11-30T00:00:00Z',
      kind: 'app',
      title: 'App',
      app: app(),
      dependencies: [{ id: LAYER_A, type: 'data_layer', title: 'Sites' }],
      ...over,
    };
  }

  it('reads a good file and drops what it does not know', () => {
    const p = parseAppPackage(pkg({ extra: 'x', dependencies: [{ id: LAYER_A.toUpperCase(), type: 'data_layer', title: 'Sites', evil: 1 }] }));
    expect(p.dependencies).toEqual([{ id: LAYER_A, type: 'data_layer', title: 'Sites' }]);
    expect((p as unknown as Record<string, unknown>).extra).toBeUndefined();
  });

  it('refuses a newer format, a wrong format, and a newer app schema', () => {
    expect(() => parseAppPackage(pkg({ formatVersion: 2 }))).toThrow(/newer version/);
    expect(() => parseAppPackage(pkg({ format: 'other' }))).toThrow(BadRequestException);
    expect(() => parseAppPackage(pkg({ app: { ...app(), version: 6 } }))).toThrow(/newer version/);
  });

  it('checks image bytes, not the file name or the claimed type', () => {
    const good = { id: LOGO, fileName: 'a.png', mimeType: 'image/svg+xml', data: png.toString('base64') };
    const parsed = parseAppPackage(pkg({ images: [good] }));
    expect(parsed.images![0]).toMatchObject({ mimeType: 'image/png', sizeBytes: png.length });
    const html = { ...good, data: Buffer.from('<script>alert(1)</script>').toString('base64') };
    expect(() => parseAppPackage(pkg({ images: [html] }))).toThrow(/PNG, JPEG, GIF or WebP/);
    const big = { ...good, data: Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024)]).toString('base64') };
    expect(() => parseAppPackage(pkg({ images: [big] }))).toThrow(/2 MB/);
  });

  it('accepts an app saved at an older schema version', () => {
    expect(() => parseAppPackage(pkg({ app: { version: 3, pages: [] , targets: []} }))).not.toThrow();
  });
});

describe('app version', () => {
  it('the parser accepts exactly what the migration produces', () => {
    const migrated = migrateCustomAppData({ version: 1, targets: [], pages: [] } as unknown as CustomAppData);
    expect(migrated.version).toBe(CURRENT_CUSTOM_APP_VERSION);
    const file = { format: APP_PACKAGE_FORMAT, formatVersion: 1, kind: 'app', title: 'x', app: { version: CURRENT_CUSTOM_APP_VERSION, pages: [] }, dependencies: [] };
    expect(() => parseAppPackage(file)).not.toThrow();
    expect(() => parseAppPackage({ ...file, app: { version: CURRENT_CUSTOM_APP_VERSION + 1, pages: [] } })).toThrow(/newer version/);
  });
});

describe('fitPackageToLimit', () => {
  const img = (id: string, kb: number) => ({ id, fileName: `${id}.png`, mimeType: 'image/png', sizeBytes: kb * 1024, data: 'A'.repeat(kb * 1024) });
  const base = (): AppPackage => ({
    format: APP_PACKAGE_FORMAT,
    formatVersion: 1,
    exportedAt: '',
    kind: 'app',
    title: 'x',
    app: { version: 5, targets: [], pages: [] } as unknown as CustomAppData,
    dependencies: [
      { id: LOGO, type: 'file', title: 'Logo', included: true },
      { id: THEME, type: 'file', title: 'Photo', included: true },
    ],
    images: [img(LOGO, 10), img(THEME, 400)],
  });

  it('leaves a small file alone', () => {
    const p = base();
    expect(fitPackageToLimit(p, 10 * 1024 * 1024)).toBe(p);
  });
  it('drops the largest image first and says so', () => {
    const out = fitPackageToLimit(base(), 100 * 1024);
    expect(out.images!.map((i) => i.id)).toEqual([LOGO]);
    expect(out.dependencies.find((d) => d.id === THEME)!.included).toBeUndefined();
    expect(out.notes!.join(' ')).toMatch(/Photo.*left out/);
  });
  it('refuses when the app alone is too large', () => {
    expect(() => fitPackageToLimit(base(), 100)).toThrow(/too large/);
  });
});

describe('odd keys in imported app data', () => {
  it('keeps a __proto__ key as plain data and leaves the prototype alone', () => {
    const data = JSON.parse('{"__proto__":{"polluted":true},"a":{"__proto__":{"x":1}}}') as unknown;
    const { data: out } = cleanImportedItemData({ type: 'web_app', data }, new Set());
    const rec = out as Record<string, unknown>;
    expect(Object.getPrototypeOf(rec)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(rec)).toContain('__proto__');
    expect(Object.getPrototypeOf(rec.a)).toBe(Object.prototype);
  });
});
