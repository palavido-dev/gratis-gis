// SPDX-License-Identifier: AGPL-3.0-or-later
import { decodeMvt } from '../testing/mvt-decode.js';
import { dropMvtLayer } from './mvt-drop-layer.js';

const varint = (n: number) => Buffer.from([n]);
function layer(name: string, extra = 0): Buffer {
  const nameField = Buffer.concat([Buffer.from([0x0a, name.length]), Buffer.from(name)]);
  const version = Buffer.from([0x78, 2]);
  const body = Buffer.concat([nameField, version, ...(extra ? [Buffer.from([0x28, extra])] : [])]);
  return Buffer.concat([Buffer.from([0x1a]), varint(body.length), body]);
}

describe('dropMvtLayer', () => {
  it('cuts the named layer and keeps the others', () => {
    const tile = Buffer.concat([layer('features'), layer('meta'), layer('labels')]);
    expect(decodeMvt(dropMvtLayer(tile, 'meta')).map((l) => l.name)).toEqual(['features', 'labels']);
  });

  it('returns a tile without that layer as it was', () => {
    const tile = Buffer.concat([layer('features')]);
    expect(dropMvtLayer(tile, 'meta')).toBe(tile);
  });

  it('returns bytes it cannot read as they were', () => {
    const junk = Buffer.from([0xff, 0xff]);
    expect(dropMvtLayer(junk, 'meta')).toBe(junk);
  });
});
