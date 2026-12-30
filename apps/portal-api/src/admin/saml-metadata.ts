// SPDX-License-Identifier: AGPL-3.0-or-later
import { X509Certificate, createHash } from 'node:crypto';

import { BadRequestException } from '@nestjs/common';

import { safeFetch } from '../common/net-guards.js';
import { allowedOidcHosts, assertPublicHttps } from './oidc-url.js';

/** The largest metadata file we read, after any decompression. Real files are a few KB. */
export const SAML_METADATA_MAX_BYTES = 1_000_000;
const FETCH_TIMEOUT_MS = 8_000;

/** The two providers' attribute names we know. Anything else is typed by hand later. */
export type SamlPreset = 'entra' | 'other';
export const SAML_PRESETS: readonly SamlPreset[] = ['entra', 'other'];

export interface SamlAttributeNames {
  /** What the account is named by when the provider sends it; the persistent id otherwise. */
  username: string;
  email: string;
  firstName: string;
  lastName: string;
}

/** What each preset calls a person's details. */
export const SAML_PRESET_ATTRIBUTES: Record<SamlPreset, SamlAttributeNames> = {
  entra: {
    // The sign-in name (UPN), which Entra always sends, even for a person with no mailbox.
    username: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name',
    email: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
    firstName: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname',
    lastName: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname',
  },
  other: { username: 'email', email: 'email', firstName: 'firstName', lastName: 'lastName' },
};

const PERSISTENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent';

/**
 * Turn the bytes of a metadata file into text. Only UTF-8 is accepted, with or without its byte order mark. A UTF-16
 * file, or one that declares another encoding, is refused: the checks below look at the text, and a byte search
 * would not see through another encoding.
 */
export function decodeMetadata(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) throw new BadRequestException('That metadata is empty.');
  if (bytes.byteLength > SAML_METADATA_MAX_BYTES) {
    throw new BadRequestException('That metadata is too large. A provider\'s metadata is a few kilobytes.');
  }
  const b0 = bytes[0];
  const b1 = bytes[1];
  if ((b0 === 0xff && b1 === 0xfe) || (b0 === 0xfe && b1 === 0xff) || b0 === 0 || b1 === 0) {
    throw new BadRequestException('That metadata is not UTF-8. Save it as UTF-8 and try again.');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new BadRequestException('That metadata is not valid UTF-8.');
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const declared = /^\s*<\?xml[^>]*\sencoding\s*=\s*["']([^"']+)["']/i.exec(text)?.[1];
  if (declared !== undefined && !/^utf-?8$/i.test(declared)) {
    throw new BadRequestException('That metadata declares an encoding other than UTF-8.');
  }
  return text;
}

/**
 * The name of the first element, skipping comments and processing instructions. Walks the text with indexOf, so
 * the time grows with the length of the file and a file full of unclosed openers cannot make it slow.
 */
export function firstElementName(text: string): string | undefined {
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) return undefined;
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end < 0) return undefined;
      i = end + 3;
    } else if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      if (end < 0) return undefined;
      i = end + 2;
    } else {
      const m = /^<\s*(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)[\s>/]/.exec(text.slice(lt, lt + 300));
      if (m) return m[1];
      i = lt + 1;
    }
  }
  return undefined;
}

/**
 * The checks that need to look at the file itself (the rest run on what Keycloak makes of it). Runs on decoded
 * text. No document type or entity declaration is allowed, which is what an entity-expansion trick needs. The file must be one
 * identity provider's descriptor, not a federation's list of thousands.
 */
export function assertSafeMetadataText(text: string): void {
  if (/<!DOCTYPE/i.test(text) || /<!ENTITY/i.test(text)) {
    throw new BadRequestException('That metadata contains a document type declaration, which is not allowed.');
  }
  const root = firstElementName(text);
  if (root === 'EntitiesDescriptor') {
    throw new BadRequestException(
      'That file lists many providers (a federation file). Use the metadata of your own provider, which describes one.',
    );
  }
  if (root !== 'EntityDescriptor') {
    throw new BadRequestException('That is not SAML metadata (no EntityDescriptor).');
  }
  if (/<\s*(?:[A-Za-z_][\w.-]*:)?EntitiesDescriptor[\s>]/.test(text)) {
    throw new BadRequestException('That file lists many providers. Use the metadata of your own provider.');
  }
  const idps = text.match(/<\s*(?:[A-Za-z_][\w.-]*:)?IDPSSODescriptor[\s>/]/g) ?? [];
  if (idps.length !== 1) {
    throw new BadRequestException(
      idps.length === 0
        ? 'That metadata does not describe an identity provider (no IDPSSODescriptor).'
        : 'That metadata describes more than one identity provider.',
    );
  }
  const formats = nameIdFormatsOf(text);
  if (formats.length > 0 && !formats.includes(PERSISTENT)) {
    throw new BadRequestException(
      'The provider does not offer persistent ids (NameID format persistent). Ask its administrator to send a persistent id for each person.',
    );
  }
}

