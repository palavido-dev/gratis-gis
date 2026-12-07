// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { operatorOrgId } from '../backup/operator-org.js';
import { isMultiTenant } from '../common/tenancy.js';
import { runAsSystem } from '../common/tenant-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { normalizeAgoUrl } from './ago-url.js';

/**
 * One AGO connection row as returned to the admin UI. Mirrors the
 * Prisma model but drops the FK-only fields the client doesn't
 * need.
 */
export interface AgoConnectionDto {
  id: string;
  orgUrl: string;
  orgHost: string;
  displayName: string;
  clientId: string;
  createdAt: string;
  /** Who registered the connection. Null on a row the caller cannot edit,
   *  so a shared operator row does not name an operator user to an org. */
  createdById: string | null;
  /** Multi mode: an operator row other orgs may use. */
  shared: boolean;
  /** Whether the caller may edit or remove this row. */
  canEdit: boolean;
  /** Whether the caller may change `shared` (multi mode, operator, row with no owner). */
  canShare: boolean;
}

/**
 * CRUD over the `ago_oauth_connection` table.
 *
 * One connection per AGO portal and owner (org_host is unique per
 * org_id). Admins create one for each AGO portal they want to import
 * from; the importer picks among them via a dropdown.
 *
 * Authz: every method assumes the caller is already an org admin (the
 * controller guards with AdminGuard). What the caller may see and
 * change depends on the tenancy mode:
 *
 * - single (the default): unchanged. Every row is visible to every
 *   admin; the controller limits create, edit and delete to the
 *   operator org's admins. Rows have no owner.
 * - multi: each org sees only the rows it owns, plus rows with no
 *   owner that the operator marked `shared`. An org admin creates,
 *   edits and deletes only the org's own rows. The operator org's
 *   admins own the rows with no owner: they see all of them, edit
 *   them, and choose which are shared. A row the caller may not see
 *   answers 404, so another org's connection ids cannot be probed.
 *
 * createdById is informational only.
 */
