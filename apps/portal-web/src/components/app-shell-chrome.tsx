// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import {
  Bot,
  ClipboardList,
  Folder as FolderIcon,
  LayoutGrid,
  Map as MapIcon,
  Menu as MenuIcon,
  Settings,
  Trash2,
  Users,
  Share2,
} from 'lucide-react';

import { useSession } from 'next-auth/react';

import { useAiConfigured } from '@/lib/ai-status';
import { useT } from '@/lib/i18n/locale-context';
import { NotificationsLink } from './notifications-link';
import { isSessionStale } from '@/lib/session-state';

import { TopBarSearch } from './top-bar-search';
import { AssistantButton } from './assistant-drawer';
import { HelpButton } from './help-button';
import { FeedbackWidget } from './feedback-widget';
import { UserMenu } from './user-menu';
import { UpdateBanner } from './update-banner';
import { OrgStateBanner } from './org-state-banner';
import { BrandWordmark } from './brand-mark';
import { Sheet, SheetContent } from './ui/sheet';
import { StaleSignInBar, StaleSignInFloating } from './stale-sign-in';
import { pageDrawsOwnSignIn } from '@/lib/stale-sign-in-paths';

/**
 * Client wrapper that owns the conditional render of the global
 * chrome (sidebar nav + top bar). Lives separately from AppShell
 * because the path-based suppression has to happen client-side:
 * the previous attempt (read x-gratis-pathname stamped by
 * middleware) lost the header in some prod paths, leaving the
 * search-items chrome stacked on top of the field runtime's own
 * full-bleed UI on mobile.
 *
 * usePathname() always reflects the live route, before and after
 * client-side navigation, so the chrome correctly disappears the
 * instant the user opens a deployment from /field and reappears
 * when they back out.
 *
 * Suppressed routes:
 *   /items/<id>/field         field runtime owns the full screen
 *   /items/<id>/field/...     subroutes (offline shell, etc.)
 *   /items/<id>/viewer/run    web-app viewer
 *   /items/<id>/editor/run    web-app editor
 *   /items/<id>/custom/run    web-app custom runtime
 *   /items/<id>/responses     per-form response viewer (#91)
 *   /forms/<id>/respond       respondent-facing form runtime (#345)
 *
 * Everything else gets the full chrome.
 */
export interface AppShellMe {
  id: string;
  fullName: string;
  avatarUrl: string | null;
  orgName: string | null;
  orgRole: 'viewer' | 'contributor' | 'admin' | 'guest';
}

