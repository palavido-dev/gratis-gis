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

    def test_default_capability_services_drop_net_raw(self):
        # These keep Docker's default capabilities (they start as root or
        # bind low ports) but must not hold raw sockets, so none of them
        # can forge another container's address on a shared network.
        for name in ("keycloak", "minio", "script-runner", "caddy"):
            self.assertRegex(service_block(name), r"cap_drop:\n\s+- NET_RAW", name)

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

    def test_chromium_is_our_own_image(self):
        # Built from infra/chromium/Dockerfile, never a third-party
        # wrapper image (the one used before was SSPL licensed).
        for name in ("chromium-1", "chromium-2"):
            block = uncommented(service_block(name))
            self.assertIn("image: gratis-gis/chromium:latest", block, name)
            self.assertIn("dockerfile: infra/chromium/Dockerfile", block, name)
            self.assertNotIn("browserless", block, name)
            self.assertIn("cap_drop:\n      - ALL", block, name)
            self.assertIn("no-new-privileges:true", block, name)
            self.assertIn("read_only: true", block, name)
            self.assertIn("gg-render-net", block, name)
            self.assertNotIn("gratis-net", block, name)

    def test_chromium_endpoints_allow_software_webgl(self):
        # Chrome 160 draws no map without this flag.
        for name in ("portal-api", "portal-worker"):
            line = next(l for l in service_block(name).splitlines() if "CHROMIUM_WS_ENDPOINTS:" in l)
            self.assertEqual(line.count("--enable-unsafe-swiftshader"), 2, name)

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
    def test_trusts_no_upstream_proxy_by_default(self):
        # Behind a WAF the operator names the proxy's addresses in
        # TRUSTED_PROXY_CIDRS. Unset, the only trusted range is one no
        # connection can come from, and the chain is read from the
        # right, so a forged X-Forwarded-For is never believed.
        caddy = uncommented((INFRA / "Caddyfile").read_text(encoding="utf-8"))
        lines = [l.strip() for l in caddy.splitlines() if "trusted_proxies" in l]
        self.assertEqual(
            lines,
            [
                "trusted_proxies static {$TRUSTED_PROXY_CIDRS:127.255.255.254/32}",
                "trusted_proxies_strict",
            ],
        )
        self.assertNotIn("private_ranges", caddy)
        # Keycloak gets one address, not the chain.
        self.assertIn("header_up X-Forwarded-For {client_ip}", caddy)

    def test_proxy_settings_reach_both_ends(self):
        # Caddy and portal-api must be told about the same proxies.
        self.assertIn("TRUSTED_PROXY_CIDRS: ${TRUSTED_PROXY_CIDRS:-}", uncommented(service_block("caddy")))
        self.assertIn("TRUSTED_PROXY_HOPS: ${TRUSTED_PROXY_HOPS:-}", uncommented(service_block("portal-api")))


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


def command_items(block: str) -> list[str]:
    """The `- item` lines of a service's `command:` list, comments dropped."""
    match = re.search(r"^    command:\n((?:      (?:- .*|#.*)\n)+)", block, re.M)
    if not match:
        raise AssertionError("no command list")
    return [line.strip()[2:] for line in match.group(1).splitlines() if line.strip().startswith("- ")]


