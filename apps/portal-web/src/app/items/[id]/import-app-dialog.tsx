// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  APP_PACKAGE_FORMAT,
  type AppPackageChoice,
  type AppPackageLayer,
  type AppPackageLayerCheck,
  type AppPackagePreview,
  type AppPackagePreviewDependency,
} from '@gratis-gis/shared-types';
import { AlertTriangle, Check, Loader2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from '@/components/ui/dialog';
import { parseApiError } from '@/lib/api-error';
import { useT } from '@/lib/i18n/locale-context';

/**
 * Import an app or template from a file (#856).
 *
 * Three steps: pick the file, say what each dependency should be on this
 * install (an item that is here already, a theme or image made from the
 * file, or nothing), then import. The import always makes a new item.
 * A layer with no match is skipped, and the widgets that read it show
 * "Needs a source" until someone picks one in the builder.
 */

type Checked = { check: AppPackageLayerCheck[]; layers: AppPackageLayer[] };
type Choices = Record<string, AppPackageChoice>;

const FIELD =
  'h-8 w-full rounded-md border border-border bg-surface-1 px-2 text-xs text-ink-0 focus:outline-hidden focus:ring-2 focus:ring-accent/30';
const PRIMARY =
  'inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground shadow-card hover:opacity-90 disabled:opacity-50';
const SECONDARY =
  'inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 shadow-card hover:bg-surface-2';

export function ImportAppDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const fileRef = useRef<HTMLInputElement>(null);
  const [pkg, setPkg] = useState<unknown>(null);
  const [preview, setPreview] = useState<AppPackagePreview | null>(null);
  const [choices, setChoices] = useState<Choices>({});
  const [checks, setChecks] = useState<Record<string, Checked>>({});
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ id: string; kind: string; warnings: string[] } | null>(null);

  const runCheck = useCallback(
    async (dep: AppPackagePreviewDependency, itemId: string) => {
      if (!dep.layers && !dep.fieldsUsed) return;
      const res = await fetch('/api/portal/items/app-package/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dependency: stripPreview(dep), itemId }),
      });
      if (!res.ok) return;
      const body = (await res.json()) as Checked;
      setChecks((c) => ({ ...c, [`${dep.id}:${itemId}`]: body }));
    },
    [],
  );

  // Check the layers behind every dependency the preview already chose.
  useEffect(() => {
    if (!preview) return;
    for (const dep of preview.dependencies) {
      const c = choices[dep.id];
      if (c?.action === 'use' && !checks[`${dep.id}:${c.itemId}`]) void runCheck(dep, c.itemId);
    }
  }, [preview, choices, checks, runCheck]);

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error(t('appPackage.tooBig'));
      let parsed: unknown;
      try {
        parsed = JSON.parse(await file.text());
      } catch {
        throw new Error(t('appPackage.notJson'));
      }
      if ((parsed as { format?: unknown } | null)?.format !== APP_PACKAGE_FORMAT) {
        throw new Error(t('appPackage.notAnAppFile'));
      }
      const res = await fetch('/api/portal/items/app-package/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ package: parsed }),
      });
      if (!res.ok) throw new Error(await parseApiError(res, t('appPackage.readFailed')));
      const pv = (await res.json()) as AppPackagePreview;
      setPkg(parsed);
      setPreview(pv);
      setTitle(pv.title);
      setChoices(Object.fromEntries(pv.dependencies.map((d) => [d.id, d.defaultChoice])));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('appPackage.readFailed'));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function onImport() {
    if (!pkg || !preview) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/portal/items/app-package/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ package: pkg, choices, title }),
      });
      if (!res.ok) throw new Error(await parseApiError(res, t('appPackage.importFailed')));
      setDone((await res.json()) as { id: string; kind: string; warnings: string[] });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('appPackage.importFailed'));
    } finally {
      setBusy(false);
    }
  }

  function pick(dep: AppPackagePreviewDependency, value: string) {
    let next: AppPackageChoice;
    if (value === '__skip') next = { action: 'skip' };
    else if (value === '__create') next = { action: 'create' };
    else {
      next = { action: 'use', itemId: value };
      void runCheck(dep, value);
    }
    setChoices((c) => ({ ...c, [dep.id]: next }));
  }

  function pickLayer(dep: AppPackagePreviewDependency, layerKey: string, value: string) {
    setChoices((c) => {
      const cur = c[dep.id];
      if (cur?.action !== 'use') return c;
      const layerKeys = { ...(cur.layerKeys ?? {}) };
      if (value === '') delete layerKeys[layerKey];
      else layerKeys[layerKey] = value;
      return { ...c, [dep.id]: { ...cur, layerKeys } };
    });
  }

  return (
    <Dialog open onOpenChange={(o) => (!o ? onClose() : undefined)}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
        <DialogTitle>{t('appPackage.dialogTitle')}</DialogTitle>
        <DialogDescription>{t('appPackage.dialogIntro')}</DialogDescription>

        {done ? (
          <div className="space-y-3 text-sm">
            <p className="flex items-center gap-2 font-medium text-ink-0">
              <Check className="h-4 w-4 text-green-600" />
              {t(done.kind === 'template' ? 'appPackage.doneTemplate' : 'appPackage.doneApp')}
            </p>
            {done.warnings.length > 0 ? (
              <ul className="list-disc space-y-1 pl-5 text-xs text-ink-1">
                {done.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            ) : null}
            <DialogFooter>
              <button type="button" className={SECONDARY} onClick={onClose}>
                {t('common.close')}
              </button>
              <Link href={`/items/${done.id}`} className={PRIMARY}>
                {t('appPackage.openNew')}
              </Link>
            </DialogFooter>
          </div>
        ) : !preview ? (
          <div className="space-y-3">
            <label className="block text-xs font-medium text-ink-1">
              {t('appPackage.chooseFile')}
              <input
                ref={fileRef}
                type="file"
                accept=".json,application/json"
                disabled={busy}
                onChange={(e) => void onFile(e.target.files?.[0])}
                className="mt-1 block w-full text-xs"
              />
            </label>
            {busy ? <Loader2 className="h-4 w-4 animate-spin text-muted" /> : null}
            {error ? <p className="text-xs text-danger">{error}</p> : null}
            <DialogFooter>
              <button type="button" className={SECONDARY} onClick={onClose}>
                {t('common.cancel')}
              </button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-4">
            <label className="block text-xs font-medium text-ink-1">
              {t('appPackage.newName')}
              <input value={title} onChange={(e) => setTitle(e.target.value)} className={`${FIELD} mt-1`} maxLength={300} />
            </label>
            {preview.notes.length > 0 ? (
              <ul className="list-disc space-y-1 pl-5 text-xs text-muted">
                {preview.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            ) : null}
            {preview.dependencies.length === 0 ? (
              <p className="text-xs text-muted">{t('appPackage.noDependencies')}</p>
            ) : (
              <ul className="space-y-3">
                {preview.dependencies.map((dep) => (
                  <DependencyRow
                    key={dep.id}
                    dep={dep}
                    choice={choices[dep.id] ?? { action: 'skip' }}
                    checked={
                      choices[dep.id]?.action === 'use'
                        ? checks[`${dep.id}:${(choices[dep.id] as { itemId: string }).itemId}`]
                        : undefined
                    }
                    onPick={(v) => pick(dep, v)}
                    onPickLayer={(k, v) => pickLayer(dep, k, v)}
                  />
                ))}
              </ul>
            )}
            <p className="text-xs text-muted">{t('appPackage.skipExplain')}</p>
            {error ? <p className="text-xs text-danger">{error}</p> : null}
            <DialogFooter>
              <button type="button" className={SECONDARY} onClick={onClose}>
                {t('common.cancel')}
              </button>
              <button type="button" className={PRIMARY} disabled={busy || title.trim() === ''} onClick={() => void onImport()}>
                {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                {t('appPackage.importAction')}
              </button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The dependency as the file held it, without what the preview added. */
function stripPreview(dep: AppPackagePreviewDependency) {
  const { defaultChoice: _d, candidates: _c, ...rest } = dep;
  void _d;
  void _c;
  return rest;
}

function DependencyRow({
  dep,
  choice,
  checked,
  onPick,
  onPickLayer,
}: {
  dep: AppPackagePreviewDependency;
  choice: AppPackageChoice;
  checked: Checked | undefined;
  onPick: (value: string) => void;
  onPickLayer: (layerKey: string, value: string) => void;
}) {
  const t = useT();
  const value = choice.action === 'use' ? choice.itemId : choice.action === 'create' ? '__create' : '__skip';
  const layerKeys = choice.action === 'use' ? (choice.layerKeys ?? {}) : {};
  return (
    <li className="rounded-md border border-border p-3">
      <div className="mb-2 flex flex-wrap items-baseline gap-2">
        <span className="text-sm font-medium text-ink-0">
          {dep.unavailable ? t('appPackage.unavailable') : dep.title || t('appPackage.untitled')}
        </span>
        {!dep.unavailable ? <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted">{dep.type}</span> : null}
      </div>
      <select value={value} onChange={(e) => onPick(e.target.value)} className={FIELD} aria-label={dep.title}>
        {dep.included ? <option value="__create">{t('appPackage.createFromFile')}</option> : null}
        <option value="__skip">{t('appPackage.skip')}</option>
        {dep.candidates.map((c) => (
          <option key={c.id} value={c.id}>
            {t('appPackage.useExisting', { title: c.title })}
          </option>
        ))}
      </select>
      {choice.action === 'use' && checked ? (
        <ul className="mt-2 space-y-1.5 text-xs">
          {dep.fieldsUsed?.map((u) => {
            const forced = layerKeys[u.layerKey];
            const auto = checked.check.find((c) => c.layerKey === u.layerKey);
            const matchedKey = forced ?? auto?.matchedLayerKey ?? null;
            const target = checked.layers.find((l) => l.key === matchedKey);
            const have = new Set((target?.fields ?? []).map((f) => f.name.toLowerCase()));
            const missing = target ? u.fields.filter((f) => !have.has(f.toLowerCase())) : [];
            const fromLabel = dep.layers?.find((l) => l.key === u.layerKey)?.label ?? u.layerKey;
            return (
              <li key={u.layerKey}>
                {matchedKey === null ? (
                  <div className="flex flex-wrap items-center gap-2 text-warn">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    <span>{t('appPackage.noMatchingLayer', { layer: fromLabel })}</span>
                    <select
                      value=""
                      onChange={(e) => onPickLayer(u.layerKey, e.target.value)}
                      className={`${FIELD} w-auto`}
                      aria-label={fromLabel}
                    >
                      <option value="">{t('appPackage.skipLayer')}</option>
                      {checked.layers.map((l) => (
                        <option key={l.key} value={l.key}>
                          {l.label}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : missing.length > 0 ? (
                  <p className="flex items-start gap-2 text-warn">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{t('appPackage.missingFields', { layer: target?.label ?? fromLabel, fields: missing.join(', ') })}</span>
                  </p>
                ) : (
                  <p className="flex items-center gap-2 text-muted">
                    <Check className="h-3.5 w-3.5" />
                    {t('appPackage.fieldsFound', { layer: target?.label ?? fromLabel })}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
}