@Injectable()
export class AgoConnectionsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Multi mode: is the caller an admin of the operator org? */
  private async isOperator(user: AuthUser): Promise<boolean> {
    const opId = await runAsSystem('operator-check', () => operatorOrgId(this.prisma));
    return opId !== null && user.orgId === opId;
  }

  /**
   * Run a write of one connection row. The operator's own rows have no
   * org id, so a write to one is not "for" any org and the database
   * lock would refuse it as the caller's org. The callers check first
   * that the caller is the operator (`isOperator`, `findMutable`).
   */
  private writeFor<T>(orgId: string | null, fn: () => Promise<T>): Promise<T> {
    return orgId === null ? runAsSystem('ago-operator-connection', fn) : fn();
  }

  /** What the caller may do with a row, for the admin page. */
  private async viewFor(user: AuthUser): Promise<(row: ConnectionRow) => ConnectionView> {
    if (!isMultiTenant()) return () => ({ canEdit: true, canShare: false });
    const operator = await this.isOperator(user);
    return (row) => {
      const operatorRow = row.orgId === null && operator;
      return {
        canEdit: row.orgId === user.orgId || operatorRow,
        canShare: operatorRow,
      };
    };
  }

  /** The rows the caller may see: no filter in single mode. */
  private async visibleWhere(user: AuthUser): Promise<Prisma.AgoOauthConnectionWhereInput> {
    if (!isMultiTenant()) return {};
    if (await this.isOperator(user)) {
      return { OR: [{ orgId: user.orgId }, { orgId: null }] };
    }
    return { OR: [{ orgId: user.orgId }, { orgId: null, shared: true }] };
  }

  async list(user: AuthUser): Promise<AgoConnectionDto[]> {
    const rows = await this.prisma.agoOauthConnection.findMany({
      where: await this.visibleWhere(user),
      orderBy: { displayName: 'asc' },
    });
    const view = await this.viewFor(user);
    return rows.map((r) => toDto(r, view(r)));
  }

  private async findVisible(user: AuthUser, id: string) {
    const row = await this.prisma.agoOauthConnection.findFirst({
      where: { AND: [{ id }, await this.visibleWhere(user)] },
    });
    if (!row) throw new NotFoundException(`AGO connection ${id} not found.`);
    return row;
  }

  async getById(user: AuthUser, id: string): Promise<AgoConnectionDto> {
    const row = await this.findVisible(user, id);
    return toDto(row, (await this.viewFor(user))(row));
  }

  /**
   * A visible row the caller may also change. Multi mode: the org's
   * own rows, and for the operator the rows with no owner. A shared
   * row of the operator's is visible to other orgs but not theirs to
   * change (403).
   */
  private async findMutable(user: AuthUser, id: string) {
    const row = await this.findVisible(user, id);
    if (isMultiTenant()) {
      const own = row.orgId === user.orgId;
      const operatorRow = row.orgId === null && (await this.isOperator(user));
      if (!own && !operatorRow) {
        throw new ForbiddenException(
          'This connection belongs to the operator. Only the operator can change it.',
        );
      }
    }
    return row;
  }

  async create(
    user: AuthUser,
    input: { orgUrl: string; displayName?: string; clientId: string; shared?: boolean },
  ): Promise<AgoConnectionDto> {
    const normalized = normalizeAgoUrl(input.orgUrl);
    if (!normalized) {
      throw new BadRequestException(
        `Could not parse "${input.orgUrl}" as an AGO portal URL.`,
      );
    }
    const clientId = input.clientId.trim();
    if (!clientId) {
      throw new BadRequestException('clientId is required.');
    }
    const orgHost = hostnameFromOrigin(normalized.origin);
    const displayName = (input.displayName ?? '').trim() || orgHost;
    // Single mode rows have no owner. In multi mode the operator's
    // rows have none either; every other org owns its rows.
    let orgId: string | null = null;
    let shared = false;
    if (isMultiTenant()) {
      const operator = await this.isOperator(user);
      orgId = operator ? null : user.orgId;
      if (input.shared) {
        if (!operator) {
          throw new ForbiddenException('Only the operator can share a connection with other orgs.');
        }
        shared = true;
      }
    }
    try {
      if (orgId === null) {
        // The partial unique index covers this too; the check gives
        // a plain answer without relying on the error code alone.
        const dup = await this.prisma.agoOauthConnection.findFirst({
          where: { orgId: null, orgHost },
          select: { id: true },
        });
        if (dup) throw duplicate(orgHost);
      }
      const row = await this.writeFor(orgId, async () =>
        this.prisma.agoOauthConnection.create({
          data: {
            orgUrl: normalized.origin + normalized.portalPath,
            orgHost,
            orgId,
            shared,
            displayName,
            clientId,
            createdById: user.id,
          },
        }),
      );
      return toDto(row, (await this.viewFor(user))(row));
    } catch (err) {
      // P2002 = unique constraint violation on (org_id, org_host).
      // Surface as a 400 with a clear hint so the UI can offer to
      // edit the existing row instead.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw duplicate(orgHost);
      }
      throw err;
    }
  }

  async update(
    user: AuthUser,
    id: string,
    patch: { displayName?: string; clientId?: string; shared?: boolean },
  ): Promise<AgoConnectionDto> {
    const existing = await this.findMutable(user, id);
    const data: Prisma.AgoOauthConnectionUpdateInput = {};
    if (patch.displayName !== undefined) {
      const trimmed = patch.displayName.trim();
      if (!trimmed) {
        throw new BadRequestException('displayName cannot be blank.');
      }
      data.displayName = trimmed;
    }
    if (patch.clientId !== undefined) {
      const trimmed = patch.clientId.trim();
      if (!trimmed) {
        throw new BadRequestException('clientId cannot be blank.');
      }
      data.clientId = trimmed;
    }
    if (patch.shared !== undefined && patch.shared !== existing.shared) {
      // Sharing only means something on a row with no owner, which
      // only the operator can change in multi mode (findMutable).
      if (isMultiTenant() && existing.orgId !== null) {
        throw new BadRequestException("Only the operator's own connections can be shared.");
      }
      data.shared = patch.shared;
    }
    if (Object.keys(data).length === 0) {
      return toDto(existing, (await this.viewFor(user))(existing));
    }
    const row = await this.writeFor(existing.orgId, async () =>
      this.prisma.agoOauthConnection.update({
        where: { id: existing.id },
        data,
      }),
    );
    return toDto(row, (await this.viewFor(user))(row));
  }

  async delete(user: AuthUser, id: string): Promise<void> {
    const existing = await this.findMutable(user, id);
    try {
      await this.writeFor(existing.orgId, async () =>
        this.prisma.agoOauthConnection.delete({ where: { id: existing.id } }),
      );
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2025'
      ) {
        throw new NotFoundException(`AGO connection ${id} not found.`);
      }
      throw err;
    }
  }
}

function duplicate(orgHost: string): BadRequestException {
  return new BadRequestException(
    `A connection for ${orgHost} already exists. Edit it instead of creating a duplicate.`,
  );
}

type ConnectionRow = Prisma.AgoOauthConnectionGetPayload<object>;
type ConnectionView = { canEdit: boolean; canShare: boolean };

function toDto(row: ConnectionRow, view: ConnectionView): AgoConnectionDto {
  return {
    id: row.id,
    orgUrl: row.orgUrl,
    orgHost: row.orgHost,
    displayName: row.displayName,
    clientId: row.clientId,
    createdAt: row.createdAt.toISOString(),
    createdById: view.canEdit ? row.createdById : null,
    shared: row.shared,
    canEdit: view.canEdit,
    canShare: view.canShare,
  };
}

function hostnameFromOrigin(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}
