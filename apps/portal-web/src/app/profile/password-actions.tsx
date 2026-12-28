// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { signIn } from 'next-auth/react';
import { useLocale, useT } from '@/lib/i18n/locale-context';

/**
 * Change password and authenticator app, for people who sign in with a
 * portal password. Both start Keycloak's own page for that action and
 * come back here. People who sign in through a provider manage these
 * with the provider, so the page does not show this to them.
 */
export function PasswordActions() {
  const t = useT();
  const locale = useLocale();
  const start = (action: 'UPDATE_PASSWORD' | 'CONFIGURE_TOTP') => {
    void signIn('keycloak', { callbackUrl: '/profile' }, { kc_action: action, ui_locales: locale });
  };
  const button =
    'inline-flex h-9 items-center rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 shadow-card hover:bg-surface-2';
  return (
    <section className="mt-8 space-y-3 rounded-lg border border-border bg-surface-1 p-4 shadow-card">
      <p className="text-xs font-medium uppercase tracking-wide text-muted">{t('profile.passwordSection')}</p>
      <p className="text-sm text-ink-1">{t('profile.passwordHelp')}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} onClick={() => start('UPDATE_PASSWORD')}>
          {t('profile.changePassword')}
        </button>
        <button type="button" className={button} onClick={() => start('CONFIGURE_TOTP')}>
          {t('profile.setUpAuthenticator')}
        </button>
      </div>
    </section>
  );
}
