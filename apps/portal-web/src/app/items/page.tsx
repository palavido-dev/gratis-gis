// SPDX-License-Identifier: AGPL-3.0-or-later
import { redirect, unstable_rethrow } from 'next/navigation';
import Link from 'next/link';
import { Plus, Layers, ChevronRight, Folder as FolderIcon, Map as MapIcon } from 'lucide-react';
import type { CapabilityKey, ItemWithShares } from '@gratis-gis/shared-types';
import { apiFetch } from '@/lib/api';
import { hasCapability } from '@/lib/capabilities';
import { EmptyState } from '@/components/empty-state';
import { ItemsView } from './items-view';
import { type FolderRailNode } from './folder-rail';
import { FoldersDrawer } from './folders-drawer';
import { WelcomePanel } from './welcome-panel';
import { LoadShowcaseButton } from './load-showcase-button';
import { getServerLocale } from '@/lib/i18n/server';
import { sampleDataDisabled } from '@/lib/sample-data-disabled';
import { t } from '@/lib/i18n';

interface Props {
  searchParams: Promise<{
    scope?: string;
    mine?: string;
    q?: string;
    folder?: string;
  }>;
}

/**
 * Items page: single entry point for all content + folder navigation.
 *
 * Scope toggle: ?scope=mine (default) vs ?scope=all. Folder selection
 * is in the URL too via ?folder=<uuid>; clicking a folder in the rail
 * tree sets that param and the grid swaps to "what's in that folder"
 * without leaving the page. Breadcrumbs above the grid show the path
 * and the user clicks "All items" to clear.
 *
 * Backward compat: the old `?mine=true` URL still works (matches a
 * handful of external links + the sidebar nav that used to link
 * straight to it).
 */
