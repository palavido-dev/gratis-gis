// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Plain-text PDF receipt for one form submission.
 *
 * This is not the map print path and not a report template. It
 * draws the answers with an embedded font (DejaVu Sans, subset per
 * receipt) so a form owner can download them without a Chromium
 * sidecar. Text the font cannot draw faithfully makes the render
 * throw ReceiptTextUnsupportedError instead of printing stand-ins.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import fontkit from '@pdf-lib/fontkit';
import { PDFDocument } from 'pdf-lib';

import { RETAINED_KEY, REVIEW_KEY } from './submission-orphans';

const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN = 54;
const TOP = PAGE_H - MARGIN;
const BOTTOM = MARGIN;

export interface ReceiptLine {
  label: string;
  value: string;
}

export interface SubmissionReceipt {
  title: string;
  capturedAt: string;
  lines: ReceiptLine[];
}

interface Drawn {
  text: string;
  font: 'F1' | 'F2';
  size: number;
  leading: number;
}

export function formatSubmissionReceipt(args: {
  title: string;
  capturedAt: string;
  submissionId: string;
  questions: unknown;
  response: unknown;
}): SubmissionReceipt {
  const labels = new Map<string, string>();
  collectLabels(args.questions, labels);
  const response =
    args.response && typeof args.response === 'object' && !Array.isArray(args.response)
      ? (args.response as Record<string, unknown>)
      : null;
  const lines: ReceiptLine[] = [
    { label: 'Submission', value: args.submissionId },
  ];
  const used = new Set<string>();
  if (response) {
    for (const [id, label] of labels) {
      if (!(id in response)) continue;
      used.add(id);
      lines.push({ label, value: formatValue(response[id]) });
    }
    for (const [key, value] of Object.entries(response)) {
      // The answers kept from removed questions are for the form owner on
      // the Responses page, never printed: skipped by name here, so the
      // underscore rule below is not the only thing keeping them out.
      if (used.has(key) || key === RETAINED_KEY || key === REVIEW_KEY || key.startsWith('_')) continue;
      lines.push({ label: key, value: formatValue(value) });
    }
  }
  return {
    title: args.title.trim() || 'Form submission',
    capturedAt: args.capturedAt,
    lines,
  };
}

export function receiptFilename(title: string, submissionId: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|(?<!-)-+$/g, '')
    .slice(0, 40);
  const stem = slug || 'submission';
  const suffix = submissionId.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'receipt';
  return `${stem}-${suffix}.pdf`;
}

/**
 * Thrown when the receipt holds characters that cannot be drawn
 * faithfully. The PDF is refused, never drawn with stand-ins, so a
 * receipt is either right or absent. The stored answers are untouched.
 */
export class ReceiptTextUnsupportedError extends Error {
  /** Each entry is the character with its code, such as "ก U+0E01". */
  readonly characters: string[];
  constructor(chars: string[]) {
    super(`Receipt text has characters the font cannot draw: ${chars.join(' ')}`);
    this.characters = chars.map(describeChar);
  }
}

/** The character and its U+ code; invisible characters show the code alone. */
function describeChar(ch: string): string {
  const cp = ch.codePointAt(0)!;
  const code = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
  const visible = /^[\p{L}\p{N}\p{P}\p{S}]$/u.test(ch);
  return visible ? `${ch} ${code}` : code;
}

let fontBytes: Promise<{ regular: Buffer; bold: Buffer }> | null = null;

