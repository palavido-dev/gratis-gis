#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Declare org, org_role, idp_groups and idp_groups_overage on the Keycloak user-profile schema.

It uses only the Python standard library and talks to Keycloak over
the Docker bridge, because Caddy blocks /admin and the master realm on
the public name.

    KC_ADMIN_PASS='...' python3 infra/keycloak/patch-user-profile-via-docker.py

KC_URL overrides container discovery. The password is an environment
variable, never a command-line argument.

deploy.sh and restore-golden.sh already hold a kcadm session, so they
use the filter mode instead: the schema JSON on stdin, the patched
schema on stdout. Exit 0 means it changed, 3 means nothing to do.

    kcadm.sh get users/profile -r gratis-gis | python3 ... --filter
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

# Not required: a person whose provider sends no email, or only one name
# (a one-word display name has no last name), would otherwise stop on
# "Update Account Information" at the first sign-in.
OPTIONAL_ATTRIBUTES = ("email", "firstName", "lastName")

ORG_ATTRIBUTE = {
    "name": "org",
    "displayName": "Organization",
    # Admin only for both. The token and the portal read these, and nobody
    # should see them as boxes on their own profile page.
    "permissions": {"view": ["admin"], "edit": ["admin"]},
    "multivalued": False,
}
ORG_ROLE_ATTRIBUTE = {
    "name": "org_role",
    "displayName": "Org role",
    "permissions": {"view": ["admin"], "edit": ["admin"]},
    "multivalued": False,
}
IDP_GROUPS_ATTRIBUTE = {
    "name": "idp_groups",
    "displayName": "Provider groups",
    # Admin only for both. A person who could edit this could grant
    # themselves a role that is mapped from a provider group.
    "permissions": {"view": ["admin"], "edit": ["admin"]},
    "multivalued": True,
}


IDP_GROUPS_OVERAGE_ATTRIBUTE = {
    "name": "idp_groups_overage",
    "displayName": "Provider groups, too many to list",
    "permissions": {"view": ["admin"], "edit": ["admin"]},
    "multivalued": False,
}


def ensure_org_attributes(schema: dict) -> bool:
    """Add org, org_role, idp_groups and idp_groups_overage when missing, and make email and the names optional. Returns True if schema changed."""
    attributes = schema.setdefault("attributes", [])
    if not isinstance(attributes, list):
        raise SystemExit("Keycloak user-profile schema has no attributes list")
    names = {item.get("name") for item in attributes if isinstance(item, dict)}
    changed = False
    # Organization and role are shown to administrators only.
    for item in attributes:
        if not isinstance(item, dict):
            continue
        want = {"org": ORG_ATTRIBUTE, "org_role": ORG_ROLE_ATTRIBUTE, "idp_groups": IDP_GROUPS_ATTRIBUTE, "idp_groups_overage": IDP_GROUPS_OVERAGE_ATTRIBUTE}.get(item.get("name"))
        if want is not None and item.get("permissions") != want["permissions"]:
            item["permissions"] = dict(want["permissions"])
            changed = True
    # Email and the two names are not required. A person whose provider sends
    # no email (Microsoft Entra, for an account with a sign-in name and no
    # mailbox) or only one name would otherwise stop on "Update Account
    # Information" at the first sign-in. Local accounts still get an address:
    # invitations and Admin > Users need one before they create the account,
    # and password reset needs the address on the account.
    for item in attributes:
        if isinstance(item, dict) and item.get("name") in OPTIONAL_ATTRIBUTES and item.get("required"):
            del item["required"]
            changed = True
    if "org" not in names:
        attributes.append(dict(ORG_ATTRIBUTE))
        changed = True
    if "org_role" not in names:
        attributes.append(dict(ORG_ROLE_ATTRIBUTE))
        changed = True
    if "idp_groups" not in names:
        attributes.append(dict(IDP_GROUPS_ATTRIBUTE))
        changed = True
    if "idp_groups_overage" not in names:
        attributes.append(dict(IDP_GROUPS_OVERAGE_ATTRIBUTE))
        changed = True
    return changed


def _keycloak_base_url() -> str:
    explicit = os.environ.get("KC_URL", "").strip()
    if explicit:
        return explicit.rstrip("/")
    ids = subprocess.check_output(
        [
            "docker",
            "ps",
            "-q",
            "--filter",
            "name=gratis-gis-prod-keycloak",
        ],
        text=True,
    ).split()
    if len(ids) != 1:
        raise SystemExit(
            "expected one running container named gratis-gis-prod-keycloak, "
            f"found {len(ids)}. Start the stack first, or set KC_URL."
        )
    info = json.loads(
        subprocess.check_output(["docker", "inspect", ids[0]], text=True)
    )
    for net in info[0]["NetworkSettings"]["Networks"].values():
        ip = net.get("IPAddress") or ""
        if ip:
            return f"http://{ip}:8080"
    raise SystemExit("keycloak container has no Docker network address")


def _request(url: str, method: str, body: dict | None, token: str | None) -> tuple[int, dict]:
    data = None if body is None else json.dumps(body).encode()
    headers = {"Accept": "application/json"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read()
            parsed = json.loads(raw) if raw else {}
            return resp.status, parsed
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        raise SystemExit(f"{method} {url} returned HTTP {exc.code}: {detail}") from exc


def main() -> None:
    password = os.environ.get("KC_ADMIN_PASS", "")
    if not password:
        raise SystemExit("KC_ADMIN_PASS is required (Keycloak admin password)")
    user = os.environ.get("KC_ADMIN_USER", "admin")
    realm = os.environ.get("KC_REALM", "gratis-gis")
    base = _keycloak_base_url()
    form = urllib.parse.urlencode(
        {
            "client_id": "admin-cli",
            "username": user,
            "password": password,
            "grant_type": "password",
        }
    ).encode()
    token_req = urllib.request.Request(
        f"{base}/realms/master/protocol/openid-connect/token",
        data=form,
        method="POST",
    )
    try:
        with urllib.request.urlopen(token_req, timeout=30) as resp:
            token = json.loads(resp.read()).get("access_token") or ""
    except urllib.error.URLError as exc:
        raise SystemExit(f"could not reach Keycloak at {base}: {exc}") from exc
    if not token:
        raise SystemExit("Keycloak did not return an admin token")
    status, schema = _request(
        f"{base}/admin/realms/{realm}/users/profile", "GET", None, token
    )
    if status != 200:
        raise SystemExit(f"reading the user-profile schema returned HTTP {status}")
    if not ensure_org_attributes(schema):
        print("user-profile schema already declares org, org_role, idp_groups and idp_groups_overage; nothing to do.")
        return
    put_status, _ = _request(
        f"{base}/admin/realms/{realm}/users/profile", "PUT", schema, token
    )
    if put_status not in (200, 204):
        raise SystemExit(f"updating the user-profile schema returned HTTP {put_status}")
    print("user-profile schema now declares org, org_role, idp_groups and idp_groups_overage.")


def filter_main() -> int:
    schema = json.load(sys.stdin)
    if not isinstance(schema, dict):
        raise SystemExit("user-profile schema is not a JSON object")
    changed = ensure_org_attributes(schema)
    json.dump(schema, sys.stdout)
    return 0 if changed else 3


if __name__ == "__main__":
    if sys.argv[1:] == ["--filter"]:
        sys.exit(filter_main())
    main()
