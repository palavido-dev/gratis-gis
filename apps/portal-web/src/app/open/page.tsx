// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Search } from 'lucide-react';
import { publicApiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { getPortalFeatures } from '@/lib/portal-features';
import { landingOrgSlug, withOrgQuery } from '@/lib/public-org';
import { hostRoutingOn } from '@/lib/tenant-host';
import { orgSearchIndexingOn, requestOrigin } from '@/lib/search-indexing';
import { OpenShell } from './open-shell';

interface Catalog {
  org: { slug: string; name: string; title: string; subtitle: string | null };
  total: number;
  limit: number;
  offset: number;
  tags: Array<{ name: string; count: number }>;
  items: Array<{
    id: string;
    title: string;
    description: string;
    tags: string[];
    license: string | null;
    updatedAt: string;
    layerCount: number;
    geometryTypes: string[];
  }>;
}

type Query = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string {
  return typeof v === 'string' ? v : '';
}

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getServerLocale();
  // At an org's own address the page says so itself when the org has
  // not allowed search indexing, and names its own address as canonical.
  const routed = hostRoutingOn();
  const indexed = !routed || (await orgSearchIndexingOn());
  return {
    title: t('openData.catalogTitle', undefined, locale),
    alternates: { canonical: routed ? `${await requestOrigin()}/open` : '/open' },
    ...(indexed ? {} : { robots: { index: false, follow: false } }),
  };
}

export default async function OpenCatalogPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const locale = await getServerLocale();
  const org = landingOrgSlug(query, (await getPortalFeatures()).multiTenant);
  const q = one(query.q).trim();
  const tag = one(query.tag).trim();
  const offset = Math.max(Number.parseInt(one(query.offset), 10) || 0, 0);

  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (tag) params.set('tag', tag);
  if (offset) params.set('offset', String(offset));
  const qs = params.toString();
  let cat: Catalog;
  try {
    cat = await publicApiFetch<Catalog>(
      withOrgQuery(`/api/public/open/catalog${qs ? `?${qs}` : ''}`, org),
    );
  } catch {
    notFound();
  }

  // Links that keep the org (when the page names one), search and tag.
  const href = (over: { q?: string; tag?: string; offset?: number }): string => {
    const p = new URLSearchParams();
    if (org) p.set('org', org);
    const nq = over.q ?? q;
    const nt = over.tag ?? tag;
    if (nq) p.set('q', nq);
    if (nt) p.set('tag', nt);
    if (over.offset) p.set('offset', String(over.offset));
    const s = p.toString();
    return s ? `/open?${s}` : '/open';
  };
  const itemHref = (id: string): string => `/open/${id}`;

  return (
    <OpenShell>
      <header>
        <p className="text-xs font-semibold uppercase tracking-wide text-accent">{cat.org.title}</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-tight text-ink-0">
          {t('openData.catalogTitle', undefined, locale)}
        </h1>
        {cat.org.subtitle ? <p className="mt-2 text-base text-muted">{cat.org.subtitle}</p> : null}
      </header>

      <form action="/open" method="get" className="mt-6 flex gap-2" role="search">
        {org ? <input type="hidden" name="org" value={org} /> : null}
        {tag ? <input type="hidden" name="tag" value={tag} /> : null}
        <input
          type="search"
          name="q"
          defaultValue={q}
          placeholder={t('openData.searchPlaceholder', undefined, locale)}
          aria-label={t('openData.searchPlaceholder', undefined, locale)}
          className="h-10 min-w-0 flex-1 rounded-md border border-border bg-surface-1 px-3 text-sm"
        />
        <button
          type="submit"
          className="inline-flex h-10 items-center gap-1.5 rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground hover:opacity-90"
        >
          <Search className="h-4 w-4" />
          {t('openData.search', undefined, locale)}
        </button>
      </form>

      {cat.tags.length > 0 ? (
        <ul className="mt-4 flex flex-wrap gap-1.5">
          {cat.tags.map((tg) => (
            <li key={tg.name}>
              <Link
                href={href({ tag: tg.name === tag ? '' : tg.name, offset: 0 })}
                className={`rounded-full border px-2 py-0.5 text-xs ${
                  tg.name === tag ? 'border-accent bg-accent/10 text-ink-0' : 'border-border text-ink-1 hover:bg-surface-2'
                }`}
              >
                {tg.name} <span className="text-muted">{tg.count}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}

      <p className="mt-6 text-sm text-muted">
        {t('openData.resultCount', { count: cat.total }, locale)}
      </p>

      {cat.items.length === 0 ? (
        <p className="mt-6 text-sm text-muted">{t('openData.empty', undefined, locale)}</p>
      ) : (
        <ul className="mt-3 grid gap-4 sm:grid-cols-2">
          {cat.items.map((it) => (
            <li key={it.id} className="rounded-md border border-border bg-surface-1 p-4">
              <Link href={itemHref(it.id)} className="text-base font-semibold text-ink-0 hover:underline">
                {it.title}
              </Link>
              {it.description ? <p className="mt-1 line-clamp-3 text-sm text-muted">{it.description}</p> : null}
              <p className="mt-3 text-xs text-muted">
                {t('openData.updatedOn', { date: new Date(it.updatedAt).toLocaleDateString(locale) }, locale)}
                {it.license ? ` · ${it.license}` : ''}
              </p>
            </li>
          ))}
        </ul>
      )}

      {cat.total > cat.limit ? (
        <nav className="mt-8 flex items-center justify-between text-sm">
          {cat.offset > 0 ? (
            <Link href={href({ offset: Math.max(cat.offset - cat.limit, 0) })} className="text-accent hover:underline">
              {t('openData.previous', undefined, locale)}
            </Link>
          ) : (
            <span />
          )}
          {cat.offset + cat.limit < cat.total ? (
            <Link href={href({ offset: cat.offset + cat.limit })} className="text-accent hover:underline">
              {t('openData.next', undefined, locale)}
            </Link>
          ) : null}
        </nav>
      ) : null}
    </OpenShell>
  );
}
