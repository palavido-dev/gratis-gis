# Print browsers without SYS_ADMIN

The print browsers (chromium-1, chromium-2) carry the `SYS_ADMIN` capability in
`docker-compose.prod.yml`. They do not need it: the browserless image starts Chrome with
`--no-sandbox` for every session, so Chrome's own sandbox, the only thing that wanted the
capability, is off in our print path. The browser process also runs as an unprivileged user,
so it holds no effective capabilities either way (`CapEff` is zero with or without it).

`docker-compose.chromium-no-sysadmin.yml` removes the capability.

## Trying it

It is opt-in until it has been run on the real hosts:

    docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.chromium-no-sysadmin.yml \
      --env-file infra/.env.prod up -d chromium-1 chromium-2

Needs Docker Compose 2.24 or newer (the overlay uses `!reset`). Check that a report, a print
template and a map book still print. Go back with the same command without the second `-f`.

## If the Chrome sandbox is ever turned on

That would need the sandbox's user-namespace calls (`clone`, `unshare`, `setns`) to be
allowed. Docker's default seccomp profile only allows them with `SYS_ADMIN`, so a custom
profile would be needed at that point (a throwaway-container test on Docker Desktop showed
the default profile without `SYS_ADMIN` aborts with "No usable sandbox!"). Hosts with
AppArmor limits on user namespaces may differ.
