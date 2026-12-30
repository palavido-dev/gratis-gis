// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { CERT_EC_P256, CERT_RSA_1024, CERT_RSA_2048, CERT_RSA_2048_ENDED, CERT_RSA_2048_NEXT } from './saml-test-certs.js';
import {
  firstElementName,
  SAML_PRESET_ATTRIBUTES,
  assertSafeMetadataText,
  checkImportedSaml,
  assertIdentifyAttribute,
  SAML_ID_ATTRIBUTES,
  decodeMetadata,
  enforcedSamlSettings,
  nameIdFormatsOf,
  readCertificate,
  samlSafetyProblems,
} from './saml-metadata.js';

const PERSISTENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent';
const meta = (extra = '', formats = `<md:NameIDFormat>${PERSISTENT}</md:NameIDFormat>`) =>
  `<?xml version="1.0" encoding="UTF-8"?><md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example.org/saml"><md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">${formats}${extra}</md:IDPSSODescriptor></md:EntityDescriptor>`;
const enc = (s: string) => new TextEncoder().encode(s);

describe('decodeMetadata', () => {
  it('reads UTF-8, with or without a byte order mark', () => {
    expect(decodeMetadata(enc(meta()))).toContain('EntityDescriptor');
    expect(decodeMetadata(new Uint8Array([0xef, 0xbb, 0xbf, ...enc(meta())])).startsWith('<?xml')).toBe(true);
  });
  it('refuses UTF-16, an empty file, an oversize file and another declared encoding', () => {
    expect(() => decodeMetadata(new Uint8Array([0xff, 0xfe, 0x3c, 0x00]))).toThrow(BadRequestException);
    expect(() => decodeMetadata(new Uint8Array([0x3c, 0x00, 0x3f, 0x00]))).toThrow(BadRequestException);
    expect(() => decodeMetadata(new Uint8Array(0))).toThrow(BadRequestException);
    expect(() => decodeMetadata(new Uint8Array(1_000_001).fill(0x20))).toThrow(BadRequestException);
    expect(() => decodeMetadata(enc('<?xml version="1.0" encoding="ISO-8859-1"?><a/>'))).toThrow(BadRequestException);
    expect(() => decodeMetadata(new Uint8Array([0x3c, 0xff, 0xfe, 0x3e]))).toThrow(BadRequestException);
  });
});

describe('assertSafeMetadataText', () => {
  it('accepts one provider\'s descriptor', () => {
    expect(() => assertSafeMetadataText(meta())).not.toThrow();
  });
  it('refuses a document type or entity declaration', () => {
    expect(() => assertSafeMetadataText('<!DOCTYPE x [<!ENTITY a "b">]>' + meta())).toThrow(/document type/);
    expect(() => assertSafeMetadataText(meta().replace('<md:EntityDescriptor', '<!doctype x><md:EntityDescriptor'))).toThrow(
      BadRequestException,
    );
    expect(() => assertSafeMetadataText(meta('<!ENTITY a "b">'))).toThrow(BadRequestException);
  });
  it('refuses a federation file, a file with two providers, and one that is not metadata', () => {
    expect(() => assertSafeMetadataText('<md:EntitiesDescriptor xmlns:md="x">' + meta() + '</md:EntitiesDescriptor>')).toThrow(/federation/);
    expect(() => assertSafeMetadataText(meta('<md:IDPSSODescriptor/>'))).toThrow(/more than one/);
    expect(() => assertSafeMetadataText('<html></html>')).toThrow(/not SAML metadata/);
    expect(() => assertSafeMetadataText('<md:EntityDescriptor xmlns:md="x"></md:EntityDescriptor>')).toThrow(/identity provider/);
  });
  it('sees the root element past a prolog and comments', () => {
    expect(() => assertSafeMetadataText('<?xml version="1.0"?><!-- <md:EntitiesDescriptor> -->' + meta())).toThrow(/many providers/);
  });
  it('refuses a provider that offers no persistent id, and allows one that lists none', () => {
    const only = (f: string) => meta('', `<md:NameIDFormat>${f}</md:NameIDFormat>`);
    expect(() => assertSafeMetadataText(only('urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress'))).toThrow(/persistent/);
    expect(() => assertSafeMetadataText(only('urn:oasis:names:tc:SAML:2.0:nameid-format:transient'))).toThrow(/persistent/);
    expect(() => assertSafeMetadataText(meta('', ''))).not.toThrow();
    expect(
      nameIdFormatsOf(meta('', `<md:NameIDFormat>a</md:NameIDFormat><md:NameIDFormat>${PERSISTENT}</md:NameIDFormat>`)),
    ).toEqual(['a', PERSISTENT]);
  });
});