class PitrOverlayTests(unittest.TestCase):
    """infra/docker-compose.pitr.yml repeats the postgres command."""

    PITR = (INFRA / "docker-compose.pitr.yml").read_text(encoding="utf-8")

    def overlay_postgres(self) -> str:
        match = re.search(r"^  postgres:\n(.*)", self.PITR, re.M | re.S)
        self.assertIsNotNone(match)
        return match.group(1)

    def test_overlay_keeps_every_base_flag(self):
        # Compose replaces `command` instead of merging it. A flag added
        # to the base file and not here would be silently dropped on a
        # server with continuous backups on.
        base = command_items(service_block("postgres"))
        overlay = command_items(self.overlay_postgres())
        self.assertEqual(overlay[: len(base)], base)

    def test_overlay_adds_archiving(self):
        extra = command_items(self.overlay_postgres())[len(command_items(service_block("postgres"))) :]
        self.assertIn("wal_level=replica", extra)
        self.assertIn("archive_mode=${GG_PITR_ARCHIVE_MODE:-on}", extra)
        self.assertIn("archive_command=pgbackrest --stanza=gratisgis archive-push %p", extra)
        self.assertIn("archive_timeout=60", extra)

    def test_overlay_runs_postgres_under_an_init_process(self):
        # Without it a failed archive push restarts the database.
        self.assertRegex(uncommented(self.overlay_postgres()), r"(?m)^    init: true$")

    def test_ready_check_skips_the_first_boot_server(self):
        # The image's temporary init server answers on the socket only.
        common = uncommented((INFRA / "pitr" / "common.sh").read_text(encoding="utf-8"))
        self.assertIn("pg_isready -q -h 127.0.0.1", common)

    def test_overlay_healthcheck_wakes_the_archive_timer(self):
        # The overlay replaces the base healthcheck, so it must keep the
        # same readiness check, and it must reload after any start.
        base = re.search(r'test: \["CMD-SHELL", "(pg_isready [^"]+)"\]', service_block("postgres"))
        self.assertIsNotNone(base)
        overlay = " ".join(uncommented(self.overlay_postgres()).split())
        check = overlay[overlay.index("healthcheck:") : overlay.index("env_file:")]
        self.assertIn(f"- >- {base.group(1)} || exit 1;", check)
        self.assertIn(
            'SELECT pg_reload_conf() FROM pg_stat_activity '
            "WHERE backend_type = 'checkpointer' "
            "AND backend_start > pg_conf_load_time() "
            'AND NOT pg_is_in_recovery()"',
            check,
        )
        # The reload part never changes the health result.
        self.assertIn(">/dev/null 2>&1; exit 0 interval: 5s", check)

    def test_setup_and_restore_wake_the_archive_timer(self):
        # After a start, archive_timeout is ignored for 5 minutes unless
        # postgres is reloaded.
        for name in ("pitr-setup.sh", "pitr-restore.sh"):
            script = uncommented((INFRA / name).read_text(encoding="utf-8"))
            self.assertRegex(script, r"\bpitr_wake_archive_timer\b", name)

    def test_base_file_does_not_archive(self):
        # Self-host without the overlay must not change.
        self.assertNotIn("archive_mode", uncommented(service_block("postgres")))

    def test_secrets_stay_out_of_the_repo(self):
        for name in ("pitr.env.example", "pitr.env.azure.example"):
            example = (INFRA / "pitr" / name).read_text(encoding="utf-8")
            for line in example.splitlines():
                # The repository type and the Azure key type are choices,
                # not secrets.
                if line.startswith("PGBACKREST_") and not line.startswith(
                    ("PGBACKREST_REPO1_TYPE=", "PGBACKREST_REPO1_AZURE_KEY_TYPE=")
                ):
                    self.assertTrue(line.endswith("=CHANGE_ME"), f"{name}: {line}")
        conf = uncommented((INFRA / "pitr" / "pgbackrest.conf").read_text(encoding="utf-8"))
        for word in ("cipher-pass", "s3-key", "s3-bucket", "s3-endpoint", "azure-key", "azure-account"):
            self.assertNotIn(word, conf)
        ignored = subprocess.run(
            ["git", "check-ignore", "-q", "infra/.env.pitr"], cwd=INFRA.parent, check=False
        )
        self.assertEqual(ignored.returncode, 0, "infra/.env.pitr must be git-ignored")

    def test_s3_stays_the_default_repository(self):
        # An .env.pitr written before Azure support sets no type, so the
        # conf must still name s3, and the S3 example must not set one.
        conf = uncommented((INFRA / "pitr" / "pgbackrest.conf").read_text(encoding="utf-8"))
        self.assertRegex(conf, r"(?m)^repo1-type=s3$")
        s3 = uncommented((INFRA / "pitr" / "pitr.env.example").read_text(encoding="utf-8"))
        self.assertNotIn("PGBACKREST_REPO1_TYPE", s3)
        azure = uncommented((INFRA / "pitr" / "pitr.env.azure.example").read_text(encoding="utf-8"))
        self.assertRegex(azure, r"(?m)^PGBACKREST_REPO1_TYPE=azure$")

    def test_queue_limit_and_alert_agree(self):
        # The status alert is set at a quarter of the queue limit. If one
        # changes without the other, the alert may come too late.
        conf = (INFRA / "pitr" / "pgbackrest.conf").read_text(encoding="utf-8")
        lib = (INFRA / "pitr" / "lib-pitr.sh").read_text(encoding="utf-8")
        self.assertIn("\narchive-push-queue-max=8GiB\n", conf)
        self.assertIn("PITR_QUEUE_LIMIT_BYTES=$((8 * 1073741824))", lib)

    def test_deploy_keeps_the_overlay(self):
        deploy = (INFRA / "deploy.sh").read_text(encoding="utf-8")
        self.assertIn("if [[ -f infra/.env.pitr ]]; then", deploy)
        self.assertIn("-f infra/docker-compose.pitr.yml", deploy)


