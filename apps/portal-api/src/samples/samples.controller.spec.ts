// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { SamplesController } from './samples.controller.js';
import { isSampleDataDisabled } from './sample-data-env.js';

const user = { id: 'u1', orgId: 'o1' } as AuthUser;
const result = { created: [], skipped: [] };

describe('PORTAL_DISABLE_SAMPLE_DATA', () => {
  const saved = process.env.PORTAL_DISABLE_SAMPLE_DATA;
  const samples = { seedSampleData: jest.fn().mockResolvedValue(result) };
  const showcase = { seed: jest.fn().mockResolvedValue(result) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const controller = new SamplesController(samples as any, showcase as any);

  beforeEach(() => {
    samples.seedSampleData.mockClear();
    showcase.seed.mockClear();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.PORTAL_DISABLE_SAMPLE_DATA;
    else process.env.PORTAL_DISABLE_SAMPLE_DATA = saved;
  });

  it('is off when unset or empty', () => {
    delete process.env.PORTAL_DISABLE_SAMPLE_DATA;
    expect(isSampleDataDisabled()).toBe(false);
    process.env.PORTAL_DISABLE_SAMPLE_DATA = '';
    expect(isSampleDataDisabled()).toBe(false);
    process.env.PORTAL_DISABLE_SAMPLE_DATA = '0';
    expect(isSampleDataDisabled()).toBe(false);
  });

  it.each(['1', 'true', 'TRUE', 'yes', 'on'])('is on for %s', (v) => {
    process.env.PORTAL_DISABLE_SAMPLE_DATA = v;
    expect(isSampleDataDisabled()).toBe(true);
  });

  it('seeds as before when unset', async () => {
    delete process.env.PORTAL_DISABLE_SAMPLE_DATA;
    await expect(controller.loadSampleData(user)).resolves.toBe(result);
    await expect(controller.loadShowcase(user)).resolves.toBe(result);
  });

  it('refuses both endpoints with 403 and seeds nothing when set', () => {
    process.env.PORTAL_DISABLE_SAMPLE_DATA = '1';
    expect(() => controller.loadSampleData(user)).toThrow(ForbiddenException);
    expect(() => controller.loadShowcase(user)).toThrow(/PORTAL_DISABLE_SAMPLE_DATA/);
    expect(samples.seedSampleData).not.toHaveBeenCalled();
    expect(showcase.seed).not.toHaveBeenCalled();
  });
});
