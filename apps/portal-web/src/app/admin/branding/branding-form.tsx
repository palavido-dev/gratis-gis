// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  Check,
  ExternalLink,
  Loader2,
  Save,
} from 'lucide-react';
import type { BrandingConfig } from './page';
import { FeaturedItemsPicker } from './featured-items-picker';
import { ImageUploader } from '@/components/image-uploader';
import { useT } from '@/lib/i18n/locale-context';

/**
 * Admin form for the five Organization landing-page knobs.
 *
 * Sends a sparse PATCH so only changed fields round-trip; omitted
 * fields are left untouched server-side. Featured items are picked
 * + reordered via FeaturedItemsPicker (see #54), replacing an
 * earlier "paste UUIDs" textarea that violated the guided-before-raw
 * design rule.
 */
interface Props {
  initial: BrandingConfig;
  /** Only where each organization has its own address; elsewhere the switch would do nothing. */
  showSearchIndexing?: boolean;
  /** The org's basemaps, for the default-basemap choice. */
  basemaps?: Array<{ id: string; title: string }>;
}

export function BrandingForm({ initial, showSearchIndexing = false, basemaps = [] }: Props) {
  const t = useT();
  const router = useRouter();
  // Org name (#171). Required, so we render the value verbatim and
  // refuse empty saves. Drives every "Acme Corp" surface across the
  // portal, hence its own card at the top.
  const [name, setName] = useState(initial.name);
  const [title, setTitle] = useState(initial.landingTitle ?? '');
  const [subtitle, setSubtitle] = useState(initial.landingSubtitle ?? '');
  const [heroImageUrl, setHeroImageUrl] = useState<string | null>(
    initial.landingHeroImageUrl ?? null,
  );
  const [showPublicItems, setShowPublicItems] = useState(
    initial.landingShowPublicItems,
  );
  // Featured-item ordering is the authored list itself: no string
  // intermediate any more. The picker emits the full array on every
  // change so the dirty check can compare directly.
  const [featuredIds, setFeaturedIds] = useState<string[]>(
    initial.landingFeaturedItemIds,
  );

  const [searchIndexing, setSearchIndexing] = useState(initial.searchIndexing === true);
  const [timeZone, setTimeZone] = useState(initial.timeZone ?? '');
  const [defaultBasemapId, setDefaultBasemapId] = useState(initial.defaultBasemapId ?? '');
  const zones = useMemo(() => {
    try {
      return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
    } catch {
      return [];
    }
  }, []);
  const deviceZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, []);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  // Reference-equality-ish dirty check. Comparing strings + booleans +
  // arrays covers every field. Feature ids compared as a normalized
  // space-less string so 'a, b' vs 'a,b' reads as no change.
  const dirty = useMemo(() => {
    if (name.trim() !== initial.name && name.trim().length > 0) return true;
    if ((title.trim() || null) !== (initial.landingTitle ?? null)) return true;
    if ((subtitle.trim() || null) !== (initial.landingSubtitle ?? null))
      return true;
    if (heroImageUrl !== (initial.landingHeroImageUrl ?? null)) return true;
    if ((timeZone.trim() || null) !== (initial.timeZone ?? null)) return true;
    if (showPublicItems !== initial.landingShowPublicItems) return true;
    if (searchIndexing !== (initial.searchIndexing === true)) return true;
    if ((defaultBasemapId || null) !== (initial.defaultBasemapId ?? null)) return true;
    const saved = initial.landingFeaturedItemIds;
    if (featuredIds.length !== saved.length) return true;
    for (let i = 0; i < featuredIds.length; i += 1) {
      if (featuredIds[i] !== saved[i]) return true;
    }
    return false;
  }, [
    name,
    title,
    subtitle,
    heroImageUrl,
    showPublicItems,
    searchIndexing,
    featuredIds,
    timeZone,
    defaultBasemapId,
    initial,
  ]);

  async function save() {
    setError(null);
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        landingTitle: title.trim() || null,
        landingSubtitle: subtitle.trim() || null,
        landingHeroImageUrl: heroImageUrl,
        landingShowPublicItems: showPublicItems,
        // The picker only emits ids it resolved against the public
        // items list, so per-row UUID validation isn't needed here
        // any more: invalid pastes can't get into the state.
        landingFeaturedItemIds: featuredIds,
        timeZone: timeZone.trim() || null,
        defaultBasemapId: defaultBasemapId || null,
        ...(showSearchIndexing ? { searchIndexing } : {}),
      };
      // Only include name if it actually changed AND is non-empty.
      // The server rejects empty strings (org.name is required)
      // but it's friendlier to keep the field out of the patch
      // entirely than to send an empty value and rely on the
      // server's defense.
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
      // A dropped connection rejects fetch; without this the spinner
      // stopped and nothing said the save had not happened.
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

  return (
    <div className="space-y-5">
      <section className="space-y-4 rounded-lg border border-border bg-surface-1 p-5">
        <div>
          <label
            htmlFor="org-name"
            className="mb-1 block text-xs font-medium uppercase tracking-wide text-muted"
          >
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
            className="h-10 w-full rounded-md border border-border bg-surface-1 px-3 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          />
          <p className="mt-1 text-2xs text-muted">
            {t('adminBranding.orgNameHint')}
          </p>
        </div>

        <div>
          <label
            htmlFor="org-time-zone"
            className="mb-1 block text-xs font-medium uppercase tracking-wide text-muted"
          >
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
              className="h-10 w-full rounded-md border border-border bg-surface-1 px-3 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
            />
            {deviceZone && deviceZone !== timeZone ? (
              <button
                type="button"
                onClick={() => setTimeZone(deviceZone)}
                className="h-10 shrink-0 rounded-md border border-border px-3 text-xs text-ink-1 hover:bg-surface-2"
              >
                {t('adminTimeZone.useDevice', { zone: deviceZone })}
              </button>
            ) : null}
          </div>
          <datalist id="org-time-zone-options">
            {zones.map((z) => (
              <option key={z} value={z} />
            ))}
          </datalist>
          <p className="mt-1 text-2xs text-muted">{t('adminTimeZone.hint')}</p>
        </div>

        <div>
          <label
            htmlFor="landing-title"
            className="mb-1 block text-xs font-medium uppercase tracking-wide text-muted"
          >
            {t('adminBranding.titleLabel')}
          </label>
          <input
            id="landing-title"
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={initial.name}
            maxLength={200}
            className="h-10 w-full rounded-md border border-border bg-surface-1 px-3 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          />
          <p className="mt-1 text-2xs text-muted">
            {t('adminBranding.titleHint', { name: initial.name })}
          </p>
        </div>

        <div>
          <label
            htmlFor="landing-subtitle"
            className="mb-1 block text-xs font-medium uppercase tracking-wide text-muted"
          >
            {t('adminBranding.subtitleLabel')}
          </label>
          <input
            id="landing-subtitle"
            type="text"
            value={subtitle}
            onChange={(e) => setSubtitle(e.target.value)}
            placeholder={t('adminBranding.subtitlePlaceholder')}
            maxLength={500}
            className="h-10 w-full rounded-md border border-border bg-surface-1 px-3 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
          />
          <p className="mt-1 text-2xs text-muted">
            {t('adminBranding.subtitleHint')}
          </p>
        </div>

        <div>
          <p className="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">
            {t('adminBranding.heroImageLabel')}
          </p>
          <ImageUploader
            kind="org-hero"
            value={heroImageUrl}
            onChange={setHeroImageUrl}
            seed={initial.id}
            label={t('adminBranding.heroImageUploaderLabel')}
            size="xl"
            rounded="md"
            hint={t('adminBranding.heroImageHint')}
          />
        </div>
      </section>

      <section className="space-y-4 rounded-lg border border-border bg-surface-1 p-5">
        <label className="flex items-start gap-3 text-sm">
          <input
            type="checkbox"
            checked={showPublicItems}
            onChange={(e) => setShowPublicItems(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-border text-accent focus:ring-accent/30"
          />
          <span>
            <span className="font-medium text-ink-0">
              {t('adminBranding.showPublicItemsLabel')}
            </span>
            <span className="mt-0.5 block text-2xs text-muted">
              {t('adminBranding.showPublicItemsHint')}
            </span>
          </span>
        </label>

        <div>
          <p className="mb-1 text-xs font-medium uppercase tracking-wide text-muted">
            {t('adminBranding.featuredItemsLabel')}
          </p>
          {/* The API treats a non-empty list as a strict filter, not
              as a set of pins above everything else. The old wording
              ("pinned to the top") read as the latter, so curating
              this list looked additive when it actually hides the rest
              of the catalog. Which is the useful behaviour: basemaps,
              themes and print templates have to be public for
              anonymous apps to render, and nobody wants those in a
              shop window. */}
          <p className="mb-2 text-2xs text-muted">
            {t('adminBranding.featuredItemsHint')}
          </p>
          <FeaturedItemsPicker
            value={featuredIds}
            onChange={setFeaturedIds}
          />
        </div>
      </section>

      <section className="space-y-3 rounded-lg border border-border bg-surface-1 p-5">
        <h2 className="text-sm font-semibold text-ink-0">
          {t('adminBranding.defaultBasemapTitle')}
        </h2>
        <select
          id="org-default-basemap"
          value={defaultBasemapId}
          onChange={(e) => setDefaultBasemapId(e.target.value)}
          className="h-10 w-full rounded-md border border-border bg-surface-1 px-2 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30"
        >
          <option value="">{t('adminBranding.defaultBasemapBuiltIn')}</option>
          {basemaps.map((b) => (
            <option key={b.id} value={b.id}>
              {b.title}
            </option>
          ))}
        </select>
        <p className="text-2xs text-muted">{t('adminBranding.defaultBasemapHint')}</p>
      </section>

      {showSearchIndexing ? (
        <section className="space-y-3 rounded-lg border border-border bg-surface-1 p-5">
          <h2 className="text-sm font-semibold text-ink-0">
            {t('adminBranding.searchIndexingTitle')}
          </h2>
          <label className="flex items-start gap-3 text-sm">
            <input
              type="checkbox"
              checked={searchIndexing}
              onChange={(e) => setSearchIndexing(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-border text-accent focus:ring-accent/30"
            />
            <span>
              <span className="font-medium text-ink-0">
                {t('adminBranding.searchIndexingLabel')}
              </span>
              <span className="mt-0.5 block text-2xs text-muted">
                {t('adminBranding.searchIndexingHint')}
              </span>
            </span>
          </label>
        </section>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      ) : null}

      <div className="flex items-center justify-between">
        <a
          href="/"
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-xs text-muted hover:text-ink-1"
        >
          <ExternalLink className="h-3 w-3" />
          {t('adminBranding.openLandingPage')}
        </a>
        <div className="flex items-center gap-2">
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
    </div>
  );
}

