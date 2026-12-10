// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from 'next/link';

import { getServerLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';
import { EditDetail } from '../edits-panel';

export const metadata = { title: 'Assistant edit' };

export default async function AssistantEditPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const locale = await getServerLocale();
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6 sm:py-10">
      <Link href="/assistant/edits" className="text-sm text-accent hover:underline">
        {t('assistantEdits.back', undefined, locale)}
      </Link>
      <div className="mt-4">
        <EditDetail id={id} />
      </div>
    </div>
  );
}
