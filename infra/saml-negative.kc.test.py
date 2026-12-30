#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Steps for saml-negative.kc.test.sh: forged and replayed sign-ins against a REAL Keycloak 26.

The install's realm (`KC_SP_REALM`, default samlsp) gets a SAML method `campus` with the settings the portal gives every
method (see apps/portal-api/src/admin/saml-metadata.ts). This script plays the university's identity provider itself: it
holds the signing key, starts a sign-in through the method, and posts its own SAML responses to Keycloak's endpoint, so
each response can be made wrong in one way. A control response, correct in every way, must get a person in; every
wrong one must not. A refused response must also leave no person behind.

Needs `cryptography` and `lxml` (pip install cryptography lxml). Everything else is the standard library.
"""
from __future__ import annotations

import base64
import datetime as dt
import http.cookiejar
import html
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zlib

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.x509.oid import NameOID
from lxml import etree

BASE = os.environ.get("KC_BASE", "http://127.0.0.1:8080")
ADMIN_USER = os.environ.get("KC_ADMIN_USER", "admin")
ADMIN_PASS = os.environ.get("KC_ADMIN_PASSWORD", "bootstrap-test-secret")
SP = os.environ.get("KC_SP_REALM", "samlsp")
REDIRECT = "http://localhost/cb"
ENTITY = "https://forge.idp.test/metadata"
SSO = "https://forge.idp.test/sso"
NS = {
    "samlp": "urn:oasis:names:tc:SAML:2.0:protocol",
    "saml": "urn:oasis:names:tc:SAML:2.0:assertion",
    "ds": "http://www.w3.org/2000/09/xmldsig#",
}
PERSISTENT = "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent"
TRANSIENT = "urn:oasis:names:tc:SAML:2.0:nameid-format:transient"
UNSPECIFIED = "urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified"


class _Stop(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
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
    st, _, body = _call(_opener()[0], urllib.request.Request(f"{BASE}/realms/master/protocol/openid-connect/token", data=data))
    if st != 200:
        raise SystemExit(f"FAIL: admin token {st}")
    return json.loads(body)["access_token"]


def api(method: str, path: str, body=None, expect=(200, 201, 204), raw: bytes | None = None, ctype: str | None = None):
    headers = {"authorization": f"Bearer {admin_token()}"}
    data = raw
    if body is not None:
        data = json.dumps(body).encode()
        headers["content-type"] = "application/json"
    if ctype:
        headers["content-type"] = ctype
    st, _, out = _call(_opener()[0], urllib.request.Request(f"{BASE}/admin/realms{path}", data=data, method=method, headers=headers))
    if st not in expect:
        raise SystemExit(f"FAIL: {method} {path} -> {st} {out[:300]!r}")
    try:
        return st, json.loads(out) if out else None
    except ValueError:
        return st, out


def multipart(fields: dict, file_name: str, file_bytes: bytes) -> tuple[bytes, str]:
    b = uuid.uuid4().hex
    parts = [f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in fields.items()]
    parts.append(f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="{file_name}"\r\nContent-Type: text/xml\r\n\r\n'.encode() + file_bytes + b"\r\n")
    parts.append(f"--{b}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={b}"


# ---- the forging provider ----------------------------------------------------------------------------------------


class Signer:
    def __init__(self, name: str) -> None:
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
        now = dt.datetime.now(dt.timezone.utc)
        self.cert = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(subject)
            .public_key(self.key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - dt.timedelta(days=1))
            .not_valid_after(now + dt.timedelta(days=365))
            .sign(self.key, hashes.SHA256())
        )
        self.cert_b64 = base64.b64encode(self.cert.public_bytes(serialization.Encoding.DER)).decode()

    def metadata(self) -> bytes:
        return (
            f'<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="{NS["ds"]}" entityID="{ENTITY}">'
            '<IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">'
            f'<KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>{self.cert_b64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></KeyDescriptor>'
            f"<NameIDFormat>{PERSISTENT}</NameIDFormat>"
            f'<SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="{SSO}"/>'
            "</IDPSSODescriptor></EntityDescriptor>"
        ).encode()

    def sign(self, assertion: etree._Element) -> None:
        """Enveloped signature (exclusive c14n, RSA-SHA256) placed after the assertion's Issuer."""
        sid = assertion.get("ID")
        digest = hashes.Hash(hashes.SHA256())
        digest.update(etree.tostring(assertion, method="c14n", exclusive=True))
        dv = base64.b64encode(digest.finalize()).decode()
        sig = etree.fromstring(
            f'<ds:Signature xmlns:ds="{NS["ds"]}"><ds:SignedInfo>'
            '<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>'
            '<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/>'
            f'<ds:Reference URI="#{sid}"><ds:Transforms>'
            '<ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>'
            '<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/></ds:Transforms>'
            f'<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/><ds:DigestValue>{dv}</ds:DigestValue></ds:Reference>'
            "</ds:SignedInfo><ds:SignatureValue></ds:SignatureValue>"
            f"<ds:KeyInfo><ds:X509Data><ds:X509Certificate>{self.cert_b64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></ds:Signature>"
        )
        assertion.insert(1, sig)
        info = sig.find("ds:SignedInfo", NS)
        value = self.key.sign(etree.tostring(info, method="c14n", exclusive=True), padding.PKCS1v15(), hashes.SHA256())
        sig.find("ds:SignatureValue", NS).text = base64.b64encode(value).decode()


