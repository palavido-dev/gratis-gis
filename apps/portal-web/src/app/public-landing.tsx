// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from '@/lib/i18n';
import type { SupportedLocale } from '@/lib/i18n/locales';
import { getServerLocale } from '@/lib/i18n/server';
import Link from 'next/link';
import {
  ArrowRight,
  Bell,
  Brush,
  Database,
  Globe,
  Info,
  LogIn,
  MessageCircle,
  MessageSquarePlus,
  Monitor,
  RefreshCw,
  Smartphone,
  Sparkles,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { BrandMark } from '@/components/brand-mark';
import { WhatsNewEntryList } from '@/components/whats-new-list';
import { GG_VERSION, versionReleaseUrl } from '@/lib/version';
import type { ItemType } from '@gratis-gis/shared-types';
import {
  getItemHref,
  getItemTypeIcon,
  getItemTypeLabel,
  getItemTypeTileClasses,
  hasRuntime,
} from '@/lib/item-type-icon';
import { portalUrl } from '@/lib/portal-url';
import { serializeJsonLd } from '@/lib/json-ld';
import { cssUrl } from '@/lib/css-url';
import { showPublicTestingBanner } from '@/lib/seo';

function GithubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="currentColor">
      <path d="M12 .5C5.65.5.5 5.65.5 12 .5 16.84 3.44 20.95 7.62 22.46c.56.1.76-.24.76-.54 0-.27-.01-1.16-.02-2.1-3.1.67-3.75-1.32-3.75-1.32-.5-1.28-1.23-1.62-1.23-1.62-1.01-.69.08-.68.08-.68 1.12.08 1.71 1.15 1.71 1.15.99 1.7 2.6 1.21 3.23.92.1-.72.39-1.21.7-1.49-2.47-.28-5.07-1.24-5.07-5.5 0-1.22.43-2.21 1.15-2.99-.12-.28-.5-1.42.11-2.96 0 0 .93-.3 3.06 1.14a10.6 10.6 0 0 1 5.58 0c2.13-1.44 3.06-1.14 3.06-1.14.61 1.54.23 2.68.11 2.96.72.78 1.15 1.77 1.15 2.99 0 4.27-2.6 5.22-5.08 5.49.4.34.75 1.02.75 2.06 0 1.49-.01 2.69-.01 3.06 0 .3.2.65.77.54A11.52 11.52 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z" />
    </svg>
  );
}
import type { WhatsNewEntry } from '@/lib/whats-new';

/**
 * Public landing page for unauthenticated visitors. Renders outside
 * the main app-shell (see AppShell's no-session branch) so there is
 * no sidebar, no "Recently deleted", no nav hinting at content the
 * visitor can't see. The admin controls what this page looks like
 * through five knobs on the Organization row:
 *
 *   1. landingTitle        - falls back to org.name
 *   2. landingSubtitle     - optional
 *   3. landingHeroImageUrl - optional; hero band is a muted fill when unset
 *   4. landingShowPublicItems - toggle the content grid off for a clean
 *      logo + sign-in page (some orgs want this)
 *   5. landingFeaturedItemIds - ordered list shown first in the grid;
 *      empty falls back to all public items newest-first
 *
 * Data comes from GET /api/portal/public/landing which proxies to
 * the portal-api's unauthenticated /public/landing endpoint.
 */
interface LandingData {
  org: {
    slug: string;
    name: string;
    title: string;
    subtitle: string | null;
    heroImageUrl: string | null;
    showPublicItems: boolean;
  };
  items: Array<{
    id: string;
    title: string;
    description: string | null;
    type: ItemType;
    thumbnailUrl: string | null;
    updatedAt: string;
    tags: string[];
    /** Open-data license URL.  Surfaced in the landing's Dataset
     *  JSON-LD so Google Rich Results / data.gov-style aggregators
     *  see a license string on every dataset.  Null when the
     *  author didn't pick one; the JSON-LD omits the field
     *  entirely in that case. */
    license?: string | null;
    // Item data payload (added by the public/landing API). Only
    // used by getItemHref / hasRuntime to route templated web_apps
    // to their runtime URL; otherwise unread by the landing.
    data?: unknown;
  }>;
}