/** The NameID formats the metadata lists, in order. */
export function nameIdFormatsOf(text: string): string[] {
  const out: string[] = [];
  const re = /<\s*(?:[A-Za-z_][\w.-]*:)?NameIDFormat\s*>\s*([^<\s]+)\s*</g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) out.push(m[1]!);
  return out;
}

/** Read metadata from an https address with the same guards as every other address we fetch for an admin. */
export async function fetchSamlMetadata(raw: string): Promise<string> {
  const url = await assertPublicHttps(raw);
  let res: Response;
  try {
    res = await safeFetch(
      url,
      { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/samlmetadata+xml, application/xml, text/xml' }, redirect: 'error' },
      { maxBytes: SAML_METADATA_MAX_BYTES, allowPrivateHosts: allowedOidcHosts() },
    );
  } catch {
    throw new BadRequestException('Could not reach that address.');
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new BadRequestException(`That address answered ${res.status}. Enter the address of the provider's metadata.`);
  }
  const type = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!/(xml|samlmetadata)/.test(type)) {
    await res.body?.cancel().catch(() => undefined);
    throw new BadRequestException('That address did not return an XML file. Download the metadata file and upload it instead.');
  }
  // Counted after any decompression: fetch hands us the decoded body.
  const reader = res.body?.getReader();
  if (!reader) throw new BadRequestException('That address returned nothing.');
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > SAML_METADATA_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new BadRequestException('That metadata is too large.');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return decodeMetadata(all);
}

export interface SamlCertInfo {
  fingerprint: string;
  notBefore: Date;
  notAfter: Date;
  keyBits: number | null;
  keyKind: 'rsa' | 'ec' | 'other';
}

/** The PEM-less base64 certificates in a `signingCertificate` value (several are comma separated). */
export function splitCertificates(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((c) => c.replace(/\s+/g, ''))
    .filter((c) => c !== '');
}

/** Dates, size and fingerprint of one certificate, or null when it cannot be read. */
export function readCertificate(b64: string): SamlCertInfo | null {
  try {
    const cert = new X509Certificate(Buffer.from(b64, 'base64'));
    const key = cert.publicKey;
    const details = key.asymmetricKeyDetails;
    const kind = key.asymmetricKeyType;
    let keyBits: number | null = null;
    if (kind === 'rsa') keyBits = details?.modulusLength ?? null;
    else if (kind === 'ec') {
      const curve = details?.namedCurve ?? '';
      keyBits = curve === 'prime256v1' || curve === 'P-256' ? 256 : curve === 'secp384r1' || curve === 'P-384' ? 384 : curve === 'secp521r1' || curve === 'P-521' ? 521 : null;
    }
    return { fingerprint: cert.fingerprint256, notBefore: new Date(cert.validFrom), notAfter: new Date(cert.validTo), keyBits, keyKind: kind === 'rsa' || kind === 'ec' ? kind : 'other' };
  } catch {
    return null;
  }
}

const DAY_MS = 86_400_000;

/** True when the certificate has started and has not ended. */
export function certValidNow(info: SamlCertInfo, now: Date = new Date()): boolean {
  return info.notBefore.getTime() <= now.getTime() && info.notAfter.getTime() >= now.getTime();
}

/**
 * Why a signing certificate cannot be trusted, in plain words, or null when it can: a weak key, or one that has ended.
 * One that starts later is fine (a provider may list its next certificate early); it is shown with its start date.
 */
export function certProblem(info: SamlCertInfo, now: Date = new Date()): string | null {
  if (info.keyBits === null || (info.keyKind === 'rsa' && info.keyBits < 2048) || (info.keyKind === 'ec' && info.keyBits < 256) || info.keyKind === 'other') {
    return 'A signing certificate in that metadata has a key that is too weak (RSA needs 2048 bits).';
  }
  if (info.notAfter.getTime() < now.getTime()) return 'A signing certificate in that metadata has expired.';
  return null;
}

