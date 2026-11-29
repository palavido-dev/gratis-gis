// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';

import { runAsSystem } from '../common/tenant-context.js';
import { hostRoutingEnabled, orgBaseUrl } from '../common/tenant-host.js';
import { EmailTransport } from '../notifications/email-transport.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Organization states a person may be pointed to. */
const LISTED_STATES = ['active', 'trial'];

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

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: EmailTransport,
  ) {}

  /** Start the lookup and return at once. Never throws. */
  request(email: string): void {
    setImmediate(() => {
      this.run(email).catch((err: unknown) => {
        this.log.warn(`org finder failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });
  }

  private async run(email: string): Promise<void> {
    if (!hostRoutingEnabled()) return;
    const rows = await runAsSystem('org-finder', () =>
      this.prisma.user.findMany({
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
