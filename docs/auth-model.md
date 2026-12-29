# Auth Model

## Identity provider: Keycloak

Keycloak is the source of truth for authentication. It handles sign-up,
sign-in, password reset, 2FA, social login, and SSO. GratisGIS apps never
see passwords.

### Realm + Clients

Realm: `gratis-gis`

Clients:

| client-id | kind | used by |
| --- | --- | --- |
| `portal-web` | public (PKCE) | Next.js portal frontend |
| `portal-api` | bearer-only | NestJS API (validates JWTs) |
| `qgis-plugin` | public (PKCE, native redirect, `offline_access`) | QGIS plugin; reconciled by `infra/deploy.sh` |
| `arcgis-pro-addin` | public (PKCE, loopback redirect `http://127.0.0.1:*`, `offline_access`) | ArcGIS Pro add-in. Optional: created by `infra/deploy.sh` / `restore-golden.sh` only when `ENABLE_ARCGIS_PRO_ADDIN=1`, from `infra/keycloak/optional/arcgis-pro-addin.json`; never created on a fresh realm import |
| `field-app` | public (PKCE, native redirect `gratisgis://auth-callback`, `offline_access`) | Android field app (`docs/mobile-field-app.md`). Redirect list is reconciled by `deploy.sh` / `restore-golden.sh` to the native scheme only |

`portal-api` checks issuer, signature, and `azp` (authorized party /
client id) against an allowlist of the portal fronts above
(`portal-web`, `field-app`, `qgis-plugin`, and `arcgis-pro-addin` when `ENABLE_ARCGIS_PRO_ADDIN=1`). Keycloak omits `aud` on
access tokens by default, so passport-jwt audience checking is not
used. Operators can override the list with `JWT_ALLOWED_AZP`
(comma-separated). Service-account clients such as `portal-api-admin`
are not on the default list. portal-api uses that client for
Keycloak's admin API. The demo's pre-snapshot purge
(`infra/cleanup-non-admin.mjs`, run by `snapshot-golden.sh`) also
calls portal-api with a `portal-api-admin` client-credentials token.
That call is refused unless `JWT_ALLOWED_AZP` lists
`portal-api-admin` along with the defaults, for example
`JWT_ALLOWED_AZP=portal-web,field-app,qgis-plugin,arcgis-pro-addin,portal-api-admin`.

The purge fails closed when it is refused.

An explicit `JWT_ALLOWED_AZP` replaces the default list entirely, so `ENABLE_ARCGIS_PRO_ADDIN=1` does not add the add-in to it: list `arcgis-pro-addin` yourself, or the add-in gets 401. The API logs a warning at startup when the flag is on and the list leaves it out.

## Token Flow

1. User clicks "Sign in" in `portal-web`.
2. `next-auth` redirects to Keycloak's authorization endpoint (PKCE).
3. On return, `next-auth` exchanges the code for an access + refresh token.
4. `portal-web` server components forward the access token to `portal-api`
   as `Authorization: Bearer <jwt>`.
5. `portal-api` validates the JWT signature against Keycloak's JWKS and
   extracts claims.

## Required JWT Claims

| claim | meaning |
| --- | --- |
| `sub` | Keycloak user id: becomes `user.id` for a user created on first sign-in. Seeded users keep their own id. |
| `preferred_username` | `user.username`. The local row is found by this, not by `sub`. |
| `email` | → `user.email` |
| `name` | → `user.full_name` |
| `org` (custom) | Organization slug: mapped to `user.org_id`, re-checked on every sign-in |
| `org_role` (custom) | `viewer` \| `contributor` \| `admin` |

Org assignment and org-role are set in Keycloak via user attributes. The
portal-api `AuthSyncService` reads them from the token and updates the
local `User` row when they change, so a role or org change in Keycloak
takes effect at the next sign-in. Developer notes on the sign-in
rules are in [org-creation.md](org-creation.md).

Keycloak 26 drops attributes that the realm's user-profile schema does
not declare. `deploy.sh`, `restore-golden.sh` and the NAS bootstrap
declare `org` and `org_role` on every run.

## Authorization in the API

NestJS uses a global `JwtAuthGuard` (backed by `passport-jwt`). Each request
gets a typed `AuthUser` injected:

```ts
type AuthUser = {
  id: string;        // user.id
  orgId: string;
  orgRole: 'viewer' | 'contributor' | 'admin';
  groupIds: string[]; // cached per request, resolved from DB
};
```

Access decisions are delegated to `sharing.service.canRead(user, item)` etc.,
implementing the algorithm in `data-model.md`.

