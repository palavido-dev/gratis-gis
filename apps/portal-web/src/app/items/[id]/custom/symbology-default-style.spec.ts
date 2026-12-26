// SPDX-License-Identifier: AGPL-3.0-or-later

describe('symbology dialog on a layer with no style', () => {
  it('passes the style editor a defaulted style, never layer.style directly', () => {
    const src = require('node:fs').readFileSync(
      require('node:path').join(__dirname, 'runtime-client.tsx'),
      'utf8',
    ) as string;
    expect(src).toContain('value={layerStyleOrDefault(layer)}');
    expect(src).not.toContain('value={layer.style}');
    expect(src).not.toContain('structuredClone(layer.style)');
  });
});
