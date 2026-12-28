// SPDX-License-Identifier: AGPL-3.0-or-later
import { layerFormRef, type DataCollectionData } from '@gratis-gis/shared-types';

export type FormBindingState = Pick<DataCollectionData, 'formBindings' | 'layerForms'>;

/**
 * The bindings to save when the owner picks a form for one layer (`formItemId` empty: the form made from the
 * layer's fields).
 *
 * The layer's own entry is always written. "No custom form" is written as an explicit null only where the older
 * entry by layer key would otherwise apply to the layer. The older entry is kept in step only where no other layer
 * has the same key, so phones that read only the older entry stay right. Where another layer shares the key it is
 * never written: every layer with that key would show that form.
 */
export function withLayerForm(
  saved: FormBindingState,
  layerId: string,
  key: string,
  formItemId: string,
  keyIsShared: boolean,
): { formBindings: NonNullable<FormBindingState['formBindings']>; layerForms: NonNullable<FormBindingState['layerForms']> } {
  const layerForms = { ...(saved.layerForms ?? {}) };
  const formBindings = { ...(saved.formBindings ?? {}) };
  const ref = layerFormRef(layerId, key);
  if (!layerId) {
    // No layer to name (the page could not list them): only the older entry by key can be changed.
  } else if (formItemId) layerForms[ref] = { formItemId };
  else if (formBindings[key]) layerForms[ref] = { formItemId: null };
  else delete layerForms[ref];
  if (!keyIsShared) {
    if (formItemId) formBindings[key] = { formItemId };
    else delete formBindings[key];
  }
  return { formBindings, layerForms };
}
