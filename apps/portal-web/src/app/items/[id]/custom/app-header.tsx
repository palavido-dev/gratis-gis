// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The custom app's own header bar and the classes its page tabs wear
 * (#855). Shared by the runtime and by anything that previews it.
 *
 * Two looks. Plain (the default, and what every app saved before this
 * existed gets) sits on the white card surface. Themed paints the bar
 * and the page tabs with the theme's header tokens, so an org can
 * build a navy or dark brand bar with a logo. The logo and the
 * hide-title switch work in both looks.
 */
import { safeHttpHref } from '@gratis-gis/shared-types';
import { headerLogoUrl, isThemedHeader } from '@/lib/app-header-style';
import type { CustomAppData } from '@gratis-gis/shared-types';

type AppHeader = NonNullable<CustomAppData['header']>;

export function AppHeaderBar({
  header,
  itemTitle,
}: {
  header: AppHeader | undefined;
  itemTitle: string;
}) {
  const themed = isThemedHeader(header);
  const title = header?.title?.trim() || itemTitle;
  const subtitle = header?.subtitle?.trim();
  const logoUrl = headerLogoUrl(header);
  const logoHref = header?.logo?.href ? safeHttpHref(header.logo.href) : null;
  const hideTitle = header?.hideTitle === true;

  const bar = themed
    ? 'border-[hsl(var(--app-header-border))] bg-[hsl(var(--app-header-bg))]'
    : 'border-[hsl(var(--app-border))] bg-[hsl(var(--app-surface-1))]';
  const titleInk = themed
    ? 'text-[hsl(var(--app-header-ink))]'
    : 'text-[hsl(var(--app-ink-0))]';
  const subtitleInk = themed
    ? 'text-[hsl(var(--app-header-muted))]'
    : 'text-[hsl(var(--app-muted))]';

  const img = logoUrl ? (
    // The logo is capped to the bar's height and shrinks with the
    // row on a narrow screen instead of pushing the title off it.
    <img
      src={logoUrl}
      alt={header?.logo?.alt ?? ''}
      className="h-8 max-w-[45%] shrink-0 object-contain object-left sm:h-10"
    />
  ) : null;

  return (
    <header className={`shrink-0 border-b px-4 py-3 ${bar}`}>
      <div className="flex min-w-0 items-center gap-3">
        {img && logoHref ? (
          <a
            href={logoHref}
            aria-label={header?.logo?.alt?.trim() || title}
            className="flex min-w-0 shrink-0 items-center"
          >
            {img}
          </a>
        ) : (
          img
        )}
        <div className="min-w-0 flex-1">
          <h1
            className={
              hideTitle
                ? 'sr-only'
                : `text-balance break-words text-lg font-semibold leading-tight ${titleInk}`
            }
          >
            {title}
          </h1>
          {subtitle ? (
            <p className={`mt-0.5 break-words text-xs leading-snug ${subtitleInk}`}>
              {subtitle}
            </p>
          ) : null}
        </div>
      </div>
    </header>
  );
}
