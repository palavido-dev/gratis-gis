// SPDX-License-Identifier: AGPL-3.0-or-later
import { loadEditorDependencyChain } from './editor-dependencies';

type Item = { id: string; title: string; type: string; access: string; orgId: string; ownerId?: string; data?: unknown };

/**
 * The setup from the Dec 29 test server: a survey (data collection) shared with a person, whose map, form and
 * submissions layer are private, and whose map names a basemap and draws one more layer.
 */
function serve(
  items: Item[],
  deps: Record<string, Array<{ id: string; type: string }>>,
  perms: Record<string, { canAdmin: boolean }> | null = null,
) {
  (globalThis as { fetch: unknown }).fetch = jest.fn(async (url: string) => {
    if (url.includes('/items/permissions')) {
      return perms ? { ok: true, json: async () => perms } : { ok: false, status: 500, json: async () => ({}) };
    }
    if (url.includes('/api/portal/users')) {
      return { ok: true, json: async () => [{ id: 'gis-lead', username: 'gis.lead', fullName: 'Gina Lead' }] };
    }
    const m = /\/api\/portal\/items\/([^/]+)(\/dependencies)?$/.exec(url);
    const id = m?.[1];
    if (m?.[2]) return { ok: true, json: async () => deps[id!] ?? [] };
    const item = items.find((i) => i.id === id);
    return item ? { ok: true, json: async () => item } : { ok: false, status: 404, json: async () => ({}) };
  });
}

const survey: Item = {
  id: 'survey', title: 'Survey', type: 'data_collection', access: 'private', orgId: 'o',
  data: {
    mapId: 'map',
    targets: [{ dataLayerId: 'subs' }],
    layerForms: { 'subs|submissions': { formItemId: 'form' } },
    formBindings: { submissions: { formItemId: 'form' } },
  },
};
const items: Item[] = [
  survey,
  { id: 'map', title: 'Field operations', type: 'map', access: 'private', orgId: 'o', ownerId: 'gis-lead' },
  { id: 'form', title: 'Trail form', type: 'form', access: 'private', orgId: 'o' },
  { id: 'subs', title: 'Submissions', type: 'data_layer', access: 'private', orgId: 'o' },
  { id: 'county', title: 'County facilities', type: 'data_layer', access: 'public', orgId: 'o' },
  { id: 'osm', title: 'OpenStreetMap', type: 'basemap', access: 'org', orgId: 'o' },
];
const deps = { map: [{ id: 'subs', type: 'data_layer' }, { id: 'county', type: 'data_layer' }, { id: 'osm', type: 'basemap' }] };

describe('loadEditorDependencyChain for a data collection', () => {
  it('lists the map, basemap, form and reference layers once each, and not the collection\'s own target', async () => {
    serve(items, deps);
    const { nodes } = await loadEditorDependencyChain('survey', { mapOnly: true });
    expect(nodes.map((n) => n.id).sort()).toEqual(['county', 'form', 'map', 'osm']);
    expect(nodes.find((n) => n.id === 'county')?.rationale).toBe('Layer in Field operations');
    expect(nodes.find((n) => n.id === 'form')?.rationale).toBe('Form used to collect');
    expect(nodes.find((n) => n.id === 'osm')?.rationale).toBe('Basemap of Field operations');
  });

  it('keeps the editor chain as it was without the option', async () => {
    serve(items, deps);
    const { nodes } = await loadEditorDependencyChain('survey');
    expect(nodes.map((n) => n.id)).toContain('subs');
    expect(nodes.map((n) => n.id)).not.toContain('form');
  });

  it('marks what the caller cannot share, and names its owner', async () => {
    serve(items, deps, { map: { canAdmin: false }, form: { canAdmin: true }, osm: { canAdmin: false }, county: { canAdmin: false } });
    const { nodes } = await loadEditorDependencyChain('survey', { mapOnly: true });
    const map = nodes.find((n) => n.id === 'map');
    expect(map?.canAdmin).toBe(false);
    expect(map?.ownerName).toBe('Gina Lead');
    expect(nodes.find((n) => n.id === 'form')?.canAdmin).toBe(true);
  });

  it('leaves canAdmin unknown when the permissions read fails', async () => {
    serve(items, deps, null);
    const { nodes } = await loadEditorDependencyChain('survey', { mapOnly: true });
    expect(nodes.every((n) => n.canAdmin === undefined)).toBe(true);
  });
});
