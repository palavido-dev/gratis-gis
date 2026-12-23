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
    api("POST", "", {"realm": "gratis-gis", "enabled": True, "resetPasswordAllowed": True})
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

    # 4. "Forgot password" follows the switch.
    reset_marker = "login-actions/reset-credentials"
    check("4 before: sign-in page offers password reset", reset_marker in login_page())
    api("PUT", "/gratis-gis", {"resetPasswordAllowed": False})
    check("4 switch on: realm reports resetPasswordAllowed false", api("GET", "/gratis-gis")[1].get("resetPasswordAllowed") is False)
    check("4 switch on: sign-in page offers no password reset", reset_marker not in login_page())
    api("PUT", "/gratis-gis", {"resetPasswordAllowed": True})
    check("4 switch off: password reset is back", reset_marker in login_page())

    failed = [n for n, ok, _ in gc.results if not ok]
    if failed:
        print(f"\nprovider only: {len(failed)} failed", file=sys.stderr)
        return 1
    print("\nprovider only: passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
