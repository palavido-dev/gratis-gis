// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Pure decisions behind the custom app header bar and its page tabs
 * (#855): whether the theme's header tokens are used, where the logo
 * comes from, and the classes each look wears. The React side is
 * `items/[id]/custom/app-header.tsx`.
 */
import { resolveAssetRefSync } from '@gratis-gis/shared-types';
import type { CustomAppData } from '@gratis-gis/shared-types';

/** True when the bar and tabs should wear the theme's header tokens. */
export function isThemedHeader(header: CustomAppData['header']): boolean {
  return header?.themed === true && header.show !== false;
}

/** The logo's image URL, or null when none is set or it cannot resolve. */
export function headerLogoUrl(header: CustomAppData['header']): string | null {
  const url = resolveAssetRefSync(header?.logo?.asset ?? null);
  return url && url.trim() ? url : null;
}

/** Classes for the page tab strip and one tab, in either look. */
export function pageTabClasses(themed: boolean): {
  nav: string;
  tab: (active: boolean) => string;
  underline: string;
} {
  if (themed) {
    return {
      nav: 'flex shrink-0 items-end gap-0 overflow-x-auto border-b border-[hsl(var(--app-header-border))] bg-[hsl(var(--app-header-bg))] px-3',
      tab: (active) =>
        `relative px-3 py-2 text-sm font-medium transition-colors ${
          active
            ? 'text-[hsl(var(--app-header-ink))]'
            : 'text-[hsl(var(--app-header-muted))] hover:text-[hsl(var(--app-header-ink))]'
        }`,
      underline:
        'pointer-events-none absolute -bottom-px left-2 right-2 h-0.5 rounded-full bg-[hsl(var(--app-header-ink))]',
    };
  }
  return {
    nav: 'flex shrink-0 items-end gap-0 overflow-x-auto border-b border-[hsl(var(--app-border))] bg-[hsl(var(--app-surface-1))] px-3',
    tab: (active) =>
      `relative px-3 py-2 text-sm font-medium transition-colors ${
        active
          ? 'text-[hsl(var(--app-ink-0))]'
          : 'text-[hsl(var(--app-muted))] hover:text-[hsl(var(--app-ink-1))]'
      }`,
    underline:
      'pointer-events-none absolute -bottom-px left-2 right-2 h-0.5 rounded-full bg-[hsl(var(--app-ink-0))]',
  };
}