export interface SamlCheckResult {
  /** The certificates kept: valid now, or starting later. Ended ones are left out. */
  certificates: SamlCertInfo[];
  /** The same certificates, as they were written in the metadata. */
  keptB64: string[];
  warnings: string[];
}

/**
 * Checks on what Keycloak read from the metadata. Refuses what would make the method unsafe or unusable; warnings
 * are returned for the admin to see. Does not look at SHA-1 certificate signatures (a self-signed certificate's own
 * signature is not what is trusted).
 */
export function checkImportedSaml(config: Record<string, string>, now: Date = new Date()): SamlCheckResult {
  if (!config.singleSignOnServiceUrl) throw new BadRequestException('That metadata has no sign-on address.');
  if (!/^https:\/\//i.test(config.singleSignOnServiceUrl)) {
    throw new BadRequestException('The provider\'s sign-on address must use https.');
  }
  if (!config.idpEntityId) throw new BadRequestException('That metadata has no entity ID.');
  const certs = splitCertificates(config.signingCertificate);
  if (certs.length === 0) throw new BadRequestException('That metadata has no signing certificate.');
  const infos: SamlCertInfo[] = [];
  const keptB64: string[] = [];
  const warnings: string[] = [];
  // Each certificate is judged on its own. A weak key refuses the metadata; an ended certificate is left out and said so;
  // one that starts later is kept and shown with its start date. At least one must be valid now.
  for (const b64 of certs) {
    const info = readCertificate(b64);
    if (info === null) throw new BadRequestException('A signing certificate in that metadata could not be read.');
    if (info.keyBits === null || (info.keyKind === 'rsa' && info.keyBits < 2048) || (info.keyKind === 'ec' && info.keyBits < 256) || info.keyKind === 'other') {
      throw new BadRequestException(certProblem(info, now) ?? 'A signing certificate in that metadata has a key that is too weak.');
    }
    if (info.notAfter.getTime() < now.getTime()) {
      warnings.push(`The signing certificate starting ${info.fingerprint.slice(0, 11)} ended on ${info.notAfter.toISOString().slice(0, 10)} and was left out.`);
      continue;
    }
    if (info.notBefore.getTime() > now.getTime()) {
      warnings.push(`The signing certificate starting ${info.fingerprint.slice(0, 11)} is valid from ${info.notBefore.toISOString().slice(0, 10)}.`);
    } else if (info.notAfter.getTime() - now.getTime() < 7 * DAY_MS) {
      warnings.push(`The signing certificate starting ${info.fingerprint.slice(0, 11)} ends within 7 days (${info.notAfter.toISOString().slice(0, 10)}).`);
    }
    infos.push(info);
    keptB64.push(b64);
  }
  if (!infos.some((c) => certValidNow(c, now))) {
    throw new BadRequestException('None of the signing certificates in that metadata is valid now. Ask the provider for current metadata.');
  }
  return { certificates: infos, keptB64, warnings };
}

/**
 * The settings every SAML method has, whatever the admin or the metadata says. Not editable. `wantAssertionsSigned`
 * depends on the provider: Microsoft Entra ID signs assertions, many universities sign only the response, and
 * Keycloak with validateSignature on accepts a valid signature on either.
 */
export function enforcedSamlSettings(preset: SamlPreset, idpEntityId: string, identifyAttribute: string | null = null): Record<string, string> {
  return {
    validateSignature: 'true',
    wantAssertionsSigned: preset === 'entra' ? 'true' : 'false',
    idpEntityId,
    useMetadataDescriptorUrl: 'false',
    allowedClockSkew: '60',
    postBindingResponse: 'true',
    forceAuthn: 'false',
    ...(identifyAttribute ? { principalType: 'ATTRIBUTE', principalAttribute: identifyAttribute } : { principalType: 'SUBJECT', principalAttribute: '' }),
    nameIDPolicyFormat: PERSISTENT,
    backchannelSupported: 'false',
  };
}

/**
 * What is wrong with a SAML method's stored settings, in plain words; empty when it is as we require. Used right
 * after saving (read back from Keycloak), and by the nightly drift check.
 */
