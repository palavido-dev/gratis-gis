# What has not been tested

Gathered from the other records so nothing has to be found in the small print.
"Not tested" means no record exists of it being run, on any version. It does not
mean it is known to fail.

## Azure

- Restoring after losing the whole VM or its data disk with the fixes made after
  the first run ([azure-tests.md](azure-tests.md), A4). The first run needed
  hand workarounds; a repeat has not been done.
- Connecting through Azure Bastion.
- Alert email delivery (the alert rules exist; no mail was confirmed to arrive).
- The log volume and cost over a full day and week. Figures in the guide are
  estimates.
- The optional settings in [../cloud/azure-hardening.md](../cloud/azure-hardening.md):
  a hardened image, a private registry, platform patching, a route table, Defender
  and its effect on database speed, deny by default outbound rules.
- An application gateway, Front Door or any web application firewall in front of
  the portal.
- Immutable (locked) storage for the database backup, and locking the file copy's
  retention policy or the vault.
- Soft delete recovery of a deleted backup file, and the lifecycle rule over its
  full period.
- The metadata guard moving its exception when the database container comes back on
  a different address, and after a restart of Docker.
- Starting a brand new install on a managed database in one uninterrupted
  sequence from the first deploy.
- A managed server with high availability, failover, geo-redundant backup, more
  than 48 simultaneous users, or a database larger than about 100 MB.
- Printing, reports and map books with the release's own Chromium image on the Azure
  install. The Azure record of the print and map book runs does not say which Chromium
  image printed (the runs came after PR 2085, on builds that already include the image
  change), so treat that image as untested on Azure. It printed on the demo.
- The template and the application builds after the dates in the Azure records
  (see [azure-tests.md](azure-tests.md) for which version each ran on). Later
  changes are covered only by [automated-checks.md](automated-checks.md).

## Sign-in

- The provider account check (which cuts off a person disabled in Entra within
  minutes) with a real Entra account. It is off by default and should stay off
  until this is done.
- The rebuilt Admin > Sign-in pages, the group role rules and the emergency admin
  rules with a real Entra account. The real Entra test ran on an earlier build.
- The phone apps, the QGIS plugin and the ArcGIS Pro add-in signing in through Entra.
- A new sign-in length applied to an existing phone or plugin sign-in (check 26 of
  the first Azure run). It was never run.
- The phone apps and plugins of the release against this release's server, if the
  release notes claim compatibility.
- Two sign-in providers on one install at once.
- A person in more than about 200 Entra groups, or with no groups claim.
- Identity providers other than Entra (Okta, Google, Authentik, Authelia, another
  Keycloak) against a real service. The recipes are written from each product's
  documentation.

## Load and scale

- Real phones on mobile networks, 150 distinct people, a full day of use, a very
  large layer, web users mixed with phone traffic, or more than 150 phones.
- Write rates above about 25 points a second to one layer.

## Security

- No outside audit and no penetration test has been done. The checks and reviews
  in this folder are our own.
- Dynamic scanning is a passive baseline of the NAS Compose stack once a week. A
  scan of an Azure install was not run.

## Backup and upgrade

- A restore of an incremental or differential backup chain on Azure (only one full
  backup existed during the Azure runs).
- Podman, and a very large database for the one-command upgrade.
- The managed-identity and immutability behaviour on the Azurite emulator (CI uses
  a shared key only; managed identity was checked on Azure by hand once).
