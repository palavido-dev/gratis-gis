// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { useT } from '@/lib/i18n/locale-context';
import { ImportAppDialog } from './import-app-dialog';

const BUTTON =
  'inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-2.5 text-xs font-medium text-ink-1 shadow-card hover:bg-surface-2 focus:outline-hidden focus:ring-2 focus:ring-accent/30';

/**
 * Export and import buttons on the item page of a custom app or an app
 * template (#856). Exporting needs read access, which everyone who sees
 * the page has. Importing creates a new item, so it shows only to people
 * who can create items.
 */
export function AppPackageActions({
  itemId,
  isTemplate,
  canImport,
}: {
  itemId: string;
  isTemplate: boolean;
  canImport: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="flex shrink-0 items-center gap-2">
      <a
        href={`/api/portal/items/${itemId}/app-package`}
        download
        className={BUTTON}
        title={t(isTemplate ? 'appPackage.exportTemplateHint' : 'appPackage.exportAppHint')}
      >
        <Download className="h-3.5 w-3.5" />
        {t(isTemplate ? 'appPackage.exportTemplate' : 'appPackage.exportApp')}
      </a>
      {canImport ? (
        <>
          <button type="button" onClick={() => setOpen(true)} className={BUTTON} title={t('appPackage.importHint')}>
            <Upload className="h-3.5 w-3.5" />
            {t('appPackage.import')}
          </button>
          {open ? <ImportAppDialog onClose={() => setOpen(false)} /> : null}
        </>
      ) : null}
    </div>
  );
}
