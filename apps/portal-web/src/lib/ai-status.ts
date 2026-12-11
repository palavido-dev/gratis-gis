// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useSession } from 'next-auth/react';
import { useEffect, useState } from 'react';

/**
 * Whether this organization has an AI provider connected, for the
 * places that offer AI (the Build entry and page, the item draft
 * panel). Those stay hidden until the answer is yes, so a portal with
 * no provider never shows AI controls that only say "not set up".
 *
 * One request per page load, shared by every component that asks.
 * The admin AI page calls invalidateAiStatus() after a save or clear
 * so the sidebar follows without a reload.
 */
const EVENT = 'gg:ai-status-changed';
interface AiStatusBody {
  configured: boolean;
  /** The chat drawer: on, and the model can call tools. */
  chat: { enabled: boolean; tools: boolean };
}
const OFF: AiStatusBody = { configured: false, chat: { enabled: false, tools: false } };
let pending: Promise<AiStatusBody> | null = null;

function fetchAiStatus(): Promise<AiStatusBody> {
  if (!pending) {
    pending = fetch('/api/portal/ai/status')
      .then(async (res) => {
        // 401 is a signed-out visitor (a public app): AI is simply off.
        if (!res.ok) return OFF;
        const body = (await res.json()) as { configured?: unknown; chat?: { enabled?: unknown; tools?: unknown } };
        return {
          configured: body.configured === true,
          chat: { enabled: body.chat?.enabled === true, tools: body.chat?.tools === true },
        };
      })
      .catch(() => OFF);
  }
  return pending;
}

export function fetchAiConfigured(): Promise<boolean> {
  return fetchAiStatus().then((b) => b.configured);
}

/** True when the chat drawer should be offered: admin turned it on and the model can use tools. */
export function useAssistantChatAvailable(): boolean {
  const [on, setOn] = useState(false);
  // A signed-out visitor (a public app) cannot use AI: skip the request.
  const { status } = useSession();
  // Fetch only once signed in: 'loading' on a cold page load must not 401.
  const signedOut = status !== 'authenticated';
  useEffect(() => {
    if (signedOut) return;
    let cancelled = false;
    const load = () => {
      void fetchAiStatus().then((b) => {
        if (!cancelled) setOn(b.configured && b.chat.enabled && b.chat.tools);
      });
    };
    load();
    window.addEventListener(EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(EVENT, load);
    };
  }, [signedOut]);
  return signedOut ? false : on;
}

export function invalidateAiStatus(): void {
  pending = null;
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(EVENT));
}

/** null while unknown, then true or false. Pass false to skip the request. */
export function useAiConfigured(enabled = true): boolean | null {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const { status } = useSession();
  // Fetch only once signed in: 'loading' on a cold page load must not 401.
  const signedOut = status !== 'authenticated';
  useEffect(() => {
    if (!enabled || signedOut) return;
    let cancelled = false;
    const load = () => {
      void fetchAiConfigured().then((v) => {
        if (!cancelled) setConfigured(v);
      });
    };
    load();
    window.addEventListener(EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(EVENT, load);
    };
  }, [enabled, signedOut]);
  return signedOut ? false : configured;
}