## API keys (machine-to-machine)

A 5 minute access token is unusable for a script, so unattended
clients (cron, notebooks, CI, the MCP server) authenticate with a
personal API key instead. Users mint keys at Profile -> API keys;
they are sent as an ordinary `Authorization: Bearer <token>` to
portal-api, which Caddy routes without passing through the web tier.

- Format `ggk_<43 chars base64url>`: a scheme marker plus 32 bytes of
  entropy. The marker lets the auth guard route the credential, lets
  secret scanners match a fixed prefix, and tells a human what they
  are holding.
- Stored as SHA-256, never encrypted and never recoverable. The token
  is shown once at creation. A database dump yields no usable keys.
  This is deliberately unlike `item_credential`, whose secrets must
  be decrypted to forward upstream.
- A key resolves to the same AuthUser its owner gets from a JWT, so
  sharing, geo limits, and capabilities run through one code path.
- Two key-only restrictions, enforced in the auth layer:
  `/admin/*` is refused for any key (AdminGuard checks role, so an
  admin's leaked key would otherwise carry user management and
  backup/restore), and a `read_only` key is refused on any unsafe
  HTTP method. Keys also cannot mint or revoke keys, since minting a
  credential from a credential is an escalation path.
- Unlike the JWT path, key resolution checks the owner itself
  (`deleted_at`, `auto_disable_at`, and whether the account is
  disabled): a long-lived key never revisits Keycloak, so it would
  otherwise outlive the account that owns it. Disabling an account
  revokes its keys.

## ArcGIS Pro and QGIS tokens

ArcGIS Pro and QGIS sign in through
`/api/geoservices/tokens/generateToken` with a password or a personal
API key. The token they get back is signed by portal-api with HMAC
(`src/auth/esri-token.ts`) and lasts at most 60 minutes. A token from a
password stands for the whole user.

Some older ArcGIS clients send the password in the query string of that
request. The shipped Caddyfile removes the `password` and `token`
parameters from its access log, and the API keeps no request log. If you
add your own logging in front of the portal, remove them there too.
A personal API key is the better credential for desktop clients: it can
be revoked on its own and never stands for the account password.

- The signing key is derived (HKDF, label per purpose) from
  `GRATIS_SIGNING_SECRET`. Only portal-api reads it. On a server
  install only the portal-api service gets it; on a NAS it is not in
  the reduced env files of chromium and the point-cloud worker.
- `bootstrap.sh` and the NAS bootstrap generate it for a new install.
  `deploy.sh` and the NAS bootstrap add it to an older install on the
  next run. Until then the API signs with the MinIO secret, as before,
  and logs a warning at startup.
- With `NODE_ENV=production` the API refuses to start when the secret
  it would sign with is empty or a well-known placeholder.
- Changing the secret signs ArcGIS Pro and QGIS out. They ask the user
  to sign in again. Nothing else is affected.
- Upload handles and the one-minute print read credential still derive
  their keys from the MinIO secret.

## Session Security

- Access token TTL: 5 minutes
- Web sessions: the realm sets `ssoSessionIdleTimeout` to 1 hour and
  `ssoSessionMaxLifespan` to 10 hours, so the web refresh token stops
  working after an hour idle or ten hours in total. The portal cookie
  has its own lifetime (`docs/operations/session.md`).
- Native clients (`qgis-plugin`, `field-app`) request `offline_access`
  and get Keycloak offline sessions instead. By default they idle out
  after 30 days of not being used and have no hard maximum. An admin
  changes both in Admin > Sign-in ("Phone and plugin sign-ins"): the
  idle limit (1 to 365 days) and an optional maximum from the first
  sign-in (up to 730 days, off by default). The realm template starts
  new installs at 30 days idle. Deploys no longer reset the value.
  Keycloak checks these limits when a session is next refreshed, so a
  shorter limit also applies to sign-ins that already exist. A phone
  that is offline when its limit passes keeps its queued work and asks
  for a sign-in when it is next online.
- `offline_access` is part of the realm's default role, so every user
  can start an offline session, including users created after the
  deploy. `deploy.sh`, `restore-golden.sh` and the NAS bootstrap add it
  to the default role on every run.
- Per-device revocation is per offline session: each native sign-in is
  its own offline session, listed and revocable per user in the Keycloak
  admin console and Admin REST API. There is no device-id claim and no
  portal-side device registry.
- CSRF: `portal-web` uses `next-auth`'s built-in CSRF protection for its
  own routes; API calls carry bearer tokens (not cookies), so no CSRF
  concern on the API.
