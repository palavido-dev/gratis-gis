// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { Loader2, Save } from 'lucide-react';
import { useT } from '@/lib/i18n/locale-context';
import { invalidateAiStatus } from '@/lib/ai-status';
import type { AiProviderId } from './ai-settings-form';

export interface AssistantSettings {
  chatEnabled: boolean;
  toolsSupported: boolean | null;
  contextTokens: number | null;
  orgDailyCalls?: number | null;
  userDailyCalls?: number | null;
  lockedByOperator?: boolean;
  usage?: Array<{ day: string; calls: number; tokens: number }>;
  /** What applies today, and the server's own values (0 is none). */
  limits?: { org: number; user: number; serverOrg: number; serverUser: number };
}

const inputClass =
  'h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30';

/**
 * The org's switches for the data assistant: on or off, whether the
 * chosen model can call tools, and a context size for a local model.
 * Off until an admin turns it on.
 */
export function AssistantSettingsForm({
  initial,
  provider,
  locked,
}: {
  initial: AssistantSettings;
  /** The saved provider, or null when none is connected yet. */
  provider: AiProviderId | null;
  /** Public-testing lock: the server refuses saves. */
  locked: boolean;
}) {
  const t = useT();
  const [enabled, setEnabled] = useState(initial.chatEnabled);
  const [tools, setTools] = useState<'default' | 'yes' | 'no'>(
    initial.toolsSupported === null ? 'default' : initial.toolsSupported ? 'yes' : 'no',
  );
  const [context, setContext] = useState(initial.contextTokens === null ? '' : String(initial.contextTokens));
  const [orgCap, setOrgCap] = useState(initial.orgDailyCalls == null ? '' : String(initial.orgDailyCalls));
  const [userCap, setUserCap] = useState(initial.userDailyCalls == null ? '' : String(initial.userDailyCalls));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const operatorOff = initial.lockedByOperator === true;
  const disabled = operatorOff || locked || provider === null;

  async function save() {
    setSaving(true);
    setMessage(null);
    try {
      const contextNumber = context.trim() === '' ? null : Number(context);
      const res = await fetch('/api/portal/admin/ai/assistant', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chatEnabled: enabled,
          toolsSupported: tools === 'default' ? null : tools === 'yes',
          contextTokens: contextNumber,
          orgDailyCalls: orgCap.trim() === '' ? null : Number(orgCap),
          userDailyCalls: userCap.trim() === '' ? null : Number(userCap),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        setMessage({ kind: 'error', text: body.message || t('adminAi.assistantSaveError') });
        return;
      }
      invalidateAiStatus();
      setMessage({ kind: 'ok', text: t('adminAi.assistantSaved') });
    } catch {
      setMessage({ kind: 'error', text: t('adminAi.assistantSaveError') });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="mt-8 rounded-lg border border-border bg-surface-1 p-5" aria-label={t('adminAi.assistantHeading')}>
      <h2 className="text-sm font-medium text-ink-0">{t('adminAi.assistantHeading')}</h2>
      <p className="mt-1 text-sm text-muted">{t('adminAi.assistantIntro')}</p>
      {operatorOff ? <p className="mt-3 text-sm text-ink-0">{t('adminAi.assistantOperatorLocked')}</p> : null}
      {provider === null ? <p className="mt-3 text-sm text-ink-0">{t('adminAi.assistantNeedProvider')}</p> : null}
      <div className="mt-4 space-y-4">
        <label className="flex items-center gap-2 text-sm text-ink-0">
          <input
            type="checkbox"
            checked={enabled}
            disabled={disabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          {t('adminAi.assistantEnable')}
        </label>
        <div>
          <label className="block text-sm text-ink-0" htmlFor="assistant-tools">
            {t('adminAi.assistantTools')}
          </label>
          <select
            id="assistant-tools"
            className={`${inputClass} mt-1`}
            value={tools}
            disabled={disabled}
            onChange={(event) => setTools(event.target.value as 'default' | 'yes' | 'no')}
          >
            <option value="default">{t('adminAi.assistantToolsDefault')}</option>
            <option value="yes">{t('adminAi.assistantToolsYes')}</option>
            <option value="no">{t('adminAi.assistantToolsNo')}</option>
          </select>
          <p className="mt-1 text-xs text-muted">{t('adminAi.assistantToolsHelp')}</p>
        </div>
        {provider === 'openai-compatible' ? (
          <div>
            <label className="block text-sm text-ink-0" htmlFor="assistant-context">
              {t('adminAi.assistantContext')}
            </label>
            <input
              id="assistant-context"
              type="number"
              min={2048}
              step={1024}
              className={`${inputClass} mt-1`}
              value={context}
              disabled={disabled}
              placeholder="8192"
              onChange={(event) => setContext(event.target.value)}
            />
            <p className="mt-1 text-xs text-muted">{t('adminAi.assistantContextHelp')}</p>
          </div>
        ) : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="block text-sm text-ink-0" htmlFor="assistant-org-cap">
              {t('adminAi.assistantOrgCap')}
            </label>
            <input
              id="assistant-org-cap"
              type="number"
              min={1}
              className={`${inputClass} mt-1`}
              value={orgCap}
              disabled={disabled}
              onChange={(event) => setOrgCap(event.target.value)}
            />
            {initial.limits && initial.limits.serverOrg > 0 ? (
              <p className="mt-1 text-xs text-muted">
                {t('adminAi.assistantServerCap', { count: initial.limits.serverOrg })}
              </p>
            ) : null}
          </div>
          <div>
            <label className="block text-sm text-ink-0" htmlFor="assistant-user-cap">
              {t('adminAi.assistantUserCap')}
            </label>
            <input
              id="assistant-user-cap"
              type="number"
              min={1}
              className={`${inputClass} mt-1`}
              value={userCap}
              disabled={disabled}
              onChange={(event) => setUserCap(event.target.value)}
            />
            {initial.limits && initial.limits.serverUser > 0 ? (
              <p className="mt-1 text-xs text-muted">
                {t('adminAi.assistantServerCap', { count: initial.limits.serverUser })}
              </p>
            ) : null}
          </div>
        </div>
        <p className="text-xs text-muted">{t('adminAi.assistantCapHelp')}</p>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => void save()}
            disabled={disabled || saving}
            className="inline-flex items-center gap-2 rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {t('adminAi.assistantSave')}
          </button>
          {message ? (
            <span className={message.kind === 'ok' ? 'text-sm text-muted' : 'text-sm text-danger'} role="status">
              {message.text}
            </span>
          ) : null}
        </div>
      </div>
      <h3 className="mt-6 text-sm font-medium text-ink-0">{t('adminAi.assistantUsageHeading')}</h3>
      {initial.usage && initial.usage.length > 0 ? (
        <table className="mt-2 w-full text-left text-sm">
          <thead className="text-xs text-muted">
            <tr>
              <th className="py-1 pr-4 font-normal">{t('adminAi.assistantUsageDay')}</th>
              <th className="py-1 pr-4 font-normal">{t('adminAi.assistantUsageCalls')}</th>
              <th className="py-1 font-normal">{t('adminAi.assistantUsageTokens')}</th>
            </tr>
          </thead>
          <tbody>
            {initial.usage.map((row) => (
              <tr key={row.day} className="border-t border-border">
                <td className="py-1 pr-4 text-ink-0">{row.day}</td>
                <td className="py-1 pr-4 text-ink-0">{row.calls}</td>
                <td className="py-1 text-ink-0">{row.tokens}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="mt-1 text-sm text-muted">{t('adminAi.assistantUsageEmpty')}</p>
      )}
    </section>
  );
}
