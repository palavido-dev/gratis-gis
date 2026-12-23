# Behind a WAF or load balancer, with your own certificate

GratisGIS works on its own, and it also works behind a web application
firewall (an Azure Application Gateway, an AWS or Google load balancer,
a corporate gateway). This page covers three things that come up in that
setup: telling GratisGIS how many proxies sit in front of it so it
still sees the person's address, using a certificate you supply instead
of Let's Encrypt, and what to allow through the firewall.

Everything here is off by default. An install that sets none of it
behaves as before.

## Who is who

```
browser -> your WAF or load balancer -> Caddy -> portal-web / portal-api
```

Caddy is the web server the install ships with. Your proxy sits in front
of it. Two settings tell the install about your proxy, and both must
describe the same proxy.

| Setting | Where | What it is |
| --- | --- | --- |
| `TRUSTED_PROXY_CIDRS` | `.env.prod`, read by Caddy | The addresses your proxy connects from, separated by spaces, for example `10.20.1.0/24`. For an Application Gateway, the address range of its subnet. |
| `TRUSTED_PROXY_HOPS` | `.env.prod`, read by portal-api | How many proxies sit in front of Caddy. One for a single gateway. |

Leave both unset when nothing sits in front of Caddy.

With them set, Caddy keeps the `X-Forwarded-For` header your proxy sent
and adds the proxy's own address. portal-api then reads the person's
address that many entries in from the right. Reading from the right
matters: anything a caller writes into the header themselves sits to the
left and is never believed, so a forged `X-Forwarded-For` does not buy a
fresh rate-limit budget.

Some proxies, including the Azure Application Gateway, write the client
as `203.0.113.7:51234`, with a port. portal-api removes ports when
`TRUSTED_PROXY_HOPS` is set, so limits and logs use the plain address.

If you set `TRUSTED_PROXY_CIDRS` but not `TRUSTED_PROXY_HOPS` (or the
other way round), the person's address comes out wrong, usually as your
proxy's address. Everyone then shares one rate-limit budget and audit
entries show the proxy. Set both.

Keycloak (the sign-in service) is handed a single address, the
person's, worked out by Caddy from the right of the chain, so its login
events and brute-force lockout see the person and not the proxy.

## Rate limits

Every route has a request limit per minute. Signed-in people are counted
one by one, so an office or a VPN that shares one public address does not
share one budget. People who are not signed in, and callers that present
a credential the server cannot match to a person, are counted by address,
as before. A token an ArcGIS client sends as `token=` or in
`X-Esri-Authorization` counts as that person too, so ArcGIS Pro users in
one office do not share a FeatureServer budget. The token endpoint
(`generateToken`) always counts by address, with its own tight limit,
whatever credential comes with the request.

To go back to counting every request by address, set
`RATE_LIMIT_PER_PERSON=false` in `.env.prod` and restart portal-api.

Counts are kept per portal-api process (the stack runs two).

## Your own certificate

By default Caddy gets certificates from Let's Encrypt. Behind a gateway
that terminates TLS, or where Let's Encrypt cannot reach the server, you
can supply your own.

1. Put the certificate (your certificate first, then the intermediates)
   and its key in `infra/caddy-certs/`, or in another folder named by
   `CADDY_CERT_DIR`. Name them as you like, for example `portal.pem` and
   `portal.key`.
2. Next to them, add a one-line file for each host that should use it:

   | File | Host |
   | --- | --- |
   | `portal.tls` | `PORTAL_DOMAIN` |
   | `auth.tls` | `AUTH_DOMAIN` |
   | `storage.tls` | `STORAGE_DOMAIN` |
   | `www.tls` | the `www.` name, if you use it |

   Each holds a single line, for example in `portal.tls`:

   ```
   tls /etc/caddy/certs/portal.pem /etc/caddy/certs/portal.key
   ```

   A wildcard or multi-name certificate can serve all three hosts: give
   each file the same two paths.
