Certificates you supply instead of Let's Encrypt go in this folder (or in the
folder named by `CADDY_CERT_DIR` in `.env.prod`). Leave it empty to keep the
automatic certificates.

For each host, add a file with one line that names the certificate and key as
Caddy sees them under `/etc/caddy/certs`:

    portal.tls    tls /etc/caddy/certs/portal.pem /etc/caddy/certs/portal.key
    auth.tls      tls /etc/caddy/certs/auth.pem /etc/caddy/certs/auth.key
    storage.tls   tls /etc/caddy/certs/storage.pem /etc/caddy/certs/storage.key
    www.tls       (only if you use the www name)

Put the certificate file in full-chain order (yours first, then the
intermediates). The steps, the internal-CA case and the WAF notes are in
`docs/operations/behind-a-waf.md`.

Certificates and keys are never committed: `.gitignore` here ignores all but
this file.
