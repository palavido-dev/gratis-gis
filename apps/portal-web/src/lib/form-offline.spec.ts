// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The form outbox follows the feature queue's ownership rules: a
 * response is listed and sent only under the account that captured
 * it, counts toward that account's sign-out warning, and shows up as
 * another account's data after a switch. Before this, A's offline
 * answers on a shared tablet were posted under B's session.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { REFUSAL_REASONS, STATUS_CLASSES, WAITING_REASONS } from './form-send-rules.fixtures';
import {
  ANONYMOUS_SUBMISSION_OWNER,
  countForeignSubmissions,
  countUnsentSubmissions,
  classifySendStatus,
  drain,
  listQueued,
  getQueuedRow,
  markFailed,
  markSent,
  outcomeOfRow,
  pruneSent,
  effectiveStatus,
  failureWasNotARefusal,
  queueCorrection,
  SendRefused,
  SendRetry,
  sendableOffset,
  withoutLocalBytes,
  queueSubmission,
  removeForeignSubmissions,
  resetFormOfflineDbForTests,
  updateQueuedResponse,
} from './form-offline';
import {
  countUnsyncedEdits,
  describeForeignOfflineData,
  removeForeignOfflineData,
} from './offline-store';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetFormOfflineDbForTests();
});

async function capture(owner: string | null, formId = 'form-1') {
  return queueSubmission({
    formId,
    schemaVersion: 1,
    response: { q1: owner ?? 'anon' },
    ownerUserId: owner,
  });
}

describe('form outbox ownership', () => {
  it('stamps the capturing account', async () => {
    const row = await capture('alice');
    expect(row.ownerUserId).toBe('alice');
    const anon = await capture(null);
    expect(anon.ownerUserId).toBe(ANONYMOUS_SUBMISSION_OWNER);
  });

  it("never sends one account's responses under another's session", async () => {
    await capture('alice');
    await capture('bob');
    const sentFor: string[] = [];
    const result = await drain('form-1', 'bob', async (row) => {
      sentFor.push(String(row.response.q1));
    });
    expect(sentFor).toEqual(['bob']);
    expect(result).toEqual({ sent: 1, failed: 0, remaining: 0 });
    // A sent row is no longer listed (the outbox shows what is waiting).
    expect(await listQueued('bob')).toEqual([]);
  });

  it('sends nothing owned while nobody is signed in', async () => {
    await capture('alice');
    const send = jest.fn(async () => {});
    await drain('form-1', null, send);
    expect(send).not.toHaveBeenCalled();
  });

  it('counts unsent responses toward the owner only', async () => {
    const a = await capture('alice');
    await capture('alice');
    await capture('bob');
    await markSent(a.clientId);
    expect(await countUnsentSubmissions('alice')).toBe(1);
    expect(await countForeignSubmissions('alice')).toBe(1);
    expect(await countForeignSubmissions('bob')).toBe(1);
  });

  it('removes only the rows of the other account', async () => {
    await capture('alice');
    await capture('bob');
    expect(await removeForeignSubmissions('bob')).toBe(1);
    expect(await countForeignSubmissions('bob')).toBe(0);
    expect(await countUnsentSubmissions('bob')).toBe(1);
  });
});

describe('responses captured with no account', () => {
  it('are shown but never sent under a later account', async () => {
    await capture(null);
    const send = jest.fn(async () => {});
    await drain('form-1', 'bob', send);
    await drain('form-1', null, send);
    expect(send).not.toHaveBeenCalled();
    const shown = await listQueued('bob');
    expect(shown).toHaveLength(1);
    expect(shown[0]!.ownerUserId).toBe(ANONYMOUS_SUBMISSION_OWNER);
  });

  it('are not counted as another account or as sendable work', async () => {
    await capture(null);
    expect(await countForeignSubmissions('bob')).toBe(0);
    expect(await countUnsentSubmissions('bob')).toBe(0);
    expect(await removeForeignSubmissions('bob')).toBe(0);
    expect(await listQueued('bob')).toHaveLength(1);
  });
});

describe('offline-store includes the form outbox', () => {
  it('warns at sign-out about unsent responses', async () => {
    await capture('alice');
    expect(await countUnsyncedEdits('alice')).toBe(1);
    expect(await countUnsyncedEdits('bob')).toBe(0);
  });

  it('reports and removes responses of another account after a switch', async () => {
    await capture('alice');
    expect(await describeForeignOfflineData('bob')).toEqual({ records: 1, files: 0 });
    expect(await removeForeignOfflineData('bob')).toEqual({ records: 1, files: 0 });
    expect(await describeForeignOfflineData('bob')).toEqual({ records: 0, files: 0 });
  });
});

