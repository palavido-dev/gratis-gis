// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';

import { runAsSystem } from '../common/tenant-context.js';
import { hostRoutingEnabled, orgBaseUrl } from '../common/tenant-host.js';
import { EmailTransport } from '../notifications/email-transport.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Organization states a person may be pointed to (a suspended org's admins can still sign in). */
const LISTED_STATES = ['active', 'trial', 'read_only', 'suspended'];

/** One message per address in this time, whether or not it matched. */
export const FINDER_COOLDOWN_MS = 15 * 60_000;
const FINDER_COOLDOWN_MAX = 10_000;

/**
 * "Find my organization". Someone who does not know their address
 * enters their email; if it belongs to accounts, one message lists the
 * address of each organization. The caller is never told whether the
 * email matched: the answer is the same and arrives at the same time,
 * because the lookup and the mail happen after the answer is sent.
 */
@Injectable()
export class OrgFinderService {
  private readonly log = new Logger(OrgFinderService.name);

  /** Lower-cased email to the time of its last lookup (oldest first). */
  private readonly recent = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: EmailTransport,
  ) {}

  /** Start the lookup and return at once. Never throws. */
  request(email: string): void {
    if (!this.allow(email)) return;
    setImmediate(() => {
      this.run(email).catch((err: unknown) => {
        this.log.warn(`org finder failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });
  }

  /**
   * At most one lookup per address per cooldown. Counted before the
   * lookup, so the answer never depends on whether the email matched,
   * and nobody can use this to mail a known person again and again.
   */
  private allow(email: string): boolean {
    const key = email.trim().toLowerCase();
    const now = Date.now();
    const last = this.recent.get(key);
    if (last !== undefined && now - last < FINDER_COOLDOWN_MS) return false;
    this.recent.delete(key);
    this.recent.set(key, now);
    while (this.recent.size > FINDER_COOLDOWN_MAX) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
    return true;
  }

  private async run(email: string): Promise<void> {
    if (!hostRoutingEnabled()) return;
    const rows = await runAsSystem('org-finder', async () =>
      await this.prisma.user.findMany({
        where: {
          email: { equals: email.trim(), mode: 'insensitive' },
          deletedAt: null,
          org: { state: { in: LISTED_STATES } },
        },
        select: { org: { select: { slug: true, name: true } } },
        take: 20,
      }),
    );
    if (rows.length === 0) return;
    if (!(await this.mail.isAvailable())) return;
    const seen = new Set<string>();
    const lines: Array<{ name: string; url: string }> = [];
    for (const r of rows) {
      if (seen.has(r.org.slug)) continue;
      seen.add(r.org.slug);
      lines.push({ name: r.org.name, url: orgBaseUrl(r.org.slug) });
    }
    const text = [
      'You asked for the address of your organization.',
      '',
      ...lines.map((l) => `${l.name}: ${l.url}`),
      '',
      'If you did not ask, you can ignore this message.',
    ].join('\n');
    const html =
      '<p>You asked for the address of your organization.</p><ul>' +
      lines
        .map(
          (l) =>
            `<li>${escapeHtml(l.name)}: <a href="${escapeHtml(l.url)}">${escapeHtml(l.url)}</a></li>`,
        )
        .join('') +
      '</ul><p>If you did not ask, you can ignore this message.</p>';
    await this.mail.send({
      to: email.trim(),
      subject: 'Your organization address',
      text,
      html,
    });
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
