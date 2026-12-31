// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { Download, Loader2, Trash2 } from 'lucide-react';
import { parseApiError } from '@/lib/api-error';
import { useT } from '@/lib/i18n/locale-context';

/**
 * Owner and admin tools for the attachments a layer already holds
 * once attachments are switched off: download them all as a zip, or
 * delete them. Deleting is a separate, deliberate step. It shows the
 * count, points at the download first, and needs the layer's table
 * name typed back. The server enforces the same rules.
 */
export function LayerAttachmentsActions({
  itemId,
  layerId,
  layerName,
  count,
  onDeleted,
}: {
  itemId: string;
  layerId: string;
  layerName: string;
  count: number;
  onDeleted: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const base = `/api/portal/items/${itemId}/layers/${encodeURIComponent(layerId)}/attachments`;
  const n = count.toLocaleString();

  // Ask the server first: a refusal (too big, busy) comes back as a
  // message here, where a plain link would show a failed download.
  async function download() {
    setDownloadBusy(true);
    setDownloadError(null);
    try {
      const res = await fetch(`${base}/zip?check=1`);
      if (!res.ok) {
        setDownloadError(await parseApiError(res, t('layerBuilder.downloadAttachmentsFailed')));
        return;
      }
      window.location.assign(`${base}/zip`);
    } catch {
      setDownloadError(t('layerBuilder.downloadAttachmentsFailed'));
    } finally {
      setDownloadBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(base, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: typed }),
      });
      if (!res.ok) {
        setError(await parseApiError(res, t('layerBuilder.deleteAttachmentsFailed')));
        return;
      }
      setOpen(false);
      setTyped('');
      onDeleted();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 text-2xs">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={downloadBusy}
          onClick={() => void download()}
          className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-surface-1 px-2 font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
        >
          {downloadBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
          {t('layerBuilder.downloadAllAttachments')}
        </button>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="inline-flex h-7 items-center gap-1 rounded-md border border-danger/40 bg-surface-1 px-2 font-medium text-danger hover:bg-danger/10"
        >
          <Trash2 className="h-3 w-3" />
          {t('layerBuilder.deleteAttachmentsOpen')}
        </button>
      </div>
      {downloadError ? (
        <p role="alert" className="text-danger">
          {downloadError}
        </p>
      ) : null}
      {open ? (
        <div
          role="group"
          className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-2.5 text-ink-1"
        >
          <p>{t('layerBuilder.deleteAttachmentsWarning', { count: n })}</p>
          <label className="block">
            <span className="text-muted">
              {t('layerBuilder.deleteAttachmentsType', { name: layerName })}
            </span>
            <input
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              className="mt-1 block h-8 w-full max-w-xs rounded-md border border-border bg-surface-1 px-2 text-xs"
            />
          </label>
          {error ? (
            <p role="alert" className="text-danger">
              {error}
            </p>
          ) : null}
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy || typed !== layerName}
              onClick={() => void remove()}
              className="inline-flex h-8 items-center gap-1 rounded-md bg-danger px-3 text-xs font-medium text-danger-foreground hover:opacity-90 disabled:opacity-50"
            >
              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
              {t('layerBuilder.deleteAttachmentsConfirm', { count: n })}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                setTyped('');
                setError(null);
              }}
              className="inline-flex h-8 items-center rounded-md border border-border bg-surface-1 px-3 text-xs text-ink-1 hover:bg-surface-2"
            >
              {t('layerBuilder.deleteAttachmentsCancel')}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
