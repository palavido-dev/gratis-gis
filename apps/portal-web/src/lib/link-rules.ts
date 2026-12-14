// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Runs a layer's `link` rules on the device, for a record placed on the
 * map: finds the parent the point falls in from the parent polygons the
 * device holds. One match fills the key. Zero or several come back as
 * choices for the person (see parent-choice.ts). The server runs the
 * same rules on every write and has the last word; this only lets the
 * form ask first. Design: plan/place-to-link-design.md.
 */
import {
  applyLayerRules,
  fieldRefTypeFor,
  type FeatureField,
  type LayerRule,
  type RuleSource,
} from '@gratis-gis/shared-types';
import { readParentChoices, type ParentChoice } from './parent-choice';

/** A cached layer a link rule may read, by its label or its item title. */
export interface LinkSourceLayer {
  label: string;
  title: string;
  fields: FeatureField[];
  features: GeoJSON.Feature[];
}

export function linkRulesOf(rules: readonly LayerRule[] | undefined): LayerRule[] {
  return (rules ?? []).filter((r) => r.kind === 'link' && r.enabled !== false);
}

/** The cached layers named by `rules`, as rule sources. A name nothing here matches is left out, so the rule is skipped. */
export function linkSourcesFor(
  rules: readonly LayerRule[],
  layers: readonly LinkSourceLayer[],
): RuleSource[] {
  const out: RuleSource[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    const name = rule.source;
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    // An exact layer label wins. The item title is a fallback only when it names one layer: every
    // sublayer of an item shares the title, and guessing among them tests against the wrong layer.
    const lower = name.toLowerCase();
    // Two layers sharing a label is ambiguous, and the server refuses to guess too.
    const byLabel = layers.filter((x) => x.label.toLowerCase() === lower);
    if (byLabel.length > 1) continue;
    const byTitle = layers.filter((x) => x.title.toLowerCase() === lower);
    const l = byLabel[0] ?? (byTitle.length === 1 ? byTitle[0] : undefined);
    if (!l || l.features.length === 0) continue;
    out.push({
      name,
      fields: l.fields.map((f) => ({ name: f.name, type: fieldRefTypeFor(f.type) })),
      rows: [],
      features: l.features.map((f) => ({
        ...(typeof f.id === 'string' ? { id: f.id } : {}),
        properties: (f.properties ?? {}) as Record<string, unknown>,
        geometry: f.geometry,
      })),
    });
  }
  return out;
}

export interface LinkRulesResult {
  properties: Record<string, unknown>;
  choices: ParentChoice[];
}

/** Applies the link rules to a new record. With no rules, no geometry or no cached parents it changes nothing. */
export function runLinkRules(args: {
  rules: readonly LayerRule[] | undefined;
  fields: readonly FeatureField[];
  properties: Record<string, unknown>;
  geometry: unknown;
  layers: readonly LinkSourceLayer[];
}): LinkRulesResult {
  const rules = linkRulesOf(args.rules);
  if (rules.length === 0 || !args.geometry) return { properties: args.properties, choices: [] };
  const sources = linkSourcesFor(rules, args.layers);
  if (sources.length === 0) return { properties: args.properties, choices: [] };
  const res = applyLayerRules({
    rules,
    fields: args.fields,
    properties: args.properties,
    operation: 'create',
    geometry: args.geometry,
    sources,
  });
  return { properties: res.properties, choices: readParentChoices(res.needsChoice) };
}
