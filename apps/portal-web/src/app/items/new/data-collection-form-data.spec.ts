// SPDX-License-Identifier: AGPL-3.0-or-later
import { boundFormFor } from '@gratis-gis/shared-types';

import { formFirstCollectionData } from './data-collection-form-data';

const form = { formId: 'form-1', title: 'Issue report', dataLayerId: 'layer-1', layerKey: 'submissions' };

describe('formFirstCollectionData', () => {
  it('collects into the form\'s Submissions table', () => {
    const d = formFirstCollectionData(form);
    expect(d.version).toBe(1);
    expect(d.entry).toBe('form');
    expect(d.targets).toEqual([{ dataLayerId: 'layer-1', layerKey: 'submissions' }]);
  });

  it('binds the form in both the per-layer map and the older key map', () => {
    const d = formFirstCollectionData(form);
    expect(d.layerForms).toEqual({ 'layer-1|submissions': { formItemId: 'form-1' } });
    expect(d.formBindings).toEqual({ submissions: { formItemId: 'form-1' } });
  });

  it('is read back as the chosen form, by the per-layer entry and by the older one alone', () => {
    const d = formFirstCollectionData(form);
    expect(boundFormFor(d, 'layer-1', 'submissions')).toBe('form-1');
    const { layerForms: _drop, ...older } = d;
    expect(boundFormFor(older, 'layer-1', 'submissions')).toBe('form-1');
  });
});
