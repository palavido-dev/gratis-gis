// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * A field choice that opens the same searchable list as the field chips: friendly name first, raw name as
 * small secondary text, search by either, arrow keys and Enter. Replaces a plain drop-down where a layer can
 * have dozens of fields.
 */
import { useId, useRef, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { FieldPicker } from './field-chip-input';

interface Props {
  /** The chosen field name, or empty for none yet. */
  value: string;
  onChange: (name: string) => void;
  fields: string[];
  labels?: Readonly<Record<string, string>> | undefined;
  /** Text on the button while nothing is chosen. */
  placeholder?: string | undefined;
  /** Accessible name of the button. */
  ariaLabel: string;
  /** Field names left out of the list (already used). */
  exclude?: readonly string[] | undefined;
  /** A compact dashed "add" button instead of a field display. */
  variant?: 'field' | 'add';
  /** The chosen field is not in the layer any more: mark it the way a chip for a missing field is marked. */
  missing?: boolean | undefined;
}

export function FieldSelect({ value, onChange, fields, labels, placeholder, ariaLabel, exclude, variant = 'field', missing = false }: Props) {
  const t = useT();
  const uid = useId();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement | null>(null);
  const list = exclude ? fields.filter((f) => !exclude.includes(f)) : fields;
  const shown = value ? (labels?.[value] ?? value) : (placeholder ?? t('panelSetup.chooseField'));
  const cls =
    variant === 'add'
      ? 'h-7 rounded border border-dashed border-accent px-2 text-2xs font-medium text-accent hover:bg-accent/10'
      : `flex h-8 w-full min-w-0 items-baseline gap-2 rounded border px-2 text-left text-xs text-ink-1 hover:bg-surface-2 ${missing ? 'border-warn bg-warn/10' : 'border-border bg-surface-1'}`;
  return (
    <div className={`relative ${variant === 'add' ? 'inline-block' : 'min-w-0 flex-1'}`}>
      <button
        ref={btn}
        type="button"
        aria-label={`${ariaLabel}: ${value ? (labels?.[value] ? `${labels[value]} (${value})` : value) : (placeholder ?? t('panelSetup.chooseField'))}${missing ? `, ${t('fieldChips.missing')}` : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${uid}-list`}
        onClick={() => setOpen((o) => !o)}
        className={`${cls} items-center`}
      >
        <span className={`truncate ${variant === 'field' && !value ? 'text-muted' : ''} ${missing ? 'line-through decoration-warn' : ''}`}>{variant === 'add' ? `+ ${shown}` : shown}</span>
        {variant === 'field' && value && labels?.[value] ? <span className="shrink-0 text-2xs text-muted">{value}</span> : null}
      </button>
      {missing && value ? <p className="mt-0.5 text-2xs text-warn">{t('fieldChips.missingHint', { name: value })}</p> : null}
      {open ? (
        <FieldPicker
          id={`${uid}-list`}
          fields={list}
          labels={labels}
          className="absolute left-0 top-full z-30 mt-1 w-full min-w-56"
          onPick={(f) => {
            setOpen(false);
            onChange(f);
            btn.current?.focus();
          }}
          onClose={() => {
            setOpen(false);
            btn.current?.focus();
          }}
        />
      ) : null}
    </div>
  );
}