export function AppShellChrome({
  me,
  signedIn,
  sessionStale,
  fallbackName,
  fallbackEmail,
  feedbackEnabled,
  appVersion,
  children,
}: {
  me: AppShellMe | null;
  signedIn: boolean;
  /** Session cookie present, Keycloak tokens dead (#195). */
  sessionStale: boolean;
  fallbackName: string | null;
  fallbackEmail: string | null;
  /** portal-info features.feedback, resolved server-side (#146). */
  feedbackEnabled: boolean;
  appVersion: string | null;
  children: ReactNode;
}) {
  const pathname = usePathname() ?? '';
  const t = useT();
  // The server render decides the first paint so there is no flash of
  // a signed-in header. After that the client session takes over,
  // which means the header heals itself on the same window-focus
  // refetch: `data` is
  // undefined only while that first fetch is in flight.
  const { data: clientSession } = useSession();
  const stale =
    clientSession === undefined ? sessionStale : isSessionStale(clientSession);

  // Field-runtime path: render bare. Same predicate as the
  // server-side check used to use; kept here so a future widening
  // (e.g. a different full-screen surface) is one regex tweak.
  //
  // Viewer / editor runtimes get the same treatment (#307). They
  // already render their own WAB-style header (title, toolbar,
  // basemap selector); the portal sidebar layered on top of that
  // makes a public-share link look cluttered and breaks AGOL parity.
  // Rendering bare lets a shared link open the runtime as the
  // entire viewport, just like AGOL Web App Builder.
  const isFieldRuntime = /^\/items\/[^/]+\/field(?:\/|$)/.test(pathname);
  // The /field catalog is the installed field app's home screen. It
  // renders its own small top bar with a way back to the portal, so
  // the portal's search bar and sidebar stay out of it (#768).
  const isFieldCatalog = pathname === '/field';
  // Web-app runtimes that own their own header + chrome. Viewer,
  // editor, and custom each ship a configure-back link in their
  // own header, so layering the portal sidebar on top makes a
  // public-share link feel cluttered and breaks AGOL parity.
  const isAppRuntime =
    /^\/items\/[^/]+\/(?:viewer|editor|custom)\/run(?:\/|$)/.test(
      pathname,
    );
  // #91: the per-form Responses viewer also ships its own runtime
  // header (FormView side panel, attribute table, layer pills).
  // Same treatment as Viewer/Editor/Custom so a public-share link
  // to /items/<id>/responses lands on a clean canvas.
  const isResponsesViewer = /^\/items\/[^/]+\/responses(?:\/|$)/.test(
    pathname,
  );
  // Form respondent runtime (#345). The detail page already opens
  // /forms/<id>/respond in a new tab; rendering bare lets the
  // tab stand on its own as a sharable submission surface, the way
  // an AGO Survey123 link does.
  const isFormRespond = /^\/forms\/[^/]+\/respond(?:\/|$)/.test(pathname);
  // #101 print-template render page.  The page is opened in a new
  // tab from the Print widget so the user can save-as-PDF; the
  // portal sidebar + top bar sitting on top of the paper preview
  // makes the print dialog capture the wrong viewport.  Render
  // bare so the page IS the paper.
  const isPrintRender = /^\/print\/[^/]+(?:\/|$)/.test(pathname);
  // #159 server-side Puppeteer capture. Chromium navigates here
  // without a user session; any AppShell chrome (or the unsigned
  // FeedbackWidget path below) ends up in the PDF. Render as a
  // bare fragment — no wrapper, no feedback tab — so page.pdf
  // captures only the paper.
  const isPrintPreview = /^\/(?:print-preview|map-book-preview)(?:\/|$)/.test(pathname);
  if (isPrintPreview) {
    return <>{children}</>;
  }
  if (
    isFieldRuntime ||
    isFieldCatalog ||
    isAppRuntime ||
    isResponsesViewer ||
    isFormRespond ||
    isPrintRender
  ) {
    return (
      <div className="min-h-screen bg-surface-0 text-ink-0">
        {/* A dead session on a full-screen runtime: these own their
            header, so float the one Sign in rather than leave no way
            back. The field runtimes keep working offline, so only the catalog (which has its own card) is skipped. */}
        {stale && signedIn && !isFieldCatalog && !isPrintRender ? (
          <StaleSignInFloating pathname={pathname} />
        ) : null}
        {children}
      </div>
    );
  }

  // Unauthenticated: still no chrome. The page below renders its
  // own header (e.g. PublicLanding's TopBar). A STALE session gets
  // the same treatment (#195 family, user report: signed-out
  // landing still showed the portal sidebar): the API treats a
  // dead session as signed out, so every nav entry in the chrome
  // would just downgrade or 401. The session-state predicate is
  // the single signed-in truth; a cookie's mere existence is not.
  // A stale session on a page that draws no top bar of its own gets
  // the regular signed-out bar, so Sign in is the way back.
  // Signed out still gets the feedback tab. That is the whole point:
  // the people this exists for are anonymous demo visitors who will
  // not open a GitHub issue, and gating it on a session would hide it
  // from all of them.
  if (!signedIn || stale) {
    return (
      <div className="min-h-screen bg-surface-0 text-ink-0">
        {stale && signedIn && !pageDrawsOwnSignIn(pathname) ? (
          <StaleSignInBar pathname={pathname} />
        ) : null}
        {children}
        <FeedbackWidget enabled={feedbackEnabled} appVersion={appVersion} />
      </div>
    );
  }

  return (
    <div className="flex min-h-screen bg-surface-0 text-ink-0">
      {/* Sticky left rail so the nav stays in view while a long
          items page scrolls underneath.  Otherwise drag-and-drop
          to a folder breaks once the rail scrolls off-screen.
          `sticky top-0 self-start` plus `h-screen overflow-y-auto`
          on the inner column lets the nav grow taller than the
          viewport (admin rail with many entries) without breaking
          the parent flexbox.

          Hidden below the md breakpoint; the mobile drawer below
          renders the same content as a slide-in overlay. */}
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 self-start overflow-y-auto border-r border-border bg-surface-1 px-3 py-4 md:block">
        <Link href="/" className="flex items-center gap-2 px-2 py-2">
          <BrandWordmark markSize={26} />
        </Link>
        <NavList orgRole={me?.orgRole ?? null} />
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top bar reserves env(safe-area-inset-top) so iOS status
            bar / dynamic island doesn't sit on top of the user-menu
            button when the app is launched from a home-screen PWA
            install (viewport-fit=cover puts the page under the
            status bar by design). */}
        <header className="sticky top-0 z-10 flex h-14 items-center justify-between border-b border-border bg-surface-1 px-3 pt-[env(safe-area-inset-top)] h-[calc(3.5rem+env(safe-area-inset-top))]">
          <div className="flex flex-1 items-center gap-2">
            <MobileNavTrigger orgRole={me?.orgRole ?? null} />
            <TopBarSearch />
          </div>
          <div className="flex items-center gap-2">
            <AssistantButton />
            <HelpButton />
            <NotificationsLink />
            {/* Stale sessions never reach this branch anymore: the
                bare-render gate above treats them as signed out, so
                the chrome (and this identity slot) only exists for a
                live session. */}
            <UserMenu
              seed={me?.id ?? fallbackEmail ?? 'you'}
              displayName={me?.fullName ?? fallbackName ?? 'You'}
              orgName={me?.orgName ?? null}
              avatarUrl={me?.avatarUrl ?? null}
            />
          </div>
        </header>

        <UpdateBanner admin={me?.orgRole === 'admin'} />
        <OrgStateBanner>
          <main className="flex-1 animate-fade-in">{children}</main>
        </OrgStateBanner>
      </div>
      <FeedbackWidget
        enabled={feedbackEnabled}
        appVersion={appVersion}
        defaultName={me?.fullName ?? fallbackName}
        defaultEmail={fallbackEmail}
      />
    </div>
  );
}

