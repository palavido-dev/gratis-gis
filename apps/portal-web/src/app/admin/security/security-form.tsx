// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { GroupMappingEditor, type GroupMapping } from './group-mapping-editor';
import { MoreSettings } from './more-settings';
import { ProviderAdd, type NewProvider, type ProviderKind } from './provider-add';
import { ProviderDetail } from './provider-detail';
import { SamlAdd } from './saml-add';
import { SamlDetail } from './saml-detail';
import { samlMissing, samlNeedsAttention, type SamlCheck } from './saml-ui';
import { ProviderOnlyPanel, type ProviderOnlyState } from './provider-only-panel';
import { expiryBadge, type SecretExpiry } from './secret-expiry-ui';
import { Badge, CopyField, Notice, PRIMARY, SECONDARY, StepCard } from './sign-in-ui';

/** The step number badge in each state. */
const STEP_DONE_TONE = {
  done: 'bg-green-700 text-white',
  now: 'bg-accent text-accent-foreground',
  later: 'bg-surface-1 text-ink-1',
} as const;

export interface SecurityState {
  providers: Array<{
    alias: string;
    displayName: string;
    enabled: boolean;
    domain: string | null;
    /** 'saml' for a SAML method; absent or 'oidc' for OpenID Connect. */
    providerId?: string;
    groupMapping?: GroupMapping | null;
    /** When its client ID, addresses or secret last changed, or null. */
    identityChangedAt?: string | null;
    /** This admin signed in through it after its last change (or it never changed). */
    testedThisSession?: boolean;
    /** The portal accepted a sign-in through it with the settings in place now. */
    tested?: boolean;
    /** Saved with a Microsoft tenant that lets anyone with a Microsoft account in. */
    anyTenant?: string | null;
    /** Its addresses are Microsoft Entra's. */
    microsoft?: boolean;
    /** When the sign-in client secret ends, as an admin entered it, or null. */
    secretExpiry?: SecretExpiry | null;
  }>;
  mfaRequired: boolean;
  /** Adding SAML methods is switched on. */
  samlAvailable?: boolean;
  providerOnly?: ProviderOnlyState;
  offlineSessions?: { idleDays: number; maxDays: number };
  /** The method this admin's own session came through, or null for a password sign-in. */
  signedInVia?: string | null;
}

type View = { kind: 'list' } | { kind: 'add'; type: ProviderKind | 'saml' } | { kind: 'detail'; alias: string };

/**
 * Admin > Sign-in as four steps, in the order an admin works: add a
 * sign-in method, test it, decide who gets which role, and optionally
 * require it. Settings that are not about a method sit below, collapsed.
 */
