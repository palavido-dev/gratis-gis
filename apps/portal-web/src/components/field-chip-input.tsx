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
  withFormat,
  type FieldChipStyle,
  type FieldTemplatePart,
} from '@/lib/field-template-chips';
import { useT } from '@/lib/i18n/locale-context';

interface Props {
  value: string;
  onChange: (next: string) => void;
  /** Fields the picker offers. */
  fields: string[];
  /** `double` is `{{field}}` (popups, labels, search); `single` is `{field}` (geocoder). */
  style?: FieldChipStyle | undefined;
  /** Offer a format menu on chips. Default: yes for the double style, never for the single. */
  formats?: boolean | undefined;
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

/** The text box's content, read back from its elements. */
function readValue(root: HTMLElement): string {
  let out = '';
  root.childNodes.forEach((n) => {
    if (n.nodeType === Node.TEXT_NODE) out += (n.textContent ?? '').replace(/\u00a0/g, ' ').replace(/[\r\n]+/g, ' ');
    else if (n instanceof HTMLElement && n.dataset.raw !== undefined) out += n.dataset.raw;
    // Anything else a browser slips in (a <br>) is not content.
  });
  return out;
}

export function FieldChipInput({ value, onChange, fields, style = 'double', formats, placeholder, disabled, ariaLabel, id }: Props) {
  const t = useT();
  const uid = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const lastEmitted = useRef<string | null>(null);
  const savedRange = useRef<Range | null>(null);
  const [empty, setEmpty] = useState(value === '');
  const [picker, setPicker] = useState(false);
  const [menu, setMenu] = useState<{ el: HTMLElement; x: number; y: number } | null>(null);
  const showFormats = formats ?? style === 'double';

  const makeChip = useCallback(
    (p: FieldPart): HTMLElement => {
      const el = document.createElement('span');
      el.contentEditable = 'false';
      el.dataset.raw = p.raw;
      el.dataset.name = p.name;
      el.dataset.format = p.format;
      el.setAttribute('role', 'button');
      el.tabIndex = -1;
      el.className =
        'mx-0.5 inline-flex cursor-pointer select-none items-center gap-1 rounded-md border border-accent/40 bg-accent/10 px-1.5 py-px align-baseline text-xs font-medium text-ink-1';
      el.title = t('fieldChips.chipHint', { name: p.name });
      const label = document.createElement('span');
      label.textContent = chipText(p);
      el.append(label);
      return el;
    },
    [t],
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
      setEmpty(text === '');
    },
    [makeChip, style],
  );

  // Show the value from outside (first load, another layer picked, reset) unless it is what we just wrote.
  useEffect(() => {
    if (value !== lastEmitted.current) {
      render(value);
      lastEmitted.current = value;
    }
  }, [value, render]);

