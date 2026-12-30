#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Make a Keycloak realm ready for Admin > Sign-in. Safe to repeat.

Six things the portal's own Keycloak account cannot do for itself, because
it has no manage-clients role on purpose:

1. The `idp_alias` and `idp_groups` claims on the sign-in clients. Group
   roles and "Require your identity provider" depend on them. A realm
   imported by an older release has none, and the import only runs once.
   Also the "too many groups" marker mapper on each sign-in method that has
   the groups mapper, so people in too many groups keep their role.
2. Taking Keycloak's account page away from everyone: `manage-account-links`
   comes off `manage-account`, and `manage-account` comes off the realm's
   default role. Both are ways for a password session to link a provider
   identity to its own account, which would get round "Require your identity
   provider". Nothing in GratisGIS uses the account page. Passwords,
   authenticator apps and first-time password changes go through Keycloak's
   own sign-in and required-action pages, which need neither role.

3. The sign-in languages (English, German, Spanish, French, Brazilian
   Portuguese), offered once to a realm that has none. A marker on the
   realm records it, so languages an admin later switches off stay off. A
   realm that already chose its languages keeps them.
4. Letting people read their own stored provider token: the broker client's
   `read-token` role goes into the realm's default role. Admin > Sign-in
   "Keep checking with the provider" needs it, and refuses to switch on until
   it is there. Keycloak stores no provider token for a method until an admin
   switches the check on for it, so the role gives nobody anything before then.

5. The `auth_time` claim on the same clients. The portal tells a real sign-in
   from a refreshed old session by it (the token's issue time moves on every
   refresh, `auth_time` does not). Keycloak 25 and later put it in the
   `basic` client scope; a client without that scope gets a client mapper
   that does the same.

6. The `kcTheme-kind` setting on each OpenID Connect sign-in method (microsoft
   or google, from its sign-in address), which the login page reads to draw
   the right "Sign in with ..." button. Methods created by an older release
   have none.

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
    "idp_groups_overage": {
        "name": "idp_groups_overage",
        "protocol": "openid-connect",
        "consentRequired": False,
        "protocolMapper": "oidc-usermodel-attribute-mapper",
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
}


OVERAGE_MAPPER = {
    "name": "idp_groups_overage",
    "identityProviderMapper": "oidc-user-attribute-idp-mapper",
    "config": {"claim": "_claim_names.groups", "user.attribute": "idp_groups_overage", "syncMode": "FORCE"},
}


