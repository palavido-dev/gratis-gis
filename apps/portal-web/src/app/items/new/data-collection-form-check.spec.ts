// SPDX-License-Identifier: AGPL-3.0-or-later
import { checkAnswersEditable, loadAllForms } from './data-collection-form-check';

function res(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: { get: (k: string) => headers[k] ?? null },
  } as unknown as Response;
}

describe('checkAnswersEditable', () => {
  it('passes when the person can edit the answers table', async () => {
    const f = jest.fn(async () => res(200, { canEdit: true }));
    await expect(checkAnswersEditable(f, 'L')).resolves.toEqual({ status: 'ok' });
  });

  it('refuses a table the person can only read, and names the owner', async () => {
    const f = jest.fn(async (url: string) =>
      url.endsWith('/permissions') ? res(200, { canEdit: false }) : res(200, { ownerId: 'u-1' }),
    );
    await expect(checkAnswersEditable(f, 'L')).resolves.toEqual({ status: 'denied', ownerId: 'u-1' });
  });

  it('refuses a table the person cannot see at all', async () => {
    const f = jest.fn(async () => res(404, {}));
    await expect(checkAnswersEditable(f, 'L')).resolves.toEqual({ status: 'denied', ownerId: null });
  });

  it('does not let the person through when the check fails', async () => {
    await expect(checkAnswersEditable(async () => res(500, {}), 'L')).resolves.toEqual({ status: 'error' });
    await expect(
      checkAnswersEditable(async () => {
        throw new Error('offline');
      }, 'L'),
    ).resolves.toEqual({ status: 'error' });
    await expect(checkAnswersEditable(async () => res(200, {}), 'L')).resolves.toMatchObject({ status: 'denied' });
  });
});

describe('loadAllForms', () => {
  it('reads every page until the total is reached', async () => {
    const page = (n: number, start: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `f${start + i}`, title: `F${start + i}` }));
    const f = jest.fn(async (url: string) => {
      const offset = Number(new URL(url, 'http://x').searchParams.get('offset'));
      return offset === 0
        ? res(200, page(500, 0), { 'X-Total-Count': '620' })
        : res(200, page(120, 500), { 'X-Total-Count': '620' });
    });
    const all = await loadAllForms(f);
    expect(all).toHaveLength(620);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('stops after one short page', async () => {
    const f = jest.fn(async () => res(200, [{ id: 'a', title: 'A' }], { 'X-Total-Count': '1' }));
    await expect(loadAllForms(f)).resolves.toHaveLength(1);
    expect(f).toHaveBeenCalledTimes(1);
  });
});
