// SPDX-License-Identifier: AGPL-3.0-or-later
import { PDFArray, PDFDict, PDFDocument, PDFName, decodePDFRawStream, type PDFRawStream } from 'pdf-lib';

import {
  formatSubmissionReceipt,
  receiptFilename,
  ReceiptTextUnsupportedError,
  renderSubmissionPdf,
} from './submission-pdf';
import { RETAINED_KEY } from './submission-orphans';

/**
 * Text a viewer would copy out of the PDF, read back the way a viewer
 * does: each line is drawn as one hex string in an embedded font, and
 * that font's ToUnicode map says which characters the glyphs stand for.
 * Done in the test itself so it needs no tool installed on the machine.
 */
async function extractText(bytes: Buffer): Promise<string> {
  const doc = await PDFDocument.load(bytes);
  const decode = (ref: unknown): string => {
    const stream = doc.context.lookup(ref as never) as PDFRawStream;
    return Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1');
  };
  const lines: string[] = [];
  for (const page of doc.getPages()) {
    const fonts = page.node.Resources()!.lookup(PDFName.of('Font'), PDFDict);
    const maps = new Map<string, Map<number, string>>();
    for (const key of fonts.keys()) {
      const font = fonts.lookup(key, PDFDict);
      const cmap = new Map<number, string>();
      const toUnicode = font.get(PDFName.of('ToUnicode'));
      if (toUnicode) {
        const text = decode(toUnicode);
        const chr = (hex: string): string => Buffer.from(hex, 'hex').swap16().toString('utf16le');
        for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
          for (const m of block[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
            cmap.set(parseInt(m[1]!, 16), chr(m[2]!));
          }
        }
        for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
          for (const m of block[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
            const from = parseInt(m[1]!, 16);
            const to = parseInt(m[2]!, 16);
            const base = chr(m[3]!).codePointAt(0)!;
            for (let c = from; c <= to; c++) cmap.set(c, String.fromCodePoint(base + (c - from)));
          }
        }
      }
      maps.set(String(key), cmap);
    }
    const contents = page.node.Contents();
    const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
    const stream = refs.map((r) => decode(r)).join('\n');
    for (const block of stream.split('BT').slice(1)) {
      const font = /(\/\S+) [\d.]+ Tf/.exec(block)?.[1];
      const cmap = font ? maps.get(font) : undefined;
      let line = '';
      for (const m of block.matchAll(/<([0-9A-Fa-f]+)> Tj/g)) {
        const hex = m[1]!;
        for (let i = 0; i + 4 <= hex.length; i += 4) {
          line += cmap?.get(parseInt(hex.slice(i, i + 4), 16)) ?? '';
        }
      }
      lines.push(line);
    }
  }
  return lines.join('\n');
}

