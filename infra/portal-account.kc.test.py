#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Steps and assertions for portal-account.kc.test.sh.

Standard library plus the repo's own scripts. Builds a realm from the install
template (infra/keycloak/realm-gratis-gis.prod.json.tmpl), gives the portal's
Keycloak account exactly the roles an install gives it, and checks, against a
REAL Keycloak 26:

  1. Before the upgrade step: saving a group mapping and turning on "Require
     your identity provider" as that account fail with a plain message that
     names deploy.sh (the jest spec keycloak-admin.live.kc.spec.ts, phase
     "before"). The same 403s were a bare error in the live Entra test.
  2. infra/keycloak/reconcile-sign-in.py (through the REST and the kcadm
     transports) adds the claims and switches Keycloak's account page off.
  3. After it: both calls work as that account (phase "after").
  4. A normal user with no account roles can still sign in, change a password,
     set up an authenticator app, make the first forced password change and
     reach "forgot password", and cannot link a provider identity to their own
     account (kc_action idp_link) or see the organization and role attributes.
"""
from __future__ import annotations

import base64
import hashlib
import html
import importlib.util
import json
import os
import re
import shlex
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.environ["GG_REPO_ROOT"]
_spec = importlib.util.spec_from_file_location("gc", os.path.join(ROOT, "infra/idp-group-claim.kc.test.py"))
gc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gc)
BASE, check, api = gc.BASE, gc.check, gc.api

R = "/gratis-gis"
ADMIN_SECRET = "live-admin-secret"
REDIRECT = "http://localhost:3000/cb"
PW = "a-long-enough-password-1"


def render_template() -> dict:
    text = open(os.path.join(ROOT, "infra/keycloak/realm-gratis-gis.prod.json.tmpl"), encoding="utf-8").read()
    for key, val in {
        "${AUTH_URL}": BASE,
        "${PUBLIC_URL}": "http://localhost:3000",
        "${KEYCLOAK_ADMIN_CLIENT_SECRET}": ADMIN_SECRET,
        "${ACME_EMAIL}": "ops@example.test",
        "${INITIAL_USER_PASSWORD_SECRET_DATA}": "{}",
        "${INITIAL_USER_PASSWORD_CREDENTIAL_DATA}": "{}",
        "${DEFAULT_ORG_SLUG}": "main",
    }.items():
        text = text.replace(key, val)
    realm = json.loads(text)
    # The seeded admin user needs a hashed password; only the service account matters here.
    realm["users"] = [u for u in realm["users"] if u.get("serviceAccountClientId")]
    return realm


def deploy_grants() -> None:
    """What deploy.sh and the NAS start give portal-api-admin after the import."""
    rm = api("GET", f"{R}/clients?clientId=realm-management")[1][0]["id"]
    sa = api("GET", f"{R}/users?username=service-account-portal-api-admin&exact=true")[1][0]["id"]
    roles = [api("GET", f"{R}/clients/{rm}/roles/{n}")[1] for n in ("manage-realm", "view-identity-providers", "manage-identity-providers")]
    api("POST", f"{R}/users/{sa}/role-mappings/clients/{rm}", roles, expect=(200, 204))
    admin = api("GET", f"{R}/clients?clientId=portal-api-admin")[1][0]["id"]
    scope = next((s["id"] for s in api("GET", f"{R}/client-scopes")[1] if s["name"] == "kc-admin-api"), None)
    if scope:
        api("PUT", f"{R}/clients/{admin}/default-client-scopes/{scope}", expect=(200, 204))


def sh(args: list[str], env: dict | None = None, cwd: str | None = None) -> "subprocess.CompletedProcess[str]":
    """Run one command without a shell. Every call site passes fixed arguments of this test (its own script, docker, pnpm)."""
    # nosemgrep: dangerous-subprocess-use-audit, dangerous-subprocess-use-tainted-env-args -- test harness, no shell, arguments are fixed by this file
    return subprocess.run(args, env=env, cwd=cwd, capture_output=True, text=True)


def jest(phase: str) -> bool:
    env = {**os.environ, "KC_LIVE_URL": BASE, "KC_LIVE_PHASE": phase, "KC_LIVE_ADMIN_SECRET": ADMIN_SECRET}
    cmd = os.environ.get("KC_JEST_CMD", "pnpm --filter @gratis-gis/portal-api test keycloak-admin.live")
    run = sh(shlex.split(cmd), env=env, cwd=ROOT)
    tail = (run.stdout + run.stderr)[-1500:]
    check(f"portal account, {phase} the upgrade step (jest keycloak-admin.live)", run.returncode == 0, "" if run.returncode == 0 else tail)
    return run.returncode == 0


# --- a small browser: cookies by hand, no redirects followed blindly
class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):  # noqa: D401
        return None


def session():
    cookies: dict[tuple[str, str], str] = {}
    opener = urllib.request.build_opener(_NoRedirect)

    def get(url: str, data: dict | None = None):
        req = urllib.request.Request(url, data=None if data is None else urllib.parse.urlencode(data).encode(), method="GET" if data is None else "POST")
        path = urllib.parse.urlparse(url).path
        sent = [f"{n}={v}" for (n, cp), v in cookies.items() if path.startswith(cp.rstrip("/") + "/") or path == cp]
        if sent:
            req.add_header("Cookie", "; ".join(sent))
        try:
            resp = opener.open(req, timeout=30)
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
        status = resp.status if hasattr(resp, "status") else resp.code
        return status, dict(resp.headers), resp.read().decode("utf-8", "replace")

    return get


def follow(get, url: str, data: dict | None = None, hops: int = 10):
    for _ in range(hops):
        status, headers, body = get(url, data)
        data = None
        loc = headers.get("Location", "")
        if status in (301, 302, 303, 307) and not loc.startswith(REDIRECT):
            url = urllib.parse.urljoin(url, loc)
            continue
        return status, headers, body, url
    return status, headers, body, url


def auth_url(extra: dict | None = None) -> str:
    verifier = base64.urlsafe_b64encode(b"v" * 32).rstrip(b"=").decode()
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    q = {"client_id": "portal-web", "response_type": "code", "scope": "openid", "redirect_uri": REDIRECT,
         "code_challenge": challenge, "code_challenge_method": "S256"}
    q.update(extra or {})
    return f"{BASE}/realms/gratis-gis/protocol/openid-connect/auth?" + urllib.parse.urlencode(q)


def sign_in(user: str, password: str, extra: dict | None = None):
    get = session()
    status, headers, body, url = follow(get, auth_url(extra))
    form = re.search(r'<form[^>]+action="([^"]+)"', body)
    if not form:
        return get, status, headers, body, url
    return (get, *follow(get, html.unescape(form.group(1)), {"username": user, "password": password, "credentialId": ""}))


def fields(body: str) -> list[str]:
    return re.findall(r'<(?:input|select)[^>]+name="([^"]+)"', body)


def make_user(name: str, actions: list[str] | None = None) -> None:
    api("POST", f"{R}/users", {
        "username": name, "enabled": True, "email": f"{name}@example.test", "emailVerified": True,
        "firstName": name.title(), "lastName": "Tester", "requiredActions": actions or [],
        "credentials": [{"type": "password", "value": PW, "temporary": False}],
    })


def user_attrs(name: str) -> dict:
    return api("GET", f"{R}/users?username={name}&exact=true")[1][0].get("attributes") or {}


def main() -> int:
    # upstream provider, so a sign-in method to turn the requirement on for exists
    api("POST", "", {"realm": "upstream", "enabled": True})
    api("POST", "/upstream/clients", {"clientId": "gg-broker", "secret": "broker-secret", "publicClient": False,
                                      "standardFlowEnabled": True, "redirectUris": [f"{BASE}/realms/gratis-gis/broker/corp/endpoint"]})
    # the portal realm exactly as an install imports it
    api("POST", "", render_template())
    spec = importlib.util.spec_from_file_location("patch", os.path.join(ROOT, "infra/keycloak/patch-user-profile-via-docker.py"))
    patch = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(patch)
    schema = api("GET", f"{R}/users/profile")[1]
    patch.ensure_org_attributes(schema)
    api("PUT", f"{R}/users/profile", schema)
    deploy_grants()
    # deploy.sh adds the ArcGIS Pro client from this file when ENABLE_ARCGIS_PRO_ADDIN=1;
    # it is not in the realm template, so load it here before the setup step runs.
    with open(os.path.join(ROOT, "infra/keycloak/optional/arcgis-pro-addin.json"), encoding="utf-8") as fh:
        api("POST", f"{R}/clients", json.load(fh), expect=(200, 201, 204))
    api("POST", f"{R}/identity-provider/instances", {
        "alias": "corp", "displayName": "Corp", "providerId": "oidc", "enabled": True, "trustEmail": True,
        "firstBrokerLoginFlowAlias": "first broker login",
        "config": {"clientId": "gg-broker", "clientSecret": "broker-secret",
                   "authorizationUrl": f"{BASE}/realms/upstream/protocol/openid-connect/auth",
                   "tokenUrl": f"{BASE}/realms/upstream/protocol/openid-connect/token",
                   "defaultScope": "openid email profile", "syncMode": "IMPORT"}})
    # An install from before the upgrade step: no claims on the clients, the account page on.
    for cid in ("portal-web", "field-app", "esri-desktop", "qgis-plugin"):
        cl = api("GET", f"{R}/clients?clientId={cid}")[1][0]
        for m in cl.get("protocolMappers") or []:
            if m["name"] in ("idp_alias", "idp_groups"):
                api("DELETE", f"{R}/clients/{cl['id']}/protocol-mappers/models/{m['id']}", expect=(200, 204))
    acc = api("GET", f"{R}/clients?clientId=account")[1][0]["id"]
    manage = api("GET", f"{R}/clients/{acc}/roles/manage-account")[1]
    links = api("GET", f"{R}/clients/{acc}/roles/manage-account-links")[1]
    default_id = api("GET", R)[1]["defaultRole"]["id"]
    api("POST", f"{R}/roles-by-id/{manage['id']}/composites", [links], expect=(200, 201, 204, 409))
    api("POST", f"{R}/roles-by-id/{default_id}/composites", [manage], expect=(200, 201, 204, 409))

    script = os.path.join(ROOT, "infra/keycloak/reconcile-sign-in.py")
    env = {**os.environ, "KC_ADMIN_PASSWORD": os.environ["KC_ADMIN_PASSWORD"]}
    before = sh([sys.executable, script, "--url", BASE, "--check"], env=env)
    check("1 the upgrade check reports an install without the step", before.returncode == 1 and "MISSING" in before.stdout and "STILL ON" in before.stdout, before.stdout[:300])
    jest("before")

    # A step that cannot reach Keycloak must fail, never read as "nothing to do".
    for flag in ([], ["--check"]):
        bad = sh([sys.executable, script, "--kcadm", "docker exec -i no-such-container-gg kcadm.sh", *flag], env=env)
        check(f"1 a bad kcadm prefix fails{' (check)' if flag else ''}", bad.returncode != 0, bad.stdout[-200:] + bad.stderr[-200:])
    down = sh([sys.executable, script, "--url", "http://127.0.0.1:9"], env=env)
    check("1 an unreachable Keycloak fails", down.returncode != 0, down.stdout[-200:] + down.stderr[-200:])

    # deploy.sh runs the step through kcadm inside the container: use that
    # transport when the test owns the container, the REST one otherwise.
    ctr = os.environ.get("KC_TEST_CONTAINER")
    if ctr:
        login = sh(["docker", "exec", "-e", "KC_CLI_PASSWORD", ctr, "/opt/keycloak/bin/kcadm.sh", "config", "credentials",
             "--server", "http://localhost:8080", "--realm", "master", "--user", "admin"], env={**env, "KC_CLI_PASSWORD": os.environ["KC_ADMIN_PASSWORD"]})
        check("2 kcadm logs in to the test container", login.returncode == 0, login.stderr[-200:])
        transport = ["--kcadm", f"docker exec -i {ctr} /opt/keycloak/bin/kcadm.sh"]
    else:
        transport = ["--url", BASE]
    fix = sh([sys.executable, script, *transport], env=env)
    check("2 the upgrade step runs", fix.returncode == 0, fix.stdout[-300:] + fix.stderr[-300:])
    again = sh([sys.executable, script, "--url", BASE, "--check"], env=env)
    check("2 and a second check is clean", again.returncode == 0, again.stdout[:300])
    jest("after")

    # Keycloak 26.8 checks a client's settings again on every write. Read each
    # client the realm file and the setup scripts made and save it back
    # unchanged; any refusal would also stop an admin saving the same client.
    # This covers the production realm only; the NAS realm is built by nas-init.py.
    refused = []
    saved = 0
    for cl in api("GET", f"{R}/clients")[1]:
        if cl.get("clientId") == "realm-management":
            continue  # Keycloak's own client: it refuses every admin write with 403
        try:
            api("PUT", f"{R}/clients/{cl['id']}", api("GET", f"{R}/clients/{cl['id']}")[1], expect=(200, 204))
            saved += 1
        except SystemExit as e:
            refused.append(f"{cl.get('clientId')}: {e}"[:200])
    ours = {"portal-web", "portal-api", "portal-api-admin", "field-app", "esri-desktop", "qgis-plugin", "arcgis-pro-addin"}
    seen = {cl.get("clientId") for cl in api("GET", f"{R}/clients")[1]}
    check("2 all seven of our clients exist to be saved", ours <= seen, f"missing {sorted(ours - seen)}")
    check("2 every client can be saved again unchanged", saved > 0 and not refused, f"saved {saved}, refused {refused}")

    # a normal user, with no account role of any kind
    make_user("norm")
    make_user("first", ["UPDATE_PASSWORD"])
    held = api("GET", f"{R}/users?username=norm&exact=true")[1][0]["id"]
    roles = api("GET", f"{R}/users/{held}/role-mappings/clients/{acc}/composite")[1]
    check("3 a normal user holds no account role", not [r for r in roles if r["name"] in ("manage-account", "manage-account-links")], str([r["name"] for r in roles]))
    _, st, h, b, u = sign_in("norm", PW)
    check("3 a normal user can sign in", st == 302 and h.get("Location", "").startswith(REDIRECT), f"{st} {u}")
    _, st, h, b, u = sign_in("norm", PW, {"kc_action": "UPDATE_PASSWORD"})
    check("3 and change their own password", st == 200 and "password-new" in fields(b), f"{st} {fields(b)}")
    _, st, h, b, u = sign_in("norm", PW, {"kc_action": "CONFIGURE_TOTP"})
    check("3 and set up an authenticator app", st == 200 and "totp" in fields(b), f"{st} {fields(b)}")
    _, st, h, b, u = sign_in("first", PW)
    check("3 a first forced password change shows its form", st == 200 and "password-new" in fields(b), f"{st} {fields(b)}")
    get = session()
    st, h, b, u = follow(get, f"{BASE}/realms/gratis-gis/login-actions/reset-credentials?client_id=portal-web&tab_id=x")[:4]
    check("3 'forgot password' is reachable", "reset-credentials" in u and st in (200, 400), f"{st} {u}")
    _, st, h, b, u = sign_in("norm", PW, {"kc_action": "idp_link:corp"})
    check("3 a password session cannot link a provider identity to its own account", "/realms/upstream/" not in u and not any(
        "/realms/upstream/" in (x or "") for x in (h.get("Location", ""), u)), f"{st} {u}")
    ident = api("GET", f"{R}/users/{held}/federated-identity")[1] or []
    check("3 nothing was linked", ident == [], str(ident))

    # the organization and role are for admins only
    make_user("vic")
    before_attrs = user_attrs("vic")
    get, st, h, b, u = sign_in("vic", PW, {"kc_action": "UPDATE_PROFILE"})
    check("4 the profile page does not show organization or role", "org" not in fields(b) and "org_role" not in fields(b), str(fields(b)))
    form = re.search(r'<form[^>]+action="([^"]+)"', b)
    if form:
        vals = dict(re.findall(r'<input[^>]+name="([^"]+)"[^>]+value="([^"]*)"', b))
        vals.update({"org_role": "admin", "org": "other-org", "idp_groups": "x"})
        follow(get, html.unescape(form.group(1)), vals)
    check("4 and values sent with that form change nothing", user_attrs("vic") == before_attrs, f"{before_attrs} -> {user_attrs('vic')}")

    failed = [n for n, ok, _ in gc.results if not ok]
    if failed:
        print(f"\nportal account: {len(failed)} failed", file=sys.stderr)
        return 1
    print("\nportal account: passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