interface Props {
  data: LandingData;
  /**
   * #255: when true, render the open-source project section even
   * if NEXT_PUBLIC_PROJECT_LANDING isn't set. Used by the page-
   * level ?preview=project override so an admin can layout-check
   * the public alpha view without flipping the env flag.
   */
  forceProjectSection?: boolean;
  /**
   * #274: render an "Open my items" CTA instead of "Sign in" when
   * the visitor already has a session. Lets the / route be
   * consistently public-facing for everyone (including authenticated
   * users hitting the apex domain) while still giving signed-in
   * folks a clear path back into their workspace. Authenticated
   * users still see all the public marketing/items copy -- they
   * just don't get prompted to sign in again.
   */
  isAuthenticated?: boolean;
  /**
   * Session cookie present but its Keycloak tokens are dead (#195).
   * AppShellChrome renders bare for a stale session, so the public
   * TopBar has to show again (or the page has no header and no Sign
   * in), and the hero CTA has to say Sign in: "Open my items" leads
   * to an items page the API will answer as anonymous.
   */
  sessionStale?: boolean;
  /**
   * Recent user-visible updates parsed from
   * docs/changelog/user-visible.md.  Empty or omitted to suppress
   * the "What's new" card (e.g. on first deploy before any entries
   * exist).
   */
  whatsNew?: WhatsNewEntry[];
}