describe('submission pdf', () => {
  it('never prints the answers kept from removed questions', () => {
    const receipt = formatSubmissionReceipt({
      title: 'Bench report',
      capturedAt: '2026-10-03T00:00:00.000Z',
      submissionId: 'sub-1',
      questions: [{ id: 'note', label: 'What happened' }],
      response: {
        note: 'Cracked slat',
        [RETAINED_KEY]: { removed: { old_question: 'secret old answer' } },
      },
    } as never);
    const printed = JSON.stringify(receipt);
    expect(printed).toContain('Cracked slat');
    expect(printed).not.toContain('secret old answer');
    expect(printed).not.toContain(RETAINED_KEY);
  });

  it('names the file from the title and a short id', () => {
    expect(receiptFilename('Park Bench Report!', 'abcd-1234-zzzz')).toBe(
      'park-bench-report-abcd1234.pdf',
    );
  });

  it('uses question labels and formats a point as lat, lon', () => {
    const receipt = formatSubmissionReceipt({
      title: 'Bench report',
      capturedAt: '2026-10-03T00:00:00.000Z',
      submissionId: 'sub-1',
      questions: [
        { id: 'note', label: 'What happened' },
        {
          id: 'where',
          label: 'Location',
          type: 'group',
          children: [{ id: 'spot', label: 'Spot' }],
        },
      ],
      response: {
        note: 'Broken (slat)',
        spot: { type: 'Point', coordinates: [-79.8, 38.9] },
        _internal: 'skip',
      },
    });
    expect(receipt.lines.map((line) => line.label)).toEqual([
      'Submission',
      'What happened',
      'Spot',
    ]);
    expect(receipt.lines[1]?.value).toBe('Broken (slat)');
    expect(receipt.lines[2]?.value).toBe('38.9, -79.8');
  });

  const receipt = (value: string, title = 'Bench report') => ({
    title,
    capturedAt: '2026-10-03T00:00:00.000Z',
    lines: [{ label: 'Note', value }],
  });

  it('writes a PDF that reads back as the same text', async () => {
    const bytes = await renderSubmissionPdf(receipt('Broken (slat) café Ωμέγα Привет', 'Bench (report)'));
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    const text = await extractText(bytes);
    expect(text).toContain('Bench (report)');
    expect(text).toContain('Broken (slat) café Ωμέγα Привет');
  });

  it('keeps the minus sign, degree sign and typographic punctuation', async () => {
    const text = await extractText(await renderSubmissionPdf(receipt('−12 °C, “quoted” – 5 € · ½')));
    expect(text).toContain('−12 °C, “quoted” – 5 € · ½');
  });

  it('refuses text it cannot draw instead of printing question marks', async () => {
    for (const value of ['東京', 'Café 京都', 'مرحبا', 'שלום', 'ไทย']) {
      await expect(renderSubmissionPdf(receipt(value))).rejects.toBeInstanceOf(
        ReceiptTextUnsupportedError,
      );
    }
    await expect(renderSubmissionPdf(receipt('ok', '東京の報告'))).rejects.toBeInstanceOf(
      ReceiptTextUnsupportedError,
    );
    const err = await renderSubmissionPdf(receipt('Site 東京 and 京都')).catch((e) => e);
    expect(err.characters).toEqual(['東 U+6771', '京 U+4EAC', '都 U+90FD']);
  });

  it('marks an emoji instead of refusing the receipt, and says so once', async () => {
    const text = await extractText(await renderSubmissionPdf(receipt('Looks great 😀👍🏽 thanks ❤️ café')));
    expect(text).toContain('Looks great [emoji] thanks');
    expect(text).toContain('café');
    expect(text.match(/\[emoji\]/g)!.length).toBeGreaterThanOrEqual(2);
    expect(text).toContain('Some symbols could not be printed');
    expect(text).toContain('The saved answer is unchanged.');
    expect(await extractText(await renderSubmissionPdf(receipt('plain')))).not.toContain('could not be printed');
  });

  it('draws an England flag as one marker, and handles composed, bidi and bold text', async () => {
    const flag = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    const text = await extractText(await renderSubmissionPdf(receipt(`Team ${flag} ok`)));
    expect(text).toContain('Team [emoji] ok');
    // A decomposed accent is composed before it is drawn.
    expect(await extractText(await renderSubmissionPdf(receipt('Cafe\u0301')))).toContain('Café');
    // Bidi controls are dropped, not refused.
    expect(await extractText(await renderSubmissionPdf(receipt('a\u202Eb\u200Fc')))).toContain('abc');
    // A tag character outside an emoji is still refused, with its code.
    const err = await renderSubmissionPdf(receipt('x\u{E0067}')).catch((e) => e);
    expect(err.characters).toEqual(['U+E0067']);
  });

  it('still refuses an emoji beside text it cannot draw', async () => {
    await expect(renderSubmissionPdf(receipt('東京 😀'))).rejects.toBeInstanceOf(
      ReceiptTextUnsupportedError,
    );
  });

  it('splits a long receipt across pages and wraps a long word', async () => {
    const bytes = await renderSubmissionPdf({
      title: 'Long report',
      capturedAt: '2026-10-03T00:00:00.000Z',
      lines: [
        ...Array.from({ length: 80 }, (_, i) => ({
          label: `Question ${i + 1}`,
          value: `Answer ${i + 1} with enough words to occupy a line of the receipt.`,
        })),
        { label: 'Long word', value: 'W'.repeat(300) },
      ],
    });
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBeGreaterThan(1);
    expect((await extractText(bytes)).replace(/\s+/g, '')).toContain('W'.repeat(300));
  });

  it('stays small: the font is subset', async () => {
    const bytes = await renderSubmissionPdf(receipt('hello'));
    expect(bytes.length).toBeLessThan(60_000);
  });
});
