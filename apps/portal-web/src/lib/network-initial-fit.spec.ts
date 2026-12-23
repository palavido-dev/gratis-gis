// SPDX-License-Identifier: AGPL-3.0-or-later
import { createInitialFit, resolvePipesExtent, type Extent } from './network-initial-fit';

const A: Extent = [-80.5, 43.4, -80.4, 43.5];
const B: Extent = [10, 10, 11, 11];

describe('createInitialFit', () => {
  it('fits when the extent arrives after the map has loaded', () => {
    const fit = jest.fn();
    const f = createInitialFit(fit);
    f.mapLoaded();
    expect(fit).not.toHaveBeenCalled();
    f.setExtent(A);
    expect(fit).toHaveBeenCalledTimes(1);
    expect(fit).toHaveBeenCalledWith(A);
  });

  it('fits when the map loads after the extent arrived', () => {
    const fit = jest.fn();
    const f = createInitialFit(fit);
    f.setExtent(A);
    expect(fit).not.toHaveBeenCalled();
    f.mapLoaded();
    expect(fit).toHaveBeenCalledWith(A);
  });

  it('never fits without an extent', () => {
    const fit = jest.fn();
    const f = createInitialFit(fit);
    f.mapLoaded();
    f.setExtent(null);
    expect(fit).not.toHaveBeenCalled();
  });

  it('fits only once, even if the extent changes later', () => {
    const fit = jest.fn();
    const f = createInitialFit(fit);
    f.mapLoaded();
    f.setExtent(A);
    f.setExtent(B);
    expect(fit).toHaveBeenCalledTimes(1);
  });

  it('does not move a map the person has already moved', () => {
    const fit = jest.fn();
    const f = createInitialFit(fit);
    f.mapLoaded();
    f.userMoved();
    f.setExtent(A);
    expect(fit).not.toHaveBeenCalled();
  });
});

describe('resolvePipesExtent', () => {
  it('uses the stored extent and does not ask the server', async () => {
    const load = jest.fn();
    await expect(resolvePipesExtent(A, load)).resolves.toBe(A);
    expect(load).not.toHaveBeenCalled();
  });

  it('asks the server when the layer has no stored extent (the usual case for a v3 layer)', async () => {
    const load = jest.fn().mockResolvedValue(B);
    await expect(resolvePipesExtent(null, load)).resolves.toBe(B);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('is null when the server has none or fails', async () => {
    await expect(resolvePipesExtent(null, async () => null)).resolves.toBeNull();
    await expect(resolvePipesExtent(null, async () => { throw new Error('down'); })).resolves.toBeNull();
  });

  it('a layer with no stored extent still ends with the map fitted on the pipes', async () => {
    const fit = jest.fn();
    const f = createInitialFit(fit);
    f.mapLoaded();
    f.setExtent(await resolvePipesExtent(null, async () => B));
    expect(fit).toHaveBeenCalledWith(B);
  });
});
