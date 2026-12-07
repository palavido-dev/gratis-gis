# SPDX-License-Identifier: AGPL-3.0-or-later
"""Static checks on the VPS stack that need no Docker.

Run with: python3 -m unittest infra/test_prod_config.py
"""

from __future__ import annotations

import re
import subprocess
import unittest
from pathlib import Path

INFRA = Path(__file__).resolve().parent
PROD = (INFRA / "docker-compose.prod.yml").read_text(encoding="utf-8")


def service_block(name: str) -> str:
    match = re.search(rf"^  {re.escape(name)}:\n(.*?)(?=^  [A-Za-z0-9_-]+:\n|^[A-Za-z])", PROD, re.M | re.S)
    if not match:
        raise AssertionError(f"no service {name}")
    return match.group(1)


def uncommented(text: str) -> str:
    return "\n".join(line.split("#", 1)[0] for line in text.splitlines())


class ProdComposeTests(unittest.TestCase):
    def test_pg_tileserv_is_gone(self):
        # It ran unauthenticated with the database owner role, reachable
        # from the print sidecars, and nothing called it.
        self.assertNotIn("pramsey/pg_tileserv", PROD)
        self.assertNotRegex(PROD, r"(?m)^  pg_tileserv:")

    def test_executor_ip_is_outside_the_dynamic_range(self):
        net = PROD[PROD.index("  gg-script-net:"):]
        self.assertIn("subnet: 172.19.0.0/16", net)
        self.assertIn("ip_range: 172.19.128.0/17", net)
        self.assertIn("ipv4_address: 172.19.0.10", service_block("script-executor"))

    def test_app_services_drop_capabilities(self):
        for name in ("portal-migrate", "portal-api", "portal-worker", "portal-web", "pointcloud-worker"):
            block = service_block(name)
            self.assertIn("no-new-privileges:true", block, name)
            self.assertRegex(block, r"cap_drop:\n\s+- ALL", name)

    def test_routing_is_off_unless_asked_for(self):
        block = service_block("routing")
        self.assertIn('profiles: ["routing"]', block)
        self.assertIn("no-new-privileges:true", block)
        self.assertRegex(block, r"cap_drop:\n\s+- ALL")
        # Nothing is published to the host: portal-api is its only caller.
        self.assertNotRegex(uncommented(block), r"(?m)^\s+ports:")
        # The worker hands it map data through the shared volume.
        self.assertIn("routing-data:/var/lib/gratis/routing", service_block("portal-worker"))
        self.assertIn("routing-data:/data", block)
        # Not root, and in the group that owns the shared folder in the image.
        self.assertIn('user: "10100:10100"', block)
        # portal-worker mounts the shared volume first so the volume takes the image's ownership.
        self.assertRegex(block, r"depends_on:\n\s+- portal-worker")
        dockerfile = (INFRA.parent / "apps/portal-api/Dockerfile").read_text(encoding="utf-8")
        self.assertIn("groupadd -g 10100 gratis-routing", dockerfile)
        self.assertIn("chmod 2775 /var/lib/gratis/routing", dockerfile)
        # Both ends know where it is.
        for name in ("portal-api", "portal-worker"):
            self.assertIn("ROUTING_URL: ${ROUTING_URL:-http://routing:8002}", service_block(name), name)

    def test_chromium_is_pinned(self):
        for name in ("chromium-1", "chromium-2"):
            self.assertIn("chromium:latest@sha256:", service_block(name), name)

    def test_api_replicas_follow_the_env_file(self):
        self.assertIn("replicas: ${GG_API_REPLICAS:-2}", service_block("portal-api"))

    def test_multi_mode_can_start(self):
        # In multi mode the API refuses to boot unless DATABASE_URL is the
        # restricted app login and SYSTEM_DATABASE_URL is set. The shipped
        # file must let a hosted install supply both to every service that
        # builds a PrismaService, and must still default to the owner login
        # so a self-hosted install is unchanged.
        for name in ("portal-api", "portal-worker", "script-runner", "pointcloud-worker"):
            block = uncommented(service_block(name))
            self.assertRegex(
                block,
                r"DATABASE_URL: \$\{APP_DATABASE_URL:-postgresql://\$\{POSTGRES_USER:-gratisgis\}:",
                name,
            )
            self.assertIn("GRATIS_TENANCY: ${GRATIS_TENANCY:-}", block, name)
            self.assertIn("SYSTEM_DATABASE_URL: ${SYSTEM_DATABASE_URL:-}", block, name)
        # Migrations always run as the owner.
        migrate = uncommented(service_block("portal-migrate"))
        self.assertNotIn("APP_DATABASE_URL", migrate)
        self.assertIn("DB_SYSTEM_POOL_MAX", uncommented(service_block("script-runner")))

    def test_role_script_header_matches_the_boot_check(self):
        header = (INFRA / "postgres" / "create-db-roles.sh").read_text(encoding="utf-8")
        self.assertNotIn("Do not point", header)
        self.assertIn("APP_DATABASE_URL", header)

    def test_services_with_hosted_settings_also_get_the_mode(self):
        # A service that gets CLOUD_BASE_DOMAIN or SYSTEM_DATABASE_URL but
        # no GRATIS_TENANCY refuses to start (single mode with hosted
        # settings is an error), so they must travel together.
        names = re.findall(r"(?m)^  ([A-Za-z0-9_-]+):\n", PROD[: PROD.index("\nvolumes:")])
        for name in names:
            if name == "caddy":
                continue
            block = uncommented(service_block(name))
            if "CLOUD_BASE_DOMAIN:" in block or "SYSTEM_DATABASE_URL:" in block:
                self.assertIn("GRATIS_TENANCY: ${GRATIS_TENANCY:-}", block, name)

    def test_signing_secret_reaches_portal_api_only(self):
        # It signs ArcGIS Pro sign-ins for any user. Services that parse
        # untrusted files or run user code must not hold it. The default
        # is empty, not a :? guard, so an older env file still starts.
        api = uncommented(service_block("portal-api"))
        self.assertIn("GRATIS_SIGNING_SECRET: ${GRATIS_SIGNING_SECRET:-}", api)
        others = re.findall(r"(?m)^  ([A-Za-z0-9_-]+):\n", PROD[: PROD.index("\nvolumes:")])
        self.assertIn("pointcloud-worker", others)
        for name in others:
            if name == "portal-api":
                continue
            self.assertNotIn("GRATIS_SIGNING_SECRET", uncommented(service_block(name)), name)


class CaddyTests(unittest.TestCase):
    def test_trusts_no_upstream_proxy(self):
        caddy = uncommented((INFRA / "Caddyfile").read_text(encoding="utf-8"))
        self.assertNotIn("trusted_proxies", caddy)


class BootstrapTests(unittest.TestCase):
    def run_bootstrap(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["bash", str(INFRA / "bootstrap.sh"), *args],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_refuses_flags_nothing_reads(self):
        for flag in ("--pgdata", "--minio-data", "--image-tag"):
            result = self.run_bootstrap(flag, "/tmp/x")
            self.assertNotEqual(result.returncode, 0, flag)
            self.assertIn("not supported", result.stderr, flag)

    def test_writes_no_dead_keys(self):
        text = (INFRA / "bootstrap.sh").read_text(encoding="utf-8")
        for key in ("GG_PGDATA", "GG_MINIODATA", "GG_PULL_POLICY", "GG_HTTP_PORT", "GG_HTTPS_PORT", "GG_IMAGE_TAG="):
            self.assertNotIn(key, text, key)
        self.assertNotIn("https://${AUTH_DOMAIN}/admin/", text)


if __name__ == "__main__":
    unittest.main()
