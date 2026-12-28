// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ForbiddenException, NotFoundException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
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

  it('says no when the layer cannot be read, the feature is not there, or the id is not an id', async () => {
    for (const err of [new ForbiddenException(), new NotFoundException(), new UnauthorizedException(), new BadRequestException('That selection does not match a saved feature.')]) {
      expect(await build({ scope: jest.fn(async () => { throw err; }) }).canReadPickedFeature(user, 'item', 'pts', 'f1')).toBe(false);
      expect(await build({ list: jest.fn(async () => { throw err; }) }).canReadPickedFeature(user, 'item', 'pts', 'nope')).toBe(false);
    }
  });

  it('does not turn any other failure into a no: it throws, so the save leaves the pick unmarked', async () => {
    const down = build({ list: jest.fn(async () => { throw new Error('connection timed out'); }) });
    await expect(down.canReadPickedFeature(user, 'item', 'pts', 'f1')).rejects.toThrow('connection timed out');
    const busy = build({ scope: jest.fn(async () => { throw new ServiceUnavailableException(); }) });
    await expect(busy.canReadPickedFeature(user, 'item', 'pts', 'f1')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
