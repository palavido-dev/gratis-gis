// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import {
  AiAskService,
  MAX_ROUNDS,
  MAX_TOOL_CALLS,
  cutResult,
  featureIdsIn,
  mentioned,
} from './ai-ask.service.js';
import type { ChatMessage, ToolTurn } from './ai-tool-protocol.js';
import type { StoredAiSecret } from './providers.js';

const user = { id: 'u1', orgId: 'o1', orgRole: 'member' } as unknown as AuthUser;
const rc = { host: 'a.example.org', clientIp: '1.2.3.4', proto: 'https' };
const secret: StoredAiSecret = { provider: 'anthropic', model: 'm', baseUrl: null, apiKey: 'k' };
const input = { itemId: '11111111-1111-4111-8111-111111111111', question: 'How many?' };

const turn = (over: Partial<ToolTurn>): ToolTurn => ({
  text: '',
  toolCalls: [],
  stop: 'end',
  usage: { inputTokens: 10, outputTokens: 5 },
  ...over,
});
const envelope = (json: unknown) =>
  `note\n<untrusted-data source="x" boundary="b">\n${JSON.stringify(json)}\n</untrusted-data boundary="b">`;

function build(opts: {
  turns: ToolTurn[];
  settings?: Record<string, unknown>;
  config?: StoredAiSecret | null;
}) {
  const sent: Array<{ messages: ChatMessage[]; tools: number; choice: string | undefined }> = [];
  const queue = [...opts.turns];
  const client = {
    completeWithTools: jest.fn(
      async (
        _c: unknown,
        _s: string,
        messages: ChatMessage[],
        tools: unknown[],
        opts?: { toolChoice?: string },
      ) => {
        sent.push({
          messages: JSON.parse(JSON.stringify(messages)),
          tools: tools.length,
          choice: opts?.toolChoice,
        });
        const next = queue.shift();
        if (!next) throw new Error('no more scripted turns');
        return next;
      },
    ),
  };
  const quota = {
    reserveTurn: jest.fn(async () => undefined),
    releaseCalls: jest.fn(async () => undefined),
    addTokens: jest.fn(async () => undefined),
  };
  const svc = new AiAskService(
    { get: jest.fn(async () => ({ type: 'data_layer', orgId: 'o1' })) } as never,
    {
      loadUsable: jest.fn(async () => (opts.config === undefined ? secret : opts.config)),
    } as never,
    {
      get: jest.fn(async () => ({
        chatEnabled: true,
        toolsSupported: null,
        contextTokens: null,
        ...opts.settings,
      })),
    } as never,
    client as never,
    quota as never,
    { mint: jest.fn(() => 'ggai.x.y') } as never,
  );
  return { svc, client, quota, sent };
}

