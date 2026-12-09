// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  HttpCode,
  Injectable,
  NotFoundException,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { addressAnswersFor, HostOrgResolver } from '../common/host-context.middleware.js';
import { normalizeCustomHostname } from '../common/custom-domain.js';
import { OperatorApi } from '../common/operator-api.js';
import { hostRoutingEnabled } from '../common/tenant-host.js';
import { isInternalAddress, PROXY_HEADERS } from '../operator/operator-config.js';

/**
 * Only the proxy's own certificate check may call this: a direct call
 * from the private network with no proxy headers. Anything that came
 * through the public proxy (it always adds X-Forwarded-Host) is told
 * the route does not exist.
 */
@Injectable()
export class InternalOnlyGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<{
      headers: Record<string, unknown>;
      socket?: { remoteAddress?: string };
    }>();
    for (const h of PROXY_HEADERS) {
      if (req.headers[h] !== undefined) throw new NotFoundException();
    }
    if (!isInternalAddress(req.socket?.remoteAddress)) throw new NotFoundException();
    return true;
  }
}

/**
 * Caddy asks before it makes a certificate for a name it has no
 * certificate for: `GET /api/internal/tls-ask?domain=maps.example.org`.
 * A 200 means "make one", anything else means "do not". Only a name
 * whose owner proved it (verified or active) and whose org is in a
 * state that serves addresses is approved. Every other name, including
 * our own base domain, gets the same 404, so the answer tells a caller
 * nothing about which names are claimed.
 */
/**
 * A bound on lookups the answer cache cannot serve. Anyone can start a
 * TLS handshake with any name, and Caddy asks for each one, so without
 * this a stream of made-up names would be a stream of queries. A name
 * already remembered (found or not found) costs nothing; only new names
 * take a token, about `RATE` a second with room for a short burst.
 * Out of tokens, the ask is refused: a real name is asked again on its
 * next handshake.
 */
export class MissBudget {
  private tokens: number;
  private at = Date.now();
  constructor(private readonly rate = 20, private readonly burst = 40) {
    this.tokens = burst;
  }
  take(now = Date.now()): boolean {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

@ApiExcludeController()
@OperatorApi()
@UseGuards(InternalOnlyGuard)
@Controller('internal')
export class TlsAskController {
  private readonly budget = new MissBudget();

  constructor(private readonly resolver: HostOrgResolver) {}

  @Get('tls-ask')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async ask(@Query('domain') domain?: string): Promise<string> {
    if (!hostRoutingEnabled() || typeof domain !== 'string') throw new NotFoundException();
    const n = normalizeCustomHostname(domain);
    // Exactly the name as given: no scheme, path, port or trailing dot.
    if (!n.ok || n.hostname !== domain) throw new NotFoundException();
    const known = this.resolver.peekCustom(n.hostname);
    // Only a name nothing is remembered about costs a query, and a token.
    if (known === undefined && !this.budget.take()) throw new NotFoundException();
    const org = known !== undefined ? known : await this.resolver.resolveCustom(n.hostname);
    if (!org || !addressAnswersFor(org.state)) throw new NotFoundException();
    return 'ok';
  }
}
