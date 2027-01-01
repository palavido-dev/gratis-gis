// SPDX-License-Identifier: AGPL-3.0-or-later
import { normalizeLayerForms } from './collection-layer-forms.js';

const A = '50000000-0000-4000-8000-00000000000a';
const B = '50000000-0000-4000-8000-00000000000b';
const F = '70000000-0000-4000-8000-000000000001';
const map = (...ids: string[]) => ({
  layers: ids.map((itemId) => ({ source: { kind: 'data-layer', itemId, layerKey: 'sites' } })),
});

describe('normalizeLayerForms', () => {
  it('leaves a save with no layerForms as it came', () => {
    const d = { mapId: 'm', formBindings: { sites: { formItemId: F } } };
    expect(normalizeLayerForms(d, map(A))).toBe(d);
  });

  it('keeps entries for layers the map draws and drops the rest, leaving formBindings alone', () => {
    const d = {
      mapId: 'm',
      formBindings: { sites: { formItemId: F } },
      layerForms: { [`${A}|sites`]: { formItemId: F }, [`${B}|sites`]: { formItemId: null } },
    };
    const out = normalizeLayerForms(d, map(A)) as typeof d;
    expect(out.layerForms).toEqual({ [`${A}|sites`]: { formItemId: F } });
    expect(out.formBindings).toEqual(d.formBindings);
  });

  it('keeps an entry that says "no custom form"', () => {
    const d = { mapId: 'm', layerForms: { [`${A}|sites`]: { formItemId: null } } };
    expect((normalizeLayerForms(d, map(A)) as typeof d).layerForms).toEqual({
      [`${A}|sites`]: { formItemId: null },
    });
  });

  it('removes layerForms when no layer is left', () => {
    const d = { mapId: 'm', layerForms: { [`${B}|sites`]: { formItemId: F } } };
    expect('layerForms' in (normalizeLayerForms(d, map(A)) as object)).toBe(false);
  });

  it('prunes against the targets of a collection with no map', () => {
    const d = {
      targets: [{ dataLayerId: A, layerKey: 'sites' }],
      layerForms: { [`${A}|sites`]: { formItemId: F }, [`${B}|sites`]: { formItemId: F } },
    };
    expect((normalizeLayerForms(d, null) as typeof d).layerForms).toEqual({
      [`${A}|sites`]: { formItemId: F },
    });
  });

  it('prunes nothing when the map could not be read', () => {
    const d = { mapId: 'm', layerForms: { [`${B}|sites`]: { formItemId: F } } };
    expect((normalizeLayerForms(d, null) as typeof d).layerForms).toEqual({
      [`${B}|sites`]: { formItemId: F },
    });
  });

  it('refuses a layer key that names a prototype property', () => {
    expect(() =>
      normalizeLayerForms(
        { targets: [], layerForms: { [`${A}|__proto__`]: { formItemId: null } } },
        null,
      ),
    ).toThrow();
  });

  it('refuses a malformed entry', () => {
    expect(() => normalizeLayerForms({ targets: [], layerForms: [] }, null)).toThrow();
    expect(() =>
      normalizeLayerForms({ targets: [], layerForms: { nope: { formItemId: F } } }, null),
    ).toThrow();
    expect(() =>
      normalizeLayerForms(
        { targets: [], layerForms: { [`${A}|sites`]: { formItemId: 'x' } } },
        null,
      ),
    ).toThrow();
    expect(() =>
      normalizeLayerForms({ targets: [], layerForms: { [`${A}|sites`]: {} } }, null),
    ).toThrow();
  });

  it('lines the older entry up with the one layer left when a key stops being shared', () => {
    const d = {
      mapId: 'm',
      formBindings: { sites: { formItemId: 'old' } },
      layerForms: { [`${A}|sites`]: { formItemId: F } },
    };
    const out = normalizeLayerForms(d, map(A)) as typeof d & {
      formBindings: Record<string, unknown>;
    };
    expect(out.formBindings.sites).toEqual({ formItemId: F });
    const cleared = normalizeLayerForms(
      { ...d, layerForms: { [`${A}|sites`]: { formItemId: null } } },
      map(A),
    ) as unknown as typeof d;
    expect(cleared.formBindings).toEqual({});
  });

  it('leaves the older entry alone while two used layers share the key', () => {
    const d = {
      mapId: 'm',
      formBindings: { sites: { formItemId: 'old' } },
      layerForms: { [`${A}|sites`]: { formItemId: F } },
    };
    expect((normalizeLayerForms(d, map(A, B)) as typeof d).formBindings).toEqual({
      sites: { formItemId: 'old' },
    });
  });
});
