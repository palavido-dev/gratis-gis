// SPDX-License-Identifier: AGPL-3.0-or-later
// Pre-fill the setup from what the layers and fields are called, so the person confirms rather than hunts.

export function guessLayer(options: readonly { id: string; title: string }[], pattern: RegExp): string | undefined {
  return options.find((o) => pattern.test(o.title))?.id;
}

export const PIPE_LAYER = /(water\s*)?(main|pipe|line)s?|sewer|storm|gravity|force/i;
export const VALVE_LAYER = /valve/i;
export const CUSTOMER_LAYER = /customer|meter|service\s*(connection|line)|account/i;
export const STRUCTURE_LAYER = /manhole|inlet|catch\s*basin|structure|junction|node|outfall/i;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The first field whose name matches one of `exact` (in that order), else one that contains one of `contains`. */
function pick(fields: readonly string[], exact: readonly string[], contains: readonly string[] = []): string | undefined {
  const byName = new Map(fields.map((f) => [norm(f), f] as const));
  for (const e of exact) {
    const hit = byName.get(norm(e));
    if (hit) return hit;
  }
  for (const c of contains) {
    const hit = fields.find((f) => norm(f).includes(c));
    if (hit) return hit;
  }
  return undefined;
}

const NOT_A_LABEL = new Set(['objectid', 'fid', 'globalid', 'shape', 'gid', 'ogcfid']);

/** A field that names an asset to a person: facility id, asset id, valve number, a name. */
export function guessLabelField(fields: readonly string[], kind: 'pipe' | 'valve'): string | undefined {
  const usable = fields.filter((f) => !NOT_A_LABEL.has(norm(f)));
  return pick(
    usable,
    ['facilityid', 'assetid', kind === 'valve' ? 'valveid' : 'pipeid', kind === 'valve' ? 'valveno' : 'mainid', 'valvenumber', 'assetnumber', 'name', 'label', 'id'],
    ['facilityid', 'assetid', 'valveid', 'pipeid'],
  );
}

/** The field that says whether a valve is normally open or closed. */
export function guessValveStatusField(fields: readonly string[]): string | undefined {
  return pick(fields, ['normalposition', 'normalstate', 'normalstatus', 'operatingstatus', 'status', 'state', 'position'], ['normal', 'status', 'state']);
}

/** The field that says a line is drawn against the flow. */
export function guessReversedField(fields: readonly string[]): string | undefined {
  return pick(fields, ['reversed', 'flowreversed', 'reverse', 'flip', 'flipped'], ['revers']);
}

/** The field holding a pipe's inside diameter. */
export function guessDiameterField(fields: readonly string[]): string | undefined {
  return pick(fields, ['diameter', 'pipediameter', 'nominaldiameter', 'dia', 'size', 'pipesize', 'nominalsize'], ['diameter', 'diam']);
}

/** The field holding a pipe's Hazen-Williams C factor. */
export function guessRoughnessField(fields: readonly string[]): string | undefined {
  return pick(fields, ['cfactor', 'hwc', 'hazenwilliams', 'roughness', 'cvalue'], ['cfactor', 'roughness']);
}

/** A numeric customer column worth adding up: use, demand, units. */
export function guessSumFields(numericFields: readonly string[]): string[] {
  return numericFields.filter((f) => /use|usage|demand|consum|unit|flow|gpd|lpd|population|persons|people/i.test(f)).slice(0, 3);
}