export function samlSafetyProblems(config: Record<string, string>, expectedEntityId?: string, preset?: SamlPreset, identifyAttribute: string | null = null): string[] {
  const problems: string[] = [];
  const isTrue = (v: string | undefined) => String(v ?? '').toLowerCase() === 'true';
  if (!isTrue(config.validateSignature)) problems.push('signature checking is off');
  if (splitCertificates(config.signingCertificate).length === 0) problems.push('no signing certificate is stored');
  if (!config.idpEntityId) problems.push('the provider\'s entity ID is not set, so the issuer is not checked');
  else if (expectedEntityId !== undefined && config.idpEntityId !== expectedEntityId) problems.push('the provider\'s entity ID changed');
  if (isTrue(config.useMetadataDescriptorUrl) || (config.metadataDescriptorUrl ?? '') !== '') {
    problems.push('Keycloak is set to fetch the metadata itself');
  }
  // A missing value is a problem too: Keycloak would then use its own default, which is not what we require.
  if (identifyAttribute) {
    if (config.principalType !== 'ATTRIBUTE' || config.principalAttribute !== identifyAttribute) problems.push('people are not identified by the attribute chosen when the method was added');
  } else if (config.principalType !== 'SUBJECT') problems.push('the person is not identified by the NameID');
  if (config.nameIDPolicyFormat !== PERSISTENT) problems.push('the NameID format is not persistent');
  if (isTrue(config.forceAuthn)) problems.push('a password is asked for on every sign-in');
  if (config.allowedClockSkew !== '60') problems.push('the allowed clock difference is not 60 seconds');
  if (!isTrue(config.postBindingResponse)) problems.push('responses are not required to use the POST binding');
  if (isTrue(config.backchannelSupported)) problems.push('back-channel logout is on');
  if (preset === 'entra' && !isTrue(config.wantAssertionsSigned)) problems.push('signed assertions are not required');
  return problems;
}

export type SamlPinState = 'ok' | 'changed' | 'unsafe' | 'missing_method' | 'not_pinned';

export interface SamlPinReport {
  state: SamlPinState;
  /** In plain words, for the admin. Empty when all is well. */
  problems: string[];
}

/**
 * Where a SAML method stands against what the portal kept (the entity ID it was added with). `pin` is null when
 * the portal holds none; `method` is null when Keycloak has no such SAML method. The cases a restore produces are
 * reported, never passed over: a pin with no method (restored into a fresh Keycloak) and a method with no pin
 * (added before the pin existed, or restored from an older database).
 */
export function samlPinReport(
  pin: { entityId: string; preset: SamlPreset; identifyAttribute?: string | null } | null,
  method: { config: Record<string, string> } | null,
): SamlPinReport {
  if (method === null) {
    return pin === null
      ? { state: 'ok', problems: [] }
      : { state: 'missing_method', problems: ['This method is missing from the sign-in server. Add it again.'] };
  }
  if (pin === null) {
    return {
      state: 'not_pinned',
      problems: ['This method is not pinned yet. Open it and save to pin it.', ...samlSafetyProblems(method.config)],
    };
  }
  const problems = samlSafetyProblems(method.config, pin.entityId, pin.preset, pin.identifyAttribute ?? null);
  if (problems.length === 0) return { state: 'ok', problems };
  return { state: method.config.idpEntityId !== pin.entityId ? 'changed' : 'unsafe', problems };
}

/** What a person decides on when metadata is replaced: who the provider is, where people are sent, and which keys it signs with. */
export interface SamlFacts {
  entityId: string;
  signOnUrl: string;
  wantAuthnRequestsSigned: string;
  certificates: Array<{ fingerprint: string; notAfter: string; notBefore?: string }>;
}

/** The facts of a stored or imported SAML configuration. A certificate that cannot be read is left out. */
export function samlFactsOf(config: Record<string, string>, entityId?: string): SamlFacts {
  const certificates: SamlFacts['certificates'] = [];
  for (const b64 of splitCertificates(config.signingCertificate)) {
    const info = readCertificate(b64);
    if (info !== null) certificates.push({ fingerprint: info.fingerprint, notAfter: info.notAfter.toISOString(), notBefore: info.notBefore.toISOString() });
  }
  return {
    entityId: entityId ?? config.idpEntityId ?? '',
    signOnUrl: config.singleSignOnServiceUrl ?? '',
    wantAuthnRequestsSigned: String(config.wantAuthnRequestsSigned ?? '').toLowerCase() === 'true' ? 'true' : 'false',
    certificates,
  };
}

