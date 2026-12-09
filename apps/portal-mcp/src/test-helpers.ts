// SPDX-License-Identifier: AGPL-3.0-or-later
/** Shared fakes for the handler specs. Not a spec itself. */
import { createPortalClient } from './portal-client.js';
import type { ToolContext } from './registry.js';
import { parseSafetyConfig, type SafetyConfig } from './safety.js';

export interface FakeCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface FakeReply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

type Responder = FakeReply | ((call: FakeCall) => FakeReply);

/**
 * A fetch that answers from a table keyed by "METHOD /path-prefix" (the
 * longest key that the request line starts with wins) and records every
 * call, so a spec can assert the exact path a tool asked for.
 */
export function fakeFetch(routes: Record<string, Responder>) {
  const calls: FakeCall[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: FakeCall = {
      method: init?.method ?? 'GET',
      path: `${url.pathname}${url.search}`,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const line = `${call.method} ${call.path}`;
    // Longest matching prefix wins, so a specific route beats a general one.
    const key = Object.keys(routes)
      .filter((k) => line.startsWith(k))
      .sort((a, b) => b.length - a.length)[0];
    if (!key) {
      return new Response(JSON.stringify({ message: `no fake for ${line}` }), {
        status: 404,
      });
    }
    const r = routes[key]!;
    const reply = typeof r === 'function' ? r(call) : r;
    return new Response(
      reply.body === undefined ? null : JSON.stringify(reply.body),
      { status: reply.status ?? 200, headers: reply.headers ?? {} },
    );
  }) as typeof fetch;
  return { fetch: impl, calls };
}

export function makeContext(
  routes: Record<string, Responder>,
  opts: {
    token?: string | undefined;
    env?: Record<string, string>;
    webBaseUrl?: string | undefined;
  } = {},
): { ctx: ToolContext; calls: FakeCall[]; safety: SafetyConfig } {
  const { fetch, calls } = fakeFetch(routes);
  const safety = parseSafetyConfig(opts.env ?? {});
  const portal = createPortalClient({
    baseUrl: 'http://portal.test',
    token: 'token' in opts ? opts.token : 'ggk_test',
    userAgent: 'test',
    webBaseUrl: opts.webBaseUrl,
    fetch,
  });
  return { ctx: { portal, safety, checkCalls: true }, calls, safety };
}

/** The text of a tool result's first content block. */
export function textOf(result: { content: Array<{ text: string }> }): string {
  return result.content[0]!.text;
}

/** The JSON inside the first untrusted-data envelope of a result. */
export function envelopeJson(result: { content: Array<{ text: string }> }): unknown {
  const text = textOf(result);
  const open = text.indexOf('<untrusted-data');
  const bodyStart = text.indexOf('>\n', open) + 2;
  const bodyEnd = text.indexOf('\n</untrusted-data', bodyStart);
  return JSON.parse(text.slice(bodyStart, bodyEnd));
}