export async function PublicLanding({
  data,
  forceProjectSection,
  isAuthenticated,
  sessionStale,
  whatsNew,
}: Props) {
  const locale = await getServerLocale();
  const { org, items: rawItems } = data;
  // Filter to items that actually have an anonymous-accessible
  // surface so a visitor never gets bounced to Keycloak from the
  // landing page. Maps, raw data layers, basemaps etc. don't have
  // an anonymous detail page yet (#76); promoting them on the
  // landing creates a "click here for public content, oh wait
  // please sign in" trap that real testers have hit and called out.
  // Until #76 ships anon detail surfaces for those item types, hide
  // them rather than advertising a broken click path. The item is
  // still publicly accessible via the API for anyone who already
  // has the id; this filter is a UX-on-the-landing decision, not a
  // sharing decision.
  const items = rawItems.filter((it) =>
    hasRuntime(it as Parameters<typeof hasRuntime>[0]),
  );
  const usableSession = isAuthenticated && !sessionStale;
  const ctaHref = usableSession ? '/items' : '/signin?callbackUrl=%2Fitems';
  const ctaLabel = usableSession
    ? t('landing.openMyItems', undefined, locale)
    : t('nav.signIn', undefined, locale);

  const Content = usableSession ? 'div' : 'main';
  return (
    <div className="flex min-h-screen flex-col">
      {!usableSession ? (
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-accent focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-accent-foreground focus:shadow-raised focus:outline-hidden focus:ring-2 focus:ring-accent focus:ring-offset-2 focus:ring-offset-surface-0"
        >
          {t('landing.skipToMain', undefined, locale)}
        </a>
      ) : null}
      {/* #274: TopBar duplicates the org wordmark + an auth CTA.
          For authenticated visitors the AppShell's left rail and
          top bar already cover both, so showing the public TopBar
          here renders a redundant "Sign in" button next to the
          shell's signed-in badge. Hide it only for a usable
          session: the shell steps aside for a stale one, and then
          this is the only surface for the org name + sign-in entry. */}
      {!usableSession ? <TopBar orgName={org.name} locale={locale} /> : null}

      {/* #141: public-testing banner. Rendered when the deploy is
          in public-testing mode (NEXT_PUBLIC_PUBLIC_TESTING=1) so
          visitors see test credentials + the daily-reset window
          before anything else. Honest about the state of the
          instance: nothing they do persists past the next reset.
          Not shown once signed in: the test accounts are for people
          who have not signed in yet. */}
      {showPublicTestingBanner(
        process.env.NEXT_PUBLIC_PUBLIC_TESTING === '1',
        !!usableSession,
      ) ? (
        <TestingBanner locale={locale} />
      ) : null}

      {/* Schema.org JSON-LD so search engines / open-data
          aggregators can index this page's public items. Server
          rendered (this is a server component) so the structured
          data is in the initial HTML response. See #66. */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          // serializeJsonLd escapes < > & and the line separators.
          // nosemgrep: typescript.react.security.audit.react-dangerouslysetinnerhtml.react-dangerouslysetinnerhtml
          __html: serializeJsonLd(buildLandingJsonLd(data, items)),
        }}
      />

      <Content
        id={!usableSession ? 'main-content' : undefined}
        tabIndex={!usableSession ? -1 : undefined}
        className="flex flex-1 flex-col focus:outline-hidden"
      >
      <Hero
        title={org.title}
        subtitle={org.subtitle}
        heroImageUrl={org.heroImageUrl}
      />

      {/* The public items sit directly under the hero, ahead of
          the marketing copy and the changelog.
          
          They were last on the page, below both, which meant a
          visitor had to scroll past everything we say about
          ourselves to reach the only things that prove any of it.
          Working apps someone can click are the most persuasive
          content here and they were the least likely to be seen. */}
      {org.showPublicItems ? (
        <section className="mx-auto w-full max-w-6xl flex-1 px-6 py-12">
          <div className="mb-6">
            <h2 className="text-xl font-semibold tracking-tight text-ink-0">
              {t('landing.publicItemsTitle', undefined, locale)}
            </h2>
            <p className="mt-1 text-sm text-muted">
              {t('landing.publicItemsIntro', { org: org.name }, locale)}
            </p>
          </div>

          {items.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border bg-surface-1 p-10 text-center">
              <p className="text-sm text-muted">
                {usableSession
                  ? t('landingSignedIn.publicItemsEmpty', undefined, locale)
                  : t('landing.publicItemsEmpty', undefined, locale)}
              </p>
              <Link
                href={ctaHref}
                className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-1"
              >
                <LogIn className="h-4 w-4" aria-hidden="true" />
                {ctaLabel}
              </Link>
            </div>
          ) : (
            /* Track-sized and centred rather than a fixed 2/3/4
               column grid.

               A fixed grid only looks right when the item count fills
               the last row. A curated landing page usually shows two
               or three things, and those sat hard left in a four-wide
               grid with a third of the page empty beside them.

               `auto-fit` collapses the tracks that have nothing in
               them, so the number of columns follows the number of
               items AND the width available, and `justify-center`
               centres whatever is left. The track max keeps a card the
               same size whether there are two of them or twelve, which
               is the other half of the problem: two cards stretched to
               half the page each would be balanced and still wrong.
               The `min(100%,...)` floor stops a narrow phone
               overflowing. */
            <ul className="grid justify-center gap-4 grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),17.5rem))]">
              {items.map((item) => (
                <ItemCard key={item.id} item={item} locale={locale} />
              ))}
            </ul>
          )}
        </section>
      ) : (
        // Logo-only mode: no grid, just a centered sign-in block so
        // the page has something the user can actually do.
        <section className="mx-auto w-full max-w-6xl flex-1 px-6 py-8">
          <Link
            href={ctaHref}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground hover:opacity-90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-0"
          >
            <LogIn className="h-5 w-5" aria-hidden="true" />
            {ctaLabel}
          </Link>
        </section>
      )}

      {/* #255: open-source project section. Renders when the
          deployment opts in via NEXT_PUBLIC_PROJECT_LANDING=1, OR
          when the parent forces it via the forceProjectSection
          prop (?preview=project URL override). Per-tenant
          deployments leave both off so their landing reads as a
          tenant page (datasets + sign-in), not a "what is GratisGIS"
          marketing page. The canonical gratisgis.org deployment
          flips the flag on for the public alpha. */}
      {process.env.NEXT_PUBLIC_PROJECT_LANDING === '1' ||
      forceProjectSection ? (
        <ProjectAboutSection locale={locale} />
      ) : null}

      {whatsNew && whatsNew.length > 0 ? (
        <WhatsNewSection entries={whatsNew} locale={locale} />
      ) : null}
      </Content>

      {/* The footer opens HERE, after the content sections.
          It carries `text-center`, and for one release its opening
          tag sat above them instead, so every paragraph on the
          landing page inherited centred body text. Keep the sections
          outside it. */}
      <footer className="border-t border-border bg-surface-1 py-6 text-center text-xs text-muted">
        {/* Bare version string on purpose (locale-neutral, stays out
            of the i18n catalogs). Release builds link to their notes;
            between-releases builds render as plain text. */}
        {versionReleaseUrl() ? (
          <a
            href={versionReleaseUrl()!}
            target="_blank"
            rel="noreferrer"
            className="rounded-sm underline hover:text-ink-0 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-1"
          >
            GratisGIS {GG_VERSION}
            <span className="sr-only">
              {' '}
              {t('landing.opensInNewTab', undefined, locale)}
            </span>
          </a>
        ) : (
          <span>GratisGIS {GG_VERSION}</span>
        )}{' '}
        &middot;{' '}
        <Link
          href="/credits"
          className="rounded-sm underline hover:text-ink-0 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-1"
        >
          {t('landing.builtOn', undefined, locale)}
        </Link>
      </footer>
    </div>
  );
}

