// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * One check for every route that shares a form or a data collection, or
 * turns on collecting. Imported survey logic that does nothing yet is the
 * author's to know about before people can open the form.
 *
 *   confirmBefore(ids): asks, and resolves false when the person backs out.
 *     For a single, deliberate act on one item.
 *   noticeAbout(ids): never blocks. For routes that cover many items at once
 *     (the access cascade, bulk and folder share, saving a map): one notice
 *     that names the forms and links to each.
 */
import { createElement, useCallback, useMemo, useRef } from 'react';
import { logicWarningsFrom, type LogicWarning } from '@/app/items/[id]/logic-warning-core';
import { useConfirm } from '@/components/dialog-provider';
import { useT } from '@/lib/i18n/locale-context';
import { toast } from '@/lib/toast';

async function readItem(id: string): Promise<{ id: string; title: string; type: string; data?: unknown } | null> {
  try {
    const res = await fetch(`/api/portal/items/${id}`);
    if (!res.ok) return null;
    return (await res.json()) as { id: string; title: string; type: string; data?: unknown };
  } catch {
    return null;
  }
}

export async function logicWarningsForItems(ids: readonly string[]): Promise<LogicWarning[]> {
  return logicWarningsFrom([...new Set(ids)], readItem);
}

export function useLogicShareGuard(): {
  confirmBefore: (ids: readonly string[]) => Promise<boolean>;
  noticeAbout: (ids: readonly string[]) => Promise<void>;
} {
  const t = useT();
  const confirmDialog = useConfirm();
  // Asked once per form while the page is open; it stops when the pieces are written or marked handled.
  const asked = useRef(new Set<string>());

  const confirmBefore = useCallback(
    async (ids: readonly string[]): Promise<boolean> => {
      const found = (await logicWarningsForItems(ids)).filter((w) => !asked.current.has(w.formId));
      if (found.length === 0) return true;
      const count = found.reduce((n, w) => n + w.count, 0);
      const ok = await confirmDialog({
        title: t('sharing.logicWarning.title'),
        message: t('sharing.logicWarning.message', { count, forms: found.map((w) => w.title).join(', ') }),
        confirmLabel: t('sharing.logicWarning.confirm'),
        cancelLabel: t('sharing.logicWarning.cancel'),
        variant: 'default',
      });
      if (ok) for (const w of found) asked.current.add(w.formId);
      return ok;
    },
    [confirmDialog, t],
  );

  const noticeAbout = useCallback(
    async (ids: readonly string[]): Promise<void> => {
      const found = (await logicWarningsForItems(ids)).filter((w) => !asked.current.has(w.formId));
      if (found.length === 0) return;
      for (const w of found) asked.current.add(w.formId);
      const links = found.flatMap((w, i) => [
        ...(i > 0 ? [', '] : []),
        createElement('a', { key: w.formId, href: `/items/${w.formId}/form`, className: 'underline' }, w.title),
      ]);
      toast.warning(t('sharing.logicNotice.title'), {
        description: createElement('span', null, t('sharing.logicNotice.message'), ' ', ...links),
        duration: 12000,
      });
    },
    [t],
  );

  return useMemo(() => ({ confirmBefore, noticeAbout }), [confirmBefore, noticeAbout]);
}