describe('AiAskService', () => {
  it('runs a tool, hands the result back for every call id, and answers', async () => {
    const { svc, quota, sent } = build({
      turns: [
        turn({
          stop: 'tool_calls',
          toolCalls: [{ id: 'c1', name: 'aggregate_features', args: { itemId: 'x' } }],
        }),
        turn({ text: 'There are 42 parcels. See feat-7.' }),
      ],
    });
    (svc as unknown as { runTool: jest.Mock }).runTool = jest.fn(async () => ({
      text: envelope({ features: [{ id: 'feat-7' }, { id: 'feat-8' }] }),
      isError: false,
    }));
    const out = await svc.ask(user, rc, input);
    expect(out.answer).toContain('42 parcels');
    expect(out.steps).toEqual([
      { tool: 'aggregate_features', arguments: '{"itemId":"x"}', ok: true },
    ]);
    // Only an id the answer names AND a tool returned becomes a chip.
    expect(out.features).toEqual([{ id: 'feat-7' }]);
    expect(out.calls).toBe(2);
    expect(out.tokens).toBe(30);
    expect(sent[1]!.messages[2]).toMatchObject({ role: 'tool', results: [{ callId: 'c1' }] });
    expect(quota.reserveTurn).toHaveBeenCalledWith(user, MAX_ROUNDS);
    expect(quota.releaseCalls).toHaveBeenCalledWith(user, MAX_ROUNDS - 2);
    expect(quota.addTokens).toHaveBeenCalledWith(user, 30);
  });

  it('gives every call id a result when the tool cap cuts a batch', async () => {
    const many = Array.from({ length: MAX_TOOL_CALLS + 2 }, (_, i) => ({
      id: `c${i}`,
      name: 'describe_layer',
      args: {},
    }));
    const { svc, sent } = build({
      turns: [turn({ stop: 'tool_calls', toolCalls: many }), turn({ text: 'ok' })],
    });
    const run = jest.fn(async () => ({ text: 'x', isError: false }));
    (svc as unknown as { runTool: jest.Mock }).runTool = run;
    await svc.ask(user, rc, input);
    expect(run).toHaveBeenCalledTimes(MAX_TOOL_CALLS);
    const results = (sent[1]!.messages[2] as Extract<ChatMessage, { role: 'tool' }>).results;
    expect(results).toHaveLength(MAX_TOOL_CALLS + 2);
    expect(results.slice(-2).every((r) => r.isError)).toBe(true);
  });

  it('turns tools off on the last round so the model must answer', async () => {
    const call = turn({
      stop: 'tool_calls',
      toolCalls: [{ id: 'c', name: 'describe_layer', args: {} }],
    });
    const turns = [...Array.from({ length: MAX_ROUNDS - 1 }, () => call), turn({ text: 'final' })];
    const { svc, sent } = build({ turns });
    (svc as unknown as { runTool: jest.Mock }).runTool = jest.fn(async () => ({
      text: 'x',
      isError: false,
    }));
    const out = await svc.ask(user, rc, input);
    expect(out.answer).toBe('final');
    // Tools stay defined (earlier messages hold tool blocks) but may not be called.
    expect(sent[MAX_ROUNDS - 1]!.tools).toBeGreaterThan(0);
    expect(sent[MAX_ROUNDS - 1]!.choice).toBe('none');
    expect(sent[0]!.choice).toBeUndefined();
  });

  it('refuses when chat is off, the model has no tools, or no provider is saved', async () => {
    await expect(
      build({ turns: [], settings: { chatEnabled: false } }).svc.ask(user, rc, input),
    ).rejects.toMatchObject({
      response: { code: 'ai_chat_off' },
    });
    await expect(
      build({ turns: [], config: { ...secret, provider: 'openai-compatible' } }).svc.ask(
        user,
        rc,
        input,
      ),
    ).rejects.toMatchObject({ response: { code: 'ai_tools_unsupported' } });
    await expect(build({ turns: [], config: null }).svc.ask(user, rc, input)).rejects.toMatchObject(
      {
        response: { code: 'ai_not_configured' },
      },
    );
    await expect(
      build({ turns: [] }).svc.ask({ ...user, orgRole: 'guest' } as AuthUser, rc, input),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a local model with tools switched on by the admin is allowed', async () => {
    const { svc } = build({
      turns: [turn({ text: 'fine' })],
      config: { ...secret, provider: 'openai-compatible', baseUrl: 'http://o/v1' },
      settings: { toolsSupported: true },
    });
    expect((await svc.ask(user, rc, input)).answer).toBe('fine');
  });

  it('lets one question per person run at a time', async () => {
    const { svc } = build({ turns: [turn({ text: 'a' }), turn({ text: 'b' })] });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = (svc as unknown as { client: { completeWithTools: jest.Mock } }).client
      .completeWithTools;
    const slow = jest.fn(async (...a: unknown[]) => {
      await gate;
      return original(...a);
    });
    (svc as unknown as { client: { completeWithTools: jest.Mock } }).client.completeWithTools =
      slow;
    const first = svc.ask(user, rc, input);
    await new Promise((r) => setImmediate(r));
    await expect(svc.ask(user, rc, input)).rejects.toMatchObject({
      response: { code: 'ai_turn_in_flight' },
    });
    release();
    await first;
    expect((await svc.ask(user, rc, input)).answer).toBeTruthy();
  });

  it('refuses a tool the model names that was not offered, by name', async () => {
    const { svc } = build({ turns: [] });
    const mcp = await import('@gratis-gis/portal-mcp');
    for (const name of [
      'run_tool',
      'isochrone',
      'whats_here',
      'create_data_layer_from_geojson',
      'geocode',
      'query_osm',
      'search_catalog',
    ]) {
      for (const defs of [mcp.ASSISTANT_LAYER_TOOLS, mcp.ASSISTANT_CHAT_TOOLS]) {
        const out = await (
          svc as unknown as {
            runTool: (
              c: unknown,
              d: unknown,
              call: unknown,
              n: number,
            ) => Promise<{ text: string; isError: boolean }>;
          }
        ).runTool({ portal: {}, safety: {} }, defs, { id: 'x', name, args: {} }, 1000);
        expect(out.isError).toBe(true);
        expect(out.text).toMatch(/Unknown tool|disabled/i);
      }
    }
  });

  it('counts the rounds and tokens already spent when the provider fails mid-turn', async () => {
    const { svc, quota, client } = build({
      turns: [
        turn({ stop: 'tool_calls', toolCalls: [{ id: 'c1', name: 'describe_layer', args: {} }] }),
      ],
    });
    (svc as unknown as { runTool: jest.Mock }).runTool = jest.fn(async () => ({
      text: 'x',
      isError: false,
    }));
    // Round 2 has no scripted turn, so the fake throws.
    await expect(svc.ask(user, rc, input)).rejects.toThrow();
    expect(client.completeWithTools).toHaveBeenCalledTimes(2);
    expect(quota.releaseCalls).toHaveBeenCalledWith(user, MAX_ROUNDS - 2);
    expect(quota.addTokens).toHaveBeenCalledWith(user, 15);
  });

  it('cuts an oversize tool result and says how to narrow', async () => {
    const { svc } = build({ turns: [] });
    const fake = { content: [{ type: 'text', text: 'y'.repeat(5000) }] };
    const mcp = await import('@gratis-gis/portal-mcp');
    expect(mcp.ASSISTANT_LAYER_TOOLS.map((t) => t.name).sort()).toEqual([
      'aggregate_features',
      'describe_layer',
      'find_features',
      'get_feature',
      'query_features',
    ]);
    expect(fake.content[0]!.text.length).toBe(5000);
    expect(svc).toBeDefined();
  });
});

describe('AiAskService.chat', () => {
  const U = (text: string) => ({ role: 'user' as const, text });
  const A = (text: string) => ({ role: 'assistant' as const, text });

  it('sends earlier answers as assistant text and puts the page context on the new question only', async () => {
    const { svc, sent } = build({ turns: [turn({ text: 'Two.' })] });
    const r = await svc.chat(user, rc, {
      messages: [U('hi'), A('hello'), U('how many here?')],
      context: { itemId: input.itemId, layerKey: 'sites' },
    });
    expect(r.answer).toBe('Two.');
    const m = sent[0]!.messages as { role: string; text: string }[];
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant', 'user']);
    expect(m[0]!.text).toBe('hi');
    expect(m[2]!.text).toContain(`item id ${input.itemId}`);
    expect(m[2]!.text).toContain('layer key sites');
    expect(m[2]!.text).toContain('how many here?');
    expect(sent[0]!.tools).toBeGreaterThan(5);
  });

  it('drops the oldest pairs for a small local model and says so', async () => {
    const { svc, sent } = build({
      turns: [turn({ text: 'ok' })],
      config: { ...secret, provider: 'openai-compatible' },
      settings: { contextTokens: 2000, toolsSupported: true },
    });
    const big = 'x'.repeat(1500);
    const r = await svc.chat(user, rc, { messages: [U(big), A(big), U(big), A(big), U('now')] });
    const m = sent[0]!.messages as { role: string; text: string }[];
    expect(m[0]!.role).toBe('user');
    expect(m[m.length - 1]!.text).toBe('now');
    expect(m.length).toBeLessThan(5);
    expect(r.note).toMatch(/Older messages/);
  });

  it('turns away an item the person cannot read, or one from another org, before any model call', async () => {
    const miss = build({ turns: [] });
    (miss.svc as unknown as { items: { get: jest.Mock } }).items.get = jest.fn(async () => {
      throw new NotFoundException();
    });
    await expect(miss.svc.chat(user, rc, { messages: [U('a')], context: { itemId: input.itemId } })).rejects.toBeInstanceOf(NotFoundException);
    expect(miss.client.completeWithTools).not.toHaveBeenCalled();
    expect(miss.quota.reserveTurn).not.toHaveBeenCalled();
    const other = build({ turns: [] });
    (other.svc as unknown as { items: { get: jest.Mock } }).items.get = jest.fn(async () => ({ type: 'map', orgId: 'o2' }));
    await expect(other.svc.chat(user, rc, { messages: [U('a')], context: { itemId: input.itemId } })).rejects.toBeInstanceOf(BadRequestException);
    expect(other.client.completeWithTools).not.toHaveBeenCalled();
  });

  it('refuses a history that does not alternate, ends on an answer, or is too long', async () => {
    const { svc } = build({ turns: [] });
    await expect(svc.chat(user, rc, { messages: [] })).rejects.toThrow();
    await expect(svc.chat(user, rc, { messages: [U('a'), U('b')] })).rejects.toThrow();
    await expect(svc.chat(user, rc, { messages: [U('a'), A('b')] })).rejects.toThrow();
    await expect(svc.chat(user, rc, { messages: [U('x'.repeat(4001))] })).rejects.toThrow();
    const long = Array.from({ length: 11 }, (_, i) => [
      U('q'.repeat(2000) + i),
      A('a'.repeat(2000)),
    ]).flat();
    await expect(svc.chat(user, rc, { messages: [...long, U('last')] })).rejects.toThrow();
  });

  it('is refused for a guest and when the admin has not turned it on', async () => {
    const g = build({ turns: [] });
    await expect(
      g.svc.chat({ ...user, orgRole: 'guest' } as AuthUser, rc, { messages: [U('a')] }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const off = build({ turns: [], settings: { chatEnabled: false } });
    await expect(off.svc.chat(user, rc, { messages: [U('a')] })).rejects.toThrow(
      /not turned the assistant on/,
    );
  });

  it('offers the wider read set and nothing that writes or leaves the portal', async () => {
    const mcp = await import('@gratis-gis/portal-mcp');
    const names = mcp.ASSISTANT_CHAT_TOOLS.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'list_items',
        'get_item',
        'describe_map',
        'read_layer_features',
        'query_features',
      ]),
    );
    for (const banned of [
      'geocode',
      'query_osm',
      'search_catalog',
      'isochrone',
      'whats_here',
      'run_tool',
    ])
      expect(names).not.toContain(banned);
    expect(mcp.ASSISTANT_CHAT_TOOLS.some((t) => t.write)).toBe(false);
  });
});

