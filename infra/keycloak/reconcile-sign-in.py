#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Make a Keycloak realm ready for Admin > Sign-in. Safe to repeat.

Two things the portal's own Keycloak account cannot do for itself, because
it has no manage-clients role on purpose:

1. The `idp_alias` and `idp_groups` claims on the sign-in clients. Group
   roles and "Require your identity provider" depend on them. A realm
   imported by an older release has none, and the import only runs once.
2. Taking Keycloak's account page away from everyone: `manage-account-links`
   comes off `manage-account`, and `manage-account` comes off the realm's
   default role. Both are ways for a password session to link a provider
   identity to its own account, which would get round "Require your identity
   provider". Nothing in GratisGIS uses the account page. Passwords,
   authenticator apps and first-time password changes go through Keycloak's
   own sign-in and required-action pages, which need neither role.

Runs as the master admin, from deploy.sh (through kcadm in the Keycloak
container), from the NAS start (nas-init.py carries the same steps) and from
the live test. `--check` changes nothing and exits 1 when something is
missing, for doctor.sh.

  reconcile-sign-in.py --kcadm "docker exec -i keycloak /opt/keycloak/bin/kcadm.sh"
  reconcile-sign-in.py --url http://127.0.0.1:8080 --user admin --password-env KC_ADMIN_PASSWORD

