// SPDX-License-Identifier: AGPL-3.0-or-later
import { notFound } from 'next/navigation';
import { EditorsFixture } from './fixture';

export const dynamic = 'force-dynamic';

/**
 * Dev-only surface for the popup text editor and the field chip input, so the browser suite can type into them in
 * Chromium and WebKit. No session, no portal data. It 404s in production even if GRATIS_UX_FIXTURE=1, and in
 * development unless that variable is exactly 1.
 */
export default function EditorsFixturePage() {
  if (process.env.NODE_ENV === 'production' || process.env.GRATIS_UX_FIXTURE !== '1') {
    notFound();
  }
  return <EditorsFixture />;
}