def iso(t: dt.datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def make_response(req: dict, signer: Signer | None, **o) -> str:
    """A SAML response for one pending sign-in. Options change exactly one thing about it."""
    now = dt.datetime.now(dt.timezone.utc)
    name = o.get("name_id", "forge-alice")
    email = o.get("email", "alice@campus.test")
    fmt = o.get("format", PERSISTENT)
    audience = o.get("audience", req["audience"])
    in_response = o.get("in_response_to", req["id"])
    recipient = o.get("recipient", req["acs"])
    not_after = o.get("not_after", now + dt.timedelta(minutes=5))
    not_before = o.get("not_before", now - dt.timedelta(minutes=1))
    aid = "_a" + uuid.uuid4().hex
    rid = "_r" + uuid.uuid4().hex
    irt = f' InResponseTo="{in_response}"' if in_response else ""
    attrs = "".join(
        f'<saml:Attribute Name="{n}" NameFormat="urn:oasis:names:tc:SAML:2.0:attrname-format:basic"><saml:AttributeValue>{v}</saml:AttributeValue></saml:Attribute>'
        for n, v in (("email", email), ("firstName", "Alice"), ("lastName", "Forged"))
    )
    xml = (
        f'<samlp:Response xmlns:samlp="{NS["samlp"]}" xmlns:saml="{NS["saml"]}" ID="{rid}" Version="2.0" IssueInstant="{iso(now)}" Destination="{req["acs"]}"{irt}>'
        f"<saml:Issuer>{o.get('issuer', ENTITY)}</saml:Issuer>"
        '<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>'
        f'<saml:Assertion ID="{aid}" Version="2.0" IssueInstant="{iso(now)}"><saml:Issuer>{o.get("issuer", ENTITY)}</saml:Issuer>'
        f'<saml:Subject><saml:NameID Format="{fmt}">{name}</saml:NameID>'
        f'<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData{irt} Recipient="{recipient}" NotOnOrAfter="{iso(not_after)}"/></saml:SubjectConfirmation></saml:Subject>'
        f'<saml:Conditions NotBefore="{iso(not_before)}" NotOnOrAfter="{iso(not_after)}"><saml:AudienceRestriction><saml:Audience>{audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>'
        f'<saml:AuthnStatement AuthnInstant="{iso(now)}" SessionIndex="{aid}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>'
        f"<saml:AttributeStatement>{attrs}</saml:AttributeStatement></saml:Assertion></samlp:Response>"
    )
    root = etree.fromstring(xml)
    assertion = root.find("saml:Assertion", NS)
    if signer is not None:
        signer.sign(assertion)
    if o.get("tamper"):
        # Changed after signing: the person named in the signed assertion is no longer the one that was signed.
        assertion.find("saml:Subject/saml:NameID", NS).text = "forge-mallory"
        for v in assertion.iterfind(".//saml:Attribute[@Name='email']/saml:AttributeValue", NS):
            v.text = "mallory@campus.test"
    if o.get("strip") and signer is not None:
        assertion.remove(assertion.find("ds:Signature", NS))
    return base64.b64encode(etree.tostring(root)).decode()


# ---- the sign-in, as a browser would do it ------------------------------------------------------------------------


def begin(jar=None) -> tuple[dict, object]:
    """Start a sign-in through the method; return the pending request (id, audience, acs, relay state) and the cookie jar."""
    op, jar = _opener(jar)
    url = f"{BASE}/realms/{SP}/protocol/openid-connect/auth?" + urllib.parse.urlencode(
        {"client_id": "web", "response_type": "code", "scope": "openid", "redirect_uri": REDIRECT, "kc_idp_hint": "campus"}
    )
    for _ in range(5):
        st, headers, body = _call(op, urllib.request.Request(url))
        loc = headers.get("Location") or headers.get("location") or ""
        if st in (301, 302, 303, 307) and loc.startswith(SSO):
            q = urllib.parse.parse_qs(urllib.parse.urlparse(loc).query)
            xml = zlib.decompress(base64.b64decode(q["SAMLRequest"][0]), -15)
            root = etree.fromstring(xml)
            return {
                "id": root.get("ID"),
                "acs": root.get("AssertionConsumerServiceURL"),
                "audience": root.find("saml:Issuer", NS).text,
                "relay": q.get("RelayState", [""])[0],
            }, jar
        if st in (301, 302, 303, 307) and loc:
            url = urllib.parse.urljoin(url, loc)
            continue
        raise SystemExit(f"FAIL: the sign-in did not reach the provider ({st}) {body[:200]!r}")
    raise SystemExit("FAIL: too many redirects starting the sign-in")


def _page_words(text: str) -> str:
    """The message a Keycloak error page shows, in a few words."""
    m = re.search(r'id="kc-error-message"[^>]*>(.*?)</div>', text, re.S) or re.search(r"<title>(.*?)</title>", text, re.S)
    words = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html.unescape(m.group(1) if m else text))).strip()
    return words[:120]


