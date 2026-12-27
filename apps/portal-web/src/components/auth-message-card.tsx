// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ReactNode } from 'react';
import { BrandMark } from '@/components/brand-mark';

/**
 * The one look for a page that tells someone what happened around
 * signing in: the portal mark and name, a short title, one sentence and
 * the next step. The Keycloak login theme (infra/keycloak/themes/portal)
 * draws the same layout, so a person sees one design on both sides.
 *
 * Keep the pieces short: the title says the outcome, the body is one
 * sentence, and `children` holds the next step (one primary button and
 * at most one link).
 */
export function AuthMessageCard({
  title,
  body,
  children,
  orgName = 'GratisGIS',
}: {
  title: string;
  body?: ReactNode;
  children?: ReactNode;
  orgName?: string;
}) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-surface-0 px-4 py-6">
      <div className="mb-5 flex items-center gap-2.5 text-lg font-semibold text-ink-0">
        <BrandMark size={34} />
        <span>{orgName}</span>
      </div>
      <main className="w-full max-w-md rounded-xl border border-border bg-surface-1 px-6 py-7 shadow-card">
        <h1 className="text-[1.4rem] font-semibold leading-tight text-ink-0">{title}</h1>
        {body ? <p className="mt-2 text-base text-ink-1">{body}</p> : null}
        {children ? <div className="mt-5">{children}</div> : null}
      </main>
    </div>
  );
}
