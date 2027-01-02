// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every HTTP route of the API, classified for the two-organization
// isolation suites. routes-coverage.spec.ts fails when a route exists
// that is not listed here (or a listed route no longer exists), so a
// new controller route cannot ship without a decision about who may
// reach it. docs/testing/org-isolation.md explains how to add one.
//
// Classes:
// - org-private: data of one organization. Called by org B's admin
//   with org A's ids it must answer 404 (or an empty list) and change
//   nothing of org A's.
// - public-by-design: open to anyone, but only for `public` items.
//   A private or org-only item of another org must read as 404.
// - operator-only: install-wide powers (OperatorOrgGuard). The admin
//   of an org that is not the operator gets 403.
// - no-tenant-data: health, versions, static lists. Must not carry
//   another org's data.
//
// Checks (how the suite probes a route):
// - read:   B's admin with A's ids gets 404; A's admin (the control)
//           gets a 2xx, so the 404 is not a broken request.
// - write:  B's admin with A's ids gets 404 and nothing org A owns
//           changes. No control call: it would change A's data.
// - list:   B's admin gets a 2xx whose body holds none of A's ids,
//           names or marker text. In multi mode it also holds none of
//           A's public items: those are read by id, never listed.
// - own:    a write that only acts on the caller's own org (no foreign
//           id in the input). B's call must leave A unchanged and its
//           answer must hold none of A's data.
// - public: anonymous and B's admin with A's private ids get 404; the
//           same route with A's public ids answers 2xx.
// - public-list: an org-scoped public listing or feed (?org=<slug>).
//           With no org it answers 404 in multi mode; with ?org=<A> it
//           holds none of B's items, public ones included. See the
//           suite for the cases.
// - operator: B's and A's admins get 403 in multi mode; the operator
//           org's admin passes the guard; with GRATIS_OPERATOR_ORG_ID
//           unset nobody passes.
// - legacy: per-item feature tables, which do not exist in multi mode:
//           404 for every caller there.
// - none:   B's admin gets an answer that holds none of A's data.
// - skip:   classified but not probed over HTTP (reason given).

import { orgBaseUrl } from '../../common/tenant-host.js';
import { pipesOrigin } from './seed.js';
import type { OrgFixture } from './seed.js';

export type RouteClass = 'org-private' | 'public-by-design' | 'operator-only' | 'no-tenant-data';
export type CheckKind =
  | 'read'
  | 'write'
  | 'list'
  | 'own'
  | 'public'
  | 'public-list'
  | 'operator'
  | 'legacy'
  | 'none'
  | 'skip';

/**
 * A reference to a fixture value, resolved against the org being
 * probed (the victim, A) unless prefixed with `own:` (the caller, B).
 * `=text` is a literal. See resolveRef in suite.ts for the names.
 */
export type Ref = string;

export type BodyBuilder = (victim: OrgFixture, caller: OrgFixture) => unknown;

export type RouteEntry = {
  cls: RouteClass;
  check: CheckKind;
  params?: Record<string, Ref>;
  query?: Record<string, Ref>;
  body?: BodyBuilder;
  /** Statuses B's probe may get. Defaults per check. */
  expect?: number[];
  /** Statuses the same-org control may get, or 'skip' (with reason). */
  control?: number[] | 'skip';
  reason?: string;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** Overrides that apply in single mode only (where the rules differ by design). */
  single?: Partial<Omit<RouteEntry, 'single' | 'hosts'>>;
  /** Overrides that apply when organizations are routed by address. */
  hosts?: Partial<Omit<RouteEntry, 'single' | 'hosts'>>;
};

type Opts = Omit<RouteEntry, 'cls' | 'check'>;

const priv =
  (check: CheckKind) =>
  (o: Opts = {}): RouteEntry => ({ cls: 'org-private', check, ...o });
const read = priv('read');
const write = priv('write');
const list = priv('list');
const own = priv('own');
const legacy = (o: Opts = {}): RouteEntry => ({ cls: 'org-private', check: 'legacy', ...o });
const pub = (o: Opts = {}): RouteEntry => ({ cls: 'public-by-design', check: 'public', ...o });
const pubList = (o: Opts = {}): RouteEntry => ({
  cls: 'public-by-design',
  check: 'public-list',
  ...o,
});
const pubNone = (o: Opts = {}): RouteEntry => ({ cls: 'public-by-design', check: 'none', ...o });
const op = (o: Opts = {}): RouteEntry => ({ cls: 'operator-only', check: 'operator', ...o });
const none = (o: Opts = {}): RouteEntry => ({ cls: 'no-tenant-data', check: 'none', ...o });
const skip = (cls: RouteClass, reason: string): RouteEntry => ({ cls, check: 'skip', reason });

const NO_CONTROL = (reason: string): Opts => ({ control: 'skip', reason });
const OK = [200, 201, 204];

/** Body helpers. */
const ids = (v: OrgFixture) => ({
  layer: v.items['data_layer:private']!,
  map: v.items['map:private']!,
});

