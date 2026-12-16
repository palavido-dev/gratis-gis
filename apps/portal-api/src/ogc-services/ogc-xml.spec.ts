// SPDX-License-Identifier: AGPL-3.0-or-later
import { childrenNamed, escapeXml, isNcName, OgcXmlError, parseOgcXml, textOf } from './ogc-xml.js';

const WFS = 'http://www.opengis.net/wfs/2.0';

describe('parseOgcXml', () => {
  it('keeps document order and resolves namespaces', () => {
    const root = parseOgcXml(
      `<?xml version="1.0"?><wfs:Transaction xmlns:wfs="${WFS}" service="WFS"><wfs:Delete a="1"/><wfs:Insert/><wfs:Delete a="2"/></wfs:Transaction>`,
    );
    expect(root.ns).toBe(WFS);
    expect(root.local).toBe('Transaction');
    expect(root.attrs['service']).toBe('WFS');
    expect(root.children.map((c) => c.local + (c.attrs['a'] ?? ''))).toEqual(['Delete1', 'Insert', 'Delete2']);
    expect(childrenNamed(root, 'Delete')).toHaveLength(2);
  });

  it('honours a default namespace and decodes predefined entities', () => {
    const root = parseOgcXml(`<a xmlns="urn:x"><b>1 &lt; 2 &amp; &#x41;&#66;<![CDATA[<raw>]]></b></a>`);
    expect(root.children[0]!.ns).toBe('urn:x');
    expect(textOf(root.children[0]!)).toBe('1 < 2 & AB<raw>');
  });

  it.each([
    ['a DOCTYPE', '<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>'],
    ['an ENTITY declaration after the root start', '<a><!ENTITY x "y"></a>'],
    ['a processing instruction', '<a><?php echo 1 ?></a>'],
    ['a processing instruction not at the start', ' <?xml version="1.0"?><a/>'],
    ['a stylesheet instruction', '<?xml-stylesheet href="x"?><a/>'],
    ['an undefined entity', '<a>&xxe;</a>'],
    ['an entity in an attribute', '<a b="&xxe;"/>'],
    ['an undeclared prefix', '<p:a/>'],
    ['a mismatched end tag', '<a></b>'],
    ['content after the root', '<a/><b/>'],
    ['a duplicate attribute', '<a b="1" b="2"/>'],
    ['a control character reference', '<a>&#0;</a>'],
    ['a NUL in text', '<a>x\u0000y</a>'],
    ['a NUL in CDATA', '<a><![CDATA[x\u0000]]></a>'],
    ['a control character in an attribute', '<a b="\u0001"/>'],
    ['a lone surrogate', '<a>\ud800</a>'],
    ['same-named attributes under different prefixes', '<a xmlns:p="urn:p" xmlns:q="urn:q" p:id="1" q:id="2"/>'],
  ])('refuses %s', (_n, xml) => {
    expect(() => parseOgcXml(xml)).toThrow(OgcXmlError);
  });

  it('enforces size, depth, node and attribute limits', () => {
    const limits = { maxBytes: 100, maxDepth: 3, maxNodes: 5, maxAttrsPerElement: 2 };
    expect(() => parseOgcXml('<a>' + 'x'.repeat(200) + '</a>', limits)).toThrow(/too large/);
    expect(() => parseOgcXml('<a><b><c><d/></c></b></a>', limits)).toThrow(/deeply/);
    expect(() => parseOgcXml('<a><b/><b/><b/><b/><b/></a>', limits)).toThrow(/Too many elements/);
    expect(() => parseOgcXml('<a x="1" y="2" z="3"/>', limits)).toThrow(/Too many attributes/);
  });

  it('does not let an element named __proto__ touch the attribute map', () => {
    const root = parseOgcXml('<a __proto__="x" constructor="y"/>');
    expect(root.attrs['__proto__']).toBe('x');
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });
});

describe('escapeXml and isNcName', () => {
  it('escapes markup and drops characters XML cannot carry', () => {
    expect(escapeXml(`<a b="c">&'\u0000\u0008ok`)).toBe('&lt;a b=&quot;c&quot;&gt;&amp;&apos;ok');
  });
  it('accepts names an element can have', () => {
    expect(isNcName('Lab12cd-3__roads')).toBe(true);
    expect(isNcName('1abc')).toBe(false);
    expect(isNcName('a:b')).toBe(false);
    expect(isNcName('')).toBe(false);
    expect(isNcName('a b')).toBe(false);
  });
});