def _forms(text: str):
    return re.findall(r'<form[^>]*action="([^"]*)"[^>]*>(.*?)</form>', text, re.S)


def deliver(req: dict, jar, saml_b64: str) -> dict:
    """Post the response to Keycloak and follow it to the end. Returns {kind: TOKEN|PAGE|ERROR, detail}."""
    op, _ = _opener(jar)
    data = urllib.parse.urlencode({"SAMLResponse": saml_b64, "RelayState": req["relay"]}).encode()
    url, method = req["acs"], "POST"
    for _ in range(14):
        st, headers, body = _call(op, urllib.request.Request(url, data=data, method=method))
        data, method = None, "GET"
        if st in (301, 302, 303, 307):
            url = urllib.parse.urljoin(url, headers.get("Location") or headers.get("location") or "")
            if url.startswith(REDIRECT):
                q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
                if "code" not in q:
                    return {"kind": "ERROR", "detail": f"returned without a code: {q.get('error_description', q.get('error', ['?']))[0]}"}
                tok = urllib.parse.urlencode({"grant_type": "authorization_code", "client_id": "web", "code": q["code"][0], "redirect_uri": REDIRECT}).encode()
                st2, _, out = _call(_opener()[0], urllib.request.Request(f"{BASE}/realms/{SP}/protocol/openid-connect/token", data=tok))
                if st2 != 200:
                    return {"kind": "ERROR", "detail": "token exchange failed"}
                idt = json.loads(base64.urlsafe_b64decode(json.loads(out)["id_token"].split(".")[1] + "=="))
                return {"kind": "TOKEN", "detail": {k: idt.get(k) for k in ("sub", "preferred_username", "email")}}
            continue
        text = body.decode("utf-8", "replace")
        forms = _forms(text)
        if st >= 400 or not forms:
            return {"kind": "ERROR", "detail": f"{st} " + _page_words(text)}
        action, inner = forms[0]
        fields = {}
        for m in re.finditer(r"<input[^>]*>", inner):
            n = re.search(r'name="([^"]*)"', m.group(0))
            v = re.search(r'value="([^"]*)"', m.group(0))
            if n:
                fields[n.group(1)] = html.unescape(v.group(1)) if v else ""
        if any(k in fields for k in ("username", "password", "email")) and "SAMLResponse" not in fields:
            return {"kind": "PAGE", "detail": "a page that wants a person to act (" + ",".join(sorted(fields)) + ")"}
        url, method, data = urllib.parse.urljoin(url, html.unescape(action)), "POST", urllib.parse.urlencode(fields).encode()
    return {"kind": "ERROR", "detail": "too many redirects"}


