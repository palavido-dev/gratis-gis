// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Moving between a feature and its related records in the collect
 * form. A related record's form says which feature it is for, and
 * Cancel or Submit goes back to that feature instead of dropping the
 * collector on the bare map; after adding one, the feature's button
 * for that table reads "Add another" (Matt, Dec 6: runs of several
 * samples at one site).
 */
import { pickRowTitle } from '@/lib/field-form';
import type { FormModalState, RelatedParentContext } from './field-surfaces';

type OpenForm = NonNullable<FormModalState>;

/** The context for a related record opened or added from `parent`'s form. */
export function relatedParentOf(parent: OpenForm): RelatedParentContext {
  if (parent.mode !== 'edit') {
    return { title: parent.layer.layerLabel, returnTo: null };
  }
  const { justAddedLayerKey: _done, ...back } = parent;
  return {
    title: pickRowTitle(parent.properties) ?? parent.layer.layerLabel,
    returnTo: back,
  };
}

/** What shows after `form` is cancelled. */
export function formAfterClose(form: OpenForm): FormModalState {
  return form.relatedParent?.returnTo ?? null;
}

/**
 * What shows after `submitted` saved, given the form open now. A slow
 * save can land after the collector has moved on to another form, and
 * that one stays.
 */
export function formAfterSubmit(current: FormModalState, submitted: OpenForm): FormModalState {
  if (!current || current.featureId !== submitted.featureId) return current;
  const back = submitted.relatedParent?.returnTo ?? null;
  if (back && back.mode === 'edit' && submitted.mode === 'add') {
    return { ...back, justAddedLayerKey: submitted.layer.layerKey };
  }
  return back;
}