- CORS: portal-api answers cross-origin browsers per route
  (`src/common/cors.ts`). `/api/public/*` and `/health` allow any
  origin for GET/HEAD/OPTIONS by default, because the open-data
  endpoints exist to be loaded into other sites' map pages. An install
  that is only reachable inside a company network can narrow that with
  `PUBLIC_CORS_ORIGINS`: `off` sends no cross-origin headers on those
  routes, or a comma list of origins (`https://maps.example.org`) lets
  only those sites read them. Empty or `*` keeps any origin. A value
  that is none of these stops portal-api at startup with a message.
  Every other route allows only
  the origins in `CORS_ALLOWED_ORIGINS`, empty by default: the portal
  UI is same-origin behind Caddy in prod and goes through the BFF in
  dev, so nothing first-party needs an entry. Credentials are never
  allowed, so a cookie cannot ride a cross-origin call even if one
  were ever introduced.

## When an identity provider turns someone off

Sign-in through an external provider (Microsoft Entra, Okta, Google,
and so on) is brokered: Keycloak sends the person to the provider, then
keeps its own session and tokens. Keycloak does not ask the provider
again when it refreshes a token. So disabling the person at the provider
stops **new** sign-ins through that provider, and nothing else:

| What the person holds | Still works after the provider disables them |
| --- | --- |
| Access token (5 minutes) | Until it expires |
| Web session (Keycloak idle 1 hour, 10 hours total, plus the portal cookie) | Until the idle or total limit, then a new sign-in is needed and the provider refuses it |
| Phone or plugin sign-in (offline session) | Until the idle limit (30 days by default) or the optional maximum, as long as it is used often enough to keep refreshing |
| API key | Until the key is revoked or its owner is disabled in GratisGIS |

The immediate cut-off is on the GratisGIS side. In Admin > Users, turn
the member off. That sets the member's disabled flag, which the API
checks on every request (within about 10 seconds, the length of the
user cache), revokes their API keys, and turns off the matching
Keycloak account so token refreshes fail.

Practical rule for an organization that signs in through a provider:
when someone leaves, disable them at the provider **and** in Admin >
Users. If that second step might be forgotten, shorten the phone and
plugin idle limit, and set a maximum, in Admin > Sign-in. There is no
automatic sync of provider-side disables yet; it would need group or
user events from the provider (SCIM or a periodic check) and is not
built.

### Provider account check (off by default)

The fix for the gap above: when a person who signed in through a provider
uses the portal, the portal redeems the refresh token their own provider gave
at sign-in and acts on the answer. An admin switches it on for one sign-in
method in Admin, Sign-in (it needs the sign-in app's client secret, entered
once). `GRATIS_PROVIDER_CHECK=off` forces it off everywhere; the variable
cannot turn it on. It is built for Microsoft Entra, so only Entra is
supported. The first real Entra test (Dec 29, 2026) failed and the cause was fixed;
run the real test again (disable a user, revoke sessions, expire the client
secret) on the fixed release before relying on it.

- A good answer within the last 2 minutes is served at once. Between 2 and 15
  minutes the request is served and the provider is asked in the background.
  After 15 minutes, or for a person never asked, the provider is asked first.
  After a try that could not tell, the same person is not asked again for a
  minute; requests are served from the last state meanwhile.
- The check goes by the person. Someone with a stored provider token for a
  method that is on is checked on every kind of access: a Keycloak sign-in by
  any method, an API key, an Esri token, an assistant or AI credential, a
  custom-address session. The emergency admin's password sessions and keys are
  the one exception, so they work when the provider is down.
- **Disabled or deleted** at the provider: the account is turned off the way an
  admin does it (API keys revoked, Keycloak account off), and the request is
  refused with `account_disabled`. Turning the person back on at the provider
  does not turn the portal account back on; an admin does that in Users.
- **Sessions ended** (Revoke sessions), **sign in again** (MFA, a sign-in
  frequency rule, a policy block): the person's Keycloak sessions end (browser
  and phone) and the request is refused with `provider_signin_required`. The
  account stays on and API keys stay valid, so someone who only lost a phone
  is not cut off for good. Phones read this as signed out, never as removed,
  and keep unsent work.
- **Provider unreachable, or an answer not understood**: the last state stands
  until the per-person limit, which an admin sets per method (12 hours to 14
  days, default 72 hours, or none). The limit counts from the later of the
  last good answer and the person's last real sign-in at the provider
  (`auth_time`); single sign-on with an old session does not move it, and a
  fresh sign-in always does, so a check that cannot work never locks out
  someone who is still on. At the limit the person's sessions end once, so a
  phone asks them to sign in again, and a key owner's keys are refused until
  their next good check. Only a real token answer counts as "account on".