describe('updateQueuedResponse', () => {
  it('replaces the stored answers of one row and keeps its bookkeeping', async () => {
    await queueSubmission({ formId: 'f', schemaVersion: 1, response: { a: 1 }, ownerUserId: 'alice' });
    const [row] = await listQueued('alice');
    await updateQueuedResponse(row!.clientId, { a: 2 });
    const [after] = await listQueued('alice');
    expect(after).toMatchObject({ clientId: row!.clientId, status: 'queued', response: { a: 2 } });
  });
});

describe('a finished response gives up its local bytes (M2)', () => {
  const photo = { name: 'a.jpg', mimeType: 'image/jpeg', sizeBytes: 3, url: '/u/a', key: 'k', dataUrl: 'data:image/jpeg;base64,AAAA' };

  it('strips dataUrl everywhere once accepted, keeping the uploaded descriptor', async () => {
    const row = await queueSubmission({
      formId: 'f',
      schemaVersion: 1,
      response: { photo, visits: [{ photo }] },
      ownerUserId: 'alice',
    });
    await markSent(row.clientId);
    const after = await getQueuedRow(row.clientId);
    expect(after!.status).toBe('sent');
    expect(JSON.stringify(after!.response)).not.toContain('dataUrl');
    expect(after!.response).toMatchObject({ photo: { url: '/u/a', key: 'k' } });
    expect(after!.sentAt).toBeTruthy();
  });

  it('keeps the bytes of a response that failed', async () => {
    const row = await queueSubmission({ formId: 'f', schemaVersion: 1, response: { photo }, ownerUserId: 'alice' });
    await markFailed(row.clientId, 'refused');
    const after = await getQueuedRow(row.clientId);
    expect(after!.status).toBe('failed');
    expect(JSON.stringify(after!.response)).toContain('dataUrl');
    expect(withoutLocalBytes({ a: [{ dataUrl: 'x', b: 1 }] })).toEqual({ a: [{ b: 1 }] });
  });

  it('lists only unsent rows and prunes sent rows after a week', async () => {
    const a = await queueSubmission({ formId: 'f', schemaVersion: 1, response: {}, ownerUserId: 'alice' });
    const b = await queueSubmission({ formId: 'f', schemaVersion: 1, response: {}, ownerUserId: 'alice' });
    await markSent(a.clientId);
    expect((await listQueued('alice')).map((r) => r.clientId)).toEqual([b.clientId]);
    expect(await pruneSent()).toBe(0);
    expect(await pruneSent(Date.now() + 8 * 24 * 60 * 60 * 1000)).toBe(1);
    expect(await getQueuedRow(a.clientId)).toBeNull();
    expect(await getQueuedRow(b.clientId)).not.toBeNull();
  });

  it('a drain prunes old sent rows by itself', async () => {
    const a = await queueSubmission({ formId: 'f', schemaVersion: 1, response: {}, ownerUserId: 'alice' });
    await markSent(a.clientId);
    jest.useFakeTimers({ now: Date.now() + 8 * 24 * 60 * 60 * 1000, doNotFake: ['setTimeout', 'setImmediate', 'queueMicrotask', 'nextTick'] });
    try {
      await drain('f', 'alice', async () => {});
    } finally {
      jest.useRealTimers();
    }
    expect(await getQueuedRow(a.clientId)).toBeNull();
  });
});

describe('what the person is told after a send (U1)', () => {
  it('maps the stored row to an outcome', () => {
    expect(outcomeOfRow(null)).toEqual({ kind: 'sent' });
    expect(outcomeOfRow({ status: 'sent' })).toEqual({ kind: 'sent' });
    expect(outcomeOfRow({ status: 'queued' })).toEqual({ kind: 'saved' });
    expect(outcomeOfRow({ status: 'sending' })).toEqual({ kind: 'saved' });
    expect(outcomeOfRow({ status: 'failed', lastError: 'Choice removed' })).toEqual({
      kind: 'failed',
      reason: 'Choice removed',
    });
  });
});

describe('the capture offset (S1 follow-up)', () => {
  it('sends only a whole number of minutes within +/-14 hours', () => {
    expect(sendableOffset({ utcOffsetMinutes: -420 })).toEqual({ utcOffsetMinutes: -420 });
    expect(sendableOffset({ utcOffsetMinutes: 0 })).toEqual({ utcOffsetMinutes: 0 });
    expect(sendableOffset({ utcOffsetMinutes: 840 })).toEqual({ utcOffsetMinutes: 840 });
    for (const bad of [841, -841, 5.5, NaN, Infinity, '60', null, undefined]) {
      expect(sendableOffset({ utcOffsetMinutes: bad })).toEqual({});
    }
    expect(sendableOffset({})).toEqual({});
  });
});

