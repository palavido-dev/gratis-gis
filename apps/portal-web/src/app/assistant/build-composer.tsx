// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { Mic, Square } from 'lucide-react';

import { useT } from '@/lib/i18n/locale-context';

import { BuildPlanEditor, type PlanNote, type WirePlan } from './build-plan-editor';

interface BuiltItem {
  id: string;
  type: string;
  title: string;
}

interface BuildResponse {
  summary: string;
  created: BuiltItem[];
  /** What was asked for and not done. Always shown, never dropped. */
  notDone: PlanNote[];
}

interface ClarifyQuestion {
  id: string;
  text: string;
  choices: string[];
}

type PreviewResponse =
  | { kind: 'plan'; plan: WirePlan; notes: PlanNote[] }
  | { kind: 'questions'; questions: ClarifyQuestion[] };

const TYPE_LABEL: Record<string, string> = {
  data_layer: 'Data layer',
  map: 'Map',
  form: 'Form',
  web_app: 'Web app',
};

type SpeechCtor = new () => {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};

function speechCtor(): SpeechCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as Window & {
    SpeechRecognition?: SpeechCtor;
    webkitSpeechRecognition?: SpeechCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * Build is refused on this portal. Everyone is told so up front;
 * `reason` is only sent for an admin, who also gets the fix.
 */
export interface BuildOff {
  isAdmin: boolean;
  reason: 'env' | 'public-testing' | null;
}

/**
 * One description, spoken or typed, becomes the layers, map,
 * form, and app the model planned. The microphone uses the
 * browser's speech engine and only fills the text box.
 */
export function BuildComposer({ off = null }: { off?: BuildOff | null }) {
  const t = useT();
  const [instruction, setInstruction] = useState('');
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BuildResponse | null>(null);
  // The plan the model proposed, being looked at and edited. Nothing exists yet.
  const [draft, setDraft] = useState<{ plan: WirePlan; notes: PlanNote[] } | null>(null);
  // Questions the model asked before it would plan, and what was typed so far.
  const [questions, setQuestions] = useState<ClarifyQuestion[] | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [speechNote, setSpeechNote] = useState<string | null>(null);
  const recognition = useRef<{ stop: () => void } | null>(null);

  function toggleMic() {
    if (recognition.current) {
      recognition.current.stop();
      recognition.current = null;
      setListening(false);
      return;
    }
    const Ctor = speechCtor();
    if (!Ctor) {
      setSpeechNote('This browser has no speech recognition. Type the description instead.');
      return;
    }
    const rec = new Ctor();
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = (event) => {
      const said = event.results[0]?.[0]?.transcript ?? '';
      if (said) {
        setInstruction((prev) => (prev ? `${prev.trim()} ${said}` : said));
      }
    };
    rec.onerror = () => {
      recognition.current = null;
      setListening(false);
    };
    rec.onend = () => {
      recognition.current = null;
      setListening(false);
    };
    recognition.current = rec;
    setListening(true);
    setSpeechNote(null);
    try {
      rec.start();
    } catch {
      setListening(false);
      setSpeechNote('The microphone did not start. Type the description instead.');
    }
  }

  /** Post JSON and read the answer, or the sentence to show when it fails. */
  async function call<T>(path: string, payload: unknown): Promise<T | null> {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as T & {
      message?: string;
      code?: string;
      providerStatus?: number;
      providerMessage?: string;
    };
    if (res.ok) return body;
    // An admin also gets what the provider said, such as a rejected
    // setting, so there is no need to read the server log.
    const providerNote = body.providerMessage
      ? ` ${t('buildPage.providerSaid', {
          message: body.providerMessage,
          status: body.providerStatus ?? '',
        })}`
      : '';
    setError(
      body.code === 'ai_not_configured'
        ? 'An organization admin needs to connect an AI provider before this can build anything.'
        : `${body.message || 'The build did not finish.'}${providerNote}`,
    );
    return null;
  }

  /** Ask for a plan, or for the answers the model wants first. Creates nothing. */
  async function submit(withAnswers = false) {
    const text = instruction.trim();
    if (!text || busy) return;
    let given = withAnswers
      ? (questions ?? [])
          .map((q) => ({ question: q.text, answer: (answers[q.id] ?? '').trim() }))
          .filter((entry) => entry.answer)
      : [];
    // Skipping every question still has to stop the model asking again.
    if (withAnswers && given.length === 0) {
      given = [{ question: 'Anything else to know?', answer: 'Use your best judgment.' }];
    }
    setBusy(true);
    setError(null);
    setResult(null);
    setDraft(null);
    try {
      const body = await call<PreviewResponse>('/api/portal/ai/build/preview', {
        instruction: text,
        ...(given.length > 0 ? { answers: given } : {}),
      });
      if (body?.kind === 'questions') {
        setQuestions(body.questions);
        setAnswers({});
      } else if (body) {
        setQuestions(null);
        setDraft({ plan: body.plan, notes: body.notes ?? [] });
      }
    } catch {
      setError('The build did not finish.');
    } finally {
      setBusy(false);
    }
  }

  /** Build what the person approved, with their edits. */
  async function approve() {
    if (!draft || busy) return;
    setBusy(true);
    setError(null);
    try {
      const body = await call<{
        summary?: string;
        created?: BuiltItem[];
        notDone?: PlanNote[];
      }>('/api/portal/ai/build/approve', { plan: draft.plan });
      if (body) {
        setResult({
          summary: body.summary || 'Created.',
          created: body.created ?? [],
          notDone: Array.isArray(body.notDone) ? body.notDone : [],
        });
        setDraft(null);
      }
    } catch {
      setError('The build did not finish.');
    } finally {
      setBusy(false);
    }
  }

  const disabled = off !== null;
  return (
    <div className="space-y-6">
      {off ? (
        <div
          role="status"
          className="rounded-md border border-warn/30 bg-warn/5 px-3 py-2 text-sm text-ink-1"
        >
          <p className="font-medium text-ink-0">{t('buildPage.buildOff')}</p>
          {off.isAdmin && off.reason ? (
            <p className="mt-1">
              {off.reason === 'env'
                ? t('buildPage.buildOffEnv')
                : t('buildPage.buildOffPublicTesting')}{' '}
              <a
                href="https://github.com/palavido-dev/gratis-gis/blob/main/docs/llm-integration.md"
                target="_blank"
                rel="noreferrer"
                className="text-accent underline"
              >
                {t('buildPage.buildOffDocs')}
              </a>
            </p>
          ) : null}
        </div>
      ) : null}
      <label className="block text-sm font-medium text-ink-0" htmlFor="build-instruction">
        Describe what you want
      </label>
      <textarea
        id="build-instruction"
        value={instruction}
        disabled={disabled || questions !== null}
        onChange={(event) => setInstruction(event.target.value)}
        rows={5}
        maxLength={4000}
        placeholder="A map of park benches, a form to report a broken bench, and an app that shows both."
        className="w-full rounded-md border border-border bg-surface-0 px-3 py-2 text-sm text-ink-0"
      />
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={toggleMic}
          disabled={disabled}
          className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-ink-0 hover:bg-surface-2 disabled:opacity-50"
        >
          {listening ? <Square className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
          {listening ? 'Listening…' : 'Speak'}
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={
            disabled ||
            busy ||
            draft !== null ||
            questions !== null ||
            instruction.trim().length === 0
          }
          className="rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground disabled:opacity-50"
        >
          {busy && !draft ? t('buildPage.planning') : t('buildPage.planIt')}
        </button>
      </div>
      {speechNote ? <p className="text-sm text-muted">{speechNote}</p> : null}
      {questions ? (
        <section className="space-y-3 rounded-md border border-border bg-surface-1 p-4">
          <h2 className="text-sm font-medium text-ink-0">{t('buildPage.questionsTitle')}</h2>
          <p className="text-sm text-muted">{t('buildPage.questionsHint')}</p>
          {questions.map((q) => (
            <div key={q.id} className="space-y-1">
              <label htmlFor={`build-${q.id}`} className="block text-sm text-ink-0">
                {q.text}
              </label>
              {q.choices.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {q.choices.map((choice) => (
                    <button
                      key={choice}
                      type="button"
                      aria-pressed={answers[q.id] === choice}
                      onClick={() => setAnswers({ ...answers, [q.id]: choice })}
                      className={`rounded-md border px-2 py-1 text-sm ${
                        answers[q.id] === choice
                          ? 'border-accent bg-accent/10 text-ink-0'
                          : 'border-border text-ink-1 hover:bg-surface-2'
                      }`}
                    >
                      {choice}
                    </button>
                  ))}
                </div>
              ) : null}
              <input
                id={`build-${q.id}`}
                type="text"
                value={answers[q.id] ?? ''}
                maxLength={300}
                placeholder={t('buildPage.questionAnswer')}
                onChange={(event) => setAnswers({ ...answers, [q.id]: event.target.value })}
                className="w-full rounded-md border border-border bg-surface-0 px-3 py-2 text-sm text-ink-0"
              />
            </div>
          ))}
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void submit(true)}
              className="rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground disabled:opacity-50"
            >
              {busy ? t('buildPage.planning') : t('buildPage.questionsSubmit')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setQuestions(null);
                setAnswers({});
              }}
              className="rounded-md border border-border px-3 py-2 text-sm text-ink-0 hover:bg-surface-2"
            >
              {t('common.cancel')}
            </button>
          </div>
        </section>
      ) : null}
      {draft ? (
        <BuildPlanEditor
          plan={draft.plan}
          notes={draft.notes}
          busy={busy}
          onChange={(plan) => setDraft({ ...draft, plan })}
          onApprove={() => void approve()}
          onDiscard={() => setDraft(null)}
        />
      ) : null}
      {error ? <p className="text-sm text-ink-0">{error}</p> : null}
      {result ? (
        <div className="rounded-md border border-border bg-surface-1 p-4">
          <p className="text-sm text-ink-0">{result.summary}</p>
          <ul className="mt-3 space-y-2">
            {result.created.map((item) => (
              <li key={item.id}>
                <Link href={`/items/${item.id}`} className="text-sm text-accent underline">
                  {TYPE_LABEL[item.type] ?? item.type}: {item.title}
                </Link>
              </li>
            ))}
          </ul>
          {result.notDone.length > 0 ? (
            <div role="note" className="mt-4 border-t border-border pt-3">
              <p className="text-sm font-medium text-ink-0">{t('buildPage.couldNotDo')}</p>
              <p className="mt-1 text-sm text-muted">{t('buildPage.couldNotDoHint')}</p>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-0">
                {result.notDone.map((note, index) => (
                  <li key={`${index}-${note.text}`}>{note.text}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
