// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { ExternalLink, KeyRound, Loader2 } from 'lucide-react';
import {
  BASEMAP_PRESETS,
  type BasemapData,
  type BasemapPreset,
} from '@gratis-gis/shared-types';
import { useT } from '@/lib/i18n/locale-context';

/**
 * Worldwide imagery from a keyed provider (#854). The admin picks a
 * provider, which fills the URL template and the attribution the
 * provider asks for, then pastes the key from their own account. The
 * key is sent to the API's credential store and is never part of the
 * basemap's data; the API tells the editor only whether one is stored.
 *
 * Two uses:
 *  - the new-item wizard, where the item does not exist yet, so the
 *    typed key is held by the parent and saved after the item is
 *    created;
 *  - the basemap detail page, where `itemId` is set and the key is
 *    saved or removed straight away.
 */
interface Props {
  value: BasemapData;
  onChange: (next: BasemapData) => void;
  typedKey: string;
  onTypedKeyChange: (key: string) => void;
  /** Set on the detail page: enables Save key and Remove key. */
  itemId?: string | undefined;
  /** The draft differs from what is saved, so a key cannot be stored yet. */
  hasUnsavedChanges?: boolean | undefined;
  /** Called after the key was saved or removed. */
  onKeyChanged?: (() => void) | undefined;
}

export function presetToBasemapData(p: BasemapPreset): BasemapData {
  return {
    version: 1,
    kind: p.kind,
    tileUrl: p.tileUrl,
    attribution: p.attribution,
    keyed: { presetId: p.id, param: p.keyParam },
  };
}

export function BasemapProviderPanel({
  value,
  onChange,
  typedKey,
  onTypedKeyChange,
  itemId,
  hasUnsavedChanges = false,
  onKeyChanged,
}: Props) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const keyed = value.keyed;
  const active = BASEMAP_PRESETS.find((p) => p.id === keyed?.presetId);

  async function saveKey() {
    if (!itemId || !keyed || typedKey.trim().length === 0) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch(`/api/portal/items/${itemId}/credential`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'api_key',
          param: keyed.param,
          key: typedKey.trim(),
        }),
      });
      if (!res.ok) {
        setError(t('basemapProviders.keyError', { status: res.status }));
        return;
      }
      onTypedKeyChange('');
      setMessage(t('basemapProviders.keySaved'));
      onKeyChanged?.();
    } catch {
      setError(t('basemapProviders.keyError', { status: 0 }));
    } finally {
      setBusy(false);
    }
  }

  async function removeKey() {
    if (!itemId) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch(`/api/portal/items/${itemId}/credential`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        setError(t('basemapProviders.keyError', { status: res.status }));
        return;
      }
      setMessage(t('basemapProviders.keyRemoved'));
      onKeyChanged?.();
    } catch {
      setError(t('basemapProviders.keyError', { status: 0 }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 rounded-md border border-border bg-surface-2 p-3 text-xs">
      <div>
        <p className="font-medium text-ink-0">{t('basemapProviders.title')}</p>
        <p className="mt-0.5 text-muted">{t('basemapProviders.hint')}</p>
      </div>

      <div
        className="grid gap-2 sm:grid-cols-2"
        role="group"
        aria-label={t('basemapProviders.pickPreset')}
      >
        {BASEMAP_PRESETS.map((p) => {
          const selected = keyed?.presetId === p.id;
          return (
            <button
              key={p.id}
              type="button"
              aria-pressed={selected}
              onClick={() => onChange(presetToBasemapData(p))}
              className={`rounded-md border p-2 text-left hover:bg-surface-1 ${
                selected ? 'border-accent bg-accent/5' : 'border-border bg-surface-1'
              }`}
            >
              <span className="block font-medium text-ink-0">{p.title}</span>
              <span className="mt-0.5 block text-2xs text-muted">{p.description}</span>
            </button>
          );
        })}
      </div>

      {keyed ? (
        <div className="space-y-2">
          {active ? (
            <p className="flex flex-wrap items-center gap-x-2 text-2xs text-muted">
              <span>{active.note}</span>
              <a
                href={active.termsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-accent hover:underline"
              >
                {t('basemapProviders.terms')}
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </a>
            </p>
          ) : null}

          <label className="block">
            <span className="text-muted">{t('basemapProviders.keyLabel')}</span>
            <div className="mt-1 flex gap-2">
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={typedKey}
                onChange={(e) => onTypedKeyChange(e.target.value)}
                placeholder={
                  value.keyConfigured
                    ? t('basemapProviders.keyPlaceholderStored')
                    : t('basemapProviders.keyPlaceholderNew')
                }
                className="h-9 w-full min-w-0 rounded-md border border-border bg-surface-1 px-2 font-mono text-xs text-ink-0"
              />
              {itemId ? (
                <button
                  type="button"
                  onClick={() => void saveKey()}
                  disabled={busy || typedKey.trim().length === 0 || hasUnsavedChanges}
                  className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
                >
                  {busy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <KeyRound className="h-4 w-4" />
                  )}
                  {busy ? t('basemapProviders.saving') : t('basemapProviders.saveKey')}
                </button>
              ) : null}
              {itemId && value.keyConfigured ? (
                <button
                  type="button"
                  onClick={() => void removeKey()}
                  disabled={busy}
                  className="inline-flex h-9 shrink-0 items-center rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
                >
                  {t('basemapProviders.removeKey')}
                </button>
              ) : null}
            </div>
          </label>

          <p className="text-2xs text-muted">
            {!itemId
              ? t('basemapProviders.keyPending')
              : hasUnsavedChanges
                ? t('basemapProviders.savedFirst')
                : value.keyConfigured
                  ? t('basemapProviders.keyStored')
                  : t('basemapProviders.keyMissing')}{' '}
            {t('basemapProviders.keyNotVisible')}
          </p>
          <p className="text-2xs text-muted">{t('basemapProviders.restrictHint')}</p>
          {message ? (
            <p className="text-2xs text-accent" role="status">
              {message}
            </p>
          ) : null}
          {error ? (
            <p className="text-2xs text-danger" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