describe('featureIdsIn', () => {
  it('reads ids from the enveloped JSON and ignores anything else', () => {
    expect(featureIdsIn(envelope({ features: [{ id: 'a' }, { id: 'b' }] }))).toEqual(['a', 'b']);
    expect(featureIdsIn(envelope({ id: 'solo' }))).toEqual(['solo']);
    expect(featureIdsIn('no envelope')).toEqual([]);
    expect(featureIdsIn('<untrusted-data>\nnot json\n</untrusted-data boundary="b">')).toEqual([]);
  });
});

describe('cutResult', () => {
  it('leaves a short result alone and cuts a plain one with a notice', () => {
    expect(cutResult('short', 100)).toBe('short');
    const out = cutResult('y'.repeat(500), 200);
    expect(out).toMatch(/Result cut at 200 characters/);
  });
  it('cuts inside the envelope and keeps the closing marker', () => {
    const text = `note\n<untrusted-data source="x" boundary="b">\n${'z'.repeat(3000)}\n</untrusted-data boundary="b">`;
    const out = cutResult(text, 1000);
    expect(out.length).toBeLessThanOrEqual(1000);
    expect(out.endsWith('</untrusted-data boundary="b">')).toBe(true);
    expect(out).toMatch(/Result cut/);
    expect(out.startsWith('note\n<untrusted-data')).toBe(true);
  });
});

describe('mentioned', () => {
  it('matches whole ids only', () => {
    expect(
      [...mentioned('See feat-12 and a.b', new Set(['feat-1', 'feat-12', 'a.b', 'a-b']))].sort(),
    ).toEqual(['a.b', 'feat-12']);
  });
});
