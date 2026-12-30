// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The popup body as the simple editor sees it.
 *
 * A body is stored as text: plain words, `{{field}}` placeholders and a little HTML. The simple editor can
 * make exactly four things: a field, a line break (`<br>`), bold (`<strong>...</strong>`) and a link
 * (`<a href="https://...">...</a>`). Anything else (a list, a heading, a newline in the text, a link that is
 * not http or https, tags nested in a way the toolbar cannot make) belongs to the Advanced (HTML) editor.
 *
 * One hard rule, so opening a saved body never changes it:
 *
 *   parsePopupBody(text) is null unless serializePopupBody(parsePopupBody(text)) === text, byte for byte.
 *
 * Parsing is one linear scan.
 */
import { safeHttpHref } from '@gratis-gis/shared-types';
import { parseFieldTemplate } from './field-template-chips';

export type BodyInline =
  | { k: 'text'; text: string }
  | { k: 'field'; raw: string; name: string; format: string };

/** Bold or a link around inline pieces. One may sit inside the other, never inside itself, and neither holds a break. */
export type BodyKid =
  | BodyInline
  | { k: 'bold'; kids: BodyKid[] }
  | { k: 'link'; href: string; kids: BodyKid[] };

export type BodyNode = BodyKid | { k: 'br' };

/** A `<` that starts something tag-like. Such a `<` the simple editor cannot represent is a reason for Advanced. */
const TAGLIKE = /^<[A-Za-z/!?]/;

/**
 * The few entities the sanitizer decodes in text. A bare `&` is ordinary text and stays as it is on disk. Only a typed
 * `&` that would read as one of these entities, and a typed `<`, are stored escaped (`&amp;`, `&lt;`); a typed `>` is
 * stored as is. A body that already holds a real entity (`&amp;`, `&gt;`) does not round trip, so it opens in Advanced.
 */
const ENTITY = /&(?:amp|lt|gt|quot|#39);/g;
const ENTITY_START = /&(?=(?:amp|lt|gt|quot|#39);)/g;
const DECODED: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
export const decodeBodyText = (s: string): string => s.replace(ENTITY, (m) => DECODED[m]!);
export const encodeBodyText = (s: string): string => s.replace(ENTITY_START, '&amp;').replace(/</g, '&lt;');

function inlinesOf(text: string): BodyInline[] {
  return parseFieldTemplate(text, 'double').map((p) =>
    p.kind === 'text' ? { k: 'text', text: decodeBodyText(p.text) } : { k: 'field', raw: p.raw, name: p.name, format: p.format },
  );
}

function pushText(into: BodyKid[], text: string): void {
  if (text === '') return;
  for (const part of inlinesOf(text)) {
    const last = into[into.length - 1];
    if (part.k === 'text' && last && last.k === 'text') last.text += part.text;
    else into.push(part);
  }
}

interface Open {
  kind: 'bold' | 'link';
  href: string;
  kids: BodyKid[];
}

/** The body as nodes, or null when the simple editor cannot hold it exactly. */
export function parsePopupBody(text: string): BodyNode[] | null {
  if (/[\r\n\u00a0\u200b]/.test(text)) return null;
  const out: BodyNode[] = [];
  const stack: Open[] = [];
  let i = 0;
  let run = '';
  const target = (): BodyKid[] => (stack.length ? stack[stack.length - 1]!.kids : (out as BodyKid[]));
  const flush = (): void => {
    pushText(target(), run);
    run = '';
  };
  const close = (kind: 'bold' | 'link'): boolean => {
    flush();
    const top = stack[stack.length - 1];
    if (!top || top.kind !== kind || top.kids.length === 0) return false;
    stack.pop();
    target().push(kind === 'bold' ? { k: 'bold', kids: top.kids } : { k: 'link', href: top.href, kids: top.kids });
    return true;
  };
  while (i < text.length) {
    const c = text[i]!;
    if (c !== '<') {
      run += c;
      i++;
      continue;
    }
    const rest = text.slice(i, i + 12);
    if (rest.startsWith('<br>')) {
      if (stack.length) return null;
      flush();
      out.push({ k: 'br' });
      i += 4;
    } else if (rest.startsWith('<strong>')) {
      if (stack.some((o) => o.kind === 'bold')) return null;
      flush();
      stack.push({ kind: 'bold', href: '', kids: [] });
      i += 8;
    } else if (rest.startsWith('</strong>')) {
      if (!close('bold')) return null;
      i += 9;
    } else if (rest.startsWith('<a href="')) {
      if (stack.some((o) => o.kind === 'link')) return null;
      const end = text.indexOf('">', i);
      if (end < 0) return null;
      const href = text.slice(i + 9, end);
      if (!/^[^"<>\s]+$/.test(href) || safeHttpHref(href) === null) return null;
      flush();
      stack.push({ kind: 'link', href, kids: [] });
      i = end + 2;
    } else if (rest.startsWith('</a>')) {
      if (!close('link')) return null;
      i += 4;
    } else if (TAGLIKE.test(rest)) {
      return null;
    } else {
      run += c;
      i++;
    }
  }
  if (stack.length) return null;
  flush();
  return serializePopupBody(out) === text ? out : null;
}

function kidText(n: BodyKid): string {
  if (n.k === 'text') return encodeBodyText(n.text);
  if (n.k === 'field') return n.raw;
  const inner = n.kids.map(kidText).join('');
  return n.k === 'bold' ? `<strong>${inner}</strong>` : `<a href="${n.href}">${inner}</a>`;
}

export function serializePopupBody(nodes: readonly BodyNode[]): string {
  return nodes.map((n) => (n.k === 'br' ? '<br>' : kidText(n))).join('');
}

/** What a typed web address should be stored as: http or https only, with https added when no scheme was typed. */
export function normalizeLinkUrl(typed: string): string | null {
  const t = typed.trim();
  if (t === '') return null;
  const withScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(t) ? t : `https://${t}`;
  if (!/^[^"<>\s]+$/.test(withScheme)) return null;
  return safeHttpHref(withScheme) === null ? null : withScheme;
}
