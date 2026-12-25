// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  ShieldAlert,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from '@/components/ui/dialog';
import { useFormat } from '@/lib/i18n/format';
import { formatBytes } from '@/lib/format-bytes';

/**
 * Confirmation dialog for the destructive restore flow. Two gates:
 *
 *   1. An archive preview fetched server-side the moment we open, so
 *      the admin sees what they're about to restore (filename,
 *      archive age, object count) rather than a naked "are you
 *      sure".
 *   2. A type-to-confirm input. The admin has to type the portal's
 *      org slug verbatim; anything else and the button stays
 *      disabled. Matches GitHub's delete-repo pattern.
 *
 * The dialog blocks the page while the restore runs so the admin
 * can't wander off and trigger a second one. When the restore
 * finishes (success or fail), we show the result for a beat and
 * reload the page.
 */
interface Preview {
  runId: string;
  filename: string;
  sizeBytes: number;
  manifest: {
    version: number;
    createdAt: string;
    trigger: string;
    databases: string[];
    minio: { bucket: string; objectCount: number; totalBytes: number };
    portalVersion?: string | null;
    gitSha?: string | null;
  };
}

interface Props {
  runId: string;
  filename: string;
  /** Plain-language portal name the admin must type to confirm. */
  orgName: string;
  onClose: () => void;
}

