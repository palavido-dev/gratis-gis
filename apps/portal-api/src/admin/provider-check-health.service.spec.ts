// SPDX-License-Identifier: AGPL-3.0-or-later

import { renderNotification } from '../notifications/templates.js';
import { isAboutClientSecret } from './provider-check-health.service.js';

const ctx = { orgLabel: 'Org', baseUrl: 'https://portal.example.test' };

describe('the provider check notice', () => {
  it('names the real reason and mentions the client secret only when the answer is about it', () => {
    const wrongBody = renderNotification(
      'sign_in_address',
      { kind: 'provider_check_misconfigured', alias: 'microsoft', reason: 'HTTP 400 invalid_request AADSTS900144', aboutSecret: isAboutClientSecret('HTTP 400 invalid_request AADSTS900144') },
      ctx,
    )!;
    expect(wrongBody.text).toContain('HTTP 400 invalid_request AADSTS900144');
    expect(wrongBody.text).not.toMatch(/client secret/i);
    expect(wrongBody.text).toContain('NOT cut off quickly');

    const secret = renderNotification(
      'sign_in_address',
      { kind: 'provider_check_misconfigured', alias: 'microsoft', reason: 'HTTP 401 invalid_client AADSTS7000222', aboutSecret: isAboutClientSecret('HTTP 401 invalid_client AADSTS7000222') },
      ctx,
    )!;
    expect(secret.text).toMatch(/client secret/i);
  });

  it('recognises the answers that are about the secret', () => {
    expect(isAboutClientSecret('HTTP 401 invalid_client')).toBe(true);
    expect(isAboutClientSecret('no client secret is saved for this method')).toBe(true);
    expect(isAboutClientSecret('HTTP 400 invalid_grant AADSTS70008')).toBe(false);
    expect(isAboutClientSecret('')).toBe(false);
  });
});
