// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { useT } from '@/lib/i18n/locale-context';

/**
 * A setting that saves as soon as it changes has no Save button, so it says "Saved" for a moment instead.
 * `flash` takes the name of the control that saved; `SavedMark` shows only for its own name.
 */
export function useSavedFlash(ms = 2500): [string | null, (name?: string) => void] {
  const [name, setName] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const flash = useCallback(
    (next = 'saved') => {
      setName(next);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setName(null), ms);
    },
    [ms],
  );
  return [name, flash];
}

export function SavedMark({ show }: { show: boolean }) {
  const t = useT();
  if (!show) return null;
  return (
    <span role="status" className="ml-2 inline-flex items-center gap-1 text-xs text-ok">
      <Check className="h-3 w-3" aria-hidden="true" />
      {t('collectorAccess.savedMark')}
    </span>
  );
}