export function RestoreDialog({ runId, filename, orgName, onClose }: Props) {
  const fmt = useFormat();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [result, setResult] = useState<'success' | 'failed' | null>(null);
  const [resultMsg, setResultMsg] = useState<string | null>(null);
  // Whether the failure can have left maintenance mode on. The API
  // refuses a wrong name or a busy preflight with a 4xx before it
  // raises maintenance, and lowers it again for a restore that never
  // started (409), so only a 5xx or a lost connection warrants the
  // "maintenance stays on" warning.
  const [maintenanceKept, setMaintenanceKept] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const res = await fetch(
          `/api/portal/admin/backup/runs/${runId}/restore/preview`,
        );
        if (!res.ok) {
          setLoadErr(`Could not preview archive (HTTP ${res.status}).`);
          return;
        }
        const body = (await res.json()) as Preview;
        if (!cancelled) setPreview(body);
      } catch (e) {
        if (!cancelled)
          setLoadErr(e instanceof Error ? e.message : 'Preview failed.');
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [runId]);

  // Case-insensitive, whitespace-trimmed match so an admin typing
  // "Acme Corp" vs "acme corp" doesn't get bounced by a capitalisation
  // mismatch. The wire-level check on the server mirrors this.
  // An empty orgName means the branding fetch failed. An empty input
  // would match it, and the server would then refuse the name, so
  // the button stays off instead.
  const canRestore =
    !restoring &&
    !result &&
    orgName.trim() !== '' &&
    confirmText.trim().toLowerCase() === orgName.trim().toLowerCase();

  async function handleRestore() {
    setRestoring(true);
    setResultMsg(null);
    try {
      const res = await fetch(
        `/api/portal/admin/backup/runs/${runId}/restore`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ confirmName: confirmText.trim() }),
        },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const msg =
          (body as { message?: string }).message ?? `HTTP ${res.status}`;
        setResult('failed');
        setResultMsg(msg);
        setMaintenanceKept(res.status >= 500);
        return;
      }
      setResult('success');
      // Give the admin a beat to read the success message, then
      // reload so the restored state is visible.
      setTimeout(() => window.location.reload(), 2000);
    } catch (e) {
      setResult('failed');
      setResultMsg(e instanceof Error ? e.message : 'Restore failed.');
      // The request may have reached the server; assume the worst.
      setMaintenanceKept(true);
    } finally {
      setRestoring(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !restoring && !result) onClose();
      }}
    >
      <DialogContent
        hideCloseButton={restoring || !!result}
        className="border-danger/30"
      >
        <div className="flex items-start gap-2 px-5 pt-5">
          <ShieldAlert className="h-6 w-6 shrink-0 text-danger" />
          <div className="min-w-0 flex-1">
            <DialogTitle>Restore from backup</DialogTitle>
            <DialogDescription className="mt-1">
              This replaces all of the portal&apos;s items, files, and
              settings with the contents of the backup you chose.
              Anything you&apos;ve changed since that backup was taken
              will be lost.
            </DialogDescription>
          </div>
        </div>

        <div className="space-y-4 px-5 pt-4">
          {loadErr ? (
            <div className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger">
              <AlertTriangle className="mr-1 inline h-3.5 w-3.5" />
              {loadErr}
            </div>
          ) : !preview ? (
            <p className="inline-flex items-center gap-2 text-xs text-muted">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Reading the archive&apos;s manifest…
            </p>
          ) : (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-md border border-border bg-surface-0 p-3 text-xs">
              <dt className="text-muted">File</dt>
              <dd className="truncate font-mono text-ink-0" title={filename}>
                {preview.filename}
              </dd>
              <dt className="text-muted">Created</dt>
              <dd className="text-ink-0">
                {fmt.dateTime(preview.manifest.createdAt)}
              </dd>
              <dt className="text-muted">Trigger</dt>
              <dd className="text-ink-0">{preview.manifest.trigger}</dd>
              <dt className="text-muted">Archive size</dt>
              <dd className="text-ink-0">{formatBytes(preview.sizeBytes)}</dd>
              <dt className="text-muted">Objects in backup</dt>
              <dd className="text-ink-0">
                {fmt.number(preview.manifest.minio.objectCount)}
              </dd>
              {preview.manifest.portalVersion ? (
                <>
                  <dt className="text-muted">Portal version</dt>
                  <dd className="font-mono text-ink-0">
                    {preview.manifest.portalVersion}
                  </dd>
                </>
              ) : null}
            </dl>
          )}

          <div className="space-y-1">
            <p className="text-xs text-ink-0">
              To continue, type this portal&apos;s name{' '}
              <strong className="rounded bg-surface-2 px-1 py-0.5 text-2xs">
                {orgName}
              </strong>{' '}
              below. We ask for this so you can&apos;t accidentally restore
              the wrong backup onto the wrong portal.
            </p>
            <input
              type="text"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              disabled={restoring || !!result}
              autoFocus
              className={`w-full rounded border px-2 py-1.5 text-sm ${
                confirmText &&
                confirmText.trim().toLowerCase() !==
                  orgName.trim().toLowerCase()
                  ? 'border-warn/50 bg-warn/10'
                  : 'border-border bg-surface-0'
              }`}
              placeholder={orgName}
            />
          </div>

          <p className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-2xs text-warn">
            <AlertTriangle className="mr-1 inline h-3 w-3" />
            While the restore is running, the portal will be temporarily
            unavailable to everyone: other people will see a
            &quot;maintenance mode&quot; message for a minute or two. Ask your
            team to stop editing before you click below, because any
            changes in progress right now will be overwritten.
          </p>

          {result === 'failed' ? (
            <div className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger">
              <AlertTriangle className="mr-1 inline h-3.5 w-3.5" />
              {maintenanceKept ? (
                <>
                  Restore failed: {resultMsg}. Maintenance mode stays on so
                  users are not served a half-restored portal. Finish or
                  re-run the restore from Admin → Backup before clearing it.
                </>
              ) : (
                <>Restore did not start: {resultMsg}. Nothing was changed.</>
              )}
            </div>
          ) : null}
          {result === 'success' ? (
            <div className="rounded-md border border-success/50 bg-success/10 px-3 py-2 text-xs text-success">
              <CheckCircle2 className="mr-1 inline h-3.5 w-3.5" />
              Restore succeeded. Reloading the page…
            </div>
          ) : null}
        </div>

        <DialogFooter className="mt-5 border-t-0 bg-transparent pb-5">
          <button
            type="button"
            onClick={onClose}
            disabled={restoring}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-1 px-3 py-1.5 text-sm text-ink-1 hover:bg-surface-2 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleRestore}
            disabled={!canRestore}
            className="inline-flex items-center gap-2 rounded-md border border-danger bg-danger px-3 py-1.5 text-sm font-medium text-danger-foreground hover:bg-danger/90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {restoring ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ShieldAlert className="h-4 w-4" />
            )}
            {restoring ? 'Restoring…' : 'Overwrite everything'}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

