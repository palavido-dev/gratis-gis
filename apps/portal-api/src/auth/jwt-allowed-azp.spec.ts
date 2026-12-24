// SPDX-License-Identifier: AGPL-3.0-or-later
import { UnauthorizedException } from '@nestjs/common';

import {
  DEFAULT_JWT_ALLOWED_AZP,
  addinAzpWarning,
  arcgisProAddinEnabled,
  assertAllowedAzp,
  parseJwtAllowedAzp,
} from './jwt-allowed-azp.js';

describe('jwt-allowed-azp', () => {
  it('defaults to the known portal fronts', () => {
    expect([...parseJwtAllowedAzp(undefined)].sort()).toEqual(
      [...DEFAULT_JWT_ALLOWED_AZP].sort(),
    );
    expect([...parseJwtAllowedAzp('')].sort()).toEqual(
      [...DEFAULT_JWT_ALLOWED_AZP].sort(),
    );
  });

  it('parses a comma-separated override', () => {
    expect(parseJwtAllowedAzp(' portal-web , custom-client ')).toEqual(
      new Set(['portal-web', 'custom-client']),
    );
  });

  it('accepts an allowlisted azp', () => {
    expect(() => assertAllowedAzp('portal-web')).not.toThrow();
    expect(() => assertAllowedAzp('field-app')).not.toThrow();
    expect(() => assertAllowedAzp('qgis-plugin')).not.toThrow();
  });

  it('allows the ArcGIS Pro add-in client only when switched on', () => {
    expect(parseJwtAllowedAzp(undefined, false).has('arcgis-pro-addin')).toBe(false);
    expect(parseJwtAllowedAzp(undefined, true).has('arcgis-pro-addin')).toBe(true);
    expect(parseJwtAllowedAzp(' ', true).has('arcgis-pro-addin')).toBe(true);
    expect(parseJwtAllowedAzp('portal-web', true).has('arcgis-pro-addin')).toBe(false);
    expect(arcgisProAddinEnabled(undefined)).toBe(false);
    expect(arcgisProAddinEnabled('')).toBe(false);
    expect(arcgisProAddinEnabled('0')).toBe(false);
    expect(arcgisProAddinEnabled('1')).toBe(true);
    expect(arcgisProAddinEnabled(' TRUE ')).toBe(true);
  });

  it('words the refusal so the ArcGIS Pro add-in can recognise it', () => {
    // The add-in tells "this portal is not set up for the add-in" from a plain bad token
    // by the text "allowed client" in the 401 answer. Change that text and the add-in's
    // sign-in help silently stops showing (clients/arcgis-pro, PortalClient.SendAsync).
    expect(() => assertAllowedAzp('portal-api-admin')).toThrow(/allowed client/);
  });

  it('rejects missing or unknown azp', () => {
    expect(() => assertAllowedAzp(undefined)).toThrow(UnauthorizedException);
    expect(() => assertAllowedAzp('')).toThrow(UnauthorizedException);
    expect(() => assertAllowedAzp('portal-api-admin')).toThrow(
      UnauthorizedException,
    );
    expect(() =>
      assertAllowedAzp('portal-web', new Set(['field-app'])),
    ).toThrow(UnauthorizedException);
  });

  it('warns when the add-in is on but an explicit list leaves it out', () => {
    expect(addinAzpWarning('portal-web,field-app', true)).toContain('arcgis-pro-addin');
  });

  it('does not warn when the flag is off, the list is empty, or it names the add-in', () => {
    expect(addinAzpWarning('portal-web', false)).toBeNull();
    expect(addinAzpWarning('', true)).toBeNull();
    expect(addinAzpWarning(undefined, true)).toBeNull();
    expect(addinAzpWarning('portal-web, arcgis-pro-addin', true)).toBeNull();
  });
});