  const emit = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const next = readValue(root);
    setEmpty(next === '' && root.childNodes.length === 0);
    if (next === lastEmitted.current) return;
    lastEmitted.current = next;
    onChange(next);
  }, [onChange]);

  const saveRange = () => {
    const sel = window.getSelection();
    const root = rootRef.current;
    if (sel && sel.rangeCount > 0 && root && root.contains(sel.anchorNode)) savedRange.current = sel.getRangeAt(0).cloneRange();
  };

  function insertField(name: string) {
    const root = rootRef.current;
    if (!root) return;
    const chip = makeChip(parseFieldTemplate(fieldPlaceholder(name, '', style), style)[0] as FieldPart);
    const range = savedRange.current && root.contains(savedRange.current.startContainer) ? savedRange.current : null;
    if (range) {
      range.deleteContents();
      range.insertNode(chip);
      range.setStartAfter(chip);
      range.collapse(true);
    } else {
      root.append(chip);
    }
    root.focus();
    const sel = window.getSelection();
    const r = document.createRange();
    r.setStartAfter(chip);
    r.collapse(true);
    sel?.removeAllRanges();
    sel?.addRange(r);
    savedRange.current = r.cloneRange();
    emit();
  }

  function changeFormat(el: HTMLElement, format: string) {
    const part: FieldPart = { kind: 'field', name: el.dataset.name ?? '', format: el.dataset.format ?? '', raw: el.dataset.raw ?? '' };
    const next = withFormat(part, format, style) as FieldPart;
    el.dataset.raw = next.raw;
    el.dataset.format = next.format;
    const label = el.firstElementChild;
    if (label) label.textContent = chipText(next);
    emit();
  }

  function removeChip(el: HTMLElement) {
    el.remove();
    setMenu(null);
    rootRef.current?.focus();
    emit();
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-start gap-1.5">
        <div className="relative min-w-0 flex-1">
          <div
            ref={rootRef}
            id={id}
            role="textbox"
            aria-multiline="false"
            aria-label={ariaLabel}
            aria-disabled={disabled || undefined}
            contentEditable={!disabled}
            suppressContentEditableWarning
            tabIndex={disabled ? -1 : 0}
            spellCheck={false}
            onInput={emit}
            onKeyUp={saveRange}
            onMouseUp={saveRange}
            onBlur={saveRange}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.preventDefault();
            }}
            onPaste={(e) => {
              // Plain text only; a pasted placeholder turns into a chip.
              e.preventDefault();
              const text = e.clipboardData.getData('text/plain').replace(/[\r\n]+/g, ' ');
              document.execCommand('insertText', false, text);
              const root = rootRef.current;
              if (root) {
                const next = readValue(root);
                lastEmitted.current = next;
                render(next);
                onChange(next);
                const r = document.createRange();
                r.selectNodeContents(root);
                r.collapse(false);
                window.getSelection()?.removeAllRanges();
                window.getSelection()?.addRange(r);
              }
            }}
            onClick={(e) => {
              const chip = (e.target as HTMLElement).closest<HTMLElement>('[data-raw]');
              if (chip && showFormats && !disabled) {
                const b = chip.getBoundingClientRect();
                setMenu({ el: chip, x: b.left, y: b.bottom + 4 });
              } else if (chip && !disabled) {
                removeChip(chip);
              }
            }}
            className={`min-h-8 w-full whitespace-pre-wrap break-words rounded border border-border bg-surface-1 px-2 py-1 text-sm leading-6 focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30 ${disabled ? 'opacity-60' : ''}`}
          />
          {empty && placeholder ? (
            <span aria-hidden className="pointer-events-none absolute left-2 top-1 text-sm leading-6 text-muted">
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
          onFormat={(f) => {
            changeFormat(menu.el, f);
            setMenu(null);
            rootRef.current?.focus();
          }}
          onRemove={() => removeChip(menu.el)}
          onClose={() => {
            setMenu(null);
            rootRef.current?.focus();
          }}
          allowFormats={showFormats}
        />
      ) : null}
    </div>
  );
}

function FieldPicker({ id, fields, onPick, onClose }: { id: string; fields: string[]; onPick: (f: string) => void; onClose: () => void }) {
  const t = useT();
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle ? fields.filter((f) => f.toLowerCase().includes(needle)) : fields;
  }, [fields, q]);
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
      className="absolute right-0 top-9 z-30 w-60 rounded-lg border border-border bg-surface-1 p-1.5 shadow-raised"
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
            if (list[at]) onPick(list[at]!);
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
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(f);
            }}
            onMouseEnter={() => setAt(i)}
            className={`cursor-pointer rounded px-2 py-1.5 text-xs ${i === at ? 'bg-accent/15 text-ink-1' : 'text-ink-1'}`}
          >
            {f}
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
  allowFormats,
  onFormat,
  onRemove,
  onClose,
}: {
  x: number;
  y: number;
  name: string;
  format: string;
  allowFormats: boolean;
  onFormat: (f: string) => void;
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
  const known = FIELD_FORMATS.some((f) => f.value === format);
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
      {allowFormats ? (
        <label className="block text-2xs text-muted">
          {t('fieldChips.format')}
          <select
            value={format}
            onChange={(e) => onFormat(e.target.value)}
            className="mt-0.5 h-8 w-full rounded border border-border bg-surface-0 px-1 text-xs text-ink-1"
          >
            {known ? null : <option value={format}>{format}</option>}
            {FIELD_FORMATS.map((f) => (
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
