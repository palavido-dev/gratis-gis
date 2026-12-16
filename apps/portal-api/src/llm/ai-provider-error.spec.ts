// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  AiProviderClient,
  ProviderCallError,
  providerErrorBody,
  readProviderErrorDetail,
} from './ai-provider.client.js';
import type { StoredAiSecret } from './providers.js';

const KEY = 'sk-ant-api03-very-secret-value';

describe('readProviderErrorDetail (#875)', () => {
  it('reads an Anthropic style body', () => {
    const body = JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: '`temperature` is deprecated for this model.',
      },
    });
    expect(readProviderErrorDetail(400, body, KEY)).toEqual({
      status: 400,
      type: 'invalid_request_error',
      message: '`temperature` is deprecated for this model.',
    });
  });

  it('reads a status-style body and a plain-text body', () => {
    expect(
      readProviderErrorDetail(
        429,
        JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota.' } }),
        KEY,
      ),
    ).toEqual({ status: 429, type: 'RESOURCE_EXHAUSTED', message: 'Quota.' });
    expect(readProviderErrorDetail(502, 'Bad gateway\n  from proxy', KEY)).toEqual({
      status: 502,
      type: null,
      message: 'Bad gateway from proxy',
    });
  });

  it('never keeps the key, even when the provider echoes it', () => {
    const body = JSON.stringify({
      error: { message: `Invalid key ${KEY} and also sk-abcdefghijklmnop.` },
    });
    const detail = readProviderErrorDetail(401, body, KEY);
    expect(JSON.stringify(detail)).not.toContain(KEY);
    expect(JSON.stringify(detail)).not.toContain('sk-abcdefghijklmnop');
    expect(detail.message).toContain('[key]');
  });

  it('cuts a long message short', () => {
    const detail = readProviderErrorDetail(
      500,
      JSON.stringify({ error: { message: 'x'.repeat(2000) } }),
      KEY,
    );
    expect(detail.message?.length).toBeLessThan(450);
  });
});

describe('providerErrorBody (#875)', () => {
  const err = new ProviderCallError('The AI provider returned an error.', 'http', {
    status: 400,
    type: 'invalid_request_error',
    message: 'temperature is not allowed',
  });

  it('gives an admin the provider status, type and message', () => {
    expect(providerErrorBody(err, true)).toMatchObject({
      code: 'ai_provider_error',
      message: 'The AI provider returned an error.',
      providerStatus: 400,
      providerType: 'invalid_request_error',
      providerMessage: 'temperature is not allowed',
    });
  });

  it('gives everyone else only the plain message', () => {
    const body = providerErrorBody(err, false);
    expect(body).not.toHaveProperty('providerStatus');
    expect(body).not.toHaveProperty('providerMessage');
    expect(body.message).toBe('The AI provider returned an error.');
  });
});

describe('AiProviderClient error detail (#875)', () => {
  const config: StoredAiSecret = {
    provider: 'anthropic',
    model: 'claude-test',
    baseUrl: null,
    apiKey: KEY,
  };

  it('carries the provider status and message on the thrown error', async () => {
    const client = new AiProviderClient();
    client.fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          error: { type: 'invalid_request_error', message: `bad temperature ${KEY}` },
        }),
        { status: 400 },
      )) as typeof fetch;
    const failure = await client
      .complete(config, { system: 's', user: 'u' })
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ProviderCallError);
    const detail = (failure as ProviderCallError).detail;
    expect(detail?.status).toBe(400);
    expect(detail?.type).toBe('invalid_request_error');
    expect(detail?.message).toBe('bad temperature [key]');
  });
});

import { readProviderTruncated, buildChatRequest, BUILD_MAX_OUTPUT_TOKENS } from './providers';

describe('build output budget', () => {
  it('detects a cut-off reply on both provider shapes', () => {
    expect(readProviderTruncated('anthropic', { stop_reason: 'max_tokens' })).toBe(true);
    expect(readProviderTruncated('anthropic', { stop_reason: 'end_turn' })).toBe(false);
    expect(readProviderTruncated('openai', { choices: [{ finish_reason: 'length' }] })).toBe(true);
    expect(readProviderTruncated('openai', { choices: [{ finish_reason: 'stop' }] })).toBe(false);
  });

  it('sends the larger budget when asked', () => {
    const req = buildChatRequest(
      { provider: 'anthropic', apiKey: 'k', model: 'm', baseUrl: null } as never,
      { system: 's', user: 'u' },
      BUILD_MAX_OUTPUT_TOKENS,
    );
    expect(JSON.parse(req.body as string).max_tokens).toBe(BUILD_MAX_OUTPUT_TOKENS);
  });
});
