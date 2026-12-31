// SPDX-License-Identifier: AGPL-3.0-or-later
import { layerFormRef, type DataCollectionData } from '@gratis-gis/shared-types';

import type { ChosenCollectionForm } from './data-collection-form-picker';

/**
 * What a collection started from a form is saved with: it collects into the
 * form's own Submissions table and binds the form to it. The binding is
 * written both ways: `layerForms` (one entry per layer, which a layer shared
 * by two collections cannot collide on) and `formBindings` (what readers that
 * predate it use), so both agree on the one form.
 */
export function formFirstCollectionData(form: ChosenCollectionForm): DataCollectionData {
  return {
    version: 1,
    entry: 'form',
    targets: [{ dataLayerId: form.dataLayerId, layerKey: form.layerKey }],
    formBindings: { [form.layerKey]: { formItemId: form.formId } },
    layerForms: { [layerFormRef(form.dataLayerId, form.layerKey)]: { formItemId: form.formId } },
  };
}
