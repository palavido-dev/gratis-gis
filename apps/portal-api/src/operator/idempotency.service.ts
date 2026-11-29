// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service.js';
import { OperatorError } from './operator-error.js';

/** Longest an unfinished call is held before a repeat may take it over. */
export function leaseMs(): number {
  const n = Number(process.env.OPERATOR_REQUEST_LEASE_MS);
  return Number.isFinite(n) && n >= 1000 ? n : 120_000;
}

const KEY = /^[\x21-\x7e]{8,120}$/;

/** The key from the Idempotency-Key header, or a 400 saying it is needed. */
export function requireIdempotencyKey(header: string | string[] | undefined): string {
  const v = Array.isArray(header) ? header[0] : header;
  if (typeof v !== 'string' || !KEY.test(v)) {
    throw new OperatorError(
      400,
      'idempotency_key_required',
      'Send an Idempotency-Key header of 8 to 120 visible characters.',
    );
  }
  return v;
}

/** A stable hash of the call: same fields, same hash, whatever the key order. */
export function hashRequest(action: string, target: string, body: unknown): string {
  return createHash('sha256')
    .update(stableJson([action, target, body]))
    .digest('hex');
}

function stableJson(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(',')}}`;
}

/** Proof of holding a call: its key and the holder token that only this run knows. */
export interface Lease {
  key: string;
  holder: string;
}

export type Begun =
  | { kind: 'fresh'; lease: Lease }
  | { kind: 'resume'; lease: Lease; orgId: string | null }
  | { kind: 'replay'; code: number; body: unknown };

/**
 * The idempotency store (`operator_request`). One row per key.
 *
 * - First call with a key: `fresh`.
 * - Same key and same call after it finished: `replay`, with the
 *   stored answer.
 * - Same key and same call after it stopped part way (the process died
 *   or an upstream step failed): `resume`, once its lease has run out.
 * - Same key and a different call: 409.
 * - Same key while the first call is still running: 409.
 */
@Injectable()
export class IdempotencyService {
  constructor(private readonly prisma: PrismaService) {}

  async begin(key: string, action: string, requestHash: string): Promise<Begun> {
    const until = new Date(Date.now() + leaseMs());
    const lease: Lease = { key, holder: randomUUID() };
    const created = await this.prisma.operatorRequest.createMany({
      data: [{ key, action, requestHash, leaseUntil: until, holder: lease.holder }],
      skipDuplicates: true,
    });
    if (created.count === 1) return { kind: 'fresh', lease };

    const row = await this.prisma.operatorRequest.findFirst({ where: { key } });
    if (!row) return this.begin(key, action, requestHash);
    if (row.requestHash !== requestHash || row.action !== action) {
      throw new OperatorError(
        409,
        'idempotency_key_reused',
        'That Idempotency-Key was used for a different call.',
      );
    }
    if (row.status === 'completed' && row.responseCode !== null) {
      return { kind: 'replay', code: row.responseCode, body: row.response };
    }
    // Take it over only if nobody holds it: a failed call, or an
    // in-progress one whose lease ran out. One winner among racers.
    const taken = await this.prisma.operatorRequest.updateMany({
      where: {
        key,
        status: { not: 'completed' },
        OR: [{ status: 'failed' }, { leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
      },
      data: { status: 'in_progress', leaseUntil: until, holder: lease.holder },
    });
    if (taken.count !== 1) {
      throw new OperatorError(
        409,
        'request_in_progress',
        'That call is still running. Try again shortly.',
      );
    }
    return { kind: 'resume', lease, orgId: row.orgId };
  }

  /** Keep the lease going while a long call works. Fails if it was taken over. */
  async extend(lease: Lease): Promise<void> {
    const r = await this.prisma.operatorRequest.updateMany({
      where: { key: lease.key, holder: lease.holder, status: 'in_progress' },
      data: { leaseUntil: new Date(Date.now() + leaseMs()) },
    });
    if (r.count !== 1) throw leaseLost();
  }

  /** Store the final answer. A repeat of the call gets exactly this. */
  async complete(lease: Lease, code: number, body: unknown, orgId?: string): Promise<void> {
    const r = await this.prisma.operatorRequest.updateMany({
      where: { key: lease.key, holder: lease.holder },
      data: {
        status: 'completed',
        responseCode: code,
        response: body as Prisma.InputJsonValue,
        leaseUntil: null,
        holder: null,
        ...(orgId ? { orgId } : {}),
      },
    });
    if (r.count !== 1) throw leaseLost();
  }

  /** Mark a call as stopped so a repeat may continue it at once. */
  async fail(lease: Lease): Promise<void> {
    await this.prisma.operatorRequest.updateMany({
      where: { key: lease.key, holder: lease.holder, status: 'in_progress' },
      data: { status: 'failed', leaseUntil: null, holder: null },
    });
  }
}

function leaseLost(): OperatorError {
  return new OperatorError(
    409,
    'request_taken_over',
    'This call was taken over by a repeat of it. Send it again to see the result.',
  );
}
