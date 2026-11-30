// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Messages the ArcGIS export planner, runner and service write into the
 * plan / report / errorMessage fields (#958).
 *
 * Same idea as OfflineMessage: the server stores a code plus parameters
 * (and the English sentence as `text`), and the admin page translates at
 * render time through `formatExportAgoMessage`. Old jobs that still hold
 * plain English strings, or a message whose code a newer page has never
 * heard of, fall back to `text`.
 *
 * Kept next to the export rather than in shared-types: only this arc
 * produces these codes, and the page only needs the envelope shape.
 */

export interface ExportAgoMsg {
  code: string;
  params?: Record<string, string | number | boolean>;
  /** English sentence, kept for old jobs and as a fallback. */
  text: string;
}

/** A coded message with its English sentence. */
export function agoMsg(
  code: string,
  text: string,
  params?: Record<string, string | number | boolean>,
): ExportAgoMsg {
  return params ? { code, params, text } : { code, text };
}

/** Plain English with no code of its own (ArcGIS wording, older builds). */
export function agoText(text: string): ExportAgoMsg {
  return { code: 'legacy.text', params: { text }, text };
}

/** Persist into the String errorMessage column. */
export function encodeAgoError(msg: ExportAgoMsg): string {
  return JSON.stringify(msg);
}

/**
 * Read what the column holds: a JSON ExportAgoMsg from this build, or
 * a plain English sentence from an older one.
 */
export function decodeAgoError(raw: string | null | undefined): ExportAgoMsg | null {
  if (raw == null || raw === '') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as ExportAgoMsg).code === 'string' &&
      typeof (parsed as ExportAgoMsg).text === 'string'
    ) {
      return parsed as ExportAgoMsg;
    }
  } catch {
    /* legacy plain text */
  }
  return agoText(raw);
}

/** Prefix a convert note with a layer (or item / layer) scope for the plan/report. */
export function agoScoped(scope: string, msg: ExportAgoMsg): ExportAgoMsg {
  return agoMsg(msg.code, `${scope}: ${msg.text}`, { ...msg.params, scope });
}
