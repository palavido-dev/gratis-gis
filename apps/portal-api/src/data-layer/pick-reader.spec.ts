// SPDX-License-Identifier: AGPL-3.0-or-later
import { DataLayerFeaturesController } from './features.controller.js';

type Ctl = {
  canReadPickedFeature(user: unknown, itemId: string, layerKey: string, featureId: string): Promise<boolean>;
  buildScopedReadOpts: jest.Mock;
  v3: { listFeatures: jest.Mock };
};

function build(over: { scope?: jest.Mock; list?: jest.Mock } = {}): Ctl {
  const c = Object.create(DataLayerFeaturesController.prototype) as unknown as Ctl;
  c.buildScopedReadOpts = over.scope ?? jest.fn(async () => ({ opts: { ownRowsOnly: { userId: 'u1' } } }));
  c.v3 = { listFeatures: over.list ?? jest.fn(async () => ({ type: 'FeatureCollection', features: [{ id: 'f1' }] })) };
  return c;
}
const user = { id: 'u1' };

describe('canReadPickedFeature', () => {
  it('reads one feature under the same scope a list uses', async () => {
    const c = build();
    expect(await c.canReadPickedFeature(user, 'item', 'pts', 'f1')).toBe(true);
    expect(c.v3.listFeatures).toHaveBeenCalledWith('item', 'pts', { ownRowsOnly: { userId: 'u1' }, entity: 'f1', limit: 1 });
  });

  it('says no when the feature is not in the person\'s scope or does not exist', async () => {
    const c = build({ list: jest.fn(async () => ({ type: 'FeatureCollection', features: [] })) });
    expect(await c.canReadPickedFeature(user, 'item', 'pts', 'f1')).toBe(false);
  });

  it('says no, never an error, when the layer cannot be read or the id is not an id', async () => {
    const noAccess = build({ scope: jest.fn(async () => { throw new Error('Forbidden'); }) });
    expect(await noAccess.canReadPickedFeature(user, 'item', 'pts', 'f1')).toBe(false);
    const bad = build({ list: jest.fn(async () => { throw new Error('That selection does not match a saved feature.'); }) });
    expect(await bad.canReadPickedFeature(user, 'item', 'pts', 'nope')).toBe(false);
  });
});