describe('checkImportedSaml', () => {
  const good = (cert = CERT_RSA_2048) => ({
    singleSignOnServiceUrl: 'https://idp.example.org/sso',
    idpEntityId: 'https://idp.example.org/saml',
    signingCertificate: cert,
  });
  it('reads certificate dates and sizes', () => {
    const info = readCertificate(CERT_RSA_2048)!;
    expect(info.keyBits).toBe(2048);
    expect(info.notAfter.getTime()).toBeGreaterThan(Date.now());
    expect(readCertificate(CERT_EC_P256)!.keyBits).toBe(256);
    expect(readCertificate('not a certificate')).toBeNull();
  });
  it('accepts RSA 2048 and an EC P-256 key, and several certificates', () => {
    expect(checkImportedSaml(good()).certificates).toHaveLength(1);
    expect(checkImportedSaml(good(CERT_EC_P256)).certificates).toHaveLength(1);
    expect(checkImportedSaml(good(`${CERT_RSA_2048},${CERT_EC_P256}`)).certificates).toHaveLength(2);
  });
  it('refuses a weak key, an unreadable certificate, none at all, and an expired one', () => {
    expect(() => checkImportedSaml(good(CERT_RSA_1024))).toThrow(/too weak/);
    expect(() => checkImportedSaml(good('AAAA'))).toThrow(/could not be read/);
    expect(() => checkImportedSaml(good(''))).toThrow(/no signing certificate/);
    const late = new Date(readCertificate(CERT_RSA_2048)!.notAfter.getTime() + 86_400_000);
    expect(() => checkImportedSaml(good(), late)).toThrow(/none of the signing certificates/i);
  });
  it('keeps the current certificate and the next one that a provider lists early, with its start date', () => {
    const out = checkImportedSaml(good(`${CERT_RSA_2048},${CERT_RSA_2048_NEXT}`));
    expect(out.certificates).toHaveLength(2);
    expect(out.keptB64).toEqual([CERT_RSA_2048, CERT_RSA_2048_NEXT]);
    expect(out.warnings.join(' ')).toMatch(/valid from 2099-01-01/);
  });
  it('leaves an ended certificate out, says so, and still accepts the current one', () => {
    const out = checkImportedSaml(good(`${CERT_RSA_2048_ENDED},${CERT_RSA_2048}`));
    expect(out.keptB64).toEqual([CERT_RSA_2048]);
    expect(out.warnings.join(' ')).toMatch(/ended on .* and was left out/);
  });
  it('refuses metadata whose only certificate starts later, and one with a weak key beside a good one', () => {
    expect(() => checkImportedSaml(good(CERT_RSA_2048_NEXT))).toThrow(/none of the signing certificates/i);
    expect(() => checkImportedSaml(good(`${CERT_RSA_2048},${CERT_RSA_1024}`))).toThrow(/too weak/);
  });
  it('warns, and does not refuse, within 7 days of the end', () => {
    const end = readCertificate(CERT_RSA_2048)!.notAfter.getTime();
    const out = checkImportedSaml(good(), new Date(end - 2 * 86_400_000));
    expect(out.warnings[0]).toMatch(/within 7 days/);
  });
  it('refuses metadata with no entity ID, no sign-on address, or an http sign-on address', () => {
    expect(() => checkImportedSaml({ ...good(), idpEntityId: '' })).toThrow(/entity ID/);
    expect(() => checkImportedSaml({ ...good(), singleSignOnServiceUrl: '' })).toThrow(/sign-on address/);
    expect(() => checkImportedSaml({ ...good(), singleSignOnServiceUrl: 'http://idp.example.org/sso' })).toThrow(/https/);
  });
});

