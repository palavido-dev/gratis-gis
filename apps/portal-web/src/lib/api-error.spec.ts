// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  apiErrorMessage,
  errorBodyCode,
  parseApiError,
  parseApiErrorDetail,
  presentApiFailure,
  presentClientFailure,
  rateLimitSentence,
  readApiFailure,
  sanitizePublicDetail,
} from './api-error';

function statusLine(status: number, code: string | null): string {
  return code ? `HTTP ${status} (${code})` : `HTTP ${status}`;
}

describe('parseApiError', () => {
  it('uses the Nest message and drops the wrapper', async () => {
    const res = new Response(
      JSON.stringify({
        message: 'Could not load sign-in settings.',
        error: 'Bad Gateway',
        statusCode: 502,
      }),
      { status: 502, headers: { 'content-type': 'application/json' } },
    );
    await expect(parseApiError(res, 'Could not load sign-in settings')).resolves.toBe(
      'Could not load sign-in settings.',
    );
  });

  it('joins validation messages', async () => {
    const res = new Response(
      JSON.stringify({ message: ['Alias is too long.', 'Name is required.'] }),
      { status: 400 },
    );
    await expect(parseApiError(res)).resolves.toBe(
      'Alias is too long. Name is required.',
    );
  });

  it('keeps the status on the sentence so not-found checks still match', async () => {
    const res = new Response(
      JSON.stringify({ message: 'Item not found' }),
      { status: 404 },
    );
    await expect(apiErrorMessage(res, 'Could not load the item')).resolves.toBe(
      'Item not found (404)',
    );
  });

  it('hides an HTML error page behind the status', async () => {
    const res = new Response('<html><body>Bad Gateway</body></html>', {
      status: 502,
    });
    await expect(parseApiError(res, 'Could not load sign-in settings')).resolves.toBe(
      'Could not load sign-in settings (502).',
    );
  });
});

describe('readApiFailure', () => {
  it('keeps the server sentence, the code, and the request id', async () => {
    const res = new Response(
      JSON.stringify({
        message: 'Creating items requires the contributor or admin role.',
        statusCode: 403,
        code: 'session-expired',
        requestId: 'abc12345abcd',
      }),
      {
        status: 403,
        headers: { 'x-request-id': 'abc12345abcd' },
      },
    );
    const failure = await readApiFailure(res);
    expect(
      presentApiFailure('The layer could not be created.', failure, statusLine),
    ).toEqual({
      summary: 'The layer could not be created.',
      detail: 'Creating items requires the contributor or admin role.',
      requestId: 'abc12345abcd',
    });
  });

  it('shows the status when the body is only the generic sentence', async () => {
    const res = new Response(
      JSON.stringify({
        message: 'Internal server error',
        statusCode: 500,
        requestId: 'abc12345abcd',
      }),
      { status: 500 },
    );
    const failure = await readApiFailure(res);
    expect(presentApiFailure('Could not create.', failure, statusLine)).toEqual({
      summary: 'Could not create.',
      detail: 'HTTP 500',
      requestId: 'abc12345abcd',
    });
  });

  it('shows an admin one-line detail under a generic message', async () => {
    const res = new Response(
      JSON.stringify({
        message: 'Internal server error',
        detail: 'relation "item" does not exist',
        requestId: 'abc12345abcd',
      }),
      { status: 500 },
    );
    const failure = await readApiFailure(res);
    expect(failure.detail).toBe('relation "item" does not exist');
    expect(
      presentApiFailure('Could not create.', failure, statusLine).detail,
    ).toBe('relation "item" does not exist');
  });

  it('hides a stack and a password even when the server sent them', async () => {
    const res = new Response(
      JSON.stringify({
        message:
          'password=hunter2\n    at ItemService.create (items.service.ts:10:5)',
        requestId: '../not a safe id',
      }),
      { status: 500, headers: { 'x-request-id': 'bad id' } },
    );
    const failure = await readApiFailure(res);
    expect(failure.detail).toBeNull();
    expect(failure.requestId).toBeNull();
    expect(presentApiFailure('Could not create.', failure, statusLine).detail).toBe(
      'HTTP 500',
    );
  });

  it('hides an HTML error page behind the status', async () => {
    const res = new Response('<html><body>Bad Gateway</body></html>', {
      status: 502,
      headers: { 'x-request-id': 'abc12345abcd' },
    });
    const shown = presentApiFailure(
      'Could not create.',
      await readApiFailure(res),
      statusLine,
    );
    expect(shown.detail).toBe('HTTP 502');
    expect(shown.requestId).toBe('abc12345abcd');
    expect(shown.detail).not.toContain('html');
  });

  it('joins validation messages and appends a machine code only as a fallback', async () => {
    const res = new Response(
      JSON.stringify({
        message: ['Alias is too long.', 'Name is required.'],
        error: 'Bad Request',
        code: 'validation',
      }),
      { status: 400 },
    );
    const failure = await readApiFailure(res);
    expect(failure.detail).toBe('Alias is too long. Name is required.');
    expect(failure.code).toBe('validation');
    expect(presentApiFailure('Could not create.', failure, statusLine).detail).toBe(
      'Alias is too long. Name is required.',
    );
  });

  it('shows a client exception without a stack', () => {
    const shown = presentClientFailure(
      'The layer could not be created.',
      new Error('crypto.randomUUID is not a function'),
    );
    expect(shown).toEqual({
      summary: 'The layer could not be created.',
      detail: 'crypto.randomUUID is not a function',
      requestId: null,
    });
    expect(
      sanitizePublicDetail(
        'boom\n    at createNewLayer (add-layer-dialog.tsx:92:24)',
      ),
    ).toBeNull();
    expect(
      presentClientFailure('Failed to read file.', new Error('boom\n    at read (file.ts:1:1)')),
    ).toEqual({
      summary: 'Failed to read file.',
      detail: null,
      requestId: null,
    });
  });
});

