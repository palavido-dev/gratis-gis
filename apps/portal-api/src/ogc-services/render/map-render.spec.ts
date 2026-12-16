// SPDX-License-Identifier: AGPL-3.0-or-later
import { createCanvas, loadImage } from '@napi-rs/canvas';

import { renderMapToImage, type MapRenderJob } from './map-render.js';
import { RenderPool } from './render-pool.js';

async function pixel(png: Buffer, x: number, y: number): Promise<number[]> {
  const img = await loadImage(png);
  const c = createCanvas(img.width, img.height);
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  return [...g.getImageData(x, y, 1, 1).data];
}

const base = (over: Partial<MapRenderJob> = {}): MapRenderJob => ({
  width: 100,
  height: 50,
  bbox: [0, 0, 10, 5],
  layers: [],
  transparent: true,
  background: '#ffffff',
  format: 'png',
  ...over,
});
const square = { type: 'Polygon', coordinates: [[[0, 0], [5, 0], [5, 5], [0, 5], [0, 0]]] };

describe('renderMapToImage', () => {
  it('draws a polygon over the left half and leaves the rest transparent', async () => {
    const png = await renderMapToImage(base({ layers: [{ geometries: [square] }] }));
    const left = await pixel(png, 25, 25);
    const right = await pixel(png, 75, 25);
    expect(left[3]).toBeGreaterThan(50);
    expect(right[3]).toBe(0);
  });
  it('puts north at the top: a point at y=5 of 5 is on the first row', async () => {
    const png = await renderMapToImage(base({ layers: [{ geometries: [{ type: 'Point', coordinates: [5, 4.9] }] }] }));
    expect((await pixel(png, 50, 2))[3]).toBeGreaterThan(0);
    expect((await pixel(png, 50, 48))[3]).toBe(0);
  });
  it('fills the background when not transparent, and always for JPEG', async () => {
    const png = await renderMapToImage(base({ transparent: false, background: '#ff0000' }));
    expect(await pixel(png, 5, 5)).toEqual([255, 0, 0, 255]);
    const jpg = await renderMapToImage(base({ format: 'jpeg' }));
    expect(jpg.subarray(0, 3).toString('hex')).toBe('ffd8ff');
  });
  it('draws collections and skips malformed geometry without failing', async () => {
    const png = await renderMapToImage(
      base({ layers: [{ geometries: [{ type: 'GeometryCollection', geometries: [square] }, { type: 'Polygon', coordinates: 'x' }, { type: 'Blob' }, { type: 'Point' }] }] }),
    );
    expect((await pixel(png, 25, 25))[3]).toBeGreaterThan(50);
  });
  it('refuses sizes, boxes and colours it cannot draw', async () => {
    await expect(renderMapToImage(base({ width: 0 }))).rejects.toThrow(RangeError);
    await expect(renderMapToImage(base({ width: 5000 }))).rejects.toThrow(RangeError);
    await expect(renderMapToImage(base({ width: 4096, height: 4096 }))).rejects.toThrow(RangeError);
    await expect(renderMapToImage(base({ bbox: [1, 1, 1, 2] }))).rejects.toThrow(RangeError);
    await expect(renderMapToImage(base({ background: 'red' }))).rejects.toThrow(RangeError);
  });
  it('runs through the pool on the main thread when there is no worker script', async () => {
    const pool = new RenderPool({ workers: 1, workerScript: '/nonexistent/worker.js' });
    const png = await pool.render({ map: base({ layers: [{ geometries: [square] }] }) });
    expect((await pixel(png, 25, 25))[3]).toBeGreaterThan(50);
    await pool.close();
  });
});
