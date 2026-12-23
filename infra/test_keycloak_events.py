# SPDX-License-Identifier: AGPL-3.0-or-later
"""Sign-in and admin events are configured the same way everywhere.

infra/keycloak/events-config.json is the reference. The dev realm, the
production realm template and the NAS first-boot realm must carry the
same values (the NAS retention days are the only part an operator sets).
"""

from __future__ import annotations

import importlib.util
import json
import unittest
from pathlib import Path

INFRA = Path(__file__).resolve().parent
KEYS = (
    "eventsEnabled",
    "eventsListeners",
    "enabledEventTypes",
    "adminEventsEnabled",
    "adminEventsDetailsEnabled",
)


def load_nas_init():
    spec = importlib.util.spec_from_file_location("nas_init", INFRA / "nas-init.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class KeycloakEventsTest(unittest.TestCase):
    def setUp(self):
        self.ref = json.loads((INFRA / "keycloak" / "events-config.json").read_text())

    def test_reference_logs_failed_sign_ins_and_admin_events(self):
        self.assertTrue(self.ref["eventsEnabled"])
        self.assertTrue(self.ref["adminEventsEnabled"])
        self.assertIn("jboss-logging", self.ref["eventsListeners"])
        for needed in ("LOGIN", "LOGIN_ERROR", "LOGOUT", "UPDATE_TOTP", "CUSTOM_REQUIRED_ACTION"):
            self.assertIn(needed, self.ref["enabledEventTypes"])

    def test_admin_event_details_stay_off(self):
        # Details carry the changed object, which can include secrets.
        self.assertFalse(self.ref["adminEventsDetailsEnabled"])

    def test_dev_and_prod_realms_match_the_reference(self):
        for name in ("realm-gratis-gis.json", "realm-gratis-gis.prod.json.tmpl"):
            realm = json.loads((INFRA / "keycloak" / name).read_text())
            for key in KEYS:
                self.assertEqual(realm[key], self.ref[key], f"{name}: {key}")
            self.assertEqual(realm["eventsExpiration"], self.ref["eventsExpiration"], name)

    def test_nas_realm_matches_the_reference(self):
        nas = load_nas_init()
        cfg = nas.keycloak_events_config()
        for key in KEYS:
            self.assertEqual(cfg[key], self.ref[key], key)
        self.assertEqual(cfg["eventsExpiration"], self.ref["eventsExpiration"])

    def test_nas_retention_is_bounded(self):
        nas = load_nas_init()
        self.assertEqual(nas.keycloak_events_days({}), 90)
        self.assertEqual(nas.keycloak_events_days({"KEYCLOAK_EVENTS_RETENTION_DAYS": "30"}), 30)
        self.assertEqual(nas.keycloak_events_days({"KEYCLOAK_EVENTS_RETENTION_DAYS": "x"}), 90)
        self.assertEqual(nas.keycloak_events_days({"KEYCLOAK_EVENTS_RETENTION_DAYS": "0"}), 1)
        self.assertEqual(nas.keycloak_events_days({"KEYCLOAK_EVENTS_RETENTION_DAYS": "99999"}), 3650)


if __name__ == "__main__":
    unittest.main()