class Rest:
    """The Admin REST API with a master-realm admin password login."""

    def __init__(self, url: str, user: str, password: str, realm: str) -> None:
        self.url = url.rstrip("/")
        if urllib.parse.urlparse(self.url).scheme not in ("http", "https"):
            raise SystemExit("--url must be an http or https address")
        self.realm = realm
        form = urllib.parse.urlencode(
            {"grant_type": "password", "client_id": "admin-cli", "username": user, "password": password}
        ).encode()
        req = urllib.request.Request(f"{self.url}/realms/master/protocol/openid-connect/token", data=form)
        # nosemgrep: dynamic-urllib-use-detected -- the address is checked above to be http or https
        with urllib.request.urlopen(req, timeout=30) as resp:
            self.token = json.load(resp)["access_token"]

    def __call__(self, method: str, path: str, body=None):
        data = None if body is None else json.dumps(body).encode()
        headers = {"Authorization": f"Bearer {self.token}"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(f"{self.url}/admin/realms/{self.realm}{path}", data=data, headers=headers, method=method)
        try:
            # nosemgrep: dynamic-urllib-use-detected -- the address was checked in __init__ to be http or https
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as exc:
            return exc.code, None
        except OSError:
            return 599, None  # Keycloak could not be reached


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
        try:
            # nosemgrep: dangerous-subprocess-use-audit -- no shell; the prefix is the operator's own --kcadm flag and the rest are fixed kcadm verbs and names
            run = subprocess.run(cmd, input=None if body is None else json.dumps(body), capture_output=True, text=True)
        except OSError:
            return 599, None  # the command could not be started
        if run.returncode != 0:
            # Only "not found" is an answer; anything else (Keycloak down,
            # no such container, bad login) is a failure, never "nothing to do".
            missing = "404" in run.stderr or "resource not found" in run.stderr.lower()
            return (404 if missing else 500), None
        out = run.stdout.strip()
        try:
            return 200, (json.loads(out) if out.startswith(("[", "{")) else None)
        except ValueError:
            return 200, None


class Report:
    """What was wrong (`wrong`) and what could not be read or changed (`failed`)."""

    def __init__(self) -> None:
        self.wrong = 0
        self.failed = 0

    def fail(self, message: str) -> None:
        self.failed += 1
        print(f"  WARN: {message}", flush=True)


def same_claim(mapper: dict, body: dict) -> bool:
    """The mapper has the right type and the settings the portal reads."""
    if mapper.get("protocolMapper") != body["protocolMapper"]:
        return False
    have = mapper.get("config") or {}
    return all(str(have.get(k, "")).lower() == str(v).lower() for k, v in body["config"].items())


def claims_on(api, say, fix: bool, rep: Report) -> None:
    """Add a missing claim (or replace a wrong one)."""
    for client_id in CLIENTS:
        st, found = api("GET", f"/clients?clientId={urllib.parse.quote(client_id)}")
        if st != 200:
            rep.fail(f"could not look up the client {client_id} (status {st}).")
            continue
        if not found:
            continue  # this realm does not have the client
        cid = found[0]["id"]
        st, have = api("GET", f"/clients/{cid}/protocol-mappers/models")
        if st != 200:
            rep.fail(f"could not read the mappers of {client_id} (status {st}).")
            continue
        for name, body in CLAIMS.items():
            mine = next((m for m in have or [] if m.get("name") == name), None)
            if mine and same_claim(mine, body):
                continue
            rep.wrong += 1
            if not fix:
                say(f"MISSING: the {name} claim on {client_id}.")
                continue
            if mine:
                st, _ = api("PUT", f"/clients/{cid}/protocol-mappers/models/{mine['id']}", {**body, "id": mine["id"]})
            else:
                st, _ = api("POST", f"/clients/{cid}/protocol-mappers/models", body)
            if st < 300:
                say(f"added the {name} claim on {client_id}.")
            else:
                rep.fail(f"could not add the {name} claim on {client_id} (status {st}).")


def overage_mappers_on(api, say, fix: bool, rep: Report) -> None:
    """Add the "too many groups" marker mapper to every method that has the groups mapper.

    Microsoft Entra leaves the groups out of the token when a person is in too
    many of them, and says so in `_claim_names.groups`. The portal reads that
    marker (the `idp_groups_overage` claim) so such a person keeps their role.
    A method set up before this release has only the groups mapper, and nobody
    re-saves a mapping that works, so it is added here. A method with no groups
    mapper is left alone. Keep the body in step with `ensureGroupClaim` in
    apps/portal-api/src/admin/keycloak-admin.service.ts.
    """
    st, methods = api("GET", "/identity-provider/instances")
    if st != 200:
        rep.fail(f"could not list the sign-in methods (status {st}).")
        return
    for method in methods or []:
        alias = method.get("alias")
        if not alias:
            continue
        base = f"/identity-provider/instances/{urllib.parse.quote(alias, safe='')}/mappers"
        st, have = api("GET", base)
        if st != 200:
            rep.fail(f"could not read the mappers of the sign-in method {alias} (status {st}).")
            continue
        names = {m.get("name"): m for m in have or []}
        groups = names.get("idp_groups")
        if not groups or groups.get("identityProviderMapper") != "oidc-user-attribute-idp-mapper":
            continue
        mine = names.get("idp_groups_overage")
        if mine and (mine.get("config") or {}).get("claim") == OVERAGE_MAPPER["config"]["claim"]:
            continue
        rep.wrong += 1
        if not fix:
            say(f"MISSING: the groups-overage mapper on the sign-in method {alias}.")
            continue
        body = {**OVERAGE_MAPPER, "identityProviderAlias": alias}
        if mine:
            st, _ = api("PUT", f"{base}/{mine['id']}", {**body, "id": mine["id"]})
        else:
            st, _ = api("POST", base, body)
        if st < 300:
            say(f"added the groups-overage mapper to the sign-in method {alias}.")
        else:
            rep.fail(f"could not add the groups-overage mapper to the sign-in method {alias} (status {st}).")


THEME_KIND_KEY = "kcTheme-kind"


def idp_kind(authorization_url: str) -> str | None:
    """Which known provider an address belongs to, for the look of its sign-in button.

    Decided from the address, never from the name an admin typed. Keep the
    hosts in step with `idpThemeKind` in apps/portal-api/src/admin/microsoft-tenant.ts.
    """
    host = (urllib.parse.urlparse(authorization_url or "").hostname or "").lower()
    return {"login.microsoftonline.com": "microsoft", "accounts.google.com": "google"}.get(host)


def theme_kind_on(api, say, fix: bool, rep: Report) -> None:
    """Mark each OpenID Connect sign-in method with the kind of button it gets.

    The login page draws the Microsoft or Google button from the method's
    `kcTheme-kind` setting. The portal sets it when a method is created or its
    address changes; a method created by an older release has none, so it is
    set here. Only that one setting is touched.
    """
    st, methods = api("GET", "/identity-provider/instances")
    if st != 200:
        rep.fail(f"could not list the sign-in methods (status {st}).")
        return
    for method in methods or []:
        alias = method.get("alias")
        if not alias or method.get("providerId") != "oidc":
            continue
        config = dict(method.get("config") or {})
        want = idp_kind(config.get("authorizationUrl", ""))
        if config.get(THEME_KIND_KEY) == want:
            continue
        rep.wrong += 1
        if not fix:
            say(f"MISSING: the button type ({want or 'none'}) on the sign-in method {alias}.")
            continue
        if want:
            config[THEME_KIND_KEY] = want
        else:
            config.pop(THEME_KIND_KEY, None)
        st, _ = api("PUT", f"/identity-provider/instances/{urllib.parse.quote(alias, safe='')}", {**method, "config": config})
        if st < 300:
            say(f"set the button type of the sign-in method {alias} to {want or 'none'}.")
        else:
            rep.fail(f"could not set the button type of the sign-in method {alias} (status {st}).")


AUTH_TIME_MAPPER = {
    "name": "auth_time",
    "protocol": "openid-connect",
    "consentRequired": False,
    "protocolMapper": "oidc-usersessionmodel-note-mapper",
    "config": {
        "user.session.note": "AUTH_TIME",
        "claim.name": "auth_time",
        "jsonType.label": "long",
        "id.token.claim": "true",
        "access.token.claim": "true",
    },
}


def auth_time_on(api, say, fix: bool, rep: Report) -> None:
    """Make sure the sign-in clients put `auth_time` in their tokens."""
    st, scopes = api("GET", "/client-scopes")
    if st != 200:
        rep.fail(f"could not read the client scopes (status {st}).")
        return
    basic = next((sc for sc in scopes or [] if sc.get("name") == "basic"), None)
    for client_id in CLIENTS:
        st, found = api("GET", f"/clients?clientId={urllib.parse.quote(client_id)}")
        if st != 200:
            rep.fail(f"could not look up the client {client_id} (status {st}).")
            continue
        if not found:
            continue
        cid = found[0]["id"]
        st, have = api("GET", f"/clients/{cid}/default-client-scopes")
        if st != 200:
            rep.fail(f"could not read the scopes of {client_id} (status {st}).")
            continue
        if basic and any(sc.get("name") == "basic" for sc in have or []):
            continue
        st, maps = api("GET", f"/clients/{cid}/protocol-mappers/models")
        if st != 200:
            rep.fail(f"could not read the mappers of {client_id} (status {st}).")
            continue
        mine = next((m for m in maps or [] if m.get("name") == "auth_time"), None)
        if mine and same_claim(mine, AUTH_TIME_MAPPER):
            continue
        rep.wrong += 1
        if not fix:
            say(f"MISSING: the auth_time claim on {client_id}.")
            continue
        if mine:
            st, _ = api("PUT", f"/clients/{cid}/protocol-mappers/models/{mine['id']}", {**AUTH_TIME_MAPPER, "id": mine["id"]})
        else:
            st, _ = api("POST", f"/clients/{cid}/protocol-mappers/models", AUTH_TIME_MAPPER)
        if st < 300:
            say(f"added the auth_time claim on {client_id}.")
        else:
            rep.fail(f"could not add the auth_time claim on {client_id} (status {st}).")


def account_page_off(api, say, fix: bool, rep: Report) -> None:
    """Take manage-account-links off manage-account, and manage-account off the default role."""
    st, found = api("GET", "/clients?clientId=account")
    if st != 200:
        rep.fail(f"could not look up the account client (status {st}).")
        return
    if not found:
        return  # a realm without an account client has nothing to take away
    acc = found[0]["id"]
    roles = {}
    for name in ("manage-account", "manage-account-links"):
        st, role = api("GET", f"/clients/{acc}/roles/{name}")
        if st == 404:
            return  # an account client without these roles has nothing to take away
        if st != 200 or not role:
            rep.fail(f"could not read the role {name} (status {st}).")
            return
        roles[name] = role
    st, realm = api("GET", "")
    default_id = ((realm or {}).get("defaultRole") or {}).get("id")
    if st != 200 or not default_id:
        rep.fail(f"could not read the realm's default role (status {st}).")
    pairs = [(roles["manage-account"]["id"], roles["manage-account-links"], "manage-account-links on manage-account")]
    if default_id:
        pairs.append((default_id, roles["manage-account"], "manage-account on the default role"))
    for parent, child, label in pairs:
        st, rows = api("GET", f"/roles-by-id/{parent}/composites")
        if st != 200:
            rep.fail(f"could not read the composites for {label} (status {st}).")
            continue
        if not any(r.get("id") == child["id"] for r in rows or []):
            continue
        rep.wrong += 1
        if not fix:
            say(f"STILL ON: {label}.")
            continue
        st, _ = api("DELETE", f"/roles-by-id/{parent}/composites", [child])
        if st < 300:
            say(f"removed {label}.")
        else:
            rep.fail(f"could not remove {label} (status {st}).")
    # Anyone who holds either role directly, or through a group, keeps the
    # way round. Report them: taking a role off a person is the operator's call.
    for name in roles:
        for kind, label in (("users", "user"), ("groups", "group")):
            st, rows = api("GET", f"/clients/{acc}/roles/{name}/{kind}?first=0&max=50")
            if st != 200:
                rep.fail(f"could not list the {kind} holding {name} (status {st}).")
                continue
            for row in rows or []:
                who = row.get("username") or row.get("name")
                if who:
                    rep.wrong += 1
                    say(f"REPORT: {label} {who} holds {name} directly. Remove it in Keycloak's admin console.")


LANGUAGES = ["en", "de", "es", "fr", "pt-BR"]
# Realm attribute that says the languages were offered once. Keep in step
# with SIGN_IN_LANGUAGES_MARKER in infra/nas-init.py and the realm templates.
LANGUAGES_MARKER = "gratisSignInLanguages"


def languages_on(api, say, fix: bool, rep: Report) -> None:
    """Offer the sign-in languages the portal ships, once.

    A marker on the realm records that this was done, so an admin who later
    switches languages off in Keycloak keeps them off. A realm that already
    has languages on keeps whatever it chose. This is a nicety, not a
    security setting: it is never counted as something wrong, so --check
    and doctor.sh ignore it.

    Only the language fields and the attributes map go in the update, and
    the attributes map is the realm's own plus the marker: Keycloak drops
    attributes that are missing from the map it is sent.
    """
    st, realm = api("GET", "")
    if st != 200 or not isinstance(realm, dict):
        rep.fail(f"could not read the realm's languages (status {st}).")
        return
    attrs = dict(realm.get("attributes") or {})
    if LANGUAGES_MARKER in attrs:
        return
    already_on = bool(realm.get("internationalizationEnabled"))
    if not fix:
        if not already_on:
            say("NOTE: sign-in languages are not offered yet (pages stay in English).")
        return
    attrs[LANGUAGES_MARKER] = "offered"
    body: dict = {"attributes": attrs}
    if not already_on:
        body.update({"internationalizationEnabled": True, "supportedLocales": LANGUAGES, "defaultLocale": "en"})
    st, _ = api("PUT", "", body)
    if st < 300:
        if not already_on:
            say("turned on the sign-in languages (en, de, es, fr, pt-BR).")
    else:
        rep.fail(f"could not turn on the sign-in languages (status {st}).")
def read_token_role(api, say, fix: bool, rep: Report) -> None:
    """Put the broker client's read-token role into the realm's default role (whatever that role is called)."""
    st, found = api("GET", "/clients?clientId=broker")
    if st != 200:
        rep.fail(f"could not look up the broker client (status {st}).")
        return
    if not found:
        return
    broker = found[0]["id"]
    st, role = api("GET", f"/clients/{broker}/roles/read-token")
    if st == 404:
        return  # a realm without this role has nothing to give
    if st != 200 or not role:
        rep.fail(f"could not read the read-token role (status {st}).")
        return
    st, realm = api("GET", "")
    default_id = ((realm or {}).get("defaultRole") or {}).get("id")
    if st != 200 or not default_id:
        rep.fail(f"could not read the realm's default role (status {st}).")
        return
    st, rows = api("GET", f"/roles-by-id/{default_id}/composites")
    if st != 200:
        rep.fail(f"could not read the composites of the default role (status {st}).")
        return
    if any(r.get("id") == role["id"] for r in rows or []):
        return
    rep.wrong += 1
    if not fix:
        say("MISSING: the read-token role on the default role (needed for Keep checking with the provider).")
        return
    st, _ = api("POST", f"/roles-by-id/{default_id}/composites", [role])
    if st < 300 or st == 409:
        say("added the read-token role to the default role.")
    else:
        rep.fail(f"could not add the read-token role to the default role (status {st}).")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--kcadm")
    ap.add_argument("--url")
    ap.add_argument("--user", default="admin")
    ap.add_argument("--password-env", default="KC_ADMIN_PASSWORD")
    ap.add_argument("--realm", default="gratis-gis")
    ap.add_argument("--check", action="store_true", help="change nothing; exit 1 when something is missing")
    args = ap.parse_args()
    try:
        if args.kcadm:
            api = Kcadm(args.kcadm, args.realm)
        elif args.url:
            api = Rest(args.url, args.user, os.environ[args.password_env], args.realm)
        else:
            ap.error("give --kcadm or --url")
    except (OSError, KeyError, ValueError) as exc:
        print(f"  WARN: could not sign in to Keycloak ({exc.__class__.__name__}).", flush=True)
        return 1
    say = lambda m: print(f"  {m}", flush=True)  # noqa: E731
    fix = not args.check
    rep = Report()
    claims_on(api, say, fix, rep)
    overage_mappers_on(api, say, fix, rep)
    auth_time_on(api, say, fix, rep)
    account_page_off(api, say, fix, rep)
    languages_on(api, say, fix, rep)
    read_token_role(api, say, fix, rep)
    theme_kind_on(api, say, fix, rep)
    # A read or write that failed is never "all in order": exit 1 in both
    # modes. --check also exits 1 when something is still to do.
    if rep.failed:
        return 1
    return 1 if args.check and rep.wrong else 0


if __name__ == "__main__":
    sys.exit(main())