/** The bundled DejaVu Sans fonts (content/fonts, see LICENSE-DejaVu.txt). */
function loadFonts(): Promise<{ regular: Buffer; bold: Buffer }> {
  fontBytes ??= (async () => {
    const dirs = [
      path.resolve(process.cwd(), 'content', 'fonts'),
      path.resolve(process.cwd(), 'apps', 'portal-api', 'content', 'fonts'),
    ];
    for (const dir of dirs) {
      try {
        const [regular, bold] = await Promise.all([
          readFile(path.join(dir, 'DejaVuSans.ttf')),
          readFile(path.join(dir, 'DejaVuSans-Bold.ttf')),
        ]);
        return { regular, bold };
      } catch {
        /* try the next folder */
      }
    }
    throw new Error('Receipt fonts not found (content/fonts/DejaVuSans.ttf).');
  })();
  fontBytes.catch(() => {
    fontBytes = null;
  });
  return fontBytes;
}

/**
 * Code points the receipt draws: Latin, Greek, Cyrillic, symbols and
 * punctuation. Scripts that need shaping or right to left layout
 * (Hebrew, Arabic, Indic, Thai and others) are left out even where the
 * font has glyphs, because drawing them letter by letter would give
 * the wrong text.
 */
function drawable(cp: number): boolean {
  return (
    (cp >= 0x20 && cp <= 0x058f && cp !== 0x7f && !(cp >= 0x80 && cp <= 0x9f)) ||
    (cp >= 0x1e00 && cp <= 0x1fff) ||
    (cp >= 0x2000 && cp <= 0x2bff) ||
    (cp >= 0xfb00 && cp <= 0xfb06)
  );
}

/** Printed in place of an emoji the font cannot draw. */
export const EMOJI_MARKER = '[emoji]';
const EMOJI = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u20e3]$/u;

function normalise(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[\t\r\n\u00a0]+/g, ' ')
    // Zero width characters, variation selectors and bidi controls change
    // nothing in a PDF drawn left to right, so they are dropped.
    .replace(/[\u200b\u200c\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c\ufeff]|\u200d|\ufe0e|\ufe0f/g, '');
}

export async function renderSubmissionPdf(receipt: SubmissionReceipt): Promise<Buffer> {
  const bytes = await loadFonts();
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const regular = await doc.embedFont(bytes.regular, { subset: true });
  const bold = await doc.embedFont(bytes.bold, { subset: true });
  // Each string is checked against the font it is drawn in.
  const hasSets = { F1: new Set(bold.getCharacterSet()), F2: new Set(regular.getCharacterSet()) };
  const lacks = new Set<string>();
  let emojiSeen = false;
  const check = (text: string, font: Drawn['font']): string => {
    const has = hasSets[font];
    let out = '';
    let inEmoji = false;
    for (const ch of normalise(text)) {
      const cp = ch.codePointAt(0)!;
      if (drawable(cp) && has.has(cp)) {
        out += ch;
        inEmoji = false;
      } else if (inEmoji && cp >= 0xe0020 && cp <= 0xe007f) {
        // Tag characters spell out a regional flag (England, Scotland,
        // Wales) after a black flag; they belong to the emoji run.
        continue;
      } else if (EMOJI.test(ch)) {
        // A picture the font has no glyph for. It is marked, not
        // refused: the words around it are right, and the saved answer
        // keeps the picture.
        if (!inEmoji) out += EMOJI_MARKER;
        emojiSeen = true;
        inEmoji = true;
      } else {
        lacks.add(ch);
        inEmoji = false;
      }
    }
    return out;
  };

  const fonts = { F1: bold, F2: regular } as const;
  // Line breaking measures a character at a time and remembers each
  // width; measuring whole growing lines through the font's layout
  // engine made long receipts take seconds.
  const advance = new Map<string, number>();
  const widthAt = (text: string, font: Drawn['font'], size: number) => {
    let w = 0;
    for (const ch of text) {
      const key = `${font}${size}${ch}`;
      let a = advance.get(key);
      if (a === undefined) {
        a = fonts[font].widthOfTextAtSize(ch, size);
        advance.set(key, a);
      }
      w += a;
    }
    return w;
  };
  const rows: Drawn[] = [];
  const add = (text: string, font: Drawn['font'], size: number, leading: number, first = leading) => {
    wrapToWidth(check(text, font) || ' ', (t) => widthAt(t, font, size), PAGE_W - 2 * MARGIN).forEach(
      (line, i) => rows.push({ text: line, font, size, leading: i === 0 ? first : leading }),
    );
  };
  add(receipt.title, 'F1', 16, 20, 22);
  add(`Submitted ${receipt.capturedAt}`, 'F2', 10, 22);
  for (const line of receipt.lines) {
    add(line.label, 'F1', 11, 18);
    add(line.value.trim() || '(blank)', 'F2', 10, 14);
  }
  if (lacks.size > 0) throw new ReceiptTextUnsupportedError([...lacks].slice(0, 12));
  if (emojiSeen) {
    add(
      `Some symbols could not be printed and are shown as ${EMOJI_MARKER}. The saved answer is unchanged.`,
      'F2',
      9,
      20,
      26,
    );
  }

  for (const pageRows of paginate(rows)) {
    const page = doc.addPage([PAGE_W, PAGE_H]);
    let y = TOP;
    for (const row of pageRows) {
      y -= row.leading;
      page.drawText(row.text, { x: MARGIN, y, size: row.size, font: fonts[row.font] });
    }
  }
  return Buffer.from(await doc.save());
}

