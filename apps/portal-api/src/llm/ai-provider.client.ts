// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';

import type { ChatPrompt } from './item-context.js';
import { isPrivateOrLoopbackHost, safeFetch } from '../common/net-guards.js';
import {
  buildToolRequest,
  parseToolResponse,
  type ChatMessage,
  type ToolSpec,
  type ToolTurn,
} from './ai-tool-protocol.js';
import {
  assertCompatibleBaseUrl,
  buildChatRequest,
  readProviderTruncated,
  readProviderText,
  type ProviderHttpRequest,
  type StoredAiSecret,
} from './providers.js';

const MAX_RESPONSE_BYTES = 200_000;

/** What the provider said when it refused a call. Never holds the key. */
export interface ProviderErrorDetail {
  status: number;
  /** The provider's own error type, such as `invalid_request_error`. */
  type: string | null;
  /** The provider's own message, trimmed and with the key removed. */
  message: string | null;
}

export class ProviderCallError extends Error {
  constructor(
    message: string,
    readonly reason: 'unreachable' | 'http' | 'bad-json' | 'empty' | 'too-large',
    readonly detail: ProviderErrorDetail | null = null,
  ) {
    super(message);
    this.name = 'ProviderCallError';
  }
}

const MAX_ERROR_BODY_BYTES = 8_000;
const MAX_ERROR_MESSAGE_CHARS = 400;

/**
 * Pull the error type and message out of a provider's error body.
 * OpenAI, Anthropic, xAI and most compatible servers send
 * `{ error: { type, message } }`; Gemini-style bodies use `status`.
 * Anything else is cut down to a short plain-text snippet. The key is
 * replaced wherever it appears, in case a provider echoes it back.
 */
export function readProviderErrorDetail(
  status: number,
  body: string,
  apiKey: string,
): ProviderErrorDetail {
  let type: string | null = null;
  let message: string | null = null;
  try {
    const parsed = JSON.parse(body) as unknown;
    const err =
      parsed && typeof parsed === 'object' && 'error' in parsed
        ? (parsed as { error: unknown }).error
        : parsed;
    if (typeof err === 'string') {
      message = err;
    } else if (err && typeof err === 'object') {
      const o = err as Record<string, unknown>;
      if (typeof o.type === 'string') type = o.type;
      else if (typeof o.status === 'string') type = o.status;
      else if (typeof o.code === 'string') type = o.code;
      if (typeof o.message === 'string') message = o.message;
    }
  } catch {
    message = body;
  }
  const clean = (v: string | null): string | null => {
    if (!v) return null;
    let out = v.replace(/\s+/g, ' ').trim();
    if (apiKey.length >= 8) out = out.split(apiKey).join('[key]');
    // Provider messages that quote a bearer token or an `sk-` style key.
    out = out.replace(/\b(sk|xai|key)-[A-Za-z0-9_-]{8,}/g, '[key]');
    return out.length > MAX_ERROR_MESSAGE_CHARS
      ? `${out.slice(0, MAX_ERROR_MESSAGE_CHARS)}...`
      : out || null;
  };
  return { status, type: clean(type), message: clean(message) };
}

/**
 * The 502 body for a failed provider call. Everyone gets the plain
 * message; an org admin also gets the provider's status and message so
 * a bad setting (a rejected parameter, a wrong model name) is visible
 * without reading server logs.
 */
export function providerErrorBody(
  err: ProviderCallError,
  isAdmin: boolean,
): Record<string, unknown> {
  return {
    statusCode: 502,
    code: 'ai_provider_error',
    error: 'Bad Gateway',
    message: err.message,
    ...(isAdmin && err.detail
      ? {
          providerStatus: err.detail.status,
          ...(err.detail.type ? { providerType: err.detail.type } : {}),
          ...(err.detail.message ? { providerMessage: err.detail.message } : {}),
        }
      : {}),
  };
}

/**
 * One non-streaming chat call. `fetchImpl` is the global fetch in
 * production and a fake in tests. Redirects are refused so a
 * provider cannot bounce the key-bearing request at another host.
 */
@Injectable()
export class AiProviderClient {
  private readonly log = new Logger(AiProviderClient.name);
  fetchImpl: typeof fetch = fetch;

  async complete(config: StoredAiSecret, prompt: ChatPrompt): Promise<string> {
    return (await this.completeDetailed(config, prompt)).text;
  }

