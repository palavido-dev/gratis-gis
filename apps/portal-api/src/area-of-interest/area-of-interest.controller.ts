// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  Body,
  Controller,
  HttpException,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { Public } from '../auth/public.decorator.js';
import { AreaOfInterestService } from './area-of-interest.service.js';

/** New shapes one address may register in a day. A person drawing makes tens. */
export const DAILY_BUDGET = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED = 10_000;

/**
 * Per-process daily count by address, like the rest of the throttling
 * here. It sits beside the per-minute throttle because 60 a minute for
 * a day is 86,000 requests, and each distinct shape is a row.
 */
export class DailyBudget {
  private readonly seen = new Map<string, { start: number; n: number }>();

  constructor(
    private readonly limit = DAILY_BUDGET,
    private readonly now: () => number = Date.now,
  ) {}

  /** Count one registration; false when the address is over budget. */
  take(address: string): boolean {
    const t = this.now();
    if (this.seen.size >= MAX_TRACKED) {
      for (const [k, v] of this.seen) if (t - v.start >= DAY_MS) this.seen.delete(k);
      // Still full of live entries: forget the oldest rather than grow.
      if (this.seen.size >= MAX_TRACKED) {
        const first = this.seen.keys().next().value;
        if (first !== undefined) this.seen.delete(first);
      }
    }
    let e = this.seen.get(address);
    if (!e || t - e.start >= DAY_MS) {
      e = { start: t, n: 0 };
      this.seen.set(address, e);
    }
    e.n += 1;
    return e.n <= this.limit;
  }
}

@ApiTags('areas-of-interest')
@Controller('areas-of-interest')
export class AreaOfInterestController {
  private readonly budget = new DailyBudget();

  constructor(private readonly areas: AreaOfInterestService) {}

  /**
   * Resolve an area for What's Here (#796) and return the id the
   * aggregate reads take as `?area=`.
   *
   * Public, because a public app screens for anonymous visitors and
   * its reads go through the public aggregate mirror. What keeps that
   * safe, in place of the honeypot the feedback form uses:
   *   - it stores a shape and nothing else, and reads no table;
   *   - the body is held to the shared geometry limits (256 KiB,
   *     50,000 vertices) before PostGIS sees it, and so is the result;
   *   - rows are content addressed, so repeating a request adds
   *     nothing; rows never read back go after six hours, the rest
   *     after a week;
   *   - the table as a whole is capped by rows and bytes, because it
   *     belongs to no org and so counts against nobody's storage;
   *   - this throttle, tighter than the global one, and a daily
   *     budget per address.
   * A screen registers once per edit of the area, not once per layer,
   * so 60 a minute is far above what a person drawing produces.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Post()
  register(@Body() body: unknown, @Req() req: { ip?: string }) {
    if (!this.budget.take(req.ip ?? 'unknown')) {
      throw new HttpException(
        'Too many areas from this address today. Try again tomorrow.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return this.areas.register(body);
  }
}
