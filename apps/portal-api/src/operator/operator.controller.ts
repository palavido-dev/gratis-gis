// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { KeycloakAdminService } from '../admin/keycloak-admin.service.js';
import { OperatorApi } from '../common/operator-api.js';
import { runAsSystem } from '../common/tenant-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { createInputFrom } from './create-input.js';
import { hashRequest, IdempotencyService, requireIdempotencyKey } from './idempotency.service.js';
import { OperatorAuditService } from './operator-audit.service.js';
import { OperatorAuthGuard, type OperatorRequest } from './operator-auth.guard.js';
import { OperatorError } from './operator-error.js';
import { OperatorOrgsService, orgSummary } from './operator-orgs.service.js';
import { CreateOrgDto, UpdateOrgDto } from './operator.dto.js';
import { ProvisioningService } from './provisioning.service.js';
import { TenantHostService } from './tenant-host.service.js';

interface Answer {
  code: number;
  body: unknown;
  orgId?: string;
}

interface ResLike {
  status(code: number): unknown;
}

/**
 * The operator interface: `/api/operator/v1/*`. It is for the control
 * plane only. It takes its own credential (see OperatorAuthGuard),
 * never a user's sign-in, and every call runs as system work.
 *
 * Every call that changes something needs an `Idempotency-Key`. The
 * same key with the same body gives the first answer again, and for
 * `POST /orgs` it also continues a setup that stopped part way.
 */
