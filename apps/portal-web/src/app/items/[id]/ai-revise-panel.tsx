// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, Wand2 } from 'lucide-react';
import { useAiConfigured } from '@/lib/ai-status';
import { useT } from '@/lib/i18n/locale-context';

interface Change {
  path: string;
  before: unknown;
  after: unknown;
}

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

function show(value: unknown): string {
  if (value === undefined) return '(none)';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/**
 * Ask for a change to this map in words. The change comes back as a
 * list of every value that would change; approving writes it to this
 * same map, so its links and shares keep working.
 */
export function AiRevisePanel({ itemId }: { itemId: string }) {
  const t = useT();
  const router = useRouter();
  const aiConfigured = useAiConfigured();
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [done, setDone] = useState(false);

  async function call<T>(path: string, payload: unknown): Promise<T | null> {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as T & { message?: string };
    if (res.ok) return body;
    setError(typeof body.message === 'string' ? body.message : t('aiRevise.failed'));
    return null;
  }

  async function ask() {
    const text = instruction.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    setDone(false);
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
      const body = await call<{ itemId: string }>('/api/portal/ai/revise/approve', {
        itemId,
        revision: preview.revision,
        baseUpdatedAt: preview.baseUpdatedAt,
      });
      if (body) {
        setPreview(null);
        setInstruction('');
        setDone(true);
        router.refresh();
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
        <h2 className="text-sm font-medium text-ink-0">{t('aiRevise.title')}</h2>
      </div>
      <p className="mb-3 text-xs text-muted">{t('aiRevise.intro')}</p>
      <textarea
        value={instruction}
        onChange={(e) => setInstruction(e.target.value)}
        disabled={preview !== null}
        maxLength={2000}
        rows={2}
        placeholder={t('aiRevise.placeholder')}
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
              {preview.changes.map((change) => (
                <li key={change.path} className="font-mono">
                  {change.path}: {show(change.before)} → {show(change.after)}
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
      {done ? <p className="mt-2 text-xs text-ink-1">{t('aiRevise.done')}</p> : null}
      {error ? <p className="mt-2 text-sm text-ink-0">{error}</p> : null}
    </section>
  );
}
