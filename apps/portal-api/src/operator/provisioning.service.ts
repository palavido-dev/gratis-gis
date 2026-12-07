// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import type { Organization } from '@prisma/client';

import {
  AccountExistsException,
  KeycloakAdminService,
  type KeycloakUserRep,
} from '../admin/keycloak-admin.service.js';
import { keycloakOrgAttribute } from '../admin/keycloak-org.js';
import { AuthSyncService } from '../auth/auth-sync.service.js';
import { runAsSystem } from '../common/tenant-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { hashRequest, IdempotencyService, type Lease } from './idempotency.service.js';
import { OperatorAuditService } from './operator-audit.service.js';
import { OperatorError } from './operator-error.js';
import { TenantHostService } from './tenant-host.service.js';

/**
 * Setting up a new org is a fixed list of steps, recorded one by one
 * in `org_provisioning`. Every step first looks at the real state of
 * the thing it makes (the row, the Keycloak account, the address), so
 * running the list again after a stop at any point finishes the job
 * and makes nothing twice. The org stays in state `provisioning`, and
 * nobody can sign in to it, until the last step.
 *
 * The order differs a little from the runbook: the owner's local user
 * is made before the starter items are seeded, because every item
 * needs an owner, and the setup email goes last, once the org can be
 * used, so no owner gets a link to an org that is not ready.
 */
export const PROVISION_STEPS = [
  'org_row',
  'keycloak_user',
  'local_user',
  'seed_defaults',
  'tenant_host',
  'activate',
  'invite_email',
] as const;
export type ProvisionStep = (typeof PROVISION_STEPS)[number];

export interface ProvisionInput {
  slug: string;
  name: string;
  region?: string | undefined;
  plan?: string | undefined;
  ownerEmail: string;
  ownerName: string;
  externalRef?: string | undefined;
  timeZone?: string | undefined;
  startState: 'trial' | 'active';
}

export interface ProvisionResult {
  orgId: string;
  slug: string;
  state: string;
  ownerInviteSent: boolean;
}

/**
 * Thrown by a test hook to stop provisioning the way a killed process
 * would: nothing after it runs and nothing is recorded as failed.
 */
export class SimulatedCrash extends Error {
  constructor(
    readonly step: ProvisionStep,
    readonly point: 'afterEffect' | 'afterRecord',
  ) {
    super(`simulated crash ${point} ${step}`);
  }
}

export type CrashHook = (
  point: 'afterEffect' | 'afterRecord',
  step: ProvisionStep,
) => void | Promise<void>;

const EMAILISH = /[^\s@]+@[^\s@]+/g;

/** What is kept of a failure: short, and with no email address in it. */
function errorSummary(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(EMAILISH, '[email]').slice(0, 300);
}

@Injectable()
export class ProvisioningService {
  private readonly log = new Logger('OperatorProvisioning');

