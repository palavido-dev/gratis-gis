// SPDX-License-Identifier: AGPL-3.0-or-later

function readVarint(buf: Uint8Array, at: number): [number, number] | null {
  let result = 0;
  let shift = 0;
  let i = at;
  while (i < buf.length) {
    const b = buf[i++]!;
    result += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [result, i];
    shift += 7;
    if (shift > 49) return null;
  }
  return null;
}

/** The name of an encoded layer message (its field 1), or null. */
function layerName(layer: Uint8Array): string | null {
  let i = 0;
  while (i < layer.length) {
    const tag = readVarint(layer, i);
    if (!tag) return null;
    i = tag[1];
    const field = Math.floor(tag[0] / 8);
    const wire = tag[0] % 8;
    if (wire === 2) {
      const len = readVarint(layer, i);
      if (!len) return null;
      i = len[1];
      if (field === 1) return Buffer.from(layer.subarray(i, i + len[0])).toString('utf8');
      i += len[0];
    } else if (wire === 0) {
      const v = readVarint(layer, i);
      if (!v) return null;
      i = v[1];
    } else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else return null;
  }
  return null;
}

/**
 * The tile without the layer called `name`. A vector tile is a protobuf
 * whose field 3 repeats once per layer, so a layer is cut out by
 * skipping its bytes. Anything that does not parse is returned as it was.
 */
export function dropMvtLayer(mvt: Buffer, name: string): Buffer {
  const keep: Buffer[] = [];
  let i = 0;
  let dropped = false;
  while (i < mvt.length) {
    const start = i;
    const tag = readVarint(mvt, i);
    if (!tag) return mvt;
    i = tag[1];
    const field = Math.floor(tag[0] / 8);
    const wire = tag[0] % 8;
    if (wire !== 2) return mvt;
    const len = readVarint(mvt, i);
    if (!len) return mvt;
    i = len[1];
    const end = i + len[0];
    if (end > mvt.length) return mvt;
    if (field === 3 && layerName(mvt.subarray(i, end)) === name) dropped = true;
    else keep.push(mvt.subarray(start, end));
    i = end;
  }
  return dropped ? Buffer.concat(keep) : mvt;
}
