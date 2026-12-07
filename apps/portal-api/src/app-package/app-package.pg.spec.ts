// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Export and import of custom apps (#856), over HTTP, between two seeded
// organizations on one multi-org install with the database lock on.
//
// Org A builds an app that reads two layers, a map, a theme and a logo.
// Its export goes to org B, where one layer is matched, the other is
// skipped, the map is matched, and the theme and logo are created from
// the file. The checks:
//   - the file holds no feature data, token, email or person id;
//   - the import creates a NEW item in B that names only B's items;
//   - a widget on the skipped layer is left with a source id that no
//     longer exists, which the runtime shows as "needs a source";
//   - an app saved at an older schema version imports (migrated);
//   - read access is all export needs, create access is what import needs.

import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';

import { StorageService } from '../storage/storage.service.js';
import { api, marker, seedTwoOrgs, setHostBase, type Fixtures, type OrgFixture } from '../testing/isolation/seed.js';
import {
  bootIsolationApp,
  createLockLogins,
  createMigratedDatabase,
  dropDatabase,
  dropLockLogins,
  type IsolationApp,
  type LockLogins,
} from '../testing/isolation/harness.js';
import { orgId } from '../testing/isolation/seed.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the app package suite would silently skip.');
}

jest.setTimeout(300_000);

const DB = 'gg_app_package';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

