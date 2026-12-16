// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Strict XML reading and writing for the WMS, WMTS and WFS services.
 *
 * Why not admin/xml-walker.ts: that parser is tolerant on purpose (it
 * reads other people's capabilities documents), strips namespace
 * prefixes and groups children by name, which loses the order of
 * the operations in a WFS Transaction. Request bodies come from
 * anyone who can reach the endpoint, so this one is the opposite:
 * strict, ordered, namespace aware, and bounded.
 *
 * The bright line (docs: plan/ogc-services-design.md, section 14):
 *   - any DOCTYPE, ENTITY or other `<!` declaration is refused, so no
 *     entity can be defined or expanded;
 *   - a processing instruction is refused unless it is the XML
 *     declaration at the very start;
 *   - only the five predefined entities and numeric references decode;
 *     any other `&name;` is an error;
 *   - size, depth, node and attribute counts are capped.
 * Request GML is never handed to PostGIS; callers read the tree here.
 */

export interface OgcXmlNode {
  /** Namespace URI, or null for no namespace. */
  ns: string | null;
  /** Local name, prefix removed. */
  local: string;
  /** Attributes by local name. xmlns declarations are not listed. */
  attrs: Record<string, string>;
  /** Child elements in document order. */
  children: OgcXmlNode[];
  /** Concatenated character data directly inside this element. */
  text: string;
}

export class OgcXmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OgcXmlError';
  }
}

export interface OgcXmlLimits {
  maxBytes: number;
  maxDepth: number;
  maxNodes: number;
  maxAttrsPerElement: number;
}

export const OGC_XML_LIMITS: OgcXmlLimits = {
  maxBytes: 1_000_000,
  maxDepth: 32,
  maxNodes: 50_000,
  maxAttrsPerElement: 32,
};

/** Escape text or an attribute value for output. Characters that XML 1.0 cannot carry are dropped. */
export function escapeXml(value: string): string {
  let out = '';
  for (const ch of value) {
    const c = ch.codePointAt(0)!;
    if (c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || c >= 0x10000) {
      if (ch === '&') out += '&amp;';
      else if (ch === '<') out += '&lt;';
      else if (ch === '>') out += '&gt;';
      else if (ch === '"') out += '&quot;';
      else if (ch === "'") out += '&apos;';
      else out += ch;
    }
  }
  return out;
}

const XML_NS = 'http://www.w3.org/XML/1998/namespace';

function isNameStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 58 || c >= 0x80;
}
function isNameChar(c: number): boolean {
  return isNameStart(c) || (c >= 48 && c <= 57) || c === 45 || c === 46;
}

/** True when `s` is a valid XML NCName (what an element name needs). */
export function isNcName(s: string): boolean {
  if (s.length === 0) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 58) return false;
    if (i === 0 ? !isNameStart(c) : !isNameChar(c)) return false;
  }
  return true;
}

// Characters XML 1.0 allows. Anything else (NUL above all, which Postgres
// would later refuse) is rejected where it appears, not decoded around.
function hasInvalidXmlChar(s: string): boolean {
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    const ok = c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || (c >= 0x10000 && c <= 0x10ffff);
    if (!ok) return true;
  }
  return false;
}

interface RawElement {
  name: string;
  rawAttrs: Array<[string, string]>;
}

