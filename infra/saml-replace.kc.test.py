#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Steps for saml-replace.kc.test.sh: Replace metadata on a SAML method against a REAL Keycloak 26.

Standard library plus Node (the jest spec runs the portal's own code). One Keycloak holds two realms: the
install's realm (`KC_SP_REALM`, default samlsp) brokers to a second realm (`KC_IDP_REALM`, default samlidp)
that plays the university's identity provider over SAML. The steps:
  1. Both realms are made, and a SAML method `campus` is added to the first from the provider's current
     metadata (the way Admin > Sign-in adds one).
  2. The provider rotates its signing key (a new certificate, the same provider ID).
  3. The jest spec apps/portal-api/src/admin/keycloak-admin.saml-replace.kc.spec.ts runs the portal's
     inspectSamlMetadata and replaceSamlMetadata against it and checks:
       - a sign-in signed with the new certificate is refused before the replace and works after it,
       - the method's settings come only from the new metadata (nothing is left from the old one),
       - a changed provider ID is shown before it is applied, the person's link survives it, and putting the
         real metadata back lets the same person in again without a second account,
       - when the saved settings do not read back as safe the old settings are put back.
This script also performs the sign-ins for the spec (`login USER`): a browser-less walk through the provider's
login page and back, ending in an authorization code that is exchanged for the person's id token.
The portal's own admin account is not used here: the master realm admin's token stands in for it, because only
the replace code is under test.
"""
from __future__ import annotations

import base64
import http.cookiejar
import html
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid

BASE = os.environ.get("KC_BASE", "http://127.0.0.1:8080")
ADMIN_USER = os.environ.get("KC_ADMIN_USER", "admin")
ADMIN_PASS = os.environ.get("KC_ADMIN_PASSWORD", "bootstrap-test-secret")
SP = os.environ.get("KC_SP_REALM", "samlsp")
IDP = os.environ.get("KC_IDP_REALM", "samlidp")
WORK = os.environ.get("KC_WORK_DIR", "/tmp/gg-saml-replace")
REDIRECT = "http://localhost/cb"


class _Stop(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):  # hand redirects back to the caller
        return None


def _opener(jar=None):
    jar = jar if jar is not None else http.cookiejar.CookieJar(http.cookiejar.DefaultCookiePolicy(secure_protocols=("http", "https")))
    return urllib.request.build_opener(_Stop, urllib.request.HTTPCookieProcessor(jar)), jar


def _call(opener, req):
    try:
        r = opener.open(req, timeout=30)
        return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def admin_token() -> str:
    data = urllib.parse.urlencode({"client_id": "admin-cli", "username": ADMIN_USER, "password": ADMIN_PASS, "grant_type": "password"}).encode()
    op, _ = _opener()
    st, _, body = _call(op, urllib.request.Request(f"{BASE}/realms/master/protocol/openid-connect/token", data=data))
    if st != 200:
        raise SystemExit(f"FAIL: admin token {st}")
    return json.loads(body)["access_token"]


def api(method: str, path: str, body=None, expect=(200, 201, 204), raw: bytes | None = None, ctype: str | None = None):
    op, _ = _opener()
    headers = {"authorization": f"Bearer {admin_token()}"}
    data = raw
    if body is not None:
        data = json.dumps(body).encode()
        headers["content-type"] = "application/json"
    if ctype:
        headers["content-type"] = ctype
    st, _, out = _call(op, urllib.request.Request(f"{BASE}/admin/realms{path}", data=data, method=method, headers=headers))
    if st not in expect:
        raise SystemExit(f"FAIL: {method} {path} -> {st} {out[:300]!r}")
    try:
        return st, json.loads(out) if out else None
    except ValueError:
        return st, out


def relax_profile(realm: str) -> None:
    prof = api("GET", f"/{realm}/users/profile")[1]
    for a in prof["attributes"]:
        a.pop("required", None)
    api("PUT", f"/{realm}/users/profile", prof)


def multipart(fields: dict, file_name: str, file_bytes: bytes) -> tuple[bytes, str]:
    b = uuid.uuid4().hex
    parts = []
    for k, v in fields.items():
        parts.append(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    parts.append(f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="{file_name}"\r\nContent-Type: text/xml\r\n\r\n'.encode() + file_bytes + b"\r\n")
    parts.append(f"--{b}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={b}"


def descriptor() -> bytes:
    op, _ = _opener()
    st, _, body = _call(op, urllib.request.Request(f"{BASE}/realms/{IDP}/protocol/saml/descriptor"))
    if st != 200:
        raise SystemExit(f"FAIL: descriptor {st}")
    return body


def setup() -> None:
    os.makedirs(WORK, exist_ok=True)
    for realm in (SP, IDP):
        api("DELETE", f"/{realm}", expect=(204, 404))
        api("POST", "", {"realm": realm, "enabled": True, "sslRequired": "none"})
        relax_profile(realm)
    api("POST", f"/{SP}/clients", {"clientId": "web", "publicClient": True, "redirectUris": [f"{REDIRECT}*"], "standardFlowEnabled": True})
    # The provider: a SAML client for the install's realm, and a person who can sign in.
    saml = {
        "clientId": f"{BASE}/realms/{SP}",
        "protocol": "saml",
        "enabled": True,
        "redirectUris": [f"{BASE}/realms/{SP}/broker/campus/endpoint*"],
        "attributes": {
            "saml.assertion.signature": "true",
            "saml.server.signature": "true",
            "saml.client.signature": "false",
            "saml_name_id_format": "persistent",
            "saml_assertion_consumer_url_post": f"{BASE}/realms/{SP}/broker/campus/endpoint",
        },
        "protocolMappers": [
            {"name": n, "protocol": "saml", "protocolMapper": "saml-user-property-mapper", "config": {"user.attribute": a, "attribute.name": n, "attribute.nameformat": "Basic"}}
            for n, a in (("email", "email"), ("firstName", "firstName"), ("lastName", "lastName"))
        ],
    }
    api("POST", f"/{IDP}/clients", saml)
    api("POST", f"/{IDP}/users", {"username": "alice", "enabled": True, "email": "alice@campus.test", "emailVerified": True, "firstName": "Alice", "lastName": "X", "credentials": [{"type": "password", "value": "pw", "temporary": False}]})
    old = descriptor()
    with open(os.path.join(WORK, "old.xml"), "wb") as f:
        f.write(old)
    # The method, added from the provider's current metadata the way the portal adds one.
    body, ctype = multipart({"providerId": "saml"}, "m.xml", old)
    imp = api("POST", f"/{SP}/identity-provider/import-config", raw=body, ctype=ctype)[1]
    cfg = dict(imp)
    cfg.update(
        validateSignature="true", wantAssertionsSigned="false", useMetadataDescriptorUrl="false", allowedClockSkew="60", postBindingResponse="true",
        forceAuthn="false", principalType="SUBJECT", nameIDPolicyFormat="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent", backchannelSupported="false",
        syncMode="IMPORT", gratisDomain="campus.test",
    )
    api("POST", f"/{SP}/identity-provider/instances", {
        "alias": "campus", "displayName": "Campus", "providerId": "saml", "enabled": True, "trustEmail": True, "storeToken": False,
        "firstBrokerLoginFlowAlias": "first broker login", "config": cfg,
    })
    for a, u in (("email", "email"), ("firstName", "firstName"), ("lastName", "lastName"), ("email", "username")):
        api("POST", f"/{SP}/identity-provider/instances/campus/mappers", {
            "name": f"{u}_{a}", "identityProviderAlias": "campus", "identityProviderMapper": "saml-user-attribute-idp-mapper",
            "config": {"attribute.name": a, "user.attribute": u, "syncMode": "INHERIT"},
        })
    # The provider rotates its signing key: a new certificate, the same provider ID.
    parent = api("GET", f"/{IDP}")[1]["id"]
    keys = api("GET", f"/{IDP}/components?type=org.keycloak.keys.KeyProvider")[1]
    api("POST", f"/{IDP}/components", {
        "name": "rsa-rotated", "providerId": "rsa-generated", "providerType": "org.keycloak.keys.KeyProvider", "parentId": parent,
        "config": {"priority": ["500"], "keySize": ["2048"], "active": ["true"], "enabled": ["true"]},
    })
    for c in keys:
        if c["providerId"] in ("rsa-generated", "rsa-enc-generated"):
            c["config"]["active"] = ["false"]
            c["config"]["enabled"] = ["false"]
            api("PUT", f"/{IDP}/components/{c['id']}", c)
    print("ok: realms, the provider, the method `campus` (old certificate) and the provider's rotated key are in place")


def _forms(text: str):
    return re.findall(r'<form[^>]*action="([^"]*)"[^>]*>(.*?)</form>', text, re.S)


def login(user: str) -> dict:
    """Walk a browser-less sign-in through the SAML method. Returns {kind, detail, users}."""
    op, _ = _opener()
    url = f"{BASE}/realms/{SP}/protocol/openid-connect/auth?" + urllib.parse.urlencode(
        {"client_id": "web", "response_type": "code", "scope": "openid", "redirect_uri": REDIRECT, "kc_idp_hint": "campus"}
    )
    method, data = "GET", None
    kind, detail = "LOOP", ""
    for _ in range(14):
        st, headers, body = _call(op, urllib.request.Request(url, data=data, method=method))
        data, method = None, "GET"
        if st in (301, 302, 303, 307):
            url = urllib.parse.urljoin(url, headers.get("Location") or headers.get("location") or "")
            if url.startswith(REDIRECT):
                code = urllib.parse.parse_qs(urllib.parse.urlparse(url).query).get("code", [""])[0]
                tok = urllib.parse.urlencode({"grant_type": "authorization_code", "client_id": "web", "code": code, "redirect_uri": REDIRECT}).encode()
                st2, _, out = _call(_opener()[0], urllib.request.Request(f"{BASE}/realms/{SP}/protocol/openid-connect/token", data=tok))
                idt = json.loads(base64.urlsafe_b64decode(json.loads(out)["id_token"].split(".")[1] + "==")) if st2 == 200 else {}
                kind, detail = ("TOKEN", {k: idt.get(k) for k in ("sub", "preferred_username", "email")}) if idt else ("PAGE", "token exchange failed")
                break
            continue
        text = body.decode("utf-8", "replace")
        forms = _forms(text)
        if not forms:
            kind, detail = "PAGE", re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", text))[:200]
            break
        action, inner = forms[0]
        action = html.unescape(action)
        fields = {}
        for m in re.finditer(r"<input[^>]*>", inner):
            n = re.search(r'name="([^"]*)"', m.group(0))
            v = re.search(r'value="([^"]*)"', m.group(0))
            if n:
                fields[n.group(1)] = html.unescape(v.group(1)) if v else ""
        if "username" in fields and "password" in fields:
            if f"/realms/{IDP}/" not in url and f"/realms/{IDP}/" not in action:
                kind, detail = "PAGE", "a password page of the install's own realm"
                break
            fields["username"], fields["password"] = user, "pw"
        url, method, data = urllib.parse.urljoin(url, action), "POST", urllib.parse.urlencode(fields).encode()
        op.addheaders = []
        # A form posted by the browser carries its page as the referer; Keycloak does not need it.
    users = [u["username"] for u in api("GET", f"/{SP}/users?max=50")[1]]
    return {"kind": kind, "detail": detail, "users": sorted(users)}


def run() -> int:
    setup()
    root = os.environ.get("GG_REPO_ROOT", os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
    env = dict(os.environ)
    env.update(
        KC_LIVE_URL=BASE, KEYCLOAK_REALM=SP, KC_SP_REALM=SP, KC_IDP_REALM=IDP, KC_ADMIN_USER=ADMIN_USER, KC_ADMIN_PASSWORD=ADMIN_PASS,
        KC_OLD_META=os.path.join(WORK, "old.xml"), KC_LOGIN_CMD=f"python3 -I {os.path.abspath(__file__)} login",
        KC_BASE=BASE, KC_WORK_DIR=WORK,
    )
    cmd = os.environ.get("KC_JEST_CMD", "pnpm --filter @gratis-gis/portal-api test keycloak-admin.saml-replace.kc")
    # nosemgrep: dangerous-subprocess-use-audit, dangerous-subprocess-use-tainted-env-args -- test harness, no shell, arguments are fixed by this file
    r = subprocess.run(cmd.split(), env=env, cwd=root, capture_output=True, text=True)
    tail = (r.stdout + r.stderr)[-3000:]
    print(("PASS" if r.returncode == 0 else "FAIL") + ": Replace metadata against a real Keycloak (jest keycloak-admin.saml-replace.kc)")
    if r.returncode != 0:
        print(tail)
    return r.returncode


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "login":
        print("RESULT" + json.dumps(login(sys.argv[2])))
        sys.exit(0)
    sys.exit(run())
