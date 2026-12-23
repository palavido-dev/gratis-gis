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

import importlib.util
import json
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


def lock_linking(lock: bool) -> None:
    """The REST calls behind setAccountLinking in keycloak-admin.service.ts."""
    acc = api("GET", "/gratis-gis/clients?clientId=account")[1][0]["id"]
    links = api("GET", f"/gratis-gis/clients/{acc}/roles/manage-account-links")[1]
    manage = api("GET", f"/gratis-gis/clients/{acc}/roles/manage-account")[1]
    api("DELETE" if lock else "POST", f"/gratis-gis/roles-by-id/{manage['id']}/composites", [links], expect=(200, 201, 204, 404, 409))
    # The realm's default role, as keycloak-admin.service.ts reads it: the prod
    # template names it "viewer", a bare realm "default-roles-<realm>".
    default = api("GET", "/gratis-gis")[1]["defaultRole"]
    api("DELETE" if lock else "POST", f"/gratis-gis/roles-by-id/{default['id']}/composites", [manage], expect=(200, 201, 204, 404, 409))
    if lock:
        left = api("GET", f"/gratis-gis/roles-by-id/{default['id']}/composites")[1]
        check("3c manage-account is gone from the default role", all(r.get("id") != manage["id"] for r in left), str([r.get("name") for r in left]))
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


def account_link_status() -> int:
    """HTTP status when a password-signed-in person asks the account console to link `corp`."""
    _, _, body = form_post(
        f"{BASE}/realms/gratis-gis/protocol/openid-connect/token",
        {"client_id": "account-console", "grant_type": "password", "username": "rescue", "password": "rescue-pass"},
    )
    tok = json.loads(body)["access_token"]
    req = urllib.request.Request(
        f"{BASE}/realms/gratis-gis/account/linked-accounts/corp?redirectUri=" + urllib.parse.quote(gc.REDIRECT),
        headers={"Authorization": f"Bearer {tok}", "Accept": "application/json"},
    )
    status, _, _ = gc._open(gc.PLAIN, req)
    return status


def legacy_link_allowed() -> bool:
    """Keycloak's client-initiated linking address, as a person signed in with a password.

    The link is accepted when the browser session belongs to the person and the
    hash is base64url(sha256(nonce + session_state + client_id + provider)).
    It is allowed when Keycloak answers by sending the person to the provider.
    """
    import base64
    import hashlib

    tok = gc.sign_in_via_corp(hint=None, username="rescue", password="rescue-pass")
    state = claims_of(tok["access_token"]).get("sid") or claims_of(tok["access_token"]).get("session_state", "")
    nonce = "n-" + state[:8]
    digest = hashlib.sha256((nonce + state + "portal-web" + "corp").encode()).digest()
    h = base64.urlsafe_b64encode(digest).decode().rstrip("=")
    url = (
        f"{BASE}/realms/gratis-gis/broker/corp/link?"
        + urllib.parse.urlencode({"client_id": "portal-web", "redirect_uri": gc.REDIRECT, "nonce": nonce, "hash": h})
    )
    status, headers, _ = tok["_fetch"](url)
    location = headers.get("Location") or ""
    return status in (301, 302, 303, 307) and "/realms/upstream/" in location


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
        judge(password_claims, "u-rescue", "u-rescue", ["198.51.100.0/24"], "203.0.113.7") == "refused",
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
    check("3c before: the account console offers linking", account_link_status() == 200, str(account_link_status()))
    check("3c before: client-initiated linking is open to a password session", legacy_link_allowed())
    lock_linking(True)
    check("3c switch on: client-initiated linking is refused", not legacy_link_allowed())
    check("3c switch on: account console refuses linking", account_link_status() == 403, str(account_link_status()))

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

    # 4. "Forgot password" follows the switch.
    reset_marker = "login-actions/reset-credentials"
    check("4 before: sign-in page offers password reset", reset_marker in login_page())
    api("PUT", "/gratis-gis", {"resetPasswordAllowed": False})
    check("4 switch on: realm reports resetPasswordAllowed false", api("GET", "/gratis-gis")[1].get("resetPasswordAllowed") is False)
    check("4 switch on: sign-in page offers no password reset", reset_marker not in login_page())
    api("PUT", "/gratis-gis", {"resetPasswordAllowed": True})
    lock_linking(False)
    check("4 switch off: account console offers linking again", account_link_status() == 200, str(account_link_status()))
    check("4 switch off: password reset is back", reset_marker in login_page())

    failed = [n for n, ok, _ in gc.results if not ok]
    if failed:
        print(f"\nprovider only: {len(failed)} failed", file=sys.stderr)
        return 1
    print("\nprovider only: passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
