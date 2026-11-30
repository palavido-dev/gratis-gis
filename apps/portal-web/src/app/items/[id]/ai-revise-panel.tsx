// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, Wand2 } from 'lucide-react';
import { useAiConfigured } from '@/lib/ai-status';
import { useT } from '@/lib/i18n/locale-context';

interface StyleValue {
  kind: 'simple' | 'class-breaks' | 'unique-values';
  field?: string;
  classes?: number;
}

interface Raised {
  field: string;
  unit: 'meters' | 'feet' | 'scaled';
  multiplier: number;
}

type Change =
  | { scope: 'app'; what: 'widget-added' | 'widget-removed'; widget: string }
  | { scope: 'item'; what: 'title'; before: string; after: string }
  | { scope: 'map'; what: 'pitch' | 'bearing'; before: number; after: number }
  | { scope: 'layer'; layerId: string; layerTitle: string; what: 'color'; before: string; after: string }
  | { scope: 'layer'; layerId: string; layerTitle: string; what: 'style'; before: StyleValue; after: StyleValue }
  | { scope: 'layer'; layerId: string; layerTitle: string; what: 'extrusion'; before: Raised | null; after: Raised | null };

interface Note {
  source: 'model' | 'server';
  text: string;
}

interface Preview {
  baseUpdatedAt: string;
  revision: Record<string, unknown>;
  changes: Change[];
  notes: Note[];
}

/**
 * Ask for a change to this map in words. The change comes back as a
 * list of every value that would change; approving writes it to this
 * same map, so its links and shares keep working.
 */
