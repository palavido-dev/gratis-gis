// SPDX-License-Identifier: AGPL-3.0-or-later
import { templateColorFor, type ColorTemplate } from './field-template-color';

const trees = { dataLayerId: 'dl1', layerKey: 'trees' };
const roads = { dataLayerId: 'dl1', layerKey: 'roads' };
const templates: ColorTemplate[] = [
  { layer: trees, presetAttributes: { species: 'oak' }, color: '#111111' },
  { layer: trees, presetAttributes: { species: 'pine' }, color: '#222222' },
  { layer: roads, presetAttributes: {}, color: '#333333' },
];

describe('templateColorFor', () => {
  it('takes the colour of the category that was picked', () => {
    expect(
      templateColorFor(templates, { layer: trees, presetAttributes: { species: 'pine' } }),
    ).toBe('#222222');
  });

  it("takes a copied feature's own category among its other attributes", () => {
    const copied = { species: 'pine', height: '12', name: 'by the gate' };
    expect(templateColorFor(templates, { layer: trees, presetAttributes: copied })).toBe('#222222');
  });

  it("falls back to the layer's first template without a matching category", () => {
    expect(templateColorFor(templates, { layer: trees, presetAttributes: { tree_id: 'x' } })).toBe(
      '#111111',
    );
    expect(templateColorFor(templates, { layer: trees })).toBe('#111111');
  });

  it('uses the one template of a simple layer', () => {
    expect(templateColorFor(templates, { layer: roads, presetAttributes: {} })).toBe('#333333');
  });

  it('returns null with no form or no template for the layer', () => {
    expect(templateColorFor(templates, null)).toBeNull();
    expect(
      templateColorFor(templates, {
        layer: { dataLayerId: 'dl2', layerKey: 'x' },
        presetAttributes: {},
      }),
    ).toBeNull();
  });
});
