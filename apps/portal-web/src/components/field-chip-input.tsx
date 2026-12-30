// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * A text box where fields are chips.
 *
 * The author types plain text and adds fields from a searchable picker; each field shows as a chip
 * (its name, plus the formatter when there is one). Clicking a chip opens a small menu to change its
 * format or remove it. Nobody types or sees a `{{field}}` placeholder.
 *
 * The stored value is still the same text as before (`{{owner}} - {{id | upper}}`, or `{owner}` with
 * `style="single"`), and `lib/field-template-chips` guarantees that a saved template reads back exactly
 * as it was written, including any text the chips cannot show.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  FIELD_FORMATS,
  fieldPlaceholder,
  parseFieldTemplate,
  type FieldChipStyle,
  type FieldTemplatePart,
} from '@/lib/field-template-chips';
import { fieldDisplayName } from '@/lib/use-field-labels';
import { useT } from '@/lib/i18n/locale-context';

interface Props {
  value: string;
  onChange: (next: string) => void;
  /** Fields the picker offers. */
  fields: string[];
  /** Friendly names by field name. A chip and the field list show the friendly name; the stored text is unchanged. */
  labels?: Readonly<Record<string, string>> | undefined;
  /** `double` is `{{field}}` (popups, labels, search); `single` is `{field}` (geocoder). */
  style?: FieldChipStyle | undefined;
  /**
   * The formats a chip's menu offers: true for all, false for none, or the list of the ones this place
   * can really apply (a map label can only do upper, lower and number). Default: all for the double
   * style, none for the single.
   */
  formats?: boolean | readonly string[] | undefined;
  /** Allow line breaks (Enter inserts one). The map label text keeps its lines. */
  multiline?: boolean | undefined;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  /** Accessible name for the text box. */
  ariaLabel?: string | undefined;
  id?: string | undefined;
}

type FieldPart = Extract<FieldTemplatePart, { kind: 'field' }>;

function chipText(p: FieldPart): string {
  return p.format ? `${p.name} \u00b7 ${p.format.split(':')[0]}` : p.name;
}

/** Whether a field name survives being written as a placeholder and read back (spaces and symbols do not). */
export function fieldNameUsable(name: string, style: FieldChipStyle): boolean {
  const parts = parseFieldTemplate(fieldPlaceholder(name, '', style), style);
  return parts.length === 1 && parts[0]!.kind === 'field' && (parts[0] as FieldPart).name === name;
}

/**
 * The text box's content, read back from its elements at any depth: a browser may wrap typed text in
 * spans, bold tags or blocks, and none of it may be lost. Chips are read from `data-raw` only.
 */
function readValue(root: HTMLElement, multiline: boolean): string {
  let out = '';
  const walk = (node: Node): void => {
    node.childNodes.forEach((n) => {
      if (n.nodeType === Node.TEXT_NODE) {
        const text = (n.textContent ?? '').replace(/\u00a0/g, ' ');
        out += multiline ? text.replace(/\r\n?/g, '\n') : text.replace(/[\r\n]+/g, ' ');
      } else if (n instanceof HTMLElement) {
        if (n.dataset.raw !== undefined) {
          out += n.dataset.raw;
          return;
        }
        if (n.tagName === 'BR') {
          // The browser keeps one spare <br> at the very end; it is not a line break.
          if (multiline && !(n.parentNode === root && n === root.lastChild)) out += '\n';
          return;
        }
        if (multiline && /^(DIV|P)$/.test(n.tagName) && out !== '' && !out.endsWith('\n')) out += '\n';
        walk(n);
      }
    });
  };
  walk(root);
  return out;
}

function chipOf(n: Node | null | undefined): HTMLElement | null {
  return n instanceof HTMLElement && n.dataset.raw !== undefined ? n : null;
}

/** The chip right before the caret, else right after it. */
function chipNextToCaret(root: HTMLElement): HTMLElement | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const r = sel.getRangeAt(0);
  if (!root.contains(r.startContainer)) return null;
  const c = r.startContainer;
  const o = r.startOffset;
  if (c === root) return chipOf(root.childNodes[o - 1]) ?? chipOf(root.childNodes[o]);
  if (c.nodeType === Node.TEXT_NODE) {
    if (o === 0) return chipOf(c.previousSibling);
    if (o === (c.textContent?.length ?? 0)) return chipOf(c.nextSibling);
  }
  return null;
}

const HISTORY_MAX = 100;
const TYPING_MERGE_MS = 1000;

