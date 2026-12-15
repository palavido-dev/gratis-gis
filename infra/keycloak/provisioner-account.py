#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Create the narrow Keycloak account that registers web app addresses.

The portal API's own service account (portal-api-admin) is deliberately
left without client-management rights. Adding a sign-in address to the
web client needs exactly that, so this script makes a second service
account, portal-provisioner, and limits it with Keycloak's fine-grained
admin permissions:

  - it can read and edit the one web client (portal-web) and nothing
    else: no other client, no users, no roles, no identity providers;
  - it cannot delete that client (the "manage" permission is not given,
    only "view" and "configure");
  - its only realm-management role is query-clients, which Keycloak
    needs before it will answer a client lookup at all. The lookup then
    returns only the clients the account may view.

It needs the Keycloak server started with
--features=admin-fine-grained-authz:v1. This script uses the version 1
permission API; since Keycloak 26.2 the plain name means version 2.
Idempotent: safe to run on every deploy.

    KC_ADMIN_PASS='...' PROVISIONER_SECRET='...' \\
        python3 infra/keycloak/provisioner-account.py

KC_URL overrides container discovery, KC_REALM and KC_ADMIN_USER the
realm and admin name, WEB_CLIENT_ID the client to scope to (default
portal-web). PROVISIONER_SECRET is required when the client is created
and, when given, is also set on an existing client. Secrets come from
the environment, never the command line.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

CLIENT_ID = "portal-provisioner"
POLICY_NAME = "portal-provisioner-client"
# Scopes on the web client's permission set that the account holds.
GRANTED_SCOPES = ("view", "configure")
# Scopes that must stay out of its reach, even if a policy was added.
WITHHELD_SCOPES = ("manage", "map-roles", "map-roles-client-scope", "map-roles-composite", "token-exchange")


