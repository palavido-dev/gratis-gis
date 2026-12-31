# SPDX-License-Identifier: AGPL-3.0-or-later
"""Checks for the NAS bootstrap script that do not need Docker.

Run with: python3 -m unittest infra/test_nas_init.py
"""

from __future__ import annotations

import importlib.util
import json
import unittest
from pathlib import Path


def load():
    path = Path(__file__).with_name("nas-init.py")
    spec = importlib.util.spec_from_file_location("nas_init", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class NasInitTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load()

    def test_sign_in_claims_are_the_same_in_every_copy(self):
        """nas-init, reconcile-sign-in.py and the portal's own ensureClientClaim must agree."""
        spec = importlib.util.spec_from_file_location(
            "reconcile_sign_in", Path(__file__).with_name("keycloak") / "reconcile-sign-in.py"
        )
        rec = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(rec)
        mine = {m["name"]: m for m in self.mod.sign_in_claim_mappers()}
        self.assertEqual(mine, rec.CLAIMS)
        ts = (
            Path(__file__).resolve().parent.parent
            / "apps/portal-api/src/admin/keycloak-admin.service.ts"
        ).read_text()
        for body in rec.CLAIMS.values():
            self.assertIn(body["protocolMapper"], ts)
            for key, value in body["config"].items():
                if key in ("user.attribute", "claim.name", "multivalued") and body["name"] in ("idp_groups", "idp_groups_overage"):
                    continue  # the TS fills these in from the attribute name
                self.assertIn(f"'{key}': '{value}'", ts.replace('"', "'"), f"{key} differs in the portal")


    def test_reconcile_marks_microsoft_and_google_methods_only(self):
        """reconcile-sign-in.py marks Microsoft and Google methods by address, and nobody else."""
        spec = importlib.util.spec_from_file_location(
            "reconcile_sign_in2", Path(__file__).with_name("keycloak") / "reconcile-sign-in.py"
        )
        rec = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(rec)
        ms = {"alias": "staff", "providerId": "oidc", "config": {"authorizationUrl": "https://login.microsoftonline.com/t/oauth2/v2.0/authorize"}}
        go = {"alias": "g", "providerId": "oidc", "config": {"authorizationUrl": "https://accounts.google.com/o/oauth2/v2/auth"}}
        other = {"alias": "microsoft", "providerId": "oidc", "config": {"authorizationUrl": "https://idp.example.org/authorize", "kcTheme-kind": "microsoft"}}
        saml = {"alias": "s", "providerId": "saml", "config": {}}
        puts = {}

        def api(method, path, body=None):
            if method == "GET":
                return 200, [ms, go, other, saml]
            puts[path.rsplit("/", 1)[1]] = body["config"].get("kcTheme-kind")
            return 204, None

        rep = rec.Report()
        rec.theme_kind_on(api, lambda m: None, True, rep)
        self.assertEqual(puts, {"staff": "microsoft", "g": "google", "microsoft": None})
        self.assertEqual(rep.failed, 0)
        # --check changes nothing and counts what is wrong.
        puts.clear()
        rep = rec.Report()
        rec.theme_kind_on(api, lambda m: None, False, rep)
        self.assertEqual((puts, rep.wrong), ({}, 3))

    def _fake_keycloak(self, methods):
        """Patch the HTTP helper with a tiny realm that holds sign-in methods and their mappers."""
        calls = []

        def fake(url, method, data, headers):
            path = url.split("/admin/realms/gratis-gis", 1)[1]
            body = json.loads(data) if data else None
            calls.append((method, path, body))
            if path == "/identity-provider/instances" and method == "GET":
                return 200, json.dumps([{"alias": a} for a in methods]).encode()
            for alias, mappers in methods.items():
                base = f"/identity-provider/instances/{alias}/mappers"
                if path == base and method == "GET":
                    return 200, json.dumps(mappers).encode()
                if path == base and method == "POST":
                    mappers.append({**body, "id": f"new-{len(mappers)}"})
                    return 201, b""
                if path.startswith(base + "/") and method == "PUT":
                    return 204, b""
            if path.startswith("/clients?"):
                return 200, b"[]"
            return 404, b""

        return fake, calls

    def test_overage_mapper_is_added_only_where_the_groups_mapper_is(self):
        groups = {"name": "idp_groups", "id": "g", "identityProviderMapper": "oidc-user-attribute-idp-mapper"}
        both = {
            "corp": [groups, {"name": "idp_groups_overage", "id": "o", "config": {"claim": "_claim_names.groups"}}],
            "old": [groups],
            "plain": [{"name": "other", "id": "x", "identityProviderMapper": "oidc-user-attribute-idp-mapper"}],
        }
        fake, calls = self._fake_keycloak(both)
        real = self.mod._request
        self.mod._request = fake
        try:
            self.mod.reconcile_sign_in("http://kc", {"Authorization": "Bearer t"})
            posts = [c for c in calls if c[0] == "POST" and "/identity-provider/" in c[1]]
            self.assertEqual([p[1] for p in posts], ["/identity-provider/instances/old/mappers"])
            body = posts[0][2]
            self.assertEqual(body["name"], "idp_groups_overage")
            self.assertEqual(body["identityProviderAlias"], "old")
            self.assertEqual(body["config"]["claim"], "_claim_names.groups")
            self.assertEqual(body["config"]["user.attribute"], "idp_groups_overage")
            self.assertEqual(body["config"]["syncMode"], "FORCE")
            calls.clear()
            self.mod.reconcile_sign_in("http://kc", {"Authorization": "Bearer t"})
            self.assertEqual([c for c in calls if c[0] in ("POST", "PUT") and "/identity-provider/" in c[1]], [])
        finally:
            self.mod._request = real


    def test_password_is_printed_only_on_first_boot(self):
        values = {
            "PUBLIC_URL": "http://192.168.1.20:8080",
            "MINIO_PUBLIC_BASE": "http://192.168.1.20:8900",
            "INITIAL_USER_PASSWORD": "first-secret-value",
        }
        first = self.mod.banner(values, reveal_password=True)
        again = self.mod.banner(values, reveal_password=False)
        self.assertIn("first-secret-value", first)
        self.assertNotIn("first-secret-value", again)
        self.assertNotIn("volumes to generate a new one", again)
        self.assertIn("reset-portal-password.sh", again)
        self.assertIn("erases the database", again)

    def test_lan_caddy_has_security_headers_and_no_hsts(self):
        caddy = self.mod.caddy_lan("8080", "")
        self.assertIn("X-Content-Type-Options nosniff", caddy)
        self.assertIn("X-Frame-Options SAMEORIGIN", caddy)
        self.assertNotIn("Strict-Transport-Security", caddy)
        self.assertIn("auto_https off", caddy)
        self.assertIn("/auth/realms/master", caddy)
        self.assertIn("path /api/geocode /api/geocode/*", caddy)
        self.assertNotIn("handle /api/geocode/*", caddy)

    def test_sign_in_client_follows_the_current_address(self):
        old = {
            "clientId": "portal-web",
            "id": "abc",
            "redirectUris": ["http://192.168.1.20:8080/*"],
            "webOrigins": ["http://192.168.1.20:8080"],
            "attributes": {
                "pkce.code.challenge.method": "S256",
                "post.logout.redirect.uris": "http://192.168.1.20:8080/*",
            },
        }
        updated = self.mod.apply_sign_in_client(
            old, ["https://mynas.tail1234.ts.net"]
        )
        self.assertEqual(updated["id"], "abc")
        self.assertEqual(
            updated["redirectUris"], ["https://mynas.tail1234.ts.net/*"]
        )
        self.assertEqual(updated["webOrigins"], ["https://mynas.tail1234.ts.net"])
        self.assertEqual(
            updated["attributes"]["post.logout.redirect.uris"],
            "https://mynas.tail1234.ts.net/*",
        )

    def test_realm_frontend_url_tracks_one_sign_in_address(self):
        realm = {"attributes": {"frontendUrl": "http://192.168.1.20:8080/auth"}}
        updated = self.mod.apply_sign_in_realm(
            realm,
            "https://mynas.tail1234.ts.net/auth",
            ["https://mynas.tail1234.ts.net"],
        )
        self.assertEqual(updated["sslRequired"], "external")
        self.assertEqual(
            updated["attributes"]["frontendUrl"],
            "https://mynas.tail1234.ts.net/auth",
        )

    def test_sign_in_languages_are_offered_once_and_never_overwritten(self):
        fresh = self.mod.apply_sign_in_realm({}, "http://nas:8080/auth", ["http://nas"])
        self.assertTrue(fresh["internationalizationEnabled"])
        self.assertEqual(fresh["supportedLocales"], ["en", "de", "es", "fr", "pt-BR"])
        self.assertEqual(fresh["defaultLocale"], "en")
        self.assertEqual(fresh["attributes"]["gratisSignInLanguages"], "offered")
        # Already on: the realm's own choice is kept, and the marker is added.
        chosen = {"internationalizationEnabled": True, "supportedLocales": ["de"], "defaultLocale": "de"}
        kept = self.mod.apply_sign_in_realm(chosen, "http://nas:8080/auth", ["http://nas"])
        self.assertEqual(kept["supportedLocales"], ["de"])
        self.assertEqual(kept["defaultLocale"], "de")
        self.assertEqual(kept["attributes"]["gratisSignInLanguages"], "offered")

    def test_sign_in_languages_switched_off_after_the_marker_stay_off(self):
        off = {"internationalizationEnabled": False, "attributes": {"gratisSignInLanguages": "offered"}}
        updated = self.mod.apply_sign_in_realm(off, "http://nas:8080/auth", ["http://nas"])
        self.assertFalse(updated["internationalizationEnabled"])
        self.assertNotIn("supportedLocales", updated)

    def test_new_realm_carries_the_languages_and_the_marker(self):
        values = {"PUBLIC_URL": "http://nas", "KEYCLOAK_URL": "http://nas:8080/auth", "KEYCLOAK_ADMIN_CLIENT_SECRET": "s", "INITIAL_USER_PASSWORD": "p", "DEFAULT_ORG_SLUG": "o"}
        realm = self.mod.build_realm(values)
        self.assertTrue(realm["internationalizationEnabled"])
        self.assertEqual(realm["attributes"]["gratisSignInLanguages"], "offered")

    def test_lan_caddy_refuses_keycloak_on_another_host(self):
        caddy = self.mod.caddy_lan("8080", "", ["192.168.4.15"])
        self.assertIn("not host 192.168.4.15", caddy)
        self.assertIn("reverse_proxy keycloak:8080", caddy)
        self.assertIn("GRATIS_BASE_URL", caddy)

    def test_lan_caddy_forwards_https_to_keycloak_behind_external_proxy(self):
        caddy = self.mod.caddy_lan("8080", "", ["gis.example.org"], ["https://gis.example.org"])
        self.assertIn("header_up X-Forwarded-Proto https", caddy)
        self.assertIn("header_up X-Forwarded-Port 443", caddy)
        plain = self.mod.caddy_lan("8080", "", ["192.168.4.15"], ["http://192.168.4.15:8080"])
        self.assertNotIn("X-Forwarded-Proto", plain)

    def test_public_caddy_pins_https(self):
        caddy = self.mod.caddy_public(
            "gis.example.org",
            "auth.gis.example.org",
            "storage.gis.example.org",
            "ops@example.org",
        )
        self.assertIn("Strict-Transport-Security", caddy)
        self.assertIn("/realms/master", caddy)
        self.assertIn("path /api/geocode /api/geocode/*", caddy)



class ResolveUrlsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load()

    def test_public_defaults_apply_when_compose_passes_empty_domains(self):
        import os
        from unittest import mock

        env = {
            "GRATIS_MODE": "public",
            "GRATIS_BASE_URL": "https://gis.example.org",
            # What Compose passes for ${GRATIS_AUTH_DOMAIN:-} when unset.
            "GRATIS_AUTH_DOMAIN": "",
            "GRATIS_STORAGE_DOMAIN": "",
        }
        with mock.patch.dict(os.environ, env, clear=False):
            urls = self.mod.resolve_urls(None)
        self.assertEqual(urls["auth"], "https://auth.gis.example.org")
        self.assertEqual(urls["s3"], "https://storage.gis.example.org")


    def test_status_page_has_no_dollar_signs(self):
        # The script is pasted into a compose file. Compose reads a
        # dollar sign as a variable and would mangle the page.
        self.assertNotIn("$", self.mod.STATUS_PAGE_HTML)
        self.assertNotIn("$", self.mod.STATUS_ROUTES)

    def test_both_caddyfiles_show_the_status_page(self):
        lan = self.mod.caddy_lan("8080", "", ["192.168.1.20"])
        public = self.mod.caddy_public("gis.example.org", "auth.example.org", "s3.example.org", "a@b.c")
        for text in (lan, public):
            self.assertIn("handle_errors 502 503 504", text)
            self.assertIn("handle_path /__gg_status/*", text)
            self.assertIn("handle /__gg_ping", text)
        # The status routes sit in the portal site, not the auth site.
        self.assertLess(public.index("handle_errors"), public.index("auth.example.org {"))

    def test_check_browser_address(self):
        check = self.mod.check_browser_address
        self.assertEqual(check("http://192.168.1.20:8080"), "")
        self.assertEqual(check("https://nas.tail1234.ts.net"), "")
        self.assertNotEqual(check("ftp://192.168.1.20"), "")
        self.assertNotEqual(check("http://"), "")
        self.assertNotEqual(check("http://192.168.1.20:8080/maps"), "")

    def test_address_prompt_round_trip(self):
        import tempfile
        import threading
        import time
        import urllib.request
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            self.mod.STATUS_DIR = Path(tmp)
            self.mod.SETUP_PORT = 18099
            result = {}
            worker = threading.Thread(
                target=lambda: result.setdefault("url", self.mod.ask_address_in_browser("8080")),
                daemon=True,
            )
            worker.start()
            status = json.loads((Path(tmp) / "bootstrap.json").read_text()) if self._wait_for(Path(tmp) / "bootstrap.json") else {}
            self.assertEqual(status.get("phase"), "need-address")

            def post(body, ctype="application/json"):
                req = urllib.request.Request(
                    "http://127.0.0.1:18099/__gg_setup/address",
                    data=body,
                    headers={"Content-Type": ctype},
                    method="POST",
                )
                try:
                    with urllib.request.urlopen(req, timeout=5) as resp:
                        return resp.status, json.loads(resp.read())
                except urllib.error.HTTPError as err:
                    return err.code, json.loads(err.read())

            deadline = time.time() + 5
            while True:
                try:
                    code, body = post(b'{"url": "http://192.168.1.20:8080/maps"}')
                    break
                except OSError:
                    if time.time() > deadline:
                        raise
                    time.sleep(0.1)
            self.assertEqual(code, 400)
            self.assertIn("address", body["error"])
            code, _ = post(b"url=x", "application/x-www-form-urlencoded")
            self.assertEqual(code, 415)
            code, body = post(b'{"url": "http://192.168.1.20:8080/"}')
            self.assertEqual(code, 200)
            worker.join(timeout=5)
            self.assertEqual(result.get("url"), "http://192.168.1.20:8080")

    def test_smtp_require_encryption_setting(self):
        pick = self.mod.smtp_require_encryption_setting
        # The operator's own value wins, on a new and on an existing install.
        self.assertEqual(pick({"SMTP_REQUIRE_ENCRYPTION": "false"}, None), "false")
        self.assertEqual(pick({"SMTP_REQUIRE_ENCRYPTION": "false"}, {"SMTP_REQUIRE_ENCRYPTION": "true"}), "false")
        # Unset: a new install refuses, an existing one keeps what it had.
        self.assertEqual(pick({}, None), "true")
        self.assertEqual(pick({}, {}), "")
        self.assertEqual(pick({}, {"SMTP_REQUIRE_ENCRYPTION": "true"}), "true")

    def test_check_admin_password(self):
        check = self.mod.check_admin_password
        self.assertEqual(check("my garden map 2026", "my garden map 2026"), "")
        self.assertIn("12", check("short", "short"))
        self.assertIn("not the same", check("my garden map 2026", "my garden map 2025"))
        self.assertIn("easy to guess", check("password1234", "password1234"))

    def test_setup_questions_only_for_interactive_lan(self):
        import os
        from unittest import mock

        ask = self.mod.wants_setup_questions
        with mock.patch.dict(os.environ, {"GRATIS_UNATTENDED": "", "GRATIS_SKIP_PATCH": ""}):
            self.assertTrue(ask({"GRATIS_MODE": "lan"}))
            self.assertFalse(ask({"GRATIS_MODE": "public"}))
        with mock.patch.dict(os.environ, {"GRATIS_UNATTENDED": "1"}):
            self.assertFalse(ask({"GRATIS_MODE": "lan"}))

    def test_admin_password_round_trip(self):
        import tempfile
        import threading
        import time
        import urllib.request
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            self.mod.STATUS_DIR = Path(tmp)
            self.mod.SETUP_PORT = 18098
            result = {}
            worker = threading.Thread(
                target=lambda: result.setdefault("pw", self.mod.ask_admin_password_in_browser()),
                daemon=True,
            )
            worker.start()
            self.assertTrue(self._wait_for(Path(tmp) / "bootstrap.json"))
            self.assertEqual(json.loads((Path(tmp) / "bootstrap.json").read_text())["phase"], "need-admin")

            def post(body):
                req = urllib.request.Request(
                    "http://127.0.0.1:18098/__gg_setup/admin",
                    data=json.dumps(body).encode(),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                try:
                    with urllib.request.urlopen(req, timeout=5) as resp:
                        return resp.status, json.loads(resp.read())
                except urllib.error.HTTPError as err:
                    return err.code, json.loads(err.read())

            deadline = time.time() + 5
            while True:
                try:
                    code, body = post({"password": "short", "confirm": "short"})
                    break
                except OSError:
                    if time.time() > deadline:
                        raise
                    time.sleep(0.1)
            self.assertEqual(code, 400)
            code, _ = post({"password": "my garden map 2026", "confirm": "my garden map 2026"})
            self.assertEqual(code, 200)
            worker.join(timeout=5)
            self.assertEqual(result.get("pw"), "my garden map 2026")
            # The password is never written to the status files.
            self.assertNotIn("garden", (Path(tmp) / "bootstrap.json").read_text())

    @staticmethod
    def _wait_for(path, seconds=5.0):
        import time

        deadline = time.time() + seconds
        while time.time() < deadline:
            if path.exists():
                return True
            time.sleep(0.05)
        return False

if __name__ == "__main__":
    unittest.main()


class SigningSecretTests(unittest.TestCase):
    """GRATIS_SIGNING_SECRET signs ArcGIS Pro sign-ins, portal-api only."""

    def test_new_install_gets_one(self):
        mod = load()
        secret = mod.fresh_secrets()["GRATIS_SIGNING_SECRET"]
        self.assertEqual(len(secret), 32)
        self.assertNotEqual(secret, mod.fresh_secrets()["GRATIS_SIGNING_SECRET"])

    def test_older_install_gets_one_and_keeps_the_rest(self):
        mod = load()
        old = mod.fresh_secrets()
        del old["GRATIS_SIGNING_SECRET"]
        carried = mod.saved_secrets(old)
        self.assertEqual(len(carried["GRATIS_SIGNING_SECRET"]), 32)
        for key, value in old.items():
            self.assertEqual(carried[key], value, key)
        # An empty saved value is replaced too.
        self.assertEqual(len(mod.saved_secrets({**old, "GRATIS_SIGNING_SECRET": ""})["GRATIS_SIGNING_SECRET"]), 32)

    def test_a_saved_value_is_kept(self):
        mod = load()
        old = mod.fresh_secrets()
        self.assertEqual(mod.saved_secrets(old)["GRATIS_SIGNING_SECRET"], old["GRATIS_SIGNING_SECRET"])

    def test_upgrade_adds_it_on_the_next_start(self):
        import contextlib
        import io
        import os
        import tempfile
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            boot = Path(tmp) / "boot"
            env = {
                "BOOT_DIR": str(boot),
                "GRATIS_BASE_URL": "http://192.168.4.15:8080",
                "GRATIS_SKIP_PATCH": "1",
            }
            with mock.patch.dict(os.environ, env):
                for name in ("GRATIS_MODE", "GRATIS_TLS", "CHROMIUM_ENV_DIR", "POINTCLOUD_ENV_DIR"):
                    os.environ.pop(name, None)
                mod = load()
                mod.STATUS_DIR = Path(tmp) / "status"

                def start():
                    with contextlib.redirect_stdout(io.StringIO()):
                        mod.main()
                    return mod.read_env(boot / "env")

                first = start()
                # Pretend this env file came from a release before the
                # secret existed.
                older = {k: v for k, v in first.items() if k != "GRATIS_SIGNING_SECRET"}
                mod.write_env(boot / "env", older)
                upgraded = start()
                added = upgraded["GRATIS_SIGNING_SECRET"]
                self.assertEqual(len(added), 32)
                self.assertNotEqual(added, upgraded["MINIO_SECRET_KEY"])
                for key in mod.FIRST_START_SECRETS:
                    self.assertEqual(upgraded[key], first[key], key)
                # Stable from then on.
                self.assertEqual(start()["GRATIS_SIGNING_SECRET"], added)
                # Services that parse untrusted input never get it.
                for name in mod.SERVICE_ENV_KEYS:
                    self.assertNotIn(added, (boot / name).read_text(), name)

    def test_not_in_reduced_service_envs(self):
        mod = load()
        for name, keys in mod.SERVICE_ENV_KEYS.items():
            self.assertNotIn("GRATIS_SIGNING_SECRET", keys, name)

    def test_weak_value_is_refused(self):
        mod = load()
        secret = mod.fresh_secrets()
        secret["GRATIS_SIGNING_SECRET"] = "devpassword"
        urls = {"mode": "lan", "public": "http://192.168.4.15:8080", "auth": "http://192.168.4.15:8080/auth",
                "s3": "http://192.168.4.15:8900", "tls": ""}
        with self.assertRaises(SystemExit):
            mod.assemble(urls, secret)


class DefaultOfflineAccessTests(unittest.TestCase):
    """New users need offline_access for the field app and QGIS."""

    def fake(self, composites):
        calls = []
        base = "http://kc/admin/realms/gratis-gis"

        def request(url, method, body, headers):
            calls.append((method, url, body))
            if method == "GET" and url == base:
                return 200, b'{"defaultRole": {"id": "dr-1", "name": "viewer"}}'
            if method == "GET" and url == f"{base}/roles-by-id/dr-1/composites/realm":
                return 200, json.dumps(composites).encode()
            if method == "GET" and url == f"{base}/roles/offline_access":
                return 200, b'{"id": "oa-1", "name": "offline_access"}'
            if method == "POST" and url == f"{base}/roles-by-id/dr-1/composites":
                return 204, b""
            return 404, b""

        return calls, request

    def run_with(self, composites):
        mod = load()
        calls, request = self.fake(composites)
        mod._request = request
        mod.ensure_default_offline_access("http://kc", {"Authorization": "Bearer t"})
        return [(m, u, b) for (m, u, b) in calls if m == "POST"]

    def test_adds_offline_access_to_the_default_role(self):
        posts = self.run_with([])
        self.assertEqual(len(posts), 1)
        self.assertTrue(posts[0][1].endswith("/roles-by-id/dr-1/composites"))
        self.assertEqual(json.loads(posts[0][2]), [{"id": "oa-1", "name": "offline_access"}])

    def test_leaves_a_default_role_that_already_has_it(self):
        self.assertEqual(self.run_with([{"name": "offline_access"}]), [])

    def test_patch_keycloak_calls_it(self):
        source = Path(__file__).with_name("nas-init.py").read_text()
        body = source.split("def patch_keycloak", 1)[1]
        self.assertIn("ensure_default_offline_access(internal, auth)", body)


class UserProfileFilterTests(unittest.TestCase):
    """deploy.sh pipes the Keycloak user-profile schema through --filter."""

    def run_filter(self, schema):
        import subprocess
        import sys

        script = Path(__file__).with_name("keycloak") / "patch-user-profile-via-docker.py"
        return subprocess.run(
            [sys.executable, str(script), "--filter"],
            input=json.dumps(schema),
            capture_output=True,
            text=True,
            check=False,
        )

    def test_adds_org_and_org_role(self):
        result = self.run_filter({"attributes": [{"name": "username"}]})
        self.assertEqual(result.returncode, 0, result.stderr)
        names = [a["name"] for a in json.loads(result.stdout)["attributes"]]
        self.assertEqual(names, ["username", "org", "org_role", "idp_groups", "idp_groups_overage"])

    def test_email_is_not_required(self):
        result = self.run_filter({"attributes": [{"name": "email", "required": {"roles": ["user"]}, "validations": {"email": {}}}]})
        self.assertEqual(result.returncode, 0, result.stderr)
        email = next(a for a in json.loads(result.stdout)["attributes"] if a["name"] == "email")
        self.assertNotIn("required", email)
        self.assertEqual(email["validations"], {"email": {}})  # a given address is still checked

    def test_email_already_optional_is_left_alone(self):
        admin_only = {"view": ["admin"], "edit": ["admin"]}
        schema = {
            "attributes": [
                {"name": "email", "validations": {"email": {}}},
                {"name": "org", "displayName": "Organization", "permissions": admin_only, "multivalued": False},
                {"name": "org_role", "displayName": "Org role", "permissions": admin_only, "multivalued": False},
                {"name": "idp_groups", "displayName": "Provider groups", "permissions": admin_only, "multivalued": True},
                {"name": "idp_groups_overage", "displayName": "Provider groups, too many to list", "permissions": admin_only, "multivalued": False},
            ]
        }
        self.assertEqual(self.run_filter(schema).returncode, 3)

    def test_nas_init_makes_email_optional_too(self):
        mod = load()
        schema = {"attributes": [{"name": n, "required": {"roles": ["user"]}} for n in ("email", "firstName", "lastName", "username")]}
        self.assertTrue(mod.ensure_org_attributes(schema))
        by_name = {a["name"]: a for a in schema["attributes"]}
        for name in ("email", "firstName", "lastName"):
            self.assertNotIn("required", by_name[name], name)
        self.assertIn("required", by_name["username"])  # only the three are relaxed
        self.assertFalse(mod.ensure_org_attributes(schema))

    def test_names_are_not_required(self):
        schema = {"attributes": [{"name": n, "required": {"roles": ["user"]}} for n in ("firstName", "lastName")]}
        result = self.run_filter(schema)
        self.assertEqual(result.returncode, 0, result.stderr)
        for attr in json.loads(result.stdout)["attributes"][:2]:
            self.assertNotIn("required", attr, attr["name"])

    def test_idp_groups_is_admin_only_and_multivalued(self):
        result = self.run_filter({"attributes": [{"name": "username"}]})
        attrs = {a["name"]: a for a in json.loads(result.stdout)["attributes"]}
        groups = attrs["idp_groups"]
        self.assertEqual(groups["permissions"], {"view": ["admin"], "edit": ["admin"]})
        self.assertTrue(groups["multivalued"])

    def test_reports_nothing_to_do(self):
        admin_only = {"view": ["admin"], "edit": ["admin"]}
        result = self.run_filter(
            {
                "attributes": [
                    {"name": "org", "permissions": admin_only},
                    {"name": "org_role", "permissions": admin_only},
                    {"name": "idp_groups", "permissions": admin_only},
                    {"name": "idp_groups_overage", "permissions": admin_only},
                ]
            }
        )
        self.assertEqual(result.returncode, 3)

    def test_puts_open_permissions_right(self):
        # Organization and role are shown to administrators only.
        result = self.run_filter(
            {
                "attributes": [
                    {"name": "org", "permissions": {"view": ["admin", "user"], "edit": ["admin", "user"]}},
                    {"name": "org_role", "permissions": {"view": ["admin", "user"], "edit": ["admin"]}},
                    {"name": "idp_groups"},
                ]
            }
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        attrs = {a["name"]: a for a in json.loads(result.stdout)["attributes"]}
        for name in ("org", "org_role", "idp_groups"):
            self.assertEqual(attrs[name]["permissions"], {"view": ["admin"], "edit": ["admin"]}, name)

    def test_deploy_and_restore_patch_the_schema(self):
        for name in ("deploy.sh", "restore-golden.sh"):
            text = Path(__file__).with_name(name).read_text()
            self.assertRegex(text, r"patch-user-profile-via-docker\.py\"? --filter", name)
            self.assertIn("--rname \"$GG_DEFAULT_ROLE\" --rolename offline_access", text, name)
            self.assertNotIn('--password "$KEYCLOAK_ADMIN_PASSWORD"', text, name)
