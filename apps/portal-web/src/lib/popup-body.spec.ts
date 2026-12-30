// SPDX-License-Identifier: AGPL-3.0-or-later
import { normalizeLinkUrl, parsePopupBody, serializePopupBody } from './popup-body';

const roundTrips = [
  '',
  'Just words',
  '{{owner}}',
  'Owner: {{owner}}<br>Parcel {{parcel_id | upper}}',
  '<strong>Notes</strong><br>{{notes}}',
  'See <a href="https://example.com/a?b=1&c=2">the record</a> for {{owner}}',
  '<strong>{{a}} and {{b}}</strong>',
  'a < b and 5 > 3 &amp; more',
  '{{unclosed and {single} braces',
  '<br><br>',
  '<strong>bold <a href="https://e.com">link</a> more</strong>',
  '<a href="https://e.com">see <strong>{{owner}}</strong></a>',
];
const advanced = [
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
