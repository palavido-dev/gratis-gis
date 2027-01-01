// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * Values a pick list built from existing values does not have: records a phone sent from an older form copy,
 * or typed freely before the list existed. The owner chooses, for each, an entry already on the list or to add
 * the value as a new entry. The server rewrites the records and saves any added entries.
 */
import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { parseApiError } from '@/lib/api-error';
import { useT } from '@/lib/i18n/locale-context';

interface Outside {
  value: string;
  count: number;
  suggestion: string | null;
}
interface Listing {
  entries: string[];
  outside: Outside[];
  records: number;
  truncated: boolean;
}

const ADD = '\u0000add';

export function PickListOutsideDialog({
  itemId,
  layerKey,
  field,
  fieldLabel,
  onClose,
  onDone,
}: {
  itemId: string;
  layerKey: string;
  field: string;
  fieldLabel: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const base = `/api/portal/items/${encodeURIComponent(itemId)}/layers/${encodeURIComponent(layerKey)}/features`;

  useEffect(() => {
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await fetch(`${base}/pick-list-outside`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ field }),
          signal: ctrl.signal,
        });
        if (!res.ok) {
          setError(await parseApiError(res, t('mapAttributeTable.pickListFailed')));
          return;
        }
        const data = (await res.json()) as Listing;
        setListing(data);
        setChoice(Object.fromEntries(data.outside.filter((o) => o.suggestion).map((o) => [o.value, o.suggestion as string])));
      } catch (err) {
        if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : t('mapAttributeTable.pickListFailed'));
      }
    })();
    return () => ctrl.abort();
  }, [base, field]);

  const chosen = Object.entries(choice).filter(([, v]) => v !== '');

  async function apply() {
    setBusy(true);
    setError(null);
    try {
      const fixes = chosen.map(([from, to]) => (to === ADD ? { from, add: true } : { from, to }));
      const res = await fetch(`${base}/fix-pick-list-outside`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ field, fixes }),
      });
      if (!res.ok) {
        setError(await parseApiError(res, t('mapAttributeTable.pickListFailed')));
        return;
      }
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mapAttributeTable.pickListFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent size="lg" className="overflow-hidden p-0 shadow-raised">
        <header className="border-b border-border bg-surface-2 px-4 py-3 pr-12">
          <DialogTitle className="text-sm font-medium text-ink-0">
            {t('mapAttributeTable.outsideTitle', { field: fieldLabel })}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted">{t('mapAttributeTable.outsideIntro')}</DialogDescription>
        </header>
        <div className="max-h-[60vh] space-y-3 overflow-auto px-4 py-3 text-xs text-ink-1">
          {!listing && !error ? (
            <p className="flex items-center gap-2 text-muted">
              <Loader2 className="h-3 w-3 animate-spin" />
              {t('mapAttributeTable.pickListLoading')}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
              {error}
            </p>
          ) : null}
          {listing && listing.outside.length === 0 ? <p className="text-muted">{t('mapAttributeTable.outsideNone')}</p> : null}
          {listing && listing.outside.length > 0 ? (
            <table className="w-full border-collapse">
              <tbody>
                {listing.outside.map((o) => (
                  <tr key={o.value} className="border-t border-border align-middle">
                    <td className="py-1.5 pr-3">
                      <span className="font-medium">&quot;{o.value}&quot;</span>
                      <span className="ml-2 text-muted">{t('mapAttributeTable.pickListRecords', { count: o.count })}</span>
                    </td>
                    <td className="py-1.5 text-right">
                      <select
                        aria-label={t('mapAttributeTable.outsideChoose')}
                        className="h-7 max-w-56 rounded-md border border-border bg-surface-1 px-2 text-xs"
                        value={choice[o.value] ?? ''}
                        disabled={busy}
                        onChange={(e) => setChoice((c) => ({ ...c, [o.value]: e.target.value }))}
                      >
                        <option value="">{t('mapAttributeTable.outsideLeave')}</option>
                        <option value={ADD}>{t('mapAttributeTable.outsideAdd')}</option>
                        {listing.entries.map((e) => (
                          <option key={e} value={e}>
                            {e}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </div>
        <DialogFooter className="bg-surface-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="inline-flex h-8 items-center rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
          >
            {t('mapAttributeTable.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void apply()}
            disabled={busy || chosen.length === 0}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            {t('mapAttributeTable.outsideApply')}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
