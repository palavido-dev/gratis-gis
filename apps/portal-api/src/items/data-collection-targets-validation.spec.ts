// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { assertRenderSafeData } from './items.service.js';

const MAP = '41000000-0000-4000-8000-000000000001';
const LAYER = '41000000-0000-4000-8000-000000000002';

describe('data_collection map, targets and entry validation', () => {
  it.each([
    { mapId: MAP },
    { mapId: MAP, entry: 'auto' },
    { mapId: MAP, entry: 'map' },
    { mapId: MAP, entry: 'form' },
    { entry: 'form', targets: [{ dataLayerId: LAYER }] },
    { targets: [{ dataLayerId: LAYER, layerKey: 'main' }] },
  ])('accepts %p', (data) => {
    expect(() => assertRenderSafeData('data_collection', data)).not.toThrow();
  });

  it.each([
    {},
    { mapId: '' },
    { targets: [] },
    { entry: 'form' },
    { entry: 'map', targets: [{ dataLayerId: LAYER }] },
    { mapId: MAP, entry: 'sideways' },
    { mapId: MAP, targets: 'x' },
    { mapId: MAP, targets: [{ layerKey: 'a' }] },
    { mapId: MAP, targets: [{ dataLayerId: LAYER, layerKey: 3 }] },
    { mapId: MAP, targets: Array.from({ length: 51 }, () => ({ dataLayerId: LAYER })) },
  ])('rejects %p', (data) => {
    expect(() => assertRenderSafeData('data_collection', data)).toThrow(
      BadRequestException,
    );
  });

  it.each([
    { mapId: MAP, gpsAccuracy: { requiredM: 5 } },
    { mapId: MAP, gpsAccuracy: { requiredM: null } },
    { mapId: MAP, gpsAccuracy: {} },
    { mapId: MAP, gpsAccuracy: null },
  ])('accepts a GPS accuracy setting %p', (data) => {
    expect(() => assertRenderSafeData('data_collection', data)).not.toThrow();
  });

  it.each([
    { mapId: MAP, gpsAccuracy: { requiredM: 0 } },
    { mapId: MAP, gpsAccuracy: { requiredM: 5000 } },
    { mapId: MAP, gpsAccuracy: { requiredM: '5' } },
    { mapId: MAP, gpsAccuracy: 5 },
  ])('rejects a GPS accuracy setting %p', (data) => {
    expect(() => assertRenderSafeData('data_collection', data)).toThrow(
      BadRequestException,
    );
  });

  it.each([
    { mapId: MAP, confirmLocation: true },
    { mapId: MAP, confirmLocation: false },
    { mapId: MAP, confirmLocation: null },
  ])('accepts a confirm-location setting %p', (data) => {
    expect(() => assertRenderSafeData('data_collection', data)).not.toThrow();
  });

  it.each([
    { mapId: MAP, confirmLocation: 'yes' },
    { mapId: MAP, confirmLocation: 1 },
    { mapId: MAP, confirmLocation: {} },
  ])('rejects a confirm-location setting %p', (data) => {
    expect(() => assertRenderSafeData('data_collection', data)).toThrow(
      BadRequestException,
    );
  });

  const BTN = { id: 'b1', label: 'Pothole', dataLayerId: LAYER, values: { kind: 'pothole' } };

  it.each([
    { mapId: MAP, tapButtons: { buttons: [] } },
    { mapId: MAP, tapButtons: { buttons: [BTN], defaultView: true } },
    { mapId: MAP, tapButtons: null },
  ])('accepts a tap board %p', (data) => {
    expect(() => assertRenderSafeData('data_collection', data)).not.toThrow();
  });

  it.each([
    { mapId: MAP, tapButtons: 5 },
    { mapId: MAP, tapButtons: { buttons: [BTN, { ...BTN, id: 'b2' }] } },
    { mapId: MAP, tapButtons: { buttons: [{ ...BTN, color: 'red' }] } },
    { mapId: MAP, tapButtons: { buttons: [{ ...BTN, values: { a: [] } }] } },
  ])('rejects a tap board %p', (data) => {
    expect(() => assertRenderSafeData('data_collection', data)).toThrow(
      BadRequestException,
    );
  });
});