class ExternalDatabaseTests(unittest.TestCase):
    OVERRIDE = (INFRA / "docker-compose.external-db.yml").read_text(encoding="utf-8")

    def services_waiting_for_postgres(self):
        section = re.split(r"(?m)^[a-z]", PROD.split("\nservices:\n", 1)[1], maxsplit=1)[0]
        names = re.findall(r"^  ([A-Za-z0-9_-]+):\n", section, re.M)
        return [n for n in names if re.search(r"(?m)^      postgres:\n", service_block(n))]

    def test_override_stops_every_service_waiting_for_the_bundled_database(self):
        # A service missed here would wait for a container that is not
        # started, and `up` would fail.
        waiting = self.services_waiting_for_postgres()
        self.assertTrue(waiting)
        for name in waiting:
            self.assertRegex(
                self.OVERRIDE,
                rf"(?m)^  {re.escape(name)}:\n    depends_on:\n      postgres: !reset null\n",
                f"{name} still waits for postgres in docker-compose.external-db.yml",
            )

    def test_migrate_runs_guarded_copy_and_otherwise_matches_the_bundled_command(self):
        # The override replaces portal-migrate's command. It must stay the same
        # steps as the bundled one, with only the extension guard added, or a
        # later change to the bundled command would be lost for external databases.
        prod = service_block("portal-migrate")
        steps = re.findall(r"^        (\S.*?)(?: &&)?$", prod.split("      - >\n", 1)[1], re.M)
        steps = [x for x in steps if x.startswith(("node ", "/app/"))]
        over = self.OVERRIDE.split("  portal-migrate:", 1)[1].split("\n  portal-api:", 1)[0]
        osteps = re.findall(r"^        (\S.*?)(?: &&)?$", over.split("      - >\n", 1)[1], re.M)
        guard = "node /app/prisma/guard-extensions.mjs /app/prisma/migrations /tmp/gg-migrations"
        self.assertIn(guard, osteps)
        self.assertEqual([x for x in osteps if x != guard], steps)
        self.assertLess(osteps.index(guard), osteps.index(steps[-1]))
        self.assertIn("PRISMA_MIGRATIONS_DIR: /tmp/gg-migrations", over)
        config = (INFRA.parent / "apps/portal-api/prisma.config.ts").read_text(encoding="utf-8")
        self.assertIn("process.env.PRISMA_MIGRATIONS_DIR", config)
        self.assertTrue((INFRA.parent / "apps/portal-api/prisma/guard-extensions.mjs").exists())

    def test_override_parks_the_bundled_service(self):
        self.assertRegex(self.OVERRIDE, r'(?m)^  postgres:\n    profiles: \["bundled-db"\]\n')

    def test_every_connection_string_can_point_elsewhere(self):
        text = uncommented(PROD)
        self.assertNotIn("@postgres:5432", text)
        self.assertNotIn("//postgres:5432", text)
        self.assertEqual(text.count("${POSTGRES_HOST:-postgres}:${POSTGRES_PORT:-5432}"), 6)
        self.assertIn("jdbc:postgresql://${POSTGRES_HOST:-postgres}:${POSTGRES_PORT:-5432}/keycloak${POSTGRES_URL_PARAMS:-}", text)

    def test_override_mounts_the_server_certificate_where_the_database_is_used(self):
        for name in self.services_waiting_for_postgres():
            self.assertRegex(
                self.OVERRIDE,
                rf"(?m)^  {re.escape(name)}:\n    depends_on:\n      postgres: !reset null\n    volumes:\n      - \$\{{POSTGRES_CA_FILE:-/dev/null\}}:/etc/gratisgis/db-ca.crt:ro\n",
                f"{name} does not get the database certificate",
            )

    def test_deploy_and_doctor_know_the_external_mode(self):
        deploy = (INFRA / "deploy.sh").read_text(encoding="utf-8")
        doctor = (INFRA / "doctor.sh").read_text(encoding="utf-8")
        self.assertIn("-f infra/docker-compose.external-db.yml", deploy)
        self.assertIn("if gg_db_external_in infra/.env.prod; then", deploy)
        self.assertIn("-f \"${SCRIPT_DIR}/docker-compose.external-db.yml\"", doctor)
        # No probe goes straight into a container named postgres any more.
        self.assertNotIn('"$PG_CTR" \\\n      psql', doctor)

    def test_migration_tool_can_have_its_own_connection_parameters(self):
        text = uncommented(PROD)
        self.assertEqual(text.count("${POSTGRES_MIGRATE_URL_PARAMS:-${POSTGRES_URL_PARAMS:-}}"), 1)
        # Only the migrate service: every other client takes the shared one.
        block = service_block("portal-migrate")
        self.assertIn("${POSTGRES_MIGRATE_URL_PARAMS:-${POSTGRES_URL_PARAMS:-}}", block)

    def test_tools_that_need_the_bundled_database_refuse_an_external_one(self):
        for name in ("restore-from-offsite.sh", "restore-golden.sh", "snapshot-golden.sh", "pitr-restore.sh"):
            text = (INFRA / name).read_text(encoding="utf-8")
            self.assertIn("gg_db_refuse_external", text, f"{name} would try to use a database container that is not there")

    def test_upgrade_does_not_copy_a_volume_that_is_not_there(self):
        text = (INFRA / "upgrade.sh").read_text(encoding="utf-8")
        self.assertIn("GG_KEEP_VOLUMES=(miniodata portal-api-backups caddy-data)", text)
        self.assertIn("GG_EXTERNAL_DB_BACKUP_OK", text)
        self.assertIn("-f infra/docker-compose.external-db.yml", text)

    def test_refusals_come_before_the_first_docker_call(self):
        for name in ("restore-from-offsite.sh", "restore-golden.sh", "snapshot-golden.sh", "pitr-restore.sh"):
            text = (INFRA / name).read_text(encoding="utf-8")
            lines = text.splitlines()
            refuse = next(i for i, l in enumerate(lines) if l.startswith("gg_db_refuse_external") or l.strip().startswith("gg_db_refuse_external"))
            docker = [
                i for i, l in enumerate(lines)
                if re.search(r"(^|[^#\w-])(docker|dc|ggo_compose|ggo_psql)\s", l) and not l.lstrip().startswith("#") and i < refuse
            ]
            # Function bodies defined above the refusal are not calls; only
            # top-level statements matter, which all start in column 0.
            top = [i for i in docker if lines[i][:1] not in (" ", "\t", "}")]
            self.assertEqual(top, [], f"{name}: a docker call runs before the external-database refusal")

    def test_external_host_detection_reads_what_compose_reads(self):
        import subprocess, tempfile, os
        cases = [
            ("POSTGRES_HOST=db.example\n", True),
            ("  POSTGRES_HOST=db.example\n", True),
            ("export POSTGRES_HOST=db.example\n", True),
            ("POSTGRES_HOST=postgres\n", False),
            ("POSTGRES_PASSWORD=x\n", False),
        ]
        for text, want in cases:
            with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as f:
                f.write(text)
            try:
                env = {k: v for k, v in os.environ.items() if k != "POSTGRES_HOST"}
                rc = subprocess.run(
                    ["bash", "-c", f'. "{INFRA}/lib-db-mode.sh"; gg_db_external_in "{f.name}"'],
                    env=env,
                ).returncode
            finally:
                os.unlink(f.name)
            self.assertEqual(rc == 0, want, text)


class MultiGrantsCheckTests(unittest.TestCase):
    def test_deploy_and_doctor_run_the_isolation_grants_check_in_multi_mode(self):
        for name in ("deploy.sh", "doctor.sh"):
            text = (INFRA / name).read_text(encoding="utf-8")
            self.assertIn("multi-grants-check.sql", text, name)
            self.assertIn("gg_multi_roles", text, name)
        self.assertTrue((INFRA / "postgres" / "multi-grants-check.sql").is_file())

    def test_deploy_warns_when_the_grants_check_cannot_run_and_passes_names_as_arguments(self):
        text = (INFRA / "deploy.sh").read_text(encoding="utf-8")
        self.assertIn("could not check the grants", text)
        self.assertIn('-v "app=$1" -v "sys=$2"', text)
        self.assertNotIn("app=${GG_MULTI_ROLES", text)


if __name__ == "__main__":
    unittest.main()
