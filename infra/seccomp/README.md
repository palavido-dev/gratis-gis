# Chromium seccomp profile

`chromium.json` is Docker's default seccomp profile (moby/profiles, `seccomp/default.json`)
plus one rule that allows `clone`, `clone3`, `unshare`, `setns` and `chroot` for every
container. Those are the calls Chrome's user-namespace sandbox needs. Docker's default only
allows them with `CAP_SYS_ADMIN`, which is why the print browsers carry that capability today.

With this profile the browsers can drop `cap_add: SYS_ADMIN`. Chrome then makes its sandbox
inside a user namespace instead of holding a real capability in the container.

## Trying it

It is opt-in until it has been run on the real hosts:

    docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.chromium-seccomp.yml \
      --env-file infra/.env.prod up -d chromium-1 chromium-2

Needs Docker Compose 2.24 or newer (the overlay uses `!reset`) and a host kernel that allows
unprivileged user namespaces. On Ubuntu 24.04 and newer the host may also block them with
AppArmor (`kernel.apparmor_restrict_unprivileged_userns`); if Chrome fails to start there,
that is the cause. Go back with the same command without the second `-f`.

Check: a report and a map book print, and `docker exec <chromium> grep CapEff /proc/1/status`
no longer shows `SYS_ADMIN` (bit 21, so the value is not `...200000` set).