class Api:
    def __init__(self, base: str, realm: str, token: str) -> None:
        self.base, self.realm, self.token = base, realm, token

    def call(self, method: str, path: str, body=None, ok=(200, 201, 204)):
        data = None if body is None else json.dumps(body).encode()
        headers = {"Authorization": f"Bearer {self.token}", "Accept": "application/json"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(
            f"{self.base}/admin/realms/{self.realm}{path}", data=data, headers=headers, method=method
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                parsed = json.loads(raw) if raw else None
                if resp.status not in ok:
                    raise SystemExit(f"{method} {path} returned HTTP {resp.status}")
                return parsed
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:300]
            raise SystemExit(f"{method} {path} returned HTTP {exc.code}: {detail}") from exc


def _login(base: str) -> str:
    password = os.environ.get("KC_ADMIN_PASS", "")
    if not password:
        raise SystemExit("KC_ADMIN_PASS is required (Keycloak admin password)")
    form = urllib.parse.urlencode(
        {
            "client_id": "admin-cli",
            "username": os.environ.get("KC_ADMIN_USER", "admin"),
            "password": password,
            "grant_type": "password",
        }
    ).encode()
    req = urllib.request.Request(f"{base}/realms/master/protocol/openid-connect/token", data=form, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            token = json.loads(resp.read()).get("access_token") or ""
    except urllib.error.URLError as exc:
        raise SystemExit(f"could not reach Keycloak at {base}: {exc}") from exc
    if not token:
        raise SystemExit("Keycloak did not return an admin token")
    return token


def _base_url() -> str:
    # Reuse the container discovery from the user-profile script.
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("kc_profile", os.path.join(here, "patch-user-profile-via-docker.py"))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod._keycloak_base_url()


def one(rows, what: str):
    if not rows:
        raise SystemExit(f"{what} not found")
    return rows[0]


def ensure_account(api: Api, secret: str) -> tuple[str, str]:
    """Create or update the client. Returns (client uuid, service account user id)."""
    rows = api.call("GET", f"/clients?clientId={CLIENT_ID}")
    rep = {
        "clientId": CLIENT_ID,
        "name": "Web app address registration",
        "enabled": True,
        "publicClient": False,
        "serviceAccountsEnabled": True,
        "standardFlowEnabled": False,
        "implicitFlowEnabled": False,
        "directAccessGrantsEnabled": False,
        "clientAuthenticatorType": "client-secret",
        "fullScopeAllowed": True,  # the account holds one role, query-clients
        "defaultClientScopes": [],
        "optionalClientScopes": [],
    }
    if secret:
        rep["secret"] = secret
    if rows:
        uuid = rows[0]["id"]
        current = api.call("GET", f"/clients/{uuid}")
        current.update({k: v for k, v in rep.items() if k not in ("defaultClientScopes", "optionalClientScopes")})
        api.call("PUT", f"/clients/{uuid}", current)
    else:
        if not secret:
            raise SystemExit("PROVISIONER_SECRET is required to create the client")
        api.call("POST", "/clients", rep)
        uuid = one(api.call("GET", f"/clients?clientId={CLIENT_ID}"), CLIENT_ID)["id"]
    sa = api.call("GET", f"/clients/{uuid}/service-account-user")
    return uuid, sa["id"]


def ensure_role(api: Api, realm_mgmt: str, sa_user: str) -> None:
    role = api.call("GET", f"/clients/{realm_mgmt}/roles/query-clients")
    mapped = api.call("GET", f"/users/{sa_user}/role-mappings/clients/{realm_mgmt}") or []
    wanted = {role["id"]}
    extra = [r for r in mapped if r["id"] not in wanted]
    if extra:
        api.call("DELETE", f"/users/{sa_user}/role-mappings/clients/{realm_mgmt}", extra)
    if role["id"] not in {r["id"] for r in mapped}:
        api.call("POST", f"/users/{sa_user}/role-mappings/clients/{realm_mgmt}", [role])


def ensure_admin_api_scope(api: Api, client: str) -> None:
    """Give the account the kc-admin-api scope Keycloak 26.8.2 requires.

    Tokens without it are refused by the Admin API. Keycloak creates the
    scope in each realm itself; a Keycloak that has none needs nothing.
    Reads the assignment back, so a miss stops the run instead of
    showing up later as a 401.
    """
    scopes = [s for s in api.call("GET", "/client-scopes") or [] if s.get("name") == "kc-admin-api"]
    if not scopes:
        return
    api.call("PUT", f"/clients/{client}/default-client-scopes/{scopes[0]['id']}")
    have = {s.get("name") for s in api.call("GET", f"/clients/{client}/default-client-scopes") or []}
    if "kc-admin-api" not in have:
        raise SystemExit(f"{CLIENT_ID} did not get the kc-admin-api scope")


def ensure_permissions(api: Api, realm_mgmt: str, web: str, prov: str) -> None:
    perms = api.call("PUT", f"/clients/{web}/management/permissions", {"enabled": True})
    scopes = perms.get("scopePermissions") or {}
    server = f"/clients/{realm_mgmt}/authz/resource-server"
    found = api.call("GET", f"{server}/policy?name={POLICY_NAME}") or []
    body = {
        "name": POLICY_NAME,
        "type": "client",
        "logic": "POSITIVE",
        "decisionStrategy": "UNANIMOUS",
        "clients": [prov],
    }
    if found:
        policy_id = found[0]["id"]
        api.call("PUT", f"{server}/policy/client/{policy_id}", {**body, "id": policy_id})
    else:
        api.call("POST", f"{server}/policy/client", body)
        policy_id = one(api.call("GET", f"{server}/policy?name={POLICY_NAME}"), POLICY_NAME)["id"]

    def set_policies(scope: str, keep_ours: bool) -> None:
        permission_id = scopes.get(scope)
        if not permission_id:
            return
        cur = api.call("GET", f"{server}/permission/scope/{permission_id}")
        resources = api.call("GET", f"{server}/policy/{permission_id}/resources") or []
        scope_rows = api.call("GET", f"{server}/policy/{permission_id}/scopes") or []
        existing = api.call("GET", f"{server}/policy/{permission_id}/associatedPolicies") or []
        ids = {p["id"] for p in existing}
        ids.discard(policy_id)
        if keep_ours:
            ids.add(policy_id)
        cur.update(
            policies=sorted(ids),
            resources=[r["_id"] for r in resources],
            scopes=[s["id"] for s in scope_rows],
        )
        api.call("PUT", f"{server}/permission/scope/{permission_id}", cur)

    for scope in GRANTED_SCOPES:
        set_policies(scope, True)
    for scope in WITHHELD_SCOPES:
        set_policies(scope, False)


def main() -> None:
    base = os.environ.get("KC_URL", "").strip().rstrip("/") or _base_url()
    realm = os.environ.get("KC_REALM", "gratis-gis")
    web_id = os.environ.get("WEB_CLIENT_ID", "portal-web")
    api = Api(base, realm, _login(base))
    web = one(api.call("GET", f"/clients?clientId={web_id}"), web_id)["id"]
    realm_mgmt = one(api.call("GET", "/clients?clientId=realm-management"), "realm-management")["id"]
    prov, sa_user = ensure_account(api, os.environ.get("PROVISIONER_SECRET", ""))
    ensure_role(api, realm_mgmt, sa_user)
    ensure_admin_api_scope(api, prov)
    try:
        ensure_permissions(api, realm_mgmt, web, prov)
    except SystemExit as exc:
        raise SystemExit(
            f"{exc}\nIs Keycloak running with --features=admin-fine-grained-authz:v1?"
        ) from exc
    print(f"{CLIENT_ID} can now view and edit {web_id} only.")


if __name__ == "__main__":
    sys.exit(main())
