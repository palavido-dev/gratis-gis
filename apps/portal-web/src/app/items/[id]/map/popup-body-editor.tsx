// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * The popup body editor: a text box with Bold, Line break, Link and Add field. Fields are chips, nobody types
 * a placeholder or a tag. A body the toolbar cannot make exactly (see lib/popup-body.ts) opens in Advanced
 * (HTML), the text box this editor replaced, so saving never rewrites what an owner wrote.
 *
 * Links go through the same safety rule as before: web addresses only (http or https), and the whole body is
 * sanitized again when it is shown.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { sanitizePopupHtml } from '@gratis-gis/shared-types';
import { FieldPicker } from '@/components/field-chip-input';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import { renderLabelTemplate } from '@/lib/label-template';
import { encodeBodyText, normalizeLinkUrl, parsePopupBody, type BodyInline, type BodyKid, type BodyNode } from '@/lib/popup-body';
import { fieldDisplayName } from '@/lib/use-field-labels';
import { TemplateInput } from './template-input';

interface Props {
  value: string;
  onChange: (next: string) => void;
  fields: string[];
  labels?: Readonly<Record<string, string>> | undefined;
  sampleProperties: Record<string, unknown> | null;
  placeholder?: string | undefined;
}

const btn =
  'h-7 rounded border border-border bg-surface-1 px-2 text-2xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50 aria-pressed:border-accent aria-pressed:bg-accent/10';

export function PopupBodyEditor({ value, onChange, fields, labels, sampleProperties, placeholder }: Props) {
  const t = useT();
  const parsed = useMemo(() => parsePopupBody(value), [value]);
  // Simple unless the saved body needs HTML the toolbar cannot make. The owner can also choose Advanced.
  const [advanced, setAdvanced] = useState(parsed === null);
  if (advanced) {
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <p className="text-2xs text-muted">{parsed === null ? t('popupBody.advancedNeeded') : t('popupBody.advancedOn')}</p>
          {parsed !== null ? (
            <button type="button" onClick={() => setAdvanced(false)} className={btn}>
              {t('popupBody.backToSimple')}
            </button>
          ) : null}
        </div>
        <TemplateInput
          value={value}
          onChange={onChange}
          fields={fields}
          labels={labels}
          sampleProperties={sampleProperties}
          {...(placeholder !== undefined ? { placeholder } : {})}
          multiline
          rows={6}
          previewAsHtml
          extraInserts={[{ label: t('mapPopupEditor.lineBreakInsert'), insert: '<br>' }]}
        />
      </div>
    );
  }
  return (
    <SimpleBody
      value={value}
      onChange={onChange}
      fields={fields}
      labels={labels}
      sampleProperties={sampleProperties}
      placeholder={placeholder}
      onAdvanced={() => setAdvanced(true)}
    />
  );
}

/* ---------- the simple editor ---------- */

function chipClass(): string {
  return 'mx-0.5 inline-flex cursor-default select-none items-center rounded-md border border-accent/40 bg-accent/10 px-1.5 py-px align-baseline text-xs font-medium text-ink-1';
}

/**
 * A line break is a small non-editable mark that also breaks the line. A real <br> at the end of an editable
 * box is something browsers add, move and delete on their own; this one they leave alone.
 */
function makeBreak(label: string): HTMLElement {
  const el = document.createElement('span');
  el.contentEditable = 'false';
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', label);
  el.dataset.br = '1';
  el.className = 'select-none text-muted/60';
  el.textContent = '\u21b5\n';
  return el;
}

/** A break at the very end needs something after it, or the empty last line does not show. Never stored. */
function endGuard(root: HTMLElement): void {
  const last = root.lastChild;
  if (last instanceof HTMLElement && last.dataset.br === '1') root.append(document.createTextNode('\u200b'));
}

