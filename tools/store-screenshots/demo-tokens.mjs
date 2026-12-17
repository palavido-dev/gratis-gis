#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Signs in to a portal the way the field apps do (authorization code with PKCE, client "field-app")
// but without a browser, and prints the resulting tokens as JSON to the file given with --out.
// The store screenshot workflow uses it so the Android test can start already signed in.
//
// The user name and password come from the environment (GG_DEMO_USER, GG_DEMO_PASSWORD), never from
// the command line or the repository. Nothing secret is printed.
//
//   GG_DEMO_USER=... GG_DEMO_PASSWORD=... node demo-tokens.mjs --portal https://demo.gratisgis.org --out tokens.json
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const portal = arg('portal', 'https://demo.gratisgis.org').replace(/\/+$/, '');
const out = arg('out');
const user = process.env.GG_DEMO_USER;
const password = process.env.GG_DEMO_PASSWORD;
if (!out || !user || !password) {
  console.error('Usage: GG_DEMO_USER=... GG_DEMO_PASSWORD=... node demo-tokens.mjs --portal <url> --out <file>');
  process.exit(2);
}

// The password only ever goes to the GratisGIS demo's own hosts, whatever is passed in.
function assertAllowed(urlText, what) {
  const u = new URL(urlText);
  if (u.protocol !== 'https:' || !(u.hostname === 'gratisgis.org' || u.hostname.endsWith('.gratisgis.org'))) {
    throw new Error(`Refusing to sign in: ${what} is not an https address on gratisgis.org`);
  }
}
assertAllowed(portal, 'the portal');

const CLIENT_ID = 'field-app';
const REDIRECT = 'gratisgis://auth-callback';
const SCOPES = 'openid offline_access';

const b64url = (buf) => buf.toString('base64url');
const verifier = b64url(randomBytes(48));
const challenge = b64url(createHash('sha256').update(verifier).digest());
const state = b64url(randomBytes(16));

// A tiny cookie jar: Keycloak ties the login form to cookies set by the first request.
const jar = new Map();
function remember(res) {
  for (const line of res.headers.getSetCookie?.() ?? []) {
    const [pair] = line.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

async function call(url, init = {}) {
  const res = await fetch(url, { redirect: 'manual', ...init, headers: { cookie: cookieHeader(), ...(init.headers ?? {}) } });
  remember(res);
  return res;
}

const decodeEntities = (s) => s.replace(/&amp;/g, '&').replace(/&#x3D;/g, '=').replace(/&#61;/g, '=').replace(/&quot;/g, '"');

const info = await (await fetch(`${portal}/api/portal-info`)).json();
const issuer = String(info?.auth?.issuer ?? '').replace(/\/+$/, '');
if (!issuer) throw new Error('portal-info has no auth.issuer');
assertAllowed(issuer, 'the sign-in server');
const oidc = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json();
assertAllowed(oidc.authorization_endpoint, 'the authorization endpoint');
assertAllowed(oidc.token_endpoint, 'the token endpoint');

const authUrl = new URL(oidc.authorization_endpoint);
authUrl.search = new URLSearchParams({
  response_type: 'code',
  client_id: CLIENT_ID,
  redirect_uri: REDIRECT,
  scope: SCOPES,
  state,
  code_challenge: challenge,
  code_challenge_method: 'S256',
}).toString();

// Follow redirects by hand until the login form (a 200 page) shows up.
let res = await call(authUrl);
for (let hops = 0; res.status >= 300 && res.status < 400 && hops < 8; hops++) {
  const next = res.headers.get('location');
  if (!next || next.startsWith('gratisgis://')) break;
  res = await call(new URL(next, authUrl));
}
if (res.status !== 200) throw new Error(`The sign-in page did not load (HTTP ${res.status})`);
const html = await res.text();
const form = html.match(/<form[^>]*id="kc-form-login"[^>]*>/i) ?? html.match(/<form[^>]*action="[^"]*login-actions\/authenticate[^"]*"[^>]*>/i);
const action = form?.[0].match(/action="([^"]+)"/i)?.[1];
if (!action) throw new Error('Could not find the sign-in form on the login page');

assertAllowed(new URL(decodeEntities(action), authUrl).href, 'the login form address');
const body = new URLSearchParams({ username: user, password, credentialId: '' });
res = await call(new URL(decodeEntities(action), authUrl), {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body,
});
let location = res.headers.get('location');
for (let hops = 0; location && !location.startsWith(REDIRECT) && hops < 8; hops++) {
  res = await call(new URL(location, authUrl));
  location = res.headers.get('location');
}
if (!location || !location.startsWith(REDIRECT)) {
  throw new Error(`Sign-in did not end at the app's redirect (HTTP ${res.status}). Wrong password, a required action on the account, or a changed login page.`);
}
const back = new URL(location);
if (back.searchParams.get('state') !== state) throw new Error('The sign-in came back with a different state');
const code = back.searchParams.get('code');
if (!code) throw new Error('The sign-in came back without a code');

const tokenRes = await fetch(oidc.token_endpoint, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    code,
    code_verifier: verifier,
  }),
});
if (!tokenRes.ok) throw new Error(`The token request failed (HTTP ${tokenRes.status})`);
const t = await tokenRes.json();

// Same field names as TokenSet in the Android app.
writeFileSync(
  out,
  JSON.stringify({
    accessToken: t.access_token,
    refreshToken: t.refresh_token ?? null,
    idToken: t.id_token ?? null,
    expiresAtMs: Date.now() + (t.expires_in ?? 300) * 1000,
    scope: t.scope ?? SCOPES,
  }),
  { mode: 0o600 },
);
console.log(`Signed in to ${portal}; tokens written to ${out}`);