describe('correcting a refused response', () => {
  const photo = { name: 'a.jpg', mimeType: 'image/jpeg', sizeBytes: 3, url: '/u/a', key: 'feature-attachment/o/x/a.jpg' };

  it('adds the corrected copy and removes the refused one in one step', async () => {
    const old = await queueSubmission({ formId: 'f', schemaVersion: 1, response: { color: 'gone' }, ownerUserId: 'alice' });
    await markFailed(old.clientId, 'color: not one of the choices');
    const fixed = await queueCorrection({
      formId: 'f', schemaVersion: 1, response: { color: 'red' }, ownerUserId: 'alice', replaces: old.clientId,
    });
    expect((await listQueued('alice')).map((r) => r.clientId)).toEqual([fixed.clientId]);
    expect(await getQueuedRow(old.clientId)).toBeNull();
  });

  it('leaves the old row alone when something else has taken it since', async () => {
    const old = await queueSubmission({ formId: 'f', schemaVersion: 1, response: { color: 'gone' }, ownerUserId: 'alice' });
    // Not refused any more (the background sender holds it, or it was sent): it is not deleted.
    const fixed = await queueCorrection({
      formId: 'f', schemaVersion: 1, response: { color: 'red' }, ownerUserId: 'alice', replaces: old.clientId,
    });
    expect(await getQueuedRow(old.clientId)).not.toBeNull();
    expect(await getQueuedRow(fixed.clientId)).not.toBeNull();
  });

  it('brings the photos of the refused response along to the server', async () => {
    const old = await queueSubmission({
      formId: 'f', schemaVersion: 1, response: { color: 'gone', photo, visits: [{ photo }] }, ownerUserId: 'alice',
    });
    await markFailed(old.clientId, 'refused');
    const refused = (await getQueuedRow(old.clientId))!;
    // The form opens with the stored answers, the person fixes the colour, the runtime hands them back.
    const fixed = await queueCorrection({
      formId: 'f', schemaVersion: 2, response: { ...refused.response, color: 'red' }, ownerUserId: 'alice', replaces: old.clientId,
    });
    const posted: Array<Record<string, unknown>> = [];
    await drain('f', 'alice', async (row) => {
      posted.push(row.response);
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ color: 'red', photo: { key: photo.key }, visits: [{ photo: { key: photo.key } }] });
    expect((await getQueuedRow(fixed.clientId))!.schemaVersion).toBe(2);
  });
});

describe('refused is not the same as no answer (M1)', () => {
  async function one() {
    return queueSubmission({ formId: 'f', schemaVersion: 1, response: { q: 1 }, ownerUserId: 'alice' });
  }

  it('a real refusal marks the row failed with the reason', async () => {
    const row = await one();
    await drain('f', 'alice', async () => {
      throw new SendRefused('Colour is not one of the choices');
    });
    const after = await getQueuedRow(row.clientId);
    expect(after).toMatchObject({ status: 'failed', lastError: 'Colour is not one of the choices', attempts: 1 });
    expect(outcomeOfRow(after)).toEqual({ kind: 'failed', reason: 'Colour is not one of the choices' });
  });

  it('no answer, a server error or anything unexpected keeps it waiting', async () => {
    for (const thrown of [new SendRetry('Failed to fetch'), new TypeError('Failed to fetch'), new Error('boom')]) {
      const row = await one();
      await drain('f', 'alice', async () => {
        throw thrown;
      });
      const after = await getQueuedRow(row.clientId);
      expect(after).toMatchObject({ status: 'queued', attempts: 1 });
      expect(outcomeOfRow(after)).toEqual({ kind: 'saved' });
      // It is picked up again on the next drain, and sent when the network is back.
      const result = await drain('f', 'alice', async () => {});
      expect(result.sent).toBeGreaterThanOrEqual(1);
      expect((await getQueuedRow(row.clientId))!.status).toBe('sent');
    }
  });

  it('an expired sign-in keeps it waiting and says signing in again sends it', async () => {
    const row = await one();
    await drain('f', 'alice', async () => {
      throw new SendRetry('Sign in again', true);
    });
    const after = await getQueuedRow(row.clientId);
    expect(after).toMatchObject({ status: 'queued', needsSignIn: true });
    expect(outcomeOfRow(after)).toEqual({ kind: 'saved', signIn: true });
    await drain('f', 'alice', async () => {});
    expect((await getQueuedRow(row.clientId))!.needsSignIn).toBeUndefined();
  });
});

