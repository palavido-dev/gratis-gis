// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  fieldPlaceholder,
  parseFieldTemplate,
  serializeFieldTemplate,
  withFormat,
  type FieldChipStyle,
  type FieldTemplatePart,
} from './field-template-chips';

const roundTrip = (s: string, style: FieldChipStyle = 'double') => serializeFieldTemplate(parseFieldTemplate(s, style));

describe('field template chips', () => {
  it('reads placeholders as chips and text as text', () => {
    expect(parseFieldTemplate('{{owner}} - Parcel {{ id | upper }}')).toEqual([
      { kind: 'field', name: 'owner', format: '', raw: '{{owner}}' },
      { kind: 'text', text: ' - Parcel ' },
      { kind: 'field', name: 'id', format: 'upper', raw: '{{ id | upper }}' },
    ]);
  });

  it('keeps a formatter argument', () => {
    const [p] = parseFieldTemplate('{{price | currency:EUR}}');
    expect(p).toMatchObject({ kind: 'field', name: 'price', format: 'currency:EUR' });
  });

  it('writes every saved template back exactly as it was', () => {
    const saved = [
      '',
      'plain text',
      '{{a}}',
      '{{ a }}{{b}}',
      '{{apn}}: {{situs}}',
      '{{name}} ({{pop | number}})',
      '{{price|currency:USD}}',
      '{{when | date : short }}',
      '{{',
      '}}',
      '{{a',
      '{{}}',
      '{{ | upper}}',
      '{{a | }}',
      '{{a b}}',
      '{ {a} }',
      '{{a}}}',
      '{{{a}}}',
      '{{a | x:{{b}}}}',
      'Owner: {{owner}} - unfinished {{',
      'emoji \u{1F600} {{caf\u00e9}} {{ok}}',
      '<b>{{a}}</b>\n{{b}}',
    ];
    for (const s of saved) expect(roundTrip(s)).toBe(s);
    for (const s of ['{a}', '{a} {b}', '{a', 'a}', '{}', '{{a}}', '{a b}', '{a-b}']) expect(roundTrip(s, 'single')).toBe(s);
  });

  it('round-trips any mix of braces, bars and spaces', () => {
    const pieces = ['{', '}', '{{', '}}', '|', ' ', 'a', ':', 'b9', '\n', '-', '.'];
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    for (let n = 0; n < 3000; n++) {
      let s = '';
      const len = next() % 14;
      for (let k = 0; k < len; k++) s += pieces[next() % pieces.length];
      expect(roundTrip(s)).toBe(s);
      expect(roundTrip(s, 'single')).toBe(s);
    }
  });

  it('leaves what it cannot read as text', () => {
    expect(parseFieldTemplate('{{a b}} {{')).toEqual([{ kind: 'text', text: '{{a b}} {{' }]);
    expect(parseFieldTemplate('{{}}')).toEqual([{ kind: 'text', text: '{{}}' }]);
  });

  it('reads the geocoder single-brace style', () => {
    expect(parseFieldTemplate('{owner_name} ({street_address})', 'single').map((p) => p.kind)).toEqual(['field', 'text', 'field', 'text']);
    expect(parseFieldTemplate('{{a}}', 'single').some((p) => p.kind === 'field')).toBe(true); // inner {a} inside literal braces
  });

  it('changes a formatter without touching the rest', () => {
    const [chip] = parseFieldTemplate('{{ price }}') as [Extract<FieldTemplatePart, { kind: 'field' }>];
    expect(withFormat(chip, 'number')).toMatchObject({ raw: '{{price | number}}', format: 'number' });
    expect(withFormat(chip, '')).toBe(chip);
    expect(fieldPlaceholder('x', 'date:short')).toBe('{{x | date:short}}');
    expect(fieldPlaceholder('x', '', 'single')).toBe('{x}');
  });

  it('stays fast on hostile text', () => {
    const t0 = Date.now();
    for (const s of ['{{'.repeat(100000), '{{a|'.repeat(50000), '{{ ' + ' '.repeat(200000), '{{a|b:' + 'x'.repeat(200000)]) {
      expect(roundTrip(s)).toBe(s);
    }
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});
