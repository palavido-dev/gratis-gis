// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { Smartphone } from 'lucide-react';
import { useT } from '@/lib/i18n/locale-context';
import { collectionAppLink } from '@/lib/field-app-link';

/**
 * The page a collection QR code or link lands on. It shows nothing about
 * the collection (no title, no owner): the apps and the sign-in decide
 * what the person may see, so this page leaks nothing. The portal address
 * is read in the browser, the one place that knows the address the person
 * actually used.
 */
export function OpenInApp({ collectionId }: { collectionId: string }) {
  const t = useT();
  const [appLink, setAppLink] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    setAppLink(collectionAppLink(window.location.origin, collectionId));
    setChecked(true);
  }, [collectionId]);

  if (!checked) return null;

  return (
    <div className="mx-auto flex min-h-[70vh] w-full max-w-md flex-col justify-center gap-4 px-6 py-10 text-center">
      <Smartphone className="mx-auto h-10 w-10 text-accent" strokeWidth={1.5} />
      <h1 className="text-2xl font-bold tracking-tight text-ink-0">{t('openInApp.title')}</h1>
      {appLink ? (
        <>
          <p className="text-sm text-muted">{t('openInApp.intro')}</p>
          <a
            href={appLink}
            className="inline-flex h-11 items-center justify-center rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground hover:opacity-90"
          >
            {t('openInApp.open')}
          </a>
          <p className="text-xs text-muted">{t('openInApp.noApp')}</p>
        </>
      ) : (
        <p className="text-sm text-muted">{t('openInApp.httpsOnly')}</p>
      )}
      <a
        href={`/items/${collectionId}/field`}
        className="text-sm font-medium text-accent underline underline-offset-2"
      >
        {t('openInApp.browser')}
      </a>
    </div>
  );
}
