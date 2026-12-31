// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { AlertTriangle, Check, Loader2, Save } from 'lucide-react';
import type { BrandingConfig } from '../branding/page';
import { useT } from '@/lib/i18n/locale-context';
import { UseDeviceZone, browserTimeZone, knownTimeZones } from '@/components/device-zone';

/**
 * Organization name, time zone and the default basemap for new maps.
 * They used to sit far down the Landing page form, where nobody looked
 * for a time zone. Same endpoint and the same admin-only access as
 * before; the PATCH is sparse, so the landing page's own fields are
 * never touched from here.
 */
interface Props {
  initial: BrandingConfig;
  basemaps?: Array<{ id: string; title: string }>;
}

export function OrganizationForm({ initial, basemaps = [] }: Props) {
  const t = useT();
  const router = useRouter();
  const [name, setName] = useState(initial.name);
  const [timeZone, setTimeZone] = useState(initial.timeZone ?? '');
  const [defaultBasemapId, setDefaultBasemapId] = useState(
    initial.defaultBasemapId ?? '',
  );
  // The browser's own time zone and the zones it knows are read after the page has mounted, never while it renders: the
  // server runs in another zone and knows another list, so reading them in the render makes the server's page and the
  // browser's differ (React error 418, "hydration failed").
  const [zones, setZones] = useState<string[]>([]);
  const [deviceZone, setDeviceZone] = useState<string | null>(null);
  useEffect(() => {
    setDeviceZone(browserTimeZone());
    setZones(knownTimeZones());
  }, []);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  const dirty =
    (name.trim().length > 0 && name.trim() !== initial.name) ||
    (timeZone.trim() || null) !== (initial.timeZone ?? null) ||
    (defaultBasemapId || null) !== (initial.defaultBasemapId ?? null);

  async function save() {
    setError(null);
    setSaving(true);
    try {
      // Only what changed, so a second tab or a second admin on this
      // page writes only what they actually edited.
      const body: Record<string, unknown> = {};
      if ((timeZone.trim() || null) !== (initial.timeZone ?? null)) {
        body.timeZone = timeZone.trim() || null;
      }
      if ((defaultBasemapId || null) !== (initial.defaultBasemapId ?? null)) {
        body.defaultBasemapId = defaultBasemapId || null;
      }
      const trimmedName = name.trim();
      if (trimmedName.length > 0 && trimmedName !== initial.name) {
        body.name = trimmedName;
      }
      const res = await fetch('/api/portal/admin/branding', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        setError(
          t('adminBranding.errSaveFailed', {
            status: String(res.status),
            detail: await res.text(),
          }),
        );
        return;
      }
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
      startTransition(() => router.refresh());
    } catch (e) {
      setError(
        t('adminBranding.errSaveFailed', {
          status: '',
          detail: e instanceof Error ? e.message : String(e),
        }),
      );
    } finally {
      setSaving(false);
    }
  }

  const input =
    'h-10 w-full rounded-md border border-border bg-surface-1 px-3 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30';
  const label =
    'mb-1 block text-xs font-medium uppercase tracking-wide text-muted';

  return (
    <div className="space-y-5">
      <section className="space-y-4 rounded-lg border border-border bg-surface-1 p-5">
        <div>
          <label htmlFor="org-name" className={label}>
            {t('adminBranding.orgNameLabel')}
          </label>
          <input
            id="org-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('adminBranding.orgNamePlaceholder')}
            maxLength={120}
            required
            className={input}
          />
          <p className="mt-1 text-2xs text-muted">
            {t('adminBranding.orgNameHint')}
          </p>
        </div>

        <div>
          <label htmlFor="org-time-zone" className={label}>
            {t('adminTimeZone.label')}
          </label>
          <div className="flex gap-2">
            <input
              id="org-time-zone"
              type="text"
              list="org-time-zone-options"
              value={timeZone}
              onChange={(e) => setTimeZone(e.target.value)}
              placeholder={t('adminTimeZone.placeholder')}
              maxLength={64}
              className={input}
            />
            <UseDeviceZone
              deviceZone={deviceZone}
              current={timeZone}
              onUse={setTimeZone}
              label={(zone) => t('adminTimeZone.useDevice', { zone })}
            />
          </div>
          <datalist id="org-time-zone-options">
            {zones.map((z) => (
              <option key={z} value={z} />
            ))}
          </datalist>
          <p className="mt-1 text-2xs text-muted">{t('adminTimeZone.hint')}</p>
        </div>
      </section>

      <section className="space-y-3 rounded-lg border border-border bg-surface-1 p-5">
        <h2 className="text-sm font-semibold text-ink-0">
          {t('adminOrganization.mapDefaultsTitle')}
        </h2>
        <div>
          <label htmlFor="org-default-basemap" className={label}>
            {t('adminBranding.defaultBasemapTitle')}
          </label>
          <select
            id="org-default-basemap"
            value={defaultBasemapId}
            onChange={(e) => setDefaultBasemapId(e.target.value)}
            className={`${input} px-2`}
          >
            <option value="">{t('adminBranding.defaultBasemapBuiltIn')}</option>
            {basemaps.map((b) => (
              <option key={b.id} value={b.id}>
                {b.title}
              </option>
            ))}
          </select>
          <p className="mt-1 text-2xs text-muted">
            {t('adminBranding.defaultBasemapHint')}
          </p>
        </div>
      </section>

      {error ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        {saved ? (
          <span className="inline-flex items-center gap-1 text-xs text-success">
            <Check className="h-3.5 w-3.5" /> {t('adminBranding.saved')}
          </span>
        ) : null}
        <button
          type="button"
          onClick={save}
          disabled={saving || !dirty}
          className="inline-flex h-10 items-center gap-1.5 rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90 disabled:opacity-50"
        >
          {saving ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Save className="h-4 w-4" />
          )}
          {t('common.save')}
        </button>
      </div>
    </div>
  );
}
