// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { AdminAuditService, type AuditOutcome } from '../admin/admin-audit.service.js';

export type OperatorAuditAction =
  | 'operator.org.create'
  | 'operator.org.update'
  | 'operator.org.owner_invite'
  | 'operator.org.entitlement'
  | 'operator.login.deactivate';

/**
 * One audit row per operator call that targets an org, naming the
 * action, the org and the caller's label. Written to the org's own
 * audit log. A call with no org to name (a list, a read, a call
 * refused before an org exists) writes nothing.
 */
@Injectable()
export class OperatorAuditService {
  constructor(private readonly audit: AdminAuditService) {}

  async record(
    caller: string,
    action: OperatorAuditAction,
    orgId: string,
    outcome: AuditOutcome,
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    await this.audit.record({
      orgId,
      actorUserId: null,
      action,
      targetType: 'org',
      targetId: orgId,
      outcome,
      detail: { caller, ...detail },
    });
  }
}
