// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Mic, Square } from 'lucide-react';

interface LayerChoice {
  id: string;
  label: string;
}

interface LayerItem {
  id: string;
  title: string;
}

interface AskHit {
  id: string;
  attributes: Record<string, string>;
}

interface AskResponse {
  answer: string;
  layerId: string;
  sampled: number;
  features: AskHit[];
}

/** The tool-backed answer: computed over the whole layer, with the steps that were run. */
interface ToolAskResponse {
  answer: string;
  steps: Array<{ tool: string; arguments: string; ok: boolean }>;
  features: Array<{ id: string }>;
  calls: number;
  note: string | null;
}

const STEP_LABELS: Record<string, string> = {
  describe_layer: 'Looked at the layer and its fields',
  query_features: 'Read rows',
  aggregate_features: 'Counted or summed rows',
  find_features: 'Looked up by name',
  get_feature: 'Read one feature',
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
 * Ask about rows on a data layer. The server sends a short
 * sample of attribute text to the configured model and only
 * returns ids from that sample.
 */
export function LayerAsk() {
  const [items, setItems] = useState<LayerItem[] | null>(null);
  // Sub-layers of the chosen item, read when it is chosen.
  const [layers, setLayers] = useState<LayerChoice[] | null>(null);
  const [itemId, setItemId] = useState('');
  const [layerId, setLayerId] = useState('');
  const [question, setQuestion] = useState('');
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [speechNote, setSpeechNote] = useState<string | null>(null);
  const [result, setResult] = useState<AskResponse | null>(null);
  const [toolResult, setToolResult] = useState<ToolAskResponse | null>(null);
  // True when an admin has turned the data assistant on and the model can call tools.
  const [toolsMode, setToolsMode] = useState(false);
  const recognition = useRef<{ stop: () => void } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/portal/ai/status');
        const body = res.ok
          ? ((await res.json()) as { chat?: { enabled?: boolean; tools?: boolean } })
          : null;
        if (!cancelled) setToolsMode(body?.chat?.enabled === true && body.chat.tools === true);
      } catch {
        // Stay on the sampled ask.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // The lite list (no `full=1`): the picker needs titles only.
        // The full list sent every item's whole data, which for older
        // layers embeds the features, and stopped at the 30 most
        // recent, so older layers could not be asked about at all.
        // The sub-layers are read for the one item that is chosen.
        const res = await fetch('/api/portal/items?type=data_layer&limit=1000');
        if (!res.ok) {
          if (!cancelled) setItems([]);
          return;
        }
        const rows = (await res.json()) as Array<{ id: string; title: string }>;
        if (cancelled) return;
        const next = rows
          .map((row) => ({ id: row.id, title: row.title }))
          .sort((a, b) => a.title.localeCompare(b.title));
        setItems(next);
        const first = next[0];
        if (first) setItemId(first.id);
      } catch {
        if (!cancelled) setItems([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!itemId) return;
    let cancelled = false;
    setLayers(null);
    setLayerId('');
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${encodeURIComponent(itemId)}`);
        const body = res.ok
          ? ((await res.json()) as {
              data?: { layers?: Array<{ id?: string; label?: string }> };
            })
          : null;
        if (cancelled) return;
        const next = (body?.data?.layers ?? [])
          .filter((layer): layer is { id: string; label?: string } => typeof layer.id === 'string')
          .map((layer) => ({ id: layer.id, label: layer.label || layer.id }));
        setLayers(next);
        if (next[0]) setLayerId(next[0].id);
      } catch {
        if (!cancelled) setLayers([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [itemId]);

  function toggleMic() {
    if (recognition.current) {
      recognition.current.stop();
      recognition.current = null;
      setListening(false);
      return;
    }
    const Ctor = speechCtor();
    if (!Ctor) {
      setSpeechNote('This browser has no speech recognition. Type the question instead.');
      return;
    }
    const rec = new Ctor();
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = (event) => {
      const said = event.results[0]?.[0]?.transcript ?? '';
      if (said) setQuestion((prev) => (prev ? `${prev.trim()} ${said}` : said));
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
      setSpeechNote('The microphone did not start. Type the question instead.');
    }
  }

  async function submit() {
    const text = question.trim();
    if (!text || !itemId || busy) return;
    setBusy(true);
    setError(null);
    setResult(null);
    setToolResult(null);
    try {
      const res = await fetch(toolsMode ? '/api/portal/ai/ask' : '/api/portal/ai/features', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          itemId,
          question: text,
          ...(layerId ? { layerId } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as AskResponse &
        Partial<ToolAskResponse> & {
          message?: string;
          code?: string;
        };
      if (!res.ok) {
        setError(
          body.code === 'ai_not_configured'
            ? 'An organization admin needs to connect an AI provider before a layer can be asked.'
            : body.code === 'ai_chat_off' || body.code === 'ai_tools_unsupported'
              ? 'The data assistant is not available right now. Ask again to use the simpler answer.'
              : body.message || 'The question did not finish.',
        );
        if (body.code === 'ai_chat_off' || body.code === 'ai_tools_unsupported') setToolsMode(false);
        return;
      }
      if (toolsMode) {
        setToolResult({
          answer: body.answer,
          steps: body.steps ?? [],
          features: body.features ?? [],
          calls: body.calls ?? 0,
          note: body.note ?? null,
        });
        return;
      }
      setResult({
        answer: body.answer,
        layerId: body.layerId,
        sampled: body.sampled,
        features: body.features ?? [],
      });
    } catch {
      setError('The question did not finish.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold text-ink-0">Ask a layer</h2>
      {toolsMode ? (
        <p className="text-sm text-ink-1">
          Ask about a data layer you can already open, in plain words. The
          answer is worked out over every row you are allowed to see, and
          you can open &ldquo;How I got this&rdquo; to check what was run.
        </p>
      ) : (
        <p className="text-sm text-ink-1">
          Ask about rows on a data layer you can already open. GratisGIS
          searches attribute text for words in the question, then asks
          the model about that sample. Geometries are not sent. The
          answer can only name rows from the sample.
        </p>
      )}
      {items === null ? (
        <p className="text-sm text-muted">Loading layers…</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted">No data layers are available to ask.</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-sm text-ink-0">
            Data layer
            <select
              value={itemId}
              onChange={(event) => {
                setItemId(event.target.value);
                setResult(null);
                setToolResult(null);
              }}
              className="mt-1 w-full rounded-md border border-border bg-surface-0 px-2 py-2 text-sm text-ink-0"
            >
              {items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
            </select>
          </label>
          {layers && layers.length > 1 ? (
            <label className="block text-sm text-ink-0">
              Layer
              <select
                value={layerId}
                onChange={(event) => {
                  setLayerId(event.target.value);
                  setResult(null);
                  setToolResult(null);
                }}
                className="mt-1 w-full rounded-md border border-border bg-surface-0 px-2 py-2 text-sm text-ink-0"
              >
                {layers.map((layer) => (
                  <option key={layer.id} value={layer.id}>
                    {layer.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
      )}
      <label className="block text-sm font-medium text-ink-0" htmlFor="layer-question">
        Question
      </label>
      <textarea
        id="layer-question"
        value={question}
        onChange={(event) => setQuestion(event.target.value)}
        rows={3}
        maxLength={500}
        placeholder="Which benches are marked broken?"
        className="w-full rounded-md border border-border bg-surface-0 px-3 py-2 text-sm text-ink-0"
      />
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={toggleMic}
          className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-ink-0 hover:bg-surface-2"
        >
          {listening ? <Square className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
          {listening ? 'Listening…' : 'Speak'}
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy || question.trim().length === 0 || !itemId}
          className="rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground disabled:opacity-50"
        >
          {busy ? 'Asking…' : 'Ask'}
        </button>
      </div>
      {speechNote ? <p className="text-sm text-muted">{speechNote}</p> : null}
      {error ? <p className="text-sm text-ink-0">{error}</p> : null}
      {toolResult ? (
        <div className="rounded-md border border-border bg-surface-1 p-4">
          <p className="whitespace-pre-wrap text-sm text-ink-0">{toolResult.answer}</p>
          {toolResult.note ? <p className="mt-2 text-xs text-muted">{toolResult.note}</p> : null}
          {toolResult.features.length > 0 ? (
            <p className="mt-3 text-xs text-ink-1">
              Rows named:{' '}
              {toolResult.features.map((feature) => (
                <span key={feature.id} className="mr-1 rounded border border-border px-1 font-mono">
                  {feature.id}
                </span>
              ))}
            </p>
          ) : null}
          {toolResult.steps.length > 0 ? (
            <details className="mt-3 text-xs text-muted">
              <summary className="cursor-pointer text-ink-1">How I got this</summary>
              <ol className="mt-2 list-decimal space-y-1 pl-5">
                {toolResult.steps.map((step, index) => (
                  <li key={`${step.tool}-${index}`}>
                    {STEP_LABELS[step.tool] ?? step.tool}
                    {step.ok ? '' : ' (did not work)'}
                    <code className="mt-0.5 block break-all rounded bg-surface-2 px-1 py-0.5">{step.arguments}</code>
                  </li>
                ))}
              </ol>
            </details>
          ) : null}
          <p className="mt-2 text-xs text-muted">
            <Link href={`/items/${encodeURIComponent(itemId)}`} className="text-accent underline">
              Open the layer
            </Link>
          </p>
        </div>
      ) : null}
      {result ? (
        <div className="rounded-md border border-border bg-surface-1 p-4">
          <p className="text-sm text-ink-0">{result.answer}</p>
          <p className="mt-2 text-xs text-muted">
            Sampled {result.sampled} row{result.sampled === 1 ? '' : 's'}.{' '}
            <Link href={`/items/${encodeURIComponent(itemId)}`} className="text-accent underline">
              Open the layer
            </Link>
          </p>
          {result.features.length > 0 ? (
            <ul className="mt-3 space-y-2">
              {result.features.map((feature) => (
                <li key={feature.id} className="text-sm text-ink-1">
                  <span className="font-mono text-xs">{feature.id}</span>
                  {Object.entries(feature.attributes).length > 0 ? (
                    <span>
                      {' '}
                      — {Object.entries(feature.attributes).map(([key, value]) => `${key}: ${value}`).join(', ')}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