# ---- setup and cases -----------------------------------------------------------------------------------------------


def setup(signer: Signer) -> None:
    api("DELETE", f"/{SP}", expect=(204, 404))
    api("POST", "", {"realm": SP, "enabled": True, "sslRequired": "none"})
    prof = api("GET", f"/{SP}/users/profile")[1]
    for a in prof["attributes"]:
        a.pop("required", None)
    api("PUT", f"/{SP}/users/profile", prof)
    api("POST", f"/{SP}/clients", {"clientId": "web", "publicClient": True, "redirectUris": [f"{REDIRECT}*"], "standardFlowEnabled": True})
    body, ctype = multipart({"providerId": "saml"}, "m.xml", signer.metadata())
    cfg = dict(api("POST", f"/{SP}/identity-provider/import-config", raw=body, ctype=ctype)[1])
    # The settings the portal gives every method (apps/portal-api/src/admin/saml-metadata.ts, samlFixedSettings).
    cfg.update(
        validateSignature="true", wantAssertionsSigned="false", useMetadataDescriptorUrl="false", allowedClockSkew="60", postBindingResponse="true",
        forceAuthn="false", principalType="SUBJECT", nameIDPolicyFormat=PERSISTENT, backchannelSupported="false", syncMode="IMPORT", gratisDomain="campus.test",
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


def usernames() -> list[str]:
    return sorted(u["username"] for u in api("GET", f"/{SP}/users?max=100")[1])


def run() -> int:
    good, other = Signer("forge-idp"), Signer("someone-else")
    setup(good)
    failures: list[str] = []
    results: list[str] = []

    def check(label: str, want_in: bool, outcome: dict, before: list[str], extra=None) -> None:
        got_in = outcome["kind"] == "TOKEN"
        after = usernames()
        ok = got_in == want_in
        # A refused response must also leave no person behind.
        if not want_in and after != before:
            ok = False
            outcome = {**outcome, "detail": f"{outcome['detail']} (new people: {sorted(set(after) - set(before))})"}
        if ok and extra is not None:
            ok = bool(extra(outcome))
        results.append(f"{'ok  ' if ok else 'FAIL'} {label}: {outcome['kind']} {outcome['detail']}")
        if not ok:
            failures.append(label)

    def attempt(label: str, want_in: bool, signer: Signer | None, **o):
        before = usernames()
        req, jar = begin()
        check(label, want_in, deliver(req, jar, make_response(req, signer, **o)), before)

    # The control: everything right. If this fails, the forging is wrong and no refusal below means anything.
    attempt("control: a correct, signed response gets the person in", True, good)
    # One thing wrong at a time.
    attempt("signed with a certificate the method does not hold", False, other, name_id="forge-w1", email="w1@campus.test")
    attempt("signature removed", False, good, strip=True, name_id="forge-s1", email="s1@campus.test")
    attempt("not signed at all", False, None, name_id="forge-s2", email="s2@campus.test")
    attempt("changed after it was signed", False, good, tamper=True, name_id="forge-t1", email="t1@campus.test")
    attempt("for another audience", False, good, audience="https://other.example/realms/x", name_id="forge-a1", email="a1@campus.test")
    attempt("expired", False, good, not_before=dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=2), not_after=dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=1), name_id="forge-e1", email="e1@campus.test")
    attempt("not yet valid", False, good, not_before=dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=1), not_after=dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=2), name_id="forge-n1", email="n1@campus.test")
    attempt("answers another request", False, good, in_response_to="_not-the-request", name_id="forge-i1", email="i1@campus.test")
    attempt("meant for another address", False, good, recipient="https://elsewhere.example/endpoint", name_id="forge-r1", email="r1@campus.test")
    attempt("from another provider ID", False, good, issuer="https://evil.example/metadata", name_id="forge-p1", email="p1@campus.test")

    # Unsolicited: no sign-in was started, so there is no request to answer.
    before = usernames()
    req, _ = begin()
    check("unsolicited, no sign-in started (no cookies)", False, deliver(req, _opener()[1], make_response(req, good, in_response_to="", name_id="forge-u1", email="u1@campus.test")), before)

    # Replay: the same response posted again, in the same browser and in another one.
    before = usernames()
    req, jar = begin()
    saml = make_response(req, good, name_id="forge-rp", email="rp@campus.test")
    first = deliver(req, jar, saml)
    check("replay: first delivery is accepted", True, first, before)
    again = usernames()
    check("replay: the same response again, same browser", False, deliver(req, jar, saml), again)
    check("replay: the same response again, another browser", False, deliver(req, _opener()[1], saml), again)

    # A transient NameID, which the method does not ask for. Keycloak 26 does not check the format of the NameID in a
    # response against the one it asked for (a response with a fresh address is let in as a new person), so what is pinned
    # here is the part that matters: it never becomes someone already signed in. A provider that sends transient IDs gives
    # one new person per sign-in, which shows plainly in the people list.
    before = usernames()
    req, jar = begin()
    out = deliver(req, jar, make_response(req, good, format=TRANSIENT, name_id="forge-x1", email="alice@campus.test"))
    alice = api("GET", f"/{SP}/users?username=alice@campus.test&exact=true")[1][0]
    merged = out["kind"] == "TOKEN" and out["detail"].get("sub") == alice["id"]
    results.append(f"{'FAIL' if merged else 'ok  '} transient NameID with an existing person's e-mail does not become that person ({out['kind']})")
    if merged:
        failures.append("transient NameID merged")

    # The same person through a provider that sends a transient NameID (a new one at every sign-in): the first sign-in works,
    # every later one is refused by Keycloak with its generic "Invalid username or password" page, and no second person is
    # made. The portal cannot tell a transient NameID from a persistent one, so this is what a provider that ignores the
    # persistent request looks like; the admin help names the symptom.
    req, jar = begin()
    first = deliver(req, jar, make_response(req, good, format=TRANSIENT, name_id="_t-one-7919", email="tina@campus.test"))
    results.append(f"{'ok  ' if first['kind'] == 'TOKEN' else 'FAIL'} transient NameID: the first sign-in works ({first['kind']})")
    if first["kind"] != "TOKEN":
        failures.append("transient first")
    before = usernames()
    req, jar = begin()
    check("transient NameID: the same person's next sign-in (new NameID) is refused and makes no second person", False, deliver(req, jar, make_response(req, good, format=TRANSIENT, name_id="_t-two-15838", email="tina@campus.test")), before)

    # Reused e-mail: a different NameID that carries the address of someone already signed in must not become them.
    before = usernames()
    req, jar = begin()
    out = deliver(req, jar, make_response(req, good, name_id="forge-attacker", email="alice@campus.test"))
    owner = next(u for u in api("GET", f"/{SP}/users?username=alice@campus.test&exact=true")[1])
    became_alice = out["kind"] == "TOKEN" and out["detail"].get("sub") == owner["id"]
    results.append(f"{'FAIL' if became_alice else 'ok  '} a new NameID with an existing person's e-mail does not become that person: {out['kind']} {out['detail']}")
    if became_alice:
        failures.append("reused e-mail")
    after = usernames()
    if after != before and out["kind"] != "TOKEN":
        results.append(f"FAIL the reused-e-mail attempt left new people: {sorted(set(after) - set(before))}")
        failures.append("reused e-mail left people")

    print("\n".join(results))
    print(("PASS" if not failures else "FAIL") + f": SAML sign-ins that must be refused ({len(results)} checks)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(run())
