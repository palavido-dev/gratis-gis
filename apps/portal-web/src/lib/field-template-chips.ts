// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Field templates as chips.
 *
 * A template is stored as text with field placeholders in it: `{{owner}}` or `{{price | currency:USD}}`
 * (the double style, used by popups, search labels and map labels), or `{owner}` (the single style, used by
 * the geocoder). The author never types a placeholder: the editor shows each one as a chip and the picker
 * adds them. This file is the bridge between the stored text and the chips, and it has one hard rule:
 *
 *   serializeFieldTemplate(parseFieldTemplate(text, style)) === text   for ANY text.
 *
 * A saved template therefore comes back exactly as it was. Anything the chips cannot represent (a lone
 * brace, a placeholder with an unknown shape, text the author typed) stays as plain text, untouched.
 *
 * Parsing is one linear scan; no input can make it slow.
 */

export type FieldChipStyle = 'double' | 'single';

export type FieldTemplatePart =
  | { kind: 'text'; text: string }
  | {
      kind: 'field';
      /** The field the chip stands for. */
      name: string;
      /** The formatter, as typed after the bar ("upper", "currency:USD"), or '' for none. Double style only. */
      format: string;
      /** The placeholder exactly as stored. Written back unchanged unless the author changes the format. */
      raw: string;
    };

const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r';
const isNameChar = (c: string | undefined, style: FieldChipStyle): boolean =>
  c !== undefined &&
  ((c >= 'a' && c <= 'z') ||
    (c >= 'A' && c <= 'Z') ||
    (c >= '0' && c <= '9') ||
    c === '_' ||
    (style === 'double' && (c === '.' || c === '-')));

/** The end of the placeholder that starts at `i` (exclusive), or -1 when the text there is not one. */
function placeholderEnd(t: string, i: number, style: FieldChipStyle): { end: number; name: string; format: string } | null {
  if (style === 'single') {
    let j = i + 1;
    while (isNameChar(t[j], style)) j++;
    if (j === i + 1 || t[j] !== '}') return null;
    return { end: j + 1, name: t.slice(i + 1, j), format: '' };
  }
  let j = i + 2;
  while (isSpace(t[j])) j++;
  const nameStart = j;
  while (isNameChar(t[j], style)) j++;
  if (j === nameStart) return null;
  const name = t.slice(nameStart, j);
  while (isSpace(t[j])) j++;
  let format = '';
  if (t[j] === '|') {
    j++;
    while (isSpace(t[j])) j++;
    const fStart = j;
    while (isNameChar(t[j], style)) j++;
    if (j === fStart) return null;
    let fEnd = j;
    while (isSpace(t[j])) j++;
    if (t[j] === ':') {
      j++;
      const aStart = j;
      while (j < t.length && t[j] !== '}' && t[j] !== '{') j++;
      fEnd = j;
      // The argument ends where the text before the closing braces does.
      while (fEnd > aStart && isSpace(t[fEnd - 1])) fEnd--;
    }
    format = t.slice(fStart, fEnd).replace(/\s*:\s*/, ':');
    while (isSpace(t[j])) j++;
  }
  if (t[j] !== '}' || t[j + 1] !== '}') return null;
  return { end: j + 2, name, format };
}

export function parseFieldTemplate(text: string, style: FieldChipStyle = 'double'): FieldTemplatePart[] {
  const parts: FieldTemplatePart[] = [];
  let lit = '';
  let i = 0;
  const open = style === 'single' ? '{' : '{{';
  while (i < text.length) {
    if (text.startsWith(open, i)) {
      const p = placeholderEnd(text, i, style);
      if (p) {
        if (lit) parts.push({ kind: 'text', text: lit });
        lit = '';
        parts.push({ kind: 'field', name: p.name, format: p.format, raw: text.slice(i, p.end) });
        i = p.end;
        continue;
      }
    }
    lit += text[i];
    i++;
  }
  if (lit) parts.push({ kind: 'text', text: lit });
  return parts;
}

export function serializeFieldTemplate(parts: readonly FieldTemplatePart[]): string {
  return parts.map((p) => (p.kind === 'text' ? p.text : p.raw)).join('');
}

/** A new placeholder for a field, optionally with a formatter. */
export function fieldPlaceholder(name: string, format: string, style: FieldChipStyle = 'double'): string {
  if (style === 'single') return `{${name}}`;
  return format ? `{{${name} | ${format}}}` : `{{${name}}}`;
}

/** The same chip with another formatter; '' removes it. Single style has no formatters. */
export function withFormat(part: Extract<FieldTemplatePart, { kind: 'field' }>, format: string, style: FieldChipStyle = 'double'): FieldTemplatePart {
  if (style === 'single' || format === part.format) return part;
  return { kind: 'field', name: part.name, format, raw: fieldPlaceholder(part.name, format, style) };
}

/** Formatters the editors offer, with the stored spelling. */
export const FIELD_FORMATS: ReadonlyArray<{ value: string; labelKey: string }> = [
  { value: '', labelKey: 'fieldChips.formatNone' },
  { value: 'upper', labelKey: 'fieldChips.formatUpper' },
  { value: 'lower', labelKey: 'fieldChips.formatLower' },
  { value: 'number', labelKey: 'fieldChips.formatNumber' },
  { value: 'currency:USD', labelKey: 'fieldChips.formatCurrency' },
  { value: 'date:short', labelKey: 'fieldChips.formatDateShort' },
  { value: 'date:medium', labelKey: 'fieldChips.formatDateMedium' },
];
