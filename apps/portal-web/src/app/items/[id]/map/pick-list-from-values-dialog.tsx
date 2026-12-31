// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * "Convert to pick list" for one text column of the attribute table: shows the values the field holds
 * (with counts), offers to merge spellings that differ only in case or spaces, then builds the field's
 * pick list from them. The server does the counting, the merging and the schema change; this only
 * previews and confirms.
 */
import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { parseApiError } from '@/lib/api-error';
import { useT } from '@/lib/i18n/locale-context';

interface Group {
  value: string;
  count: number;
  variants: Array<{ value: string; count: number }>;
}

interface Preview {
  groups: Group[];
  blankCount: number;
  filledCount: number;
  duplicateGroups: number;
  recordsToMerge: number;
  entriesUnmerged: number;
  entriesMerged: number;
  warnAt: number;
  hardLimit: number;
  problemUnmerged: string | null;
  problemMerged: string | null;
}

export function PickListFromValuesDialog({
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
  /** Called after the list is saved; the table reloads its schema. */
  onDone: () => void;
}) {
  const t = useT();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [merge, setMerge] = useState(false);
  const [busy, setBusy] = useState(false);
  const base = `/api/portal/items/${encodeURIComponent(itemId)}/layers/${encodeURIComponent(layerKey)}/features`;

  useEffect(() => {
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await fetch(`${base}/pick-list-preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ field }),
          signal: ctrl.signal,
        });
        if (!res.ok) {
          setError(await parseApiError(res, t('mapAttributeTable.pickListFailed')));
          return;
        }
        setPreview((await res.json()) as Preview);
      } catch (err) {
        if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : t('mapAttributeTable.pickListFailed'));
      }
    })();
    return () => ctrl.abort();
  }, [base, field]);

  const entries = preview ? (merge ? preview.entriesMerged : preview.entriesUnmerged) : 0;
  const problem = preview ? (merge ? preview.problemMerged : preview.problemUnmerged) : null;
  const canConvert = preview !== null && !problem && !busy;

  async function convert() {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      // The entries the person is looking at: the server stops if the field holds something else by now.
      const expectedEntries = merge
        ? preview.groups.map((g) => g.value)
        : preview.groups.flatMap((g) => g.variants.map((v) => v.value));
      const res = await fetch(`${base}/convert-to-pick-list`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ field, merge, expectedEntries }),
      });
      if (res.status === 409) {
        const body = (await res
          .clone()
          .json()
          .catch(() => null)) as { code?: string; preview?: Preview } | null;
        if (body?.code === 'values-changed' && body.preview) {
          // Nothing was converted: show the values as they are now.
          setPreview(body.preview);
          setError(t('mapAttributeTable.pickListChanged'));
          return;
        }
      }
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
            {t('mapAttributeTable.pickListTitle', { field: fieldLabel })}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted">{t('mapAttributeTable.pickListIntro')}</DialogDescription>
        </header>
        <div className="max-h-[60vh] space-y-3 overflow-auto px-4 py-3 text-xs text-ink-1">
          {!preview && !error ? (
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
          {preview ? (
            <>
              {preview.duplicateGroups > 0 ? (
                <label className="flex items-start gap-2 rounded-md border border-border bg-surface-2 px-3 py-2">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={merge}
                    disabled={busy}
                    onChange={(e) => setMerge(e.target.checked)}
                  />
                  <span>
                    <span className="font-medium text-ink-0">
                      {t('mapAttributeTable.pickListMergeLabel', { groups: preview.duplicateGroups })}
                    </span>
                    <span className="mt-0.5 block text-muted">
                      {t('mapAttributeTable.pickListMergeHelp', { count: preview.recordsToMerge })}
                    </span>
                  </span>
                </label>
              ) : null}
              {problem ? (
                <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
                  {problem}
                </p>
              ) : entries > preview.warnAt ? (
                <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-ink-0">
                  {t('mapAttributeTable.pickListWarn', { count: entries })}
                </p>
              ) : null}
              <table className="w-full border-collapse">
                <caption className="pb-1 text-left font-medium text-ink-0">
                  {t('mapAttributeTable.pickListValuesHeading', { count: entries })}
                </caption>
                <tbody>
                  {preview.groups.slice(0, 300).map((g) => (
                    <tr key={g.value} className="border-t border-border align-top">
                      <td className="py-1 pr-3">
                        {merge || g.variants.length === 1 ? (
                          <span className="font-medium">{g.value}</span>
                        ) : null}
                        {g.variants.length > 1 ? (
                          <span className={`block text-muted ${merge ? '' : 'text-ink-1'}`}>
                            {g.variants
                              .map((v) => `"${v.value}" (${v.count})`)
                              .join(', ')}
                          </span>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap py-1 text-right text-muted">
                        {t('mapAttributeTable.pickListRecords', { count: g.count })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {preview.blankCount > 0 ? (
                <p className="text-muted">{t('mapAttributeTable.pickListBlanks', { count: preview.blankCount })}</p>
              ) : null}
              {merge && preview.recordsToMerge > 0 ? (
                <p className="text-muted">{t('mapAttributeTable.pickListPhonesDownload', { count: preview.recordsToMerge })}</p>
              ) : null}
              <p className="text-muted">{t('mapAttributeTable.pickListNotice')}</p>
            </>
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
            onClick={() => void convert()}
            disabled={!canConvert}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            {busy ? t('mapAttributeTable.pickListConverting') : t('mapAttributeTable.pickListConvert')}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
