// SPDX-License-Identifier: AGPL-3.0-or-later
import { decodeBodyText, encodeBodyText, normalizeLinkUrl, parsePopupBody, serializePopupBody } from './popup-body';

const roundTrips = [
  '',
  'Just words',
  '{{owner}}',
  'Owner: {{owner}}<br>Parcel {{parcel_id | upper}}',
  '<strong>Notes</strong><br>{{notes}}',
  'See <a href="https://example.com/a?b=1&c=2">the record</a> for {{owner}}',
  '<strong>{{a}} and {{b}}</strong>',
  'a &lt; b and 5 > 3 & more',
  'Depth &lt;unknown> and Smith &amp;amp; Sons',
  'Smith & Sons',
  '{{unclosed and {single} braces',
  '<br><br>',
  '<strong>bold <a href="https://e.com">link</a> more</strong>',
  '<a href="https://e.com">see <strong>{{owner}}</strong></a>',
];
const advanced = [
  'a < b and 5 > 3 & more',
  'Smith &amp; Sons',
  'quote &quot;x&quot;',
  'line one\nline two',
  '<b>old bold</b>',
  '<ul><li>x</li></ul>',
  '<h2>Title</h2>',
  '<a href="javascript:alert(1)">x</a>',
  '<a href="/relative">x</a>',
  '<a href="https://a.com" target="_blank">x</a>',
  '<strong>unclosed',
  '</strong>stray',
  '<strong></strong>',
  '<strong>a<br>b</strong>',
  '<strong>a<strong>b</strong></strong>',
  '<a href="https://a.com">a<a href="https://b.com">b</a></a>',
  '<strong><a href="https://a.com">x</strong></a>',
  '<div>x</div>',
  'non breaking\u00a0space',
  '<br/>',
];

describe('parsePopupBody', () => {
  it.each(roundTrips)('holds %j exactly', (text) => {
    const nodes = parsePopupBody(text);
    expect(nodes).not.toBeNull();
    expect(serializePopupBody(nodes!)).toBe(text);
  });
  it.each(advanced)('sends %j to the advanced editor', (text) => {
    expect(parsePopupBody(text)).toBeNull();
  });
  it('reads fields, bold and links as pieces', () => {
    expect(parsePopupBody('A {{x}}<br><strong>b</strong><a href="https://e.com">c</a>')).toEqual([
      { k: 'text', text: 'A ' },
      { k: 'field', raw: '{{x}}', name: 'x', format: '' },
      { k: 'br' },
      { k: 'bold', kids: [{ k: 'text', text: 'b' }] },
      { k: 'link', href: 'https://e.com', kids: [{ k: 'text', text: 'c' }] },
    ]);
  });
  it('never changes any text it accepts (random strings from the grammar)', () => {
    const bits = ['a', ' ', '{{x}}', '{{y | upper}}', '<br>', '<strong>', '</strong>', '<a href="https://e.com">', '</a>', '<', '>', '&', '{', '}', '<i>', '\n'];
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    let accepted = 0;
    for (let n = 0; n < 4000; n++) {
      const text = Array.from({ length: 1 + Math.floor(rnd() * 9) }, () => bits[Math.floor(rnd() * bits.length)]).join('');
      const nodes = parsePopupBody(text);
      if (nodes) {
        accepted++;
        expect(serializePopupBody(nodes)).toBe(text);
      }
    }
    expect(accepted).toBeGreaterThan(200);
  });
  it('is linear on hostile input', () => {
    const t0 = Date.now();
    parsePopupBody('<strong>'.repeat(50000));
    parsePopupBody('<a href="https://e.com">'.repeat(50000));
    parsePopupBody('{{'.repeat(100000));
    parsePopupBody('<'.repeat(100000));
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

/** One pass, so an `&amp;lt;` is read as `&lt;` and not decoded a second time. */
const unescapeOnce = (h: string): string => h.replace(/&(amp|lt|gt);/g, (_m, n: string) => ({ amp: '&', lt: '<', gt: '>' })[n]!);

describe('typed characters', () => {
  it('stores & < > as entities and reads them back as typed', () => {
    for (const typed of ['<b>', '<unknown>', '&', '&amp;', 'a < b', '5 > 3', 'x &lt; y']) {
      const stored = encodeBodyText(typed);
      expect(stored).not.toContain('<');
      expect(decodeBodyText(stored)).toBe(typed);
      const nodes = parsePopupBody(stored);
      expect(nodes).toEqual([{ k: 'text', text: typed }]);
      expect(serializePopupBody(nodes!)).toBe(stored);
    }
  });
  it('shows the same words in the popup after the sanitizer', () => {
    const { sanitizePopupHtml } = require('@gratis-gis/shared-types');
    const stored = encodeBodyText('Depth <unknown> & <b>');
    const html: string = sanitizePopupHtml(stored);
    expect(unescapeOnce(html)).toBe('Depth <unknown> & <b>');
  });
});

describe('plain text already on disk', () => {
  it('opens a bare & or > in the simple editor and writes it back untouched', () => {
    for (const body of ['Smith & Sons', 'Slope > 5% & rising', 'R&D {{name}} & Co', 'AT&T']) {
      const nodes = parsePopupBody(body);
      expect(nodes).not.toBeNull();
      expect(serializePopupBody(nodes!)).toBe(body);
    }
  });
  it('sends a real entity or a raw < to Advanced', () => {
    for (const body of ['Smith &amp; Sons', 'a &gt; b', 'a < b']) expect(parsePopupBody(body)).toBeNull();
  });
  it('shows a bare > and & as typed after the sanitizer', () => {
    const { sanitizePopupHtml } = require('@gratis-gis/shared-types');
    const html: string = sanitizePopupHtml('Slope > 5% & rising');
    expect(unescapeOnce(html)).toBe('Slope > 5% & rising');
  });
});

describe('normalizeLinkUrl', () => {
  it('accepts web addresses, adds https, refuses anything else', () => {
    expect(normalizeLinkUrl('example.com/x')).toBe('https://example.com/x');
    expect(normalizeLinkUrl(' http://a.org ')).toBe('http://a.org');
    expect(normalizeLinkUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeLinkUrl('mailto:a@b.c')).toBeNull();
    expect(normalizeLinkUrl('a b')).toBeNull();
    expect(normalizeLinkUrl('')).toBeNull();
  });
});
