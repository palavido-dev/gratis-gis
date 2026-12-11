// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ArrowLeft, Download } from 'lucide-react';
import type { LayerGeometryType } from '@gratis-gis/shared-types';
import { publicApiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { getPortalFeatures } from '@/lib/portal-features';
import { landingOrgSlug, withOrgQuery } from '@/lib/public-org';
import { serializeJsonLd } from '@/lib/json-ld';
import { ItemMapPreview } from '@/app/items/[id]/item-map-preview';
import { OpenShell } from '../open-shell';
import { CopyLink } from '../copy-button';
import { DatasetTable } from './dataset-table';
import { hostRoutingOn } from '@/lib/tenant-host';
import { orgSearchIndexingOn, primaryOrigin } from '@/lib/search-indexing';

interface Dataset {
  id: string;
  title: string;
  description: string;
  tags: string[];
  license: string | null;
  createdAt: string;
  updatedAt: string;
  bbox: [number, number, number, number] | null;
  org: { name: string; slug: string } | null;
  layers: Array<{
    id: string;
    name: string;
    /** False for a table of an item with a public geographic limit: not shown. */
    offered: boolean;
    geometryType: LayerGeometryType | null;
    fields: Array<{ name: string; label: string; type: string }>;
    downloads: Array<{ format: string; href: string }>;
    api: { ogcCollection: string; ogcItems: string; geojson: string };
  }>;
  links: { page: string; ogcLandingPage: string };
}

async function load(id: string): Promise<Dataset> {
  try {
    return await publicApiFetch<Dataset>(`/api/public/open/items/${encodeURIComponent(id)}`);
  } catch {
    notFound();
  }
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const d = await load(id);
  const routed = hostRoutingOn();
  const indexed = !routed || (await orgSearchIndexingOn());
  return {
    title: d.title,
    description: d.description || undefined,
    alternates: { canonical: routed ? `${await primaryOrigin()}/open/${d.id}` : `/open/${d.id}` },
    ...(indexed ? {} : { robots: { index: false, follow: false } }),
  };
}

const FORMAT_LABEL: Record<string, string> = {
  geojson: 'GeoJSON',
  csv: 'CSV',
  shapefile: 'Shapefile',
  gdb: 'File Geodatabase',
};

function licenseLink(license: string | null): { text: string; href: string | null } | null {
  if (!license) return null;
  if (/^https?:\/\//i.test(license)) return { text: license, href: license };
  const spdx: Record<string, string> = {
    'CC0-1.0': 'https://creativecommons.org/publicdomain/zero/1.0/',
    'CC-BY-4.0': 'https://creativecommons.org/licenses/by/4.0/',
    'CC-BY-SA-4.0': 'https://creativecommons.org/licenses/by-sa/4.0/',
    'CC-BY-NC-4.0': 'https://creativecommons.org/licenses/by-nc/4.0/',
    'ODbL-1.0': 'https://opendatacommons.org/licenses/odbl/1-0/',
  };
  return { text: license, href: spdx[license] ?? null };
}

export default async function OpenDatasetPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ layer?: string }>;
}) {
  const { id } = await params;
  const { layer: layerParam } = await searchParams;
  const locale = await getServerLocale();
  const d = await load(id);
  const layer = d.layers.find((l) => l.id === layerParam) ?? d.layers[0];
  if (!layer) notFound();
  // Where the install serves many orgs and has no org addresses, the
  // catalog needs to be told which org to show.
  const orgSlug = landingOrgSlug({ org: d.org?.slug }, (await getPortalFeatures()).multiTenant);
  const lic = licenseLink(d.license);
  const updated = new Date(d.updatedAt).toLocaleDateString(locale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Dataset',
    name: d.title,
    description: d.description || d.title,
    url: d.links.page,
    keywords: d.tags,
    dateModified: d.updatedAt,
    ...(d.license ? { license: lic?.href ?? d.license } : {}),
    ...(d.org ? { creator: { '@type': 'Organization', name: d.org.name } } : {}),
    distribution: layer.downloads.map((dl) => ({
      '@type': 'DataDownload',
      encodingFormat: FORMAT_LABEL[dl.format] ?? dl.format,
      contentUrl: dl.href,
    })),
  };

  return (
    <OpenShell>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
      />
      <Link
        href={withOrgQuery('/open', orgSlug)}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-muted hover:text-ink-0"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        {t('openData.allDatasets', undefined, locale)}
      </Link>

      <header className="mt-4">
        {d.org ? <p className="text-xs font-semibold uppercase tracking-wide text-accent">{d.org.name}</p> : null}
        <h1 className="mt-1 text-3xl font-semibold tracking-tight text-ink-0">{d.title}</h1>
        {d.description ? <p className="mt-3 max-w-3xl whitespace-pre-line text-base text-muted">{d.description}</p> : null}
        {d.tags.length > 0 ? (
          <ul className="mt-3 flex flex-wrap gap-1.5">
            {d.tags.map((tag) => (
              <li key={tag}>
                <Link
                  href={withOrgQuery(`/open?tag=${encodeURIComponent(tag)}`, orgSlug)}
                  className="rounded-full border border-border px-2 py-0.5 text-xs text-ink-1 hover:bg-surface-2"
                >
                  {tag}
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
      </header>

      {d.layers.length > 1 ? (
        <nav className="mt-6 flex flex-wrap gap-2" aria-label={t('openData.layers', undefined, locale)}>
          {d.layers.map((l) => (
            <Link
              key={l.id}
              href={`/open/${d.id}?layer=${encodeURIComponent(l.id)}`}
              className={`rounded-md border px-3 py-1 text-sm ${
                l.id === layer.id ? 'border-accent bg-accent/10 text-ink-0' : 'border-border text-muted hover:bg-surface-2'
              }`}
            >
              {l.name}
            </Link>
          ))}
        </nav>
      ) : null}

      <div className="mt-6 grid gap-6 lg:grid-cols-[1fr_20rem]">
        <div className="min-w-0 space-y-6">
          {layer.geometryType ? (
            <ItemMapPreview
              itemId={d.id}
              layers={[{ id: layer.id, label: layer.name, geometryType: layer.geometryType, bbox: d.bbox }]}
              version={d.updatedAt}
              itemBbox={d.bbox}
              className="h-96 w-full overflow-hidden rounded-md border border-border"
            />
          ) : null}
          {layer.offered ? (
            <section>
              <h2 className="mb-2 text-lg font-semibold tracking-tight">{t('openData.data', undefined, locale)}</h2>
              <DatasetTable itemId={d.id} layerId={layer.id} columns={layer.fields} />
            </section>
          ) : (
            <p className="text-sm text-muted">{t('openData.notShown', undefined, locale)}</p>
          )}
          <section>
            <h2 className="mb-2 text-lg font-semibold tracking-tight">{t('openData.fields', undefined, locale)}</h2>
            <div className="overflow-hidden rounded-md border border-border">
              <table className="w-full text-sm">
                <thead className="bg-surface-2 text-left text-xs uppercase tracking-wide text-muted">
                  <tr>
                    <th className="px-3 py-2 font-medium">{t('openData.fieldName', undefined, locale)}</th>
                    <th className="px-3 py-2 font-medium">{t('openData.fieldType', undefined, locale)}</th>
                  </tr>
                </thead>
                <tbody>
                  {layer.fields.map((f) => (
                    <tr key={f.name} className="border-t border-border">
                      <td className="px-3 py-1.5">{f.label}</td>
                      <td className="px-3 py-1.5 text-muted">{f.type}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>

        <aside className="space-y-6">
          <section className="rounded-md border border-border bg-surface-1 p-4">
            <h2 className="text-sm font-semibold">{t('openData.details', undefined, locale)}</h2>
            <dl className="mt-3 space-y-2 text-sm">
              <div>
                <dt className="text-xs text-muted">{t('openData.updated', undefined, locale)}</dt>
                <dd>{updated}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">{t('openData.license', undefined, locale)}</dt>
                <dd>
                  {lic?.href ? (
                    <a href={lic.href} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                      {lic.text}
                    </a>
                  ) : (
                    lic?.text
                  )}
                </dd>
              </div>
            </dl>
          </section>

          <section className="rounded-md border border-border bg-surface-1 p-4">
            <h2 className="text-sm font-semibold">{t('openData.download', undefined, locale)}</h2>
            {layer.downloads.length > 0 ? (
              <ul className="mt-3 grid grid-cols-2 gap-2">
                {layer.downloads.map((dl) => (
                  <li key={dl.format}>
                    <a
                      href={dl.href}
                      download
                      className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-md border border-border text-sm hover:bg-surface-2"
                    >
                      <Download className="h-3.5 w-3.5" />
                      {FORMAT_LABEL[dl.format] ?? dl.format}
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-sm text-muted">{t('openData.noDownloads', undefined, locale)}</p>
            )}
          </section>

          {layer.offered ? (
          <section className="space-y-3 rounded-md border border-border bg-surface-1 p-4">
            <h2 className="text-sm font-semibold">{t('openData.useInOtherTools', undefined, locale)}</h2>
            <CopyLink label={t('openData.ogcLink', undefined, locale)} value={layer.api.ogcCollection} />
            <CopyLink label={t('openData.geojsonLink', undefined, locale)} value={layer.api.geojson} />
            <p className="text-xs text-muted">{t('openData.qgisHint', undefined, locale)}</p>
          </section>
          ) : null}
        </aside>
      </div>
    </OpenShell>
  );
}