export default async function ItemsPage(props: Props) {
  const locale = await getServerLocale();
  const searchParams = await props.searchParams;
  const scopeIsExplicit =
    searchParams.scope === 'all' ||
    searchParams.scope === 'mine' ||
    searchParams.mine === 'true' ||
    searchParams.mine === 'false';
  let scope: 'mine' | 'all' =
    searchParams.scope === 'all'
      ? 'all'
      : searchParams.scope === 'mine'
        ? 'mine'
        : searchParams.mine === 'true'
          ? 'mine'
          : searchParams.mine === 'false'
            ? 'all'
            : 'mine';

  const folderId = searchParams.folder ?? null;

  // Need `me` early so the rail's per-row canEdit flag (owner or
  // org admin) can be computed when shaping the FolderRailNode set.
  const meEarly = await apiFetch<{
    id: string;
    orgRole: string;
    capabilities: CapabilityKey[];
  }>('/api/users/me');
  // A guest has no lists of the organization; their home is what was shared with them.
  if (meEarly.orgRole === 'guest') redirect('/shared-with-me');
  // Pull every folder the caller can see in this org so the rail
  // tree can render top-level eagerly. Failure is non-fatal -- the
  // rail simply renders empty. full=1: the tree shape comes from
  // each folder's data.childItemIds, which the lite default strips.
  // limit=1000 is the API's hard cap; a rail past a thousand
  // folders is already unusable, so no pager here.
  const folders = await apiFetch<ItemWithShares[]>(
    '/api/items?type=folder&full=1&limit=1000',
  )
    .then((rows) =>
      rows.map<FolderRailNode>((r) => ({
        id: r.id,
        title: r.title,
        childItemIds: Array.isArray(
          (r.data as { childItemIds?: unknown } | null)?.childItemIds,
        )
          ? ((r.data as { childItemIds: unknown[] }).childItemIds.filter(
              (x): x is string => typeof x === 'string',
            ))
          : [],
        canEdit:
          r.ownerId === meEarly.id || meEarly.orgRole === 'admin',
      })),
    )
    .catch(() => []);

  // Items list. Two modes:
  //   - With ?folder=<id>: fetch the folder's contents (visible to
  //     this caller, in the folder's authoritative order). The
  //     scope toggle (mine/all) and any client-side type filters
  //     still apply on top.
  //   - Without folder: fetch the user's items list with the regular
  //     scope toggle in effect.
  let items: ItemWithShares[] = [];
  let activeFolder: ItemWithShares | null = null;
  if (folderId) {
    try {
      const [folder, contents] = await Promise.all([
        apiFetch<ItemWithShares>(`/api/items/${folderId}`),
        apiFetch<ItemWithShares[]>(
          `/api/items/${folderId}/folder-contents`,
        ),
      ]);
      activeFolder = folder.type === 'folder' ? folder : null;
      items = contents;
    } catch (err) {
      // A redirect to sign-in must get through. Anything else (the
      // folder was deleted, unshared, or the id is wrong) leaves
      // folderMissing set below.
      unstable_rethrow(err);
      items = [];
      activeFolder = null;
    }
  } else {
    const load = (s: 'mine' | 'all') => {
      const qs = new URLSearchParams();
      if (s === 'mine') qs.set('mine', 'true');
      if (searchParams.q) qs.set('q', searchParams.q);
      return apiFetch<ItemWithShares[]>(
        `/api/items${qs.toString() ? `?${qs}` : ''}`,
      );
    };
    items = await load(scope);
    // Someone who owns nothing and cannot create anything would land
    // on an empty page, so open on everything they can see. Only when
    // no scope was asked for: a link to My items still opens My items.
    if (
      scope === 'mine' &&
      !scopeIsExplicit &&
      !searchParams.q &&
      items.length === 0 &&
      !hasCapability(meEarly, 'can_publish_items')
    ) {
      scope = 'all';
      items = await load('all');
    }
  }

  const me = meEarly;

  // Mirrors the server's `can_publish_items` gate on item creation.
  // Named rather than inlined because this file was already testing
  // the same condition in three places, and a fourth spelling is how
  // they drift apart. Reads the capability, not the role, so per-user
  // overrides granted in the admin UI show up here too.
  const canPublish = hasCapability(me, 'can_publish_items');
  const noSampleData = sampleDataDisabled();

  // #80: geo_boundary items are needed by the bulk-share modal so
  // an admin flipping items to Org or Public can also pick a tier-
  // level clip boundary. Same fetch the item-detail SharingPanel
  // uses; cached per-render. Failure is non-fatal -- the picker
  // just renders an empty list with a hint.
  const geoBoundaries = await apiFetch<
    Array<{ id: string; title: string }>
  >('/api/items?type=geo_boundary&lite=true').catch(
    () => [] as Array<{ id: string; title: string }>,
  );

  // Breadcrumbs from the visible folder set: walks the parent chain
  // back to a top-level ancestor. Multi-parent folders pick the
  // first parent encountered, matching the rail's behaviour.
  const breadcrumb: Array<{ id: string; title: string }> = [];
  if (activeFolder && folders.length > 0) {
    const byId = new Map<string, FolderRailNode>();
    for (const f of folders) byId.set(f.id, f);
    const parentOf = new Map<string, string>();
    for (const f of folders) {
      for (const c of f.childItemIds) {
        if (!parentOf.has(c)) parentOf.set(c, f.id);
      }
    }
    const seen = new Set<string>();
    let cur: string | undefined = activeFolder.id;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const row = byId.get(cur);
      if (!row) break;
      breadcrumb.unshift({ id: row.id, title: row.title });
      cur = parentOf.get(cur);
    }
  }

  const isMine = scope === 'mine';
  // A brand-new workspace is not empty: the first admin owns the
  // catalog every org gets (basemaps, print templates, app templates,
  // themes). Count only what a person made, so the welcome panel
  // still greets a new portal instead of a list of defaults.
  const onlyDefaults =
    isMine &&
    !folderId &&
    !searchParams.q &&
    canPublish &&
    items.length > 0 &&
    items.every((it) => !!it.seedKind);
  const folderMissing = Boolean(folderId) && !activeFolder;

  return (
    <div className="mx-auto w-full max-w-7xl px-6 py-10">
      <header className="mb-4 flex items-end justify-between gap-4">
        <div>
          <p className="text-sm text-muted">{t('itemsPage.eyebrow', undefined, locale)}</p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight">{t('nav.items', undefined, locale)}</h1>
        </div>

        {/* Both of these end in creating an item, which the API now
            refuses for a viewer. Showing them to a viewer walked them
            through a whole wizard, or a whole map, to a 403 at the
            last step. The WelcomePanel and the empty-folder actions
            further down this file were already gated this way; the
            header was the hole. */}
        {canPublish ? (
          <div className="flex items-center gap-2">
            {/* #187: jump straight into a map with no item created
                until you choose to save it. */}
            <Link
              href="/maps/new"
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 shadow-card hover:bg-surface-2"
            >
              <MapIcon className="h-4 w-4" />
              {t('itemsPage.openMap', undefined, locale)}
            </Link>
            {noSampleData ? null : <LoadShowcaseButton />}
            <Link
              href="/items/new"
              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90"
            >
              <Plus className="h-4 w-4" />
              {t('itemsPage.newItem', undefined, locale)}
            </Link>
          </div>
        ) : null}
      </header>
      {/* Scope toggle disappears when a folder is selected: a folder
          shows its own contents intersected with what the caller can
          see, and the mine/all distinction stops being meaningful. */}
      {!folderId ? (
        <div className="mb-4 inline-flex rounded-md border border-border bg-surface-1 p-0.5 text-sm">
          <ScopeTab href={buildHref(searchParams, 'mine')} active={isMine}>
            {t('itemsPage.myItems', undefined, locale)}
          </ScopeTab>
          <ScopeTab href={buildHref(searchParams, 'all')} active={!isMine}>
            {t('itemsPage.allItems', undefined, locale)}
          </ScopeTab>
        </div>
      ) : null}
      <FoldersDrawer
        folders={folders}
        {...(folderId ? { activeFolderId: folderId } : {})}
      >
        <>
          {activeFolder ? (
            <nav
              aria-label={t('itemsPage.folderBreadcrumb', undefined, locale)}
              className="mb-3 flex flex-wrap items-center gap-1 text-sm"
            >
              <Link
                href="/items"
                className="text-muted hover:text-ink-1 hover:underline"
              >
                {t('itemsPage.allItems', undefined, locale)}
              </Link>
              {breadcrumb.map((hop, idx) => {
                const isLast = idx === breadcrumb.length - 1;
                return (
                  <span
                    key={hop.id}
                    className="inline-flex items-center gap-1"
                  >
                    <ChevronRight className="h-3.5 w-3.5 text-muted/60" />
                    <FolderIcon className="h-3.5 w-3.5 text-warn" />
                    {isLast ? (
                      <span className="font-medium text-ink-1">
                        {hop.title}
                      </span>
                    ) : (
                      <Link
                        href={`/items?folder=${hop.id}`}
                        className="text-muted hover:text-ink-1 hover:underline"
                      >
                        {hop.title}
                      </Link>
                    )}
                  </span>
                );
              })}
              <span className="ml-2 text-xs text-muted">
                <Link
                  href={`/items/${activeFolder.id}`}
                  className="hover:text-ink-1 hover:underline"
                >
                  {t('itemsPage.folderDetails', undefined, locale)}
                </Link>
              </span>
            </nav>
          ) : null}
          {onlyDefaults ? (
            <div className="mb-6">
              <WelcomePanel canPublish onlyDefaults noSampleData={noSampleData} />
            </div>
          ) : null}
          {items.length === 0 ? (
            // A non-empty search that returns zero rows wins the
            // copy decision: "no items yet" / "nothing shared with
            // you yet" reads as "you have no content" which is
            // wrong (and confusing) when the user just typed
            // "boggedy boggedy" into the search box.
            (searchParams.q && searchParams.q.trim().length > 0 ? (<EmptyState
              icon={<Layers className="h-5 w-5" />}
              title={t('itemsPage.emptySearchTitle', undefined, locale)}
              description={t('itemsPage.emptySearchDescription', {
                scope: activeFolder
                  ? `"${activeFolder.title}"`
                  : isMine
                    ? t('itemsPage.scopeYourItems', undefined, locale)
                    : t('itemsPage.scopeSharedWithYou', undefined, locale),
                query: searchParams.q,
              }, locale)}
            />) : folderMissing ? (
              // A stale ?folder= link. Without this branch it fell
              // through to the first-run welcome panel, as if the
              // user had no items at all.
              <EmptyState
                icon={<Layers className="h-5 w-5" />}
                title={t('itemsPage.folderMissingTitle', undefined, locale)}
                description={t('itemsPage.folderMissingDescription', undefined, locale)}
                action={
                  <Link
                    href="/items"
                    className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2"
                  >
                    {t('itemsPage.backToItems', undefined, locale)}
                  </Link>
                }
              />
            ) : isMine && !activeFolder && canPublish ? (
              // #147 Phase 1: publishers with an empty workspace get
              // three concrete starting points (including the sample
              // data seeder) instead of a gray dashed box. Viewers
              // and folder/shared scopes keep the plain empty state.
              <WelcomePanel canPublish noSampleData={noSampleData} />
            ) : (<EmptyState
              icon={<Layers className="h-5 w-5" />}
              title={
                activeFolder
                  ? t('itemsPage.emptyFolderTitle', { folder: activeFolder.title }, locale)
                  : isMine
                    ? t('itemsPage.emptyMineTitle', undefined, locale)
                    : t('itemsPage.emptySharedTitle', undefined, locale)
              }
              description={
                activeFolder
                  ? t('itemsPage.emptyFolderDescription', undefined, locale)
                  : isMine
                    ? t('itemsPage.emptyMineDescription', undefined, locale)
                    : t('itemsPage.emptySharedDescription', undefined, locale)
              }
              action={
                activeFolder && canPublish ? (
                  // Empty folder: offer the add-items picker right
                  // here instead of only describing where it lives
                  // (user feedback: the described path was a dead
                  // end from this page). Primary action opens the
                  // all-items view in pick mode; secondary creates
                  // something new.
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Link
                      href={`/items?scope=all&addToFolder=${activeFolder.id}`}
                      className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90"
                    >
                      <Plus className="h-4 w-4" />
                      {t('itemsPage.addItems', undefined, locale)}
                    </Link>
                    <Link
                      href="/items/new"
                      className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2"
                    >
                      {t('itemsPage.newItem', undefined, locale)}
                    </Link>
                  </div>
                ) : isMine && !activeFolder && canPublish ? (
                  <Link
                    href="/items/new"
                    className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90"
                  >
                    <Plus className="h-4 w-4" />
                    {t('itemsPage.createAnItem', undefined, locale)}
                  </Link>
                ) : isMine && !activeFolder ? (
                  // No publish capability: creating is refused, so the
                  // way forward is what others have shared.
                  <Link
                    href="/items?scope=all"
                    className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90"
                  >
                    {t('itemsPage.browseAvailable', undefined, locale)}
                  </Link>
                ) : null
              }
            />))
          ) : (
            <ItemsView
              scope={scope}
              items={items}
              currentUser={me}
              folders={folders}
              activeFolder={
                activeFolder
                  ? { id: activeFolder.id, title: activeFolder.title }
                  : null
              }
              geoBoundaries={geoBoundaries.map((b) => ({
                id: b.id,
                title: b.title,
              }))}
            />
          )}
        </>
      </FoldersDrawer>
    </div>
  );
}

/**
 * Preserve any non-scope query params (search text, etc.) while
 * flipping to the given scope. Keeps deep-linkable URLs clean.
 */
function buildHref(
  current: { scope?: string; mine?: string; q?: string },
  scope: 'mine' | 'all',
): string {
  const qs = new URLSearchParams();
  qs.set('scope', scope);
  if (current.q) qs.set('q', current.q);
  return `/items?${qs.toString()}`;
}

function ScopeTab({
  href,
  active,
  children,
}: {
  href: string;
  active: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      className={`rounded px-3 py-1 font-medium transition-colors ${
        active
          ? 'bg-accent text-accent-foreground'
          : 'text-muted hover:bg-surface-2 hover:text-ink-1'
      }`}
    >
      {children}
    </Link>
  );
}