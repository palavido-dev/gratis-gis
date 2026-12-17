// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The reason a background analysis gave for leaving a derived data
 * layer empty (contour lines, zonal statistics), or null when the
 * layer is not marked failed. The server stamps `processingState`
 * 'failed' plus a plain-language `processingError` on the layer.
 */
export function analysisFailure(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as { processingState?: unknown; processingError?: unknown };
  if (d.processingState !== 'failed') return null;
  return typeof d.processingError === 'string' && d.processingError
    ? d.processingError
    : 'The analysis did not finish. Try running it again.';
}
