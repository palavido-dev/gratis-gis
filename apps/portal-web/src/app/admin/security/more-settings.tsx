// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { FIELD, Notice, PRIMARY } from './sign-in-ui';

/**
 * Settings that are not about adding a sign-in method: the authenticator
 * requirement for portal passwords, and how long phone and plugin
 * sign-ins last. Collapsed by default.
 */
export function MoreSettings({
  mfaRequired,
  offline,
}: {
  mfaRequired: boolean;
  offline: { idleDays: number; maxDays: number } | undefined;
}) {
  const t = useT();
  const [mfa, setMfa] = useState(mfaRequired);
  const [mfaError, setMfaError] = useState(false);
  const [idleDays, setIdleDays] = useState(String(offline?.idleDays ?? 30));
  const [maxDays, setMaxDays] = useState(String(offline?.maxDays ?? 0));
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  async function toggleMfa(required: boolean) {
    setMfaError(false);
    const res = await fetch('/api/portal/admin/security/mfa', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ required }),
    }).catch(() => null);
    if (!res || !res.ok) {
      setMfaError(true);
      return;
    }
    setMfa(required);
  }

  async function saveOffline() {
    setMsg(null);
    const idle = Number(idleDays);
    const max = Number(maxDays);
    if (!Number.isInteger(idle) || idle < 1 || idle > 365 || !Number.isInteger(max) || max < 0 || max > 730) {
      setMsg({ ok: false, text: t('adminSecurity.errOffline') });
      return;
    }
    if (max > 0 && max < idle) {
      setMsg({ ok: false, text: t('adminSecurity.errOfflineOrder') });
      return;
    }
    setSaving(true);
    const res = await fetch('/api/portal/admin/security/offline-sessions', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idleDays: idle, maxDays: max }),
    }).catch(() => null);
    setSaving(false);
    setMsg(!res || !res.ok ? { ok: false, text: t('adminSecurity.errOffline') } : { ok: true, text: t('adminSecurity.offlineSaved') });
  }

  return (
    <details className="rounded-lg border border-border bg-surface-0 p-4 shadow-card">
      <summary className="cursor-pointer text-base font-semibold text-ink-0">{t('adminSignIn.moreTitle')}</summary>
      <div className="mt-3">
        <label className="flex items-start gap-2 text-sm text-ink-0">
          <input type="checkbox" className="mt-1" checked={mfa} onChange={(e) => void toggleMfa(e.target.checked)} />
          <span>
            <b>{t('adminSignIn.mfaLabel')}</b>
            <span className="block text-xs text-ink-1">{t('adminSignIn.mfaHelp')}</span>
          </span>
        </label>
        {mfaError ? <Notice tone="bad">{t('adminSecurity.errMfa')}</Notice> : null}
      </div>
      {offline ? (
        <div className="mt-5">
          <h3 className="text-sm font-semibold text-ink-0">{t('adminSecurity.offlineTitle')}</h3>
          <p className="mt-1 text-xs text-ink-1">{t('adminSecurity.offlineIntro')}</p>
          <label className="mt-3 block text-sm text-ink-0">
            {t('adminSecurity.offlineIdle')}
            <input type="number" min={1} max={365} className={`${FIELD} max-w-[8rem]`} value={idleDays} onChange={(e) => setIdleDays(e.target.value)} />
          </label>
          <label className="mt-3 block text-sm text-ink-0">
            {t('adminSecurity.offlineMax')}
            <input type="number" min={0} max={730} className={`${FIELD} max-w-[8rem]`} value={maxDays} onChange={(e) => setMaxDays(e.target.value)} />
          </label>
          <p className="mt-1 text-xs text-ink-1">{t('adminSecurity.offlineMaxWarn')}</p>
          <div className="mt-3 flex items-center gap-3">
            <button type="button" disabled={saving} className={PRIMARY} onClick={() => void saveOffline()}>
              {saving ? t('adminSecurity.offlineSaving') : t('adminSecurity.offlineSave')}
            </button>
            {msg ? (
              <span role="status" className={`text-sm ${msg.ok ? 'text-ink-1' : 'text-red-700'}`}>
                {msg.text}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </details>
  );
}
