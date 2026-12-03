// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, ForbiddenException, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { SamplesService, type SeedSampleDataResult } from './samples.service.js';
import { ShowcaseService } from './showcase.service.js';
import { SAMPLE_DATA_DISABLED_MESSAGE, isSampleDataDisabled } from './sample-data-env.js';

/**
 * "Load sample data" endpoint (#147 Phase 1). Lives under the items
 * path because the button that fires it sits on the items page and
 * the effect is "items appear"; the seeding logic itself is the
 * SamplesService's job.
 *
 * POST /api/items/sample-data
 *   -> { created: string[], skipped: string[] } keyed by seedKind
 *      slug. Re-invoking on a fully seeded org reports everything
 *      skipped (idempotent by design).
 *
 * Authorization: any signed-in org admin or contributor (the
 * can_publish_items capability). Viewers get a 403 from the service.
 * Both endpoints return 403 when PORTAL_DISABLE_SAMPLE_DATA is set.
 */
@ApiTags('items')
@ApiBearerAuth()
@Controller('items')
export class SamplesController {
  constructor(
    private readonly samples: SamplesService,
    private readonly showcase: ShowcaseService,
  ) {}

  @Post('sample-data')
  loadSampleData(@CurrentUser() user: AuthUser): Promise<SeedSampleDataResult> {
    assertSampleDataEnabled();
    return this.samples.seedSampleData(user);
  }

  /**
   * POST /api/items/showcase-data
   * Same shape as sample-data. Loads the public-demo dashboards
   * (storm events, water quality, Elkins in 3D) under
   * seedKind sample:showcase-*.
   */
  @Post('showcase-data')
  loadShowcase(@CurrentUser() user: AuthUser): Promise<SeedSampleDataResult> {
    assertSampleDataEnabled();
    return this.showcase.seed(user);
  }
}

function assertSampleDataEnabled(): void {
  if (isSampleDataDisabled()) throw new ForbiddenException(SAMPLE_DATA_DISABLED_MESSAGE);
}
