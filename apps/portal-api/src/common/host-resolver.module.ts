// SPDX-License-Identifier: AGPL-3.0-or-later
import { Global, Module } from '@nestjs/common';

import { HostOrgResolver } from './host-context.middleware.js';

/**
 * One address-to-org resolver (and its caches) for the whole app: the
 * request middleware, the WebSocket gateways and the certificate check
 * all share it, so a change is seen in one place.
 */
@Global()
@Module({ providers: [HostOrgResolver], exports: [HostOrgResolver] })
export class HostResolverModule {}
