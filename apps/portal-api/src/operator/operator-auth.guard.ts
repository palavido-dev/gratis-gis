// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

import { isMultiTenant } from '../common/tenancy.js';
import {
  isInternalAddress,
  matchOperatorToken,
  operatorCredentials,
  PROXY_HEADERS,
} from './operator-config.js';

export interface OperatorRequest {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
  operatorCaller?: string;
}

/**
 * The only door to the operator interface. All three must hold:
 *
 * 1. The install serves many organizations. Otherwise the routes do
 *    not exist (404).
 * 2. The request came straight from the internal network, with no
 *    proxy headers. Otherwise 404, as if the route were not there.
 * 3. `Authorization: Bearer <token>` matches a configured hash.
 *    Otherwise 401.
 *
 * Nothing is read from the body or written before all three hold. The
 * token is never logged.
 */
@Injectable()
export class OperatorAuthGuard implements CanActivate {
  private readonly log = new Logger('OperatorApi');
  private warnedNoCredentials = false;

  canActivate(ctx: ExecutionContext): boolean {
    if (!isMultiTenant()) throw new NotFoundException();
    const req = ctx.switchToHttp().getRequest<OperatorRequest>();
    // Never let a shared cache keep an answer from here.
    ctx
      .switchToHttp()
      .getResponse<{ setHeader?: (n: string, v: string) => void }>()
      .setHeader?.('Cache-Control', 'no-store');

    for (const h of PROXY_HEADERS) {
      if (req.headers[h] !== undefined) throw new NotFoundException();
    }
    if (!isInternalAddress(req.socket?.remoteAddress)) throw new NotFoundException();

    const credentials = operatorCredentials();
    if (credentials.length === 0) {
      if (!this.warnedNoCredentials) {
        this.warnedNoCredentials = true;
        this.log.warn(
          'OPERATOR_API_TOKEN_SHA256 holds no valid hash, so the operator interface is closed',
        );
      }
      throw new NotFoundException();
    }

    const header = req.headers.authorization;
    const value = typeof header === 'string' ? header : '';
    const m = /^Bearer ([^\s]+)$/i.exec(value);
    const label = m ? matchOperatorToken(m[1]!, credentials) : null;
    if (label === null) throw new UnauthorizedException();
    req.operatorCaller = label;
    return true;
  }
}