@ApiExcludeController()
@OperatorApi()
@UseGuards(OperatorAuthGuard)
@Controller('operator/v1')
export class OperatorController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orgs: OperatorOrgsService,
    private readonly provisioning: ProvisioningService,
    private readonly idempotency: IdempotencyService,
    private readonly audit: OperatorAuditService,
    private readonly hosts: TenantHostService,
    private readonly keycloak: KeycloakAdminService,
  ) {}

  @Get('health')
  async health(): Promise<{ status: 'ok'; addressRegistration: boolean }> {
    return runAsSystem('operator:health', async () => {
      await this.prisma.organization.findFirst({ select: { id: true } });
      return { status: 'ok', addressRegistration: this.keycloak.addressRegistrationConfigured() };
    });
  }

  @Get('orgs')
  async list(
    @Query('limit') limit?: string,
    @Query('after') after?: string,
    @Query('state') state?: string,
    @Query('externalRef') externalRef?: string,
  ) {
    return runAsSystem('operator:org.list', () =>
      this.orgs.list({
        ...(limit !== undefined && Number.isFinite(Number(limit)) ? { limit: Number(limit) } : {}),
        ...(after ? { after } : {}),
        ...(state ? { state } : {}),
        ...(externalRef ? { externalRef } : {}),
      }),
    );
  }

  @Get('orgs/:id')
  async detail(@Param('id') id: string) {
    return runAsSystem('operator:org.get', () => this.orgs.detail(id));
  }

  @Post('orgs')
  @HttpCode(201)
  async create(
    @Headers('idempotency-key') keyHeader: string | undefined,
    @Body() dto: CreateOrgDto,
    @Req() req: OperatorRequest,
    @Res({ passthrough: true }) res: ResLike,
  ) {
    const key = requireIdempotencyKey(keyHeader);
    const input = createInputFrom(dto);
    const out = await this.provisioning.createOrg(key, input, req.operatorCaller ?? 'operator');
    res.status(out.code);
    return out.body;
  }

  @Patch('orgs/:id')
  async update(
    @Param('id') id: string,
    @Headers('idempotency-key') keyHeader: string | undefined,
    @Body() dto: UpdateOrgDto,
    @Req() req: OperatorRequest,
    @Res({ passthrough: true }) res: ResLike,
  ) {
    return this.once(keyHeader, 'org.update', id, dto, req, res, async () => {
      const out = await this.orgs.update(id, dto);
      await this.audit.record(
        this.callerOf(req),
        'operator.org.update',
        out.after.id,
        'succeeded',
        {
          fields: out.fields.join(','),
          ...(out.before.state !== out.after.state
            ? { stateFrom: out.before.state, stateTo: out.after.state }
            : {}),
        },
      );
      return { code: 200, body: orgSummary(out.after), orgId: out.after.id };
    });
  }

  /**
   * Give up on an org stuck in setup. Writes no audit row: the org's
   * own audit log goes with it. The call is kept under its key.
   */
  @Delete('orgs/:id')
  async abandon(
    @Param('id') id: string,
    @Headers('idempotency-key') keyHeader: string | undefined,
    @Req() req: OperatorRequest,
    @Res({ passthrough: true }) res: ResLike,
  ) {
    return this.once(keyHeader, 'org.abandon', id, {}, req, res, async () => {
      await this.orgs.find(id);
      const out = await this.provisioning.abandon(id);
      return {
        code: 200,
        body: { orgId: id, removed: true, removedAccounts: out.removedAccounts },
      };
    });
  }

  /** Put back any organization address missing from the sign-in client. */
  @Post('hosts/reconcile')
  @HttpCode(200)
  async reconcileHosts() {
    return runAsSystem('operator:hosts.reconcile', () => this.hosts.reconcile());
  }

  @Post('orgs/:id/owner-invite')
  @HttpCode(200)
  async ownerInvite(
    @Param('id') id: string,
    @Headers('idempotency-key') keyHeader: string | undefined,
    @Req() req: OperatorRequest,
    @Res({ passthrough: true }) res: ResLike,
  ) {
    return this.once(keyHeader, 'org.owner_invite', id, {}, req, res, async () => {
      const org = await this.orgs.find(id);
      if (org.state === 'provisioning') {
        throw new OperatorError(
          409,
          'org_provisioning',
          'This organization is still being set up.',
        );
      }
      const owner = await this.prisma.user.findFirst({
        where: { orgId: org.id, orgRole: 'admin', deletedAt: null },
        orderBy: { createdAt: 'asc' },
        select: { username: true },
      });
      if (!owner)
        throw new OperatorError(409, 'no_owner', 'This organization has no admin to invite.');
      const at = await this.provisioning.sendOwnerInvite(org.id, org.slug, owner.username, {
        quiet: true,
      });
      const caller = this.callerOf(req);
      if (at === null) {
        await this.audit.record(caller, 'operator.org.owner_invite', org.id, 'failed');
        throw new RetryableAnswer(
          new OperatorError(
            502,
            'invite_not_sent',
            'The identity provider did not accept the email. Try again later.',
          ),
        );
      }
      await this.audit.record(caller, 'operator.org.owner_invite', org.id, 'succeeded');
      return { code: 200, body: { ownerInviteSentAt: at.toISOString() }, orgId: org.id };
    });
  }

  private callerOf(req: OperatorRequest): string {
    return req.operatorCaller ?? 'operator';
  }

  /**
   * Run a changing call once per Idempotency-Key. A repeat of the
   * finished call gets the stored answer. A refusal (a 4xx) is stored
   * too. A failure the caller may retry (5xx) is not, so the same key
   * can try again.
   */
  private async once(
    keyHeader: string | undefined,
    action: string,
    target: string,
    body: unknown,
    _req: OperatorRequest,
    res: ResLike,
    run: () => Promise<Answer>,
  ): Promise<unknown> {
    const key = requireIdempotencyKey(keyHeader);
    return runAsSystem(`operator:${action}`, async () => {
      const begun = await this.idempotency.begin(key, action, hashRequest(action, target, body));
      if (begun.kind === 'replay') {
        res.status(begun.code);
        return begun.body;
      }
      try {
        const answer = await run();
        await this.idempotency.complete(begun.lease, answer.code, answer.body, answer.orgId);
        res.status(answer.code);
        return answer.body;
      } catch (e) {
        if (e instanceof RetryableAnswer) {
          await this.idempotency.fail(begun.lease);
          throw e.error;
        }
        if (e instanceof OperatorError && e.getStatus() < 500) {
          await this.idempotency.complete(begun.lease, e.getStatus(), e.getResponse());
          throw e;
        }
        await this.idempotency.fail(begun.lease);
        throw e;
      }
    });
  }
}

/** An error answer the caller may retry with the same key. */
class RetryableAnswer extends Error {
  constructor(readonly error: OperatorError) {
    super(error.message);
  }
}