/**
 * A digest of exactly what the admin is shown before metadata is replaced: the entity ID, the sign-on address, the
 * signing certificate fingerprints (sorted) and whether requests are signed. The save sends it back, and the server
 * recomputes it from the metadata it holds then, so metadata that changed in between is refused.
 */
export function samlFactsDigest(f: SamlFacts): string {
  const fps = f.certificates.map((c) => c.fingerprint).sort();
  return createHash('sha256').update(JSON.stringify([f.entityId, f.signOnUrl, fps, f.wantAuthnRequestsSigned])).digest('hex');
}

/**
 * The attributes a provider commonly sends to name a person for good, offered by plain name. Email is never offered:
 * an address can be given to someone else. `reusable` marks the ones a university may hand to a different person later.
 */
export const SAML_ID_ATTRIBUTES = [
  { key: 'pairwise-id', name: 'urn:oasis:names:tc:SAML:attribute:pairwise-id', reusable: false },
  { key: 'subject-id', name: 'urn:oasis:names:tc:SAML:attribute:subject-id', reusable: false },
  { key: 'eduPersonUniqueId', name: 'urn:oid:1.3.6.1.4.1.5923.1.1.1.13', reusable: false },
  { key: 'eduPersonPrincipalName', name: 'urn:oid:1.3.6.1.4.1.5923.1.1.1.6', reusable: true },
] as const;

/** Short names (the last part of a URI, lower case) of attributes people can edit or that are not unique to one person. */
const EDITABLE_ATTRIBUTES = new Set([
  'displayname', 'cn', 'commonname', 'givenname', 'sn', 'surname', 'name', 'nickname', 'title', 'department',
  'telephonenumber', 'mobile', 'ou', 'organizationalunit', 'description', 'street', 'l', 'locality', 'st', 'postalcode',
]);
/** The same attributes by OID (LDAP / X.500 numbers), plus the address OID. */
const EDITABLE_OIDS = new Set([
  '2.16.840.1.113730.3.1.241', '2.5.4.3', '2.5.4.42', '2.5.4.4', '2.5.4.12', '2.5.4.20', '2.5.4.11', '2.5.4.13', '2.5.4.9', '2.5.4.7', '2.5.4.8', '2.5.4.17',
  '0.9.2342.19200300.100.1.3', '0.9.2342.19200300.100.1.41', '2.16.840.1.113730.3.1.2',
]);

/**
 * An attribute name an admin typed (or picked) to identify people by, or a BadRequestException saying what to change.
 * The value of this attribute alone decides who signs in, so a name outside the listed ones needs the admin's explicit
 * confirmation that people cannot change it and it is never given to someone else.
 */
export function assertIdentifyAttribute(value: string, confirmed = false): string {
  const name = value.trim();
  if (name === '' || name.length > 255 || /\s/.test(name) || [...name].some((c) => c.charCodeAt(0) < 32)) {
    throw new BadRequestException('Enter the attribute name exactly as the provider sends it (its full name, not the friendly name), with no spaces.');
  }
  // An address is not a person: it can be changed, shared or given to someone else later.
  if (/mail/i.test(name) || name === 'urn:oid:0.9.2342.19200300.100.1.3') {
    throw new BadRequestException('An email address cannot identify people, because it can be given to someone else later. Pick an attribute that is never reused.');
  }
  const lower = name.toLowerCase();
  const short = lower.split(/[/:#]/).pop() ?? lower;
  const oid = lower.startsWith('urn:oid:') ? lower.slice('urn:oid:'.length) : /^[0-9.]+$/.test(lower) ? lower : null;
  if (EDITABLE_ATTRIBUTES.has(short) || (oid !== null && EDITABLE_OIDS.has(oid))) {
    throw new BadRequestException('That attribute can be changed by the person or is shared by several people, so anyone could sign in as someone else. Pick one that is unique to one person and that people cannot change.');
  }
  if (!SAML_ID_ATTRIBUTES.some((a) => a.name === name) && !confirmed) {
    throw new BadRequestException('Confirm that this value is unique to one person, never given to someone else, and cannot be changed by people themselves.');
  }
  return name;
}
