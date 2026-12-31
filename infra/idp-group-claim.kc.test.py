#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Steps and assertions for idp-group-claim.kc.test.sh (#1032).

Standard library only. The REST bodies for the sign-in method, its groups
mapper and the client claims mirror createOidcProvider and
ensureGroupClaim in apps/portal-api/src/admin/keycloak-admin.service.ts:
change one, change the other.
"""
from __future__ import annotations

import base64
import html
import importlib.util
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ["KC_BASE"]
ADMIN_PASS = os.environ["KC_ADMIN_PASSWORD"]
ROOT = os.environ["GG_REPO_ROOT"]
REDIRECT = "http://localhost:3000/cb"
results: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, ok, detail))
    print(("PASS " if ok else "FAIL ") + name + (f" ({detail})" if detail else ""), flush=True)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # noqa: D401
        return None


def _open(opener, req):
    try:
        resp = opener.open(req, timeout=30)
        return resp.status, dict(resp.headers), resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers), exc.read().decode("utf-8", "replace")


PLAIN = urllib.request.build_opener(_NoRedirect)


def form_post(url: str, fields: dict, opener=PLAIN):
    data = urllib.parse.urlencode(fields).encode()
    return _open(opener, urllib.request.Request(url, data=data, method="POST"))


def admin_token() -> str:
    _, _, body = form_post(
        f"{BASE}/realms/master/protocol/openid-connect/token",
        {"client_id": "admin-cli", "username": "admin", "password": ADMIN_PASS, "grant_type": "password"},
    )
    return json.loads(body)["access_token"]


def api(method: str, path: str, body=None, expect=(200, 201, 204)):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        f"{BASE}/admin/realms{path}",
        data=data,
        method=method,
        headers={"Authorization": f"Bearer {admin_token()}", "Content-Type": "application/json"},
    )
    status, headers, text = _open(PLAIN, req)
    if status not in expect:
        raise SystemExit(f"{method} {path} -> {status}: {text[:300]}")
    return headers, (json.loads(text) if text.strip().startswith(("{", "[")) else None)


def claims_of(token: str) -> dict:
    part = token.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))


def sign_in_via_corp(
    scope: str = "openid",
    username: str = "alice",
    password: str = "alice-pass",
    hint: str | None = "corp",
    page_out: dict | None = None,
) -> dict:
    """Authorization code login on portal-web through the corp broker.

    Cookies are kept by hand, by name and path, whatever their domain or
    Secure flag: the browser on a real install is the one that cares.
    """
    cookies: dict[tuple[str, str], str] = {}

    def fetch(url: str, data: dict | None = None):
        req = urllib.request.Request(
            url,
            data=None if data is None else urllib.parse.urlencode(data).encode(),
            method="GET" if data is None else "POST",
        )
        path = urllib.parse.urlparse(url).path
        sent = [f"{n}={v}" for (n, cp), v in cookies.items() if path.startswith(cp.rstrip("/") + "/") or path == cp]
        if sent:
            req.add_header("Cookie", "; ".join(sent))
        try:
            resp = PLAIN.open(req, timeout=30)
        except urllib.error.HTTPError as exc:
            resp = exc
        for line in resp.headers.get_all("Set-Cookie") or []:
            name, _, rest = line.partition("=")
            parts = [x.strip() for x in rest.split(";")]
            cpath = next((x[5:] for x in parts[1:] if x.lower().startswith("path=")), "/")
            if parts[0] == "":
                cookies.pop((name.strip(), cpath), None)
            else:
                cookies[(name.strip(), cpath)] = parts[0]
        return resp.status if hasattr(resp, "status") else resp.code, resp.headers, resp.read().decode("utf-8", "replace")

    def finish(url: str) -> dict:
        code = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)["code"][0]
        _, _, tok = form_post(
            f"{BASE}/realms/gratis-gis/protocol/openid-connect/token",
            {
                "client_id": "portal-web",
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": REDIRECT,
            },
        )
        out = json.loads(tok)
        # The browser session, for tests that need to act as this person.
        out["_fetch"] = fetch
        return out

    url = f"{BASE}/realms/gratis-gis/protocol/openid-connect/auth?" + urllib.parse.urlencode(
        {
            "client_id": "portal-web",
            "response_type": "code",
            "scope": scope,
            "redirect_uri": REDIRECT,
            **({"kc_idp_hint": hint} if hint else {}),
        }
    )
    posted = False
    trace: list[str] = []
    for _ in range(25):
        trace.append(url.split("?")[0])
        status, headers, body = fetch(url)
        trace[-1] += f" -> {status}"
        if status in (301, 302, 303, 307):
            url = urllib.parse.urljoin(url, headers.get("Location"))
            if url.startswith(REDIRECT):
                return finish(url)
            continue
        m = re.search(r'<form[^>]+id="kc-form-login"[^>]+action="([^"]+)"', body)
        if status == 200 and m and not posted:
            action = html.unescape(m.group(1))
            status, headers, body = fetch(
                action, {"username": username, "password": password, "credentialId": ""}
            )
            posted = True
            trace.append(f"posted login -> {status}")
            if status in (301, 302, 303, 307):
                url = urllib.parse.urljoin(action, headers.get("Location"))
                if url.startswith(REDIRECT):
                    return finish(url)
                continue
        msg = re.search(r'id="kc-error-message"[^>]*>(.*?)</div>', body, re.S)
        text = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", msg.group(1) if msg else body))[:400]
        if page_out is not None:
            # For tests that need to look at the page the sign-in stopped on.
            page_out.update({"status": status, "url": url, "body": body, "trace": list(trace)})
        raise SystemExit(f"unexpected page during sign-in ({status}): {text}\nsteps: " + " | ".join(trace))
    raise SystemExit("too many redirects during sign-in")


def load_patch():
    spec = importlib.util.spec_from_file_location(
        "patch_user_profile", os.path.join(ROOT, "infra/keycloak/patch-user-profile-via-docker.py")
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def main() -> int:
    # ---- the upstream provider: one realm, two groups, alice ----
    api("POST", "", {"realm": "upstream", "enabled": True})
    for g in ("gis-editors", "gis-admins"):
        api("POST", "/upstream/groups", {"name": g})
    groups = {g["name"]: g["id"] for g in api("GET", "/upstream/groups")[1]}
    api(
        "POST",
        "/upstream/clients",
        {
            "clientId": "gg-broker",
            "secret": "broker-secret",
            "publicClient": False,
            "standardFlowEnabled": True,
            "redirectUris": [f"{BASE}/realms/gratis-gis/broker/corp/endpoint"],
            "protocolMappers": [
                {
                    "name": "groups",
                    "protocol": "openid-connect",
                    "protocolMapper": "oidc-group-membership-mapper",
                    "config": {
                        "claim.name": "groups",
                        "full.path": "false",
                        "id.token.claim": "true",
                        "access.token.claim": "true",
                        "userinfo.token.claim": "true",
                    },
                }
            ],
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
    up_alice = api("GET", "/upstream/users?username=alice&exact=true")[1][0]["id"]
    api("PUT", f"/upstream/users/{up_alice}/groups/{groups['gis-editors']}")

    # ---- the portal realm, set up the way deploy and Admin > Security do ----
    api("POST", "", {"realm": "gratis-gis", "enabled": True})
    patch = load_patch()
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
    api(
        "POST",
        "/gratis-gis/identity-provider/instances/corp/mappers",
        {
            "name": "idp_groups",
            "identityProviderAlias": "corp",
            "identityProviderMapper": "oidc-user-attribute-idp-mapper",
            "config": {"claim": "groups", "user.attribute": "idp_groups", "syncMode": "FORCE"},
        },
    )
    api(
        "POST",
        "/gratis-gis/identity-provider/instances/corp/mappers",
        {
            "name": "idp_groups_overage",
            "identityProviderAlias": "corp",
            "identityProviderMapper": "oidc-user-attribute-idp-mapper",
            "config": {"claim": "_claim_names.groups", "user.attribute": "idp_groups_overage", "syncMode": "FORCE"},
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
    api(
        "POST",
        f"/gratis-gis/clients/{pc}/protocol-mappers/models",
        {
            "name": "idp_groups",
            "protocol": "openid-connect",
            "protocolMapper": "oidc-usermodel-attribute-mapper",
            "consentRequired": False,
            "config": {
                "user.attribute": "idp_groups",
                "claim.name": "idp_groups",
                "jsonType.label": "String",
                "multivalued": "true",
                "id.token.claim": "true",
                "access.token.claim": "true",
                "userinfo.token.claim": "true",
            },
        },
    )

    api(
        "POST",
        f"/gratis-gis/clients/{pc}/protocol-mappers/models",
        {
            "name": "idp_groups_overage",
            "protocol": "openid-connect",
            "protocolMapper": "oidc-usermodel-attribute-mapper",
            "consentRequired": False,
            "config": {
                "user.attribute": "idp_groups_overage",
                "claim.name": "idp_groups_overage",
                "jsonType.label": "String",
                "multivalued": "false",
                "id.token.claim": "true",
                "access.token.claim": "true",
                "userinfo.token.claim": "true",
            },
        },
    )

    # 1. Provider sign-in carries the method and the groups.
    tok = sign_in_via_corp()
    c = claims_of(tok["access_token"])
    check("1 provider sign-in: idp_alias is corp", c.get("idp_alias") == "corp", str(c.get("idp_alias")))
    check("1 provider sign-in: idp_groups is [gis-editors]", c.get("idp_groups") == ["gis-editors"], str(c.get("idp_groups")))

    # 2. A refresh keeps the method, for a normal and an offline token.
    _, _, body = form_post(
        f"{BASE}/realms/gratis-gis/protocol/openid-connect/token",
        {"client_id": "portal-web", "grant_type": "refresh_token", "refresh_token": tok["refresh_token"]},
    )
    refreshed = claims_of(json.loads(body)["access_token"])
    check("2 refresh keeps idp_alias", refreshed.get("idp_alias") == "corp", str(refreshed.get("idp_alias")))
    off = sign_in_via_corp("openid offline_access")
    _, _, body = form_post(
        f"{BASE}/realms/gratis-gis/protocol/openid-connect/token",
        {"client_id": "portal-web", "grant_type": "refresh_token", "refresh_token": off["refresh_token"]},
    )
    off_claims = claims_of(json.loads(body)["access_token"])
    check("2 offline refresh keeps idp_alias", off_claims.get("idp_alias") == "corp", str(off_claims.get("idp_alias")))

    # 3. Group change reaches the next sign-in.
    api("DELETE", f"/upstream/users/{up_alice}/groups/{groups['gis-editors']}")
    api("PUT", f"/upstream/users/{up_alice}/groups/{groups['gis-admins']}")
    c = claims_of(sign_in_via_corp()["access_token"])
    check("3 group change: idp_groups is [gis-admins]", c.get("idp_groups") == ["gis-admins"], str(c.get("idp_groups")))

    # 5. A password sign-in carries no method, even with groups stored.
    gg_alice = api("GET", "/gratis-gis/users?username=alice&exact=true")[1][0]["id"]
    api("PUT", f"/gratis-gis/users/{gg_alice}", {"emailVerified": True, "requiredActions": []})
    api("PUT", f"/gratis-gis/users/{gg_alice}/reset-password", {"type": "password", "value": "local-pass", "temporary": False})
    _, _, body = form_post(
        f"{BASE}/realms/gratis-gis/protocol/openid-connect/token",
        {"client_id": "portal-web", "grant_type": "password", "username": "alice", "password": "local-pass"},
    )
    pw = json.loads(body)
    if "access_token" not in pw:
        check("5 password sign-in works", False, body[:200])
    else:
        pc_claims = claims_of(pw["access_token"])
        check("5 password sign-in has no idp_alias", "idp_alias" not in pc_claims, str(pc_claims.get("idp_alias")))

    # 4. Removed from every group: the stored groups must not survive.
    api("DELETE", f"/upstream/users/{up_alice}/groups/{groups['gis-admins']}")
    c = claims_of(sign_in_via_corp()["access_token"])
    check("4 removed from all groups: idp_groups empty or absent", not c.get("idp_groups"), str(c.get("idp_groups")))

    check("4 no overage marker without the provider's pointer", not c.get("idp_groups_overage"), str(c.get("idp_groups_overage")))

    # 7. Too many groups: the provider leaves the list out and sends a pointer
    # (Microsoft Entra: _claim_names.groups). The marker must reach the token.
    up_client = api("GET", "/upstream/clients?clientId=gg-broker")[1][0]["id"]
    api(
        "POST",
        f"/upstream/clients/{up_client}/protocol-mappers/models",
        {
            "name": "claim-names",
            "protocol": "openid-connect",
            "protocolMapper": "oidc-hardcoded-claim-mapper",
            "config": {
                "claim.name": "_claim_names.groups",
                "claim.value": "src1",
                "jsonType.label": "String",
                "id.token.claim": "true",
                "access.token.claim": "true",
                "userinfo.token.claim": "true",
            },
        },
    )
    c = claims_of(sign_in_via_corp()["access_token"])
    check("7 too many groups: idp_groups is empty", not c.get("idp_groups"), str(c.get("idp_groups")))
    check("7 too many groups: the marker reaches the token", c.get("idp_groups_overage") == "src1", str(c.get("idp_groups_overage")))

    # 8. The marker clears when the provider stops sending the pointer (the
    # person is back under the limit). If the old value stayed, the person
    # would read as "too many groups" for good and never be lowered.
    mappers = api("GET", f"/upstream/clients/{up_client}/protocol-mappers/models")[1]
    pointer = next(m for m in mappers if m["name"] == "claim-names")
    api("DELETE", f"/upstream/clients/{up_client}/protocol-mappers/models/{pointer['id']}")
    c = claims_of(sign_in_via_corp()["access_token"])
    check("8 the pointer stops: the marker is gone", not c.get("idp_groups_overage"), str(c.get("idp_groups_overage")))
    stored = api("GET", f"/gratis-gis/users/{gg_alice}")[1].get("attributes", {}).get("idp_groups_overage") or []
    check("8 the pointer stops: nothing is left on the user", not [v for v in stored if v], str(stored))

    # 9. The deploy step adds the marker mapper to a method that has only the
    # groups mapper, and leaves one that has both alone.
    api(
        "POST",
        "/gratis-gis/identity-provider/instances",
        {
            "alias": "old-corp",
            "displayName": "Old corp",
            "providerId": "oidc",
            "enabled": True,
            "config": {
                "clientId": "gg-broker",
                "clientSecret": "broker-secret",
                "authorizationUrl": f"{BASE}/realms/upstream/protocol/openid-connect/auth",
                "tokenUrl": f"{BASE}/realms/upstream/protocol/openid-connect/token",
                "defaultScope": "openid email profile",
            },
        },
    )
    api(
        "POST",
        "/gratis-gis/identity-provider/instances/old-corp/mappers",
        {
            "name": "idp_groups",
            "identityProviderAlias": "old-corp",
            "identityProviderMapper": "oidc-user-attribute-idp-mapper",
            "config": {"claim": "groups", "user.attribute": "idp_groups", "syncMode": "FORCE"},
        },
    )
    reconcile = os.path.join(ROOT, "infra", "keycloak", "reconcile-sign-in.py")
    env = {**os.environ, "KC_ADMIN_PASSWORD": ADMIN_PASS}

    def sh(args: list[str]) -> "subprocess.CompletedProcess[str]":
        # nosemgrep: dangerous-subprocess-use-audit, dangerous-subprocess-use-tainted-env-args -- test harness, no shell, arguments are fixed by this file
        return subprocess.run(args, env=env, capture_output=True, text=True, timeout=120, check=False)

    def run_reconcile(*extra: str) -> str:
        done = sh([sys.executable, "-I", reconcile, "--url", BASE, "--realm", "gratis-gis", *extra])
        return done.stdout + done.stderr

    check(
        "9 check finds the method without the marker mapper",
        "MISSING: the groups-overage mapper on the sign-in method old-corp" in run_reconcile("--check"),
    )
    check("9 the deploy step says it added the mapper", "added the groups-overage mapper to the sign-in method old-corp" in run_reconcile())
    names = [m["name"] for m in api("GET", "/gratis-gis/identity-provider/instances/old-corp/mappers")[1]]
    check("9 the marker mapper was added", "idp_groups_overage" in names, str(names))
    before = api("GET", "/gratis-gis/identity-provider/instances/corp/mappers")[1]
    again = run_reconcile()
    check("9 a second run has nothing to add", "groups-overage mapper" not in again, again[-200:])
    after = api("GET", "/gratis-gis/identity-provider/instances/corp/mappers")[1]
    check("9 a method that already has both is left alone", sorted(m["id"] for m in before) == sorted(m["id"] for m in after))

    # 10. A person whose provider sends no email (Microsoft Entra, an account
    # with a sign-in name and no mailbox) goes straight in. Before this the
    # first sign-in stopped on "Update Account Information" with an empty,
    # required Email box.
    up_schema = api("GET", "/upstream/users/profile")[1]
    patch.ensure_org_attributes(up_schema)  # so the upstream realm lets carol exist without an email, like Entra does
    api("PUT", "/upstream/users/profile", up_schema)
    api(
        "POST",
        "/upstream/users",
        {
            "username": "carol",
            "enabled": True,
            "firstName": "Carol",  # a one-word name: no last name either
            "credentials": [{"type": "password", "value": "carol-pass", "temporary": False}],
        },
    )
    page: dict = {}
    try:
        tok = sign_in_via_corp(username="carol", password="carol-pass", page_out=page)
    except SystemExit as exc:
        tok = {}
        print(f"carol sign-in stopped: {exc}", flush=True)
    check("10 no email and a one-word name: sign-in goes straight in", bool(tok.get("access_token")), str(page.get("trace", ""))[:200])
    if tok.get("access_token"):
        c = claims_of(tok["access_token"])
        check("10 no email: the token has no email claim", not c.get("email"), str(c.get("email")))
        check("10 no email: the method is still corp", c.get("idp_alias") == "corp", str(c.get("idp_alias")))
        gg_carol = api("GET", "/gratis-gis/users?username=carol&exact=true")[1][0]
        check("10 no email: the account has no stored address", not gg_carol.get("email"), str(gg_carol.get("email")))
        check("10 no email: the account is not marked verified", gg_carol.get("emailVerified") is not True)
        # The portal writes to this account through the admin API (role changes).
        gg_carol["attributes"] = {**(gg_carol.get("attributes") or {}), "org_role": ["viewer"]}
        api("PUT", f"/gratis-gis/users/{gg_carol['id']}", gg_carol)
        check("10 no email: the portal can still edit the account", True)
        # A person who does have an email is not changed.
        c = claims_of(sign_in_via_corp()["access_token"])
        check("10 someone with an email: still gets it", bool(c.get("email")), str(c.get("email")))

    # 11. No names at all: the sign-in still goes straight in, and the token
    # has no `name` claim, so the portal names the row after the username
    # (auth-sync.service.ts). A one-word name keeps its word.
    api(
        "POST",
        "/upstream/users",
        {
            "username": "dave",
            "enabled": True,
            "credentials": [{"type": "password", "value": "dave-pass", "temporary": False}],
        },
    )
    page = {}
    try:
        tok = sign_in_via_corp(scope="openid profile", username="dave", password="dave-pass", page_out=page)
    except SystemExit as exc:
        tok = {}
        print(f"dave sign-in stopped: {exc}", flush=True)
    check("11 no names and no email: sign-in goes straight in", bool(tok.get("access_token")), str(page.get("trace", ""))[:200])
    if tok.get("access_token"):
        c = claims_of(tok["access_token"])
        check("11 no names: the token has no name claim", not c.get("name"), str(c.get("name")))
        check("11 no names: the token still has a username to use", bool(c.get("preferred_username")), str(c.get("preferred_username")))
    c = claims_of(sign_in_via_corp(scope="openid profile", username="carol", password="carol-pass")["access_token"])
    check("11 a one-word name stays as it is", c.get("name") == "Carol", str(c.get("name")))

    # 6. A person cannot edit their own idp_groups.
    ac = api("GET", "/gratis-gis/clients?clientId=account-console")[1][0]
    api("PUT", f"/gratis-gis/clients/{ac['id']}", {**ac, "directAccessGrantsEnabled": True})
    _, _, body = form_post(
        f"{BASE}/realms/gratis-gis/protocol/openid-connect/token",
        {"client_id": "account-console", "grant_type": "password", "username": "alice", "password": "local-pass"},
    )
    acc = json.loads(body)
    if "access_token" not in acc:
        check("6 self-edit: account token", False, body[:200])
    else:
        hdr = {"Authorization": f"Bearer {acc['access_token']}", "Accept": "application/json", "Content-Type": "application/json"}
        _, _, cur = _open(PLAIN, urllib.request.Request(f"{BASE}/realms/gratis-gis/account", headers=hdr))
        rep = json.loads(cur) if cur.strip().startswith("{") else {}
        rep.setdefault("attributes", {})["idp_groups"] = ["gis-admins"]
        status, _, text = _open(
            PLAIN,
            urllib.request.Request(f"{BASE}/realms/gratis-gis/account", data=json.dumps(rep).encode(), method="POST", headers=hdr),
        )
        stored = api("GET", f"/gratis-gis/users/{gg_alice}")[1].get("attributes", {}).get("idp_groups") or []
        check("6 self-edit of idp_groups does not stick", "gis-admins" not in stored, f"status {status}, stored {stored}")

    failed = [n for n, ok, _ in results if not ok]
    if failed:
        print(f"\nidp group claim: {len(failed)} failed", file=sys.stderr)
        return 1
    print("\nidp group claim: passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