export function SecurityForm({ initial, issuer }: { initial: SecurityState; issuer: string }) {
  const t = useT();
  const [state, setState] = useState(initial);
  const [view, setView] = useState<View>({ kind: 'list' });
  const [banner, setBanner] = useState<{ title: string; body: string } | null>(null);
  // Per method: how many people have signed in through it (null until known).
  const [linked, setLinked] = useState<Record<string, number | null>>({});
  const [addMenu, setAddMenu] = useState(false);
  // After going back to the list, focus goes to the button that opened the method.
  const [focusAfter, setFocusAfter] = useState<string | null>(null);
  useEffect(() => {
    if (view.kind === 'list' && focusAfter) {
      document.getElementById(focusAfter)?.focus();
      setFocusAfter(null);
    }
  }, [view, focusAfter]);
  const [origin, setOrigin] = useState('');
  useEffect(() => setOrigin(window.location.origin), []);
  // What the server's SAML check says, once, so a method that needs attention shows in the list.
  const [samlChecks, setSamlChecks] = useState<SamlCheck[]>([]);
  useEffect(() => {
    let live = true;
    void fetch('/api/portal/admin/security/saml/check')
      .then((r) => (r.ok ? (r.json() as Promise<{ methods?: SamlCheck[] }>) : null))
      .then((j) => {
        if (live && j?.methods) setSamlChecks(j.methods);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  const samlAttention = samlNeedsAttention(samlChecks);
  const [seen, setSeen] = useState<Record<string, Array<{ id: string; label: string | null }>>>({});

  const signedInVia = state.signedInVia ?? null;
  const required = state.providerOnly?.available && state.providerOnly.enabled ? state.providerOnly.alias : null;
  const aliases = state.providers.map((p) => p.alias).join(',');

  useEffect(() => {
    let live = true;
    for (const p of state.providers) {
      const a = encodeURIComponent(p.alias);
      void fetch(`/api/portal/admin/security/provider-only/unlinked/${a}`)
        .then((r) => (r.ok ? (r.json() as Promise<{ count: number; checked: number }>) : null))
        .then((j) => {
          if (live && j) setLinked((prev) => ({ ...prev, [p.alias]: Math.max(0, j.checked - j.count) }));
        })
        .catch(() => undefined);
      void fetch(`/api/portal/admin/security/oidc/${a}/groups-seen`)
        .then((r) => (r.ok ? (r.json() as Promise<{ groups: Array<{ id: string; label: string | null }> }>) : null))
        .then((j) => {
          if (live && j) setSeen((prev) => ({ ...prev, [p.alias]: j.groups }));
        })
        .catch(() => undefined);
    }
    return () => {
      live = false;
    };
  }, [aliases]);

  // Tested means the portal accepted a sign-in through the method with the settings in place
  // now. The server keeps that record (and the time of the last change to the client ID,
  // addresses or secret), so it holds for every admin and across visits.
  const tested: Record<string, boolean> = {};
  for (const p of state.providers) tested[p.alias] = p.tested === true || p.testedThisSession === true;
  const anyTested = state.providers.some((p) => tested[p.alias]);
  const testedByYou = state.providers.some((p) => tested[p.alias] && p.testedThisSession === true && signedInVia === p.alias);
  const anyRoles = state.providers.some((p) => p.groupMapping);
  const has = state.providers.length > 0;

  const steps: Array<{ id: string; title: string; note: string; done: boolean; now: boolean }> = [
    { id: 'step-add', title: t('adminSignIn.step1'), note: t('adminSignIn.step1Note'), done: has, now: !has },
    { id: 'step-test', title: t('adminSignIn.step2'), note: anyTested ? t('adminSignIn.step2Done') : t('adminSignIn.step2Note'), done: anyTested, now: has && !anyTested },
    { id: 'step-roles', title: t('adminSignIn.step3'), note: t('adminSignIn.step3Note'), done: anyRoles, now: anyTested && !anyRoles && required === null },
    { id: 'step-require', title: t('adminSignIn.step4'), note: t('adminSignIn.step4Note'), done: required !== null, now: false },
  ];

  function onAdded(p: NewProvider, saml?: string[]) {
    setState((prev) => ({
      ...prev,
      providers: [
        ...prev.providers,
        { alias: p.alias, displayName: p.displayName, enabled: true, domain: p.domain, ...(saml ? { providerId: 'saml' } : {}) },
      ],
    }));
    setBanner({
      title: t('adminSignIn.addedTitle', { name: p.displayName }),
      body: [t('adminSignIn.addedBody'), ...(saml ?? [])].join(' '),
    });
    setView({ kind: 'list' });
    window.scrollTo?.({ top: 0, behavior: 'smooth' });
  }

  let step1: ReactNode;
  if (view.kind === 'add' && view.type === 'saml') {
    step1 = (
      <SamlAdd
        issuer={issuer}
        onAdded={(p, warnings) => onAdded(p, warnings)}
        onCancel={() => setView({ kind: 'list' })}
      />
    );
  } else if (view.kind === 'add') {
    step1 = (
      <ProviderAdd
        kind={view.type as ProviderKind}
        issuer={issuer}
        takenAliases={state.providers.map((p) => p.alias)}
        onAdded={onAdded}
        onCancel={() => setView({ kind: 'list' })}
      />
    );
  } else if (view.kind === 'detail') {
    const alias = view.alias;
    const picked = state.providers.find((p) => p.alias === alias);
    step1 =
      picked?.providerId === 'saml' ? (
        <SamlDetail
          alias={alias}
          displayName={picked.displayName}
          issuer={issuer}
          required={required === alias}
          signedInVia={signedInVia}
          linkedCount={linked[alias] ?? null}
          onBack={() => {
            setFocusAfter(`open-${alias}`);
            setView({ kind: 'list' });
          }}
          onRemoved={() => {
            setState((prev) => ({ ...prev, providers: prev.providers.filter((p) => p.alias !== alias) }));
            setBanner({ title: t('adminSignIn.removedTitle'), body: t('adminSignIn.removedBody') });
            setView({ kind: 'list' });
          }}
        />
      ) : (
      <ProviderDetail
        alias={alias}
        issuer={issuer}
        required={required === alias}
        linkedCount={linked[alias] ?? null}
        signedInVia={signedInVia}
        onBack={() => {
          setFocusAfter(`open-${alias}`);
          setView({ kind: 'list' });
        }}
        onChanged={(d) => {
          setState((prev) => ({
            ...prev,
            providers: prev.providers.map((p) =>
              p.alias === alias
                ? {
                    ...p,
                    displayName: d.displayName,
                    domain: d.domain,
                    ...(d.identityChanged ? { identityChangedAt: new Date().toISOString(), testedThisSession: false } : {}),
                  }
                : p,
            ),
          }));
        }}
        onRemoved={() => {
          setState((prev) => ({ ...prev, providers: prev.providers.filter((p) => p.alias !== alias) }));
          setBanner({ title: t('adminSignIn.removedTitle'), body: t('adminSignIn.removedBody') });
          setView({ kind: 'list' });
        }}
      />
      );
  } else {
    step1 = (
      <>
        <p className="text-sm text-ink-1">{t('adminSignIn.methodsIntro')}</p>
        {!has ? <Notice>{t('adminSignIn.methodsEmpty')}</Notice> : null}
        <ul className="mt-3 space-y-2">
          {state.providers.map((p) => (
            <li key={p.alias} className="flex flex-wrap items-center gap-3 rounded-md border border-border px-3 py-2">
              <div className="min-w-[12rem] flex-1">
                <b className="text-sm text-ink-0">{p.displayName}</b>
                {p.providerId === 'saml' ? <span className="ml-2"><Badge>{t('adminSignIn.samlBadge')}</Badge></span> : null}
                {p.domain ? <span className="ml-2 text-xs text-ink-1">{p.domain}</span> : null}
                <div className="text-xs text-ink-1">
                  {p.anyTenant
                    ? t('adminSignIn.listNeedsChange')
                    : tested[p.alias]
                    ? p.testedThisSession === true && signedInVia === p.alias
                      ? t('adminSignIn.listTested')
                      : t('adminSignIn.listTestedSomeone')
                    : t('adminSignIn.listNotTested')}
                </div>
              </div>
              {p.providerId === 'saml' && samlAttention.has(p.alias) ? <Badge tone="bad">{t('adminSignIn.samlBadgeAttention')}</Badge> : null}
              {required === p.alias ? <Badge tone="ok">{t('adminSignIn.badgeRequired')}</Badge> : null}
              {(() => {
                const b = p.microsoft === true ? expiryBadge(t, p.secretExpiry) : null;
                return b ? <Badge tone={b.tone}>{b.text}</Badge> : null;
              })()}
              <Badge tone={tested[p.alias] && !p.anyTenant ? 'ok' : 'warn'}>
                {p.anyTenant
                  ? t('adminSignIn.badgeNeedsChange')
                  : tested[p.alias]
                    ? t('adminSignIn.badgeWorking')
                    : t('adminSignIn.badgeNotTested')}
              </Badge>
              <button id={`open-${p.alias}`} type="button" className={SECONDARY} onClick={() => setView({ kind: 'detail', alias: p.alias })}>
                {t('adminSignIn.viewEdit')}
              </button>
            </li>
          ))}
        </ul>
        {samlMissing(samlChecks).map((a) => (
          <Notice key={`missing-${a}`} tone="bad">
            {t('adminSignIn.samlMissingRow', { name: a })}
          </Notice>
        ))}
        {state.providers
          .filter((p) => p.anyTenant)
          .map((p) => (
            <Notice key={p.alias} tone="bad">
              {t('adminSignIn.anyTenantWarn', { tenant: p.anyTenant ?? '' })}
            </Notice>
          ))}
        {!has ? (
          <p className="mt-3 flex flex-wrap gap-2">
            <button type="button" className={PRIMARY} onClick={() => setView({ kind: 'add', type: 'entra' })}>
              {t('adminSignIn.addEntra')}
            </button>
            <button type="button" className={SECONDARY} onClick={() => setView({ kind: 'add', type: 'oidc' })}>
              {t('adminSignIn.addOther')}
            </button>
            {state.samlAvailable ? (
              <button type="button" className={SECONDARY} onClick={() => setView({ kind: 'add', type: 'saml' })}>
                {t('adminSignIn.samlAdd')}
              </button>
            ) : null}
          </p>
        ) : (
          <div className="mt-3">
            <button type="button" className={SECONDARY} aria-expanded={addMenu} onClick={() => setAddMenu((v) => !v)}>
              {t('adminSignIn.addAnother')}
            </button>
            {addMenu ? (
              <p className="mt-2 flex flex-wrap gap-2">
                <button type="button" className={SECONDARY} onClick={() => setView({ kind: 'add', type: 'entra' })}>
                  {t('adminSignIn.addEntra')}
                </button>
                <button type="button" className={SECONDARY} onClick={() => setView({ kind: 'add', type: 'oidc' })}>
                  {t('adminSignIn.addOther')}
                </button>
                {state.samlAvailable ? (
                  <button type="button" className={SECONDARY} onClick={() => setView({ kind: 'add', type: 'saml' })}>
                    {t('adminSignIn.samlAdd')}
                  </button>
                ) : null}
              </p>
            ) : null}
          </div>
        )}
      </>
    );
  }

  if (view.kind === 'detail') {
    return <section className="rounded-lg border border-border bg-surface-0 p-4 shadow-card">{step1}</section>;
  }

  const requiredName = required ? (state.providers.find((p) => p.alias === required)?.displayName ?? required) : null;

  return (
    <div className="space-y-5">
      {requiredName ? (
        <Notice tone="ok">
          <b>{t('adminSignIn.statusRequired', { name: requiredName, user: state.providerOnly?.available ? (state.providerOnly.breakGlassUsername ?? '') : '' })}</b>
        </Notice>
      ) : null}
      <ol className="grid gap-2 sm:grid-cols-4" aria-label={t('adminSignIn.stepsLabel')}>
        {steps.map((s, i) => (
          <li key={s.id}>
            <a
              href={`#${s.id}`}
              aria-current={s.now ? 'step' : undefined}
              className={`block h-full rounded-lg border px-3 py-2 text-sm ${s.now ? 'border-accent' : 'border-border'} bg-surface-0`}
            >
              <span
                aria-hidden="true"
                className={`mr-1.5 inline-grid h-5 w-5 place-items-center rounded-full text-xs ${STEP_DONE_TONE[s.done ? 'done' : s.now ? 'now' : 'later']}`}
              >
                {s.done ? '✓' : i + 1}
              </span>
              <b className="text-ink-0">{s.title}</b>
              <span className="sr-only">{s.done ? ` (${t('adminSignIn.done')})` : ''}</span>
              <span className="mt-0.5 block text-xs text-ink-1">{s.note}</span>
            </a>
          </li>
        ))}
      </ol>

      {banner ? (
        <Notice tone="ok">
          <b>{banner.title}</b> {banner.body}{' '}
          <button type="button" className="text-accent underline" onClick={() => setBanner(null)}>
            {t('adminSignIn.dismiss')}
          </button>
        </Notice>
      ) : null}

      <StepCard id="step-add" title={`1. ${steps[0]!.title}`}>
        {step1}
      </StepCard>

      <StepCard
        id="step-test"
        title={`2. ${steps[1]!.title}`}
        badge={has ? <Badge tone={anyTested ? 'ok' : 'warn'}>{anyTested ? t('adminSignIn.badgeTested') : t('adminSignIn.badgeNotTested')}</Badge> : null}
      >
        {!has ? (
          <p className="text-sm text-ink-1">{t('adminSignIn.addFirstHint')}</p>
        ) : anyTested ? (
          <>
            <Notice tone="ok">{testedByYou ? t('adminSignIn.testedOk') : t('adminSignIn.testedOkSomeone')}</Notice>
            {required === null ? <p className="mt-2 text-sm text-ink-1">{t('adminSignIn.testedOthers')}</p> : null}
          </>
        ) : (
          <>
            <p className="text-sm text-ink-0">{t('adminSignIn.testBody')}</p>
            <p className="mt-2 text-sm text-ink-1">{t('adminSignIn.testIfFails')}</p>
            <div className="mt-2 max-w-md">
              <CopyField value={`${origin}/signin`} />
            </div>
            <Notice>
              {signedInVia === null
                ? t('adminSignIn.testWhyPassword')
                : state.providers.some((p) => p.alias === signedInVia)
                  ? t('adminSignIn.testSignInAgain', { name: state.providers.find((p) => p.alias === signedInVia)?.displayName ?? '' })
                  : t('adminSignIn.testWhy')}
            </Notice>
          </>
        )}
      </StepCard>

      {/* Asking for a test before roles is only guidance in this page. The server does not require it:
          the group mapping save has its own admin checks (who would lose or gain admin, and never zero admins). */}
      <StepCard id="step-roles" title={`3. ${steps[2]!.title}`} badge={<Badge>{t('adminSignIn.optional')}</Badge>}>
        {!has || !anyTested ? (
          <p className="text-sm text-ink-1">{t('adminSignIn.rolesLater')}</p>
        ) : (
          state.providers.map((p) => (
            <RolesFor
              key={p.alias}
              provider={p}
              many={state.providers.length > 1}
              seen={seen[p.alias] ?? []}
              seenLoaded={seen[p.alias] !== undefined}
              tested={tested[p.alias] === true}
              onSaved={(groupMapping) =>
                setState((prev) => ({
                  ...prev,
                  providers: prev.providers.map((x) => (x.alias === p.alias ? { ...x, groupMapping } : x)),
                }))
              }
            />
          ))
        )}
      </StepCard>

      {state.providerOnly?.available ? (
        <StepCard
          id="step-require"
          title={`4. ${steps[3]!.title}`}
          badge={<Badge tone={required ? 'ok' : 'plain'}>{required ? t('adminSignIn.on') : t('adminSignIn.off')}</Badge>}
        >
          {!has ? (
            <p className="text-sm text-ink-1">{t('adminSignIn.reqNeedMethod')}</p>
          ) : (
            <ProviderOnlyPanel initial={state.providerOnly} providers={state.providers} signedInVia={signedInVia} tested={tested} />
          )}
        </StepCard>
      ) : null}

      <MoreSettings mfaRequired={state.mfaRequired} offline={state.offlineSessions} />
    </div>
  );
}

/** Step 3 for one method: one starting role, or roles from the provider's groups. */
function RolesFor({
  provider,
  many,
  seen,
  seenLoaded,
  tested,
  onSaved,
}: {
  provider: SecurityState['providers'][number];
  many: boolean;
  seen: Array<{ id: string; label: string | null }>;
  /** False until the list of groups seen has been read, so "none yet" is never shown early. */
  seenLoaded: boolean;
  /** A sign-in through this method has been accepted, so an empty list means no groups arrived. */
  tested: boolean;
  onSaved: (m: GroupMapping | null) => void;
}) {
  const t = useT();
  const [on, setOn] = useState(provider.groupMapping != null);
  return (
    <div className="mb-4 last:mb-0">
      {many ? <h3 className="text-sm font-semibold text-ink-0">{provider.displayName}</h3> : null}
      <p className="text-sm text-ink-0">{t('adminSignIn.rolesStart', { name: provider.displayName })}</p>
      <label className="mt-3 flex items-start gap-2 text-sm text-ink-0">
        <input
          type="checkbox"
          className="mt-1"
          checked={on}
          onChange={(e) => {
            setOn(e.target.checked);
            if (!e.target.checked && provider.groupMapping) onSaved(provider.groupMapping);
          }}
        />
        <span>
          <b>{t('adminSignIn.rolesFromGroups', { name: provider.displayName })}</b>
          <span className="block text-xs text-ink-1">{t('adminSignIn.rolesFromGroupsHelp')}</span>
        </span>
      </label>
      {on && tested && seenLoaded && seen.length === 0 && provider.microsoft === true ? (
        <Notice tone="warn">{t('adminSignIn.rolesNoGroupsSeen', { name: provider.displayName })}</Notice>
      ) : null}
      {provider.microsoft === true ? (
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer text-accent">{t('adminSignIn.rolesEntraSummary')}</summary>
          <p className="mt-1 text-ink-1">{t('adminSignIn.rolesEntraBody')}</p>
        </details>
      ) : null}
      {on ? (
        <GroupMappingEditor alias={provider.alias} initial={provider.groupMapping ?? null} onSaved={onSaved} seen={seen} embedded microsoft={provider.microsoft === true} />
      ) : null}
    </div>
  );
}
