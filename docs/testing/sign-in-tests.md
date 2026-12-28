# Sign-in tests

What was tested about signing in through Microsoft Entra ID and other
identity providers, on which version, and what is still open. Read
[README.md](README.md) first.

## S1. Real Entra ID on a fresh Azure install (2026-12-27)

**Version.** Commit `d2881361`, on an install made from the Azure template on a
real subscription (see [azure-tests.md](azure-tests.md)), against a real Microsoft
Entra ID tenant used only for testing. Single organization install. Phones were
not part of this test. The sign-in screens, the group role rules, the emergency
admin rules and the provider account check were all changed after this commit
(see "What changed since" below), so S1 describes how the portal behaved then, not
how the current code behaves with Entra.

**Passed.**

- Adding Microsoft as a sign-in method and signing in through it.
- Group to role mapping: a new person in the mapped contributors group signed in
  and got Contributor, with no Admin menu. A mapping needed hand changes on the
  sign-in service first (below).
- Linking an existing admin account to Entra through the "account already
  exists" step with the existing password.
- Turning on "Require your identity provider" with an emergency admin. The emergency
  admin signed in with a password; an open password session was cut off and the API
  answered 401 with the real message (the web page showed a generic error, below).
- A person turned off in Admin > Users lost access within about 30 seconds, and a
  fresh Microsoft sign-in by that person was refused at the sign-in service.

**Timing of what Entra itself does** (a test app with its own credentials, one
person signed in once, tokens kept in memory and discarded):

| Change at Entra | What happened |
| --- | --- |
| Account disabled | Renewing the person's sign-in was refused 5 seconds later (`AADSTS50057`, "The user account is disabled."). Microsoft Graph showed the account disabled within 15 seconds. |
| All sessions revoked | Renewing was refused at once (`AADSTS50173`). |
| Admin password reset | Renewing still worked. |
| Person removed from a group | The next renewed ID token (checked every 15 seconds) no longer listed the group, within 15 seconds. |

**What this showed about leavers.** With the portal's session settings of that
commit (access token 5 minutes, web session 1 hour idle or 10 hours in total, phone
and plugin sign-ins 30 days idle), a person disabled at Entra could keep working in
an open portal session: 15 minutes after the account was disabled it still worked.
Entra itself cuts a disabled person off within seconds, so the delay was only
because the portal did not ask Entra again while its own session lasted. That led to
the provider account check ([auth-model.md](../auth-model.md#when-an-identity-provider-turns-someone-off)),
which is off by default and which has **not** been run against a real Entra account.

**Found and what happened to it.**

| Finding on `d2881361` | Status |
| --- | --- |
| The first admin's password change at first sign-in ended in a callback error (the sign-in cookie was gone) | Fixed: the sign-in page starts again once by itself (see CHANGELOG, "Unreleased") |
| Saving group roles and turning on the requirement failed with a 403 on a standard install, because the portal's Keycloak account lacks permission to edit the apps' claims | Fixed: the install and upgrade step adds the claims once (CHANGELOG) |
| With group roles on and the admin in no mapped group, the admin's first Entra sign-in gave a viewer session | Fixed: a hand-made admin is not lowered until a group is mapped to Admin, and saving shows who would lose admin (CHANGELOG) |
| A person with no email in Entra is asked to type one at first sign-in | Not changed on purpose: rare in a company tenant, documented in [../cloud/azure.md](../cloud/azure.md) |
| Admin > Sign-in was hard to follow and, once a method was added, offered only Remove | Page rebuilt as four steps with a page for each method (not re-run on Azure) |
| A person turned off or refused saw a generic error page instead of the message | Fixed in 2.7.0: plain pages for a refused provider sign-in, a turned-off or deleted account and an unavailable organization (PRs 2307 and 2310). Not re-tested against a real Entra account |

**Not tested in S1.** The phone apps, the QGIS plugin and the ArcGIS Pro add-in
signing in through Entra; two providers at once; Entra groups for a person in more
than about 200 groups; a person with no groups claim at all.

## S2. Automated tests against a real Keycloak

These run in CI on every change that touches the sign-in code ([automated-checks.md](automated-checks.md)):
password reset in isolation, provider group claims, provider-only sign-in,
the text a disabled user gets on token refresh, and the portal account and install
step. They use a real Keycloak container, not Entra. Facts learned from
them on Keycloak 26.8.2: when the provider account check is on, the broker keeps a copy of
each person's provider tokens in its own database, so that disk and its backups
should be encrypted ([../cloud/azure.md](../cloud/azure.md#connect-microsoft-entra-id-sign-in)); an admin logout makes older tokens stale but
leaves offline (phone and plugin) sessions alive, and deleting a client's consent
ends them; the `auth_time` claim is set only on browser sign-ins.

## What changed since S1

After `d2881361`, and before the release this record ships with: the Admin > Sign-in
page was rebuilt (four steps, a page per method, an emergency admin picker, a
separate Addresses page), the group role rules and the emergency admin rules were
tightened, the emergency admin became required and protected, a person with too many groups to list keeps their role, and the optional
provider account check was added with a card on each method's page. These are covered
by unit tests and the Keycloak jobs above. They have not been run on Azure with a real
Entra account.

## Still to do

- Run the provider account check with a real Entra account, and with the phone apps,
  before anyone switches it on. It stays off by default until then.
- A real Entra run of the rebuilt sign-in pages.
- A check of two providers on one install (the group claim is shared between them; the
  test is written, not run).
