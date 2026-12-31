// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { FIELD, Notice, PRIMARY } from './sign-in-ui';
import type { SamlLimits } from './saml-ui';

/** How long people of a SAML method stay signed in, and how long their own keys outlast a sign-in. */
export function SamlLimitsCard({ alias, limits, onSaved }: { alias: string; limits: SamlLimits; onSaved: (next: SamlLimits) => void }) {
  const t = useT();
  const [hours, setHours] = useState(String(limits.limitHours));
  const [days, setDays] = useState(String(limits.keyWindowDays));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null);
  const [hMin, hMax] = limits.ranges.limitHours;
  const [dMin, dMax] = limits.ranges.keyWindowDays;
  const h = Number(hours);
  const d = Number(days);
  const hOk = Number.isInteger(h) && h >= hMin && h <= hMax;
  const dOk = Number.isInteger(d) && d >= dMin && d <= dMax;
  const changed = h !== limits.limitHours || d !== limits.keyWindowDays;

  async function save() {
    setBusy(true);
    setMsg(null);
    const body: { limitHours?: number; keyWindowDays?: number } = {};
    if (h !== limits.limitHours) body.limitHours = h;
    if (d !== limits.keyWindowDays) body.keyWindowDays = d;
    const res = await fetch(`/api/portal/admin/security/saml/${encodeURIComponent(alias)}/limits`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) {
      setMsg({ tone: 'bad', text: t('adminSignIn.samlLimitsFailed') });
      return;
    }
    const next = (await res.json().catch(() => null)) as SamlLimits | null;
    if (next) {
      onSaved(next);
      setHours(String(next.limitHours));
      setDays(String(next.keyWindowDays));
    }
    setMsg({ tone: 'ok', text: t('adminSignIn.samlLimitsSaved') });
  }

  return (
    <section className="mt-4 rounded-md border border-border p-4" aria-labelledby={`saml-limits-${alias}`}>
      <h3 id={`saml-limits-${alias}`} className="text-sm font-medium text-ink-0">
        {t('adminSignIn.samlLimitsTitle')}
      </h3>
      <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.samlLimitsIntro')}</p>
      <label className="mt-3 block text-sm text-ink-0">
        {t('adminSignIn.samlLimitHours', { min: hMin, max: hMax })}
        <input className={FIELD} type="number" inputMode="numeric" min={hMin} max={hMax} value={hours} onChange={(e) => setHours(e.target.value)} />
      </label>
      <label className="mt-3 block text-sm text-ink-0">
        {t('adminSignIn.samlKeyDays', { min: dMin, max: dMax })}
        <input className={FIELD} type="number" inputMode="numeric" min={dMin} max={dMax} value={days} onChange={(e) => setDays(e.target.value)} />
      </label>
      <p className="mt-2 text-xs text-ink-1">{t('adminSignIn.samlKeyDaysHelp', { hours: limits.defaults.limitHours, days: limits.defaults.keyWindowDays })}</p>
      {msg ? <Notice tone={msg.tone}>{msg.text}</Notice> : null}
      <button type="button" className={`${PRIMARY} mt-3`} disabled={busy || !changed || !hOk || !dOk} onClick={() => void save()}>
        {busy ? t('adminSignIn.samlLimitsSaving') : t('adminSignIn.samlLimitsSave')}
      </button>
    </section>
  );
}
