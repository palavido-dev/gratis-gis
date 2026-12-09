// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  Body,
  Controller,
  HttpException,
  HttpStatus,
  Optional,
  Post,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { McpCallCredentialService } from '../auth/mcp-call-credential.service.js';
import { Public } from '../auth/public.decorator.js';
import { assistantTrackerKey } from '../common/tenant-throttler.guard.js';
import { AreaOfInterestService } from './area-of-interest.service.js';

/** New shapes one address may register in a day. A person drawing makes tens. */
export const DAILY_BUDGET = 1_000;
/**
 * Request bytes one address may send in a day. Without it, two addresses
 * posting 256 KiB shapes could fill the table's ceiling within a day even
 * under the count limit. Real shapes are a few KiB.
 */
export const DAILY_BYTES = 16 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED = 10_000;

/**
 * Per-process daily count by address, like the rest of the throttling
 * here. It sits beside the per-minute throttle because 60 a minute for
 * a day is 86,000 requests, and each distinct shape is a row.
 */
export class DailyBudget {
  private readonly seen = new Map<string, { start: number; n: number; bytes: number }>();

  constructor(
    private readonly limit = DAILY_BUDGET,
    private readonly now: () => number = Date.now,
    private readonly byteLimit = DAILY_BYTES,
  ) {}

  /** Count one registration of `bytes`; false when the address is over budget. */
  take(address: string, bytes = 0): boolean {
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
      e = { start: t, n: 0, bytes: 0 };
      this.seen.set(address, e);
    }
    e.n += 1;
    e.bytes += bytes;
    return e.n <= this.limit && e.bytes <= this.byteLimit;
  }
}

/** Size of the request body as sent, good enough to charge a budget. */
function approxBytes(body: unknown): number {
  try {
    return JSON.stringify(body)?.length ?? 0;
  } catch {
    return 0;
  }
}

@ApiTags('areas-of-interest')
@Controller('areas-of-interest')
export class AreaOfInterestController {
  private readonly budget = new DailyBudget();

  constructor(
    private readonly areas: AreaOfInterestService,
    @Optional() private readonly mcpCall?: McpCallCredentialService,
  ) {}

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
   *   - on a many-org install every row names the org it counts
   *     against (the caller's, the address's, or the public item's in
   *     the body) and is held to that org's own ceilings, so one
   *     org's public map cannot use up the room other orgs have; the
   *     table as a whole is capped by rows and bytes too, as a backstop;
   *   - this throttle, tighter than the global one, and a daily
   *     budget per address.
   * A screen registers once per edit of the area, not once per layer,
   * so 60 a minute is far above what a person drawing produces.
   */
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Post()
  register(@Body() body: unknown, @Req() req: { ip?: string; headers?: Record<string, unknown> }) {
    // An assistant's call is counted against the person it is for: its address
    // is the AI vendor's, shared by everyone who uses that assistant.
    const who = assistantTrackerKey(req, this.mcpCall) ?? req.ip ?? 'unknown';
    if (!this.budget.take(who, approxBytes(body))) {
      throw new HttpException(
        'Too many areas from this address today. Try again tomorrow.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return this.areas.register(body);
  }
}
