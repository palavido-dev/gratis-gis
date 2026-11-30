// SPDX-License-Identifier: AGPL-3.0-or-later

/** The parts of a field app template (and of its form) this needs. */
export interface ColorTemplate {
  layer: { dataLayerId: string; layerKey: string };
  presetAttributes: Record<string, string>;
  color: string;
}

/**
 * The colour of the template a form was opened from. A layer with a
 * unique-values renderer has one template per category, so the
 * category is picked by the form's preset values (the category field
 * a template fills in, or a copied feature's attributes), and the
 * layer's first template is the fallback.
 */
export function templateColorFor(
  templates: readonly ColorTemplate[],
  modal: {
    layer: { dataLayerId: string; layerKey: string };
    presetAttributes?: Record<string, string>;
  } | null,
): string | null {
  if (!modal) return null;
  const forLayer = templates.filter(
    (tpl) =>
      tpl.layer.dataLayerId === modal.layer.dataLayerId &&
      tpl.layer.layerKey === modal.layer.layerKey,
  );
  const preset = modal.presetAttributes ?? {};
  const byClass = forLayer.find((tpl) => {
    const entries = Object.entries(tpl.presetAttributes);
    return entries.length > 0 && entries.every(([k, v]) => preset[k] === v);
  });
  return (byClass ?? forLayer[0])?.color ?? null;
}