describe('enforced settings and the safety read-back', () => {
  const stored = (preset: 'entra' | 'other' = 'other'): Record<string, string> => ({
    ...enforcedSamlSettings(preset, 'https://idp.example.org/saml'),
    signingCertificate: CERT_RSA_2048,
  });
  it('holds for what we enforce, and asks for signed assertions only from Entra', () => {
    expect(samlSafetyProblems(stored())).toEqual([]);
    expect(stored('entra').wantAssertionsSigned).toBe('true');
    expect(stored('other').wantAssertionsSigned).toBe('false');
  });
  it('names each way a stored method can be unsafe', () => {
    const bad = (patch: Record<string, string>) => samlSafetyProblems({ ...stored(), ...patch });
    expect(bad({ validateSignature: 'false' })).toEqual(['signature checking is off']);
    expect(bad({ signingCertificate: '' })).toEqual(['no signing certificate is stored']);
    expect(bad({ idpEntityId: '' })[0]).toMatch(/issuer is not checked/);
    expect(bad({ useMetadataDescriptorUrl: 'true' })[0]).toMatch(/fetch the metadata itself/);
    expect(bad({ metadataDescriptorUrl: 'https://x.example/m' })[0]).toMatch(/fetch the metadata itself/);
    expect(bad({ principalType: 'ATTRIBUTE' })[0]).toMatch(/NameID/);
    expect(bad({ principalType: '' })[0]).toMatch(/NameID/);
    expect(bad({ allowedClockSkew: '300' })[0]).toMatch(/clock/);
    expect(bad({ postBindingResponse: 'false' })[0]).toMatch(/POST/);
    expect(bad({ backchannelSupported: 'true' })[0]).toMatch(/back-channel/);
    expect(samlSafetyProblems({ ...stored('entra'), wantAssertionsSigned: 'false' }, undefined, 'entra')[0]).toMatch(/signed assertions/);
    expect(samlSafetyProblems({ ...stored('other'), wantAssertionsSigned: 'false' }, undefined, 'other')).toEqual([]);
    expect(bad({ nameIDPolicyFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress' })[0]).toMatch(/not persistent/);
    expect(bad({ forceAuthn: 'true' })[0]).toMatch(/password/);
    expect(samlSafetyProblems(stored(), 'https://other.example.org/saml')[0]).toMatch(/entity ID changed/);
  });
});

describe('presets', () => {
  it('name the account by the Entra sign-in name, and by email for the others', () => {
    expect(SAML_PRESET_ATTRIBUTES.entra.username).toMatch(/claims\/name$/);
    expect(SAML_PRESET_ATTRIBUTES.other.username).toBe('email');
  });
});

describe('firstElementName', () => {
  it('skips comments and processing instructions', () => {
    expect(firstElementName('<?xml version="1.0"?><!-- a <b> --><md:EntityDescriptor a="1">')).toBe('EntityDescriptor');
  });
  it('is fast on a file full of unclosed comment openers at the size limit', () => {
    const text = '<!--'.repeat(80_000) + '<x ';
    const t0 = Date.now();
    expect(firstElementName(text)).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(200);
  });
  it('is fast on many stray angle brackets', () => {
    const text = '<'.repeat(320_000);
    const t0 = Date.now();
    firstElementName(text);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('identifying people by an attribute', () => {
  const PAIRWISE = 'urn:oasis:names:tc:SAML:attribute:pairwise-id';
  it('offers stable attributes by name, never an email, and marks the one a university may give to someone else', () => {
    expect(SAML_ID_ATTRIBUTES.map((a) => a.key)).toEqual(['pairwise-id', 'subject-id', 'eduPersonUniqueId', 'eduPersonPrincipalName']);
    expect(SAML_ID_ATTRIBUTES.filter((a) => a.reusable).map((a) => a.key)).toEqual(['eduPersonPrincipalName']);
    for (const a of SAML_ID_ATTRIBUTES) expect(() => assertIdentifyAttribute(a.name)).not.toThrow();
  });
  it('refuses an email-like or malformed attribute name', () => {
    for (const bad of ['mail', 'email', 'emailAddress', 'urn:oid:0.9.2342.19200300.100.1.3', 'a b', '', 'x'.repeat(256)]) {
      expect(() => assertIdentifyAttribute(bad)).toThrow(BadRequestException);
    }
    expect(assertIdentifyAttribute('  customUserId ', true)).toBe('customUserId');
  });
  it('refuses attributes people can edit or that are shared, in every form, whatever the case', () => {
    for (const bad of [
      'displayName', 'DISPLAYNAME', 'givenName', 'sn', 'cn', 'title', 'department', 'telephoneNumber', 'nickname',
      'http://schemas.microsoft.com/identity/claims/displayname', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname',
      'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name',
      'urn:oid:2.16.840.1.113730.3.1.241', 'urn:oid:2.5.4.3', 'urn:oid:2.5.4.42', 'urn:oid:2.5.4.4', '2.5.4.20',
    ]) {
      expect(() => assertIdentifyAttribute(bad, true)).toThrow(BadRequestException);
    }
  });
  it('needs the admin to confirm any attribute outside the listed ones', () => {
    expect(() => assertIdentifyAttribute('customUserId')).toThrow(/Confirm/);
    expect(assertIdentifyAttribute('customUserId', true)).toBe('customUserId');
    expect(assertIdentifyAttribute('urn:oasis:names:tc:SAML:attribute:pairwise-id')).toBe('urn:oasis:names:tc:SAML:attribute:pairwise-id');
  });
  it('sets the attribute as the person identity, or the NameID when none is chosen', () => {
    expect(enforcedSamlSettings('other', 'https://idp', PAIRWISE)).toMatchObject({ principalType: 'ATTRIBUTE', principalAttribute: PAIRWISE });
    expect(enforcedSamlSettings('other', 'https://idp')).toMatchObject({ principalType: 'SUBJECT', principalAttribute: '' });
  });
  it('holds a stored method to the choice made when it was added', () => {
    const attr = { ...enforcedSamlSettings('other', 'https://idp', PAIRWISE), signingCertificate: CERT_RSA_2048 };
    expect(samlSafetyProblems(attr, 'https://idp', 'other', PAIRWISE)).toEqual([]);
    expect(samlSafetyProblems(attr, 'https://idp', 'other', null).join(' ')).toMatch(/NameID/);
    const nameId = { ...enforcedSamlSettings('other', 'https://idp'), signingCertificate: CERT_RSA_2048 };
    expect(samlSafetyProblems(nameId, 'https://idp', 'other', PAIRWISE).join(' ')).toMatch(/attribute chosen/);
    expect(samlSafetyProblems({ ...attr, principalAttribute: 'something-else' }, 'https://idp', 'other', PAIRWISE).join(' ')).toMatch(/attribute chosen/);
  });
});
