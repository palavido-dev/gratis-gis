// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * Admin getting-started checklist (#147 Phase 3). The server page
 * fetches the initial status; every mutation returns the fresh
 * status so this component never guesses. Derived items (email,
 * team, first map) tick themselves when the underlying setup
 * actually happens; the one manual item (the admin guide) is
 * completed by taking its action. Any open item can be hidden
 * forever, and hidden items stay listed at the bottom with a
 * Restore so "forever" is reversible.
 *
 * After every change we broadcast `gg:onboarding-changed` so the
 * sidebar badge (GettingStartedNavLink in app-shell-chrome)
 * refetches without a page reload.
 */
import { useRouter } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import {
  BookOpen,
  CheckCircle2,
  Circle,
  Loader2,
  Mail,
  Map as MapIcon,
  RotateCcw,
  ShieldCheck,
  UserPlus,
} from 'lucide-react';

import { toast } from '@/lib/toast';
import type { Translator } from '@/lib/i18n';
import { useT } from '@/lib/i18n/locale-context';

export interface OnboardingItem {
  key: 'configure-email' | 'invite-team' | 'second-admin' | 'first-map' | 'admin-docs';
  kind: 'derived' | 'manual';
  done: boolean;
  dismissed: boolean;
  detail: Record<string, number | boolean>;
}

export interface OnboardingStatus {
  items: OnboardingItem[];
  openCount: number;
}

export const ONBOARDING_CHANGED_EVENT = 'gg:onboarding-changed';

interface RowMeta {
  icon: ReactNode;
  title: string;
  description: (item: OnboardingItem) => string;
  actionLabel: string;
  /** Where the action goes. The admin-docs row also completes
   *  itself on the way out (see onAction below). */
  href: string;
}

function buildRowMeta(
  t: Translator,
  noSampleData: boolean,
): Record<OnboardingItem['key'], RowMeta> {
  return {
    'configure-email': {
      icon: <Mail className="h-4 w-4" />,
      title: t('gettingStarted.emailTitle'),
      description: () => t('gettingStarted.emailDesc'),
      actionLabel: t('gettingStarted.emailAction'),
      href: '/admin/notifications',
    },
    'second-admin': {
      icon: <ShieldCheck className="h-4 w-4" />,
      title: t('gettingStarted.secondAdminTitle'),
      description: (item) => {
        const n =
          typeof item.detail.enabledAdminCount === 'number'
            ? item.detail.enabledAdminCount
            : 0;
        return t('gettingStarted.secondAdminDesc', { count: n });
      },
      actionLabel: t('gettingStarted.secondAdminAction'),
      href: '/admin/users',
    },
    'invite-team': {
      icon: <UserPlus className="h-4 w-4" />,
      title: t('gettingStarted.inviteTitle'),
      description: (item) => {
        const n =
          typeof item.detail.memberCount === 'number' ? item.detail.memberCount : 1;
        return n > 1
          ? t('gettingStarted.inviteDescMany', { count: n })
          : t('gettingStarted.inviteDescOne');
      },
      actionLabel: t('gettingStarted.inviteAction'),
      href: '/admin/users',
    },
    'first-map': {
      icon: <MapIcon className="h-4 w-4" />,
      title: t('gettingStarted.mapTitle'),
      description: () =>
        t(noSampleData ? 'gettingStarted.mapDescNoSample' : 'gettingStarted.mapDesc'),
      actionLabel: t('gettingStarted.mapAction'),
      href: '/items',
    },
    'admin-docs': {
      icon: <BookOpen className="h-4 w-4" />,
      title: t('gettingStarted.docsTitle'),
      description: () => t('gettingStarted.docsDesc'),
      actionLabel: t('gettingStarted.docsAction'),
      href: '/help',
    },
  };
}