export const ROUTES: Record<string, RouteEntry> = {
  // ---------------------------------------------------------------- operator interface
  // Own credential, internal network only, 404 unless multi. Not an org
  // session at all, so the org-isolation probe has nothing to call it
  // with. src/operator/operator.pg.spec.ts covers it.
  'GET /api/operator/v1/health': skip('no-tenant-data', 'operator credential, not an org session; see src/operator/operator.pg.spec.ts'),
  'GET /api/operator/v1/orgs': skip('no-tenant-data', 'operator credential, not an org session; see src/operator/operator.pg.spec.ts'),
  'GET /api/operator/v1/orgs/:id': skip('no-tenant-data', 'operator credential, not an org session; see src/operator/operator.pg.spec.ts'),
  'PUT /api/operator/v1/orgs/:id/entitlement': skip('no-tenant-data', 'operator credential, not an org session; see src/operator/operator.pg.spec.ts'),
  'GET /api/operator/v1/orgs/:id/usage': skip('no-tenant-data', 'operator credential, not an org session; see src/operator/operator.pg.spec.ts'),
  'POST /api/operator/v1/orgs': skip('no-tenant-data', 'operator credential, not an org session; see src/operator/operator.pg.spec.ts'),
  'PATCH /api/operator/v1/orgs/:id': skip('no-tenant-data', 'operator credential, not an org session; see src/operator/operator.pg.spec.ts'),
  'POST /api/operator/v1/orgs/:id/owner-invite': skip('no-tenant-data', 'operator credential, not an org session; see src/operator/operator.pg.spec.ts'),
  'POST /api/operator/v1/logins/deactivate': skip('no-tenant-data', 'operator credential, not an org session; see src/operator/operator.pg.spec.ts'),
  'DELETE /api/operator/v1/orgs/:id': skip('no-tenant-data', 'operator credential, not an org session; see src/operator/operator.pg.spec.ts'),
  'POST /api/operator/v1/hosts/reconcile': skip('no-tenant-data', 'operator credential, not an org session; see src/operator/operator.pg.spec.ts'),
  // ---------------------------------------------------------------- health, info
  'GET /health': none(),
  'GET /api/portal-info': pubNone({
    reason: 'cases for signed-in A, B and signed-out callers are in the suite',
  }),
  'GET /api/org-state': none(),
  'GET /api/ai/status': list(),
  'GET /api/point-cloud/merge-limits': none(),
  'GET /api/tile-layer/mosaic-limits': none(),
  'GET /api/public/osm/presets': none(),
  'GET /api/admin/updates': none(),
  'GET /api/admin/users/_meta': none(),

  // ---------------------------------------------------------------- operator only
  'DELETE /api/admin/backup/runs/:id': op({
    params: { id: '=00000000-0000-4000-8000-000000000001' },
  }),
  'GET /api/admin/backup/availability': op(),
  'GET /api/admin/backup/config': op(),
  'GET /api/admin/backup/health': op(),
  'GET /api/admin/backup/restore/status': op(),
  'GET /api/admin/backup/runs': op(),
  'GET /api/admin/backup/runs/:id/download': op({
    params: { id: '=00000000-0000-4000-8000-000000000001' },
  }),
  'GET /api/admin/backup/runs/:id/restore/preview': op({
    params: { id: '=00000000-0000-4000-8000-000000000001' },
  }),
  'PATCH /api/admin/backup/config': op(),
  'POST /api/admin/backup/runs': op(),
  'POST /api/admin/backup/runs/:id/cancel': op({
    params: { id: '=00000000-0000-4000-8000-000000000001' },
  }),
  'POST /api/admin/backup/runs/:id/restore': op({
    params: { id: '=00000000-0000-4000-8000-000000000001' },
  }),
  'GET /api/admin/backup/offsite': op(),
  'PATCH /api/admin/backup/offsite': op(),
  'POST /api/admin/backup/offsite/test': op(),
  'POST /api/admin/backup/offsite/check-key': op(),
  'POST /api/admin/backup/offsite/take-over': op(),
  'POST /api/admin/backup/offsite/signing-key': op(),
  'POST /api/admin/backup/offsite/check-verify-key': op(),
  'POST /api/admin/backup/runs/:id/offsite': op({
    params: { id: '=00000000-0000-4000-8000-000000000001' },
  }),
  'GET /api/admin/backup/restore-tests/preflight': op(),
  'GET /api/admin/backup/restore-tests': op(),
  'POST /api/admin/backup/restore-tests': op(),
  'DELETE /api/admin/feedback/:id': op({ params: { id: '=00000000-0000-4000-8000-000000000001' } }),
  'GET /api/admin/feedback': op(),
  'GET /api/admin/feedback/:id/screenshot': op({
    params: { id: '=00000000-0000-4000-8000-000000000001' },
  }),
  'PATCH /api/admin/feedback/:id': op({ params: { id: '=00000000-0000-4000-8000-000000000001' } }),
  'GET /api/admin/geocoder': op(),
  'GET /api/admin/geocoder/regions': op(),
  'GET /api/admin/geocoder/regions/outlines': op(),
  'GET /api/admin/geocoder/regions/size': op(),
  'GET /api/admin/geocoder/test': op(),
  'POST /api/admin/geocoder/build': op(),
  'POST /api/admin/geocoder/openaddresses/connect': op(),
  'POST /api/admin/geocoder/openaddresses/signup': op(),
  'PUT /api/admin/geocoder': op(),
  'GET /api/admin/tile-import': op(),
  'POST /api/admin/tile-import': op(),
  'GET /api/admin/tile-download': op(),
  'POST /api/admin/tile-download': op(),
  'POST /api/admin/tile-download/estimate': op(),
  'POST /api/admin/tile-download/:id/cancel': op(),
  'GET /api/admin/routing': op(),
  'GET /api/admin/routing/regions': op(),
  'GET /api/admin/routing/regions/outlines': op(),
  'GET /api/admin/routing/regions/size': op(),
  'GET /api/admin/routing/test': op(),
  'POST /api/admin/routing/build': op(),
  'PUT /api/admin/routing': op(),
  'GET /api/admin/map-tiles': op(),
  'PUT /api/admin/map-tiles': op(),
  // AGO connections: in multi mode each org owns its own (create, edit,
  // delete and list act on the caller's org); in single mode the
  // mutating routes stay operator-only, as before.
  'DELETE /api/admin/import-ago/connections/:id': write({
    params: { id: 'job:agoConnection' },
    single: {
      cls: 'operator-only',
      check: 'operator',
      params: { id: '=00000000-0000-4000-8000-000000000001' },
    },
  }),
  'PATCH /api/admin/import-ago/connections/:id': write({
    params: { id: 'job:agoConnection' },
    body: () => ({ displayName: 'renamed' }),
    single: {
      cls: 'operator-only',
      check: 'operator',
      params: { id: '=00000000-0000-4000-8000-000000000001' },
    },
  }),
  'POST /api/admin/import-ago/connections': own({
    body: () => ({ orgUrl: 'https://ago-new.example.test', clientId: 'client-new' }),
    single: { cls: 'operator-only', check: 'operator' },
  }),
  'POST /api/admin/security/saml': op(),
  'GET /api/admin/security/saml/check': op(),
  'GET /api/admin/security/saml/next-alias': op(),
  'GET /api/admin/security/saml/:alias/removal-impact': op({ params: { alias: '=none' } }),
  'PUT /api/admin/security/saml/:alias/pin': op({ params: { alias: '=none' } }),
  'PUT /api/admin/security/saml/:alias/metadata': op({ params: { alias: '=none' } }),
  'GET /api/admin/service-accounts': list(),
  'POST /api/admin/service-accounts': skip('org-private', 'every query is scoped by the admin\'s org id and the account must be a service row of that org (unit specs cover it)'),
  'PATCH /api/admin/service-accounts/:id': skip('org-private', 'every query is scoped by the admin\'s org id and the account must be a service row of that org (unit specs cover it)'),
  'PUT /api/admin/service-accounts/:id/disabled': skip('org-private', 'every query is scoped by the admin\'s org id and the account must be a service row of that org (unit specs cover it)'),
  'GET /api/admin/service-accounts/:id/keys': skip('org-private', 'every query is scoped by the admin\'s org id and the account must be a service row of that org (unit specs cover it)'),
  'POST /api/admin/service-accounts/:id/keys': skip('org-private', 'every query is scoped by the admin\'s org id and the account must be a service row of that org (unit specs cover it)'),
  'DELETE /api/admin/service-accounts/:id/keys/:keyId': skip('org-private', 'every query is scoped by the admin\'s org id and the account must be a service row of that org (unit specs cover it)'),
  'DELETE /api/admin/service-accounts/:id': skip('org-private', 'every query is scoped by the admin\'s org id and the account must be a service row of that org (unit specs cover it)'),
  'POST /api/admin/service-accounts/:id/restore': skip('org-private', 'every query is scoped by the admin\'s org id and the account must be a service row of that org (unit specs cover it)'),
  'PUT /api/admin/security/saml/:alias/limits': op({ params: { alias: '=none' } }),
  'GET /api/admin/security/saml/:alias/sign-out': op({ params: { alias: '=none' } }),
  'PUT /api/admin/security/saml/:alias/sign-out-all': op({ params: { alias: '=none' } }),
  'PUT /api/admin/security/saml/:alias/trust-certificates': op({ params: { alias: '=none' } }),
  'PUT /api/admin/security/saml/:alias/stop-trusting': op({ params: { alias: '=none' } }),
  'DELETE /api/admin/security/oidc/:alias': op({ params: { alias: '=none' } }),
  'DELETE /api/admin/security/oidc/:alias/group-mapping': op({ params: { alias: '=none' } }),
  'PUT /api/admin/security/oidc/:alias/group-mapping': op({ params: { alias: '=none' } }),
  'POST /api/admin/security/oidc/:alias/group-mapping/preview': op({ params: { alias: '=none' } }),
  'POST /api/admin/security/oidc/:alias/group-mapping/preview-off': op({ params: { alias: '=none' } }),
  'GET /api/admin/security': op(),
  'GET /api/admin/security/oidc/:alias/recheck': op({ params: { alias: '=none' } }),
  'PUT /api/admin/security/oidc/:alias/recheck': op({ params: { alias: '=none' } }),
  'GET /api/admin/security/oidc/:alias': op({ params: { alias: '=none' } }),
  'PUT /api/admin/security/oidc/:alias': op({ params: { alias: '=none' } }),
  'PUT /api/admin/security/oidc/:alias/secret-expiry': op({ params: { alias: '=none' } }),
  'GET /api/admin/security/oidc/:alias/groups-seen': op({ params: { alias: '=none' } }),
  'GET /api/admin/security/oidc/:alias/directory-groups': op({ params: { alias: '=none' } }),
  'GET /api/admin/security/oidc/:alias/directory-groups/names': op({ params: { alias: '=none' } }),
  'PUT /api/admin/security/oidc/:alias/groups-seen/:groupId': op({ params: { alias: '=none', groupId: '=none' } }),
  'POST /api/admin/security/oidc': op(),
  'POST /api/admin/security/oidc/discover': op(),
  'PUT /api/admin/security/mfa': op(),
  'PUT /api/admin/security/offline-sessions': op(),
  'PUT /api/admin/security/provider-only': op(),
  'POST /api/admin/security/provider-only/revoke-credentials': op(),
  'GET /api/admin/security/provider-only/unlinked/:alias': op({ params: { alias: '=none' } }),
  'GET /api/admin/housekeeping/largest-data-layers': op(),
  'GET /api/admin/housekeeping/largest-tables': op(),
  'GET /api/admin/housekeeping/orphaned-uploads': op(),
  'GET /api/admin/housekeeping/runs': op(),
  'GET /api/admin/housekeeping/storage': op(),
  'PATCH /api/admin/housekeeping/config': op(),
  'POST /api/admin/housekeeping/orphaned-uploads/purge': op(),
  'POST /api/admin/housekeeping/run': op(),
  'GET /api/admin/maintenance': op(),
  'POST /api/admin/maintenance': op(),
  'GET /api/admin/notifications/recent': op(),
  'GET /api/admin/notifications/smtp': op(),
  'GET /api/admin/notifications/stats': op(),
  'POST /api/admin/notifications/:id/retry': op({ params: { id: 'notification' } }),
  'POST /api/admin/notifications/smtp/test': op(),
  'PUT /api/admin/notifications/defaults': op(),
  'PUT /api/admin/notifications/smtp': op(),
  'GET /api/admin/readiness': op(),
  // Under OperatorOrgGuard but marked org scoped in multi mode: each org
  // keeps its own list, so in multi mode these are the caller's own.
  'GET /api/admin/security/embed-origins': list({
    single: { cls: 'operator-only', check: 'operator' },
    reason: "install-wide in single mode, each org's own in multi mode",
  }),
  'PUT /api/admin/security/embed-origins': own({
    body: () => ({ origins: ['https://b.example.test'] }),
    single: { cls: 'operator-only', check: 'operator' },
    reason: "install-wide in single mode, each org's own in multi mode",
  }),

  // ---------------------------------------------------------------- admin, the caller's own org
  'DELETE /api/admin/ai': own(),
  'GET /api/admin/ai': list(),
  'GET /api/admin/ai/assistant': list(),
  'PUT /api/admin/ai/assistant': own({
    body: () => ({ chatEnabled: false }),
    expect: [200, 403],
    reason: 'writes only the caller org\'s own switches row; 403 where the deploy locks AI settings',
  }),
  'PUT /api/admin/ai': own({
    body: () => ({ provider: 'openai', model: 'gpt-test', apiKey: 'sk-test-b' }),
  }),
  'GET /api/admin/app-templates/starter-status': list(),
  'POST /api/admin/app-templates/restore-starters': own(),
  'GET /api/admin/themes/starter-status': list(),
  'POST /api/admin/themes/restore-starters': own(),
  'GET /api/admin/audit': list(),
  'GET /api/admin/audit/export': list(),
  'GET /api/admin/basemap/probe': skip('no-tenant-data', 'fetches an outside URL; no tenant input'),
  'GET /api/admin/branding': list(),
  'PATCH /api/admin/branding': own({ body: () => ({ landingTitle: 'B landing' }) }),
  'GET /api/admin/integrations': list(),
  'PATCH /api/admin/integrations': own({ body: () => ({}) }),
  'GET /api/admin/onboarding': list(),
  'POST /api/admin/onboarding/:key/complete': own({ params: { key: '=admin-docs' } }),
  'POST /api/admin/onboarding/:key/dismiss': own({ params: { key: '=configure-email' } }),
  'POST /api/admin/onboarding/:key/restore': own({ params: { key: '=configure-email' } }),
  'GET /api/admin/permissions': list(),
  'GET /api/admin/permissions/export.csv': list(),
  'POST /api/admin/diagnostics/bundle': own(),
  'GET /api/admin/field-queues': list(),
  'DELETE /api/admin/field-queues/:id': write({
    params: { id: '=00000000-0000-4000-8000-000000000001' },
  }),
  'POST /api/admin/field-queues/forget-stale': own(),
  'GET /api/admin/housekeeping/config': list(),
  'GET /api/admin/housekeeping/dangling-references': list(),
  'GET /api/admin/housekeeping/expiring-shares': list(),
  'GET /api/admin/housekeeping/expiring-users': list(),
  'GET /api/admin/housekeeping/large-items': list(),
  'GET /api/admin/housekeeping/search-index-build': list(),
  'GET /api/admin/housekeeping/stale-items': list(),
  'GET /api/admin/housekeeping/stale-users': list(),
  'GET /api/admin/housekeeping/summary': list(),
  'POST /api/admin/housekeeping/build-search-indexes': own(),
  'POST /api/admin/housekeeping/recompute-extents': own(),
  'GET /api/admin/import-ago/connections': list({
    single: { check: 'skip', reason: 'single mode has no org boundary; rows have no owner' },
  }),
  'GET /api/admin/import-ago/connections/:id': read({
    params: { id: 'job:agoConnection' },
    single: { check: 'skip', reason: 'single mode has no org boundary; rows have no owner' },
  }),
  'GET /api/admin/import-ago/run/:id': read({ params: { id: 'job:agoImport' } }),
  'POST /api/admin/import-ago/oauth/start': read({
    body: (victim) => ({
      connectionId: victim.jobs.agoConnection,
      redirectUri: `${orgBaseUrl(victim.slug)}/admin/migrations/from-ago/callback`,
    }),
    single: { check: 'skip', reason: 'single mode has no org boundary; rows have no owner' },
  }),
  'POST /api/admin/import-ago/preview': skip('org-private', 'calls an outside portal'),
  'POST /api/admin/import-ago/run': skip('org-private', 'calls an outside portal'),
  'POST /api/admin/import-ago/run/start': skip('org-private', 'calls an outside portal'),
  'POST /api/admin/import-ago/run/:id/cancel': write({ params: { id: 'job:agoImport' } }),
  'GET /api/admin/export-ago/jobs': list(),
  'GET /api/admin/export-ago/jobs/:id': read({ params: { id: 'job:agoExport' } }),
  'POST /api/admin/export-ago/jobs/:id/plan': write({ params: { id: 'job:agoExport' } }),
  'POST /api/admin/export-ago/jobs/:id/run': write({ params: { id: 'job:agoExport' } }),
  'POST /api/admin/export-ago/jobs/:id/cancel': write({ params: { id: 'job:agoExport' } }),
  'POST /api/admin/export-ago/oauth/start': read({
    body: (victim) => ({
      connectionId: victim.jobs.agoConnection,
      // The sign-in must return to the address of the org it starts on.
      redirectUri: `${orgBaseUrl(victim.slug)}/admin/migrations/to-ago/callback`,
      categories: ['files'],
      acknowledge: true,
    }),
    single: { check: 'skip', reason: 'single mode has no org boundary; rows have no owner' },
  }),
  'POST /api/admin/export-ago/oauth/callback': skip('org-private', 'trades a one-time code with an outside portal; the sealed state binds the org and user'),
  'GET /api/admin/jobs': list(),
  'POST /api/admin/jobs/:id/cancel': write({
    params: { id: 'job:import' },
    body: () => ({ kind: 'import' }),
  }),
  'POST /api/admin/jobs/:id/retry': write({
    params: { id: 'job:import' },
    body: () => ({ kind: 'import' }),
  }),
  'GET /api/admin/notifications/defaults': list(),
  'GET /api/admin/notifications/preview/:type': list({ params: { type: '=share_created' } }),
  'GET /api/admin/notifications/templates': list(),
  'GET /api/admin/notifications/templates/:type/:channel': list({
    params: { type: '=share_created', channel: '=email' },
  }),
  'DELETE /api/admin/notifications/templates/:type/:channel': own({
    params: { type: '=share_created', channel: '=email' },
  }),
  'PUT /api/admin/notifications/templates/:type/:channel': own({
    params: { type: '=share_created', channel: '=email' },
    body: () => ({ subject: 'B subject', bodyText: 'B body', bodyHtml: '<p>B body</p>' }),
  }),
  'POST /api/admin/notifications/templates/preview': own({
    body: () => ({ type: 'share_created', subject: 's', bodyText: 't', bodyHtml: '<p>t</p>' }),
  }),
  'GET /api/admin/users': list(),
  'GET /api/admin/users/imported': list(),
  'POST /api/admin/users/imported/invite': own({
    body: () => ({ ids: [] }),
    hosts: {
      expect: [404],
      reason: 'with organizations on their own addresses people join by invitation (/api/admin/org-invites); this route made Keycloak accounts and is off',
    },
  }),
  'POST /api/admin/users/imported/:id/invite': write({
    params: { id: 'user:viewer' },
    body: () => ({ sendSetupEmail: false }),
  }),
  'GET /api/admin/users/:id': read({ params: { id: 'user:viewer' } }),
  'GET /api/admin/users/:id/access': read({ params: { id: 'user:viewer' } }),
  'GET /api/admin/users/:id/capabilities': read({ params: { id: 'user:viewer' } }),
  'DELETE /api/admin/users/:id': write({ params: { id: 'user:viewer' } }),
  'DELETE /api/admin/users/:id/capabilities/:capability': write({
    params: { id: 'user:viewer', capability: '=can_publish_items' },
  }),
  'PATCH /api/admin/users/:id': write({
    params: { id: 'user:viewer' },
    body: () => ({ orgRole: 'contributor' }),
  }),
  'POST /api/admin/users': own({
    body: () => ({
      username: 'iso-b-invited',
      email: 'iso-b-invited@example.test',
      sendSetupEmail: false,
    }),
    hosts: {
      expect: [400],
      reason: 'with organizations on their own addresses people join by invitation (/api/admin/org-invites); this route made Keycloak accounts and is refused',
    },
  }),
  'POST /api/admin/users/:id/capabilities': write({
    params: { id: 'user:viewer' },
    body: () => ({ capability: 'can_publish_items', enabled: true }),
  }),
  'POST /api/admin/users/:id/reset-password': write({
    params: { id: 'user:viewer' },
    hosts: {
      control: [403],
      reason: "with organizations on their own addresses a password belongs to the person's login: refused (403) for a member of the caller's org, 404 for anyone else",
    },
  }),

  // ---------------------------------------------------------------- AI
  'POST /api/ai/build': skip('org-private', 'needs a configured AI provider (outside call)'),
  'POST /api/ai/build/preview': skip('org-private', 'needs a configured AI provider (outside call)'),
  'POST /api/ai/build/approve': skip(
    'org-private',
    'creates items from a plan checked against the caller\'s own layers; covered by ai-build specs',
  ),
  'POST /api/ai/revise/preview': skip('org-private', 'needs a configured AI provider (outside call)'),
  'POST /api/ai/revise/approve': write({
    body: (v) => ({ itemId: ids(v).map, revision: { version: 1, layers: [] }, baseUpdatedAt: 'x' }),
    expect: [403, 404],
    control: [400, 403],
    reason: 'makes no model call; an empty change is refused (400) for the owner, and another org cannot reach the map',
  }),
  'POST /api/ai/revise/undo': write({
    body: (v) => ({
      itemId: ids(v).map,
      snapshotId: '00000000-0000-4000-8000-00000000dead',
      baseUpdatedAt: 'x',
    }),
    expect: [403, 404],
    control: [400, 403],
    reason: 'makes no model call; a snapshot that is not an AI change of this item is refused (400) for the owner, and another org cannot reach the map',
  }),
  'POST /api/ai/draft': write({
    body: (v) => ({ itemId: ids(v).layer, instruction: 'describe' }),
    expect: [404, 503],
    reason: 'no AI provider here, so 503 is the answer before the item lookup',
  }),
  'POST /api/ai/ask': write({
    body: (v) => ({ itemId: ids(v).layer, layerId: 'sites', question: 'how many' }),
    expect: [403, 404, 409, 503],
    reason: 'chat is off or no AI provider here, so the answer comes before any item or tool call',
  }),
  'POST /api/ai/chat': write({
    body: (v) => ({ messages: [{ role: 'user', text: 'what layers do I have' }], context: { itemId: ids(v).layer } }),
    expect: [403, 404, 409, 503],
    reason: 'chat is off or no AI provider here, so the answer comes before any item or tool call',
  }),
  'POST /api/ai/features': write({
    body: (v) => ({ itemId: ids(v).layer, layerId: 'sites', question: 'how many' }),
    expect: [404, 503],
    reason: 'no AI provider here, so 503 is the answer before the item lookup',
  }),

  // ---------------------------------------------------------------- analysis
  'GET /api/analysis-jobs/:jobId': read({ params: { jobId: 'job:analysis' } }),
  'POST /api/analysis-jobs/:jobId/cancel': write({ params: { jobId: 'job:analysis' } }),
  'GET /api/items/:itemId/analysis/jobs': read(),
  'POST /api/items/:itemId/analysis/colorize': write({
    expect: [404, 503],
    reason: 'analysis worker is off here',
  }),
  'POST /api/items/:itemId/analysis/contours': write({
    expect: [404, 503],
    reason: 'analysis worker is off here',
  }),
  'POST /api/items/:itemId/analysis/steepness': write({
    expect: [404, 503],
    reason: 'analysis worker is off here',
  }),
  'POST /api/items/:itemId/analysis/elevation': write({
    body: () => ({ resolution: 1 }),
    expect: [404, 503],
  }),
  'POST /api/items/:itemId/analysis/heightmap': write({
    body: () => ({ resolution: 1 }),
    expect: [404, 503],
  }),
  'POST /api/items/:itemId/analysis/hillshade': write({
    body: () => ({ mode: 'dtm', resolution: 1 }),
    expect: [404, 503],
  }),
  'POST /api/items/:itemId/analysis/viewshed': write({
    body: () => ({ lng: -117, lat: 34 }),
    expect: [404, 503],
  }),
  'POST /api/items/:itemId/analysis/zonal-stats': write({
    body: (_v, c) => ({ zoneItemId: c.items['data_layer:private'] }),
    expect: [404, 503],
  }),
  'GET /api/elevation-mosaic/:z/:x/:y.png': pub({
    query: { stack: 'tile_layer:private' },
    expect: [204, 404],
    control: 'skip',
    reason:
      'ids the caller cannot read are dropped from the stack, so the answer is the same empty tile as for an unknown id; a control needs a built elevation tile set',
  }),
  'GET /api/items/:itemId/sam/embedding/:z/:gx/:gy': read({
    ...NO_CONTROL('needs imagery and the analysis worker'),
  }),
  'GET /api/items/:itemId/sam/embedding/:z/:gx/:gy/state': read({
    ...NO_CONTROL('needs imagery and the analysis worker'),
  }),
  'POST /api/items/:itemId/sam/embedding': write({
    expect: [404, 503],
    reason: 'analysis worker is off here',
  }),

  // ---------------------------------------------------------------- forms
  'GET /api/forms/:id/submissions': read({ params: { id: 'form:private' } }),
  'GET /api/forms/:id/submissions/_count': read({ params: { id: 'form:private' } }),
  'GET /api/forms/:id/submissions/:submissionId/pdf': read({
    params: { id: 'form:private', submissionId: '=00000000-0000-4000-8000-000000000001' },
    ...NO_CONTROL('no submission seeded'),
  }),
  'GET /api/forms/:id/submissions/:submissionId/kept-file': read({
    params: { id: 'form:private', submissionId: '=00000000-0000-4000-8000-000000000001' },
    query: { key: '=feature-attachment/o/00000000-0000-4000-8000-000000000002/none.jpg' },
    ...NO_CONTROL('no submission seeded'),
  }),
  'POST /api/forms/:id/submissions': write({
    params: { id: 'form:private' },
    body: () => ({
      clientId: 'client-0001',
      schemaVersion: 1,
      response: {},
      capturedAt: '2026-01-01T00:00:00Z',
    }),
  }),

  // ---------------------------------------------------------------- geocoding
  'GET /api/geocode/:itemId': read({
    params: { itemId: 'geocoding_service:private' },
    query: { text: '=main' },
    control: [200, 400],
    reason: 'the seeded geocoder has no search configuration, so A gets 400 after the access check',
  }),
  'POST /api/geocode/:itemId/rebuild-indexes': write({
    params: { itemId: 'geocoding_service:private' },
  }),
  'POST /api/geocode/probe-arcgis': skip('no-tenant-data', 'probes an outside URL'),

  // ---------------------------------------------------------------- groups
  'GET /api/groups': list(),
  'GET /api/groups/trash': list(),
  'GET /api/groups/:id': read({ params: { id: 'group' } }),
  'GET /api/groups/:id/members': read({ params: { id: 'group' } }),
  'POST /api/groups': own({ body: () => ({ title: 'B new group' }) }),
  'PATCH /api/groups/:id': write({ params: { id: 'group' }, body: () => ({ title: 'renamed' }) }),
  'POST /api/groups/:id/members': write({
    params: { id: 'group' },
    body: (_v, c) => ({ userId: c.users.viewer.id }),
  }),
  'DELETE /api/groups/:id/members/:userId': write({
    params: { id: 'group', userId: 'user:contributor' },
  }),
  'POST /api/groups/:id/restore': write({ params: { id: 'group' } }),
  'DELETE /api/groups/:id': write({ params: { id: 'group' } }),
  'DELETE /api/groups/:id/purge': write({ params: { id: 'group' } }),

  // ---------------------------------------------------------------- import jobs, ingest
  'GET /api/import-jobs/:jobId': read({ params: { jobId: 'job:import' } }),
  'POST /api/import-jobs/:jobId/cancel': write({ params: { jobId: 'job:import' } }),
  'GET /api/items/:id/import-jobs/active': read(),
  'GET /api/items/:id/layers/:layerId/import-jobs': read({ query: { runId: '=00000000-0000-4000-8000-000000000002' } }),
  'POST /api/items/:id/layers/:layerId/import-jobs': write({
    body: () => ({ stagingId: '00000000-0000-4000-8000-000000000001', sourceLayerName: 'sites' }),
  }),
  'POST /api/items/:id/layers/:layerId/import': write({
    query: { stagingId: '=00000000-0000-4000-8000-000000000001' },
  }),
  // layer feeds (#871)
  'GET /api/items/:id/layers/:layerId/feed': read(),
  'PUT /api/items/:id/layers/:layerId/feed': write({
    body: () => ({ url: 'https://feed.example.test/f.geojson', format: 'geojson', intervalMinutes: 60, mode: 'replace' }),
  }),
  'DELETE /api/items/:id/layers/:layerId/feed': write(),
  'POST /api/items/:id/layers/:layerId/feed/run': write(),
  'POST /api/items/:id/layers/:layerId/feed/preview': write({
    body: () => ({ url: 'https://feed.example.test/f.geojson', format: 'geojson' }),
  }),
  'POST /api/ingest/probe': skip('org-private', 'multipart upload of a file; no foreign id'),
  'POST /api/ingest/stage': skip('org-private', 'multipart upload of a file; no foreign id'),
  'POST /api/ingest/to-geojson': skip('org-private', 'multipart upload of a file; no foreign id'),
  'POST /api/ingest/upload/start': own({
    body: () => ({ fileName: 'x.geojson', size: 10 }),
    expect: [200, 201, 400, 503],
  }),
  'POST /api/ingest/upload/abort': own({
    body: () => ({ handle: 'not-a-handle' }),
    expect: [400, 403, 404],
  }),
  'POST /api/ingest/upload/complete': own({
    body: () => ({ handle: 'not-a-handle', parts: [] }),
    expect: [400, 403, 404],
  }),
  'POST /api/ingest/upload/sign': own({
    body: () => ({ handle: 'not-a-handle', partNumbers: [1] }),
    expect: [400, 403, 404],
  }),
  'POST /api/ingest/upload/status': own({
    body: () => ({ handle: 'not-a-handle' }),
    expect: [400, 403, 404],
  }),

  // ---------------------------------------------------------------- items
  'GET /api/items': list(),
  'GET /api/items/shared-with-me': list(),
  'GET /api/items/trash': list(),
  'GET /api/items/permissions': list({ query: { ids: 'data_layer:private' } }),
  'GET /api/items/principal-access': list({
    query: { principalType: '=user', principalId: 'user:contributor' },
  }),
  'GET /api/items/collection-groups': list(),
  'GET /api/items/:id': read(),
  'GET /api/items/:id/cascade-revert-candidates': read(),
  'GET /api/items/:id/delete-cascade': read(),
  'GET /api/items/:id/dependencies': read(),
  'GET /api/items/:id/dependents': read(),
  'GET /api/items/:id/collection-use': read(),
  'GET /api/items/:id/field-access': read({
    ...NO_CONTROL('the seeded item is not a data collection; 404 is its answer for any caller'),
  }),
  'GET /api/items/:id/folder-contents': read({ params: { id: 'folder:private' } }),
  'GET /api/items/:id/geojson': read(),
  'GET /api/items/:id/permissions': read(),
  'GET /api/items/:id/preview.jpg': read({
    ...NO_CONTROL('the seeded item is not a collection with a drawable raster basemap; 404 is its answer for any caller'),
  }),
  'GET /api/items/:id/snapshots': read(),
  'GET /api/items/:id/thumbnail.svg': pub(),
  'GET /api/items/:id/web-map.json': read({ params: { id: 'map:private' } }),
  'GET /api/items/:id/proxy': read({
    params: { id: 'service:private' },
    ...NO_CONTROL('the service has no upstream URL here'),
  }),
  'GET /api/items/:id/proxy/*': read({
    params: { id: 'service:private' },
    ...NO_CONTROL('the service has no upstream URL here'),
  }),
  'GET /api/items/:id/credential': read(),
  'PUT /api/items/:id/credential': write({
    params: { id: 'service:private' },
    body: () => ({ kind: 'bearer', token: 'x' }),
  }),
  'DELETE /api/items/:id/credential': write({ params: { id: 'service:private' } }),
  'POST /api/items': own({
    body: () => ({ type: 'file', title: 'B created', data: {}, access: 'private' }),
  }),
  'POST /api/items/:id/copy': write({ body: () => ({ title: 'copied' }), expect: [404] }),
  'POST /api/items/:id/save-as-template': write({ body: () => ({ title: 'template' }), expect: [404] }),
  'GET /api/items/:id/app-package': read({
    params: { id: 'web_app:private' },
    control: [400],
    reason: 'the seeded app is not a custom app, so the owner gets 400; B must get 404 before that check',
  }),
  'POST /api/items/app-package/preview': own({
    body: () => ({ package: { format: 'gratisgis-app' } }),
    expect: [400],
    reason: 'a file with no app is refused with 400; the check is that nothing of A is read or changed',
  }),
  'POST /api/items/app-package/check': own({
    body: (v) => ({
      dependency: { id: ids(v).layer, type: 'data_layer', title: 'Sites' },
      itemId: ids(v).layer,
    }),
    expect: [404],
    reason: "names A's layer as the item to check against; B must read it as not found",
  }),
  'POST /api/items/app-package/import': own({
    body: () => ({ package: { format: 'gratisgis-app' } }),
    expect: [400],
    reason: 'a file with no app is refused with 400; nothing is created',
  }),
  'PATCH /api/items/:id': write({ body: () => ({ title: 'renamed' }) }),
  'PATCH /api/items/:id/owner': write({ body: (_v, c) => ({ newOwnerId: c.users.admin.id }) }),
  'POST /api/items/:id/share': write({
    body: (_v, c) => ({ principalType: 'user', principalId: c.users.admin.id, permission: 'edit' }),
  }),
  'DELETE /api/items/:id/share': write({
    body: (v) => ({ principalType: 'group', principalId: v.groupId }),
  }),
  'POST /api/items/:id/snapshots/:snapshotId/revert': write(),
  'POST /api/items/:id/restore': write(),
  'DELETE /api/items/:id': write(),
  'DELETE /api/items/:id/purge': write(),
  'POST /api/items/bulk/reassign-owner': own({
    body: (v, c) => ({ itemIds: [ids(v).layer], newOwnerId: c.users.admin.id }),
    expect: [200, 201, 400, 403, 404],
  }),
  'POST /api/items/derived-layer:preview': own({
    body: (v) => ({ source: { itemId: ids(v).layer, layerId: 'sites' }, pipeline: [] }),
    expect: [400, 403, 404],
  }),
  'POST /api/items/web-map-json:import': own({
    body: () => ({ webMap: { version: '2.31', operationalLayers: [] }, title: 'B import' }),
    expect: [200, 201, 400],
    reason: 'a web map with no layers is refused with 400; the check is that nothing of A changes',
  }),
  'POST /api/items/sample-data': skip(
    'org-private',
    'loads large sample content into the caller org; no foreign input',
  ),
  'POST /api/items/showcase-data': skip(
    'org-private',
    'loads large sample content into the caller org; no foreign input',
  ),
  'POST /api/items/:id/copy-to-data-layer': write({ params: { id: 'service:private' } }),
  'PUT /api/source-fingerprints/:itemId': write({
    params: { itemId: 'data_layer:private' },
    body: () => ({ identity: 'sde|gisdb01|sde:sqlserver:gisdb01|infra|infra.dbo.parcels' }),
  }),
  'POST /api/source-fingerprints/lookup': own({
    body: () => ({ identities: ['sde|gisdb01|sde:sqlserver:gisdb01|infra|infra.dbo.parcels'] }),
    expect: [200],
  }),
  'POST /api/items/:id/report': write({
    params: { id: 'report_template:private' },
    body: (v) => ({ featureIds: [v.featureIds[0]] }),
  }),
  'POST /api/reports/preview': own({
    body: (v) => ({ sourceItemId: ids(v).layer, layerKey: 'sites', template: {} }),
    expect: [400, 404],
  }),

  // comments
  'GET /api/items/:itemId/comments': pub(),
  'POST /api/items/:itemId/comments': write({
    body: () => ({ body: 'hello', parentKind: 'layer', parentId: 'sites' }),
  }),
  'POST /api/items/:itemId/comments/:threadId/replies': write({ body: () => ({ body: 'hello' }) }),
  'PATCH /api/items/:itemId/comments/:threadId': write({ body: () => ({ resolved: true }) }),
  'PATCH /api/items/:itemId/comments/:threadId/replies/:commentId': write({
    body: () => ({ body: 'edited' }),
  }),
  'DELETE /api/items/:itemId/comments/:threadId/replies/:commentId': write(),

  // drawings
  'GET /api/items/:mapId/drawings': pub(),
  'POST /api/items/:mapId/drawings': write({ body: () => ({ title: 'B drawing' }) }),
  'PATCH /api/items/:mapId/drawings/:drawingId': write({ body: () => ({ title: 'renamed' }) }),
  'DELETE /api/items/:mapId/drawings/:drawingId': write(),
  'PATCH /api/items/:mapId/drawings/settings/allow-anonymous': write({
    body: () => ({ allowed: true }),
  }),
  'POST /api/items/:mapId/drawings/:drawingId/promote': write({
    body: () => ({ title: 'promoted' }),
  }),

  // data export (#869)
  'POST /api/org-exports': own({
    body: () => ({ scope: 'user', formats: ['csv'] }),
    expect: [202],
    reason: 'queues an export of the caller\'s own org; the org is never taken from the request',
  }),
  'GET /api/org-exports': list(),
  'GET /api/org-exports/:id': read({ params: { id: 'job:export' } }),
  'POST /api/org-exports/:id/download-link': write({ params: { id: 'job:export' } }),
  'DELETE /api/org-exports/:id': write({ params: { id: 'job:export' } }),

  // travel time batches (#1359)
  'POST /api/travel-time-jobs': skip(
    'org-private',
    'Creates a layer and queues a batch for the caller\'s own org; the org is never taken from the request. travel-time-jobs.controller.spec.ts covers it',
  ),
  'GET /api/travel-time-jobs': list(),
  'GET /api/travel-time-jobs/:id': read({ params: { id: 'job:travel' } }),
  'POST /api/travel-time-jobs/:id/cancel': write({ params: { id: 'job:travel' } }),

  // PDF map books
  'POST /api/map-books': skip(
    'org-private',
    "Queues a book for the caller's own org; the org is never taken from the request, and the map and index layers are checked as the caller. map-books.controller.spec.ts covers it",
  ),
  'POST /api/map-books/plan': skip(
    'org-private',
    'Plans pages for the preview and stores nothing; the map is read as the caller. map-books.controller.spec.ts covers it',
  ),
  'GET /api/map-books': list(),
  'GET /api/map-books/:id': read({ params: { id: 'job:mapBook' } }),
  'POST /api/map-books/:id/cancel': write({ params: { id: 'job:mapBook' } }),
  'POST /api/map-books/:id/download-link': write({ params: { id: 'job:mapBook' } }),
  'DELETE /api/map-books/:id': write({ params: { id: 'job:mapBook' } }),

  // offline, point cloud, tile layer
  'GET /api/items/:itemId/offline-areas': read({ params: { itemId: 'map:private' } }),
  'POST /api/items/:itemId/offline-areas/:areaId/build': write({
    params: { itemId: 'map:private' },
  }),
  'POST /api/items/:itemId/offline-requests': write({
    params: { itemId: 'map:private' },
    body: () => ({ bbox: [-1, -1, 1, 1], maxZoom: 12 }),
  }),
  'PATCH /api/items/:itemId/offline-requests/:areaId': write({
    params: { itemId: 'map:private', areaId: '=u-none' },
    body: () => ({ name: 'Renamed' }),
  }),
  'DELETE /api/items/:itemId/offline-requests/:areaId': write({
    params: { itemId: 'map:private', areaId: '=u-none' },
  }),
  'POST /api/items/:itemId/offline-estimate': write({
    params: { itemId: 'map:private' },
    body: () => ({ bbox: [-1, -1, 1, 1], minZoom: 1, maxZoom: 3 }),
  }),
  'GET /api/items/:itemId/offline-packages/:packageId/file': read({
    params: { itemId: 'map:private' },
    ...NO_CONTROL('the package file is not in storage here'),
  }),
  // ---------------------------------------------------------------- utility networks
  'POST /api/networks/:id/trace': read({
    params: { id: 'network:private' },
    // A spot on the first of the two seeded pipes: the own-org control gets both pipes back.
    body: (victim) => {
      const [x, y] = pipesOrigin(victim.key);
      return { kind: 'connected', at: { point: { lon: x + 0.00025, lat: y } } };
    },
  }),
  'GET /api/networks/:id/check': read({
    params: { id: 'network:private' },
  }),
  'GET /api/networks/:id/package': read({
    params: { id: 'network:private' },
  }),
  'GET /api/networks/:id/export/epanet': read({
    params: { id: 'network:private' },
  }),
  'POST /api/networks/:id/links': write({
    params: { id: 'network:private' },
    body: () => ({ from: { pipeId: 'p1', end: 0 }, to: { pipeId: 'p2', end: 1 } }),
  }),
  'DELETE /api/networks/:id/links/:linkId': write({
    params: { id: 'network:private', linkId: '=00000000-0000-4000-8000-000000000001' },
  }),
  'POST /api/networks/:id/dismissals': write({
    params: { id: 'network:private' },
    body: () => ({ key: 'end:p1:0', dismissed: true }),
  }),
  'GET /api/point-cloud/:itemId/file': pub({
    params: { itemId: 'point_cloud:private' },
    ...NO_CONTROL('no point cloud file seeded'),
  }),
  'GET /api/point-cloud/:itemId/file.copc.laz': pub({
    params: { itemId: 'point_cloud:private' },
    ...NO_CONTROL('no point cloud file seeded'),
  }),
  'POST /api/items/:itemId/point-cloud/add-sources': write({
    params: { itemId: 'point_cloud:private' },
    expect: [404, 503],
  }),
  'POST /api/items/:itemId/point-cloud/build': write({
    params: { itemId: 'point_cloud:private' },
    expect: [404, 503],
  }),
  'POST /api/items/:itemId/point-cloud/finalize': write({
    params: { itemId: 'point_cloud:private' },
  }),
  'GET /api/tile-layer/:itemId/file': pub({
    params: { itemId: 'tile_layer:private' },
    ...NO_CONTROL('no tile file seeded'),
  }),
  'GET /api/tile-layer/:itemId/file.cog': pub({
    params: { itemId: 'tile_layer:private' },
    ...NO_CONTROL('no tile file seeded'),
  }),
  'GET /api/tile-layer/:itemId/file.pmtiles': pub({
    params: { itemId: 'tile_layer:private' },
    ...NO_CONTROL('no tile file seeded'),
  }),
  'GET /api/tile-layer/:itemId/tiles/:z/:x/:y': pub({
    params: { itemId: 'tile_layer:private' },
    ...NO_CONTROL('no tile file seeded'),
  }),
  'GET /api/tile-layer/:itemId/tiles/:z/:x/:y.png': pub({
    params: { itemId: 'tile_layer:private' },
    ...NO_CONTROL('no tile file seeded'),
  }),
  'POST /api/items/:itemId/tile-layer/finalize': write({
    params: { itemId: 'tile_layer:private' },
  }),
  'POST /api/items/:itemId/tile-layer/georeference': write({
    params: { itemId: 'tile_layer:private' },
  }),
  'GET /api/items/:itemId/tile-layer/georef-source': read({
    params: { itemId: 'tile_layer:private' },
    ...NO_CONTROL('no placed image seeded'),
  }),
  'POST /api/items/:itemId/tile-layer/mosaic-add-sources': write({
    params: { itemId: 'tile_layer:private' },
    expect: [404, 503],
  }),
  'POST /api/items/:itemId/tile-layer/mosaic-build': write({
    params: { itemId: 'tile_layer:private' },
    expect: [404, 503],
  }),
  'POST /api/items/:itemId/tile-layer/retry-pyramid': write({
    params: { itemId: 'tile_layer:private' },
  }),
  'POST /api/items/:itemId/tile-layer/upload/start': write({
    params: { itemId: 'tile_layer:private' },
    body: () => ({ fileName: 'x.pmtiles', sizeBytes: 10 }),
    expect: [200, 201, 400, 404, 503, 507],
  }),
  'POST /api/tile-layer/upload/abort': own({
    body: () => ({ handle: 'not-a-handle' }),
    expect: [400, 403, 404],
  }),
  'POST /api/tile-layer/upload/complete': own({
    body: () => ({ handle: 'not-a-handle' }),
    expect: [400, 403, 404],
  }),
  'POST /api/tile-layer/upload/sign': own({
    body: () => ({ handle: 'not-a-handle', partNumbers: [1] }),
    expect: [400, 403, 404],
  }),
  'POST /api/tile-layer/upload/status': own({
    body: () => ({ handle: 'not-a-handle' }),
    expect: [400, 403, 404],
  }),
  'POST /api/tile-layer/check-space': own({
    body: () => ({ sizeBytes: 10, fileName: 'b.pmtiles' }),
  }),

  // ---------------------------------------------------------------- v3 layers and features
  'GET /api/items/:id/attachment-counts': read(),
  'GET /api/items/:id/rule-lists': read(),
  'GET /api/items/:id/layers/:layerId/aggregate': read({ query: { agg: '=count' } }),
  'GET /api/items/:id/layers/:layerId/attachments': read({
    ...NO_CONTROL('lists every attachment of a layer; covered by the per-feature list'),
  }),
  'GET /api/items/:id/layers/:layerId/attachments/zip': read({
    ...NO_CONTROL('streams a zip of the stored attachment bytes, which are not in storage here'),
  }),
  'DELETE /api/items/:id/layers/:layerId/attachments': write({
    body: () => ({ confirm: 'not-the-layer-name' }),
    ...NO_CONTROL('refused unless attachments are off and the layer name is typed back'),
  }),
  'GET /api/items/:id/layers/:layerId/csv': read(),
  'GET /api/items/:id/layers/:layerId/delta': read(),
  'GET /api/items/:id/layers/:layerId/expressions/sources': read(),
  'GET /api/items/:id/layers/:layerId/features': read(),
  'GET /api/items/:id/layers/:layerId/features-page': read(),
  // The attachment side of a move to GratisGIS: ledger, clean-up plan and clean-up (all need the replace-import right).
  'GET /api/items/:id/layers/:layerId/move-attachments': read(),
  'POST /api/items/:id/layers/:layerId/move-attachments/verify': write({ body: () => ({}) }),
  'POST /api/items/:id/layers/:layerId/move-attachments/plan': write({ body: () => ({ runId: 'run', copyJobId: '00000000-0000-4000-8000-000000000001' }) }),
  // Files a move's clean-up removed, kept for 7 days.
  'GET /api/items/:id/layers/:layerId/move-attachments/trash': read(),
  'GET /api/items/:id/layers/:layerId/move-attachments/trash/:fileId/download': read({ params: { fileId: 'trashFile' } }),
  'POST /api/items/:id/layers/:layerId/move-attachments/restore': write({ body: () => ({ ids: ['00000000-0000-4000-8000-000000000001'] }) }),
  'POST /api/items/:id/layers/:layerId/move-attachments/clean-up': write({ body: () => ({ runId: 'run', copyJobId: '00000000-0000-4000-8000-000000000001' }) }),
  // Where a layer stands in a move to GratisGIS (the ArcGIS Pro add-in).
  'GET /api/items/:id/layers/:layerId/move-state': read(),
  'POST /api/items/:id/layers/:layerId/move-state/release': write({ body: () => ({ confirm: true }) }),
  'POST /api/items/:id/layers/:layerId/move-state': write({ body: () => ({ state: 'copying', from: 'none' }) }),
  // Row hashes of a layer for the ArcGIS Pro add-in's move check. limit 0 asks for the field list alone.
  'GET /api/items/:id/layers/:layerId/row-hashes': read({ query: { limit: '=0' } }),
  'GET /api/items/:id/layers/:layerId/row-shapes': read({ query: { ids: '=00000000-0000-4000-8000-000000000001' } }),
  'GET /api/items/:id/layers/:layerId/features-search': read({ query: { q: '=open' } }),
  // Restore to a time. The probe the portal page and its entry link use; org A gets 404 for org B's layer.
  'GET /api/items/:id/layers/:layerId/restore/available': read(),
  // Restore to a time (read side): the body names the period; the layer is org B's, so org A gets 404.
  'POST /api/items/:id/layers/:layerId/restore/summary': read({
    body: () => ({ from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' }),
  }),
  'POST /api/items/:id/layers/:layerId/restore/changes': read({
    body: () => ({ from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' }),
  }),
  'POST /api/items/:id/layers/:layerId/restore/sessions': read({
    body: () => ({ from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' }),
  }),
  // Frozen searches: the seed holds one per org, owned by that org's admin.
  'POST /api/items/:id/layers/:layerId/restore/searches': read({
    body: () => ({ from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' }),
  }),
  'POST /api/items/:id/layers/:layerId/restore/searches/:sid/summary': read({
    params: { sid: 'job:restoreSearch' },
    body: () => ({}),
  }),
  'POST /api/items/:id/layers/:layerId/restore/searches/:sid/changes': read({
    params: { sid: 'job:restoreSearch' },
    body: () => ({}),
  }),
  'GET /api/items/:id/layers/:layerId/restore/searches/:sid/tiles/:z/:x/:y.mvt': read({
    params: { sid: 'job:restoreSearch', z: '=2', x: '=1', y: '=1' },
  }),
  'DELETE /api/items/:id/layers/:layerId/restore/searches/:sid': write({
    params: { sid: 'job:restoreSearch' },
    ...NO_CONTROL('the control would delete the seeded search the other routes read'),
  }),
  // The writer: it changes people's records, so the control call is not made.
  'POST /api/items/:id/layers/:layerId/restore/searches/:sid/apply': write({
    params: { sid: 'job:restoreSearch' },
    body: () => ({ entities: ['00000000-0000-4000-8000-000000000001'] }),
    ...NO_CONTROL('the control would rewrite the seeded layer'),
  }),
  'GET /api/items/:id/layers/:layerId/restore/runs': read(),
  'GET /api/items/:id/layers/:layerId/restore/searches/:sid/records/:entity': read({
    params: { sid: 'job:restoreSearch', entity: 'job:restoreEntity' },
  }),
  'GET /api/items/:id/layers/:layerId/restore/runs/:rid': read({
    params: { rid: 'job:restoreRun' },
  }),
  'GET /api/items/:id/layers/:layerId/restore/runs/:rid/rows': read({
    params: { rid: 'job:restoreRun' },
  }),
  'POST /api/items/:id/layers/:layerId/restore/runs/:rid/undo': write({
    params: { rid: 'job:restoreRun' },
    ...NO_CONTROL('the control would rewrite the seeded layer'),
  }),
  'POST /api/items/:id/layers/:layerId/restore/runs/:rid/cancel': write({
    params: { rid: 'job:restoreRun' },
    ...NO_CONTROL('the control would stop the seeded run'),
  }),
  'GET /api/items/:id/layers/:layerId/features/:fid/attachments': read(),
  'GET /api/items/:id/layers/:layerId/features/:fid/related': read(),
  'GET /api/items/:id/layers/:layerId/features/:fid/attachments/:attId/download': read({
    ...NO_CONTROL('the attachment bytes are not in storage here'),
  }),
  'GET /api/items/:id/layers/:layerId/filtered-extent': read(),
  'GET /api/items/:id/layers/:layerId/geojson': read(),
  'GET /api/items/:id/layers/:layerId/geoparquet': read(),
  'GET /api/items/:id/layers/:layerId/selection-extent': read({ query: { ids: 'feature' } }),
  'GET /api/items/:id/layers/:layerId/tile/:z/:x/:y.mvt': read(),
  'GET /api/items/:id/layers/:layerId/tilejson.json': read(),
  'POST /api/items/:id/layers/:layerId/features': write({
    body: () => ({
      features: [{ geometry: { type: 'Point', coordinates: [0, 0] }, properties: { status: 'b' } }],
    }),
  }),
  'PATCH /api/items/:id/layers/:layerId/features/:fid': write({
    body: () => ({ properties: { status: 'b' } }),
  }),
  'DELETE /api/items/:id/layers/:layerId/features/:fid': write(),
  'POST /api/items/:id/layers/:layerId/features/calculate-field': write({
    body: () => ({ expression: "'b'", outputName: 'status', outputType: 'string', scope: 'all' }),
  }),
  'POST /api/items/:id/layers/:layerId/features/rename-field': write({
    body: () => ({ from: 'status', to: 'status_renamed' }),
  }),
  'POST /api/items/:id/layers/:layerId/features/pick-list-preview': write({
    body: () => ({ field: 'status' }),
  }),
  'POST /api/items/:id/layers/:layerId/features/convert-to-pick-list': write({
    body: () => ({ field: 'status' }),
  }),
  'POST /api/items/:id/layers/:layerId/features/pick-list-outside': write({
    body: () => ({ field: 'status' }),
  }),
  'POST /api/items/:id/layers/:layerId/features/fix-pick-list-outside': write({
    body: () => ({ field: 'status', fixes: [] }),
  }),
  'POST /api/items/:id/layers/:layerId/features/:fid/attachments': write({
    body: (v) => ({
      fileName: 'b.txt',
      mime: 'text/plain',
      sizeBytes: 1,
      storageKey: `feature-attachment/${ids(v).layer}/b.txt`,
      storageUrl: '/x',
    }),
  }),
  'PATCH /api/items/:id/layers/:layerId/features/:fid/photos': write({
    body: (v) => ({
      answers: { status: [{ name: 'b.jpg', mimeType: 'image/jpeg', sizeBytes: 1, url: '/x', key: `feature-attachment/${ids(v).layer}/b.jpg` }] },
    }),
  }),
  'DELETE /api/items/:id/layers/:layerId/features/:fid/attachments/:attId': write(),
  'DELETE /api/items/:id/layers/:layerId/sync-conflicts/:conflictId': write({
    params: { conflictId: '=00000000-0000-4000-8000-000000000001' },
  }),
  'POST /api/items/:id/layers/:layerId/expressions/evaluate': write({
    body: () => ({ expressions: { a: '1' } }),
  }),

  // ---------------------------------------------------------------- legacy per-item feature tables
  'GET /api/items/:id/features': legacy(),
  'GET /api/items/:id/features/:fid': legacy(),
  'GET /api/items/:id/features/:fid/history': legacy(),
  'GET /api/items/:id/features/:fid/related/:childItemId': legacy({
    params: { childItemId: 'data_layer:org' },
  }),
  'POST /api/items/:id/features': legacy({ body: () => ({ features: [] }) }),
  'POST /api/items/:id/features/:fid/related/:childItemId': legacy({
    params: { childItemId: 'data_layer:org' },
    body: () => ({}),
  }),
  'POST /api/items/:id/features/import': legacy({ body: () => ({ features: [] }) }),
  'PATCH /api/items/:id/features/:fid': legacy({ body: () => ({}) }),
  'DELETE /api/items/:id/features/:fid': legacy(),
  'POST /api/items/:id/ingest': legacy({
    single: { expect: [400, 404] },
    reason:
      'in single mode the upload check (no file) answers 400 before any lookup, the same for every id',
  }),
  'GET /api/items/:id/relationships': legacy(),
  'POST /api/items/:id/relationships': legacy({
    body: (v) => ({ label: 'rel', relatedItemId: v.items['data_layer:org'] }),
  }),
  'DELETE /api/items/:id/relationships/:relId': legacy({
    params: { relId: '=00000000-0000-4000-8000-000000000001' },
  }),

  // ---------------------------------------------------------------- OGC and STAC, signed in
  'GET /api/ogc': none(),
  'GET /api/ogc/conformance': none(),
  'GET /api/ogc/api': none(),
  'GET /api/ogc/collections': list(),
  'GET /api/ogc/collections/:id': read(),
  'GET /api/ogc/collections/:id/items': read(),
  'GET /api/ogc/collections/:id/items/:featureId': read({
    params: { featureId: 'feature' },
    ...NO_CONTROL('collection ids carry a layer suffix the probe does not build'),
  }),
  // Anonymous callers get Esri's "token required" (401) for anything
  // not public, so ArcGIS Pro shows its sign-in prompt; a signed-in
  // caller who may not read it gets 404.
  'GET /api/geoservices/rest/info': none(),
  'GET /api/geoservices/tokens/generateToken': none({ expect: [400] }),
  'POST /api/geoservices/tokens/generateToken': none({
    body: () => ({ username: 'x', password: 'y' }),
    expect: [400],
  }),
  'GET /api/geoservices/rest/services': pubList(),
  'GET /api/geoservices/rest/services/:service/FeatureServer': pub({
    params: { service: 'data_layer:private' },
    expect: [401, 404],
  }),
  'GET /api/geoservices/rest/services/:service/FeatureServer/layers': pub({
    params: { service: 'data_layer:private' },
    expect: [401, 404],
  }),
  'GET /api/geoservices/rest/services/:service/FeatureServer/queryDomains': pub({
    params: { service: 'data_layer:private' },
    query: { layers: '=[0]' },
    expect: [401, 404],
  }),
  'POST /api/geoservices/rest/services/:service/FeatureServer/queryDomains': pub({
    params: { service: 'data_layer:private' },
    body: () => ({ layers: '[0]' }),
    expect: [401, 404],
  }),
  'GET /api/geoservices/rest/services/:service/FeatureServer/:layer/:operation': pub({
    params: { service: 'data_layer:private', layer: '=0', operation: '=generateRenderer' },
    control: [400], // always 400: it proves the route matched, so a 404 on the private service means hidden
    expect: [401, 404],
  }),
  'POST /api/geoservices/rest/services/:service/FeatureServer/:layer/:operation': pub({
    params: { service: 'data_layer:private', layer: '=0', operation: '=generateRenderer' },
    body: () => ({}),
    control: [400], // always 400: it proves the route matched, so a 404 on the private service means hidden
    expect: [401, 404],
  }),
  'GET /api/geoservices/rest/services/:service/FeatureServer/:layer': pub({
    params: { service: 'data_layer:private', layer: '=0' },
    expect: [401, 404],
  }),
  'GET /api/geoservices/rest/services/:service/FeatureServer/:layer/query': pub({
    params: { service: 'data_layer:private', layer: '=0' },
    query: { where: '=1=1', outFields: '=*' },
    expect: [401, 404],
  }),
  'POST /api/geoservices/rest/services/:service/FeatureServer/:layer/query': pub({
    params: { service: 'data_layer:private', layer: '=0' },
    body: () => ({ where: '1=1', outFields: '*' }),
    expect: [401, 404],
  }),
  'POST /api/geoservices/rest/services/:service/FeatureServer/applyEdits': pub({
    params: { service: 'data_layer:private' },
    body: () => ({ edits: JSON.stringify([{ id: 0, deletes: [1] }]) }),
    expect: [401, 404],
    ...NO_CONTROL('edits need a signed-in editor; the anonymous control is refused by design'),
  }),
  'POST /api/geoservices/rest/services/:service/FeatureServer/:layer/applyEdits': pub({
    params: { service: 'data_layer:private', layer: '=0' },
    body: () => ({ deletes: '[1]' }),
    expect: [401, 404],
    ...NO_CONTROL('edits need a signed-in editor; the anonymous control is refused by design'),
  }),
  'POST /api/geoservices/rest/services/:service/FeatureServer/:layer/addFeatures': pub({
    params: { service: 'data_layer:private', layer: '=0' },
    body: () => ({ features: '[{"attributes":{"status":"x"}}]' }),
    expect: [401, 404],
    ...NO_CONTROL('edits need a signed-in editor; the anonymous control is refused by design'),
  }),
  'POST /api/geoservices/rest/services/:service/FeatureServer/:layer/updateFeatures': pub({
    params: { service: 'data_layer:private', layer: '=0' },
    body: () => ({ features: '[{"attributes":{"OBJECTID":1,"status":"x"}}]' }),
    expect: [401, 404],
    ...NO_CONTROL('edits need a signed-in editor; the anonymous control is refused by design'),
  }),
  'POST /api/geoservices/rest/services/:service/FeatureServer/:layer/deleteFeatures': pub({
    params: { service: 'data_layer:private', layer: '=0' },
    body: () => ({ where: '1=1' }),
    expect: [401, 404],
    ...NO_CONTROL('edits need a signed-in editor; the anonymous control is refused by design'),
  }),
  'GET /api/stac': none(),
  'GET /api/stac/api': none(),
  'GET /api/stac/conformance': none(),
  'GET /api/stac/collections': list(),
  'GET /api/stac/collections/:collectionId': list({
    params: { collectionId: '=rasters' },
    expect: [200, 404],
  }),
  'GET /api/stac/collections/:collectionId/items': list({
    params: { collectionId: '=rasters' },
    expect: [200, 404],
  }),
  'GET /api/stac/collections/:collectionId/items/:itemId': read({
    params: { collectionId: '=rasters', itemId: 'tile_layer:private' },
    ...NO_CONTROL('no raster seeded'),
  }),
  'GET /api/stac/search': list(),
  'POST /api/stac/search': list({ body: () => ({}) }),

  // ---------------------------------------------------------------- OSM
  'GET /api/osm/query': skip('no-tenant-data', 'queries the outside Overpass service'),
  'POST /api/osm/save-as-data-layer': own({
    body: () => ({
      title: 'B osm',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] }, properties: {} },
      ],
    }),
    expect: [200, 201, 400],
  }),

  // ---------------------------------------------------------------- PostGIS live
  'POST /api/postgis-live/:serviceItemId/features': write({
    body: () => ({ tableName: 'parcels' }),
  }),
  'POST /api/postgis-live/:serviceItemId/probe': write(),
  'POST /api/postgis-live/create': skip('org-private', 'connects to an outside database'),
  'POST /api/postgis-live/test-connection': skip('org-private', 'connects to an outside database'),
  'POST /api/services/probe': skip('no-tenant-data', 'probes an outside URL'),

  // ---------------------------------------------------------------- print
  'POST /api/print/render': write({
    body: (v) => ({ templateId: v.items['print_template:private'], mapId: ids(v).map }),
    expect: [404, 503],
  }),
  'POST /api/print/consume-render-token': pubNone({
    body: () => ({ token: 'not-a-token' }),
    expect: [400, 401, 403, 404],
  }),
  'POST /api/print/internal/load-job': pubNone({
    body: () => ({ token: 'not-a-token' }),
    expect: [400, 401, 403, 404],
  }),
  'POST /api/map-books/internal/load-job': pubNone({
    body: () => ({ token: 'not-a-token' }),
    expect: [400, 401, 403, 404],
  }),

  // ---------------------------------------------------------------- realtime
  'GET /api/realtime/maps/:mapId/presence': read(),
  'POST /api/realtime/maps/:mapId/presence/heartbeat': write({ body: () => ({}) }),
  'POST /api/realtime/maps/:mapId/presence/ticket': write({ body: () => ({}) }),
  'POST /api/realtime/maps/:mapId/presence/drawings-ticket': write({
    body: (v) => ({ drawingSetId: v.drawingId }),
  }),
  'POST /api/realtime/maps/:mapId/presence/leave': write({
    body: () => ({ connectionId: 'conn-1' }),
  }),
  'DELETE /api/realtime/maps/:mapId/presence/:connectionId': write({
    params: { connectionId: '=conn-1' },
  }),

  // ---------------------------------------------------------------- scripts
  'GET /api/scripts/:id/runs': read({
    params: { id: 'script:private' },
    control: [200, 404],
    reason: 'scripts are off here',
  }),
  'GET /api/scripts/runs/:runId': read({ params: { runId: 'job:script' } }),
  'POST /api/scripts/:id/run': write({ params: { id: 'script:private' } }),
  'POST /api/scripts/runs/:runId/cancel': write({ params: { runId: 'job:script' } }),

  // ---------------------------------------------------------------- storage, map icons, tools
  'GET /api/basemaps/:id/native-style': read({
    control: 'skip',
    reason: 'needs a hosted basemap with a stored style file, which this fixture does not build',
  }),
  'GET /api/storage/private/:kind/:key': pub({
    params: { kind: '=feature-attachment', key: 'attachmentKey' },
    control: 'skip',
    reason: 'the attachment bytes are not in storage here',
  }),
  'GET /api/storage/private/:kind/o/:org/:key': pub({
    params: { kind: '=feature-attachment', org: 'orgId', key: 'attachmentKey' },
    control: 'skip',
    reason: 'objects in this layout are probed by the storage topics',
  }),
  // Public-by-design kinds only (thumbnails, avatars, hero, icons), and
  // only with STORAGE_MODE=external; every other kind answers 404.
  'GET /api/storage/public/:kind/:key': pub({
    params: { kind: '=item-thumb', key: 'attachmentKey' },
    control: 'skip',
    reason: 'serves only the public kinds, and only with an outside store',
  }),
  'GET /api/storage/public/:kind/o/:org/:key': pub({
    params: { kind: '=item-thumb', org: 'orgId', key: 'attachmentKey' },
    control: 'skip',
    reason: 'serves only the public kinds, and only with an outside store',
  }),
  // Reads the caller's own org only; the answer to org B must hold
  // nothing of org A's.
  'GET /api/admin/storage-usage': list(),
  // Reads the caller's own org only: what it may still store and its largest single upload.
  'GET /api/storage-limits': list(),
  'POST /api/storage/presign-upload': own({
    body: () => ({ kind: 'item-thumb', contentType: 'image/png', sizeBytes: 10 }),
  }),
  'GET /api/map-icons': list(),
  'POST /api/map-icons': skip('org-private', 'multipart upload; no foreign id'),
  'DELETE /api/map-icons/:id': write({ params: { id: '=00000000-0000-4000-8000-000000000001' } }),
  'POST /api/tools/:id/run': pub({
    params: { id: 'tool:private' },
    body: () => ({}),
    ...NO_CONTROL('tools need a recipe'),
  }),

  // ---------------------------------------------------------------- public, signed out
  // Invitations: the lists and revokes are the caller's own org; sending
  // needs working mail, and accepting is covered over HTTP in
  // isolation.hosts.pg.spec.ts and in org-invite.service.spec.ts.
  'GET /api/admin/org-invites': skip('org-private', 'answers only on an install serving many organizations (404 otherwise); the own-org-only list is checked in isolation.hosts.pg.spec.ts'),
  'POST /api/admin/org-invites': skip('org-private', 'needs a mail server; see org-invite.service.spec.ts'),
  'DELETE /api/admin/org-invites/:id': write({ params: { id: '=00000000-0000-4000-8000-000000000001' } }),
  'GET /api/internal/tls-ask': skip('no-tenant-data', 'proxy-only certificate check, 404 for any caller that came through the proxy; see tls-ask.controller.spec.ts'),
  'GET /api/custom-signin/start': skip('no-tenant-data', 'custom hosts only; sets a state cookie and redirects, reads nothing; see custom-signin.controller.spec.ts'),
  'GET /api/custom-signin/consent-info': skip('org-private', 'answers only for a verified host of the caller\'s own org, one uniform refusal otherwise; see custom-signin.service.spec.ts and isolation.hosts.pg.spec.ts'),
  'POST /api/custom-signin/consent': skip('org-private', 'issues a code only for the caller\'s own org and its own verified host; see custom-signin.service.spec.ts and isolation.hosts.pg.spec.ts'),
  'GET /api/custom-signin/finish': skip('no-tenant-data', 'redeems a one-time code at the host it was made for; cross-org and cross-host cases are in isolation.hosts.pg.spec.ts'),
  'POST /api/custom-signin/logout': skip('no-tenant-data', 'ends only the caller\'s own session, custom hosts only; see custom-signin.controller.spec.ts'),
  // Assistant connections (OAuth server). Every handler answers for the address it was sent to and runs inside that org's stamp; the cross-org and cross-address cases are in oauth.service.spec.ts.
  'GET /.well-known/oauth-authorization-server': skip('no-tenant-data', 'describes only the address it was sent to; 404 where assistant connections are off; see oauth.service.spec.ts'),
  'GET /.well-known/oauth-protected-resource': skip('no-tenant-data', 'describes only the address it was sent to; 404 where assistant connections are off; see oauth.service.spec.ts'),
  'GET /.well-known/oauth-protected-resource/mcp': skip('no-tenant-data', 'describes only the address it was sent to; 404 where assistant connections are off; see oauth.service.spec.ts'),
  'POST /api/mcp': skip('org-private', 'the assistant endpoint: the token is resolved only inside the address\'s org and address, and each tool then reaches the ordinary read routes as that person with a per-call credential; see mcp.controller.spec.ts and the guard spec'),
  'GET /api/mcp': skip('no-tenant-data', 'answers 405 and touches nothing; the endpoint is POST only'),
  'DELETE /api/mcp': skip('no-tenant-data', 'answers 405 and touches nothing; the endpoint is POST only'),
  'POST /api/oauth/register': skip('org-private', 'creates a client row stamped to the address\'s org only; see oauth.service.spec.ts'),
  'GET /api/oauth/authorize': skip('org-private', 'finds the client only inside the address\'s org and parks a request bound to that address; see oauth.service.spec.ts'),
  'POST /api/oauth/token': skip('org-private', 'codes and refresh tokens resolve only inside the address\'s org and the address they were made at; see oauth.service.spec.ts'),
  'POST /api/oauth/revoke': skip('org-private', 'finds a token only inside the address\'s org; see oauth.service.spec.ts'),
  'GET /api/oauth/consent': skip('org-private', 'a parked request is found only inside the address\'s org and for that address; see oauth.service.spec.ts and oauth.pg.spec.ts'),
  'POST /api/oauth/consent': skip('org-private', 'approves only a parked request of the caller\'s own org and address, as a non-guest member; see oauth.service.spec.ts'),
  'GET /api/oauth/connector': skip('org-private', 'the address and switch of the caller\'s own org; see oauth-consent.controller.spec.ts'),
  'GET /api/oauth/connections': skip('org-private', 'the caller\'s own connections in the caller\'s own org; see oauth.service.spec.ts'),
  'DELETE /api/oauth/connections/:id': skip('org-private', 'ends only the caller\'s own connection in the caller\'s own org; see oauth.service.spec.ts'),
  'GET /api/oauth/admin/connections': skip('org-private', 'admin of the caller\'s own org only; see oauth.service.spec.ts'),
  'DELETE /api/oauth/admin/connections/:id': skip('org-private', 'admin of the caller\'s own org only; see oauth.service.spec.ts'),
  'PUT /api/oauth/admin/settings': skip('org-private', 'switches the caller\'s own org only; see oauth.service.spec.ts'),
  'PUT /api/oauth/admin/edit-setting': skip('org-private', 'switches the own org of the caller only; see oauth-consent.controller.spec.ts'),
  'PUT /api/oauth/admin/create-setting': skip('org-private', 'switches the caller\'s own org only; see oauth-consent.controller.spec.ts'),
  'GET /api/assistant-edit/batches': skip('org-private', 'the service only ever reads batches of the own org and user of the caller (every query filters both); see assistant-edit.pg.spec.ts'),
  'GET /api/assistant-edit/batches/:id': skip('org-private', 'the service only ever reads batches of the own org and user of the caller (every query filters both); see assistant-edit.pg.spec.ts'),
  'POST /api/assistant-edit/batches/:id/approve': skip('org-private', 'the service only ever reads batches of the own org and user of the caller (every query filters both); see assistant-edit.pg.spec.ts'),
  'POST /api/assistant-edit/batches/:id/cancel': skip('org-private', 'the service only ever reads batches of the own org and user of the caller (every query filters both); see assistant-edit.pg.spec.ts'),
  'POST /api/assistant-edit/batches/:id/undo': skip('org-private', 'the service only ever reads batches of the own org and user of the caller (every query filters both); see assistant-edit.pg.spec.ts'),
  'POST /api/assistant-edit-door/plan': skip('org-private', "only an assistant's edit credential reaches it (bound to one connection, org and address, re-checked per call); it only plans, for the person who connected, in that org; see assistant-edit.pg.spec.ts and mcp-call-credential.service.spec.ts"),
  'POST /api/assistant-edit-door/status': skip('org-private', "only an assistant's edit credential reaches it (bound to one connection, org and address, re-checked per call); it only plans, for the person who connected, in that org; see assistant-edit.pg.spec.ts and mcp-call-credential.service.spec.ts"),
  'POST /api/assistant-create/layers/osm': skip('org-private', 'only an assistant\'s create credential reaches it (bound to one connection, org and address, re-checked per call); the new layer is owned by that person in that org; see assistant-create.service.spec.ts and mcp-call-credential.service.spec.ts'),
  'POST /api/assistant-create/layers/geojson': skip('org-private', 'only an assistant\'s create credential reaches it (bound to one connection, org and address, re-checked per call); the new layer is owned by that person in that org; see assistant-create.service.spec.ts and mcp-call-credential.service.spec.ts'),
  'POST /api/assistant-create/layers/from-query': skip('org-private', 'only an assistant\'s create credential reaches it (bound to one connection, org and address, re-checked per call); the new layer is owned by that person in that org; see assistant-create.service.spec.ts and mcp-call-credential.service.spec.ts'),
  'GET /api/admin/custom-domains': skip('org-private', 'answers only on an install serving many organizations (404 otherwise); own-org-only is checked in custom-domain.service.spec.ts and isolation.hosts.pg.spec.ts'),
  'POST /api/admin/custom-domains': skip('org-private', 'answers only on an install serving many organizations; see custom-domain.service.spec.ts'),
  'POST /api/admin/custom-domains/:id/check': skip('org-private', 'needs DNS; see custom-domain.service.spec.ts'),
  'DELETE /api/admin/custom-domains/:id': skip('org-private', 'answers only on an install serving many organizations; see custom-domain.service.spec.ts'),
  'POST /api/org-invites/accept': skip('no-tenant-data', 'answers only at the invited org address, one refusal for every bad case; see isolation.hosts.pg.spec.ts'),
  'GET /api/org-memberships': skip('no-tenant-data', "answers for the verified token subject only, with slug and name of each of the login's own organizations, at the shared address or any org address; see isolation.hosts.pg.spec.ts"),
  'POST /api/public/org-finder': skip('no-tenant-data', 'answers only on the shared address app.<base>, with one reply whether or not the email matches; see src/org-finder/org-finder.spec.ts'),
  'GET /api/ogc/wmts': skip('org-private', 'signed-in WMTS answers only for layers the caller may read (resolveV3LayerAccess); covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/ogc/wmts/1.0.0/WMTSCapabilities.xml': skip('org-private', 'signed-in WMTS answers only for layers the caller may read (resolveV3LayerAccess); covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/ogc/wmts/tile/:layer/:style/:tms/:z/:row/:colExt': skip('org-private', 'signed-in WMTS answers only for layers the caller may read (resolveV3LayerAccess); covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/ogc/items/:itemId/wmts': skip('org-private', 'signed-in WMTS answers only for layers the caller may read (resolveV3LayerAccess); covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/ogc/items/:itemId/wmts/1.0.0/WMTSCapabilities.xml': skip('org-private', 'signed-in WMTS answers only for layers the caller may read (resolveV3LayerAccess); covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/ogc/items/:itemId/wmts/tile/:layer/:style/:tms/:z/:row/:colExt': skip('org-private', 'signed-in WMTS answers only for layers the caller may read (resolveV3LayerAccess); covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/public/ogc/wmts': skip('public-by-design', 'public WMTS serves only public layers inside the public tier boundary; covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/public/ogc/wmts/1.0.0/WMTSCapabilities.xml': skip('public-by-design', 'public WMTS serves only public layers inside the public tier boundary; covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/public/ogc/wmts/tile/:layer/:style/:tms/:z/:row/:colExt': skip('public-by-design', 'public WMTS serves only public layers inside the public tier boundary; covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/public/ogc/items/:itemId/wmts': skip('public-by-design', 'public WMTS serves only public layers inside the public tier boundary; covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/public/ogc/items/:itemId/wmts/1.0.0/WMTSCapabilities.xml': skip('public-by-design', 'public WMTS serves only public layers inside the public tier boundary; covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/public/ogc/items/:itemId/wmts/tile/:layer/:style/:tms/:z/:row/:colExt': skip('public-by-design', 'public WMTS serves only public layers inside the public tier boundary; covered by src/ogc-services/wmts specs, no HTTP probe yet'),
  'GET /api/ogc/wfs': skip('org-private', 'signed-in WFS resolves through FeatureServerAccessService (ItemsService.get and featureScopeFor), covered by src/ogc-services/wfs specs, no HTTP probe yet'),
  'POST /api/ogc/wfs': skip('org-private', 'signed-in WFS resolves through FeatureServerAccessService (ItemsService.get and featureScopeFor), covered by src/ogc-services/wfs specs, no HTTP probe yet'),
  'GET /api/ogc/items/:itemId/wfs': skip('org-private', 'signed-in WFS resolves through FeatureServerAccessService (ItemsService.get and featureScopeFor), covered by src/ogc-services/wfs specs, no HTTP probe yet'),
  'POST /api/ogc/items/:itemId/wfs': skip('org-private', 'signed-in WFS resolves through FeatureServerAccessService (ItemsService.get and featureScopeFor), covered by src/ogc-services/wfs specs, no HTTP probe yet'),
  'GET /api/public/ogc/wfs': skip('public-by-design', 'public WFS serves only public layers inside the public tier boundary; covered by src/ogc-services/wfs specs, no HTTP probe yet'),
  'GET /api/public/ogc/items/:itemId/wfs': skip('public-by-design', 'public WFS serves only public layers inside the public tier boundary; covered by src/ogc-services/wfs specs, no HTTP probe yet'),
  'GET /api/ogc/wms': skip('org-private', 'signed-in WMS resolves layers through the WFS service and FeatureServerAccessService; covered by src/ogc-services/wms specs, no HTTP probe yet'),
  'GET /api/ogc/items/:itemId/wms': skip('org-private', 'signed-in WMS resolves layers through the WFS service and FeatureServerAccessService; covered by src/ogc-services/wms specs, no HTTP probe yet'),
  'GET /api/public/ogc/wms': skip('public-by-design', 'public WMS serves only public layers inside the public tier boundary; covered by src/ogc-services/wms specs, no HTTP probe yet'),
  'GET /api/public/ogc/items/:itemId/wms': skip('public-by-design', 'public WMS serves only public layers inside the public tier boundary; covered by src/ogc-services/wms specs, no HTTP probe yet'),
  'GET /api/public/landing': pubList(),
  'GET /api/public/catalog.json': pubList(),
  'GET /api/public/embed-origins': pubList(),
  'GET /api/public/items': pubList({ query: { type: '=basemap' } }),
  'GET /api/public/items/:id': pub(),
  'GET /api/public/items/:id/layers/:layerId/aggregate': pub({ query: { agg: '=count' } }),
  'GET /api/public/items/:id/layers/:layerId/features': pub(),
  'GET /api/public/items/:id/layers/:layerId/features-page': pub(),
  'GET /api/public/items/:id/layers/:layerId/features-search': pub({ query: { q: '=open' } }),
  'GET /api/public/items/:id/layers/:layerId/filtered-extent': pub(),
  'GET /api/public/open/catalog': pubList(),
  'GET /api/public/open/indexing': pubList(),
  'GET /api/public/open/items/:id': pub(),
  'GET /api/public/open/items/:id/layers/:layerId/download': pub({ query: { format: '=csv' } }),
  'GET /api/public/items/:id/layers/:layerId/geojson': pub(),
  'GET /api/public/items/:id/layers/:layerId/tile/:z/:x/:y.mvt': pub(),
  'GET /api/public/items/:id/layers/:layerId/tilejson.json': pub(),
  'GET /api/public/items/:id/proxy': pub({
    params: { id: 'service:private' },
    ...NO_CONTROL('the service has no upstream URL here'),
  }),
  'GET /api/public/items/:id/proxy/*': pub({
    params: { id: 'service:private' },
    ...NO_CONTROL('the service has no upstream URL here'),
  }),
  'GET /api/public/csw': pubList({ query: { service: '=CSW', request: '=GetRecords' } }),
  'GET /api/public/ogc': pubList(),
  'GET /api/public/ogc/api': pubNone(),
  'GET /api/public/ogc/conformance': pubNone(),
  'GET /api/public/ogc/collections': pubList(),
  'GET /api/public/ogc/collections/:id': pub({
    ...NO_CONTROL('collection ids carry a layer suffix the probe does not build'),
  }),
  'GET /api/public/ogc/collections/:id/items': pub({
    ...NO_CONTROL('collection ids carry a layer suffix the probe does not build'),
  }),
  'GET /api/public/ogc/collections/:id/items/:featureId': pub({
    params: { featureId: 'feature' },
    ...NO_CONTROL('collection ids carry a layer suffix the probe does not build'),
  }),
  'GET /api/public/ogc/collections/:collectionId/tiles': pub({
    ...NO_CONTROL('collection ids carry a layer suffix'),
  }),
  'GET /api/public/ogc/collections/:collectionId/tiles/:tmsId': pub({
    params: { tmsId: '=WebMercatorQuad' },
    ...NO_CONTROL('collection ids carry a layer suffix'),
  }),
  'GET /api/public/ogc/collections/:collectionId/tiles/:tmsId/:tileMatrix/:tileRow/:tileCol': pub({
    params: { tmsId: '=WebMercatorQuad' },
    ...NO_CONTROL('collection ids carry a layer suffix'),
  }),
  'GET /api/public/ogc/collections/:collectionId/tiles/:tmsId/tilejson.json': pub({
    params: { tmsId: '=WebMercatorQuad' },
    ...NO_CONTROL('collection ids carry a layer suffix'),
  }),
  'GET /api/public/ogc/collections/catalog': pubList(),
  'GET /api/public/ogc/collections/catalog/items': pubList(),
  'GET /api/public/ogc/collections/catalog/items/:recordId': pub({
    params: { recordId: 'data_layer:private' },
  }),
  'GET /api/public/ogc/records': pubList(),
  'GET /api/public/ogc/records/:recordId': pub({ params: { recordId: 'data_layer:private' } }),
  'GET /api/public/ogc/aardvark/:itemId.json': pub(),
  'GET /api/public/ogc/citation/:itemId.bib': pub(),
  'GET /api/public/ogc/citation/:itemId.jsonld': pub(),
  'GET /api/public/ogc/citation/:itemId.ris': pub(),
  'GET /api/public/ogc/styles': pubList(),
  'GET /api/public/ogc/styles/:styleId': pub({
    params: { styleId: 'data_layer:private' },
    ...NO_CONTROL('style ids carry a layer suffix'),
  }),
  'GET /api/public/ogc/styles/:styleId/metadata': pub({
    params: { styleId: 'data_layer:private' },
    ...NO_CONTROL('style ids carry a layer suffix'),
  }),
  'GET /api/public/ogc/tileMatrixSets': none(),
  'GET /api/public/ogc/tileMatrixSets/:tmsId': none({ params: { tmsId: '=WebMercatorQuad' } }),
  'GET /api/public/stac': pubList(),
  'GET /api/public/stac/api': pubNone(),
  'GET /api/public/stac/conformance': pubNone(),
  'GET /api/public/stac/collections': pubList(),
  'GET /api/public/stac/collections/:collectionId': pubList({
    params: { collectionId: '=rasters' },
  }),
  'GET /api/public/stac/collections/:collectionId/items': pubList({
    params: { collectionId: '=rasters' },
  }),
  'GET /api/public/stac/collections/:collectionId/items/:itemId': pub({
    params: { collectionId: '=rasters', itemId: 'tile_layer:private' },
    ...NO_CONTROL('no raster seeded'),
  }),
  'GET /api/public/stac/search': pubList(),
  'POST /api/public/stac/search': pubList({ body: () => ({}) }),
  'POST /api/feedback': skip('no-tenant-data', 'anonymous feedback form; sends mail'),
  'POST /api/areas-of-interest': skip(
    'no-tenant-data',
    "What's Here area resolve (#796): stores a shape only and reads no table. In many-org mode the row is tagged with, and locked to, the caller's org (or the public item's); area-of-interest.pg.spec.ts covers the lock, area-of-interest.service.spec.ts the rest",
  ),
  'POST /api/whats-here/report': skip(
    'public-by-design',
    "What's Here PDF (#796): needs Chromium. Reads each layer through items.get + featureScopeFor, or public items only when anonymous; whats-here-report.service.spec covers both",
  ),
  'GET /api/routing/status': skip(
    'public-by-design',
    'Travel time (#857): says whether routing data is built and the engine answers. Reads one install-wide setting row, no org data',
  ),
  'POST /api/routing/isochrone': skip(
    'public-by-design',
    'Travel time (#857): shapes only, drawn by the routing engine from public map data. Reads no table; the client registers the shape as an area of interest, which has its own org lock. routing.spec.ts covers the checks',
  ),
  'POST /api/routing/route': skip(
    'public-by-design',
    'Route question: the road line between stops, drawn by the routing engine from public map data. Reads no table. A signed-in person may ask; an anonymous caller only for a question of a public form, which the service checks; routing.spec.ts covers both',
  ),
  'POST /api/whats-here/aggregate': skip(
    'public-by-design',
    "What's Here combined aggregate: the same per layer reads as the PDF (items.get + featureScopeFor when signed in, public items with the public tier clip when anonymous), one entry per layer; whats-here-report.service.spec covers both and that one unreadable layer does not stop the rest",
  ),

  // ---------------------------------------------------------------- users, keys, preferences
  'GET /api/users': list(),
  'GET /api/users/me': list(),
  'PATCH /api/users/me': own({ body: () => ({ firstName: 'Bee' }) }),
  'GET /api/users/me/api-keys': list(),
  'POST /api/users/me/api-keys': own({ body: () => ({ name: 'B extra key' }) }),
  'DELETE /api/users/me/api-keys/:id': write({
    params: { id: 'apiKey' },
    expect: [401, 404],
    reason: "answers 401 for any key that is not the caller's",
  }),
  'GET /api/users/me/notification-preferences': list(),
  'PUT /api/users/me/notification-preferences': own({
    body: () => ({ type: 'share_created', channel: 'email', enabled: false }),
  }),
  'POST /api/field/queue-manifest': own({
    body: () => ({ deviceFingerprint: 'device-b', manifest: [] }),
  }),
};

/** Default fixture refs for path parameters, by name. */
export const DEFAULT_PARAMS: Record<string, Ref> = {
  id: 'data_layer:private',
  itemId: 'data_layer:private',
  mapId: 'map:private',
  serviceItemId: 'service:private',
  collectionId: 'data_layer:private',
  childItemId: 'data_layer:org',
  layerId: '=sites',
  fid: 'feature',
  featureId: 'feature',
  attId: 'attachment',
  threadId: 'thread',
  commentId: 'reply',
  drawingId: 'drawing',
  snapshotId: 'snapshot',
  userId: 'user:contributor',
  jobId: 'job:import',
  runId: 'job:script',
  packageId: 'job:offline',
  exportId: 'job:export',
  areaId: '=area-1',
  z: '=0',
  x: '=0',
  y: '=0',
  gx: '=0',
  gy: '=0',
  tileMatrix: '=0',
  tileRow: '=0',
  tileCol: '=0',
};

export const OK_STATUSES = OK;

// ---------------------------------------------------------------------
// Which non-GET routes stay open while an org is `read_only` (RB-12).
//
// Everything that is not a plain read (GET, HEAD, OPTIONS) is refused
// with 403 `org_read_only` unless it is listed here AND its handler
// carries `@AllowWhenReadOnly()`. org-state-routes.spec.ts fails when
// the two disagree, so every route is classified once, here, in review.
// A route that only reads but is a POST because the query is in the
// body belongs here, or a read-only org cannot use maps or ArcGIS Pro.
//
// Data export is open too: the org export routes (create, download
// link, delete) are listed below.
// ---------------------------------------------------------------------
const READ = 'a POST that only reads (the query is in the body); a read-only org must still use maps, reports, print and ArcGIS Pro';
const OWN = 'deleting your own data is allowed so an org can get under its limits';
const PROFILE = 'sign-in, profile and personal settings of the person, not org data';
const CANCEL = 'stopping a job helps the org and writes nothing new';
const DEVICE = 'a field device reports what it holds; refusing it would hide stuck edits';
const PRESENCE = 'viewing a map live is a read';
const SEND_OUT = 'sending a copy of the org to ArcGIS changes none of the org content; the job rows are bookkeeping';
const MAP_BOOK = 'downloading or removing a map book that was already made changes no org content';
const EXPORT = 'an org must always be able to take its data out, and to remove the finished export';

export const ALLOWED_WHEN_READ_ONLY: Record<string, string> = {
  'POST /api/admin/diagnostics/bundle': READ,
  'POST /api/admin/notifications/templates/preview': READ,
  'POST /api/admin/import-ago/preview': READ,
  'POST /api/items/:id/layers/:layerId/restore/summary': READ,
  'POST /api/items/:id/layers/:layerId/restore/changes': READ,
  'POST /api/items/:id/layers/:layerId/restore/sessions': READ,
  'POST /api/items/:id/layers/:layerId/restore/searches/:sid/summary': READ,
  'POST /api/items/:id/layers/:layerId/restore/searches/:sid/changes': READ,
  'POST /api/admin/export-ago/oauth/start': SEND_OUT,
  'POST /api/admin/export-ago/oauth/callback': SEND_OUT,
  'POST /api/admin/export-ago/jobs/:id/plan': SEND_OUT,
  'POST /api/admin/export-ago/jobs/:id/run': SEND_OUT,
  'POST /api/admin/export-ago/jobs/:id/cancel': SEND_OUT,
  'POST /api/geocode/probe-arcgis': READ,
  'POST /api/items/derived-layer:preview': READ,
  'POST /api/items/app-package/preview': READ,
  'POST /api/items/app-package/check': READ,
  'POST /api/items/:id/report': READ,
  'POST /api/source-fingerprints/lookup': READ,
  'POST /api/networks/:id/trace': READ,
  'POST /api/reports/preview': READ,
  'POST /api/items/:id/layers/:layerId/expressions/evaluate': READ,
  'POST /api/geoservices/tokens/generateToken': READ,
  'POST /api/geoservices/rest/services/:service/FeatureServer/:layer/query': READ,
  'POST /api/geoservices/rest/services/:service/FeatureServer/queryDomains': READ,
  'POST /api/stac/search': READ,
  'POST /api/public/stac/search': READ,
  'POST /api/postgis-live/:serviceItemId/features': READ,
  'POST /api/postgis-live/:serviceItemId/probe': READ,
  'POST /api/postgis-live/test-connection': READ,
  'POST /api/services/probe': READ,
  'POST /api/print/render': READ,
  'POST /api/print/consume-render-token': READ,
  'POST /api/print/internal/load-job': READ,
  'POST /api/map-books/internal/load-job': READ,
  'POST /api/whats-here/report': READ,
  'POST /api/routing/isochrone': READ,
  'POST /api/routing/route': READ,
  'POST /api/whats-here/aggregate': READ,
  'POST /api/tile-layer/check-space': READ,
  'DELETE /api/items/:id': OWN,
  'DELETE /api/items/:id/purge': OWN,
  'DELETE /api/items/:id/layers/:layerId/features/:fid': OWN,
  'DELETE /api/items/:id/layers/:layerId/features/:fid/attachments/:attId': OWN,
  'DELETE /api/items/:id/features/:fid': OWN,
  'PATCH /api/users/me': PROFILE,
  'POST /api/users/me/api-keys': PROFILE,
  'DELETE /api/users/me/api-keys/:id': PROFILE,
  'PUT /api/users/me/notification-preferences': PROFILE,
  'POST /api/analysis-jobs/:jobId/cancel': CANCEL,
  'POST /api/import-jobs/:jobId/cancel': CANCEL,
  'POST /api/travel-time-jobs/:id/cancel': CANCEL,
  'POST /api/map-books/:id/cancel': CANCEL,
  'POST /api/map-books/:id/download-link': MAP_BOOK,
  'DELETE /api/map-books/:id': MAP_BOOK,
  'POST /api/scripts/runs/:runId/cancel': CANCEL,
  'POST /api/admin/import-ago/run/:id/cancel': CANCEL,
  'POST /api/admin/jobs/:id/cancel': CANCEL,
  'POST /api/field/queue-manifest': DEVICE,
  'POST /api/realtime/maps/:mapId/presence/heartbeat': PRESENCE,
  'POST /api/realtime/maps/:mapId/presence/ticket': PRESENCE,
  'POST /api/realtime/maps/:mapId/presence/drawings-ticket': PRESENCE,
  'POST /api/realtime/maps/:mapId/presence/leave': PRESENCE,
  'POST /api/org-exports': EXPORT,
  'POST /api/org-exports/:id/download-link': EXPORT,
  'DELETE /api/org-exports/:id': EXPORT,
  'DELETE /api/realtime/maps/:mapId/presence/:connectionId': PRESENCE,
};