  /** Like complete, with a larger output budget and a cut-off flag. */
  async completeDetailed(
    config: StoredAiSecret,
    prompt: ChatPrompt,
    opts: { maxTokens?: number; timeoutMs?: number } = {},
  ): Promise<{ text: string; truncated: boolean }> {
    await this.checkBaseUrl(config);
    const payload = await this.post(
      config,
      buildChatRequest(config, prompt, opts.maxTokens),
      opts.timeoutMs,
    );
    try {
      return {
        text: readProviderText(config.provider, payload),
        truncated: readProviderTruncated(config.provider, payload),
      };
    } catch {
      throw new ProviderCallError(
        'The AI provider response had no draft text.',
        'empty',
      );
    }
  }

  /**
   * One round of a tool-calling conversation. The caller keeps the
   * message list and runs the tools; this only sends and parses.
   */
  async completeWithTools(
    config: StoredAiSecret,
    system: string,
    messages: readonly ChatMessage[],
    tools: readonly ToolSpec[],
    opts: { toolChoice?: 'none'; timeoutMs?: number } = {},
  ): Promise<ToolTurn> {
    await this.checkBaseUrl(config);
    const payload = await this.post(
      config,
      buildToolRequest(config, system, messages, tools, opts.toolChoice),
      opts.timeoutMs,
    );
    try {
      return parseToolResponse(config.provider, payload);
    } catch {
      throw new ProviderCallError('The AI provider response was not usable.', 'empty');
    }
  }

  private async checkBaseUrl(config: StoredAiSecret): Promise<void> {
    if (config.provider === 'openai-compatible') {
      if (!config.baseUrl) {
        throw new ProviderCallError(
          'The AI provider is missing a base URL.',
          'unreachable',
        );
      }
      await assertCompatibleBaseUrl(config.baseUrl);
    }
  }

  /** Send a built request and return the parsed JSON body. */
  private async post(config: StoredAiSecret, req: ProviderHttpRequest, timeoutMs = 25_000): Promise<unknown> {
    let res: Response;
    try {
      const init = {
        method: req.method,
        headers: req.headers,
        body: req.body,
        redirect: 'error' as const,
        signal: AbortSignal.timeout(Math.max(1_000, Math.min(120_000, timeoutMs))),
      };
      const host = new URL(req.url).hostname;
      // Tests replace fetchImpl. Production public hosts go through
      // safeFetch so the connect is pinned. A private admin host such
      // as local Ollama stays on fetch and is not globally blocked.
      if (
        this.fetchImpl === fetch &&
        !isPrivateOrLoopbackHost(host)
      ) {
        res = await safeFetch(req.url, init);
      } else {
        res = await this.fetchImpl(req.url, init);
      }
    } catch (err) {
      this.log.warn(
        `ai provider ${config.provider} unreachable (${err instanceof Error ? err.name : 'error'})`,
      );
      const timedOut = err instanceof Error && err.name === 'TimeoutError';
      throw new ProviderCallError(
        timedOut
          ? 'The AI provider took too long to answer. Try a smaller request.'
          : 'The AI provider could not be reached.',
        'unreachable',
      );
    }
    if (!res.ok) {
      let body = '';
      try {
        body = await readLimitedText(res, MAX_ERROR_BODY_BYTES);
      } catch {
        await res.body?.cancel().catch(() => undefined);
      }
      const detail = readProviderErrorDetail(res.status, body, config.apiKey);
      this.log.warn(
        `ai provider ${config.provider} returned HTTP ${res.status}` +
          (detail.type ? ` (${detail.type})` : '') +
          (detail.message ? `: ${detail.message}` : ''),
      );
      throw new ProviderCallError(
        'The AI provider returned an error.',
        'http',
        detail,
      );
    }
    const text = await readLimitedText(res, MAX_RESPONSE_BYTES);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new ProviderCallError(
        'The AI provider response was not JSON.',
        'bad-json',
      );
    }
    return payload;
  }
}

async function readLimitedText(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    if (text.length > maxBytes) {
      throw new ProviderCallError(
        'The AI provider response was too large.',
        'too-large',
      );
    }
    return text;
  }
  const decoder = new TextDecoder();
  let out = '';
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    const value = step.value;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ProviderCallError(
        'The AI provider response was too large.',
        'too-large',
      );
    }
    out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
}
