// SPDX-License-Identifier: AGPL-3.0-or-later
import { getServerLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';
import { EditsList } from './edits-panel';

export const metadata = { title: 'Assistant edits' };

/** What assistants have planned or changed on the signed-in person's behalf. */
export default async function AssistantEditsPage() {
  const locale = await getServerLocale();
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6 sm:py-10">
      <h1 className="text-xl font-semibold text-ink-0">{t('assistantEdits.title', undefined, locale)}</h1>
      <p className="mb-6 mt-2 text-sm text-ink-1">{t('assistantEdits.intro', undefined, locale)}</p>
      <EditsList />
    </div>
  );
}
