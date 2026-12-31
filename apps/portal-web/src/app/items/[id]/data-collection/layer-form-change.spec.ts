// SPDX-License-Identifier: AGPL-3.0-or-later
import { boundFormFor } from '@gratis-gis/shared-types';
import { withLayerForm } from './layer-form-change';

const A = 'a0000000-0000-4000-8000-000000000001';
const B = 'b0000000-0000-4000-8000-000000000002';

describe('withLayerForm', () => {
  it('gives a form to one of two layers with the same key and leaves the other on its own fields', () => {
    const next = withLayerForm({}, A, 'sites', 'form-1', true);
    expect(boundFormFor(next, A, 'sites')).toBe('form-1');
    expect(boundFormFor(next, B, 'sites')).toBeNull();
    // The older entry by key is never written for a shared key, so a phone that reads only it shows no wrong form.
    expect(next.formBindings).toEqual({});
  });

  it('keeps the older entry in step where the key is not shared', () => {
    const next = withLayerForm({}, A, 'sites', 'form-1', false);
    expect(next.formBindings).toEqual({ sites: { formItemId: 'form-1' } });
    expect(withLayerForm(next, A, 'sites', '', false).formBindings).toEqual({});
  });

  it('leaves a shared older entry as it is, and records "no custom form" for the layer that clears it', () => {
    const saved = { formBindings: { sites: { formItemId: 'old' } } };
    const next = withLayerForm(saved, A, 'sites', '', true);
    expect(next.formBindings).toEqual(saved.formBindings);
    expect(boundFormFor(next, A, 'sites')).toBeNull();
    expect(boundFormFor(next, B, 'sites')).toBe('old');
  });

  it('writes no entry for "no custom form" where nothing else would apply', () => {
    const saved = withLayerForm({}, A, 'sites', 'form-1', true);
    expect(withLayerForm(saved, A, 'sites', '', true).layerForms).toEqual({});
  });
});
