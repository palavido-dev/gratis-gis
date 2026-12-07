// SPDX-License-Identifier: AGPL-3.0-or-later
import type { EditableLayer } from '@/app/items/[id]/field/field-runtime';
import type { FormModalState } from '@/app/items/[id]/field/field-surfaces';
import { formAfterClose, formAfterSubmit, relatedParentOf } from '@/app/items/[id]/field/related-parent';

const sites = { layerKey: 'sites', layerLabel: 'Sites' } as EditableLayer;
const visits = { layerKey: 'visits', layerLabel: 'Sampling visits' } as EditableLayer;

const site: NonNullable<FormModalState> = {
  layer: sites,
  mode: 'edit',
  featureId: 's1',
  properties: { name: 'SW-03 Outfall' },
  geometry: null,
};

function addVisit(parent: NonNullable<FormModalState>): NonNullable<FormModalState> {
  return {
    layer: visits,
    mode: 'add',
    featureId: 'v1',
    geometry: null,
    presetAttributes: { site_id: 's1' },
    relatedParent: relatedParentOf(parent),
  };
}

describe('related parent navigation', () => {
  it('names the parent by its title and goes back to its form', () => {
    const child = addVisit(site);
    expect(child.relatedParent?.title).toBe('SW-03 Outfall');
    expect(formAfterClose(child)).toEqual(site);
  });

  it('after adding one, the parent comes back with "Add another" for that table', () => {
    const child = addVisit(site);
    expect(formAfterSubmit(child, child)).toEqual({ ...site, justAddedLayerKey: 'visits' });
  });

  it('a second add from the parent does not carry the old marker into its return', () => {
    const back = formAfterSubmit(addVisit(site), addVisit(site));
    const again = addVisit(back!);
    expect(again.relatedParent?.returnTo).toEqual(site);
  });

  it('a form opened from the feature sheet closes to whatever was under it', () => {
    const child = { ...addVisit(site), relatedParent: { title: 'SW-03', returnTo: null } };
    expect(formAfterClose(child)).toBeNull();
    expect(formAfterSubmit(child, child)).toBeNull();
  });

  it('leaves a different form alone when a slow save lands', () => {
    const child = addVisit(site);
    expect(formAfterSubmit(site, child)).toBe(site);
    expect(formAfterSubmit(null, child)).toBeNull();
  });

  it('a plain form with no parent just closes', () => {
    expect(formAfterClose(site)).toBeNull();
    expect(formAfterSubmit(site, site)).toBeNull();
  });
});