- **Signing in again after a revoke or a password reset**: the portal keeps its
  own copy of the provider token, taken for the person's sign-in at the time
  (Keycloak's `auth_time`). When someone signs in through the method again, a
  fresh copy is taken before the check uses it, so an old, revoked token cannot
  sign out the new sign-in. Before the old copy is replaced it is asked about
  once. If the provider says the account is disabled, it is turned off. If it
  says the sessions were ended (or asks for a sign-in after a good answer), only
  the person's sessions that began before the newest sign-in are ended, online
  and offline, so a lost phone is cut off and the new sign-in stays; if Keycloak
  cannot do that one by one, or if the old copy has no recorded sign-in (stored
  by an earlier release), all sessions end and every access token already issued
  is refused too. While the check itself is not working (a wrong secret), the
  old copy is kept; an "expired" answer is treated like "sessions ended". An access token a cut-off phone
  already holds is refused from then on, not left to run out (at most five
  minutes by default). If the provider cannot be asked about the old copy, it
  is kept and asked again at the next try (every five minutes). If a fresh copy
  cannot be taken,
  an answer about the older copy does not end the newer sign-in; it is held. A
  phone that signed in earlier is checked with the newest copy and stays signed
  in as long as the provider says the account is on. Each "off", "sessions ended"
  and "sign in again" answer is written to the server log (the AADSTS number, no
  names).
- **"Sign in again" when no good answer has followed the person's sign-in**:
  the sessions are not ended. The refresh comes from the server's address with
  no device, so a conditional access rule (trusted locations, compliant
  device) can refuse it while the person's own sign-in passes; ending sessions
  would then sign everyone out again and again. The answer is held (state
  "held", the provider is asked about that person at most every 15 minutes)
  until the time limit, a warning is logged and the card shows the answer. A
  "sign in again" after a good answer (sign-in frequency, MFA asked again)
  still ends the sessions. A disabled account answers "off", which is never
  held.
- **A check that is switched on but never works** (the provider answers
  something the portal does not understand, or the client secret or address
  is wrong): the person keeps access only until the same limit, then signs in
  again; a working sign-in resets it. The check does not lock anyone out
  sooner, because a wrong setting would then lock out everyone. Instead it is
  loud. The card is red from the first try that gets no good answer, it shows
  the provider's last answer (status, error word and AADSTS number, never a
  token, a secret or the description text), admins are emailed with the same
  reason (the client secret is named only when the answer is about it), and the
  server log has a warning naming the reason. If the portal cannot read the method from Keycloak at all
  (the admin call fails), that counts as the provider being unreachable, is
  not remembered, and is tried again after a minute. Until it works, a disabled
  person is not cut off quickly, so do not rely on it.
- Someone with no stored token yet (they only use an API key, ArcGIS Pro or a
  password since the switch went on) is tied to the method of their last
  accepted provider sign-in, and their limit counts from when the switch was
  turned on. The card lists key owners with no captured token. Tell them to
  sign in with the provider once within the limit; their next provider sign-in
  captures a token and the background checks then keep their keys working.
  A password sign-in never extends the limit, only a sign-in through the checked
  method does.
- The deploy script (`infra/keycloak/reconcile-sign-in.py`, also run by the NAS
  start) puts the broker `read-token` role into the realm's default role, so
  people can read their own stored token. The portal's own Keycloak account
  cannot (no manage-clients, on purpose), so the switch refuses with "Run the
  deploy script once, then try again" until it has run. Keycloak keeps no
  provider token for a method until an admin switches the check on for it, so
  the role gives nobody anything before then.
- If the check itself is not working (the client secret expired, the endpoint
  cannot be read) the panel shows it in red and the admins get one email.
- To cut someone off, disable them at the provider and select Revoke sessions.
  A password reset alone does not end refresh tokens from passwordless or
  federated sign-ins (Microsoft's refresh token page lists which sign-ins a
  password change or admin reset revokes).
- A phone that stays offline keeps showing the data it already downloaded until
  it reconnects. Use the device manager's wipe for a phone that must be cleared
  at once, or `clear_on_revoke` (docs/mobile-device-management.md).
