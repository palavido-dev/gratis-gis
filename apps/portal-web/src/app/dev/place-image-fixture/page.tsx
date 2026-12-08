// SPDX-License-Identifier: AGPL-3.0-or-later
import { notFound } from 'next/navigation';
import { PlaceImageTool } from '@/app/items/new/place-image/place-image-tool';

export const dynamic = 'force-dynamic';

/**
 * Dev-only surface for the real "Place an image on the map" tool. It has
 * no session and loads no portal data; saving is not exercised here. Like
 * the UX fixture it 404s in production, and in development unless
 * GRATIS_UX_FIXTURE is exactly 1.
 */
export default function PlaceImageFixturePage() {
  if (
    process.env.NODE_ENV === 'production' ||
    process.env.GRATIS_UX_FIXTURE !== '1'
  ) {
    notFound();
  }
  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-6">
      <h1 className="text-xl font-semibold">Place an image fixture</h1>
      <div className="mt-4">
        <PlaceImageTool />
      </div>
    </main>
  );
}
