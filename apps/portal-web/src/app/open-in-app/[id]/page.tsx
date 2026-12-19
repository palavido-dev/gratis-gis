// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isCollectionId } from '@/lib/field-app-link';
import { OpenInApp } from './open-in-app';

/**
 * Landing page for a collection link or QR code. Public on purpose (it is
 * not under the sign-in matcher) and it never reads the collection: the
 * field app signs the person in and lists only what they may open.
 */
export const metadata: Metadata = {
  title: 'Open in the field app',
  robots: { index: false, follow: false },
};

export default async function OpenInAppPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isCollectionId(id)) notFound();
  return <OpenInApp collectionId={id} />;
}
