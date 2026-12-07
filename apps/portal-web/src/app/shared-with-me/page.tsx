// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from 'next/link';
import { unstable_rethrow } from 'next/navigation';
import { Share2 } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { EmptyState } from '@/components/empty-state';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';

export const dynamic = 'force-dynamic';

interface SharedItem {
  id: string;
  type: string;
  title: string;
  description: string | null;
  updatedAt: string;
}

/**
 * What other people shared with this person, directly or through a
 * group. It is the whole home of a guest, who has no lists of the
 * organization, and it works the same for anyone else.
 */
export default async function SharedWithMePage() {
  const locale = await getServerLocale();
  let items: SharedItem[] = [];
  try {
    items = await apiFetch<SharedItem[]>('/api/items/shared-with-me');
  } catch (err) {
    // A redirect (not a member here, sign-in) must not be swallowed.
    unstable_rethrow(err);
  }
  return (
    <div className="mx-auto max-w-3xl px-4 py-6">
      <h1 className="text-lg font-semibold text-ink-0">{t('sharedWithMe.title', undefined, locale)}</h1>
      {items.length === 0 ? (
        <div className="mt-6">
          <EmptyState
            icon={<Share2 className="h-6 w-6" />}
            title={t('sharedWithMe.emptyTitle', undefined, locale)}
            description={t('sharedWithMe.emptyBody', undefined, locale)}
          />
        </div>
      ) : (
        <ul className="mt-4 divide-y divide-border rounded-md border border-border bg-surface-1">
          {items.map((it) => (
            <li key={it.id}>
              <Link href={`/items/${it.id}`} className="block px-4 py-3 hover:bg-surface-2">
                <div className="text-sm font-medium text-ink-0">{it.title}</div>
                <div className="mt-0.5 text-xs text-muted">
                  {it.type.replace(/_/g, ' ')}
                  {it.description ? ` · ${it.description}` : ''}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
