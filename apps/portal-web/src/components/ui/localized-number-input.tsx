// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { parseLocalizedNumber } from '@gratis-gis/shared-types';
import { useEffect, useState, type InputHTMLAttributes } from 'react';

import { useLocale } from '@/lib/i18n/locale-context';

/** A number as typed text in the viewer's language, no thousands marks. */
function numberText(value: number | string | null | undefined, locale: string): string {
  if (value === null || value === undefined || value === '') return '';
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  return new Intl.NumberFormat(locale, { useGrouping: false, maximumFractionDigits: 20 }).format(n);
}

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> & {
  value: number | string | null | undefined;
  /** Called with the number, or null when the box is empty. Not called for half-typed text. */
  onChange: (value: number | null) => void;
  integer?: boolean;
};

/**
 * A number box that reads the decimal mark of the UI language: a
 * Brazilian user types 12,5 and gets 12.5. The browser's own number box
 * follows the device language instead, so it can disagree with the app.
 */
export function LocalizedNumberInput({ value, onChange, integer, min, max, step: _step, ...rest }: Props) {
  void _step;
  const locale = useLocale();
  const [text, setText] = useState(() => numberText(value, locale));
  // Follow outside changes (a reset, a loaded draft) but not our own typing.
  useEffect(() => {
    const parsed = parseLocalizedNumber(text, locale);
    const want = value === null || value === undefined || value === '' ? null : Number(value);
    if (parsed !== want) {
      setText(numberText(value, locale));
    }
  }, [value, locale]);
  return (
    <input
      {...rest}
      type="text"
      inputMode={integer ? 'numeric' : 'decimal'}
      min={min}
      max={max}
      value={text}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        if (raw.trim() === '') {
          onChange(null);
          return;
        }
        const n = parseLocalizedNumber(raw, locale);
        // Text that is not a number saves nothing, so what is saved matches what is shown.
        onChange(n === null ? null : integer ? Math.trunc(n) : n);
      }}
    />
  );
}
