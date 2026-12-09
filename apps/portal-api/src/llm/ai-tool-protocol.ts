// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  chatCompletionsUrl,
  type ProviderHttpRequest,
  type StoredAiSecret,
} from './providers.js';

/**
 * Tool-calling wire formats for the providers the portal supports.
 * Anthropic has its own Messages shape; OpenAI, xAI and OpenAI-compatible
 * servers (Ollama) share Chat Completions. Everything here is pure: the
 * request is built, the response parsed, and the caller does the I/O.
 */

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema with `type: "object"` at the top. */
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Parsed arguments, or undefined when `argsError` is set. */
  args?: unknown;
  /** The arguments did not parse as a JSON object. Sent back as a tool error. */
  argsError?: string;
}

export interface ToolOutcome {
  callId: string;
  name: string;
  text: string;
  isError: boolean;
}

export type ChatMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls: ToolCall[] }
  | { role: 'tool'; results: ToolOutcome[] };

export type StopReason = 'end' | 'tool_calls' | 'length' | 'other';

export interface ToolTurn {
  text: string;
  toolCalls: ToolCall[];
  stop: StopReason;
  usage: { inputTokens: number; outputTokens: number };
}

const ANTHROPIC_VERSION = '2023-06-01';
/** Room for an answer, or for a tool call with a filter in it. */
export const TOOL_MAX_OUTPUT_TOKENS = 1600;

const OFFICIAL_URL = {
  openai: 'https://api.openai.com/v1/chat/completions',
  xai: 'https://api.x.ai/v1/chat/completions',
  anthropic: 'https://api.anthropic.com/v1/messages',
} as const;

export function buildToolRequest(
  config: StoredAiSecret,
  system: string,
  messages: readonly ChatMessage[],
  tools: readonly ToolSpec[],
  /** 'none': the tools stay defined (earlier turns hold tool blocks) but may not be called. */
  toolChoice?: 'none',
): ProviderHttpRequest {
  if (config.provider === 'anthropic') {
    const body: Record<string, unknown> = {
      model: config.model,
      max_tokens: TOOL_MAX_OUTPUT_TOKENS,
      system,
      messages: anthropicMessages(messages),
    };
    if (tools.length > 0) {
      body.tools = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }));
      if (toolChoice === 'none') body.tool_choice = { type: 'none' };
    }
    return {
      url: OFFICIAL_URL.anthropic,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify(body),
    };
  }

  const url =
    config.provider === 'openai-compatible'
      ? chatCompletionsUrl(config.baseUrl ?? '')
      : OFFICIAL_URL[config.provider];
  const body: Record<string, unknown> = {
    model: config.model,
    messages: [{ role: 'system', content: system }, ...openAiMessages(messages)],
  };
  // OpenAI's newer models refuse `max_tokens`; xAI and local servers
  // still read it.
  if (config.provider === 'openai') body.max_completion_tokens = TOOL_MAX_OUTPUT_TOKENS;
  else body.max_tokens = TOOL_MAX_OUTPUT_TOKENS;
  if (tools.length > 0) {
    // Non-strict: strict mode needs every property required.
    body.tools = tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    if (toolChoice === 'none') body.tool_choice = 'none';
  }
  return {
    url,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
  };
}

function anthropicMessages(messages: readonly ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.text });
    } else if (m.role === 'assistant') {
      const content: unknown[] = [];
      if (m.text) content.push({ type: 'text', text: m.text });
      for (const c of m.toolCalls) {
        content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} });
      }
      out.push({ role: 'assistant', content: content.length > 0 ? content : m.text });
    } else {
      // Every tool_use id needs a tool_result in the next user message.
      out.push({
        role: 'user',
        content: m.results.map((r) => ({
          type: 'tool_result',
          tool_use_id: r.callId,
          content: r.text,
          ...(r.isError ? { is_error: true } : {}),
        })),
      });
    }
  }
  return out;
}

function openAiMessages(messages: readonly ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.text });
    } else if (m.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: m.text || null,
        ...(m.toolCalls.length > 0
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                id: c.id,
                type: 'function',
                function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
              })),
            }
          : {}),
      });
    } else {
      for (const r of m.results) {
        out.push({ role: 'tool', tool_call_id: r.callId, content: r.text });
      }
    }
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

/** Arguments arrive as a JSON string (OpenAI, xAI) or an object (some Ollama builds). */
export function parseToolArguments(raw: unknown): { args?: Record<string, unknown>; error?: string } {
  if (raw === undefined || raw === null || raw === '') return { args: {} };
  if (isRecord(raw)) return { args: raw };
  if (typeof raw !== 'string') return { error: 'The tool arguments were not a JSON object.' };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { error: 'The tool arguments were not a JSON object.' };
    return { args: parsed };
  } catch {
    return { error: 'The tool arguments were not valid JSON.' };
  }
}

export function parseToolResponse(provider: StoredAiSecret['provider'], payload: unknown): ToolTurn {
  if (!isRecord(payload)) throw new Error('not an object');
  if (provider === 'anthropic') return parseAnthropic(payload);
  return parseOpenAi(payload);
}

function parseAnthropic(p: Record<string, unknown>): ToolTurn {
  const blocks = Array.isArray(p.content) ? p.content : [];
  let text = '';
  const toolCalls: ToolCall[] = [];
  for (const b of blocks) {
    if (!isRecord(b)) continue;
    if (b.type === 'text' && typeof b.text === 'string') text += b.text;
    if (b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
      const parsed = parseToolArguments(b.input);
      toolCalls.push({
        id: b.id,
        name: b.name,
        ...(parsed.args ? { args: parsed.args } : {}),
        ...(parsed.error ? { argsError: parsed.error } : {}),
      });
    }
  }
  const reason = p.stop_reason;
  const stop: StopReason =
    reason === 'tool_use' ? 'tool_calls' : reason === 'end_turn' || reason === 'stop_sequence' ? 'end' : reason === 'max_tokens' ? 'length' : 'other';
  const usage = isRecord(p.usage) ? p.usage : {};
  return {
    text: text.trim(),
    toolCalls,
    stop,
    usage: { inputTokens: num(usage.input_tokens), outputTokens: num(usage.output_tokens) },
  };
}

function parseOpenAi(p: Record<string, unknown>): ToolTurn {
  const choice = Array.isArray(p.choices) && isRecord(p.choices[0]) ? p.choices[0] : null;
  if (!choice) throw new Error('no choices');
  const message = isRecord(choice.message) ? choice.message : {};
  const text = typeof message.content === 'string' ? message.content.trim() : '';
  const toolCalls: ToolCall[] = [];
  const raw = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  raw.forEach((c, i) => {
    if (!isRecord(c) || !isRecord(c.function) || typeof c.function.name !== 'string') return;
    // Some local servers leave the id off; make one so a result can be sent back.
    const id = typeof c.id === 'string' && c.id ? c.id : `call_${i}`;
    const parsed = parseToolArguments(c.function.arguments);
    toolCalls.push({
      id,
      name: c.function.name,
      ...(parsed.args ? { args: parsed.args } : {}),
      ...(parsed.error ? { argsError: parsed.error } : {}),
    });
  });
  const reason = choice.finish_reason;
  const stop: StopReason =
    toolCalls.length > 0 || reason === 'tool_calls'
      ? 'tool_calls'
      : reason === 'stop'
        ? 'end'
        : reason === 'length'
          ? 'length'
          : 'other';
  const usage = isRecord(p.usage) ? p.usage : {};
  return {
    text,
    toolCalls,
    stop,
    usage: { inputTokens: num(usage.prompt_tokens), outputTokens: num(usage.completion_tokens) },
  };
}
