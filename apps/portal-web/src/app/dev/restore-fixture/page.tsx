// SPDX-License-Identifier: AGPL-3.0-or-later
import { notFound } from 'next/navigation';
import { RestoreFlow } from '@/app/items/[id]/restore/restore-flow';

export const dynamic = 'force-dynamic';

/**
 * Dev-only surface for the real Restore to a time screens, with no session
 * and no portal data: the journeys answer its API calls themselves. It 404s
 * in production even if GRATIS_UX_FIXTURE=1, and in development unless that
 * variable is exactly 1.
 */
export default async function RestoreFixturePage(props: {
  searchParams: Promise<{ run?: string }>;
}) {
  const { run } = await props.searchParams;
  if (process.env.NODE_ENV === 'production' || process.env.GRATIS_UX_FIXTURE !== '1') {
    notFound();
  }
  return (
    <RestoreFlow
      itemId="00000000-0000-4000-8000-000000000001"
      itemTitle="Field Observations (sample)"
      layers={[
        {
          id: 'obs',
          label: 'Observations',
          fields: [
            { name: 'condition', label: 'Condition' },
            { name: 'notes', label: 'Notes' },
          ],
        },
      ]}
      initialLayerId="obs"
      initialRunId={run ?? null}
    />
  );
}
