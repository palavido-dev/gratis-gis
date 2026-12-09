# Caddy with a DNS provider plugin, for the wildcard certificate that
# infra/Caddyfile.tenants asks for (the stock caddy image has none).
# Change the plugin to match your DNS host (see
# https://github.com/caddy-dns), and the provider name in the `tls`
# snippet of Caddyfile.tenants to match.
#
#   docker build -t gratis-gis-caddy:2.10-cloudflare infra/caddy-dns
#
# then set the caddy service's `image:` in docker-compose.prod.yml to
# that tag. Keep the version in step with the stock image's.
FROM caddy:2.10-builder AS build
RUN xcaddy build --with github.com/caddy-dns/cloudflare

FROM caddy:2.10-alpine
COPY --from=build /usr/bin/caddy /usr/bin/caddy