/** Parse a request document. Throws OgcXmlError on anything outside the rules above. */
export function parseOgcXml(input: string, limits: OgcXmlLimits = OGC_XML_LIMITS): OgcXmlNode {
  if (Buffer.byteLength(input, 'utf8') > limits.maxBytes) throw new OgcXmlError('Document too large');
  let src = input;
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  let pos = 0;
  let nodes = 0;

  const fail = (why: string): never => {
    throw new OgcXmlError(`${why} at offset ${pos}`);
  };
  const skipWs = (): void => {
    while (pos < src.length) {
      const c = src.charCodeAt(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) pos++;
      else break;
    }
  };
  const readName = (): string => {
    const start = pos;
    if (pos >= src.length || !isNameStart(src.charCodeAt(pos))) fail('Expected a name');
    pos++;
    while (pos < src.length && isNameChar(src.charCodeAt(pos))) pos++;
    return src.slice(start, pos);
  };

  const decode = (raw: string, inAttr: boolean): string => {
    if (hasInvalidXmlChar(raw)) fail('Character not allowed in XML');
    if (raw.indexOf('&') < 0) return raw;
    let out = '';
    let i = 0;
    while (i < raw.length) {
      const amp = raw.indexOf('&', i);
      if (amp < 0) {
        out += raw.slice(i);
        break;
      }
      out += raw.slice(i, amp);
      const semi = raw.indexOf(';', amp);
      if (semi < 0 || semi - amp > 12) fail('Unterminated entity reference');
      const ent = raw.slice(amp + 1, semi);
      if (ent === 'amp') out += '&';
      else if (ent === 'lt') out += '<';
      else if (ent === 'gt') out += '>';
      else if (ent === 'quot') out += '"';
      else if (ent === 'apos') out += "'";
      else if (/^#x[0-9A-Fa-f]{1,6}$/.test(ent) || /^#[0-9]{1,7}$/.test(ent)) {
        const cp = ent[1] === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
        const ok = cp === 9 || cp === 10 || cp === 13 || (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff);
        if (!ok) fail('Invalid character reference');
        out += String.fromCodePoint(cp);
      } else {
        fail(`Entity &${ent.slice(0, 20)}; is not allowed${inAttr ? ' in an attribute' : ''}`);
      }
      i = semi + 1;
    }
    return out;
  };

  // Prolog: only the XML declaration, comments and whitespace.
  const prolog = (): void => {
    for (;;) {
      skipWs();
      if (src.startsWith('<?', pos)) {
        if (pos !== 0 || !/^<\?xml[ \t\r\n]/.test(src.slice(0, 7))) fail('Processing instructions are not allowed');
        const end = src.indexOf('?>', pos);
        if (end < 0) fail('Unterminated XML declaration');
        pos = end + 2;
        continue;
      }
      if (src.startsWith('<!--', pos)) {
        const end = src.indexOf('-->', pos + 4);
        if (end < 0) fail('Unterminated comment');
        pos = end + 3;
        continue;
      }
      if (src.startsWith('<!', pos)) fail('DOCTYPE and entity declarations are not allowed');
      return;
    }
  };

  const parseElement = (scopes: Array<Map<string, string>>, depth: number): OgcXmlNode => {
    if (depth > limits.maxDepth) fail('Document nested too deeply');
    if (++nodes > limits.maxNodes) fail('Too many elements');
    if (src.charCodeAt(pos) !== 60) fail("Expected '<'");
    pos++;
    const el: RawElement = { name: readName(), rawAttrs: [] };
    let selfClosing = false;
    for (;;) {
      skipWs();
      if (pos >= src.length) fail('Unterminated start tag');
      const c = src.charCodeAt(pos);
      if (c === 62) {
        pos++;
        break;
      }
      if (c === 47) {
        if (src.charCodeAt(pos + 1) !== 62) fail("Expected '/>'");
        pos += 2;
        selfClosing = true;
        break;
      }
      if (el.rawAttrs.length >= limits.maxAttrsPerElement) fail('Too many attributes');
      const an = readName();
      skipWs();
      if (src.charCodeAt(pos) !== 61) fail("Expected '='");
      pos++;
      skipWs();
      const q = src.charCodeAt(pos);
      if (q !== 34 && q !== 39) fail('Expected a quoted attribute value');
      const close = src.indexOf(String.fromCharCode(q), pos + 1);
      if (close < 0) fail('Unterminated attribute value');
      const rawVal = src.slice(pos + 1, close);
      if (rawVal.indexOf('<') >= 0) fail("'<' is not allowed in an attribute value");
      pos = close + 1;
      if (el.rawAttrs.some(([n]) => n === an)) fail(`Duplicate attribute ${an}`);
      el.rawAttrs.push([an, decode(rawVal, true)]);
    }

    // Namespace scope for this element.
    const scope = new Map<string, string>();
    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
    const pending: Array<[string, string]> = [];
    for (const [n, v] of el.rawAttrs) {
      if (n === 'xmlns') scope.set('', v);
      else if (n.startsWith('xmlns:')) scope.set(n.slice(6), v);
      else pending.push([n, v]);
    }
    const all = [...scopes, scope];
    const resolve = (prefix: string, isAttr: boolean): string | null => {
      if (prefix === 'xml') return XML_NS;
      if (prefix === '' && isAttr) return null;
      for (let i = all.length - 1; i >= 0; i--) {
        const v = all[i]!.get(prefix);
        if (v !== undefined) return v === '' ? null : v;
      }
      if (prefix === '') return null;
      return fail(`Undeclared namespace prefix ${prefix}`);
    };
    const split = (qn: string): [string, string] => {
      const i = qn.indexOf(':');
      return i < 0 ? ['', qn] : [qn.slice(0, i), qn.slice(i + 1)];
    };
    const [prefix, local] = split(el.name);
    if (!local) fail('Empty element name');
    const node: OgcXmlNode = { ns: resolve(prefix, false), local, attrs, children: [], text: '' };
    for (const [n, v] of pending) {
      const [ap, al] = split(n);
      if (ap) resolve(ap, true);
      // Attributes are keyed by local name, so two that differ only by
      // namespace would silently overwrite each other. Refuse them.
      if (al in attrs) fail(`Attribute ${al} appears twice under different prefixes`);
      attrs[al] = v;
    }
    if (selfClosing) return node;

    let text = '';
    for (;;) {
      if (pos >= src.length) fail(`Unterminated element <${el.name}>`);
      if (src.charCodeAt(pos) !== 60) {
        const next = src.indexOf('<', pos);
        const end = next < 0 ? src.length : next;
        text += decode(src.slice(pos, end), false);
        pos = end;
        continue;
      }
      if (src.startsWith('</', pos)) {
        pos += 2;
        const endName = readName();
        if (endName !== el.name) fail(`Mismatched end tag </${endName}> for <${el.name}>`);
        skipWs();
        if (src.charCodeAt(pos) !== 62) fail("Expected '>'");
        pos++;
        node.text = text;
        return node;
      }
      if (src.startsWith('<!--', pos)) {
        const end = src.indexOf('-->', pos + 4);
        if (end < 0) fail('Unterminated comment');
        pos = end + 3;
        continue;
      }
      if (src.startsWith('<![CDATA[', pos)) {
        const end = src.indexOf(']]>', pos + 9);
        if (end < 0) fail('Unterminated CDATA');
        const cdata = src.slice(pos + 9, end);
        if (hasInvalidXmlChar(cdata)) fail('Character not allowed in XML');
        text += cdata;
        pos = end + 3;
        continue;
      }
      if (src.startsWith('<?', pos)) fail('Processing instructions are not allowed');
      if (src.startsWith('<!', pos)) fail('DOCTYPE and entity declarations are not allowed');
      node.children.push(parseElement(all, depth + 1));
    }
  };

  prolog();
  if (pos >= src.length) fail('Empty document');
  const root = parseElement([], 1);
  // Only whitespace and comments may follow the root.
  for (;;) {
    skipWs();
    if (pos >= src.length) break;
    if (src.startsWith('<!--', pos)) {
      const end = src.indexOf('-->', pos + 4);
      if (end < 0) fail('Unterminated comment');
      pos = end + 3;
      continue;
    }
    fail('Content after the root element');
  }
  return root;
}

/** Children with this local name (and namespace when given), in order. */
export function childrenNamed(node: OgcXmlNode, local: string, ns?: string): OgcXmlNode[] {
  return node.children.filter((c) => c.local === local && (ns === undefined || c.ns === ns));
}

/** The element's trimmed text. */
export function textOf(node: OgcXmlNode): string {
  return node.text.trim();
}