Keep the claim bodies in step with ensureClientClaim in
apps/portal-api/src/admin/keycloak-admin.service.ts.
"""
from __future__ import annotations

import argparse
import json
import os
import shlex
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

CLIENTS = ("portal-web", "field-app", "esri-desktop", "qgis-plugin", "arcgis-pro-addin")

CLAIMS = {
    "idp_alias": {
        "name": "idp_alias",
        "protocol": "openid-connect",
        "consentRequired": False,
        "protocolMapper": "oidc-usersessionmodel-note-mapper",
        "config": {
            "user.session.note": "identity_provider",
            "claim.name": "idp_alias",
            "jsonType.label": "String",
            "id.token.claim": "true",
            "access.token.claim": "true",
        },
    },
    "idp_groups": {
        "name": "idp_groups",
        "protocol": "openid-connect",
        "consentRequired": False,
        "protocolMapper": "oidc-usermodel-attribute-mapper",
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
}


class Rest:
    """The Admin REST API with a master-realm admin password login."""

    def __init__(self, url: str, user: str, password: str, realm: str) -> None:
        self.url = url.rstrip("/")
        self.realm = realm
        form = urllib.parse.urlencode(
            {"grant_type": "password", "client_id": "admin-cli", "username": user, "password": password}
        ).encode()
        req = urllib.request.Request(f"{self.url}/realms/master/protocol/openid-connect/token", data=form)
        with urllib.request.urlopen(req, timeout=30) as resp:
            self.token = json.load(resp)["access_token"]

    def __call__(self, method: str, path: str, body=None):
        data = None if body is None else json.dumps(body).encode()
        headers = {"Authorization": f"Bearer {self.token}"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(f"{self.url}/admin/realms/{self.realm}{path}", data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as exc:
            return exc.code, None


class Kcadm:
    """kcadm.sh, already logged in as the master admin (deploy.sh does that)."""

    def __init__(self, prefix: str, realm: str) -> None:
        self.prefix = shlex.split(prefix)
        self.realm = realm

    def __call__(self, method: str, path: str, body=None):
        verb = {"GET": "get", "POST": "create", "PUT": "update", "DELETE": "delete"}[method]
        endpoint, _, query = path.lstrip("/").partition("?")
        cmd = [*self.prefix, verb, endpoint, "-r", self.realm]
        for pair in filter(None, query.split("&")):
            cmd += ["-q", pair]
        if body is not None:
            cmd += ["-f", "-"]
        run = subprocess.run(cmd, input=None if body is None else json.dumps(body), capture_output=True, text=True)
        if run.returncode != 0:
            return 500, None
        out = run.stdout.strip()
        try:
            return 200, (json.loads(out) if out.startswith(("[", "{")) else None)
        except ValueError:
            return 200, None


def claims_on(api, say, fix: bool) -> int:
    """Add a missing claim (or replace a wrong kind). Returns how many were wrong."""
    wrong = 0
    for client_id in CLIENTS:
        st, found = api("GET", f"/clients?clientId={urllib.parse.quote(client_id)}")
        if st != 200 or not found:
            continue  # this realm does not have the client
        cid = found[0]["id"]
        st, have = api("GET", f"/clients/{cid}/protocol-mappers/models")
        if st != 200:
            say(f"WARN: could not read the mappers of {client_id}.")
            wrong += 1
            continue
        for name, body in CLAIMS.items():
            mine = next((m for m in have or [] if m.get("name") == name), None)
            if mine and mine.get("protocolMapper") == body["protocolMapper"]:
                continue
            wrong += 1
            if not fix:
                say(f"MISSING: the {name} claim on {client_id}.")
                continue
            if mine:
                st, _ = api("PUT", f"/clients/{cid}/protocol-mappers/models/{mine['id']}", {**body, "id": mine["id"]})
            else:
                st, _ = api("POST", f"/clients/{cid}/protocol-mappers/models", body)
            say(f"{'added' if st < 300 else 'WARN: could not add'} the {name} claim on {client_id}.")
    return wrong


def account_page_off(api, say, fix: bool) -> int:
    """Take manage-account-links off manage-account, and manage-account off the default role."""
    st, found = api("GET", "/clients?clientId=account")
    if st != 200 or not found:
        return 0
    acc = found[0]["id"]
    roles = {}
    for name in ("manage-account", "manage-account-links"):
        st, role = api("GET", f"/clients/{acc}/roles/{name}")
        if st != 200 or not role:
            return 0  # an account client without these roles has nothing to take away
        roles[name] = role
    st, realm = api("GET", "")
    default_id = ((realm or {}).get("defaultRole") or {}).get("id")
    wrong = 0
    pairs = [(roles["manage-account"]["id"], roles["manage-account-links"], "manage-account-links on manage-account")]
    if default_id:
        pairs.append((default_id, roles["manage-account"], "manage-account on the default role"))
    for parent, child, label in pairs:
        st, rows = api("GET", f"/roles-by-id/{parent}/composites")
        if st != 200:
            say(f"WARN: could not read the composites for {label}.")
            wrong += 1
            continue
        if not any(r.get("id") == child["id"] for r in rows or []):
            continue
        wrong += 1
        if not fix:
            say(f"STILL ON: {label}.")
            continue
        st, _ = api("DELETE", f"/roles-by-id/{parent}/composites", [child])
        say(f"{'removed' if st < 300 else 'WARN: could not remove'} {label}.")
    # Anyone who holds either role directly, or through a group, keeps the
    # way round. Report them: taking a role off a person is the operator's call.
    for name in roles:
        for kind, label in (("users", "user"), ("groups", "group")):
            st, rows = api("GET", f"/clients/{acc}/roles/{name}/{kind}?first=0&max=50")
            for row in (rows or []) if st == 200 else []:
                who = row.get("username") or row.get("name")
                if who:
                    wrong += 1
                    say(f"REPORT: {label} {who} holds {name} directly. Remove it in Keycloak's admin console.")
    return wrong


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--kcadm")
    ap.add_argument("--url")
    ap.add_argument("--user", default="admin")
    ap.add_argument("--password-env", default="KC_ADMIN_PASSWORD")
    ap.add_argument("--realm", default="gratis-gis")
    ap.add_argument("--check", action="store_true", help="change nothing; exit 1 when something is missing")
    args = ap.parse_args()
    if args.kcadm:
        api = Kcadm(args.kcadm, args.realm)
    elif args.url:
        api = Rest(args.url, args.user, os.environ[args.password_env], args.realm)
    else:
        ap.error("give --kcadm or --url")
    say = lambda m: print(f"  {m}", flush=True)  # noqa: E731
    fix = not args.check
    wrong = claims_on(api, say, fix) + account_page_off(api, say, fix)
    if args.check:
        return 1 if wrong else 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