describe('classifySendStatus', () => {
  it('only a 4xx with a reason is a refusal (shared list)', () => {
    for (const [status, expected] of STATUS_CLASSES) {
      expect([status, classifySendStatus(status)]).toEqual([status, expected]);
    }
  });
});

describe('rows an older build or the background sender stored as failed', () => {
  it('treats 5xx, 401, 408, 429 and network errors as waiting, not refused (shared list)', () => {
    for (const e of WAITING_REASONS) {
      expect(failureWasNotARefusal(e)).toBe(true);
      expect(effectiveStatus({ status: 'failed', lastError: e })).toBe('queued');
      expect(outcomeOfRow({ status: 'failed', lastError: e })).toEqual({ kind: 'saved' });
    }
    for (const e of REFUSAL_REASONS) {
      expect(failureWasNotARefusal(e)).toBe(false);
      expect(effectiveStatus({ status: 'failed', ...(e !== undefined ? { lastError: e } : {}) })).toBe('failed');
    }
  });

  it('is sent again with its same id, and is not replaced by an edit', async () => {
    const row = await queueSubmission({ formId: 'f', schemaVersion: 1, response: { q: 1 }, ownerUserId: 'alice' });
    await markFailed(row.clientId, '502 Bad Gateway');
    const fixed = await queueCorrection({ formId: 'f', schemaVersion: 1, response: { q: 2 }, ownerUserId: 'alice', replaces: row.clientId });
    // Not a refusal, so the old row is kept (it may be stored on the server already).
    expect(await getQueuedRow(row.clientId)).not.toBeNull();
    const sentIds: string[] = [];
    await drain('f', 'alice', async (r) => {
      sentIds.push(r.clientId);
    });
    expect(sentIds).toContain(row.clientId);
    expect(sentIds).toContain(fixed.clientId);
  });
});

describe('a response the server refused is not sent again by itself', () => {
  it('skips it on an ordinary drain and sends it only on Try again', async () => {
    const refused = await queueSubmission({ formId: 'f', schemaVersion: 1, response: { q: 1 }, ownerUserId: 'alice' });
    await markFailed(refused.clientId, '422 color is not one of the choices');
    const waiting = await queueSubmission({ formId: 'f', schemaVersion: 1, response: { q: 2 }, ownerUserId: 'alice' });
    await markFailed(waiting.clientId, '502 Bad Gateway');
    const sent: string[] = [];
    const send = async (r: { clientId: string }) => {
      sent.push(r.clientId);
    };
    await drain('f', 'alice', send);
    expect(sent).toEqual([waiting.clientId]);
    expect((await getQueuedRow(refused.clientId))!.status).toBe('failed');
    sent.length = 0;
    await drain('f', 'alice', send, { retryRefused: true });
    expect(sent).toEqual([refused.clientId]);
    expect((await getQueuedRow(refused.clientId))!.status).toBe('sent');
  });
});

describe('rows an older build or the background sender stored as failed', () => {
  it('treats 5xx, 401, 408, 429 and network errors as waiting, not refused', () => {
    for (const e of ['502 Bad Gateway', '500 {"message":"x"}', '503', '401 Unauthorized', '408 Request Timeout', '429 Too Many Requests', 'Failed to fetch', 'NetworkError when attempting to fetch resource.', 'Load failed', 'The request timed out']) {
      expect(failureWasNotARefusal(e)).toBe(true);
      expect(effectiveStatus({ status: 'failed', lastError: e })).toBe('queued');
      expect(outcomeOfRow({ status: 'failed', lastError: e })).toEqual({ kind: 'saved' });
    }
    for (const e of ['422 {"message":"color is not one of the choices"}', 'color: not one of the choices', '400 Bad Request', undefined, '']) {
      expect(failureWasNotARefusal(e)).toBe(false);
      expect(effectiveStatus({ status: 'failed', ...(e !== undefined ? { lastError: e } : {}) })).toBe('failed');
    }
  });

  it('is sent again with its same id, and is not replaced by an edit', async () => {
    const row = await queueSubmission({ formId: 'f', schemaVersion: 1, response: { q: 1 }, ownerUserId: 'alice' });
    await markFailed(row.clientId, '502 Bad Gateway');
    const fixed = await queueCorrection({ formId: 'f', schemaVersion: 1, response: { q: 2 }, ownerUserId: 'alice', replaces: row.clientId });
    // Not a refusal, so the old row is kept (it may be stored on the server already).
    expect(await getQueuedRow(row.clientId)).not.toBeNull();
    const sentIds: string[] = [];
    await drain('f', 'alice', async (r) => {
      sentIds.push(r.clientId);
    });
    expect(sentIds).toContain(row.clientId);
    expect(sentIds).toContain(fixed.clientId);
  });
});
