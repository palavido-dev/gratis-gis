// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Admin > Sign-in against a REAL Keycloak, as the portal's own Keycloak
// account (portal-api-admin) with exactly the roles an install gives it.
// Skips unless KC_LIVE_URL is set. Run by infra/portal-account.kc.test.sh,
// which starts Keycloak, imports the install template and runs this twice:
//
//   KC_LIVE_PHASE=before  an install that has not had the upgrade step. Saving
//                         a group mapping and turning the requirement on must
//                         fail with a plain message that names deploy.sh, not
//                         with a bare 403.
//   KC_LIVE_PHASE=after   the same install after infra/keycloak/reconcile-sign-in.py.
//                         Both work, and turning off puts the first-login flow back.
//
// The portal account has no manage-clients role on purpose. A mock cannot show
// what that account may do; this can.
import { ConflictException } from '@nestjs/common';

import type { LeaderElectionService } from '../cron/leader-election.service.js';
import type { SystemSettingsService } from '../notifications/system-settings.service.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';

const LIVE = process.env.KC_LIVE_URL;
const PHASE = process.env.KC_LIVE_PHASE ?? 'after';
const d = LIVE ? describe : describe.skip;

jest.setTimeout(120_000);

d(`Admin > Sign-in as the portal's own Keycloak account (${PHASE})`, () => {
  let svc: KeycloakAdminService;

  beforeAll(() => {
    process.env.KEYCLOAK_INTERNAL_URL = LIVE!;
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = process.env.KC_LIVE_ADMIN_SECRET ?? 'live-admin-secret';
    svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
  });

  if (PHASE === 'before') {
    it('says plainly that the claim is missing, and names the command, when it cannot add it', async () => {
      await expect(svc.ensureGroupClaim('corp', 'groups')).rejects.toThrow(/deploy\.sh/);
      await expect(svc.ensureAliasClaim()).rejects.toBeInstanceOf(ConflictException);
    });

    it('refuses to turn the requirement on while the account page is still on, and names the command', async () => {
      await expect(svc.setAccountLinking('corp')).rejects.toThrow(/deploy\.sh/);
    });
  } else {
    it('saves a group mapping: the claims are already there, so it only reads them', async () => {
      await svc.ensureGroupClaim('corp', 'groups');
      await svc.ensureAliasClaim();
    });

    it('turns the requirement on and off', async () => {
      await svc.setAccountLinking('corp');
      const on = await svc.listIdentityProviders();
      expect(on.find((p) => p.alias === 'corp')).toBeDefined();
      await svc.releaseAccountLinking();
      // Safe to repeat.
      await svc.releaseAccountLinking();
      await svc.setAccountLinking('corp');
      await svc.releaseAccountLinking();
    });
  }
});
