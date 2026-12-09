// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The forms a scanned barcode value can be stored as. Scanners disagree about
// UPC-A: some report the 12 digits, some the EAN-13 form (a leading zero in
// front of the same digits). Labels are also typed by hand, so the match
// ignores case and spaces at the ends.

/**
 * The lower-cased, trimmed code plus its UPC-A / EAN-13 counterpart when it
 * has one. Empty for a blank code.
 */
export function codeVariants(code: string): string[] {
  const c = code.trim().toLowerCase();
  if (c.length === 0) return [];
  const out = [c];
  if (/^[0-9]+$/.test(c)) {
    if (c.length === 13 && c.startsWith('0')) out.push(c.slice(1));
    else if (c.length === 12) out.push(`0${c}`);
  }
  return out;
}
