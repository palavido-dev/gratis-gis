#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Steps for saml-negative.kc.test.sh: forged and replayed sign-ins against a REAL Keycloak 26.

The install's realm (`KC_SP_REALM`, default samlsp) gets a SAML method `campus` with the settings the portal gives every
method (see apps/portal-api/src/admin/saml-metadata.ts). This script plays the university's identity provider itself: it
holds the signing key, starts a sign-in through the method, and posts its own SAML responses to Keycloak's endpoint, so
each response can be made wrong in one way. A control response, correct in every way, must get a person in; every
wrong one must not. A refused response must also leave no person behind.

Every refusal must end on Keycloak's own error page AND match the error Keycloak recorded for that attempt (realm events),
so a case cannot pass for another reason. Signature wrapping (three variants) and comments inside the NameID and e-mail are
covered. The whole run is made twice: for a method that does not require signed assertions and for one that does (the Entra
preset). The method is read back from Keycloak and held to what samlSafetyProblems requires.

Needs `cryptography` and `lxml` (pip install cryptography lxml). Everything else is the standard library.
"""
from __future__ import annotations

import base64
import copy
import datetime as dt
import http.cookiejar
import html
import json
import os
import re
import sys
import time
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


# Every XML read here goes through one parser that resolves no entities, loads no DTD and opens no network address.
PARSER = etree.XMLParser(resolve_entities=False, no_network=True, load_dtd=False, huge_tree=False)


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


_TOKEN: dict = {"t": "", "at": 0.0}


def admin_token() -> str:
    if _TOKEN["t"] and time.time() - _TOKEN["at"] < 30:
        return _TOKEN["t"]
    data = urllib.parse.urlencode({"client_id": "admin-cli", "username": ADMIN_USER, "password": ADMIN_PASS, "grant_type": "password"}).encode()
    st, _, body = _call(_opener()[0], urllib.request.Request(f"{BASE}/realms/master/protocol/openid-connect/token", data=data))
    if st != 200:
        raise SystemExit(f"FAIL: admin token {st}")
    _TOKEN.update(t=json.loads(body)["access_token"], at=time.time())
    return _TOKEN["t"]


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
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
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
        digest.update(etree.tostring(assertion, method="c14n", exclusive=True, with_comments=False))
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
            f"<ds:KeyInfo><ds:X509Data><ds:X509Certificate>{self.cert_b64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></ds:Signature>",
            PARSER,
        )
        assertion.insert(1, sig)
        info = sig.find("ds:SignedInfo", NS)
        value = self.key.sign(etree.tostring(info, method="c14n", exclusive=True, with_comments=False), padding.PKCS1v15(), hashes.SHA256())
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
        for n, v in (("email", email), ("firstName", "Alice"), ("lastName", "Forged"), *o.get("extra_attrs", ()))
    ) + o.get("raw_attrs", "")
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
    root = etree.fromstring(xml, PARSER)
    assertion = root.find("saml:Assertion", NS)
    if signer is not None:
        # sign_response: only the Response is signed (what many universities do), not the assertion inside it.
        signer.sign(root if o.get("sign_response") else assertion)
    if o.get("tamper"):
        # Changed after signing: the person named in the signed assertion is no longer the one that was signed.
        assertion.find("saml:Subject/saml:NameID", NS).text = "forge-mallory"
        for v in assertion.iterfind(".//saml:Attribute[@Name='email']/saml:AttributeValue", NS):
            v.text = "mallory@campus.test"
    if o.get("strip") and signer is not None:
        assertion.remove(assertion.find("ds:Signature", NS))
    if o.get("comment"):
        # The signed value is "<name>.evil"; a comment splits it afterwards. Exclusive c14n drops comments, so the signature
        # still holds, but a reader that stops at the first text node sees only "<name>".
        nid = assertion.find("saml:Subject/saml:NameID", NS)
        full = nid.text
        head, _, tail = full.partition(".evil")
        nid.text = head
        c = etree.Comment("")
        c.tail = ".evil" + tail
        nid.append(c)
        for v in assertion.iterfind(".//saml:Attribute[@Name='email']/saml:AttributeValue", NS):
            head, _, tail = v.text.rpartition(".evil")
            v.text = head
            c2 = etree.Comment("")
            c2.tail = ".evil" + tail
            v.append(c2)
    if o.get("xsw"):
        evil = copy.deepcopy(assertion)
        sig = evil.find("ds:Signature", NS)
        if sig is not None:
            evil.remove(sig)
        evil.find("saml:Subject/saml:NameID", NS).text = "forge-mallory"
        for v in evil.iterfind(".//saml:Attribute[@Name='email']/saml:AttributeValue", NS):
            v.text = "mallory@campus.test"
        kind = o["xsw"]
        if kind == "first":
            # 1: an unsigned assertion for someone else comes first; the signed one follows.
            evil.set("ID", "_e" + uuid.uuid4().hex)
            root.insert(list(root).index(assertion), evil)
        elif kind == "same-id":
            # 3: two assertions with the same ID, the unsigned one first.
            root.insert(list(root).index(assertion), evil)
        elif kind == "wrapped":
            # 2: the signed assertion is moved inside the unsigned one (Advice), so its signature still resolves by ID.
            evil.set("ID", "_e" + uuid.uuid4().hex)
            root.remove(assertion)
            advice = etree.SubElement(evil, f"{{{NS['saml']}}}Advice")
            advice.append(assertion)
            # Advice sits after Conditions in the schema; move it there.
            evil.remove(advice)
            evil.insert(list(evil).index(evil.find("saml:Conditions", NS)) + 1, advice)
            root.append(evil)
    return base64.b64encode(etree.tostring(root)).decode()


# ---- the sign-in, as a browser would do it ------------------------------------------------------------------------


def begin(jar=None, scope: str = "openid") -> tuple[dict, object]:
    """Start a sign-in through the method; return the pending request (id, audience, acs, relay state) and the cookie jar."""
    op, jar = _opener(jar)
    url = f"{BASE}/realms/{SP}/protocol/openid-connect/auth?" + urllib.parse.urlencode(
        {"client_id": "web", "response_type": "code", "scope": scope, "redirect_uri": REDIRECT, "kc_idp_hint": "campus"}
    )
    for _ in range(5):
        st, headers, body = _call(op, urllib.request.Request(url))
        loc = headers.get("Location") or headers.get("location") or ""
        if st in (301, 302, 303, 307) and loc.startswith(SSO):
            q = urllib.parse.parse_qs(urllib.parse.urlparse(loc).query)
            xml = zlib.decompress(base64.b64decode(q["SAMLRequest"][0]), -15)
            root = etree.fromstring(xml, PARSER)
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
                body_out = json.loads(out)
                idt = json.loads(base64.urlsafe_b64decode(body_out["id_token"].split(".")[1] + "=="))
                return {"kind": "TOKEN", "detail": {k: idt.get(k) for k in ("sub", "preferred_username", "email")}, "refresh": body_out.get("refresh_token")}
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
            return {"kind": "PAGE", "detail": f"{_page_words(text)} (a page that wants a person to act: " + ",".join(sorted(fields)) + ")"}
        url, method, data = urllib.parse.urljoin(url, html.unescape(action)), "POST", urllib.parse.urlencode(fields).encode()
    return {"kind": "ERROR", "detail": "too many redirects"}


# ---- setup and cases -----------------------------------------------------------------------------------------------


def setup(signer: Signer, preset: str, identify: str | None = None) -> None:
    api("DELETE", f"/{SP}", expect=(204, 404))
    api("POST", "", {"realm": SP, "enabled": True, "sslRequired": "none", "eventsEnabled": True, "eventsExpiration": 3600,
                     "enabledEventTypes": ["IDENTITY_PROVIDER_RESPONSE_ERROR", "IDENTITY_PROVIDER_LOGIN_ERROR", "IDENTITY_PROVIDER_FIRST_LOGIN_ERROR", "LOGIN_ERROR"]})
    prof = api("GET", f"/{SP}/users/profile")[1]
    for a in prof["attributes"]:
        a.pop("required", None)
    api("PUT", f"/{SP}/users/profile", prof)
    api("POST", f"/{SP}/clients", {"clientId": "web", "publicClient": True, "redirectUris": [f"{REDIRECT}*"], "standardFlowEnabled": True})
    add_method(signer, preset, identify)


def add_method(signer: Signer, preset: str, identify: str | None = None) -> None:
    body, ctype = multipart({"providerId": "saml"}, "m.xml", signer.metadata())
    cfg = dict(api("POST", f"/{SP}/identity-provider/import-config", raw=body, ctype=ctype)[1])
    # The settings the portal gives every method (apps/portal-api/src/admin/saml-metadata.ts, enforcedSamlSettings),
    # the entity ID set explicitly from the metadata as the portal does, and no metadata address kept.
    cfg.update(
        validateSignature="true", wantAssertionsSigned="true" if preset == "entra" else "false", idpEntityId=ENTITY,
        useMetadataDescriptorUrl="false", allowedClockSkew="60", postBindingResponse="true",
        forceAuthn="false", nameIDPolicyFormat=PERSISTENT, backchannelSupported="false", syncMode="IMPORT", gratisDomain="campus.test",
        **({"principalType": "ATTRIBUTE", "principalAttribute": identify} if identify else {"principalType": "SUBJECT", "principalAttribute": ""}),
    )
    cfg.pop("metadataDescriptorUrl", None)
    api("POST", f"/{SP}/identity-provider/instances", {
        "alias": "campus", "displayName": "Campus", "providerId": "saml", "enabled": True, "trustEmail": True, "storeToken": False,
        "firstBrokerLoginFlowAlias": "first broker login", "config": cfg,
    })
    for a, u in (("email", "email"), ("firstName", "firstName"), ("lastName", "lastName"), ("email", "username")):
        api("POST", f"/{SP}/identity-provider/instances/campus/mappers", {
            "name": f"{u}_{a}", "identityProviderAlias": "campus", "identityProviderMapper": "saml-user-attribute-idp-mapper",
            "config": {"attribute.name": a, "user.attribute": u, "syncMode": "INHERIT"},
        })


def read_back_problems(preset: str, identify: str | None = None) -> list[str]:
    """The method as Keycloak holds it, held to what samlSafetyProblems (saml-metadata.ts) requires. Empty when it matches."""
    c = api("GET", f"/{SP}/identity-provider/instances/campus")[1]["config"]
    isTrue = lambda v: str(v or "").lower() == "true"  # noqa: E731
    bad = []
    if not isTrue(c.get("validateSignature")):
        bad.append("signature checking is off")
    if not (c.get("signingCertificate") or "").strip():
        bad.append("no signing certificate is stored")
    if c.get("idpEntityId") != ENTITY:
        bad.append("the entity ID is not the one in the metadata")
    if isTrue(c.get("useMetadataDescriptorUrl")) or (c.get("metadataDescriptorUrl") or "") != "":
        bad.append("Keycloak is set to fetch the metadata itself")
    if identify:
        if c.get("principalType") != "ATTRIBUTE" or c.get("principalAttribute") != identify:
            bad.append("people are not identified by the attribute chosen when the method was added")
    elif c.get("principalType") != "SUBJECT":
        bad.append("the person is not identified by the NameID")
    if c.get("nameIDPolicyFormat") != PERSISTENT:
        bad.append("the NameID format is not persistent")
    if isTrue(c.get("forceAuthn")):
        bad.append("a password is asked for on every sign-in")
    if c.get("allowedClockSkew") != "60":
        bad.append("the allowed clock difference is not 60 seconds")
    if not isTrue(c.get("postBindingResponse")):
        bad.append("responses are not required to use the POST binding")
    if isTrue(c.get("backchannelSupported")):
        bad.append("back-channel logout is on")
    if isTrue(c.get("wantAssertionsSigned")) != (preset == "entra"):
        bad.append("signed assertions setting is not the preset's")
    return bad


def usernames() -> list[str]:
    return sorted(u["username"] for u in api("GET", f"/{SP}/users?max=100")[1])


def event_count() -> int:
    return len(api("GET", f"/{SP}/events?max=1000")[1])


def new_errors(before: int) -> list[str]:
    """What Keycloak recorded as wrong since `before` events: its own error code for each failed sign-in."""
    evs = api("GET", f"/{SP}/events?max=1000")[1]
    fresh = evs[: max(0, len(evs) - before)]
    out = []
    for e in fresh:
        if e.get("error"):
            why = (e.get("details") or {}).get("reason", "")
            out.append(f"{e['type'].replace('IDENTITY_PROVIDER_', '')}:{e['error']}" + (f" ({why})" if why else ""))
    return out


def run_suite(preset: str) -> tuple[list[str], list[str]]:
    good, other = Signer("forge-idp"), Signer("someone-else")
    setup(good, preset)
    failures: list[str] = []
    results: list[str] = []
    tag = f"[{preset}] "

    problems = read_back_problems(preset)
    results.append(f"{'FAIL' if problems else 'ok  '} {tag}the method as stored matches what the portal requires: {problems or 'no problems'}")
    if problems:
        failures.append(tag + "read-back")

    def check(label: str, want: str, outcome: dict, before: list[str], reason: str | None = None, ev_before: int = 0) -> None:
        """want: IN (a token), ERROR[:text] (Keycloak's error page, no person made) or PAGE:text (a named page, no person made).
        `reason` is the error Keycloak recorded for this attempt (its own event), so a case cannot pass for another cause."""
        label = tag + label
        ok = outcome["kind"] == ("TOKEN" if want == "IN" else "PAGE" if want.startswith("PAGE") else "ERROR")
        if ok and ":" in want:
            ok = want.split(":", 1)[1].lower() in str(outcome["detail"]).lower()
        errs = new_errors(ev_before)
        if want != "IN":
            after = usernames()
            if after != before:
                ok = False
                outcome = {**outcome, "detail": f"{outcome['detail']} (new people: {sorted(set(after) - set(before))})"}
            if reason is not None and not any(reason in e for e in errs):
                ok = False
                outcome = {**outcome, "detail": f"{outcome['detail']} (expected the reason {reason!r}, Keycloak recorded {errs})"}
        results.append(f"{'ok  ' if ok else 'FAIL'} {label}: {outcome['kind']} {outcome['detail']} | {errs}")
        if not ok:
            failures.append(label)

    def attempt(label: str, want: str, signer: Signer | None, reason: str | None = None, **o):
        before, ev = usernames(), event_count()
        req, jar = begin()
        check(label, want, deliver(req, jar, make_response(req, signer, **o)), before, reason, ev)

    # The control: everything right. If this fails, the forging is wrong and no refusal below means anything.
    attempt("control: a correct, signed response gets the person in", "IN", good)
    # One thing wrong at a time. Each must end on Keycloak's error page, never on a page that asks the person for more.
    attempt("signed with a certificate the method does not hold", "ERROR", other, "invalid_signature", name_id="forge-w1", email="w1@campus.test")
    attempt("signature removed", "ERROR", good, "invalid_signature", strip=True, name_id="forge-s1", email="s1@campus.test")
    attempt("not signed at all", "ERROR", None, "invalid_signature", name_id="forge-s2", email="s2@campus.test")
    attempt("changed after it was signed", "ERROR", good, "invalid_signature", tamper=True, name_id="forge-t1", email="t1@campus.test")
    attempt("for another audience", "ERROR", good, "audience mismatch", audience="https://other.example/realms/x", name_id="forge-a1", email="a1@campus.test")
    attempt("expired", "ERROR", good, "invalid_saml_response", not_before=dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=2), not_after=dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=1), name_id="forge-e1", email="e1@campus.test")
    attempt("not yet valid", "ERROR", good, "audience mismatch", not_before=dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=1), not_after=dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=2), name_id="forge-n1", email="n1@campus.test")
    attempt("answers another request", "ERROR", good, "invalid_saml_response", in_response_to="_not-the-request", name_id="forge-i1", email="i1@campus.test")
    attempt("meant for another address", "ERROR", good, "invalid_saml_response", recipient="https://elsewhere.example/endpoint", name_id="forge-r1", email="r1@campus.test")
    attempt("from another provider ID", "ERROR", good, "invalid_saml_response", issuer="https://evil.example/metadata", name_id="forge-p1", email="p1@campus.test")
    # Signature wrapping: a second assertion for someone else placed so that a careless reader might take it.
    attempt("wrapping 1: an unsigned assertion for someone else comes first", "ERROR", good, "invalid_signature", xsw="first", name_id="forge-x1", email="x1@campus.test")
    attempt("wrapping 2: the signed assertion hidden inside an unsigned one", "ERROR", good, "invalid_signature", xsw="wrapped", name_id="forge-x2", email="x2@campus.test")
    attempt("wrapping 3: two assertions with the same ID, the unsigned one first", "ERROR", good, "invalid_signature", xsw="same-id", name_id="forge-x3", email="x3@campus.test")
    # Only the Response is signed. Allowed for a method that does not require signed assertions, refused when it does.
    attempt("only the response is signed, not the assertion", "ERROR" if preset == "entra" else "IN", good, "invalid_signature" if preset == "entra" else None, sign_response=True, name_id="forge-sr", email="sr@campus.test")

    # Unsolicited: no sign-in was started, so there is no request to answer.
    before, ev = usernames(), event_count()
    req, _ = begin()
    check("unsolicited, no sign-in started (no cookies)", "ERROR", deliver(req, _opener()[1], make_response(req, good, in_response_to="", name_id="forge-u1", email="u1@campus.test")), before, "cookie_not_found", ev)

    # Replay: the same response posted again, in the same browser and in another one.
    before = usernames()
    req, jar = begin()
    saml = make_response(req, good, name_id="forge-rp", email="rp@campus.test")
    first = deliver(req, jar, saml)
    check("replay: first delivery is accepted", "IN", first, before)
    again, ev = usernames(), event_count()
    check("replay: the same response again, same browser", "ERROR", deliver(req, jar, saml), again, "already_logged_in", ev)
    ev = event_count()
    check("replay: the same response again, another browser", "ERROR", deliver(req, _opener()[1], saml), again, "cookie_not_found", ev)

    # Comments inside the signed values. The signed NameID is "forge-alice.evil"; a comment splits it after signing. A reader
    # that stops at the first text node would see "forge-alice", the control person. It may get in as someone else or be
    # refused; it must never become that person.
    alice = api("GET", f"/{SP}/users?username=alice@campus.test&exact=true")[1][0]
    req, jar = begin()
    out = deliver(req, jar, make_response(req, good, comment=True, name_id="forge-alice.evil", email="alice@campus.test.evil"))
    # Keycloak reads the whole text of both values, so the person is the one named by the full signed values, a new person
    # who is not the one before the comment. Anything else (a different page, another person) is a change to look at.
    whole = out["kind"] == "TOKEN" and out["detail"].get("preferred_username") == "alice@campus.test.evil" and out["detail"].get("sub") != alice["id"]
    results.append(f"{'ok  ' if whole else 'FAIL'} {tag}a comment inside the NameID and the e-mail gives the person named by the whole signed values, never the one before the comment: {out['kind']} {out['detail']}")
    if not whole:
        failures.append(tag + "comment")

    # A transient NameID, which the method does not ask for. Keycloak 26 does not check the format of the NameID in a
    # response against the one it asked for (a response with a fresh address is let in as a new person), so what is pinned
    # here is the part that matters: it never becomes someone already signed in.
    req, jar = begin()
    out = deliver(req, jar, make_response(req, good, format=TRANSIENT, name_id="forge-x1", email="alice@campus.test"))
    merged = out["kind"] == "TOKEN" and out["detail"].get("sub") == alice["id"]
    results.append(f"{'FAIL' if merged else 'ok  '} {tag}transient NameID with an existing person's e-mail does not become that person ({out['kind']})")
    if merged:
        failures.append(tag + "transient NameID merged")

    # The same person through a provider that sends a transient NameID (a new one at every sign-in): the first sign-in works,
    # every later one is refused by Keycloak with its generic "Invalid username or password" page, and no second person is
    # made. The admin help names this symptom.
    req, jar = begin()
    first = deliver(req, jar, make_response(req, good, format=TRANSIENT, name_id="_t-one-7919", email="tina@campus.test"))
    results.append(f"{'ok  ' if first['kind'] == 'TOKEN' else 'FAIL'} {tag}transient NameID: the first sign-in works ({first['kind']})")
    if first["kind"] != "TOKEN":
        failures.append(tag + "transient first")
    before, ev = usernames(), event_count()
    req, jar = begin()
    check("transient NameID: the same person's next sign-in (new NameID) is refused and makes no second person", "ERROR:Invalid username or password", deliver(req, jar, make_response(req, good, format=TRANSIENT, name_id="_t-two-15838", email="tina@campus.test")), before, "invalid_user_credentials", ev)

    # Reused e-mail: a different NameID that carries the address of someone already signed in must not become them.
    before = usernames()
    req, jar = begin()
    out = deliver(req, jar, make_response(req, good, name_id="forge-attacker", email="alice@campus.test"))
    became_alice = out["kind"] == "TOKEN" and out["detail"].get("sub") == alice["id"]
    results.append(f"{'FAIL' if became_alice else 'ok  '} {tag}a new NameID with an existing person's e-mail does not become that person: {out['kind']} {out['detail']}")
    if became_alice:
        failures.append(tag + "reused e-mail")
    after = usernames()
    if after != before and out["kind"] != "TOKEN":
        results.append(f"FAIL {tag}the reused-e-mail attempt left new people: {sorted(set(after) - set(before))}")
        failures.append(tag + "reused e-mail left people")
    return results, failures


PAIRWISE = "urn:oasis:names:tc:SAML:attribute:pairwise-id"


def run_attribute_suite() -> tuple[list[str], list[str]]:
    """People identified by an attribute chosen when the method was added, instead of the NameID."""
    good = Signer("forge-idp")
    setup(good, "other", PAIRWISE)
    tag = "[attribute] "
    results: list[str] = []
    failures: list[str] = []
    problems = read_back_problems("other", PAIRWISE)
    results.append(f"{'FAIL' if problems else 'ok  '} {tag}the method as stored matches what the portal requires: {problems or 'no problems'}")
    if problems:
        failures.append(tag + "read-back")

    def go(label: str, want: str, reason: str | None = None, signer: Signer | None = good, **o):
        """Returns the outcome. want: IN, or ERROR (refused, no person made)."""
        before, ev = usernames(), event_count()
        req, jar = begin()
        out = deliver(req, jar, make_response(req, signer, **o))
        errs = new_errors(ev)
        ok = out["kind"] == ("TOKEN" if want == "IN" else "ERROR")
        if want == "ERROR":
            if usernames() != before:
                ok = False
                out = {**out, "detail": f"{out['detail']} (new people: {sorted(set(usernames()) - set(before))})"}
            if reason is not None and not any(reason in e for e in errs):
                ok = False
                out = {**out, "detail": f"{out['detail']} (expected {reason!r}, recorded {errs})"}
        results.append(f"{'ok  ' if ok else 'FAIL'} {tag}{label}: {out['kind']} {out['detail']} | {errs}")
        if not ok:
            failures.append(tag + label)
        return out

    a = go("control: a response with the attribute gets the person in", "IN", name_id="nid-a1", email="ann@campus.test", extra_attrs=[(PAIRWISE, "pw-ann")])
    sub_a = a["detail"].get("sub") if a["kind"] == "TOKEN" else None
    # The person is the attribute value: another NameID with the same value is the same person.
    b = go("the same attribute value with another NameID is the same person", "IN", name_id="nid-a2", email="ann@campus.test", extra_attrs=[(PAIRWISE, "pw-ann")])
    same = b["kind"] == "TOKEN" and b["detail"].get("sub") == sub_a
    results.append(f"{'ok  ' if same else 'FAIL'} {tag}that was the same account")
    if not same:
        failures.append(tag + "same account")
    # The NameID no longer says who the person is: the same NameID with another value is another person.
    c = go("the same NameID with another attribute value is another person", "IN", name_id="nid-a1", email="bob@campus.test", extra_attrs=[(PAIRWISE, "pw-bob")])
    other = c["kind"] == "TOKEN" and c["detail"].get("sub") != sub_a
    results.append(f"{'ok  ' if other else 'FAIL'} {tag}that was not Ann's account")
    if not other:
        failures.append(tag + "other person")
    # Missing: refused, with no fall back to the NameID, even when the NameID is a value that names an existing person.
    go("attribute missing is refused", "ERROR", None, name_id="nid-m1", email="m1@campus.test")
    go("attribute missing, NameID equal to an existing person's attribute value, is refused", "ERROR", None, name_id="pw-ann", email="m2@campus.test")
    # Several values: Keycloak does not refuse them. It takes the first, and a different order is a different identity, never a merge.
    d = go("two values: the first one identifies the person", "IN", name_id="nid-d1", email="dee@campus.test", extra_attrs=[(PAIRWISE, "pw-dee"), (PAIRWISE, "pw-other")])
    sub_d = d["detail"].get("sub") if d["kind"] == "TOKEN" else None
    e = go("two values, same order again, is the same person", "IN", name_id="nid-d2", email="dee@campus.test", extra_attrs=[(PAIRWISE, "pw-dee"), (PAIRWISE, "pw-other")])
    ok_same = e["kind"] == "TOKEN" and e["detail"].get("sub") == sub_d
    results.append(f"{'ok  ' if ok_same else 'FAIL'} {tag}that was the same account")
    if not ok_same:
        failures.append(tag + "two values same")
    before = usernames()
    req, jar = begin()
    f = deliver(req, jar, make_response(req, good, name_id="nid-d3", email="dee@campus.test", extra_attrs=[(PAIRWISE, "pw-other"), (PAIRWISE, "pw-dee")]))
    merged = f["kind"] == "TOKEN" and f["detail"].get("sub") == sub_d
    results.append(f"{'FAIL' if merged else 'ok  '} {tag}two values in another order never become the same account: {f['kind']} {f['detail']}")
    if merged:
        failures.append(tag + "two values swapped merged")
    # Pinned from a live Keycloak run: the value alone decides who signs in, compared exactly, and only the full Name counts.
    sub_of = lambda r: r["detail"].get("sub") if r["kind"] == "TOKEN" else None
    g = go("a value that differs only by case is another person, not Ann", "IN", name_id="nid-b1", email="eve@campus.test", extra_attrs=[(PAIRWISE, "PW-ANN")])
    ok_case = g["kind"] == "TOKEN" and sub_of(g) not in (None, sub_a)
    results.append(f"{'ok  ' if ok_case else 'FAIL'} {tag}that was not Ann's account")
    if not ok_case:
        failures.append(tag + "case differs")
    h = go("surrounding spaces in the value are ignored: same person as Ann", "IN", name_id="nid-b2", email="eve2@campus.test", extra_attrs=[(PAIRWISE, " pw-ann ")])
    ok_trim = h["kind"] == "TOKEN" and sub_of(h) == sub_a
    results.append(f"{'ok  ' if ok_trim else 'FAIL'} {tag}that was Ann's account (the provider signs the value, so this is the same value)")
    if not ok_trim:
        failures.append(tag + "spaces")
    go("the attribute name in another case is not the chosen attribute", "ERROR", None, name_id="nid-b3", email="b3@campus.test", extra_attrs=[(PAIRWISE.upper().replace("URN:", "urn:"), "pw-b3")])
    raw = f'<saml:Attribute Name="other-name" FriendlyName="{PAIRWISE}" NameFormat="urn:oasis:names:tc:SAML:2.0:attrname-format:basic"><saml:AttributeValue>pw-b4</saml:AttributeValue></saml:Attribute>'
    go("a friendly name is not matched", "ERROR", None, name_id="nid-b4", email="b4@campus.test", raw_attrs=raw)
    # The attribute must be in the signed part.
    go("attribute in a response whose signature was removed", "ERROR", "invalid_signature", strip=True, name_id="nid-s1", email="s1@campus.test", extra_attrs=[(PAIRWISE, "pw-s1")])
    go("wrapping: the attribute is only in an unsigned assertion placed first", "ERROR", "invalid_signature", xsw="first", name_id="nid-x1", email="x1@campus.test", extra_attrs=[(PAIRWISE, "pw-x1")])
    go("not signed at all", "ERROR", "invalid_signature", signer=None, name_id="nid-u1", email="u1@campus.test", extra_attrs=[(PAIRWISE, "pw-u1")])
    # Remove the method and add it again: Keycloak drops the links, and nobody gets an old account. Ann's own value with
    # Ann's address is refused (the address already belongs to an account, and there is no mail to link it), and a value
    # equal to Ann's old NameID with a new address is simply a new person.
    api("DELETE", f"/{SP}/identity-provider/instances/campus", expect=(204,))
    add_method(good, "other", PAIRWISE)
    go("after remove and add again: Ann's own value with her address is refused, nobody gets the old account", "ERROR", None, name_id="nid-r1", email="ann@campus.test", extra_attrs=[(PAIRWISE, "pw-ann")])
    r = go("after remove and add again: a value equal to Ann's old NameID with another address is a new person", "IN", name_id="nid-r2", email="nina@campus.test", extra_attrs=[(PAIRWISE, "nid-a1")])
    ok_new = r["kind"] == "TOKEN" and sub_of(r) not in (None, sub_a)
    results.append(f"{'ok  ' if ok_new else 'FAIL'} {tag}that was not Ann's account")
    if not ok_new:
        failures.append(tag + "after re-add")
    return results, failures


def portal_sign_out(user_id: str) -> None:
    """What the portal does to sign a person out (auth/provider-check.gateway.ts, endSessions): end the browser sessions,
    then delete the consent of each client, which revokes that client's offline tokens."""
    api("POST", f"/{SP}/users/{user_id}/logout", expect=(200, 204))
    for row in api("GET", f"/{SP}/users/{user_id}/consents")[1]:
        api("DELETE", f"/{SP}/users/{user_id}/consents/{row['clientId']}", expect=(200, 204, 404))


def run_signout_suite() -> tuple[list[str], list[str]]:
    """'Sign out everyone' really ends a browser sign-in and an offline (phone or QGIS style) sign-in made through the method."""
    good = Signer("forge-idp")
    setup(good, "other")
    tag = "[sign-out] "
    results: list[str] = []
    failures: list[str] = []

    def check(label: str, ok: bool, detail: str) -> None:
        results.append(f"{'ok  ' if ok else 'FAIL'} {tag}{label}: {detail}")
        if not ok:
            failures.append(tag + label)

    def sign_in(scope: str):
        req, jar = begin(scope=scope)
        out = deliver(req, jar, make_response(req, good, name_id="nid-so1", email="so@campus.test"))
        return out, jar

    browser, jar_b = sign_in("openid")
    phone, _ = sign_in("openid offline_access")
    check("both sign-ins work", browser["kind"] == "TOKEN" and phone["kind"] == "TOKEN" and bool(phone.get("refresh")), f"{browser['kind']} {phone['kind']}")
    if browser["kind"] != "TOKEN" or phone["kind"] != "TOKEN" or not phone.get("refresh"):
        return results, failures
    sub = browser["detail"]["sub"]

    def refresh() -> int:
        data = urllib.parse.urlencode({"grant_type": "refresh_token", "client_id": "web", "refresh_token": phone["refresh"]}).encode()
        return _call(_opener()[0], urllib.request.Request(f"{BASE}/realms/{SP}/protocol/openid-connect/token", data=data))[0]

    def silent() -> str:
        """Ask for a new code with the browser's cookies and no page (prompt=none): a code means the browser session lives."""
        op, _ = _opener(jar_b)
        url = f"{BASE}/realms/{SP}/protocol/openid-connect/auth?" + urllib.parse.urlencode(
            {"client_id": "web", "response_type": "code", "scope": "openid", "redirect_uri": REDIRECT, "prompt": "none"}
        )
        st, headers, _ = _call(op, urllib.request.Request(url))
        loc = headers.get("Location") or headers.get("location") or ""
        q = urllib.parse.parse_qs(urllib.parse.urlparse(loc).query)
        return "code" if "code" in q else (q.get("error", ["?"])[0])

    before_r, before_s = refresh(), silent()
    check("before the sign-out the offline token refreshes and the browser session is alive", before_r == 200 and before_s == "code", f"refresh {before_r}, browser {before_s}")
    portal_sign_out(sub)
    after_r, after_s = refresh(), silent()
    check("after the sign-out the offline token no longer refreshes", after_r in (400, 401), f"refresh {after_r}")
    check("after the sign-out the browser session is gone", after_s != "code", f"browser {after_s}")
    return results, failures


def run() -> int:
    results: list[str] = []
    failures: list[str] = []
    for preset in ("other", "entra"):
        r, f = run_suite(preset)
        results += r
        failures += f
    r, f = run_attribute_suite()
    results += r
    failures += f
    r, f = run_signout_suite()
    results += r
    failures += f
    print("\n".join(results))
    print(("PASS" if not failures else "FAIL") + f": SAML sign-ins that must be refused ({len(results)} checks)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(run())