export function GettingStartedView({
  initialStatus,
  noSampleData = false,
}: {
  initialStatus: OnboardingStatus;
  /** PORTAL_DISABLE_SAMPLE_DATA: do not offer the sample dataset. */
  noSampleData?: boolean;
}) {
  const t = useT();
  const rowMeta = buildRowMeta(t, noSampleData);
  const router = useRouter();
  const [status, setStatus] = useState(initialStatus);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  async function mutate(key: OnboardingItem['key'], verb: 'dismiss' | 'complete' | 'restore') {
    setBusyKey(`${key}:${verb}`);
    try {
      const res = await fetch(`/api/portal/admin/onboarding/${key}/${verb}`, {
        method: 'POST',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setStatus((await res.json()) as OnboardingStatus);
      window.dispatchEvent(new CustomEvent(ONBOARDING_CHANGED_EVENT));
    } catch {
      toast.error(t('gettingStarted.updateFailed'));
    } finally {
      setBusyKey(null);
    }
  }

  /** The guide row completes by being used: mark it read (fire and
   *  wait so the badge is right when the user comes back), then
   *  navigate. Derived rows just navigate. */
  async function onAction(item: OnboardingItem) {
    if (item.kind === 'manual' && !item.done) {
      await mutate(item.key, 'complete');
    }
    router.push(rowMeta[item.key].href);
  }

  const visible = status.items.filter((i) => !i.dismissed);
  const hidden = status.items.filter((i) => i.dismissed);
  const doneCount = status.items.filter((i) => i.done && !i.dismissed).length;
  const allResolved = status.openCount === 0;

  return (
    <div className="flex flex-col gap-4">
      {allResolved ? (
        <div className="rounded-lg border border-success/30 bg-success/5 px-4 py-3 text-sm text-ink-0">
          <p className="font-medium">{t('gettingStarted.allSetTitle')}</p>
          <p className="mt-0.5 text-muted">{t('gettingStarted.allSetBody')}</p>
        </div>
      ) : (
        <p className="text-sm text-muted">
          {t('gettingStarted.progress', {
            done: doneCount,
            total: visible.length,
          })}
        </p>
      )}

      <ul className="flex flex-col gap-3">
        {visible.map((item) => {
          const meta = rowMeta[item.key];
          return (
            <li
              key={item.key}
              className="flex flex-col gap-3 rounded-lg border border-border bg-surface-1 p-4 sm:flex-row sm:items-center"
            >
              <span
                className={
                  item.done
                    ? 'mt-0.5 shrink-0 text-success'
                    : 'mt-0.5 shrink-0 text-muted'
                }
                aria-hidden="true"
              >
                {item.done ? (
                  <CheckCircle2 className="h-5 w-5" />
                ) : (
                  <Circle className="h-5 w-5" />
                )}
              </span>
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-2 text-sm font-medium text-ink-0">
                  <span className="text-accent">{meta.icon}</span>
                  {meta.title}
                  {item.done ? (
                    <span className="rounded-full bg-success/10 px-2 py-0.5 text-2xs font-medium text-success">
                      {t('gettingStarted.done')}
                    </span>
                  ) : null}
                </p>
                <p className="mt-1 text-xs leading-relaxed text-muted">
                  {meta.description(item)}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {!item.done ? (
                  <button
                    type="button"
                    onClick={() => mutate(item.key, 'dismiss')}
                    disabled={busyKey !== null}
                    className="rounded-md px-2 py-1.5 text-xs text-muted transition-colors hover:bg-surface-2 hover:text-ink-1 disabled:opacity-50"
                  >
                    {busyKey === `${item.key}:dismiss` ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      t('gettingStarted.hide')
                    )}
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => void onAction(item)}
                  disabled={busyKey !== null}
                  className="rounded-md border border-border bg-surface-0 px-3 py-1.5 text-xs font-medium text-ink-0 transition-colors hover:border-accent hover:bg-accent/5 disabled:opacity-50"
                >
                  {busyKey === `${item.key}:complete` ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    meta.actionLabel
                  )}
                </button>
              </div>
            </li>
          );
        })}
      </ul>

      {hidden.length > 0 ? (
        <div className="rounded-lg border border-border bg-surface-0 p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-muted">
            {t('gettingStarted.hiddenItems')}
          </p>
          <ul className="mt-2 flex flex-col gap-1.5">
            {hidden.map((item) => (
              <li
                key={item.key}
                className="flex items-center justify-between text-sm text-muted"
              >
                <span>{rowMeta[item.key].title}</span>
                <button
                  type="button"
                  onClick={() => mutate(item.key, 'restore')}
                  disabled={busyKey !== null}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-ink-1 transition-colors hover:bg-surface-2 disabled:opacity-50"
                >
                  {busyKey === `${item.key}:restore` ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <>
                      <RotateCcw className="h-3 w-3" />
                      {t('gettingStarted.restore')}
                    </>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
