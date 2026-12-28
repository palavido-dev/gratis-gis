# Azure: hardened and locked-down installs (optional)

Everything here is optional and off by default. A plain install from
[azure.md](azure.md) needs none of it. Use this page when your security
team asks for a hardened image, images from your own registry, patching
under their control, no open outbound internet, or a scan report.

What is built into the template and what is only a procedure is stated for
each part. Anything marked "not tested on Azure yet" was written from the
vendors' documentation and has to be checked on a real deployment before you
rely on it. [Check on first deploy](#check-on-first-deploy) lists them.

## A hardened operating system image

The template starts from the standard Ubuntu 24.04 image. To start from a
hardened one (a CIS benchmark image, for example), set the image
parameters:

```json
"imagePublisher": { "value": "<publisher>" },
"imageOffer":     { "value": "<offer>" },
"imageSku":       { "value": "<sku>" },
"imagePlanName":      { "value": "<plan name>" },
"imagePlanProduct":   { "value": "<plan product>" },
"imagePlanPublisher": { "value": "<plan publisher>" }
```

The image settings apply only when the VM is created: changing them later
means a new VM. The registry, patching and route table settings can be
added later by deploying the template again over the running install (run
`what-if` first and check that it shows no change to the VM's `osProfile`).

Find the values with `az vm image list --all --publisher <publisher> -o table`
and `az vm image show`. Marketplace images with a plan need their terms
accepted once per subscription (`az vm image terms accept`). The image must
be Ubuntu 24.04, generation 2 and support trusted launch, because the
template turns on secure boot and the vTPM. RHEL and other distributions
are not supported: the install and the boot scripts assume Ubuntu.

Hardening profiles tend to break the same few things, so check them on
first boot:

| Setting | What it can break | What to do |
|---|---|---|
| `noexec` on `/tmp` or `/var/tmp` | The installer and some container tooling run from temp folders | Set `TMPDIR` to a folder that allows execution, or ask for an exception |
| Docker daemon settings (`userns-remap`, icc off, no `live-restore`) | The compose stack, which relies on its own networks | The stack runs with default Docker settings. Test any change you require |
| `auditd` rules | Disk growth, not function | Size the OS disk (`osDiskSizeGB`) and forward the logs |
| `sysctl` (forwarding off) | Docker networking needs `net.ipv4.ip_forward=1` | An exception is required, and a CIS profile usually allows it for container hosts |
| SSH restrictions | None: sign-in is Bastion with a key | None |

Not tested on Azure yet: which of these a given CIS image actually trips.

## Images from your own registry

Set `createContainerRegistry` to `true` to get an Azure Container Registry
(Basic) next to the VM. The Basic tier has a public endpoint and no network
rules (those need the Premium tier), so access is controlled by sign-in
only. Add `<registry>.azurecr.io` and the storage host its layers come from
(`*.blob.core.windows.net`) to your firewall's allow list. The VM's managed identity gets the AcrPull role on
it: it can pull, not push or delete. The output
`containerRegistryLoginServer` is its address.

Copy the release you will run into it, from a computer that is signed in
with permission to import (`az acr import` copies server side and keeps
the image digests, so the digests in the signed release manifest still
match):

```bash
REG=<registry name, before .azurecr.io>
TAG=<release tag, for example the one you set in GG_REF>
for i in portal-api portal-web chromium postgres script-runner routing pointcloud-worker; do
  az acr import -n "$REG" --source "ghcr.io/palavido-dev/gratis-gis/$i:$TAG" --image "$i:$TAG"
done
```

This list is the images the standard stack runs. The image names and the
full list for your release come from the release
manifest (`release-manifest.json` on the GitHub release). Third party
images in the compose file (Keycloak, Caddy, the object store) are
imported the same way, and the compose file's image names have to point to
the copies: that part is not wired up, so do it and check the deploy before
relying on it.

On the VM, sign Docker in and deploy from the registry:

```bash
cd /opt/gratis-gis
sudo infra/azure/scripts/gg-acr-login.sh   # reads the registry from the VM's gg-registry tag
sudo GG_IMAGE_REGISTRY=<registry>.azurecr.io GG_REF=<tag> ./infra/deploy.sh
```

`gg-acr-login.sh` trades the VM identity's token for a short-lived registry
token with no password stored anywhere. The login lasts a few hours, so run
it before each deploy.

Not tested on Azure yet: the exchange against a real registry, a deploy
from it with the signed manifest check, and the third party images.

## Patching

The VM runs `unattended-upgrades`, and that keeps running next to
anything below. To let Azure assess and install patches (so your team can
see compliance in Azure Update Manager), set `patchMode` to
`AutomaticByPlatform`. Azure then patches in its own off-peak hours and may
restart the VM. The stack comes back by itself (Docker and the boot step
start on boot), but the portal is down for a few minutes.

To patch only inside your own window, also set `patchOnCustomerSchedule`
to `true` and create a maintenance configuration for guest patching and
assign it to the VM (`az maintenance configuration create` with scope
`InGuestPatch`, then `az maintenance assignment create`; check
`az maintenance configuration create -h` for the options). Without an
assigned configuration, nothing is patched by the platform.

## Outbound traffic

A network security group matches addresses and service tags, not names,
so it cannot allow "github.com and nothing else". Three honest options:

1. **Your own firewall.** Send the subnet's outbound traffic through the
   firewall your network team already runs: create a route table with a
   default route to it and pass its id as `routeTableId`. A default route
   also sends the replies to inbound web traffic through the firewall, which
   breaks the site and the Let's Encrypt check unless inbound traffic to
   the VM's public IP comes through the firewall too (a DNAT rule). Plan
   for that. Give them the
   host list in [network-requirements.md](../network-requirements.md) and
   the Azure additions in [azure.md](azure.md) ("Outbound connections the
   VM needs"). That list is the allow list for a minimal install.
2. **Mirror what you can.** With your own registry (above), your own
   certificate instead of Let's Encrypt ([behind-a-waf.md](../operations/behind-a-waf.md))
   and the optional services left off (map tiles, geocoding, AI), the
   names that remain are Ubuntu's package mirrors, the Azure services the
   VM uses, and the identity provider you sign in with.
3. **Do nothing.** Many teams accept outbound traffic from a server that
   has no inbound admin port, no secrets in the image and a tight inbound
   list. Say so in your risk assessment if that is your choice.

The template does not add Azure Firewall: it costs several hundred dollars
a month on its own and most organizations already have one.

Not tested on Azure yet: a deny-by-default test. The check to run: apply
the rules, then confirm the stack starts, people can sign in, a PDF prints
and a phone syncs, and read the firewall's denied-traffic log for names
that are missing from the list.

## Defender and vulnerability scanning

Defender for Cloud plans are set per subscription, not per template, so
this is a procedure for whoever owns the subscription:

```bash
az security pricing create -n VirtualMachines --tier standard --subplan P1
az security pricing create -n ContainerRegistry --tier standard   # if you use the registry above
```

(Check `az security pricing create -h` for the current plan and subplan
names.) Plan 1 is endpoint detection and response (Defender for Endpoint on the
VM). Plan 2 adds vulnerability assessment, agentless scanning, file
integrity monitoring and just-in-time access. Watch the first
weeks for alerts on Postgres and Docker paths and add exclusions only for
what you see. Every release image is scanned in our pipeline and each release carries
signed image digests.

Not tested on Azure yet: the performance cost and the alerts on this stack.

## A scan report for your team

Run the OWASP ZAP full scan against the test install, from a computer
that can reach the three hostnames (it sends attack traffic: only scan
your own install, and do not scan a production one during working hours):

```bash
docker run --rm -v "$PWD:/zap/wrk" ghcr.io/zaproxy/zaproxy:stable \
  zap-full-scan.py -t https://gis.example.org -r zap-report.html -I
```

Repeat for the auth and storage names. Review the report before you share
it: ZAP lists many informational findings, and some need an explanation
(for example the Keycloak login page's script includes).

## Check on first deploy

- The data disk and the stack on a hardened image: `findmnt /var/lib/docker`,
  `sudo /opt/gratis-gis/infra/doctor.sh`.
- `gg-acr-login.sh` and a deploy by digest from the registry.
- With `patchMode` `AutomaticByPlatform`: a patch cycle and the restart.
- A deny-by-default outbound test through your firewall.
- Defender's alerts and its effect on database speed.