d('export and import of custom apps between two organizations', () => {
  let app: IsolationApp;
  let fx: Fixtures;
  let logins: LockLogins;
  let ownerUrl: string;
  let a: OrgFixture;
  let b: OrgFixture;

  const call = (user: { token: string } | null, method: string, path: string, body?: unknown) =>
    api(fx.baseUrl, user, method, path, body);
  const create = async (org: OrgFixture, role: 'admin' | 'contributor', payload: unknown): Promise<string> => {
    const r = await call(org.users[role], 'POST', '/api/items', payload);
    if (r.status !== 201 && r.status !== 200) throw new Error(`create: ${r.status} ${r.text.slice(0, 300)}`);
    return (r.body as { id: string }).id;
  };

  let layerId: string;
  let publicLayerId: string;
  let mapId: string;
  let themeId: string;
  let logoId: string;
  let appId: string;

  const widget = (id: string, sourceId: string, config: Json) => ({
    id,
    kind: config.kind,
    layout: { col: 1, row: 1, colSpan: 20, rowSpan: 10 },
    config: { sourceId, targetIndex: 0, ...config },
  });

  function customApp(): Json {
    return {
      version: 5,
      mapId,
      themePresetId: themeId,
      targets: [
        { dataLayerId: layerId, layerKey: 'sites' },
        { dataLayerId: publicLayerId, layerKey: 'sites' },
      ],
      sources: [
        { id: 's_main', layer: { dataLayerId: layerId, layerKey: 'sites' } },
        { id: 's_pub', layer: { dataLayerId: publicLayerId, layerKey: 'sites' } },
      ],
      header: {
        title: 'Field board',
        // A person and a credential an author pasted into the app.
        ownerId: a.users.admin.id,
        contact: { email: a.users.admin.email },
        logo: { asset: { kind: 'file-item', itemId: logoId, cachedUrl: 'https://old.example/item-file/o/x/y' } },
      },
      pages: [
        {
          id: 'p1',
          title: 'Home',
          widgets: [
            widget('w_chart', 's_main', { kind: 'chart', groupBy: 'status', valueField: 'acres', aggregate: 'sum' }),
            widget('w_ind', 's_pub', { kind: 'indicator', valueField: 'note', aggregate: 'count' }),
            { id: 'w_map', kind: 'map', layout: { col: 1, row: 1, colSpan: 20, rowSpan: 10 }, config: { kind: 'map', mapId } },
            {
              id: 'w_embed',
              kind: 'embed',
              layout: { col: 1, row: 1, colSpan: 20, rowSpan: 10 },
              config: { kind: 'embed', url: 'https://maps.example/view?layer=roads&token=SECRET-TOKEN-123' },
            },
          ],
        },
      ],
    };
  }

  const wrapped = (custom: Json) => ({ version: 1, template: 'custom', config: { template: 'custom', custom } });

  beforeAll(async () => {
    const url = await createMigratedDatabase(TEST_URL!, DB);
    ownerUrl = url;
    logins = createLockLogins(TEST_URL!, DB);
    setHostBase(undefined);
    app = await bootIsolationApp({
      mode: 'multi',
      databaseUrl: logins.appUrl,
      systemDatabaseUrl: logins.systemUrl,
      operatorOrgId: orgId('OP'),
    });
    fx = await seedTwoOrgs(url, app.baseUrl, app.realm);
    a = fx.A;
    b = fx.B;

    layerId = a.items['data_layer:private']!;
    publicLayerId = a.items['data_layer:public']!;
    mapId = a.items['map:private']!;

    themeId = await create(a, 'admin', {
      type: 'theme',
      title: 'Harbor theme',
      access: 'private',
      data: { version: 1, swatch: 'hsl(200 40% 40%)', tokens: { '--app-accent': '200 40% 40%' } },
    });
    const storage = app.app.get(StorageService);
    const up = await storage.uploadBuffer('item-file', { orgId: a.orgId }, PNG, 'image/png');
    // The item the upload flow would make after its presigned upload: the
    // API only takes a key it issued itself, so the row goes in directly.
    logoId = randomUUID();
    const owner = new Pool({ connectionString: url, max: 1 });
    await owner.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, access, data_json, updated_at)
       VALUES ($1, $2, $3, 'file', 'Logo', 'private', $4, now())`,
      [
        logoId,
        a.orgId,
        a.users.admin.id,
        JSON.stringify({
          version: 1,
          storageKey: up.key,
          storageUrl: up.publicUrl,
          fileName: 'logo.png',
          mimeType: 'image/png',
          sizeBytes: PNG.length,
          uploadedAt: new Date().toISOString(),
        }),
      ],
    );
    await owner.end();
    appId = await create(a, 'admin', {
      type: 'web_app',
      title: 'Field board',
      description: 'A board',
      tags: ['field'],
      access: 'private',
      data: wrapped(customApp()),
    });
  });

  afterAll(async () => {
    await app?.close();
    await dropDatabase(TEST_URL!, DB);
    if (logins) await dropLockLogins(TEST_URL!, logins);
  });

  async function exportApp(user: { token: string }, id = appId): Promise<{ status: number; text: string; json: Json }> {
    const r = await call(user, 'GET', `/api/items/${id}/app-package`);
    let json: Json = {};
    try {
      json = JSON.parse(r.text) as Json;
    } catch {
      /* not a file */
    }
    return { status: r.status, text: r.text, json };
  }

  /** What the dialog sends: the preview's suggested choice for every dependency. */
  async function suggested(user: { token: string }, file: Json): Promise<Record<string, unknown>> {
    const pv = await call(user, 'POST', '/api/items/app-package/preview', { package: file });
    return Object.fromEntries(((pv.body as Json).dependencies as Json[]).map((x) => [x.id, x.defaultChoice]));
  }

  it('exports one file with the app, its dependencies by name and type, the theme and the logo', async () => {
    const out = await exportApp(a.users.contributor);
    // The contributor is not the owner and has no share on this private app.
    expect(out.status).toBe(404);

    const ok = await exportApp(a.users.admin);
    expect(ok.status).toBe(200);
    const file = ok.json;
    expect(file).toMatchObject({ format: 'gratisgis-app', formatVersion: 1, kind: 'app', title: 'Field board' });
    const byId = new Map<string, Json>((file.dependencies as Json[]).map((x) => [x.id, x]));
    expect(byId.get(layerId)).toMatchObject({
      type: 'data_layer',
      title: 'Shared title data_layer private',
      layers: [{ key: 'sites', fields: [{ name: 'status' }, { name: 'note' }] }],
      fieldsUsed: [{ layerKey: 'sites', fields: expect.arrayContaining(['status', 'acres']) }],
    });
    expect(byId.get(mapId)).toMatchObject({ type: 'map' });
    expect(byId.get(themeId)).toMatchObject({ type: 'theme', included: true });
    expect(byId.get(logoId)).toMatchObject({ type: 'file', included: true });
    expect(file.theme).toMatchObject({ id: themeId, title: 'Harbor theme' });
    expect(file.images).toHaveLength(1);
    expect(Buffer.from(file.images[0].data, 'base64').equals(PNG)).toBe(true);
  });

  it('holds no feature data, token, email or person id', async () => {
    const { text } = await exportApp(a.users.admin);
    for (const forbidden of [
      marker('A'), // the text of every feature in org A's layers
      'SECRET-TOKEN-123',
      a.users.admin.email,
      a.users.admin.id,
      a.users.contributor.id,
      'old.example',
    ]) {
      expect(text).not.toContain(forbidden);
    }
    // The address is kept, the credential in it is not.
    expect(text).toContain('https://maps.example/view?layer=roads');
    // Notes tell the author what was taken out.
    expect(JSON.parse(text).notes.join(' ')).toMatch(/credential/);
  });

  it('exporting needs read access, and a shared reader can export', async () => {
    expect((await exportApp(b.users.admin)).status).toBe(404); // another org
    expect((await exportApp(a.users.viewer)).status).toBe(404); // private
    const shared = await call(a.users.admin, 'PATCH', `/api/items/${appId}`, { access: 'org' });
    expect(shared.status).toBe(200);
    expect((await exportApp(a.users.viewer)).status).toBe(200);
    // Layers the viewer cannot read are listed by id only.
    const out = await exportApp(a.users.viewer);
    const dep = (out.json.dependencies as Json[]).find((x) => x.id === layerId)!;
    expect(dep.unavailable).toBe(true);
    expect(dep.layers).toBeUndefined();
    await call(a.users.admin, 'PATCH', `/api/items/${appId}`, { access: 'private' });
  });

  it('imports into the other org: one layer matched, one skipped, theme and logo created', async () => {
    const file = (await exportApp(a.users.admin)).json;

    const preview = await call(b.users.admin, 'POST', '/api/items/app-package/preview', { package: file });
    expect(preview.status).toBe(201);
    const pv = preview.body as Json;
    const depOf = (id: string): Json => pv.dependencies.find((x: Json) => x.id === id);
    // Same title in this org: suggested, with the field check.
    const bLayer = b.items['data_layer:private']!;
    expect(depOf(layerId).defaultChoice).toEqual({ action: 'use', itemId: bLayer });
    expect(depOf(layerId).candidates[0].check).toEqual([
      { layerKey: 'sites', matchedLayerKey: 'sites', matchedLayerLabel: 'Sites', missingFields: ['acres'] },
    ]);
    expect(depOf(themeId).defaultChoice).toEqual({ action: 'create' });
    // Nothing of A's reaches B through the candidates.
    expect(JSON.stringify(pv.dependencies.flatMap((x: Json) => x.candidates))).not.toContain(a.items['data_layer:private']!);

    const imported = await call(b.users.admin, 'POST', '/api/items/app-package/import', {
      package: file,
      choices: { ...(await suggested(b.users.admin, file)), [publicLayerId]: { action: 'skip' } },
    });
    expect(imported.status).toBe(201);
    const res = imported.body as { id: string; createdItemIds: string[]; warnings: string[] };
    expect(res.id).not.toBe(appId);
    expect(res.createdItemIds).toHaveLength(2);
    expect(res.warnings.join(' ')).toMatch(/"acres"/);
    expect(res.warnings.join(' ')).toMatch(/Needs a source/);

    const got = await call(b.users.admin, 'GET', `/api/items/${res.id}`);
    expect(got.status).toBe(200);
    const item = got.body as Json;
    expect(item.type).toBe('web_app');
    expect(item.access).toBe('private');
    expect(item.ownerId).toBe(b.users.admin.id);
    const custom = item.data.config.custom as Json;
    expect(custom.version).toBe(5);
    expect(custom.mapId).toBe(b.items['map:private']);
    expect(custom.sources).toEqual([{ id: 's_main', layer: { dataLayerId: bLayer, layerKey: 'sites' } }]);
    expect(custom.targets).toEqual([{ dataLayerId: bLayer, layerKey: 'sites' }]);
    // The widget on the skipped layer keeps its id and finds no source.
    const widgets = custom.pages[0].widgets as Json[];
    expect(widgets.find((w) => w.id === 'w_ind')!.config).toMatchObject({ sourceId: 's_pub', targetIndex: -1 });

    // Theme and logo are new items in B.
    expect(res.createdItemIds).toContain(custom.themePresetId);
    expect(res.createdItemIds).toContain(custom.header.logo.asset.itemId);
    const theme = await call(b.users.admin, 'GET', `/api/items/${custom.themePresetId}`);
    expect(theme.status).toBe(200);
    expect(theme.body).toMatchObject({ type: 'theme', title: 'Harbor theme', orgId: b.orgId });
    const logo = await call(b.users.admin, 'GET', `/api/items/${custom.header.logo.asset.itemId}`);
    expect(logo.body).toMatchObject({ type: 'file', orgId: b.orgId });
    expect(custom.header.logo.asset.cachedUrl).toBe((logo.body as Json).data.storageUrl);

    // Nothing in the new app names org A.
    const text = JSON.stringify(item);
    for (const id of [layerId, publicLayerId, mapId, themeId, logoId, appId]) expect(text).not.toContain(id);
    expect(text).not.toContain('old.example');
    expect(text).not.toContain('SECRET-TOKEN-123');

    // The export left the original alone, and the import made a second app.
    const list = await call(b.users.admin, 'GET', '/api/items?type=web_app');
    expect((list.body as Json[]).filter((x) => x.title === 'Field board')).toHaveLength(1);
  });

  it('importing needs permission to create items, and exporting does not', async () => {
    const file = (await exportApp(a.users.admin)).json;
    const denied = await call(b.users.viewer, 'POST', '/api/items/app-package/import', { package: file });
    expect(denied.status).toBe(403);
    const deniedPreview = await call(b.users.viewer, 'POST', '/api/items/app-package/preview', { package: file });
    expect(deniedPreview.status).toBe(403);
  });

  it('refuses a choice that names an item the importer cannot read, and leaves nothing behind', async () => {
    const file = (await exportApp(a.users.admin)).json;
    const before = ((await call(b.users.admin, 'GET', '/api/items?type=file')).body as Json[]).length;
    const res = await call(b.users.admin, 'POST', '/api/items/app-package/import', {
      package: file,
      // Org A's own layer id, which B cannot read.
      choices: { [layerId]: { action: 'use', itemId: layerId } },
    });
    expect(res.status).toBe(404);
    const after = ((await call(b.users.admin, 'GET', '/api/items?type=file')).body as Json[]).length;
    expect(after).toBe(before);
  });

  it('a hand-edited file cannot smuggle in an item it did not list, or a non-image', async () => {
    const file = (await exportApp(a.users.admin)).json;
    const sneaky = JSON.parse(JSON.stringify(file)) as Json;
    sneaky.dependencies = sneaky.dependencies.filter((x: Json) => x.id !== mapId);
    const r = await call(b.users.admin, 'POST', '/api/items/app-package/import', { package: sneaky });
    expect(r.status).toBe(201);
    const made = (await call(b.users.admin, 'GET', `/api/items/${(r.body as Json).id}`)).body as Json;
    expect(made.data.config.custom.mapId).toBeUndefined();

    const html = JSON.parse(JSON.stringify(file)) as Json;
    html.images[0].data = Buffer.from('<script>alert(1)</script>').toString('base64');
    const bad = await call(b.users.admin, 'POST', '/api/items/app-package/import', { package: html });
    expect(bad.status).toBe(400);

    const newer = { ...file, formatVersion: 99 };
    const refused = await call(b.users.admin, 'POST', '/api/items/app-package/import', { package: newer });
    expect(refused.status).toBe(400);
    expect((refused.body as Json).message).toMatch(/newer version/);
  });

  it('imports an app saved at an older schema version, migrated to the current one', async () => {
    const old = await create(a, 'admin', {
      type: 'web_app',
      title: 'Old board',
      access: 'private',
      data: wrapped({
        version: 3,
        targets: [{ dataLayerId: layerId, layerKey: 'sites' }],
        pages: [
          {
            id: 'p1',
            title: 'Home',
            widgets: [
              {
                id: 'w1',
                kind: 'indicator',
                layout: { col: 1, row: 1, colSpan: 10, rowSpan: 5 },
                config: { kind: 'indicator', targetIndex: 0, aggregate: 'count' },
              },
            ],
          },
        ],
      }),
    });
    const file = (await exportApp(a.users.admin, old)).json;
    expect(file.app.version).toBe(3);
    const r = await call(b.users.admin, 'POST', '/api/items/app-package/import', {
      package: file,
      choices: await suggested(b.users.admin, file),
    });
    expect(r.status).toBe(201);
    const made = (await call(b.users.admin, 'GET', `/api/items/${(r.body as Json).id}`)).body as Json;
    const custom = made.data.config.custom as Json;
    expect(custom.version).toBe(5);
    expect(custom.sources).toHaveLength(1);
    expect(custom.sources[0].layer).toEqual({ dataLayerId: b.items['data_layer:private'], layerKey: 'sites' });
    const w = custom.pages[0].widgets[0];
    expect(w.config.sourceId).toBe(custom.sources[0].id);
    // The grid was scaled to the current resolution.
    expect(w.layout.colSpan).toBe(10 * 4);
  });

  it('exports and imports a template with the same file format', async () => {
    const tpl = await create(a, 'admin', {
      type: 'app_template',
      title: 'Starter board',
      access: 'private',
      data: { version: 5, targets: [], sources: [], pages: [{ id: 'p', title: 'Home', widgets: [] }], themePresetId: 'forest' },
    });
    const file = (await exportApp(a.users.admin, tpl)).json;
    expect(file.kind).toBe('template');
    const r = await call(b.users.admin, 'POST', '/api/items/app-package/import', { package: file });
    expect(r.status).toBe(201);
    expect((r.body as Json).kind).toBe('template');
    const made = (await call(b.users.admin, 'GET', `/api/items/${(r.body as Json).id}`)).body as Json;
    expect(made.type).toBe('app_template');
    expect(made.data.themePresetId).toBe('forest');
    expect(made.data.pages).toHaveLength(1);
  });

  it('finds the match by title however many items of the type there are', async () => {
    const owner = new Pool({ connectionString: ownerUrl, max: 1 });
    const data = JSON.stringify({
      version: 3,
      layers: [{ id: 'sites', name: 'Sites', geometryType: 'point', fields: [{ name: 'status', type: 'string', label: 'S', nullable: true }] }],
    });
    const insert = (title: string, age: number) =>
      owner.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, access, data_json, updated_at)
         VALUES ($1, $2, $3, 'data-layer', $4, 'org', $5, now() - ($6 || ' minutes')::interval)`,
        [randomUUID(), b.orgId, b.users.admin.id, title, data, String(age)],
      );
    // The match is the oldest of 101 newer layers, past any first page of 100.
    await insert('Needle layer', 1000);
    for (let i = 0; i < 101; i++) await insert(`Filler layer ${i}`, i);
    await owner.end();
    const file = JSON.parse(JSON.stringify((await exportApp(a.users.admin)).json)) as Json;
    file.dependencies.find((x: Json) => x.id === layerId).title = 'Needle layer';
    const pv = (await call(b.users.admin, 'POST', '/api/items/app-package/preview', { package: file })).body as Json;
    const dep = pv.dependencies.find((x: Json) => x.id === layerId);
    expect(dep.candidates[0].title).toBe('Needle layer');
    expect(dep.defaultChoice).toEqual({ action: 'use', itemId: dep.candidates[0].id });
  });

  it('does not match anything for a caller that sends no choices', async () => {
    const file = (await exportApp(a.users.admin)).json;
    const r = await call(b.users.admin, 'POST', '/api/items/app-package/import', { package: file });
    expect(r.status).toBe(201);
    const made = (await call(b.users.admin, 'GET', `/api/items/${(r.body as Json).id}`)).body as Json;
    expect(made.data.config.custom.sources).toEqual([]);
  });

  it('refuses to export an item that is not an app', async () => {
    const r = await call(a.users.admin, 'GET', `/api/items/${layerId}/app-package`);
    expect(r.status).toBe(400);
  });
});
