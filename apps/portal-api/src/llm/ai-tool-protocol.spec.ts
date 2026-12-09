// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  buildToolRequest,
  parseToolArguments,
  parseToolResponse,
  type ChatMessage,
  type ToolSpec,
} from './ai-tool-protocol.js';
import type { StoredAiSecret } from './providers.js';

const tool: ToolSpec = {
  name: 'query_features',
  description: 'Query',
  inputSchema: { type: 'object', properties: { itemId: { type: 'string' } } },
};
const anth: StoredAiSecret = { provider: 'anthropic', model: 'm', baseUrl: null, apiKey: 'k' };
const oai: StoredAiSecret = { provider: 'openai', model: 'm', baseUrl: null, apiKey: 'k' };
const local: StoredAiSecret = { provider: 'openai-compatible', model: 'm', baseUrl: 'http://ollama:11434/v1', apiKey: 'k' };

const history: ChatMessage[] = [
  { role: 'user', text: 'how many?' },
  { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'query_features', args: { itemId: 'x' } }, { id: 'c2', name: 'query_features', args: {} }] },
  {
    role: 'tool',
    results: [
      { callId: 'c1', name: 'query_features', text: '{"n":3}', isError: false },
      { callId: 'c2', name: 'query_features', text: 'not run, tool limit reached', isError: true },
    ],
  },
];

describe('tool request shapes', () => {
  it('anthropic: tools, tool_use, and one tool_result per id in one user message', () => {
    const req = buildToolRequest(anth, 'sys', history, [tool]);
    const b = JSON.parse(req.body);
    expect(req.url).toContain('api.anthropic.com');
    expect(b.tools[0]).toEqual({ name: 'query_features', description: 'Query', input_schema: tool.inputSchema });
    expect(b.messages[1].content.map((c: { type: string }) => c.type)).toEqual(['tool_use', 'tool_use']);
    expect(b.messages[2].role).toBe('user');
    expect(b.messages[2].content.map((c: { tool_use_id: string }) => c.tool_use_id)).toEqual(['c1', 'c2']);
    expect(b.messages[2].content[1].is_error).toBe(true);
    expect(b.temperature).toBeUndefined();
  });

  it('openai: function tools, tool_calls with string arguments, one role:tool per id', () => {
    const req = buildToolRequest(oai, 'sys', history, [tool]);
    const b = JSON.parse(req.body);
    expect(b.max_completion_tokens).toBeGreaterThan(0);
    expect(b.max_tokens).toBeUndefined();
    expect(b.tools[0].function.parameters).toEqual(tool.inputSchema);
    expect(b.tools[0].function.strict).toBeUndefined();
    expect(typeof b.messages[2].tool_calls[0].function.arguments).toBe('string');
    expect(b.messages.filter((m: { role: string }) => m.role === 'tool').map((m: { tool_call_id: string }) => m.tool_call_id)).toEqual(['c1', 'c2']);
  });

  it('keeps the tools defined and forbids calling them when asked, for both shapes', () => {
    const a = JSON.parse(buildToolRequest(anth, 'sys', history, [tool], 'none').body);
    expect(a.tools).toHaveLength(1);
    expect(a.tool_choice).toEqual({ type: 'none' });
    const o = JSON.parse(buildToolRequest(oai, 'sys', history, [tool], 'none').body);
    expect(o.tools).toHaveLength(1);
    expect(o.tool_choice).toBe('none');
    expect(JSON.parse(buildToolRequest(anth, 'sys', history, [tool]).body).tool_choice).toBeUndefined();
  });

  it('openai-compatible goes to its own base url with max_tokens and no key in the url', () => {
    const req = buildToolRequest(local, 'sys', history, []);
    expect(req.url).toBe('http://ollama:11434/v1/chat/completions');
    expect(JSON.parse(req.body).tools).toBeUndefined();
    expect(JSON.parse(req.body).max_tokens).toBeGreaterThan(0);
    expect(req.url).not.toContain('k');
  });
});

describe('tool response parsing', () => {
  it('anthropic tool_use and usage', () => {
    const t = parseToolResponse('anthropic', {
      content: [{ type: 'text', text: 'Looking' }, { type: 'tool_use', id: 'a', name: 'query_features', input: { itemId: 'x' } }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 10, output_tokens: 4 },
    });
    expect(t).toMatchObject({ text: 'Looking', stop: 'tool_calls', usage: { inputTokens: 10, outputTokens: 4 } });
    expect(t.toolCalls[0]).toEqual({ id: 'a', name: 'query_features', args: { itemId: 'x' } });
  });

  it('anthropic stop reasons', () => {
    expect(parseToolResponse('anthropic', { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }).stop).toBe('end');
    expect(parseToolResponse('anthropic', { content: [], stop_reason: 'max_tokens' }).stop).toBe('length');
  });

  it('openai: string arguments, bad JSON becomes an argsError, missing id is made up', () => {
    const t = parseToolResponse('openai', {
      choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [
        { id: 'x1', type: 'function', function: { name: 'describe_layer', arguments: '{"itemId":"i"}' } },
        { type: 'function', function: { name: 'query_features', arguments: '{oops' } },
      ] } }],
      usage: { prompt_tokens: 7, completion_tokens: 2 },
    });
    expect(t.stop).toBe('tool_calls');
    expect(t.toolCalls[0]!.args).toEqual({ itemId: 'i' });
    expect(t.toolCalls[1]!.id).toBe('call_1');
    expect(t.toolCalls[1]!.argsError).toMatch(/valid JSON/);
    expect(t.usage).toEqual({ inputTokens: 7, outputTokens: 2 });
  });

  it('openai: object arguments (some Ollama builds) and a length stop', () => {
    expect(parseToolArguments({ a: 1 }).args).toEqual({ a: 1 });
    expect(parseToolArguments('[1]').error).toBeTruthy();
    expect(parseToolResponse('openai-compatible', { choices: [{ finish_reason: 'length', message: { content: 'cut' } }] }).stop).toBe('length');
  });

  it('refuses a body with no choices', () => {
    expect(() => parseToolResponse('openai', { choices: [] })).toThrow();
  });
});