export function AiRevisePanel({ itemId, kind = 'map' }: { itemId: string; kind?: 'map' | 'app' }) {
  const t = useT();
  const router = useRouter();
  const aiConfigured = useAiConfigured();
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [done, setDone] = useState(false);
  // What undo needs, from the change just made. Gone once it is used or the page is left.
  const [undoInfo, setUndoInfo] = useState<{ snapshotId: string; updatedAt: string } | null>(null);
  const [undone, setUndone] = useState(false);
  const [applied, setApplied] = useState<Change[] | null>(null);
  const [differed, setDiffered] = useState(false);

  /** One line for a change, in the person's language and with the layer's own name. */
  function describe(change: Change): string {
    const style = (value: StyleValue) =>
      value.kind === 'class-breaks'
        ? t('aiRevise.styleClasses', { classes: value.classes ?? 0, field: value.field ?? '' })
        : value.kind === 'unique-values'
          ? t('aiRevise.styleUnique', { field: value.field ?? '' })
          : t('aiRevise.styleSimple');
    if (change.scope === 'app') {
      const key = `aiRevise.widget${change.widget
        .split('-')
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join('')}`;
      return t(change.what === 'widget-added' ? 'aiRevise.changeWidgetAdded' : 'aiRevise.changeWidgetRemoved', {
        widget: t(key as never),
      });
    }
    switch (change.what) {
      case 'title':
        return t('aiRevise.changeTitle', { before: change.before, after: change.after });
      case 'pitch':
        return t('aiRevise.changePitch', { before: change.before, after: change.after });
      case 'bearing':
        return t('aiRevise.changeBearing', { before: change.before, after: change.after });
      case 'color':
        return t('aiRevise.changeColor', { layer: change.layerTitle, before: change.before, after: change.after });
      case 'style':
        return t('aiRevise.changeStyle', {
          layer: change.layerTitle,
          before: style(change.before),
          after: style(change.after),
        });
      case 'extrusion': {
        const raised = (value: Raised | null) =>
          value
            ? t('aiRevise.raisedBy', {
                field: value.field,
                unit:
                  value.unit === 'feet'
                    ? t('aiRevise.unitFeet')
                    : value.unit === 'scaled'
                      ? t('aiRevise.unitScaled', { multiplier: value.multiplier })
                      : t('aiRevise.unitMeters'),
              })
            : t('aiRevise.flat');
        return t('aiRevise.changeExtrusion', {
          layer: change.layerTitle,
          before: raised(change.before),
          after: raised(change.after),
        });
      }
    }
  }

  async function call<T>(path: string, payload: unknown): Promise<T | null> {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as T & { message?: string };
    if (res.ok) return body;
    if (res.status === 409) {
      // The map was saved by someone else, so this change would only fail again.
      setPreview(null);
      setError(t('aiRevise.conflict'));
      return null;
    }
    setError(typeof body.message === 'string' ? body.message : t('aiRevise.failed'));
    return null;
  }

  async function ask() {
    const text = instruction.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    setDone(false);
    setApplied(null);
    setDiffered(false);
    setPreview(null);
    try {
      setPreview(await call<Preview>('/api/portal/ai/revise/preview', { itemId, instruction: text }));
    } catch {
      setError(t('aiRevise.failed'));
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    if (!preview || busy) return;
    setBusy(true);
    setError(null);
    try {
      const body = await call<{ itemId: string; changes: Change[]; snapshotId: string | null; updatedAt: string }>('/api/portal/ai/revise/approve', {
        itemId,
        revision: preview.revision,
        baseUpdatedAt: preview.baseUpdatedAt,
      });
      if (body) {
        // Class breaks are measured again on approve. If the data moved, say so
        // and show what was saved.
        const same = JSON.stringify(body.changes) === JSON.stringify(preview.changes);
        setDiffered(!same);
        setApplied(same ? null : body.changes);
        setPreview(null);
        setInstruction('');
        setDone(true);
        setUndone(false);
        setUndoInfo(body.snapshotId ? { snapshotId: body.snapshotId, updatedAt: body.updatedAt } : null);
        router.refresh();
      }
    } catch {
      setError(t('aiRevise.failed'));
    } finally {
      setBusy(false);
    }
  }

  /** Put the item back as it was before the change just made. */
  async function undo() {
    if (!undoInfo || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/portal/ai/revise/undo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ itemId, snapshotId: undoInfo.snapshotId, baseUpdatedAt: undoInfo.updatedAt }),
      });
      if (res.ok) {
        setUndoInfo(null);
        setDone(false);
        setDiffered(false);
        setApplied(null);
        setUndone(true);
        router.refresh();
      } else {
        // Saved by someone else since, so undo would overwrite their work.
        setUndoInfo(null);
        setError(res.status === 409 ? t('aiRevise.undoConflict') : t('aiRevise.failed'));
      }
    } catch {
      setError(t('aiRevise.failed'));
    } finally {
      setBusy(false);
    }
  }

  if (aiConfigured !== true) return null;

  return (
    <section className="mb-6 rounded-lg border border-border bg-surface-1 p-4 shadow-card">
      <div className="mb-2 flex items-center gap-2">
        <Wand2 className="h-4 w-4 text-accent" />
        <h2 className="text-sm font-medium text-ink-0">{t(kind === 'app' ? 'aiRevise.titleApp' : 'aiRevise.title')}</h2>
      </div>
      <p className="mb-3 text-xs text-muted">{t(kind === 'app' ? 'aiRevise.introApp' : 'aiRevise.intro')}</p>
      <textarea
        value={instruction}
        onChange={(e) => setInstruction(e.target.value)}
        disabled={preview !== null}
        maxLength={2000}
        rows={2}
        placeholder={t(kind === 'app' ? 'aiRevise.placeholderApp' : 'aiRevise.placeholder')}
        className="w-full resize-y rounded-md border border-border bg-surface-1 px-2 py-1.5 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
      />
      {preview === null ? (
        <button
          type="button"
          onClick={() => void ask()}
          disabled={busy || instruction.trim().length === 0}
          className="mt-2 inline-flex h-8 items-center gap-1 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          {t('aiRevise.ask')}
        </button>
      ) : (
        <div className="mt-3 space-y-3">
          {preview.changes.length > 0 ? (
            <ul className="space-y-1 text-xs text-ink-0">
              {preview.changes.map((change, index) => (
                <li key={`${index}-${change.what}`}>
                  {describe(change)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-ink-1">{t('aiRevise.noChange')}</p>
          )}
          {preview.notes.length > 0 ? (
            <div role="note">
              <p className="text-xs font-medium text-ink-0">{t('buildPage.couldNotDo')}</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-ink-1">
                {preview.notes.map((note, index) => (
                  <li key={`${index}-${note.text}`}>{note.text}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void approve()}
              disabled={busy || preview.changes.length === 0}
              className="inline-flex h-8 items-center gap-1 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {t('aiRevise.apply')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setPreview(null)}
              className="h-8 rounded-md border border-border px-3 text-xs text-ink-0 hover:bg-surface-2"
            >
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}
      {done ? (
        <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-ink-1">
          {t(kind === 'app' ? 'aiRevise.doneApp' : 'aiRevise.done')}
          {undoInfo ? (
            <button
              type="button"
              onClick={() => void undo()}
              disabled={busy}
              className="rounded-md border border-border px-2 py-1 text-xs text-ink-0 hover:bg-surface-2 disabled:opacity-50"
            >
              {t('aiRevise.undo')}
            </button>
          ) : null}
        </p>
      ) : null}
      {undone ? <p className="mt-2 text-xs text-ink-1">{t('aiRevise.undone')}</p> : null}
      {differed && applied ? (
        <div role="note" className="mt-2">
          <p className="text-xs text-ink-0">{t('aiRevise.differed')}</p>
          <ul className="mt-1 space-y-1 text-xs text-ink-1">
            {applied.map((change, index) => (
              <li key={`${index}-${change.what}`}>{describe(change)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {error ? <p className="mt-2 text-sm text-ink-0">{error}</p> : null}
    </section>
  );
}
