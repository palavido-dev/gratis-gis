// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * The assistant chat drawer. One conversation, held in this tab's memory
 * and sent back to the server with each question (nothing is stored
 * there). It lives at the layout level so it survives route changes, and
 * it is offered only when an admin turned the assistant on and the model
 * can call tools. The page the person is on goes along as a hint (an item
 * id, never page content), and the server checks they can read it.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { Bot, Send, SquarePen, X } from 'lucide-react';

import { useAssistantChatAvailable } from '@/lib/ai-status';
import { useT } from '@/lib/i18n/locale-context';

interface Step {
  tool: string;
  arguments: string;
  ok: boolean;
}

interface Turn {
  role: 'user' | 'assistant';
  text: string;
  steps?: Step[];
  features?: Array<{ id: string }>;
  note?: string | null;
}

interface DrawerContextValue {
  open: boolean;
  toggle: () => void;
  close: () => void;
}

const DrawerContext = createContext<DrawerContextValue | null>(null);

export function useAssistantDrawer(): DrawerContextValue {
  const ctx = useContext(DrawerContext);
  if (!ctx) throw new Error('useAssistantDrawer outside provider');
  return ctx;
}

// The server's limits, checked here so the person is told before sending.
const MESSAGES_MAX = 20;
const TOTAL_BYTES = 24_000;
const MESSAGE_CHARS = 4000;

const UUID = /^\/items\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;

const STEP_KEYS: Record<string, string> = {
  describe_layer: 'chatDrawer.stepDescribeLayer',
  query_features: 'chatDrawer.stepQuery',
  aggregate_features: 'chatDrawer.stepAggregate',
  find_features: 'chatDrawer.stepFind',
  get_feature: 'chatDrawer.stepFeature',
  list_items: 'chatDrawer.stepList',
  get_item: 'chatDrawer.stepItem',
  describe_map: 'chatDrawer.stepMap',
  read_layer_features: 'chatDrawer.stepRead',
};

function bytes(turns: readonly Turn[]): number {
  return turns.reduce((n, m) => n + new TextEncoder().encode(m.text.trim()).length, 0);
}

export function AssistantDrawerProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const value = useMemo<DrawerContextValue>(
    () => ({ open, toggle: () => setOpen((o) => !o), close: () => setOpen(false) }),
    [open],
  );
  return (
    <DrawerContext.Provider value={value}>
      {children}
      <AssistantPanel open={open} onClose={() => setOpen(false)} />
    </DrawerContext.Provider>
  );
}

/** The top-bar button. Renders nothing unless the assistant is on and can use tools. */
export function AssistantButton() {
  const t = useT();
  const available = useAssistantChatAvailable();
  const { open, toggle } = useAssistantDrawer();
  if (!available) return null;
  return (
    <button
      type="button"
      onClick={toggle}
      title={t('chatDrawer.buttonTitle')}
      aria-label={t('chatDrawer.openLabel')}
      aria-expanded={open}
      className="inline-flex h-9 w-9 items-center justify-center rounded-md text-muted hover:bg-surface-2"
    >
      <Bot className="h-4 w-4" />
    </button>
  );
}

function AssistantPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const available = useAssistantChatAvailable();
  const pathname = usePathname();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // A different person or organization signing in must never inherit this conversation.
  const { data: session } = useSession();
  const who = session?.user as { id?: string; email?: string | null; orgId?: string } | undefined;
  const identity = `${who?.id ?? who?.email ?? ''}|${who?.orgId ?? ''}`;
  const lastIdentity = useRef(identity);
  useEffect(() => {
    if (lastIdentity.current !== identity) {
      lastIdentity.current = identity;
      setTurns([]);
      setDraft('');
      setError(null);
    }
  }, [identity]);

  const contextItemId = UUID.exec(pathname ?? '')?.[1] ?? null;
  const full = turns.length >= MESSAGES_MAX - 1 || bytes(turns) > TOTAL_BYTES - 6000;

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [turns, busy]);

  const send = useCallback(async () => {
    const text = draft.trim();
    if (!text || busy || full || text.length > MESSAGE_CHARS) return;
    const next: Turn[] = [...turns, { role: 'user', text }];
    setTurns(next);
    setDraft('');
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/portal/ai/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: next.map((m) => ({ role: m.role, text: m.text })),
          ...(contextItemId ? { context: { itemId: contextItemId } } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        answer?: string;
        steps?: Step[];
        features?: Array<{ id: string }>;
        note?: string | null;
        message?: string;
      };
      if (!res.ok || typeof body.answer !== 'string') {
        // Drop the question so the history still alternates, and give the text back to edit.
        setTurns(turns);
        setDraft(text);
        setError(typeof body.message === 'string' && body.message ? body.message : t('chatDrawer.error'));
        return;
      }
      setTurns([
        ...next,
        { role: 'assistant', text: body.answer, steps: body.steps ?? [], features: body.features ?? [], note: body.note ?? null },
      ]);
    } catch {
      setTurns(turns);
      setDraft(text);
      setError(t('chatDrawer.error'));
    } finally {
      setBusy(false);
    }
  }, [draft, busy, full, turns, contextItemId, t]);

  if (!open || !available) return null;
  return (
    <aside
      role="complementary"
      aria-label={t('chatDrawer.title')}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      className="fixed bottom-0 right-0 top-0 z-30 flex w-full max-w-md flex-col border-l border-border bg-surface-1 shadow-xl"
    >
      <header className="flex items-center justify-between border-b border-border px-4 py-3 pt-[calc(0.75rem+env(safe-area-inset-top))]">
        <h2 className="text-sm font-semibold text-ink-0">{t('chatDrawer.title')}</h2>
        <div className="flex items-center gap-1">
          {turns.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setTurns([]);
                setError(null);
              }}
              disabled={busy}
              title={t('chatDrawer.newChat')}
              aria-label={t('chatDrawer.newChat')}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted hover:bg-surface-2 disabled:opacity-50"
            >
              <SquarePen className="h-4 w-4" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            title={t('chatDrawer.close')}
            aria-label={t('chatDrawer.close')}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted hover:bg-surface-2"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </header>

      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4" aria-live="polite">
        {turns.length === 0 ? <p className="text-sm text-muted">{t('chatDrawer.intro')}</p> : null}
        {turns.map((m, i) =>
          m.role === 'user' ? (
            <div key={i} className="ml-8 rounded-md bg-surface-2 px-3 py-2 text-sm text-ink-0">
              <p className="whitespace-pre-wrap break-words">{m.text}</p>
            </div>
          ) : (
            <div key={i} className="mr-4 text-sm text-ink-0">
              <p className="whitespace-pre-wrap break-words">{m.text}</p>
              {m.note ? <p className="mt-1 text-xs text-muted">{m.note}</p> : null}
              {m.features && m.features.length > 0 ? (
                <p className="mt-2 text-xs text-ink-1">
                  {t('chatDrawer.rowsNamed')}:{' '}
                  {m.features.map((f) => (
                    <span key={f.id} className="mr-1 inline-block rounded border border-border px-1 font-mono">
                      {f.id}
                    </span>
                  ))}
                </p>
              ) : null}
              {m.steps && m.steps.length > 0 ? (
                <details className="mt-2 text-xs text-muted">
                  <summary className="cursor-pointer text-ink-1">{t('chatDrawer.how')}</summary>
                  <ol className="mt-2 list-decimal space-y-1 pl-5">
                    {m.steps.map((step, n) => (
                      <li key={`${step.tool}-${n}`}>
                        {STEP_KEYS[step.tool] ? t(STEP_KEYS[step.tool]!) : step.tool}
                        {step.ok ? '' : ` (${t('chatDrawer.stepFailed')})`}
                        <code className="mt-0.5 block break-all rounded bg-surface-2 px-1 py-0.5">{step.arguments}</code>
                      </li>
                    ))}
                  </ol>
                </details>
              ) : null}
            </div>
          ),
        )}
        {busy ? <p className="text-sm text-muted">{t('chatDrawer.working')}</p> : null}
        {error ? (
          <p role="alert" className="text-sm text-ink-0">
            {error}
          </p>
        ) : null}
        <div ref={endRef} />
      </div>

      <footer className="space-y-2 border-t border-border px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
        {contextItemId ? <p className="text-xs text-muted">{t('chatDrawer.pageContext')}</p> : null}
        {full ? <p className="text-xs text-muted">{t('chatDrawer.full')}</p> : null}
        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            rows={2}
            maxLength={MESSAGE_CHARS}
            disabled={full}
            placeholder={t('chatDrawer.placeholder')}
            aria-label={t('chatDrawer.placeholder')}
            className="min-h-[2.5rem] flex-1 resize-none rounded-md border border-border bg-surface-0 px-3 py-2 text-sm text-ink-0 disabled:opacity-50"
          />
          <button
            type="button"
            onClick={() => void send()}
            disabled={busy || full || draft.trim().length === 0}
            aria-label={t('chatDrawer.send')}
            title={t('chatDrawer.send')}
            className="inline-flex h-10 w-10 items-center justify-center rounded-md bg-accent text-accent-foreground disabled:opacity-50"
          >
            <Send className="h-4 w-4" />
          </button>
        </div>
      </footer>
    </aside>
  );
}