/** Safari can make bold as a styled span instead of a bold tag. */
function isBoldSpan(n: HTMLElement): boolean {
  if (n.tagName !== 'SPAN') return false;
  const w = n.style.fontWeight;
  return w === 'bold' || w === 'bolder' || (/^\d+$/.test(w) && Number(w) >= 600);
}

function SimpleBody({
  value,
  onChange,
  fields,
  labels,
  sampleProperties,
  placeholder,
  onAdvanced,
}: Props & { onAdvanced: () => void }) {
  const t = useT();
  const locale = useLocale();
  const uid = useId();
  const breakLabel = t('popupBody.lineBreak');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const lastEmitted = useRef<string | null>(null);
  const savedRange = useRef<Range | null>(null);
  const labelsRef = useRef<Readonly<Record<string, string>>>(labels ?? {});
  labelsRef.current = labels ?? {};
  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;
  const history = useRef<{ list: string[]; at: number }>({ list: [value], at: 0 });
  const lastTypedAt = useRef(0);
  // While a link is being made, the browser's own input events must not each become an undo step.
  const linking = useRef(false);
  const [empty, setEmpty] = useState(value === '');
  const [picker, setPicker] = useState(false);
  const [bold, setBold] = useState(false);
  const [linkForm, setLinkForm] = useState<{ url: string; editing: boolean; bad: boolean } | null>(null);

  const chip = useCallback(
    (p: Extract<BodyInline, { k: 'field' }>): HTMLElement => {
      const el = document.createElement('span');
      el.contentEditable = 'false';
      el.dataset.raw = p.raw;
      el.dataset.name = p.name;
      el.className = chipClass();
      const shown = fieldDisplayName(p.name, labelsRef.current, fieldsRef.current);
      el.textContent = p.format ? `${shown} \u00b7 ${p.format.split(':')[0]}` : shown;
      el.title = p.name;
      return el;
    },
    [],
  );

  const kidNode = useCallback(
    (n: BodyKid): Node => {
      if (n.k === 'text') return document.createTextNode(n.text);
      if (n.k === 'field') return chip(n);
      const el = document.createElement(n.k === 'bold' ? 'strong' : 'a');
      if (n.k === 'link') el.setAttribute('href', n.href);
      n.kids.forEach((k) => el.append(kidNode(k)));
      return el;
    },
    [chip],
  );

  const render = useCallback(
    (text: string) => {
      const root = rootRef.current;
      if (!root) return;
      root.replaceChildren();
      const nodes: BodyNode[] = parsePopupBody(text) ?? [];
      for (const n of nodes) root.append(n.k === 'br' ? makeBreak(breakLabel) : kidNode(n));
      endGuard(root);
      setEmpty(text === '');
    },
    [kidNode, breakLabel],
  );

  /** The stored text, read back from the elements at any depth. Chips come from data-raw only. */
  const read = useCallback((): string => {
    const root = rootRef.current;
    if (!root) return '';
    let out = '';
    // The tags open right now, outermost first. A line break closes them all and opens them again after it,
    // so a break is never stored inside a tag.
    const open: string[] = [];
    const closeTag = (t: string): string => (t.startsWith('<strong') ? '</strong>' : '</a>');
    const walk = (node: Node): void => {
      node.childNodes.forEach((n) => {
        if (n.nodeType === Node.TEXT_NODE) {
          out += encodeBodyText((n.textContent ?? '').replace(/\u00a0/g, ' ').replace(/[\u200b\r\n]+/g, (m) => (m.includes('\u200b') ? '' : ' ')));
        } else if (n instanceof HTMLElement) {
          if (n.dataset.raw !== undefined) out += n.dataset.raw;
          else if (n.dataset.br === '1' || n.tagName === 'BR') {
            for (let i = open.length - 1; i >= 0; i--) out += closeTag(open[i]!);
            out += '<br>';
            open.forEach((t) => (out += t));
          } else if (n.tagName === 'STRONG' || n.tagName === 'B' || isBoldSpan(n)) {
            if (open.some((t) => t.startsWith('<strong'))) walk(n);
            else {
              open.push('<strong>');
              out += '<strong>';
              walk(n);
              out += '</strong>';
              open.pop();
            }
          } else if (n.tagName === 'A') {
            const href = normalizeLinkUrl(n.getAttribute('href') ?? '');
            if (!href || open.some((t) => t.startsWith('<a '))) walk(n);
            else {
              const tag = `<a href="${href}">`;
              open.push(tag);
              out += tag;
              walk(n);
              out += '</a>';
              open.pop();
            }
          } else {
            if (/^(DIV|P)$/.test(n.tagName) && out !== '' && !out.endsWith('<br>')) {
              for (let i = open.length - 1; i >= 0; i--) out += closeTag(open[i]!);
              out += '<br>';
              open.forEach((t) => (out += t));
            }
            walk(n);
          }
        }
      });
    };
    walk(root);
    // Empty elements the browser leaves behind after deleting their text must not become empty tags.
    let prev = '';
    while (prev !== out) {
      prev = out;
      out = out.replace(/<strong><\/strong>/g, '').replace(/<a href="[^"]*"><\/a>/g, '');
    }
    return out;
  }, []);

  const emit = useCallback(
    (push = true, typing = false) => {
      const text = read();
      setEmpty(text === '' && (rootRef.current?.textContent ?? '') === '');
      if (text === lastEmitted.current) return;
      lastEmitted.current = text;
      if (push) {
        const h = history.current;
        const now = Date.now();
        const merge = typing && now - lastTypedAt.current < 1000 && h.at === h.list.length - 1 && h.at > 0;
        lastTypedAt.current = typing ? now : 0;
        h.list = h.list.slice(0, h.at + 1);
        // A run of typing is one undo step, so undo goes back by a burst, not a letter.
        if (merge) h.list[h.at] = text;
        else {
          h.list.push(text);
          if (h.list.length > 100) h.list.shift();
          h.at = h.list.length - 1;
        }
      }
      onChange(text);
    },
    [onChange, read],
  );

  // Draw the box from the saved text, and again only when the text changed from outside (not from our own typing).
  useEffect(() => {
    if (value === lastEmitted.current) return;
    lastEmitted.current = value;
    render(value);
  }, [value, render]);
  // Labels arrive after the schema loads: repaint the chips.
  const labelsKey = JSON.stringify(labels ?? {}) + '|' + fields.join(',');
  useEffect(() => {
    rootRef.current?.querySelectorAll<HTMLElement>('[data-raw]').forEach((el) => {
      const shown = fieldDisplayName(el.dataset.name ?? '', labelsRef.current, fieldsRef.current);
      const fmt = parsePopupBody(el.dataset.raw ?? '')?.[0];
      el.textContent = fmt && fmt.k === 'field' && fmt.format ? `${shown} \u00b7 ${fmt.format.split(':')[0]}` : shown;
    });
  }, [labelsKey]);

  // The browser's own beforeinput: no browser formatting shortcuts (our toolbar makes bold), no browser undo.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onBefore = (e: InputEvent) => {
      const type = e.inputType ?? '';
      if (type === 'formatBold') return; // Ctrl+B is the Bold button
      if (type.startsWith('format')) e.preventDefault();
      else if (type === 'historyUndo') {
        e.preventDefault();
        undo();
      } else if (type === 'historyRedo') {
        e.preventDefault();
        redo();
      } else if (type === 'insertParagraph' || type === 'insertLineBreak') {
        e.preventDefault();
        insertBreak();
      } else if (type === 'insertFromDrop') e.preventDefault();
    };
    root.addEventListener('beforeinput', onBefore);
    return () => root.removeEventListener('beforeinput', onBefore);
  }, []);

  function restore(text: string) {
    lastEmitted.current = text;
    render(text);
    onChange(text);
  }
  function undo() {
    const h = history.current;
    if (h.at > 0) {
      h.at--;
      restore(h.list[h.at]!);
    }
  }
  function redo() {
    const h = history.current;
    if (h.at < h.list.length - 1) {
      h.at++;
      restore(h.list[h.at]!);
    }
  }

  function selectionInside(): Range | null {
    const root = rootRef.current;
    const sel = window.getSelection();
    if (!root || !sel || sel.rangeCount === 0) return null;
    const r = sel.getRangeAt(0);
    return root.contains(r.startContainer) && root.contains(r.endContainer) ? r : null;
  }
  function saveRange() {
    const r = selectionInside();
    if (r) savedRange.current = r.cloneRange();
  }
  function restoreRange(): Range | null {
    const root = rootRef.current;
    const sel = window.getSelection();
    if (!root || !sel) return null;
    // The live selection wins: the saved one lags a keystroke behind (selectionchange is asynchronous).
    // Read it before focusing, which can move it.
    const live = selectionInside();
    if (live) savedRange.current = live.cloneRange();
    root.focus();
    const r = savedRange.current;
    if (r && root.contains(r.startContainer)) {
      sel.removeAllRanges();
      sel.addRange(r);
      return r;
    }
    const end = document.createRange();
    end.selectNodeContents(root);
    end.collapse(false);
    sel.removeAllRanges();
    sel.addRange(end);
    return end;
  }
  function insertNode(node: Node) {
    const r = restoreRange();
    if (!r) return;
    r.deleteContents();
    r.insertNode(node);
    r.setStartAfter(node);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    savedRange.current = r.cloneRange();
  }
  function insertBreak() {
    const root = rootRef.current;
    insertNode(makeBreak(breakLabel));
    if (root) endGuard(root);
    emit();
  }
  function insertField(name: string) {
    const part = parsePopupBody(`{{${name}}}`)?.[0];
    if (!part || part.k !== 'field') return;
    insertNode(chip(part));
    emit();
  }
  function toggleBold() {
    restoreRange();
    document.execCommand('bold');
    emit();
    refreshState();
  }
  function refreshState() {
    const r = selectionInside();
    if (!r) return;
    setBold(document.queryCommandState('bold'));
  }
  function currentLink(): HTMLAnchorElement | null {
    const r = selectionInside() ?? savedRange.current;
    let n: Node | null = r ? r.startContainer : null;
    const root = rootRef.current;
    while (n && n !== root) {
      if (n instanceof HTMLAnchorElement) return n;
      n = n.parentNode;
    }
    return null;
  }
  function openLink() {
    saveRange();
    const a = currentLink();
    setLinkForm({ url: a?.getAttribute('href') ?? '', editing: !!a, bad: false });
  }
  function applyLink() {
    if (!linkForm) return;
    const normalized = normalizeLinkUrl(linkForm.url);
    // Only a web address is ever written to an href, checked again right here.
    const url = normalized !== null && /^https?:\/\//i.test(normalized) ? normalized : null;
    if (!url) {
      setLinkForm({ ...linkForm, bad: true });
      return;
    }
    const a = currentLink();
    const r = restoreRange();
    const sel = window.getSelection();
    if (a) {
      // Edit: select the whole link text, then the browser rewrites that link's address.
      const all = document.createRange();
      all.selectNodeContents(a);
      sel?.removeAllRanges();
      sel?.addRange(all);
    } else if (r && r.collapsed) {
      // Nothing selected: add the address as the link text, select it, then link it.
      const text = document.createTextNode(url);
      insertNode(text);
      const all = document.createRange();
      all.selectNodeContents(text);
      sel?.removeAllRanges();
      sel?.addRange(all);
    }
    // Chips inside the selection: the browser links the words around a chip and skips the chip itself.
    const root = rootRef.current;
    const chips =
      root && !a && r && !r.collapsed
        ? Array.from(root.querySelectorAll<HTMLElement>('span[data-name]')).filter((c) => r.intersectsNode(c))
        : [];
    linking.current = true;
    try {
      document.execCommand('createLink', false, url);
      if (root) for (const c of chips) linkChip(c, root, url);
    } finally {
      linking.current = false;
    }
    setLinkForm(null);
    emit();
  }
  /** Put a chip inside the link beside it (joining two links around it), or in a link of its own. */
  function linkChip(chip: HTMLElement, root: HTMLElement, url: string) {
    if (chip.closest('a')) return;
    const beside = (n: Node | null, step: 'previousSibling' | 'nextSibling'): HTMLAnchorElement | null => {
      let cur = n;
      while (cur && cur.nodeType === Node.TEXT_NODE && (cur.textContent ?? '') === '') cur = cur[step];
      return cur instanceof HTMLAnchorElement ? cur : null;
    };
    const prev = beside(chip.previousSibling, 'previousSibling');
    const next = beside(chip.nextSibling, 'nextSibling');
    const href = (prev ?? next)?.getAttribute('href');
    if (!root.contains(chip)) return;
    if (!prev && !next) {
      // Only the chip was selected, and the browser will not link it. Let it make a link on a stand-in text, then
      // move the chip into that link (so the address is still only ever written by the browser).
      const stand = document.createTextNode(url);
      chip.before(stand);
      const one = document.createRange();
      one.selectNodeContents(stand);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(one);
      document.execCommand('createLink', false, url);
      const made = stand.parentElement?.closest('a');
      if (made && root.contains(made)) {
        made.replaceChildren(chip);
      } else {
        stand.remove();
      }
      return;
    }
    if (prev && next && next.getAttribute('href') === href) {
      prev.append(chip, ...Array.from(next.childNodes));
      next.remove();
    } else if (prev) {
      prev.append(chip);
    } else if (next) {
      next.prepend(chip);
    }
  }
  function removeLink() {
    restoreRange();
    const a = currentLink();
    if (a) {
      const sel = window.getSelection();
      const r = document.createRange();
      r.selectNodeContents(a);
      sel?.removeAllRanges();
      sel?.addRange(r);
    }
    document.execCommand('unlink');
    setLinkForm(null);
    emit();
  }

  useEffect(() => {
    const onSel = () => {
      if (selectionInside()) {
        saveRange();
        refreshState();
      }
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, []);

  const preview = useMemo(() => {
    if (!sampleProperties || !value.trim()) return null;
    return sanitizePopupHtml(renderLabelTemplate(value, sampleProperties, { locale, escape: true }));
  }, [value, sampleProperties, locale]);

  const noMouseFocus = (e: React.MouseEvent) => e.preventDefault();

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('popupBody.toolbar')}>
        <button type="button" aria-pressed={bold} onMouseDown={noMouseFocus} onClick={toggleBold} className={`${btn} font-bold`}>
          {t('popupBody.bold')}
        </button>
        <button type="button" onMouseDown={noMouseFocus} onClick={insertBreak} className={btn}>
          {t('popupBody.lineBreak')}
        </button>
        <button type="button" onMouseDown={noMouseFocus} onClick={openLink} className={btn} aria-expanded={linkForm !== null}>
          {t('popupBody.link')}
        </button>
        <div className="relative">
          <button
            type="button"
            onMouseDown={noMouseFocus}
            onClick={() => {
              saveRange();
              setPicker((p) => !p);
            }}
            aria-haspopup="listbox"
            aria-expanded={picker}
            aria-controls={`${uid}-picker`}
            className={btn}
          >
            {t('fieldChips.addField')}
          </button>
          {picker ? (
            <FieldPicker
              id={`${uid}-picker`}
              fields={fields}
              labels={labels}
              className="absolute left-0 top-8 z-30 w-60"
              onPick={(f) => {
                setPicker(false);
                insertField(f);
              }}
              onClose={() => {
                setPicker(false);
                rootRef.current?.focus();
              }}
            />
          ) : null}
        </div>
        <button type="button" onClick={onAdvanced} className={`${btn} ml-auto`}>
          {t('popupBody.advanced')}
        </button>
      </div>

      {linkForm ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded border border-border bg-surface-0 p-1.5">
          <input
            autoFocus
            value={linkForm.url}
            onChange={(e) => setLinkForm({ ...linkForm, url: e.target.value, bad: false })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                applyLink();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setLinkForm(null);
                rootRef.current?.focus();
              }
            }}
            placeholder={t('popupBody.linkUrl')}
            aria-label={t('popupBody.linkUrl')}
            aria-invalid={linkForm.bad}
            className="h-7 min-w-40 flex-1 rounded border border-border bg-surface-1 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
          />
          <button type="button" onClick={applyLink} className={btn}>
            {t('popupBody.linkApply')}
          </button>
          {linkForm.editing ? (
            <button type="button" onClick={removeLink} className={btn}>
              {t('popupBody.linkRemove')}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              setLinkForm(null);
              rootRef.current?.focus();
            }}
            className={btn}
          >
            {t('popupBody.linkCancel')}
          </button>
          {linkForm.bad ? <p className="basis-full text-2xs text-danger">{t('popupBody.linkBad')}</p> : null}
        </div>
      ) : null}

      <div className="relative">
        <div
          ref={rootRef}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label={t('popupBody.label')}
          spellCheck
          onInput={() => {
            if (!linking.current) emit(true, true);
          }}
          onFocus={() => document.execCommand('styleWithCSS', false, 'false')}
          onBlur={() => emit(false)}
          onKeyDown={(e) => {
            const mod = e.ctrlKey || e.metaKey;
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              insertBreak();
              return;
            }
            if (mod && !e.shiftKey && e.key.toLowerCase() === 'b') {
              e.preventDefault();
              toggleBold();
              return;
            }
            if (mod && !e.shiftKey && e.key.toLowerCase() === 'z') {
              e.preventDefault();
              undo();
            } else if (mod && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) {
              e.preventDefault();
              redo();
            } else if (mod && e.key.toLowerCase() === 'k') {
              e.preventDefault();
              openLink();
            }
          }}
          onPaste={(e) => {
            e.preventDefault();
            const text = e.clipboardData.getData('text/plain');
            const lines = text.replace(/\r\n?/g, '\n').split('\n');
            lines.forEach((line, i) => {
              if (i > 0) insertNode(makeBreak(breakLabel));
              if (line) insertNode(document.createTextNode(line));
            });
            if (rootRef.current) endGuard(rootRef.current);
            emit();
          }}
          onDrop={(e) => e.preventDefault()}
          className="min-h-24 w-full whitespace-pre-wrap break-words rounded border border-border bg-surface-1 px-2 py-1.5 text-[13px] font-medium leading-[1.4] focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30 [&_a]:text-accent [&_a]:underline [&_strong]:font-bold"
        />
        {empty && placeholder ? (
          <span aria-hidden className="pointer-events-none absolute left-2 right-2 top-1.5 truncate text-sm leading-6 text-muted">
            {placeholder}
          </span>
        ) : null}
      </div>

      {preview !== null ? (
        <div>
          <p className="mb-1 text-2xs uppercase tracking-wide text-muted">{t('popupBody.preview')}</p>
          <div
            className="gg-popup rounded border border-dashed border-border bg-surface-1 p-2 text-xs"
            /* eslint-disable-next-line react/no-danger */
            /* nosemgrep: typescript.react.security.audit.react-dangerouslysetinnerhtml.react-dangerouslysetinnerhtml -- went through sanitizePopupHtml above */
            dangerouslySetInnerHTML={{ __html: preview }}
          />
        </div>
      ) : null}
    </div>
  );
}