/**
 * "What's new" card on the landing page.  Driven by entries parsed
 * from content/changelog/user-visible.md at server-render time.  The
 * source is plain-English on purpose -- if an entry reads like a
 * release note ("Refactored the SymbolService") it doesn't belong
 * here.  Cap stays compact (page.tsx loads five); the jump-out goes
 * to `/whats-new` for the full history, grouped by release.
 */
function WhatsNewSection({
  entries,
  locale,
}: {
  entries: WhatsNewEntry[];
  locale: SupportedLocale;
}) {
  return (
    <section className="mx-auto w-full max-w-6xl px-6 pt-10">
      <div className="rounded-lg border border-border bg-surface-1 p-6 shadow-card">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-accent" aria-hidden="true" />
            <h2 className="text-base font-semibold tracking-tight text-ink-0">
              {t('landing.whatsNew', undefined, locale)}
            </h2>
          </div>
          <Link
            href="/whats-new"
            className="inline-flex items-center gap-1 rounded-sm text-sm font-medium text-accent hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-1"
          >
            {t('landing.whatsNewViewAll', undefined, locale)}
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>
        <WhatsNewEntryList entries={entries} locale={locale} />
      </div>
    </section>
  );
}

/**
 * #255: open-source project marketing section. Sits below the
 * Hero on canonical gratisgis.org-style deployments (gated by
 * NEXT_PUBLIC_PROJECT_LANDING=1) so visitors who hit the apex
 * domain see "what is GratisGIS" before "what's in this tenant".
 *
 * Three columns of value props and a row of CTAs (GitHub repo, the
 * feedback form, the docs).
 *
 * This used to describe a feedback affordance that pre-filled a
 * GitHub issue, on the reasoning that GitHub could do the auth and
 * the routing for free. That trade turned out to be the wrong one:
 * the people whose feedback is most worth having on a public demo
 * are the ones who do not have a GitHub account and are not going to
 * make one to tell you a layer did not draw. The in-portal form is
 * the primary route now, and the issue link is the escape hatch for
 * people who prefer it.
 */
