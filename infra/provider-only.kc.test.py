#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Steps and assertions for provider-only.kc.test.sh (SEC-1, one organization).

Standard library plus Node (for the portal's own policy code). Builds the
realm the way Admin > Sign-in does, signs in through a broker and with a
local password, and checks that:
  - the provider sign-in carries `idp_alias` and the password sign-in does not
    (what the API's provider-only check reads),
  - the API's real policy code (apps/portal-api/src/auth/provider-only.ts)
    accepts the first, refuses the second, and admits the named emergency
    account by password,
  - turning the switch on removes the "forgot password" link from the sign-in
    page (resetPasswordAllowed false), and turning it off brings it back.
The REST bodies mirror createOidcProvider, ensureAliasClaim and
setResetPasswordAllowed in apps/portal-api/src/admin/keycloak-admin.service.ts.
"""
from __future__ import annotations

import html
import importlib.util
import json
import re
import os
import subprocess
import sys
import urllib.parse
import urllib.request

ROOT = os.environ["GG_REPO_ROOT"]

# Reuse the HTTP helpers and the broker sign-in from the group-claim test.
_spec = importlib.util.spec_from_file_location("gc", os.path.join(ROOT, "infra/idp-group-claim.kc.test.py"))
gc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gc)

BASE = gc.BASE
check = gc.check
api = gc.api
claims_of = gc.claims_of
form_post = gc.form_post


def judge(claims: dict, user_id: str, break_glass: str | None, ips: list[str], ip: str) -> str:
    script = (
        "const m = await import(process.argv[1]);"
        "const a = JSON.parse(process.argv[2]);"
        "console.log(m.judge(a.policy, a.who));"
    )
    arg = json.dumps(
        {
            "policy": {"alias": "corp", "breakGlassUserId": break_glass, "allowedIps": ips, "source": "org"},
            "who": {"userId": user_id, "idpAlias": claims.get("idp_alias"), "ip": ip},
        }
    )
    out = subprocess.run(
        ["node", "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script,
         os.path.join(ROOT, "apps/portal-api/src/auth/provider-only.ts"), arg],
        capture_output=True,
        text=True,
        check=True,
    )
    return out.stdout.strip()


def install_removes_account_page() -> None:
    """What the install and upgrade step does once (reconcile-sign-in.py):
    manage-account-links off manage-account, manage-account off the default role."""
    acc = api("GET", "/gratis-gis/clients?clientId=account")[1][0]["id"]
    links = api("GET", f"/gratis-gis/clients/{acc}/roles/manage-account-links")[1]
    manage = api("GET", f"/gratis-gis/clients/{acc}/roles/manage-account")[1]
    api("DELETE", f"/gratis-gis/roles-by-id/{manage['id']}/composites", [links], expect=(200, 201, 204, 404, 409))
    default = api("GET", "/gratis-gis")[1]["defaultRole"]
    api("DELETE", f"/gratis-gis/roles-by-id/{default['id']}/composites", [manage], expect=(200, 201, 204, 404, 409))
    left = api("GET", f"/gratis-gis/roles-by-id/{default['id']}/composites")[1]
    check("3c manage-account is gone from the default role", all(r.get("id") != manage["id"] for r in left), str([r.get("name") for r in left]))


def lock_linking(lock: bool) -> None:
    """The REST calls behind setAccountLinking in keycloak-admin.service.ts.
    The switch itself only changes the first-login flow; the account roles are
    removed by the install step above."""
    flow = "gratis provider-only first login"
    if lock:
        api("POST", "/gratis-gis/authentication/flows", {
            "alias": flow, "description": "create only", "providerId": "basic-flow", "topLevel": True, "builtIn": False,
        }, expect=(200, 201, 409))
        api("POST", f"/gratis-gis/authentication/flows/{urllib.parse.quote(flow)}/executions/execution", {"provider": "idp-create-user-if-unique"})
        rows = api("GET", f"/gratis-gis/authentication/flows/{urllib.parse.quote(flow)}/executions")[1]
        for row in rows:
            api("PUT", f"/gratis-gis/authentication/flows/{urllib.parse.quote(flow)}/executions", {**row, "requirement": "ALTERNATIVE"})
    idp = api("GET", "/gratis-gis/identity-provider/instances/corp")[1]
    api("PUT", "/gratis-gis/identity-provider/instances/corp", {**idp, "firstBrokerLoginFlowAlias": flow if lock else "first broker login"})


def link_roles_held() -> list:
    """The account roles a password-signed-in person effectively holds.

    Keycloak lets a person link a provider identity to their account (the
    supported "idp_link" action, and the legacy account console address) only
    when they hold manage-account or manage-account-links, directly or through a
    composite or the realm's default role. Newer Keycloak turns the legacy
    address off by itself, so the roles are what has to be closed.
    """
    uid = api("GET", "/gratis-gis/users?username=rescue&exact=true")[1][0]["id"]
    acc = api("GET", "/gratis-gis/clients?clientId=account")[1][0]["id"]
    roles = api("GET", f"/gratis-gis/users/{uid}/role-mappings/clients/{acc}/composite")[1]
    return sorted(r["name"] for r in roles if r["name"] in ("manage-account", "manage-account-links"))


def idp_link_reaches_provider() -> str:
    """Ask Keycloak, as a password-signed-in person, to link their account to `corp`.

    This is the supported route (application-initiated action `idp_link`): the
    request goes to the realm with kc_action=idp_link:corp inside the person's own
    browser session. Keycloak sends them to the provider's sign-in page when
    linking is allowed. Returns "provider" when it does, otherwise a short
    description of where the request ended.
    """
    try:
        tok = gc.sign_in_via_corp(hint=None, username="rescue", password="rescue-pass")
    except (OSError, SystemExit) as exc:
        return f"no password session ({type(exc).__name__}: {str(exc)[:160]})"
    fetch = tok["_fetch"]
    url = f"{BASE}/realms/gratis-gis/protocol/openid-connect/auth?" + urllib.parse.urlencode(
        {
            "client_id": "portal-web",
            "response_type": "code",
            "scope": "openid",
            "redirect_uri": gc.REDIRECT,
            "kc_action": "idp_link:corp",
        }
    )
    trail = []
    for _ in range(8):
        if "/realms/upstream/" in url:
            return "provider"
        if not url.startswith(BASE):
            return "left to " + url.split("?")[0]
        try:
            status, headers, _body = fetch(url)
        except OSError as exc:
            return f"{' > '.join(trail)} then {type(exc).__name__} at {url.split('?')[0]}"
        trail.append(f"{status} {url.split('?')[0].replace(BASE, '')}")
        if status in (301, 302, 303, 307):
            url = urllib.parse.urljoin(url, headers.get("Location") or "")
            continue
        # Keycloak asks the person to confirm before it sends them to the provider.
        form = re.search(r'<form[^>]+action="([^"]+)"', _body) if status == 200 and "required-action" in url else None
        if form:
            action = html.unescape(form.group(1))
            try:
                status, headers, _body = fetch(action, {})
            except OSError as exc:
                return f"{' > '.join(trail)} then {type(exc).__name__} confirming"
            trail.append(f"confirm {status}")
            if status in (301, 302, 303, 307):
                url = urllib.parse.urljoin(action, headers.get("Location") or "")
                continue
        return " > ".join(trail)
    return "too many redirects: " + " > ".join(trail)


def linked_identities() -> list:
    uid = api("GET", "/gratis-gis/users?username=rescue&exact=true")[1][0]["id"]
    return api("GET", f"/gratis-gis/users/{uid}/federated-identity")[1] or []


def restart_keycloak() -> None:
    name = os.environ["KC_TEST_CONTAINER"]
    subprocess.run(["docker", "restart", name], check=True, capture_output=True)
    import time
    for _ in range(90):
        try:
            urllib.request.urlopen(f"{BASE}/realms/master", timeout=3).read()
            return
        except Exception:
            time.sleep(2)
    raise SystemExit("keycloak did not come back after restart")


def login_page() -> str:
    url = f"{BASE}/realms/gratis-gis/protocol/openid-connect/auth?" + urllib.parse.urlencode(
        {"client_id": "portal-web", "response_type": "code", "scope": "openid", "redirect_uri": gc.REDIRECT}
    )
    req = urllib.request.Request(url)
    resp = gc.PLAIN.open(req, timeout=30)
    return resp.read().decode("utf-8", "replace")


def main() -> int:
    # upstream provider with one user
    api("POST", "", {"realm": "upstream", "enabled": True})
    api(
        "POST",
        "/upstream/clients",
        {
            "clientId": "gg-broker",
            "secret": "broker-secret",
            "publicClient": False,
            "standardFlowEnabled": True,
            "redirectUris": [f"{BASE}/realms/gratis-gis/broker/corp/endpoint"],
        },
    )
    api(
        "POST",
        "/upstream/users",
        {
            "username": "alice",
            "enabled": True,
            "email": "alice@example.test",
            "emailVerified": True,
            "firstName": "Alice",
            "lastName": "Tester",
            "credentials": [{"type": "password", "value": "alice-pass", "temporary": False}],
        },
    )

    # the portal realm, set up the way deploy and Admin > Sign-in do
    api("POST", "", {"realm": "gratis-gis", "enabled": True, "resetPasswordAllowed": True, "defaultRole": {"name": "viewer"}})
    patch = gc.load_patch()
    schema = api("GET", "/gratis-gis/users/profile")[1]
    patch.ensure_org_attributes(schema)
    api("PUT", "/gratis-gis/users/profile", schema)
    api(
        "POST",
        "/gratis-gis/clients",
        {
            "clientId": "portal-web",
            "publicClient": True,
            "standardFlowEnabled": True,
            "directAccessGrantsEnabled": True,
            "redirectUris": ["http://localhost:3000/*"],
        },
    )
    api(
        "POST",
        "/gratis-gis/identity-provider/instances",
        {
            "alias": "corp",
            "displayName": "Corp",
            "providerId": "oidc",
            "enabled": True,
            "trustEmail": True,
            "storeToken": False,
            "firstBrokerLoginFlowAlias": "first broker login",
            "config": {
                "clientId": "gg-broker",
                "clientSecret": "broker-secret",
                "authorizationUrl": f"{BASE}/realms/upstream/protocol/openid-connect/auth",
                "tokenUrl": f"{BASE}/realms/upstream/protocol/openid-connect/token",
                "defaultScope": "openid email profile",
                "syncMode": "IMPORT",
            },
        },
    )
    pc = api("GET", "/gratis-gis/clients?clientId=portal-web")[1][0]["id"]
    api(
        "POST",
        f"/gratis-gis/clients/{pc}/protocol-mappers/models",
        {
            "name": "idp_alias",
            "protocol": "openid-connect",
            "protocolMapper": "oidc-usersessionmodel-note-mapper",
            "consentRequired": False,
            "config": {
                "user.session.note": "identity_provider",
                "claim.name": "idp_alias",
                "jsonType.label": "String",
                "id.token.claim": "true",
                "access.token.claim": "true",
            },
        },
    )

    # 1. Provider sign-in carries the method.
    provider_claims = claims_of(gc.sign_in_via_corp()["access_token"])
    check("1 provider sign-in: idp_alias is corp", provider_claims.get("idp_alias") == "corp", str(provider_claims.get("idp_alias")))

    # 2. A local password sign-in (a second account, the emergency one) carries none.
    api(
        "POST",
        "/gratis-gis/users",
        {
            "username": "rescue",
            "enabled": True,
            "email": "rescue@example.test",
            "emailVerified": True,
            "firstName": "Re",
            "lastName": "Scue",
            "credentials": [{"type": "password", "value": "rescue-pass", "temporary": False}],
        },
    )
    _, _, body = form_post(
        f"{BASE}/realms/gratis-gis/protocol/openid-connect/token",
        {"client_id": "portal-web", "grant_type": "password", "username": "rescue", "password": "rescue-pass"},
    )
    pw = json.loads(body)
    if "access_token" not in pw:
        check("2 password sign-in works", False, body[:200])
        return 1
    password_claims = claims_of(pw["access_token"])
    check("2 password sign-in has no idp_alias", "idp_alias" not in password_claims, str(password_claims.get("idp_alias")))

    # 3. The portal's policy code: provider ok, password refused, emergency account admitted.
    check("3 provider token is accepted", judge(provider_claims, "u-alice", "u-rescue", [], "203.0.113.7") == "ok")
    check("3 password token is refused", judge(password_claims, "u-alice", "u-rescue", [], "203.0.113.7") == "refused")
    check("3 emergency account may use its password", judge(password_claims, "u-rescue", "u-rescue", [], "203.0.113.7") == "break_glass")
    check(
        "3 emergency account is refused from an unlisted address",
        judge(password_claims, "u-rescue", "u-rescue", ["198.51.100.0/24"], "203.0.113.7") == "emergency_address",
    )
    check("3 no emergency account named: password refused for everyone", judge(password_claims, "u-rescue", None, [], "203.0.113.7") == "refused")

    # 3b. The method survives a refresh and an offline-token refresh, a restart included.
    tok = gc.sign_in_via_corp("openid offline_access")
    token_url = f"{BASE}/realms/gratis-gis/protocol/openid-connect/token"
    _, _, body = form_post(token_url, {"client_id": "portal-web", "grant_type": "refresh_token", "refresh_token": tok["refresh_token"]})
    again = json.loads(body)
    check("3b refresh keeps idp_alias", claims_of(again["access_token"]).get("idp_alias") == "corp")
    restart_keycloak()
    _, _, body = form_post(token_url, {"client_id": "portal-web", "grant_type": "refresh_token", "refresh_token": again["refresh_token"]})
    after = json.loads(body)
    check(
        "3b offline refresh after a Keycloak restart keeps idp_alias",
        "access_token" in after and claims_of(after["access_token"]).get("idp_alias") == "corp",
        body[:120],
    )

    # 3c. Account linking: a password session may link its own provider identity
    # to the account only while the switch is off. This is the way round the switch.
    api("PUT", "/gratis-gis/clients/" + api("GET", "/gratis-gis/clients?clientId=account-console")[1][0]["id"],
        {**api("GET", "/gratis-gis/clients?clientId=account-console")[1][0], "directAccessGrantsEnabled": True})
    # The realm template gives the default role the account console role; a
    # bare realm may not, so make the starting point the same as production.
    acc_id = api("GET", "/gratis-gis/clients?clientId=account")[1][0]["id"]
    manage_role = api("GET", f"/gratis-gis/clients/{acc_id}/roles/manage-account")[1]
    default_id = api("GET", "/gratis-gis")[1]["defaultRole"]["id"]
    api("POST", f"/gratis-gis/roles-by-id/{default_id}/composites", [manage_role], expect=(200, 201, 204, 409))
    check("3c before: a password session holds the linking roles", "manage-account" in link_roles_held(), str(link_roles_held()))
    where = idp_link_reaches_provider()
    check("3c before: the idp_link action sends a password session to the provider", where == "provider", where)
    install_removes_account_page()
    lock_linking(True)
    check("3c switch on: a password session holds no linking role", link_roles_held() == [], str(link_roles_held()))
    where = idp_link_reaches_provider()
    check("3c switch on: the idp_link action no longer reaches the provider", where != "provider" and not where.startswith("no password session") and " then " not in where, where)
    check("3c switch on: nothing was linked", linked_identities() == [], str(linked_identities()))

    # 3d. First sign-in: a new person is created, an existing local account is never linked.
    api("POST", "/upstream/users", {
        "username": "dave", "enabled": True, "email": "dave@example.test", "emailVerified": True,
        "firstName": "Dave", "lastName": "New", "credentials": [{"type": "password", "value": "dave-pass", "temporary": False}],
    })
    dave = claims_of(gc.sign_in_via_corp(username="dave", password="dave-pass")["access_token"])
    check("3d new provider user signs in under the create-only flow", dave.get("idp_alias") == "corp", str(dave.get("idp_alias")))
    api("POST", "/gratis-gis/users", {
        "username": "carol", "enabled": True, "email": "carol@example.test", "emailVerified": True,
        "firstName": "Carol", "lastName": "Local", "credentials": [{"type": "password", "value": "carol-pass", "temporary": False}],
    })
    api("POST", "/upstream/users", {
        "username": "carol-up", "enabled": True, "email": "carol@example.test", "emailVerified": True,
        "firstName": "Carol", "lastName": "Up", "credentials": [{"type": "password", "value": "carol-up-pass", "temporary": False}],
    })
    try:
        gc.sign_in_via_corp(username="carol-up", password="carol-up-pass")
        linked_in = True
    except SystemExit:
        linked_in = False
    carol_id = api("GET", "/gratis-gis/users?username=carol&exact=true")[1][0]["id"]
    identities = api("GET", f"/gratis-gis/users/{carol_id}/federated-identity")[1]
    check("3d provider sign-in cannot take over an existing local account", not linked_in and not identities, f"signed in {linked_in}, links {identities}")

    # 3e. The provider says the email is NOT verified (Keycloak 26.8.3 and later honor it when
    # trustEmail is on). A person who signed in before still gets in as the same person, a new
    # person is not stuck, and nobody lands in another person's account.
    def portal_users(email: str) -> list:
        return api("GET", f"/gratis-gis/users?email={urllib.parse.quote(email)}&exact=true")[1] or []

    def set_upstream_verified(username: str, value: bool) -> None:
        u = api("GET", f"/upstream/users?username={username}&exact=true")[1][0]
        api("PUT", f"/upstream/users/{u['id']}", {**u, "emailVerified": value})

    def new_upstream(username: str, email: str, verified: bool) -> None:
        api("POST", "/upstream/users", {
            "username": username, "enabled": True, "email": email, "emailVerified": verified,
            "firstName": username.title(), "lastName": "Up", "credentials": [{"type": "password", "value": f"{username}-pass", "temporary": False}],
        })

    def sign_in_ok(username: str) -> bool:
        try:
            return gc.sign_in_via_corp(username=username, password=f"{username}-pass")["access_token"] != ""
        except SystemExit:
            return False

    def stuck_free_checks(tag: str) -> None:
        # someone who signed in before (alice, through the whole test) still gets in, as one person
        before = [u["id"] for u in portal_users("alice@example.test")]
        try:
            alice_in = claims_of(gc.sign_in_via_corp()["access_token"]).get("idp_alias") == "corp"
        except SystemExit:
            alice_in = False
        after = [u["id"] for u in portal_users("alice@example.test")]
        check(f"{tag} a person who signed in before still gets in", alice_in)
        check(f"{tag} and is still one person", len(before) == 1 and before == after, f"{before} then {after}")
        # a new person is created and can sign in again
        name = f"new-{tag}"
        new_upstream(name, f"{name}@example.test", tag == "3e")
        if tag == "3e":
            set_upstream_verified(name, False)
        first = sign_in_ok(name)
        second = sign_in_ok(name)
        mine = portal_users(f"{name}@example.test")
        check(f"{tag} a new person can sign in, twice, and is one person", first and second and len(mine) == 1, f"{first} {second} {len(mine)}")
        # nobody ends up in another person's account: same email as the local account carol
        thief = f"thief-{tag}"
        new_upstream(thief, "carol@example.test", False)
        sign_in_ok(thief)
        carol_links = api("GET", f"/gratis-gis/users/{carol_id}/federated-identity")[1] or []
        check(f"{tag} a provider account with another person's email is not put into that account", not carol_links, str(carol_links))

    set_upstream_verified("alice", False)
    stuck_free_checks("3e")
    set_upstream_verified("alice", True)

    # 3f. The provider sends no email_verified claim at all: take the mapper off the upstream realm's
    # email scope.
    scopes = api("GET", "/upstream/client-scopes")[1]
    email_scope = next(sc for sc in scopes if sc["name"] == "email")
    mappers = api("GET", f"/upstream/client-scopes/{email_scope['id']}/protocol-mappers/models")[1]
    for m in mappers:
        if m["name"] == "email verified":
            api("DELETE", f"/upstream/client-scopes/{email_scope['id']}/protocol-mappers/models/{m['id']}")
    left = [m["name"] for m in api("GET", f"/upstream/client-scopes/{email_scope['id']}/protocol-mappers/models")[1]]
    check("3f the provider no longer maps email_verified", "email verified" not in left, str(left))
    stuck_free_checks("3f")

    # 4. "Forgot password" follows the switch.
    reset_marker = "login-actions/reset-credentials"
    check("4 before: sign-in page offers password reset", reset_marker in login_page())
    api("PUT", "/gratis-gis", {"resetPasswordAllowed": False})
    check("4 switch on: realm reports resetPasswordAllowed false", api("GET", "/gratis-gis")[1].get("resetPasswordAllowed") is False)
    check("4 switch on: sign-in page offers no password reset", reset_marker not in login_page())
    api("PUT", "/gratis-gis", {"resetPasswordAllowed": True})
    lock_linking(False)
    check("4 switch off: the account roles stay off (the install step owns them)", link_roles_held() == [], str(link_roles_held()))
    check("4 switch off: password reset is back", reset_marker in login_page())

    failed = [n for n, ok, _ in gc.results if not ok]
    if failed:
        print(f"\nprovider only: {len(failed)} failed", file=sys.stderr)
        return 1
    print("\nprovider only: passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