/**
 * The same nav links the desktop left rail uses, factored out so the
 * mobile drawer and the desktop sidebar render identical entries.
 * Clicking a link inside the drawer fires the optional `onNavigate`
 * callback so the parent can close the drawer.
 */
function NavList({
  orgRole,
  onNavigate,
}: {
  orgRole: AppShellMe['orgRole'] | null;
  /** Same typing as NavLink.onNavigate: explicit `| undefined`
   *  so the desktop call site can omit it without tripping
   *  exactOptionalPropertyTypes. */
  onNavigate?: (() => void) | undefined;
}) {
  // Normalize to the explicit-or-undefined shape NavLink wants
  // so we don't have to repeat the conditional spread at every
  // call site below.
  const cb = onNavigate;
  const t = useT();
  // Build is AI: shown only once the organization has a provider
  // connected, and not while that is still being checked.
  const aiConfigured = useAiConfigured();
  // A guest reaches only what is shared with them.
  if (orgRole === 'guest') {
    return (
      <nav className="mt-4 flex flex-col gap-0.5 text-sm">
        <NavLink href="/shared-with-me" icon={<Share2 className="h-4 w-4" />} onNavigate={cb}>
          {t('sharedWithMe.nav')}
        </NavLink>
      </nav>
    );
  }
  return (
    <nav className="mt-4 flex flex-col gap-0.5 text-sm">
      <NavLink href="/" icon={<LayoutGrid className="h-4 w-4" />} onNavigate={cb}>
        {t('nav.overview')}
      </NavLink>
      <NavLink href="/items" icon={<MapIcon className="h-4 w-4" />} onNavigate={cb}>
        {t('nav.items')}
      </NavLink>
      {aiConfigured ? (
        <NavLink href="/assistant" icon={<Bot className="h-4 w-4" />} onNavigate={cb}>
          <span className="flex min-w-0 flex-col">
            <span>{t('nav.build')}</span>
            <span className="text-xs font-normal text-muted">{t('nav.buildHint')}</span>
          </span>
        </NavLink>
      ) : null}
      <NavLink
        href="/items?folders=open"
        icon={<FolderIcon className="h-4 w-4" />}
        onNavigate={cb}
      >
        {t('nav.folders')}
      </NavLink>
      <NavLink href="/groups" icon={<Users className="h-4 w-4" />} onNavigate={cb}>
        {t('nav.groups')}
      </NavLink>
      {/* This entry used to be omitted, on the reasoning that people
          would reach deployments "through the items list + the Field
          item-type filter". Checked 2026-08-23: there is no such
          filter. `data_collection` is not offered anywhere in the
          items list UI, so the alternative path the old note pointed
          at did not exist and /field was reachable only by typing the
          URL. The same note also assumed "a mobile user who scans a
          deployment QR code", which nothing generated either.
          Both halves are now true instead of assumed: the entry is
          here, and the deployment page renders a QR. */}
      <NavLink
        href="/field"
        icon={<ClipboardList className="h-4 w-4" />}
        onNavigate={cb}
      >
        {t('field.nav')}
      </NavLink>
      <NavLink
        href="/recently-deleted"
        icon={<Trash2 className="h-4 w-4" />}
        onNavigate={cb}
      >
        {t('nav.recentlyDeleted')}
      </NavLink>
      {/* One entry for every admin page. The admin home groups them
          as cards with a search; the sidebar used to list all sixteen. */}
      {orgRole === 'admin' ? <AdminNavLink onNavigate={cb} /> : null}
    </nav>
  );
}

