// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from '@jest/globals';

import { HttpProviderCheckGateway } from './provider-check.gateway.js';

describe('HttpProviderCheckGateway.refresh', () => {
  it('refuses a token address on a private network unless the operator named the host', async () => {
    delete process.env.OIDC_ALLOWED_HOSTS;
    const gw = new HttpProviderCheckGateway();
    const res = await gw.refresh(
      { clientId: 'app', tokenUrl: 'https://127.0.0.1/token', scope: 'openid offline_access' },
      'secret',
      'refresh-token',
    );
    // Nothing was sent: the answer is "could not reach", which keeps the last state.
    expect(res).toEqual({ status: 0, body: null });
  });

  it('refuses the cloud metadata address even when asked politely', async () => {
    const gw = new HttpProviderCheckGateway();
    const res = await gw.refresh(
      { clientId: 'app', tokenUrl: 'https://169.254.169.254/token', scope: 'openid' },
      'secret',
      'refresh-token',
    );
    expect(res.status).toBe(0);
  });
});