function collectLabels(questions: unknown, into: Map<string, string>): void {
  if (!Array.isArray(questions)) return;
  for (const question of questions) {
    if (!question || typeof question !== 'object') continue;
    const rec = question as { id?: unknown; label?: unknown; children?: unknown };
    if (typeof rec.id === 'string' && typeof rec.label === 'string' && rec.label.trim()) {
      into.set(rec.id, rec.label.trim());
    }
    if (rec.children) collectLabels(rec.children, into);
  }
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'string') return clip(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return clip(
      value
        .map((item) => formatValue(item))
        .filter((item) => item.length > 0)
        .join(', '),
    );
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.name === 'string' && typeof record.url === 'string') {
      return clip(record.name);
    }
    const coords = record.coordinates;
    if (
      Array.isArray(coords) &&
      coords.length >= 2 &&
      typeof coords[0] === 'number' &&
      typeof coords[1] === 'number'
    ) {
      return `${coords[1]}, ${coords[0]}`;
    }
    const lat = record.latitude ?? record.lat;
    const lon = record.longitude ?? record.lon ?? record.lng;
    if (typeof lat === 'number' && typeof lon === 'number') return `${lat}, ${lon}`;
    try {
      return clip(JSON.stringify(value));
    } catch {
      return '';
    }
  }
  return '';
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 400 ? `${flat.slice(0, 397)}...` : flat;
}

/** Break text at spaces so each line fits `maxWidth`; a word wider than a line is cut by characters. */
function wrapToWidth(text: string, width: (t: string) => number, maxWidth: number): string[] {
  const out: string[] = [];
  let line = '';
  const push = () => {
    out.push(line);
    line = '';
  };
  for (const word of text.split(' ')) {
    const trial = line ? `${line} ${word}` : word;
    if (width(trial) <= maxWidth) {
      line = trial;
      continue;
    }
    if (line) push();
    let rest = word;
    while (width(rest) > maxWidth) {
      let n = rest.length;
      while (n > 1 && width(rest.slice(0, n)) > maxWidth) n -= 1;
      out.push(rest.slice(0, n));
      rest = rest.slice(n);
    }
    line = rest;
  }
  if (line || out.length === 0) push();
  return out;
}

function paginate(rows: Drawn[]): Drawn[][] {
  const pages: Drawn[][] = [];
  let page: Drawn[] = [];
  let y = TOP;
  for (const row of rows) {
    if (y - row.leading < BOTTOM && page.length > 0) {
      pages.push(page);
      page = [];
      y = TOP;
    }
    page.push(row);
    y -= row.leading;
  }
  if (page.length > 0) pages.push(page);
  return pages.length > 0 ? pages : [[]];
}
