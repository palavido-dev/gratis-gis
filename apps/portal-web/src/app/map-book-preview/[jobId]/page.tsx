// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The page the map book worker opens in Chromium. It trades its
 * single-use render token for the job, the map and the basemap (the
 * worker made the token for the person who asked for the book), draws
 * the map once, and then waits for the worker to ask for one page at a
 * time through window.__mapBook. Like print-preview it renders as a bare
 * fragment (app-shell-chrome.tsx), so the PDF holds only the sheet.
 */
import { notFound } from 'next/navigation';
import type { BasemapData, MapData } from '@gratis-gis/shared-types';

import { forwardedForHeader } from '@/lib/api';

import { getPortalUrl } from '@/lib/portal-url';
import { MapBookRenderer, type MapBookBundle } from './map-book-renderer';

const PRIVATE_API_BASE = process.env.PORTAL_API_INTERNAL_URL ?? 'http://portal-api:4000';

interface Props {
  params: Promise<{ jobId: string }>;
  searchParams: Promise<{ renderToken?: string }>;
}

export default async function MapBookPreviewPage(props: Props) {
  const { jobId } = await props.params;
  const { renderToken } = await props.searchParams;
  if (!jobId || !renderToken) notFound();
  const res = await fetch(`${PRIVATE_API_BASE}/api/map-books/internal/load-job`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(await forwardedForHeader()) },
    body: JSON.stringify({ token: renderToken }),
    cache: 'no-store',
  });
  if (!res.ok) notFound();
  const bundle = (await res.json()) as MapBookBundle & {
    map: { id: string; title: string; data: MapData };
    basemap: BasemapData | null;
  };
  if (bundle.jobId !== jobId) notFound();
  return <MapBookRenderer bundle={bundle} portalOrigin={getPortalUrl()} />;
}