  /** Tests only: called after each step's effect and after its record. */
  crashHook: CrashHook | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly keycloak: KeycloakAdminService,
    private readonly authSync: AuthSyncService,
    private readonly hosts: TenantHostService,
    private readonly idempotency: IdempotencyService,
    private readonly audit: OperatorAuditService,
  ) {}

  /**
   * Check a new org's slug and owner email before anything is made.
   * The messages do not say which account holds an email.
   */
  async validateNew(input: ProvisionInput): Promise<void> {
    const slugTaken = await this.prisma.organization.findFirst({
      where: { slug: input.slug },
      select: { id: true },
    });
    if (slugTaken) {
      throw new OperatorError(409, 'slug_unavailable', 'That slug is not available.');
    }
    if (await this.emailInUse(input.ownerEmail, null)) {
      throw new OperatorError(409, 'owner_email_unavailable', 'That owner email cannot be used.');
    }
  }

  private async emailInUse(email: string, ownSlug: string | null): Promise<boolean> {
    const local = await this.prisma.user.findFirst({
      where: {
        OR: [
          { email: { equals: email, mode: 'insensitive' } },
          { username: { equals: email, mode: 'insensitive' } },
        ],
      },
      select: { id: true, org: { select: { slug: true } } },
    });
    if (local && (ownSlug === null || local.org.slug !== ownSlug)) return true;
    const remote = await this.keycloak.findAccountsByUsernameOrEmail(email, email);
    return remote.some((a) => ownSlug === null || keycloakOrgAttribute(a) !== ownSlug);
  }

  /**
   * The whole `POST /orgs` call: the idempotency key, the steps, the
   * stored answer and the audit row. The HTTP route and the command
   * line both come through here.
   */
  async createOrg(
    key: string,
    input: ProvisionInput,
    caller: string,
  ): Promise<{ code: number; body: unknown }> {
    return runAsSystem('operator:org.create', async () => {
      const begun = await this.idempotency.begin(
        key,
        'org.create',
        hashRequest('org.create', '', input),
      );
      if (begun.kind === 'replay') return { code: begun.code, body: begun.body };
      try {
        const out = await this.provision(
          begun.lease,
          input,
          begun.kind === 'resume' ? begun.orgId : null,
        );
        const body = {
          orgId: out.orgId,
          slug: out.slug,
          state: out.state,
          ownerInviteSent: out.ownerInviteSent,
        };
        await this.idempotency.complete(begun.lease, 201, body, out.orgId);
        await this.audit.record(caller, 'operator.org.create', out.orgId, 'succeeded', {
          slug: out.slug,
          state: out.state,
        });
        return { code: 201, body };
      } catch (e) {
        if (e instanceof SimulatedCrash) throw e;
        if (e instanceof StepFailed) {
          await this.idempotency.fail(begun.lease);
          await this.audit.record(caller, 'operator.org.create', e.orgId, 'failed', {
            step: e.step,
          });
          throw new OperatorError(
            502,
            'provisioning_failed',
            `Setup stopped at step ${e.step}. Send the same call with the same Idempotency-Key to continue.`,
            { step: e.step, orgId: e.orgId },
          );
        }
        if (e instanceof OperatorError) {
          // A refusal is a final answer for this key: repeat it as is.
          await this.idempotency.complete(begun.lease, e.getStatus(), e.getResponse());
          throw e;
        }
        await this.idempotency.fail(begun.lease);
        throw e;
      }
    });
  }

  /**
   * Run (or finish) provisioning for one call. `resumeOrgId` is the org
   * an earlier run of the same call already made, if any.
   */
  async provision(
    lease: Lease,
    input: ProvisionInput,
    resumeOrgId: string | null,
  ): Promise<ProvisionResult> {
    return runAsSystem('operator:org.create', async () => {
      let org: Organization | null = resumeOrgId
        ? await this.prisma.organization.findFirst({ where: { id: resumeOrgId } })
        : null;
      if (!org) {
        await this.validateNew(input);
        org = await this.createOrgRow(lease, input);
        await this.afterStep('org_row');
      }
      const o = org;
      const ownerEmail = input.ownerEmail;

      await this.step(lease, o.id, 'keycloak_user', () => this.makeKeycloakUser(o, input));
      await this.step(lease, o.id, 'local_user', async () => {
        const kc = await this.ownerAccount(o.slug, ownerEmail);
        await this.makeLocalUser(o, input, kc.id);
      });
      await this.step(lease, o.id, 'seed_defaults', async () => {
        const owner = await this.prisma.user.findFirst({
          where: { orgId: o.id, username: ownerEmail },
          select: { id: true },
        });
        if (!owner) throw new Error('the owner user is missing');
        await this.authSync.seedOrgDefaults(o.id, owner.id);
      });
      await this.step(
        lease,
        o.id,
        'tenant_host',
        async () => {
          await this.hosts.register(o.slug);
          await this.hosts.confirm(o.slug);
        },
        { recheck: true },
      );
      await this.step(lease, o.id, 'activate', async () => {
        await this.prisma.organization.updateMany({
          where: { id: o.id, state: 'provisioning' },
          data: { state: input.startState },
        });
      });
      await this.step(lease, o.id, 'invite_email', async () => {
        await this.sendOwnerInvite(o.id, o.slug, ownerEmail, { quiet: true });
      });

      const done = await this.prisma.organization.findFirst({ where: { id: o.id } });
      if (!done) throw new Error('the org disappeared');
      return {
        orgId: done.id,
        slug: done.slug,
        state: done.state,
        ownerInviteSent: done.ownerInviteSentAt !== null,
      };
    });
  }

  /** Make the org row, link the call to it and record step one, in one transaction. */
  private async createOrgRow(lease: Lease, input: ProvisionInput): Promise<Organization> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const org = await tx.organization.create({
          data: {
            slug: input.slug,
            name: input.name,
            state: 'provisioning',
            plan: input.plan ?? null,
            region: input.region ?? null,
            externalRef: input.externalRef ?? null,
            timeZone: input.timeZone ?? null,
          },
        });
        await tx.orgProvisioning.create({
          data: { orgId: org.id, step: 'org_row', status: 'done' },
        });
        await tx.operatorRequest.updateMany({
          where: { key: lease.key, holder: lease.holder },
          data: { orgId: org.id },
        });
        return org;
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        throw new OperatorError(409, 'slug_unavailable', 'That slug is not available.');
      }
      throw e;
    }
  }

  private async afterStep(step: ProvisionStep): Promise<void> {
    await this.crashHook?.('afterEffect', step);
    await this.crashHook?.('afterRecord', step);
  }

  /** Run one step unless it is already recorded as done. */
  private async step(
    lease: Lease,
    orgId: string,
    step: ProvisionStep,
    fn: () => Promise<void>,
    opts: { recheck?: boolean } = {},
  ): Promise<void> {
    const row = await this.prisma.orgProvisioning.findFirst({ where: { orgId, step } });
    if (row?.status === 'done') {
      // A step that depends on a shared system outside this database is
      // looked at again on a repeat, because something else may have
      // overwritten it since. Its work is a no-op when all is well.
      if (opts.recheck) {
        await this.idempotency.extend(lease);
        await fn();
      }
      return;
    }
    await this.idempotency.extend(lease);
    await this.prisma.orgProvisioning.upsert({
      where: { orgId_step: { orgId, step } },
      create: { orgId, step, status: 'running' },
      update: { status: 'running', error: null },
    });
    try {
      await fn();
    } catch (e) {
      // A final refusal, not a failure to retry.
      if (e instanceof OperatorError) throw e;
      const error = errorSummary(e);
      this.log.warn(`Provisioning step ${step} failed for org ${orgId}: ${error}`);
      await this.prisma.orgProvisioning.updateMany({
        where: { orgId, step },
        data: { status: 'failed', error },
      });
      throw new StepFailed(step, orgId, e);
    }
    await this.crashHook?.('afterEffect', step);
    await this.prisma.orgProvisioning.updateMany({
      where: { orgId, step },
      data: { status: 'done', error: null },
    });
    await this.crashHook?.('afterRecord', step);
  }

  /** The Keycloak account for the owner, if it exists and belongs to this org. */
  private async ownerAccount(slug: string, email: string): Promise<KeycloakUserRep> {
    const found = await this.keycloak.findAccountsByUsernameOrEmail(email, email);
    const own = found.find((a) => keycloakOrgAttribute(a) === slug);
    if (!own) throw new Error('the owner account is missing in the identity provider');
    return own;
  }

  /**
   * Another org's account holds the owner email. Nothing of this org
   * exists yet beyond its row, so remove it and refuse for good.
   */
  private async refuseOwnerEmail(org: Organization): Promise<never> {
    await this.prisma.organization.deleteMany({ where: { id: org.id, state: 'provisioning' } });
    throw new OperatorError(409, 'owner_email_unavailable', 'That owner email cannot be used.');
  }

  private async makeKeycloakUser(org: Organization, input: ProvisionInput): Promise<void> {
    const found = await this.keycloak.findAccountsByUsernameOrEmail(
      input.ownerEmail,
      input.ownerEmail,
    );
    if (found.some((a) => keycloakOrgAttribute(a) === org.slug)) return;
    if (found.length > 0) await this.refuseOwnerEmail(org);
    const [first, ...rest] = input.ownerName.trim().split(/\s+/);
    try {
      await this.keycloak.createUser({
        username: input.ownerEmail,
        email: input.ownerEmail,
        ...(first ? { firstName: first } : {}),
        ...(rest.length > 0 ? { lastName: rest.join(' ') } : {}),
        org: org.slug,
        orgRole: 'admin',
        requiredActions: ['UPDATE_PASSWORD', 'VERIFY_EMAIL'],
        sendSetupEmail: false,
      });
    } catch (e) {
      // A repeat that raced this one made it first: fine if it is ours.
      if (e instanceof AccountExistsException) {
        const again = await this.keycloak.findAccountsByUsernameOrEmail(
          input.ownerEmail,
          input.ownerEmail,
        );
        if (again.some((a) => keycloakOrgAttribute(a) === org.slug)) return;
        if (again.length > 0) await this.refuseOwnerEmail(org);
      }
      throw e;
    }
  }

  private async makeLocalUser(
    org: Organization,
    input: ProvisionInput,
    keycloakId: string,
  ): Promise<void> {
    const existing = await this.prisma.user.findFirst({
      where: { username: input.ownerEmail },
      select: { id: true, orgId: true },
    });
    if (existing) {
      if (existing.orgId !== org.id) throw new Error('the owner email belongs to another account');
      return;
    }
    try {
      await this.prisma.user.create({
        data: {
          id: keycloakId,
          subject: keycloakId,
          orgId: org.id,
          username: input.ownerEmail,
          email: input.ownerEmail,
          fullName: input.ownerName,
          orgRole: 'admin',
        },
      });
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2002') throw e;
      const again = await this.prisma.user.findFirst({
        where: { username: input.ownerEmail },
        select: { orgId: true },
      });
      if (again?.orgId !== org.id) throw e;
    }
  }

  /**
   * Give up on an org that never finished setup: remove it, its owner
   * account in the identity provider if one was made, and everything
   * the steps wrote. Only an org still in `provisioning` can go, so a
   * live org can never be removed here. Safe to repeat.
   */
  async abandon(orgId: string): Promise<{ removedAccounts: number }> {
    const org = await this.prisma.organization.findFirst({ where: { id: orgId } });
    if (!org) throw new OperatorError(404, 'org_not_found', 'No such organization.');
    if (org.state !== 'provisioning') {
      throw new OperatorError(
        409,
        'org_not_abandonable',
        'Only an organization that is still being set up can be abandoned.',
      );
    }
    // A create call for this org may still be running. Removing the
    // account and the row under it would leave a stray account that a
    // later org with the same slug adopts.
    const running = await this.prisma.operatorRequest.findFirst({
      where: { orgId, status: 'in_progress', leaseUntil: { gt: new Date() } },
      select: { key: true },
    });
    if (running) {
      throw new OperatorError(
        409,
        'setup_in_progress',
        'A setup call for this organization is still running. Try again when it has finished or its lease has run out.',
      );
    }
    const users = await this.prisma.user.findMany({
      where: { orgId },
      select: { username: true, email: true },
    });
    let removedAccounts = 0;
    for (const u of users) {
      const found = await this.keycloak.findAccountsByUsernameOrEmail(u.username, u.email);
      for (const a of found) {
        // Only an account this org made: never one that belongs elsewhere.
        if (keycloakOrgAttribute(a) !== org.slug) continue;
        await this.keycloak.deleteUser(a.id);
        removedAccounts += 1;
      }
    }
    // The state is checked again in the delete itself.
    await this.prisma.organization.deleteMany({ where: { id: orgId, state: 'provisioning' } });
    return { removedAccounts };
  }

  /**
   * Ask Keycloak to email the owner a link to set a password. With
   * `quiet`, a refusal is noted and not thrown, so a mail problem does
   * not keep the org from finishing: the operator resends later.
   * Returns when the request was accepted, or null.
   */
  async sendOwnerInvite(
    orgId: string,
    slug: string,
    ownerEmail: string,
    opts: { quiet: boolean },
  ): Promise<Date | null> {
    const kc = await this.ownerAccount(slug, ownerEmail);
    try {
      await this.keycloak.sendExecuteActionsEmail(kc.id, ['UPDATE_PASSWORD', 'VERIFY_EMAIL']);
    } catch (e) {
      if (!opts.quiet) throw e;
      this.log.warn(`Owner setup email was not accepted for org ${orgId}`);
      return null;
    }
    const at = new Date();
    await this.prisma.organization.updateMany({
      where: { id: orgId },
      data: { ownerInviteSentAt: at },
    });
    return at;
  }
}

/** A step failed with an ordinary error. The step row holds the reason. */
export class StepFailed extends Error {
  constructor(
    readonly step: ProvisionStep,
    readonly orgId: string,
    readonly reason: unknown,
  ) {
    super(`provisioning step ${step} failed`);
  }
}