/**
 * The sidebar's single Admin entry, for admins. It opens the admin
 * home, which groups every admin page. While the setup checklist (#147)
 * still has open items it carries their count, the way the old
 * Getting started entry did. It fetches the count client-side after
 * mount rather than widening /users/me: only admins pay for it, once
 * per full page load, and the getting-started page broadcasts
 * `gg:onboarding-changed` after each change so the count updates.
 */
function AdminNavLink({
  onNavigate,
}: {
  onNavigate: (() => void) | undefined;
}) {
  const t = useT();
  const [openCount, setOpenCount] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const res = await fetch('/api/portal/admin/onboarding');
        if (!res.ok) return;
        const body = (await res.json()) as { openCount: number };
        if (!cancelled) setOpenCount(body.openCount);
      } catch {
        /* no count; the nav must never break on a fetch error */
      }
    }
    void load();
    window.addEventListener('gg:onboarding-changed', load);
    return () => {
      cancelled = true;
      window.removeEventListener('gg:onboarding-changed', load);
    };
  }, []);

  return (
    <Link
      href="/admin"
      {...(onNavigate ? { onClick: onNavigate } : {})}
      className="mt-4 flex items-center gap-2 rounded-md px-2 py-2 text-ink-1 transition-colors hover:bg-surface-2"
    >
      <span className="text-muted">
        <Settings className="h-4 w-4" />
      </span>
      {t('nav.admin')}
      {openCount !== null && openCount > 0 ? (
        <span
          className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-accent/15 px-1.5 text-xs font-medium text-accent"
          title={t('adminHome.gettingStartedTitle')}
        >
          {openCount}
        </span>
      ) : null}
    </Link>
  );
}

/**
 * Mobile-only hamburger + slide-in drawer.  Visible below the md
 * breakpoint (where the desktop left rail is hidden).  The drawer
 * is a fixed-position overlay so it can render above the sticky
 * header without fighting it for stacking context.
 *
 * Interactions:
 *   - Click hamburger to open.
 *   - Click backdrop, Esc key, or any link inside the drawer to
 *     close.
 *   - Page navigation also closes the drawer via usePathname change
 *     (handled by an effect below).
 */
function MobileNavTrigger({
  orgRole,
}: {
  orgRole: AppShellMe['orgRole'] | null;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const pathname = usePathname();

  // Close on route change. Navigating from inside the drawer fires
  // onNavigate to set open=false, but a route change initiated
  // elsewhere (back button, deep link) should also dismiss.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  // Sheet portals to document.body (escapes the header's
  // backdrop-filter containing block) and owns Escape + scroll lock.
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={t('shell.openNavigation')}
        className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-ink-1 hover:bg-surface-2 md:hidden"
      >
        <MenuIcon className="h-5 w-5" />
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="left"
          size="sm"
          className="gap-0 overflow-y-auto px-3 py-4 md:hidden"
          srTitle={t('shell.navigation')}
        >
          <div className="flex items-center px-2 py-2 pr-10">
            <Link
              href="/"
              onClick={() => setOpen(false)}
              className="flex items-center gap-2"
            >
              <BrandWordmark markSize={26} />
            </Link>
          </div>
          <NavList orgRole={orgRole} onNavigate={() => setOpen(false)} />
        </SheetContent>
      </Sheet>
    </>
  );
}

function NavLink({
  href,
  icon,
  children,
  onNavigate,
}: {
  href: string;
  icon: ReactNode;
  children: ReactNode;
  /** Called on click before navigation; used by the mobile drawer
   *  to close itself when the user taps a link.  Typed with explicit
   *  `| undefined` because the consuming Link rejects an undefined
   *  onClick prop under exactOptionalPropertyTypes. */
  onNavigate: (() => void) | undefined;
}) {
  return (
    <Link
      href={href}
      {...(onNavigate ? { onClick: onNavigate } : {})}
      className="flex items-center gap-2 rounded-md px-2 py-2 text-ink-1 transition-colors hover:bg-surface-2"
    >
      <span className="text-muted">{icon}</span>
      {children}
    </Link>
  );
}