- The portal keeps each person's provider refresh token and the sign-in app's
  client secret encrypted with the credential key, in `provider_token` and
  `provider_check_secret`, both covered by key rotation. Turning the check on
  also means Keycloak's own database holds the providers' tokens for the people
  who sign in (stored tokens must be on for the portal to capture them), so
  encrypt Keycloak's disk and its backups. Switching the check off turns Keycloak's
  token storage off for the method and can delete the portal's own copies; tokens
  Keycloak already stored are not deleted by the portal. Switching off also
  turns "Store tokens" off for the method, so if someone turned it on by hand in
  Keycloak for another purpose, it goes off too. If Keycloak cannot be reached
  at that moment the panel says so, and saving again tries again. Keep the method's scopes
  minimal (openid, email, profile and offline_access): any extra scope, such as
  mail access, would end up in a token every signed-in person can read.
- People who own an API key but have no captured token cannot be checked; the
  panel counts them. Reaching one of them needs the person to sign in once
  through the provider after the check is on.

## Offline Auth (field app)

The field app holds its access and offline refresh tokens in
Keystore-backed storage plus the last-synced user snapshot. While
offline it reads `exp` and the identity claims from the access token
without verifying the signature: the token arrived from Keycloak over
TLS, and an attacker who can tamper with the token store could replace
a cached JWKS in the same write, so on-device verification would
protect nothing. The server is the verifier. A past `exp` means
"refresh when next online"; queued work is unaffected until then.

## Provider sign-in only (one organization)

On an install that serves one organization an admin can require sign-in
through one identity provider ([setup](sign-in-providers.md)). The rule is
enforced in the API, not in the Keycloak browser flow, so it holds for
every client at once:

- `JwtStrategy.validate` compares the token's `idp_alias` claim (the
  Keycloak session note `identity_provider`, present on every portal
  client) with the organization's `sign_in_provider_only` alias. A password
  sign-in has no `idp_alias`. A mismatch is a 401 on the same request, so a
  session open when the switch is turned on ends at its next call. The
  setting is read through a cache of about 15 seconds.
- One local admin (`break_glass_user_id`) is exempt. Its requests are
  written to the admin audit log (`admin.security`, target `break_glass`),
  and an optional address list (`break_glass_allowed_ips`, addresses or
  CIDR ranges, judged on the request address) limits where it may sign in.
  It cannot create API keys.
- `/api/geoservices/tokens/generateToken` refuses a password for everyone
  but that account. An API key as the password is unaffected. A token made
  from a password earlier is refused when it is read back.
- API keys can be created, and assistant connections approved, only by a
  person who signed in through the provider, so a password session cannot
  leave a credential that skips it. Ones that already exist keep working
  until revoked or expired; the Admin panel counts them and can revoke them.
- The exemption of the emergency account holds only while it is still an
  active admin (checked when the policy is read, not only when saved).
- Keycloak's own routes to a provider identity are closed while on. The
  account page is switched off for users at install and upgrade time (not
  by the switch): `manage-account-links` is taken out of the
  `manage-account` role and `manage-account` out of the realm's default
  role, by `infra/keycloak/reconcile-sign-in.py` using the Keycloak master
  admin, because the portal's own Keycloak account is deliberately not
  allowed to change roles. The default role is read from the realm, since
  a templated install names it `viewer`. The switch itself replaces the
  method's first-login flow with one that only creates new users (it
  fails for an existing user instead of linking after a password), sets
  `resetPasswordAllowed` to false, and checks the account page is already
  off: if not, it refuses with a message naming `./infra/deploy.sh`.
  Turning on is also refused while anyone holds the account role directly
  or through a group, and the same holders are logged when the requirement is forced by the environment. Turning it off puts back only the flows. Password users keep Change password and Set up an authenticator app on their Profile page (Keycloak's built-in actions, which need neither role).
- The portal's sign-in page sends `kc_idp_hint=<alias>` (from
  `portal-info` `auth.providerOnly`). It never changes the realm's browser
  flow. Operators can force it with `GRATIS_SIGN_IN_PROVIDER_ONLY=<alias>`,
  `GRATIS_BREAK_GLASS_USER` and `GRATIS_BREAK_GLASS_IPS`, or force it off
  with `GRATIS_SIGN_IN_PROVIDER_ONLY=off`.
- With `GRATIS_TENANCY=multi` the check is off and the setting is not
  offered; hosted sign-in is routed by address instead.

## Future

- SAML realm aliases for enterprise SSO

Admin actions are already audited (Admin -> Audit).

## Clipping a layer by a boundary

A layer in a map can be clipped by a boundary item of the same
organization (`?clip=`). The clip is part of how the map author scopes
the layer, so people who can read the layer see it clipped even when they
cannot open the boundary item itself. Anyone in the organization who can
read a layer can ask for it clipped by any boundary item of that
organization. Do not treat a private boundary as hidden from members who
can read the layers it clips.
