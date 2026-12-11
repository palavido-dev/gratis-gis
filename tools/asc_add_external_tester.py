#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Add an external TestFlight tester through the App Store Connect API.

Env: KEY_ID, ISSUER_ID, KEY_P8_BASE64, TESTER_EMAIL, BUNDLE_ID, GROUP_NAME,
BUILD_VERSION (optional, short version string like 0.0.29; default latest valid build),
CONTACT_FIRST, CONTACT_LAST, CONTACT_EMAIL, CONTACT_PHONE (beta review contact), DEMO_NAME/DEMO_PASSWORD (optional).
"""
import base64, json, os, sys, time, urllib.request, urllib.error
import jwt  # PyJWT

E = os.environ
key = base64.b64decode(E["KEY_P8_BASE64"]).decode()
BASE = "https://api.appstoreconnect.apple.com/v1"

def token():
    now = int(time.time())
    return jwt.encode({"iss": E["ISSUER_ID"], "iat": now, "exp": now + 900, "aud": "appstoreconnect-v1"},
                      key, algorithm="ES256", headers={"kid": E["KEY_ID"], "typ": "JWT"})

def api(method, path, body=None, ok=(200, 201, 204)):
    url = path if path.startswith("http") else BASE + path
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body else None,
                                 headers={"Authorization": "Bearer " + token(), "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as r:
            raw = r.read()
            return r.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        if e.code in ok:
            return e.code, json.loads(raw) if raw else {}
        try:
            errs = [(x.get("code"), x.get("title")) for x in json.loads(raw).get("errors", [])]
        except Exception:
            errs = []
        print(f"::error::{method} {path.split('?')[0]} -> {e.code} {errs}")
        sys.exit(1)

def main():
    email = E["TESTER_EMAIL"].strip()
    s, d = api("GET", f"/apps?filter[bundleId]={E['BUNDLE_ID']}")
    if not d["data"]:
        print("::error::no app with that bundle id"); sys.exit(1)
    app = d["data"][0]["id"]
    print("app", app)

    # Beta group (external)
    s, d = api("GET", f"/apps/{app}/betaGroups?limit=200")
    grp = next((g for g in d["data"] if g["attributes"]["name"] == E["GROUP_NAME"]), None)
    if not grp:
        s, d = api("POST", "/betaGroups", {"data": {"type": "betaGroups",
            "attributes": {"name": E["GROUP_NAME"], "isInternalGroup": False, "publicLinkEnabled": False,
                           "feedbackEnabled": True},
            "relationships": {"app": {"data": {"type": "apps", "id": app}}}}})
        grp = d["data"]
    gid = grp["id"]
    print("group", gid, "internal:", grp["attributes"].get("isInternalGroup"))

    # Tester
    s, d = api("GET", f"/betaTesters?filter[email]={urllib.request.quote(email)}")
    if d.get("data"):
        tid = d["data"][0]["id"]
        api("POST", f"/betaGroups/{gid}/relationships/betaTesters",
            {"data": [{"type": "betaTesters", "id": tid}]}, ok=(200, 201, 204, 409))
    else:
        s, d = api("POST", "/betaTesters", {"data": {"type": "betaTesters",
            "attributes": {"email": email},
            "relationships": {"betaGroups": {"data": [{"type": "betaGroups", "id": gid}]}}}})
        tid = d["data"]["id"]
    print("tester", tid)

    # Build
    q = f"/builds?filter[app]={app}&filter[processingState]=VALID&sort=-uploadedDate&limit=20&include=preReleaseVersion"
    s, d = api("GET", q)
    vers = {i["id"]: i["attributes"]["version"] for i in d.get("included", [])}
    want = E.get("BUILD_VERSION", "").strip()
    build = None
    for b in d["data"]:
        v = vers.get(b["relationships"]["preReleaseVersion"]["data"]["id"])
        if not want or v == want:
            build = b; break
    if not build:
        print("::error::no valid build found"); sys.exit(1)
    bid = build["id"]
    print("build", bid, build["attributes"]["version"], "expired:", build["attributes"]["expired"])
    api("POST", f"/betaGroups/{gid}/relationships/builds", {"data": [{"type": "builds", "id": bid}]}, ok=(200, 201, 204, 409))

    # Beta app review details
    s, d = api("GET", f"/apps/{app}/betaAppReviewDetail")
    det = d["data"]
    a = det["attributes"]
    patch = {}
    for k, env in (("contactFirstName", "CONTACT_FIRST"), ("contactLastName", "CONTACT_LAST"),
                   ("contactEmail", "CONTACT_EMAIL"), ("contactPhone", "CONTACT_PHONE")):
        if not a.get(k) and E.get(env):
            patch[k] = E[env]
    if E.get("DEMO_NAME") and E.get("DEMO_PASSWORD"):
        patch.update(demoAccountRequired=True, demoAccountName=E["DEMO_NAME"], demoAccountPassword=E["DEMO_PASSWORD"])
    elif a.get("demoAccountRequired") is None:
        patch["demoAccountRequired"] = False
    if not a.get("notes"):
        patch["notes"] = ("GratisGIS Field is a data collection app for a self-hosted GIS portal. "
                          "To try it, enter a portal address (for example https://demo.gratisgis.org) and sign in with a portal account. "
                          "The app is in beta and is used by invited testers.")
    if patch:
        api("PATCH", f"/betaAppReviewDetails/{det['id']}", {"data": {"type": "betaAppReviewDetails", "id": det["id"], "attributes": patch}})
    # Beta app localization (needs a description)
    s, d = api("GET", f"/apps/{app}/betaAppLocalizations")
    if not d.get("data"):
        api("POST", "/betaAppLocalizations", {"data": {"type": "betaAppLocalizations",
            "attributes": {"locale": "en-US",
                           "description": "GratisGIS Field collects map data and forms in the field for a GratisGIS portal, with or without a connection.",
                           **({"feedbackEmail": E["CONTACT_EMAIL"]} if E.get("CONTACT_EMAIL") else {})},
            "relationships": {"app": {"data": {"type": "apps", "id": app}}}}})

    # Submit for beta review
    s, d = api("POST", "/betaAppReviewSubmissions", {"data": {"type": "betaAppReviewSubmissions",
        "relationships": {"build": {"data": {"type": "builds", "id": bid}}}}}, ok=(200, 201, 204, 409))
    print("submit status", s)
    s, d = api("GET", f"/builds/{bid}/buildBetaDetail")
    print("external build state:", d["data"]["attributes"].get("externalBuildState"))

main()