function ProjectAboutSection({ locale }: { locale: SupportedLocale }) {
  // GitHub coordinates. Pulled from env so a fork can swap them
  // without code changes, with sensible defaults to the upstream
  // repo for the canonical deployment.
  const repo =
    process.env.NEXT_PUBLIC_GITHUB_REPO ?? 'palavido-dev/gratis-gis';
  const repoUrl = `https://github.com/${repo}`;

  return (
    <section className="border-b border-border bg-surface-0 px-6 py-12">
      <div className="mx-auto w-full max-w-5xl">
        <div className="mb-8 max-w-3xl">
          <p className="text-xs font-semibold uppercase tracking-wide text-accent">
            {t('landing.projectEyebrow', undefined, locale)}
          </p>
          <h2 className="mt-1 text-2xl font-semibold tracking-tight text-ink-0 sm:text-3xl">
            {t('landing.projectHeadline', undefined, locale)}
          </h2>
          <p className="mt-2 text-sm text-muted sm:text-base">
            {t('landing.projectBody1', undefined, locale)}
          </p>
          <p className="mt-2 text-sm text-muted sm:text-base">
            {t('landing.projectBody2', undefined, locale)}
          </p>
        </div>

        <ul className="mb-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
          <FeatureTile
            icon={Database}
            title={t('landing.featureSelfHostedTitle', undefined, locale)}
            body={t('landing.featureSelfHostedBody', undefined, locale)}
          />
          <FeatureTile
            icon={Monitor}
            title={t('landing.featureQgisTitle', undefined, locale)}
            body={t('landing.featureQgisBody', undefined, locale)}
          />
          <FeatureTile
            icon={Smartphone}
            title={t('landing.featureFieldPwaTitle', undefined, locale)}
            body={t('landing.featureFieldPwaBody', undefined, locale)}
          />
          <FeatureTile
            icon={Globe}
            title={t('landing.featureInteropTitle', undefined, locale)}
            body={t('landing.featureInteropBody', undefined, locale)}
          />
        </ul>

        {/* #255: section that follows the four positioning tiles
            above with concrete operational features the portal ships
            with by default (housekeeping, sync, notifications, share
            granularity). Originally framed as "problems we set out to
            fix on commercial portals"; #143 reframed away from the
            counter-positioning so the section now reads as "this is
            what GratisGIS gives you out of the box." */}
        <div className="mb-10 max-w-3xl">
          <h3 className="text-xl font-semibold tracking-tight text-ink-0 sm:text-2xl">
            {t('landing.opsHeadline', undefined, locale)}
          </h3>
        </div>
        <ul className="mb-12 grid gap-6 sm:grid-cols-2">
          <FeatureTile
            icon={Brush}
            title={t('landing.featureHousekeepingTitle', undefined, locale)}
            body={t('landing.featureHousekeepingBody', undefined, locale)}
            headingLevel="h4"
          />
          <FeatureTile
            icon={RefreshCw}
            title={t('landing.featureSyncTitle', undefined, locale)}
            body={t('landing.featureSyncBody', undefined, locale)}
            headingLevel="h4"
          />
          <FeatureTile
            icon={Bell}
            title={t('landing.featureEmailTitle', undefined, locale)}
            body={t('landing.featureEmailBody', undefined, locale)}
            headingLevel="h4"
          />
          <FeatureTile
            icon={Users}
            title={t('landing.featureSharingTitle', undefined, locale)}
            body={t('landing.featureSharingBody', undefined, locale)}
            headingLevel="h4"
          />
        </ul>

        <div className="flex flex-wrap items-center gap-3">
          <a
            href={repoUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-10 items-center gap-2 rounded-md border border-border bg-surface-1 px-4 text-sm font-medium text-ink-1 hover:bg-surface-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-0"
          >
            <GithubMark className="h-4 w-4" />
            {t('landing.ctaGithub', undefined, locale)}
            <span className="sr-only">
              {' '}
              {t('landing.opensInNewTab', undefined, locale)}
            </span>
          </a>
          {/* #146: Send feedback goes to the in-portal /feedback
              form rather than GitHub Issues. The whole point of
              the form is that a tester without a GitHub account
              can still leave a note. The form's "Prefer GitHub?"
              section links out to Issues + Discussions for users
              who want the richer surface. */}
          <Link
            href="/feedback"
            className="inline-flex h-10 items-center gap-2 rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-0"
          >
            <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />
            {t('landing.ctaFeedback', undefined, locale)}
          </Link>
          {/* #141: Discussions link for longer-form conversations
              that aren't bug reports. Requires a GitHub account
              (anonymous Discussions doesn't exist), so the
              in-portal feedback form sits in the primary slot. */}
          <a
            href={`${repoUrl}/discussions`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-10 items-center gap-2 rounded-md border border-border bg-surface-1 px-4 text-sm font-medium text-ink-1 hover:bg-surface-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-0"
          >
            <MessageCircle className="h-4 w-4" aria-hidden="true" />
            {t('landing.ctaDiscussions', undefined, locale)}
            <span className="sr-only">
              {' '}
              {t('landing.opensInNewTab', undefined, locale)}
            </span>
          </a>
          <span className="text-xs text-muted sm:ml-2">
            {t('landing.ctaHint', undefined, locale)}
          </span>
        </div>
      </div>
    </section>
  );
}

/**
 * #141: Public-testing-mode banner. Rendered at the very top of the
 * landing page (above the Hero) when the deploy sets
 * NEXT_PUBLIC_PUBLIC_TESTING=1.
 *
 * One line: this is a sandbox that resets daily, and where to find
 * the test accounts. The accounts themselves, with a button that
 * fills the form, live on the sign-in page (the portal-demo Keycloak
 * theme), which is where people need them. The old three-paragraph
 * banner repeated them here and pushed the page content below the
 * fold on a phone.
 */
function TestingBanner({ locale }: { locale: SupportedLocale }) {
  return (
    <div className="border-b border-warn/40 bg-warn/10 px-6 py-2 text-sm">
      <div className="mx-auto flex w-full max-w-5xl items-center gap-2 text-warn">
        <Info className="h-4 w-4 shrink-0" aria-hidden="true" />
        <p>
          {t('landing.testingNotice', undefined, locale)}{' '}
          <Link
            href="/signin?callbackUrl=%2Fitems"
            className="rounded-sm font-medium underline underline-offset-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-surface-0"
          >
            {t('landing.testingSignInLink', undefined, locale)}
          </Link>
        </p>
      </div>
    </div>
  );
}

function FeatureTile({
  icon: Icon,
  title,
  body,
  headingLevel = 'h3',
}: {
  icon: LucideIcon;
  title: string;
  body: string;
  headingLevel?: 'h3' | 'h4';
}) {
  const Heading = headingLevel;
  return (
    <li className="flex flex-col gap-2">
      <span className="flex h-9 w-9 items-center justify-center rounded-md bg-accent/10 text-accent">
        <Icon className="h-5 w-5" aria-hidden="true" />
      </span>
      <Heading className="text-sm font-semibold text-ink-0">{title}</Heading>
      <p className="text-sm text-muted">{body}</p>
    </li>
  );
}

function TopBar({
  orgName,
  locale,
}: {
  orgName: string;
  locale: SupportedLocale;
}) {
  // Same safe-area treatment as the AppShell top bar: viewport-fit=
  // cover (set in the root layout) puts the page under the iOS
  // status bar / dynamic island, so without an explicit inset the
  // GratisGIS wordmark and the Sign-in button render behind the
  // OS chrome on iPhones.
  return (
    <header className="flex items-center justify-between border-b border-border bg-surface-1 px-6 pt-[env(safe-area-inset-top)] h-[calc(3.5rem+env(safe-area-inset-top))]">
      <div className="flex items-center gap-2">
        <BrandMark size={26} />
        <span className="text-base font-semibold tracking-tight">
          {orgName}
        </span>
      </div>
      <Link
        href="/signin?callbackUrl=%2Fitems"
        className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground hover:opacity-90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-1"
      >
        <LogIn className="h-4 w-4" aria-hidden="true" />
        {t('nav.signIn', undefined, locale)}
      </Link>
    </header>
  );
}

function Hero({
  title,
  subtitle,
  heroImageUrl,
}: {
  title: string;
  subtitle: string | null;
  heroImageUrl: string | null;
}) {
  // A title block, not a poster. The default (no hero image) sits
  // flush with the page sheet so the chrome does not compete with
  // whatever maps are shared underneath. A configured image keeps
  // the overlay so the title stays readable.
  if (!heroImageUrl) {
    return (
      <section className="border-b border-border bg-surface-0 px-6 py-10 sm:py-14">
        <div className="mx-auto w-full max-w-6xl">
          <h1 className="max-w-3xl text-3xl font-semibold tracking-tight text-ink-0 sm:text-4xl">
            {title}
          </h1>
          {subtitle ? (
            <p className="mt-3 max-w-2xl text-base leading-relaxed text-muted">
              {subtitle}
            </p>
          ) : null}
        </div>
      </section>
    );
  }
  return (
    <section
      className="relative flex min-h-[220px] items-end bg-surface-2 bg-cover bg-center px-6 py-10"
      style={{ backgroundImage: cssUrl(heroImageUrl) }}
    >
      <div className="absolute inset-0 bg-black/45" aria-hidden="true" />
      <div className="relative z-1 mx-auto w-full max-w-6xl">
        <h1 className="max-w-3xl text-3xl font-semibold tracking-tight text-white sm:text-4xl">
          {title}
        </h1>
        {subtitle ? (
          <p className="mt-3 max-w-2xl text-base text-white/90">{subtitle}</p>
        ) : null}
      </div>
    </section>
  );
}

function ItemCard({
  item,
  locale,
}: {
  item: LandingData['items'][number];
  locale: SupportedLocale;
}) {
  const Icon: LucideIcon = getItemTypeIcon(item.type);
  const tile = getItemTypeTileClasses(item.type);
  const opensInNewTab = hasRuntime(item);
  return (
    <li>
      <Link
        href={getItemHref(item)}
        // Open runnable items (viewer web_apps today, data_collection /
        // editor once their anonymous surfaces ship) in a new tab so
        // the landing page stays available for the visitor to keep
        // browsing. Non-runnable items currently still navigate
        // same-tab to /items/:id which redirects to sign-in -- those
        // shouldn't be on the landing yet (no public detail page),
        // and the parent grid filters them out.
        {...(opensInNewTab
          ? { target: '_blank', rel: 'noopener noreferrer' }
          : {})}
        className="flex h-full flex-col overflow-hidden rounded-lg border border-border bg-surface-1 shadow-card transition-colors hover:border-accent/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-0"
      >
        {item.thumbnailUrl ? (
          // Hosted thumbnail path: MinIO-backed, origin-safe.
          // 3:2 aspect matches the designer-baked SVG viewBox + the
          // shared ItemCard in packages/ui so the title band at the
          // bottom of a baked thumbnail isn't cropped off when the
          // card narrows. Previously this used `h-32 w-full
          // object-cover`, which forced a 128px height and cropped
          // the bottom of the image (where the title band sits) on
          // anything wider than ~190px.
          <div className="aspect-3/2 w-full overflow-hidden">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={item.thumbnailUrl}
              alt=""
              className="h-full w-full object-cover"
            />
          </div>
        ) : (
          <div
            className={`flex aspect-3/2 w-full items-center justify-center ${tile}`}
          >
            <Icon className="h-10 w-10" aria-hidden="true" />
          </div>
        )}
        <div className="flex flex-1 flex-col p-3">
          <p className="text-xs uppercase tracking-wide text-muted">
            {getItemTypeLabel(item.type)}
          </p>
          <h3 className="mt-0.5 truncate text-sm font-semibold text-ink-0">
            {item.title}
          </h3>
          {item.description ? (
            <p className="mt-1 line-clamp-2 text-sm leading-snug text-muted">
              {item.description}
            </p>
          ) : null}
          {opensInNewTab ? (
            <span className="sr-only">
              {t('landing.opensInNewTab', undefined, locale)}
            </span>
          ) : null}
        </div>
      </Link>
    </li>
  );
}

// ---------------------------------------------------------------
// Schema.org JSON-LD for the landing page (#66)
// ---------------------------------------------------------------

/**
 * Build a Schema.org `CollectionPage` whose `mainEntity` is an
 * `ItemList` of every public item rendered on the page. Datasets
 * (data_layer / arcgis_service / wms_service / wfs_service) get
 * `Dataset` typing so open-data aggregators recognise them; other
 * item types fall back to the generic `CreativeWork`. Output is a
 * single JSON-LD blob the page injects via a server-rendered
 * <script type="application/ld+json"> tag.
 *
 * Built from the same filtered list the grid shows, with the same
 * link each card uses (getItemHref). Items without an anonymous
 * runtime are left out: their /items/<id> detail page sends a
 * visitor to sign in, so advertising it describes content that is
 * not on this page. Once the public detail surface lands (#76) they
 * can come back, one Dataset per page.
 */
function buildLandingJsonLd(
  data: LandingData,
  items: LandingData['items'],
): Record<string, unknown> {
  const dataLayerLike = new Set<ItemType>([
    'data_layer',
    'arcgis_service',
    'wms_service',
    'wfs_service',
  ]);
  // Google Rich Results requires Dataset descriptions in the 50-5000
  // character range.  Short author descriptions ("Statewide parcel
  // data") fail validation as "Invalid string length" and disqualify
  // the whole Dataset entry from rich-result eligibility. Pad with a
  // synthesized tail that adds publisher context so the result is
  // still meaningful, not just keyword stuffing.
  const padDatasetDescription = (raw: string | null, title: string): string => {
    const base = (raw && raw.trim().length > 0 ? raw.trim() : title).trim();
    if (base.length >= 50) return base;
    const tail = ` Published by ${data.org.name} on the GratisGIS open-source geospatial portal.`;
    return (base + tail).slice(0, 5000);
  };
  const publisher = {
    '@type': 'Organization',
    name: data.org.name,
    url: portalUrl('/'),
  } as const;

  const elements = items.map((item, index) => {
    const isDataset = dataLayerLike.has(item.type);
    const itemAbsoluteUrl = portalUrl(
      getItemHref(item as Parameters<typeof getItemHref>[0]),
    );
    const node: Record<string, unknown> = {
      '@type': isDataset ? 'Dataset' : 'CreativeWork',
      name: item.title,
      // Absolute URL so the JSON-LD is portable across hostnames
      // (canonical preview, self-host deployments) and unambiguous
      // for Rich Results validation.
      url: itemAbsoluteUrl,
      dateModified: item.updatedAt,
    };
    // Dataset: spell out description (padded if too short), creator,
    // publisher, and license to satisfy Google's Dataset rich-result
    // spec.  CreativeWork: just attach description / image if present;
    // Google doesn't validate those nodes the same way.
    if (isDataset) {
      node.description = padDatasetDescription(item.description, item.title);
      // Creator + publisher are both required-recommended fields on
      // Dataset.  We don't track per-item authorship publicly today,
      // so the publishing org plays both roles.  When per-item owner
      // metadata becomes public-safe, swap creator to the owner.
      node.creator = publisher;
      node.publisher = publisher;
      if (item.license && item.license.trim().length > 0) {
        node.license = item.license.trim();
      }
    } else if (item.description) {
      node.description = item.description;
    }
    if (item.tags.length > 0) node.keywords = item.tags;
    if (item.thumbnailUrl) node.image = item.thumbnailUrl;
    return {
      '@type': 'ListItem',
      position: index + 1,
      item: node,
    };
  });

  return {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: data.org.title,
    ...(data.org.subtitle ? { description: data.org.subtitle } : {}),
    publisher,
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: items.length,
      itemListElement: elements,
    },
  };
}