3. Restart Caddy: `docker compose -f infra/docker-compose.prod.yml up -d caddy`.

A host with no `.tls` file keeps its Let's Encrypt certificate. Caddy
logs a warning for each missing file at start, which is normal.

Renewing is your job for a supplied certificate: replace the files and
restart Caddy. Certificates and keys in `infra/caddy-certs/` are ignored
by git.

### A certificate from an internal certificate authority

The portal's own services reach the sign-in address
(`https://<AUTH_DOMAIN>`) through Caddy. When an internal authority
signed that certificate, they must trust it. Put the authority's
certificate in the same folder as `ca.pem` and set
`NODE_EXTRA_CA_CERTS=/etc/gratis-certs/ca.pem` in `.env.prod`. Browsers
and phones need to trust the authority as well, which is for your device
management to roll out. Public certificates need none of this.

### The gateway terminates TLS and talks to Caddy over HTTPS

A common layout: the gateway presents the public certificate to people,
then opens a second TLS connection to Caddy with an internal certificate.

- Use a supplied certificate on Caddy for the three names, as above.
  The gateway's backend setting should connect to Caddy on port 443 with
  the same host name the person used (pass the original host header on),
  because the portal builds sign-in and storage links from the host.
- If the internal certificate is from a private authority, upload its
  root to the gateway's backend settings so it can verify Caddy.
- Point the gateway's health probe at `/health` on the portal host. It
  returns 200 when the API is up.
- Add the gateway subnet to `TRUSTED_PROXY_CIDRS` and set
  `TRUSTED_PROXY_HOPS=1`.

## What to allow through the firewall

Firewall rule sets often block things the portal does on purpose. These
are the places to check first.

- **Request size.** Photos go through the portal host and are small, but
  large imports are sent in parts straight to the storage host
  (`STORAGE_DOMAIN`). Raise the body limit for that host, and for
  multipart uploads in general, to what you want people to import. A
  100 MB default stops big uploads without a clear error.
- **Feature queries.** FeatureServer routes
  (`/api/geoservices/rest/...`) carry long query strings and POST
  bodies with geometry and `where` clauses. Rules that look for SQL
  keywords will match normal queries. Add an exclusion for the
  `where`, `geometry` and `outFields` parameters on those routes.
- **Tiles and large files.** Map tiles, tile-layer files and
  point-cloud files are binary and read with `Range` headers (routes
  under `/api/` such as `tile-layer/...` and `point-cloud/...`). Exclude
  them from content inspection and do not buffer their responses.
- **Token endpoint.** `/api/geoservices/tokens/generateToken` receives a password. Do not log
  its body at the gateway, and exclude it from rules that inspect
  bodies.
- **Sign-in.** Allow the whole `AUTH_DOMAIN` host for `/realms/*` and
  `/resources/*`. Sign-in posts forms and follows redirects that some
  rule sets treat as open redirects.
- **Real-time.** Presence and live collaboration use WebSockets at
  `/api/realtime/ws` and `/api/realtime/drawings-ws`. The gateway must
  allow the upgrade and keep idle connections open for a few minutes.
- **Timeouts.** Reports, exports and map books can run for minutes.
  Raise the gateway's request timeout above its 30 second default for
  the portal host.

## Checking it works

From a machine outside, with the gateway in place:

1. Sign in, open a map, add a photo to a record and download a tile
   layer.
2. In the portal log (`docker compose logs portal-api`), find an audit or
   rate-limit entry and confirm the address is the person's, not the
   gateway's.
3. From two different networks, sign in as two people and confirm each
   gets their own request budget: hammer one account until it is
   refused (HTTP 429, with `Retry-After`) and check the other still
   works from the same office address.

The repository tests cover the address logic (a real Express app with a
stand-in proxy that writes `address:port`), the per-person limits, and
the Caddy settings. They have not been run against a live Application
Gateway.
