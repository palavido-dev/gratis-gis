# Security Policy

GratisGIS is an open-source, self-hosted GIS portal. We take security
seriously and want to work with the community to keep the project safe
for everyone who runs it.

## Reporting a vulnerability

Please report suspected security issues privately, by email, to:

    matthew@gratisgis.org

If your finding involves data that should not be sent in cleartext
(credentials, exploit proofs, screenshots of private data), say so in
your first email and we will set up an encrypted channel before you
share details.

Please do not file a public GitHub issue, post to Reddit or Twitter, or
mention the issue in a community Discord/forum before we have had a
chance to look at it. See "Coordinated disclosure" below.

## What to include

A useful report typically has:

1. A short description of the issue and the impact you observed.
2. The affected component (e.g. `portal-api`, `portal-web`, the
   Keycloak realm, the Docker stack).
3. A reproducer: URL, request, payload, or steps. A `curl` command or
   a small script is ideal.
4. Versions involved (the public preview at demo.gratisgis.org is on the
   latest `main`; if you tested a self-hosted install, the commit
   hash helps).
5. Any suggested mitigation if you have one.

## Our response timeline

- We will acknowledge your report within 72 hours.
- Within 14 days we will give you a status update: either a fix has
  shipped, a fix is in progress with an ETA, or we have decided not
  to act (and why).
- Once a fix is public, we will credit you in the hall of fame below
  unless you ask to stay anonymous.

### Target times for a fix

Once we have confirmed a report, we aim to ship a fix (or, where a fix
needs longer, a written workaround) within these times, counted from
confirmation. We rate severity with CVSS v3.1 and adjust for how
GratisGIS is usually deployed.

| Severity | What it looks like | Target |
| --- | --- | --- |
| Critical | Anyone on the network, with no sign-in, can read or change data, or take over the server or an admin account. Or a flaw that is already being used against installs. | 7 days |
| High | A signed-in person can read or change data they should not reach (another organization's data, for example), or reach an administrator's powers. | 30 days |
| Medium | Harm that needs unusual conditions, an administrator's help, or a mistake in how the install was set up. | 90 days |
| Low | Hardening gaps and weaknesses with little practical impact. | Next regular release, or sooner |

These are targets, not guarantees. A fix goes out as a patch release,
and the release notes say that it is a security fix once details are
safe to publish. If we expect to miss a target we will tell the reporter
before it passes and say why. For Critical issues we will also give
operators a workaround as early as we have one.

GratisGIS is currently maintained by a single developer; we will not
always be able to ship a fix as fast as a larger project would. We
will be honest about the timeline.

## Dependency overrides

The root `package.json` carries a `pnpm.overrides` block that pins
transitive dependencies past known advisories. These pins are
reviewed when a new advisory lands (Dependabot + the security
workflow flag them) and on a monthly pass; an override is removed
once every dependent in the tree requires a fixed version on its
own.

Not every entry in that block is an advisory pin. The `@deck.gl/*`
and `@luma.gl/*` entries are compatibility pins that hold one
version across a stack whose packages refuse to interoperate across
minors, and the monthly pass should leave them in place; the reason
and the removal condition are in `patches/README.md`. A compatibility
pin can still go stale against an advisory, so treat it like any
other floor when a scanner flags one of those packages.

## Scope

In scope:

- The hosted public preview at `gratisgis.org` and its subdomains.
- The `portal-api` (NestJS backend) source in this repository.
- The `portal-web` (Next.js frontend) source in this repository.
- The Docker stack under `infra/` as published (Postgres + PostGIS,
  Keycloak, MinIO, `pg_tileserv`).
- Misconfigurations in the documented self-hosted deployment that
  would expose data or escalate privileges.

Out of scope:

- Third-party services we depend on but do not operate. If the
  vulnerability is in Keycloak, MinIO, PostgreSQL, or pg_tileserv
  itself, please report it upstream to those projects; if it is a
  misconfiguration in how we ship them, that is in scope.
- The ArcGIS Online mirror endpoints exposed via the
  `arcgis_service` item type. These point at Esri-operated services
  we do not control.
- Demo accounts (any user matching `tester-*`). They reset nightly,
  carry no real data, and are intentionally low-privilege test
  fixtures. Findings against them are not eligible for credit unless
  they reveal a portal-wide issue.
- Social engineering, physical attacks, denial-of-service via raw
  traffic volume (we are a small project on modest hardware; DoS
  resilience is not a goal for the public preview).
- Reports generated solely by automated scanners with no manual
  validation. We are happy to look at scanner output if you can
  point at a specific finding and explain why it matters in our
  context.

Admin-only by design:

- The SMTP host on **Admin -> Notifications** can name any host,
  internal ones included, and Save and **Send test** connect to it
  from the API container. Only operator-organization admins can use
  them. See "Who can reach what through the SMTP settings" in
  `docs/SETUP.md`. A way for anyone else to reach that page or those
  routes is in scope.

## Safe harbor

We want good-faith security research and will not pursue legal action
against researchers who:

- Make a good-faith effort to avoid privacy violations, data
  destruction, and service disruption.
- Only access data that is necessary to demonstrate the
  vulnerability, and do not exfiltrate, retain, or share it.
- Give us reasonable time to respond before public disclosure (see
  below).
- Do not engage in extortion or demand payment as a condition of
  disclosure.

If you are not sure whether something falls inside safe harbor,
email and ask. We would rather have the conversation than have you
sit on a finding.

## Coordinated disclosure

We ask that you do not publish details (including on Reddit, Twitter,
Mastodon, Bluesky, personal blogs, or conference talks) until either:

- A fix has shipped, or
- 90 days have passed since your initial report, whichever comes
  first.

If the issue is being actively exploited and we are slow to
respond, please tell us; we will work with you on a faster
disclosure window.

## Hall of fame

Thank you to the researchers who have responsibly disclosed issues
in GratisGIS:

- Anonymous reporter on Reddit, 2026-05-17. Flagged that the
  Keycloak master realm administrative console was reachable on the
  public edge. Fixed by locking down the master realm at the Caddy
  reverse proxy.