describe('errorBodyCode', () => {
  it('reads the code a server error body carries', () => {
    expect(
      errorBodyCode(JSON.stringify({ statusCode: 409, code: 'already_member', message: 'x' })),
    ).toBe('already_member');
  });

  it('is null without a code, or without JSON', () => {
    expect(errorBodyCode(JSON.stringify({ statusCode: 409, message: 'x' }))).toBeNull();
    expect(errorBodyCode('<html>')).toBeNull();
    expect(errorBodyCode(JSON.stringify({ code: 7 }))).toBeNull();
  });
});

describe('a generic 429 never shows the throttler text', () => {
  const raw = () =>
    new Response(
      JSON.stringify({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }),
      { status: 429, headers: { 'retry-after': '12' } },
    );

  it('parseApiError says what to do and how long to wait', async () => {
    await expect(parseApiError(raw(), 'Could not load')).resolves.toBe(
      'Too many requests. Try again in 12 seconds.',
    );
  });

  it('apiErrorMessage keeps the status for callers that match on it', async () => {
    await expect(apiErrorMessage(raw())).resolves.toBe(
      'Too many requests. Try again in 12 seconds. (429)',
    );
  });

  it('readApiFailure carries the same sentence and a code', async () => {
    const failure = await readApiFailure(raw());
    expect(failure.detail).toBe('Too many requests. Try again in 12 seconds.');
    expect(failure.code).toBe('rate-limited');
    expect(JSON.stringify(failure)).not.toMatch(/Throttler/);
  });

  it('an empty 429 and the plain Nest text get the same sentence', async () => {
    await expect(parseApiError(new Response('', { status: 429 }))).resolves.toBe(
      'Too many requests. Wait a moment and try again.',
    );
    await expect(
      parseApiError(
        new Response(JSON.stringify({ statusCode: 429, message: 'Too Many Requests' }), {
          status: 429,
        }),
      ),
    ).resolves.toBe('Too many requests. Wait a moment and try again.');
  });

  it('without Retry-After it still asks the person to wait', () => {
    expect(rateLimitSentence(null)).toBe('Too many requests. Wait a moment and try again.');
    expect(rateLimitSentence('1')).toBe('Too many requests. Try again in 1 second.');
  });
});

describe('a specific 429 keeps its own message and code', () => {
  const quota = () =>
    new Response(
      JSON.stringify({
        statusCode: 429,
        code: 'ai_quota_exceeded',
        message: 'Your organization used its AI quota for this month.',
      }),
      { status: 429, headers: { 'retry-after': '30' } },
    );
  const imports = () =>
    new Response(
      JSON.stringify({ statusCode: 429, message: 'Too many imports are already running. Try again soon.' }),
      { status: 429 },
    );

  it('keeps the AI quota message and code', async () => {
    const failure = await readApiFailure(quota());
    expect(failure.code).toBe('ai_quota_exceeded');
    expect(failure.detail).toBe('Your organization used its AI quota for this month.');
    await expect(parseApiError(quota())).resolves.toBe(
      'Your organization used its AI quota for this month.',
    );
  });

  it('keeps a message that has no code', async () => {
    await expect(parseApiError(imports())).resolves.toBe(
      'Too many imports are already running. Try again soon.',
    );
    const failure = await readApiFailure(imports());
    expect(failure.detail).toBe('Too many imports are already running. Try again soon.');
    expect(failure.code).toBeNull();
  });

  it('keeps the offline queue reading the code of a refused write', async () => {
    const detail = await parseApiErrorDetail(quota());
    expect(detail).toEqual({
      kind: 'message',
      text: 'Your organization used its AI quota for this month.',
    });
  });
});