export function FieldChipInput({ value, onChange, fields, labels, style = 'double', formats, multiline = false, placeholder, disabled, ariaLabel, id }: Props) {
  const t = useT();
  const uid = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const lastEmitted = useRef<string | null>(null);
  const savedRange = useRef<Range | null>(null);
  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;
  const labelsRef = useRef<Readonly<Record<string, string>>>(labels ?? {});
  labelsRef.current = labels ?? {};
  // Our own undo: the browser's history cannot see chips added or text pasted by script.
  const history = useRef<{ list: string[]; at: number; typedAt: number }>({ list: [value], at: 0, typedAt: 0 });
  const [empty, setEmpty] = useState(value === '');
  const [picker, setPicker] = useState(false);
  const [menu, setMenu] = useState<{ el: HTMLElement; x: number; y: number } | null>(null);

  const allowedFormats: string[] = useMemo(() => {
    const all = FIELD_FORMATS.map((f) => f.value);
    const want = formats ?? style === 'double';
    if (want === false) return [];
    if (want === true) return all;
    return ['', ...want.filter((f) => f !== '')];
  }, [formats, style]);

  const isMissing = (name: string): boolean => fieldsRef.current.length > 0 && !fieldsRef.current.includes(name);

  const paintChip = useCallback(
    (el: HTMLElement) => {
      const name = el.dataset.name ?? '';
      const format = el.dataset.format ?? '';
      const missing = fieldsRef.current.length > 0 && !fieldsRef.current.includes(name);
      const formatLabel = FIELD_FORMATS.find((f) => f.value === format);
      const shown = fieldDisplayName(name, labelsRef.current, fieldsRef.current);
      const spoken = format ? t('fieldChips.chipAriaFormat', { name: shown, format: formatLabel ? t(formatLabel.labelKey) : format }) : t('fieldChips.chipAria', { name: shown });
      el.setAttribute('aria-label', missing ? `${spoken}, ${t('fieldChips.missing')}` : spoken);
      el.title = missing ? t('fieldChips.missingHint', { name }) : labelsRef.current[name] ? `${labelsRef.current[name]} (${name})` : t('fieldChips.chipHint', { name });
      el.className = `mx-0.5 inline-flex cursor-pointer select-none items-center gap-1 rounded-md border px-1.5 py-px align-baseline text-xs font-medium text-ink-1 ${
        missing ? 'border-warn bg-warn/10 line-through decoration-warn' : 'border-accent/40 bg-accent/10'
      }`;
      const label = el.firstElementChild;
      if (label) label.textContent = chipText({ kind: 'field', name: fieldDisplayName(name, labelsRef.current, fieldsRef.current), format, raw: el.dataset.raw ?? '' });
    },
    [t],
  );

  // The labels arrive after the schema loads: repaint the chips already in the box.
  const labelsKey = JSON.stringify(labels ?? {}) + '|' + fields.join(',');
  useEffect(() => {
    rootRef.current?.querySelectorAll<HTMLElement>('[data-raw]').forEach(paintChip);
  }, [labelsKey, paintChip]);

  const makeChip = useCallback(
    (p: FieldPart): HTMLElement => {
      const el = document.createElement('span');
      el.contentEditable = 'false';
      el.dataset.raw = p.raw;
      el.dataset.name = p.name;
      el.dataset.format = p.format;
      el.setAttribute('role', 'button');
      el.tabIndex = -1;
      el.append(document.createElement('span'));
      paintChip(el);
      return el;
    },
    [paintChip],
  );

  const render = useCallback(
    (text: string) => {
      const root = rootRef.current;
      if (!root) return;
      root.replaceChildren();
      for (const part of parseFieldTemplate(text, style)) {
        if (part.kind === 'text') root.append(document.createTextNode(part.text));
        else root.append(makeChip(part));
      }
      // A text box ending in a line break needs a spare <br> or the last empty line does not show.
      if (multiline && text.endsWith('\n')) root.append(document.createElement('br'));
      setEmpty(text === '');
    },
    [makeChip, style, multiline],
  );

  // The browser's own beforeinput (React's onBeforeInput does not carry the input type): no bold,
  // italic or other formatting, and no browser undo, which cannot see chips added or text pasted by script.
  const undoRef = useRef<() => void>(() => {});
  const redoRef = useRef<() => void>(() => {});
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onBefore = (e: InputEvent) => {
      const type = e.inputType ?? '';
      if (type.startsWith('format')) e.preventDefault();
      else if (type === 'historyUndo') {
        e.preventDefault();
        undoRef.current();
      } else if (type === 'historyRedo') {
        e.preventDefault();
        redoRef.current();
      }
    };
    root.addEventListener('beforeinput', onBefore);
    return () => root.removeEventListener('beforeinput', onBefore);
  }, []);

  const caretToEnd = () => {
    const root = rootRef.current;
    if (!root || document.activeElement !== root) return;
    const r = document.createRange();
    r.selectNodeContents(root);
    r.collapse(false);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(r);
  };

  // Show the value from outside (first load, another layer picked, reset) unless it is what we just wrote.
  useEffect(() => {
    if (value !== lastEmitted.current) {
      render(value);
      lastEmitted.current = value;
      history.current = { list: [value], at: 0, typedAt: 0 };
    }
  }, [value, render]);

  // Chips for fields the layer no longer has are marked as soon as the field list is known.
  useEffect(() => {
    rootRef.current?.querySelectorAll<HTMLElement>('[data-raw]').forEach(paintChip);
  }, [fields, paintChip]);

  /** Record `next` as the current value. Typing in a quick run is one undo step. */
  const commit = useCallback(
    (next: string, typing: boolean) => {
      const h = history.current;
      if (next === h.list[h.at]) return;
      const now = Date.now();
      h.list = h.list.slice(0, h.at + 1);
      if (typing && h.typedAt && now - h.typedAt < TYPING_MERGE_MS && h.at > 0) h.list[h.at] = next;
      else {
        h.list.push(next);
        if (h.list.length > HISTORY_MAX) h.list.shift();
        h.at = h.list.length - 1;
      }
      h.typedAt = typing ? now : 0;
    },
    [],
  );

  const emit = useCallback(
    (typing = false) => {
      const root = rootRef.current;
      if (!root) return;
      const next = readValue(root, multiline);
      setEmpty(next === '' && root.childNodes.length === 0);
      if (next === lastEmitted.current) return;
      lastEmitted.current = next;
      commit(next, typing);
      onChange(next);
    },
    [onChange, commit, multiline],
  );

  const apply = (next: string) => {
    lastEmitted.current = next;
    render(next);
    onChange(next);
    caretToEnd();
  };

  const undo = () => {
    const h = history.current;
    if (h.at === 0) return;
    h.at--;
    h.typedAt = 0;
    apply(h.list[h.at]!);
  };
  const redo = () => {
    const h = history.current;
    if (h.at >= h.list.length - 1) return;
    h.at++;
    h.typedAt = 0;
    apply(h.list[h.at]!);
  };

  undoRef.current = undo;
  redoRef.current = redo;

  const saveRange = () => {
    const sel = window.getSelection();
    const root = rootRef.current;
    if (sel && sel.rangeCount > 0 && root && root.contains(sel.anchorNode)) savedRange.current = sel.getRangeAt(0).cloneRange();
  };

  function insertField(name: string) {
    const root = rootRef.current;
    if (!root || !fieldNameUsable(name, style)) return;
    const part = parseFieldTemplate(fieldPlaceholder(name, '', style), style)[0];
    if (!part || part.kind !== 'field') return;
    const chip = makeChip(part);
    const range = savedRange.current && root.contains(savedRange.current.startContainer) ? savedRange.current : null;
    if (range) {
      range.deleteContents();
      range.insertNode(chip);
    } else {
      root.append(chip);
    }
    root.focus();
    const r = document.createRange();
    r.setStartAfter(chip);
    r.collapse(true);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(r);
    savedRange.current = r.cloneRange();
    emit();
  }

  /** Plain text in at the caret (paste and drop): nothing but characters gets in. */
  function insertPlainText(text: string) {
    const root = rootRef.current;
    if (!root) return;
    const clean = multiline ? text.replace(/\r\n?/g, '\n') : text.replace(/[\r\n]+/g, ' ');
    document.execCommand('insertText', false, clean);
    const next = readValue(root, multiline);
    lastEmitted.current = next;
    commit(next, false);
    render(next);
    onChange(next);
    caretToEnd();
  }

  function setChip(el: HTMLElement, name: string, format: string) {
    const raw = fieldPlaceholder(name, format, style);
    el.dataset.raw = raw;
    el.dataset.name = name;
    el.dataset.format = format;
    paintChip(el);
    emit();
  }

  function removeChip(el: HTMLElement) {
    el.remove();
    setMenu(null);
    rootRef.current?.focus();
    emit();
  }

  function openMenuFor(chip: HTMLElement) {
    const b = chip.getBoundingClientRect();
    const x = Math.max(8, Math.min(b.left, window.innerWidth - 216));
    setMenu({ el: chip, x, y: b.bottom + 4 });
  }

  const hintId = `${uid}-hint`;
  return (
    <div className="space-y-1.5">
      <div className="flex items-start gap-1.5">
        <div className="relative min-w-0 flex-1">
          <div
            ref={rootRef}
            id={id}
            role="textbox"
            aria-multiline={multiline}
            aria-label={ariaLabel}
            aria-describedby={hintId}
            aria-disabled={disabled || undefined}
            contentEditable={!disabled}
            suppressContentEditableWarning
            tabIndex={disabled ? -1 : 0}
            spellCheck={false}
            onInput={() => emit(true)}
            onKeyUp={saveRange}
            onMouseUp={saveRange}
            onBlur={saveRange}
            onKeyDown={(e) => {
              const mod = e.ctrlKey || e.metaKey;
              if (mod && !e.altKey && e.key.toLowerCase() === 'z') {
                e.preventDefault();
                if (e.shiftKey) redo();
                else undo();
                return;
              }
              if (mod && !e.altKey && e.key.toLowerCase() === 'y') {
                e.preventDefault();
                redo();
                return;
              }
              if (e.key === 'Enter') {
                e.preventDefault();
                const root = rootRef.current;
                const chip = root ? chipNextToCaret(root) : null;
                // Next to a chip, Enter (Alt+Enter in a box that takes line breaks) opens its menu.
                if (chip && !disabled && (e.altKey || !multiline)) openMenuFor(chip);
                else if (multiline && !e.altKey) document.execCommand('insertLineBreak');
              }
            }}
            onPaste={(e) => {
              e.preventDefault();
              insertPlainText(e.clipboardData.getData('text/plain'));
            }}
            onDrop={(e) => {
              e.preventDefault();
              insertPlainText(e.dataTransfer.getData('text/plain'));
            }}
            onClick={(e) => {
              const chip = chipOf((e.target as HTMLElement).closest('[data-raw]'));
              if (chip && !disabled) openMenuFor(chip);
            }}
            className={`min-h-8 w-full whitespace-pre-wrap break-words rounded border border-border bg-surface-1 px-2 py-1 text-sm leading-6 focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30 ${disabled ? 'opacity-60' : ''}`}
          />
          <span id={hintId} className="sr-only">
            {t('fieldChips.keyboardHint', { keys: multiline ? 'Alt+Enter' : 'Enter' })}
          </span>
          {empty && placeholder ? (
            <span aria-hidden className={`pointer-events-none absolute left-2 top-1 text-sm leading-6 text-muted ${multiline ? '' : 'right-2 truncate'}`}>
              {placeholder}
            </span>
          ) : null}
        </div>
        <div className="relative shrink-0">
          <button
            type="button"
            disabled={disabled || fields.length === 0}
            onMouseDown={(e) => {
              // Keep the caret where it was in the text box.
              e.preventDefault();
              saveRange();
            }}
            onClick={() => setPicker((v) => !v)}
            aria-haspopup="listbox"
            aria-expanded={picker}
            aria-controls={`${uid}-picker`}
            className="h-8 whitespace-nowrap rounded border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
          >
            {t('fieldChips.addField')}
          </button>
          {picker ? (
            <FieldPicker
              id={`${uid}-picker`}
              fields={fields}
              labels={labels}
              usable={(f) => fieldNameUsable(f, style)}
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
      </div>
      {fields.length === 0 ? <p className="text-2xs text-muted">{t('fieldChips.noFields')}</p> : null}
      {menu ? (
        <ChipMenu
          x={menu.x}
          y={menu.y}
          name={menu.el.dataset.name ?? ''}
          format={menu.el.dataset.format ?? ''}
          formats={allowedFormats}
          fields={fields.filter((f) => fieldNameUsable(f, style))}
          labels={labels}
          missing={isMissing(menu.el.dataset.name ?? '')}
          onFormat={(f) => {
            setChip(menu.el, menu.el.dataset.name ?? '', f);
            setMenu(null);
            rootRef.current?.focus();
          }}
          onReplace={(f) => {
            setChip(menu.el, f, menu.el.dataset.format ?? '');
            setMenu(null);
            rootRef.current?.focus();
          }}
          onRemove={() => removeChip(menu.el)}
          onClose={() => {
            setMenu(null);
            rootRef.current?.focus();
          }}
        />
      ) : null}
    </div>
  );
}

export function FieldPicker({
  id,
  fields,
  labels,
  usable = () => true,
  onPick,
  onClose,
  className = 'absolute right-0 top-9 z-30 w-60',
}: {
  id: string;
  fields: string[];
  labels?: Readonly<Record<string, string>> | undefined;
  usable?: (f: string) => boolean;
  onPick: (f: string) => void;
  onClose: () => void;
  className?: string;
}) {
  const t = useT();
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle ? fields.filter((f) => f.toLowerCase().includes(needle) || (labels?.[f] ?? '').toLowerCase().includes(needle)) : fields;
  }, [fields, labels, q]);
  useEffect(() => inputRef.current?.focus(), []);
  useEffect(() => setAt(0), [q]);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.parentElement?.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [onClose]);
  return (
    <div
      ref={boxRef}
      className={`${className} rounded-lg border border-border bg-surface-1 p-1.5 shadow-raised`}
    >
      <input
        ref={inputRef}
        type="text"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={t('fieldChips.searchFields')}
        aria-label={t('fieldChips.searchFields')}
        role="combobox"
        aria-expanded
        aria-controls={id}
        aria-activedescendant={list[at] ? `${id}-${at}` : undefined}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setAt((a) => Math.min(a + 1, list.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setAt((a) => Math.max(a - 1, 0));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            if (list[at] && usable(list[at]!)) onPick(list[at]!);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
        className="mb-1 h-8 w-full rounded border border-border bg-surface-0 px-2 text-xs focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
      />
      <ul id={id} role="listbox" className="max-h-48 overflow-y-auto">
        {list.length === 0 ? <li className="px-2 py-1.5 text-xs text-muted">{t('fieldChips.noMatch')}</li> : null}
        {list.map((f, i) => (
          <li
            key={f}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === at}
            aria-disabled={!usable(f) || undefined}
            onMouseDown={(e) => {
              e.preventDefault();
              if (usable(f)) onPick(f);
            }}
            onMouseEnter={() => setAt(i)}
            className={`rounded px-2 py-1.5 text-xs ${usable(f) ? 'cursor-pointer text-ink-1' : 'cursor-not-allowed text-muted'} ${i === at ? 'bg-accent/15' : ''}`}
          >
            {labels?.[f] ? (
              <span className="flex items-baseline justify-between gap-2">
                <span className="truncate">{labels[f]}</span>
                <span className="shrink-0 text-2xs text-muted">{f}</span>
              </span>
            ) : (
              f
            )}
            {usable(f) ? null : <span className="block text-2xs">{t('fieldChips.badName')}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ChipMenu({
  x,
  y,
  name,
  format,
  formats,
  fields,
  labels,
  missing,
  onFormat,
  onReplace,
  onRemove,
  onClose,
}: {
  x: number;
  y: number;
  name: string;
  format: string;
  formats: string[];
  fields: string[];
  labels?: Readonly<Record<string, string>> | undefined;
  missing: boolean;
  onFormat: (f: string) => void;
  onReplace: (f: string) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('select,button')?.focus();
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [onClose]);
  const shown = FIELD_FORMATS.filter((f) => formats.includes(f.value));
  const known = shown.some((f) => f.value === format);
  const selectCls = 'mt-0.5 h-8 w-full rounded border border-border bg-surface-0 px-1 text-xs text-ink-1';
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={t('fieldChips.chipMenu', { name })}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      style={{ position: 'fixed', left: x, top: y }}
      className="z-40 w-52 space-y-1.5 rounded-lg border border-border bg-surface-1 p-2 shadow-raised"
    >
      {missing ? <p className="text-2xs text-warn">{t('fieldChips.missingHint', { name })}</p> : null}
      {missing && fields.length > 0 ? (
        <label className="block text-2xs text-muted">
          {t('fieldChips.replaceWith')}
          <select value="" onChange={(e) => e.target.value && onReplace(e.target.value)} className={selectCls}>
            <option value="" />
            {fields.map((f) => (
              <option key={f} value={f}>
                {labels?.[f] ? `${labels[f]} (${f})` : f}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {formats.length > 1 ? (
        <label className="block text-2xs text-muted">
          {t('fieldChips.format')}
          <select value={format} onChange={(e) => onFormat(e.target.value)} className={selectCls}>
            {known ? null : <option value={format}>{format}</option>}
            {shown.map((f) => (
              <option key={f.value} value={f.value}>
                {t(f.labelKey)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <button type="button" onClick={onRemove} className="h-8 w-full rounded border border-border bg-surface-1 text-xs font-medium text-danger hover:bg-surface-2">
        {t('fieldChips.removeField', { name })}
      </button>
    </div>
  );
}
