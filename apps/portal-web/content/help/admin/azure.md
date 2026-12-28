---
id: admin-azure
title: Run GratisGIS on Azure
seoTitle: "Run GratisGIS on Microsoft Azure with Entra ID sign-in"
summary: The path for running a self-hosted GratisGIS on Azure, from the template to Entra ID sign-in, backups, updates and removal, with links to the full guides.
category: admin
order: 46
complexity: advanced
tags:
  - admin
  - azure
  - entra
  - backup
  - deployment
related:
  - admin-sign-in-providers
  - admin-backups
  - admin-offsite-backups
  - admin-network-requirements
---

GratisGIS runs the same on Azure as anywhere else: Docker Compose on one Linux
virtual machine. The repository has a template (Bicep) that creates the machine
and the Azure services around it, so an IT team can read and repeat the setup.
This page is the short path. The full guide, with every setting, is
[Running GratisGIS on Azure](https://github.com/palavido-dev/gratis-gis/blob/main/docs/cloud/azure.md).
What has and has not been tested on Azure is listed in the
[test records](https://github.com/palavido-dev/gratis-gis/blob/main/docs/testing/README.md).

## The path

1. **Choose the database.** On the VM (the default), or an Azure Database for
   PostgreSQL Flexible Server, which has no public address.
   See [Using a database outside the stack](https://github.com/palavido-dev/gratis-gis/blob/main/docs/cloud/external-database.md).
2. **Prepare.** An Azure subscription where you can create resources and
   role assignments, the Azure CLI, an SSH key, three DNS names you control, and a
   VM size your subscription allows in your region. New subscriptions often cannot
   create the default size, so check first.
3. **Deploy the template**, then point the three DNS names at the public IP.
4. **Install GratisGIS** on the VM from Azure Bastion, with the normal installer,
   and store the install's secrets in Key Vault.
5. **Turn on backups.** The database backs up to a private Blob container (or to
   the managed server's own backup), and photos and files are copied hourly to a
   second Blob container. See [Backups](/help/admin/backups) for the portal's own
   archive, which is separate.
6. **Connect Microsoft Entra ID**, below.
7. **Run it.** Updates, rotating secrets, logs and alerts, restores, and removing a
   test install are all in the full guide.

The addresses the VM must reach, including `login.microsoftonline.com` for Entra,
are in [Network requirements](/help/admin/network-requirements).

## Connect Microsoft Entra ID

In the portal, open **Admin -> Sign-in**. The page works in four steps, and only
step 4 changes who can get in.

1. **Add Microsoft (Entra ID).** Copy the **Redirect address** the page shows into a
   new app registration in the Entra admin center (single tenant, platform Web),
   create a client secret, then enter the **Directory (tenant) ID**, the
   **Application (client) ID** and the secret here.
2. **Test it.** Sign in once yourself in a private window.
3. **Set roles.** Optional. Match Entra groups to roles. Entra sends group IDs, not
   names.
4. **Require it.** Optional. Everyone must then sign in through Entra, except one
   emergency admin who keeps a password in case Entra is down.

The full recipe, including linking people who already have a portal password, is
[Sign in with your own identity provider](/help/admin/sign-in-providers).

### When someone leaves

Disabling a person in Entra stops new sign-ins, but an open portal session can last
up to an hour idle or ten hours in total. Also turn the person off in **Admin ->
Users**, which takes effect within seconds. A **Keep checking with the provider**
option on a saved method asks Entra directly while people work. It is off by default
and has not yet been tried against a real Entra account, so do not rely on it yet.
