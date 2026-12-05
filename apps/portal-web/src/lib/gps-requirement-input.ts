// SPDX-License-Identifier: AGPL-3.0-or-later
import { isValidRequiredAccuracy } from '@gratis-gis/shared-types';

export type RequirementInput =
  | { kind: 'clear' }
  | { kind: 'ok'; value: number }
  | { kind: 'tooLoose' }
  | { kind: 'invalid' };

/**
 * Read what a person typed as their own GPS requirement. A comma
 * decimal (2,5) counts as 2.5. Empty clears the setting. A value looser
 * than the collection's or outside the allowed range is not applied.
 */
export function parseRequirementInput(text: string, collectionM: number): RequirementInput {
  const trimmed = text.trim().replace(',', '.');
  if (trimmed === '') return { kind: 'clear' };
  if (!/^\d*\.?\d+$|^\d+\.$/.test(trimmed)) return { kind: 'invalid' };
  const n = Number(trimmed);
  if (!isValidRequiredAccuracy(n)) return { kind: 'invalid' };
  if (n > collectionM) return { kind: 'tooLoose' };
  return { kind: 'ok', value: n };
}
