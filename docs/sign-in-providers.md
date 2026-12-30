# Sign in with your own identity provider

GratisGIS does not keep its own password directory. Sign-in is handled
by the Keycloak service that ships with the install, and GratisGIS only
ever receives the signed result. To let people use an account they
already have, you add that account provider to GratisGIS. People then
see it as a button on the sign-in page. Keycloak passes them to your
provider, your provider checks their password and any second step, and
they come back signed in.

This is called identity brokering. Your provider stays the place where
accounts and passwords live. You never need to open the Keycloak admin
console.

Any provider that speaks **OpenID Connect** works: Authentik,
Microsoft Entra ID, Okta, Google Workspace, Authelia, another Keycloak,
and most others. SAML is not offered in the admin page.

## What you need first

- **An admin account** in GratisGIS. The page is **Admin -> Sign-in**.
  Only admins of the organization that runs the install see this page,
  because the setting applies to everyone who signs in.
- **https addresses for your provider.** The form refuses `http`
  addresses, single-word host names such as `authentik`, `.local` names,
  and any address that resolves to a private network (10.x, 172.16 to
  31.x, 192.168.x, loopback). This protects the server from being pointed
  at things inside your network. If your provider lives on a private
  network, whoever runs the server can allow it by name, see "A provider
  on a private network" below.
- **The sign-in address of your install.** On a server install it is the
  separate sign-in host, for example `https://auth.gis.example.org`
  (`AUTH_DOMAIN`). On a NAS install it is the portal's own address
  followed by `/auth`, for example `https://gis.example.org/auth`
  (`GRATIS_BASE_URL` plus `/auth`). You will need it in the next step.
- **An https install.** Most providers (Entra, Google, Okta) only accept
  an `https` redirect address, so an install opened over plain `http` on
  a LAN cannot use this.

## The five steps, for any provider

1. **Pick an alias.** A short lowercase name that starts with a letter, such as `authentik` or
   `microsoft` (the name Admin > Sign-in uses for Microsoft Entra ID). It becomes part of the redirect address below, so choose it
   before you register anything.
2. **Register GratisGIS in your provider** as a new confidential web
   application (sometimes called a client, an app registration or a
   provider). Give it this redirect address, with your alias and your
   sign-in address filled in:

   ```
   https://auth.gis.example.org/realms/gratis-gis/broker/<alias>/endpoint
   ```

   On a NAS install the same address sits under `/auth`:

   ```
   https://gis.example.org/auth/realms/gratis-gis/broker/<alias>/endpoint
   ```

   It is the sign-in address, then `/realms/gratis-gis/broker/`, then
   your alias, then `/endpoint`. If you changed the realm name, use that
   instead of `gratis-gis`. Ask for the scopes `openid`, `email` and
   `profile`.
3. **Copy what you need** from your provider: the client ID, the client
   secret, and either its issuer address (the discovery address) or the
   two endpoint addresses (authorize and token). The recipes below list
   where each provider keeps them.
4. **Open Admin -> Sign-in** in GratisGIS and fill in **Add OpenID
   Connect**. Paste the issuer address into **Discovery address** and
   choose **Fill in addresses** to fill in the authorize and token
   addresses for you, or type them in. Then add the name people see on
   the sign-in page, your alias, the client ID and secret, and choose
   **Add sign-in method**.
5. **Test it in a private window.** Open your portal, choose the new
   button, sign in with a work account, and check you land in the portal.

### What new people get

Someone who signs in this way for the first time gets a GratisGIS
account in your organization with the role you pick in **Role for new
people**: **Viewer** (the default) or **Contributor**. GratisGIS trusts the email
address your provider reports, so only connect a provider whose email
addresses you control. A person whose provider reports no email address
(for example a Microsoft Entra account that has a sign-in name but no
mailbox) goes straight in and has no address on their account. Nothing is
made up for them: they get no emails from the portal until an administrator
adds one in **Admin -> Users**. Invitations and local accounts made in
**Admin -> Users** still need an email address. Upgrading makes the email
optional in the sign-in realm for you, and the first and last name too (a
one-word display name has no last name); nobody has to do anything. A rule
you set in Keycloak to make email or the names required again is removed at
each deploy.

Choose Contributor with care: anyone your provider lets sign in gets that
role, so restrict who can reach the application in your provider first
(for example by assigning it to a group, not to every account).

Unless you map groups (next section), the role applies only to a person's
first sign-in. To change it later, or to make someone an admin, open
**Admin -> Users** and change their role. See
[Roles](../apps/portal-web/content/help/admin/roles.md).

### Set roles from your provider's groups

By default everyone who signs in through a method gets the one role chosen
above. If your provider already knows who should be a viewer, contributor
or admin, you can let its groups decide instead.

1. In **Admin -> Sign-in**, find the sign-in method and choose **Set roles
   from provider groups**.
2. Enter the name of the groups entry in your provider's token. It is
   usually `groups`. Then list each group and the role it gives.
3. Pick the role for people who are in none of the listed groups. This is
   also what people get when the provider sends no groups.
4. Save. It applies from each person's next sign-in.

The rules:

- It is applied on **every** sign-in, so the provider's groups stay the
  source of truth. A role changed in **Admin -> Users** for someone who signs
  in through this method is replaced the next time they sign in. Change the
  group in your provider instead.
- Someone in several listed groups gets the highest of their roles.
- Admin is never given by accident. To map a group to Admin you must tick a
  confirmation, and the role for people in no group can never be Admin.
- Admin given by hand (Admin -> Users, or by the installer) stays when no group is mapped to Admin. Once a group is mapped to Admin, only people in that group are admins when they sign in through the provider; saving the mapping lists the admins who are not confirmed through it (including people whose groups are not known yet) and asks you to confirm. Groups never take admin from the last working admin, and the emergency admin does not count as that one. Saving, or turning the mapping off, also lists who would gain admin (an admin given by hand whom groups had lowered comes back when no group maps to Admin any more) and asks you to confirm. It is refused, with no override, if it would leave nobody who can run the organization: give someone admin by hand in **Admin -> Users** first.
- The built-in administrator account is not changed by a mapping.
- Only people who sign in through the provider are mapped. Someone who signs in with a portal password (for example after a password reset) keeps the role set in **Admin -> Users**.
- On a hosted install, the mapping applies to people in the operator organization only.
- Turn the mapping off at any time. People then go back to the role stored on their account before: the one they got at first sign-in, or the last one set in **Admin -> Users**.

Where to set up the groups entry:

- **Authentik:** add the `groups` scope mapping to the provider, so the
  token carries the user's group names.
- **Microsoft Entra:** add a **Groups claim** under Token configuration.
  Entra sends group IDs (long codes), not names, unless you change that
  setting, so enter the IDs in the mapping, or pick the groups by name (see
  "Pick Entra groups by name" below). Choose which groups the claim
  carries: **Security groups** needs no group assignment and is the choice
  on a free Entra plan. **Groups assigned to the application** keeps the
  list short, but it only sends groups that are assigned to the app, and
  Microsoft says assigning groups to an app needs Entra ID P1 or P2 (see
  "Assign users and groups to an application" on Microsoft Learn). Entra
  sends no groups at all for a person in more than about 200 (and points to
  them instead). GratisGIS notices that:
  the person keeps the role they already have, someone new gets the default
  role, and administrators see a note in the audit log (once a day per
  person). The upgrade adds this notice to every method that has a group
  mapping; nobody has to save the mapping again. One trade-off: an
  administrator with too many groups to list, who is then removed from
  the admin group at the provider, keeps admin until someone lowers them
  by hand in **Admin -> Users**, because the portal cannot see the
  groups. On a plan that has it, the fix is Entra's "Groups assigned to the
  application" setting, which keeps the list short enough to be sent. The group
  mapping preview shows such a person as "groups unknown (too many),
  role kept".
- **Microsoft Entra, picking groups by name (optional):** in the roles step,
  **Look up groups from Microsoft** lists the directory's security groups by
  name, with a search box and **Show more** for a large directory. Choosing one
  puts its ID in the mapping and keeps its name, so the list shows the name
  instead of the code. Pasting an ID still works, and nothing else changes if
  you skip this. It needs two things:
  1. The method's client secret saved under **Keep checking with the provider**
     on its page. The portal reads it on the server only. The browser is
     never sent the secret, nor the token Microsoft gives back.
  2. In the Entra app registration, **API permissions**, **Add a permission**,
     **Microsoft Graph**, **Application permissions**, **Group.ReadBasic.All**,
     then **Grant admin consent**. It lets the app read the basic details of every
     group in the directory (such as name, description and email), but not who
     is in a group. It is the smallest Graph permission for listing groups, per
     [Microsoft's list groups page](https://learn.microsoft.com/en-us/graph/api/group-list?view=graph-rest-1.0).
     If your organization already grants
     **Group.Read.All** or **GroupMember.Read.All**, either also works, but
     they allow more than this needs.
  When the permission or the secret is missing, the button says so in plain
  words and you can carry on by pasting IDs. Only security groups are listed.
- **Okta:** add a **Groups claim** to the application (filter by name),
  claim name `groups`.
- **Keycloak:** add a **Group Membership** mapper to the client, claim
  name `groups`, with full group path turned off.

If a person already has a GratisGIS account with the same email address,
they are shown "Account already exists" the first time they use the new
button and must confirm the link. Keycloak's own sign-in steps decide how:
when email sending is set up and the existing account has an email address,
they are sent a link at that address and must open it (this is what a live
Azure test showed with Microsoft Entra). When no mail server is set up, or the
existing account has no email address, they confirm with their old portal
password instead (or a second step or another linked provider, if the account
has one). Another provider that marks the address as verified may link
without a mail. Tell
people to expect it. If the first sign-in is a fresh install with no mail
server, the password is the only way.

### When the same email comes back with a new identity

A provider can send the same email address for someone Keycloak has not seen before: a person whose
provider account was deleted and made again, a name change that gave them a new permanent id, or a
new hire given a former employee's mailbox. GratisGIS never links that new identity to the existing
account on the email alone. The person sees "Account already exists" and can only go on by proving
they own the old account: through the email link sent to the old account's address, or with the old
account's password (or its other linked provider). So:

- **Same person, new id, mail set up.** They choose "Add to existing account" and open the link sent
  to the old address. Their work stays on the account.
- **Same person, new id, no mail server, or an old account with no password** (it was only ever used
  through the provider). They are stuck on that page, and changing only the email on the old account
  does not free them: the old account's username is also the email, and Keycloak checks both. Do this
  instead:
  0. Before anything else, ask the person to open the phone app and send all waiting work, and note
     down what the old account has that will not carry over (see below).
  1. In **Admin -> Items**, change the owner of everything the old account owns (items and groups,
     including items in the trash) to someone else. Removing an account that still owns any is refused.
  2. In **Admin -> Users**, remove the old account.
  3. Ask the person to sign in again. They get a fresh account. Items you reassigned stay with the
     person you gave them to, and an admin can reassign them to the new account. Records the old
     account created remain, labelled as from a removed user.
  A removed account takes more with it than its items: group memberships, role, direct shares, API
  keys, connected apps and notification settings. Note the groups, role and shares first and add them
  to the new account, and have the person make new API keys (the old ones stop working). In rare
  cases the person's phone shows "account deleted" if it still holds unsent work from the old account.
  Signing out and in does not clear it. The operator has to clear the leftover record on the server,
  and the unsent work has to be entered again, which is why sending first matters.
  Do not rename the old address to something like `-old` and leave the account in place. The username
  cannot be changed in **Admin -> Users**. If you only want to keep an old account out of the way,
  give it an address that cannot receive mail, such as `jdoe@example.org.invalid`, and leave it
  disabled. That does not unblock the person's new sign-in, so it is not a fix for the case above.
- **Someone who is not the same person** and was given a former employee's address. Whoever can open
  that mailbox can finish the email link and take over the old account. When someone leaves, change or
  remove the email on their account in **Admin -> Users** (or disable the account) before their
  address is given to anyone else. This applies to every provider, OpenID Connect and SAML alike.
- **A mailbox that was renamed.** When a person's address changes at your organization, update the
  address on their account in **Admin -> Users** at the same time. Otherwise the old address, once
  given to someone else, lets that person finish the email link for the account.

A SAML provider gives the portal no way to ask later whether a person is still active, so people who sign in through SAML must sign in at the provider again every 24 hours (an admin may set 4 hours to 14 days). Their own keys and other saved credentials keep working for 7 days after their last sign-in. A person who is signed out this way keeps their unsent work on the phone and sends it after they sign in again. Local accounts and the emergency admin are not affected.

All SAML methods on one install share the same portal ID (entity ID). Some providers, Microsoft Entra ID among them, will not register two applications with the same ID in one tenant, so a second SAML method for the same Entra tenant cannot be set up.

The optional **Email domain** field is a note shown beside the method in
the list. It does not limit who can sign in. Limit that in your provider,
for example by assigning the application only to the right people or groups.

## Recipes

In each recipe, replace the example host names with yours.

### Authentik

In Authentik, create an **OAuth2/OpenID Provider**, then an
**Application** that uses it.

- Client type: **Confidential**.
- Redirect URI: the address from step 2, as a strict match.
- Scopes: `openid`, `email`, `profile`.
- Discovery address:
  `https://authentik.example.org/application/o/<application-slug>/`
- Authorize URL: `https://authentik.example.org/application/o/authorize/`
- Token URL: `https://authentik.example.org/application/o/token/`

Authentik applies the same address to every application on the
instance, so the authorize and token URLs are the same for each one. Only
the client ID and secret differ. Use the application's bindings to decide
who may sign in.

### Microsoft Entra ID

Running the whole install on Azure? See [cloud/azure.md](cloud/azure.md).

In the Entra admin center, go to **App registrations -> New
registration**.

- Supported account types: usually **single tenant**.
- Redirect URI: platform **Web**, with the address from step 2.
- Under **Certificates & secrets**, create a client secret and copy its
  **value** (not the Secret ID) straight away. It is shown once. Write down
  its expiry date: when it passes, nobody can sign in through the method.
  Entra's longest choice is 24 months, and your organization may allow
  less. Enter that date in Admin > Sign-in when you add the method (see
  "Client secret end dates" below), so GratisGIS can warn you.
- Under **API permissions**, a new registration has only Microsoft Graph
  `User.Read`. Add the delegated permissions `openid`, `email`, `profile`
  and `offline_access`, then select **Grant admin consent** so people are
  not asked. If your organization does not let users consent to apps, admin
  consent is required.
- The client ID is the **Application (client) ID**.
  The tenant ID in the addresses below is the **Directory (tenant) ID**, a
  different value on the same Overview page. When you add Microsoft Entra
  in Admin > Sign-in, the portal checks both with Microsoft before saving
  and says if they are the same, swapped, or if the secret is a secret ID
  (copy the **Value**, not the ID) or is not accepted.
- Discovery address:
  `https://login.microsoftonline.com/<tenant-id>/v2.0`
- Authorize URL:
  `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/authorize`
- Token URL:
  `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token`

When you test the new button, sign out of Microsoft in that browser first,
or use a private window. A browser that is already signed in to Microsoft
goes straight through with that account and never offers a choice, so the
portal can show "Account already exists" for the wrong person.

The tenant ID is on the app registration's overview page. Do not use
`common` or `organizations` in the addresses unless you mean to accept
accounts from any tenant.

#### Client secret end dates

A client secret stops working on its end date, and then nobody can sign in
through that method (with "Require it" on, only the emergency admin can).
GratisGIS cannot read the date from Microsoft, so you enter it: the **Client
secret ends** box when you add a Microsoft method, in the box that appears
when you replace the secret, or on the method's page (**Enter the end date**).
The provider check keeps its own copy of the secret, with its own date box.

From 30 days before the date, the method shows an amber badge in the list.
Every admin is emailed 30 days before, 7 days before, and once when it has
ended. The subject says what stops and when. Each email goes once per end
date. Enter the new date when you replace the secret and the notices start
again for it. Replacing a secret without entering a new date removes the old
date, because it no longer applies. A method with no date recorded is never
blocked or warned about. The date is a note you keep in GratisGIS: if you
enter the wrong one, the warnings follow it. The day is counted in UTC, and a
secret counts as working through its end date.

### Okta

In Okta, go to **Applications -> Create App Integration**, choose
**OIDC - OpenID Connect**, then **Web Application**.

- Sign-in redirect URI: the address from step 2.
- Assign the application to the people or groups who may sign in.
- Discovery address: `https://<your-org>.okta.com`
- Authorize URL: `https://<your-org>.okta.com/oauth2/v1/authorize`
- Token URL: `https://<your-org>.okta.com/oauth2/v1/token`

These are the addresses of Okta's org authorization server. If you use a
custom authorization server, use its addresses instead, for example
`https://<your-org>.okta.com/oauth2/default/v1/authorize`.

### Google Workspace

In the Google Cloud console, open **APIs & Services -> Credentials**,
then **Create credentials -> OAuth client ID**, type **Web application**.

- Authorized redirect URI: the address from step 2.
- Set the OAuth consent screen to **Internal** so only your Workspace
  users can sign in.
- Discovery address: `https://accounts.google.com`
- Authorize URL: `https://accounts.google.com/o/oauth2/v2/auth`
- Token URL: `https://oauth2.googleapis.com/token`

### Authelia

Authelia needs the client listed in its own configuration file, under
`identity_providers.oidc.clients`. Add one with:

- a client ID of your choice,
- a client secret in the hashed form Authelia expects (the form field in
  GratisGIS takes the plain secret),
- `token_endpoint_auth_method: 'client_secret_post'`, because GratisGIS
  sends the secret in the request body and Authelia otherwise expects it
  in a header,
- `redirect_uris` set to the address from step 2,
- the scopes `openid`, `email` and `profile`.

Then restart Authelia.

- Discovery address: `https://auth.example.org`
- Authorize URL: `https://auth.example.org/api/oidc/authorization`
- Token URL: `https://auth.example.org/api/oidc/token`

### An existing Keycloak

In your other Keycloak, open the realm you want people to come from, go
to **Clients -> Create client**, type **OpenID Connect**, and turn
**Client authentication** on.

- Valid redirect URI: the address from step 2.
- The secret is on the client's **Credentials** tab.
- Discovery address: `https://keycloak.example.org/realms/<realm>`
- Authorize URL:
  `https://keycloak.example.org/realms/<realm>/protocol/openid-connect/auth`
- Token URL:
  `https://keycloak.example.org/realms/<realm>/protocol/openid-connect/token`

## A provider on a private network

If your provider is only reachable inside your network, the form refuses
it by default. Whoever runs the server can allow it by name. Add the
host name (just the name, no `https://`) to `OIDC_ALLOWED_HOSTS` in the
server's environment file, then restart the API:

```
OIDC_ALLOWED_HOSTS=auth.corp.example
```

Separate several names with commas. Only the names listed skip the
check, and the address must still use https. People's browsers and the
server's Keycloak service both need to be able to reach that host, so
make sure DNS and your firewall allow it from both.

If the provider uses a certificate from a private certificate authority,
both sides must trust it, or reading the discovery address and the
sign-in itself will fail. Add the authority's certificate for the API
(`NODE_EXTRA_CA_CERTS`) and to the Keycloak truststore.

## Require your provider (no portal passwords)

By default people can sign in with your provider or with a portal
password. A portal password is checked by GratisGIS alone, so it skips
whatever your provider enforces, such as two-step sign-in and
conditional access. If your organization needs those rules to apply to
everyone, turn on **Require your identity provider** in **Admin ->
Sign-in**. It works with any sign-in method added on that page, not only
Microsoft Entra ID.

This setting is for an install that serves one organization. A server
that serves several organizations does not offer it.

### People who already have a portal password

The chosen method never attaches itself to an existing account once the
switch is on, because that would let anyone with a person's password link
their own provider identity to it. A person who already has a portal
account and has never signed in through the method is therefore refused.
Link them **before** you turn it on:

1. Add the method (the default sign-in is still in place, so this works).
2. Choose it under **Require your identity provider**. Below the choice
   GratisGIS lists who has not signed in through it yet.
3. Ask each of them to open the portal, use the provider's button once,
   and confirm the link if Keycloak asks: by the email link sent to their
   existing account's address, or by their portal password when no mail
   server is set up or the account has no email address. That links the
   provider to their existing account and keeps everything they own. Their
   provider sign-in name should match their portal username, or the portal
   will treat them as a new person with an empty account.
4. When the list is empty (or only people you do not need are left), turn
   it on. If someone is missed, choose **Turn off**, have them sign in once
   through the provider as above, and turn it on again.

If a person's provider sign-in does not match their portal account (by
username or email) they end up on a second, empty account, and the provider
is linked to that empty one. To fix it:

Removing the duplicate can lose work, so do these first, in order:

1. **Unsent work.** While the person is still signed in as the duplicate on
   their phone, they send everything waiting in the Outbox. Sending is the
   point: do not discard or delete anything there. Whatever is still in the
   Outbox when the duplicate is removed stays hidden on the phone for good.
2. **Records already sent.** Records the duplicate has already sent stay on
   the server, but afterwards the person cannot edit them as their own, and
   they show a removed user. In the collection, filter by **Created by** to
   see what the duplicate collected. They stay as they are: who created a
   record can't be changed. The layer's owner and admins can still edit them.
3. **Items and groups.** Move everything the duplicate owns, including what
   is in the trash, to the original account. The portal refuses to remove a
   person who still owns any.

Then:

1. Choose **Turn off**.
2. In **Admin -> Users**, find the duplicate and remove it. That also
   removes its link to the provider.
3. Have the person sign in once through the provider and confirm the link when asked
   (email link, or the original portal password when no mail is set up).
   This links the provider to their
   original account. Their provider email or sign-in name must match the
   original account's email or username, otherwise the same thing happens
   again; change the original account's email first if it differs. Their
   earlier phone work shows and sends again.
4. Choose **Turn on** again.

### Turning it on

1. Add and test your sign-in method first (see above).
2. In **Admin -> Sign-in**, choose the method under **Require your
   identity provider**. The first time, GratisGIS prepares the sign-in so
   that each token says which method it came through. Tokens issued
   before that do not say, so you will be asked to **sign out and sign in
   again with your provider**, then turn it on.
3. Choose an **emergency admin**. This is one local admin who can
   still use a password if your provider is down. The server refuses to turn
   the requirement on without one, unless the server operator named one with
   `GRATIS_BREAK_GLASS_USER`. You can also limit that
   account to some addresses (one address or range per line, such as
   `203.0.113.7` or `10.0.0.0/8`).
4. Choose **Turn on**.

The switch refuses to turn on unless you have just signed in through the
chosen method yourself, which proves it works for you, so you cannot lock
yourself out. The method you chose cannot be removed while the switch is on.

### What changes

- **Every client is checked, on every request.** The web portal, the
  Android and iOS apps, the QGIS plugin and the ArcGIS Pro add-in are all
  refused (401, "This organization requires signing in through its
  identity provider") when their token did not come through the chosen
  method. Sessions that are already open stop working at their next
  request, and people sign in again through the provider. The check is in
  the API, so it does not depend on the sign-in page.
- **The sign-in page goes straight to your provider.** People are not
  shown a password form. The "forgot password" link is removed from the
  sign-in page while the switch is on.
- **ArcGIS clients.** The ArcGIS token endpoint stops accepting passwords
  for everyone except the emergency admin. A **personal API key** keeps
  working as the password, as it always did for people who sign in through
  a provider. An ArcGIS token made from a password before the switch was
  turned on stops working when the switch does.
- **API keys and assistant connections.** Only someone signed in through
  the provider can create a key or approve an assistant connection, so a
  password session cannot leave a credential that skips the provider. Keys
  and connections that already exist keep working until they expire or are
  revoked. The panel shows how many there are and has **Revoke them all**.
- **Account linking is closed.** While the switch is on, people cannot link
  their own provider identity to an account from the Keycloak account page,
  and the chosen method creates a new account for a new person but never
  attaches itself to an existing account after a password is typed. Turning
  the switch off puts both back.
- **Emergency admin.** It is the only account that can use a password.
  Every request it makes is written to **Admin -> Audit**, and if you gave
  it a list of addresses, requests from anywhere else are refused. It is
  also refused when it tries to create an API key. To sign in with it, open
  `/signin?local=1` on your portal, which shows the Keycloak sign-in form
  without sending people to the provider.

### Setting it from the server

An operator can force the setting with environment variables on the
`portal-api` service, which also stops admins changing it in the app:

- `GRATIS_SIGN_IN_PROVIDER_ONLY=<alias>` of the method everyone must use, or `off` to force the requirement off.
- `GRATIS_BREAK_GLASS_USER=<username>` of the emergency admin (without it, an admin must choose one in the app).
- `GRATIS_BREAK_GLASS_IPS=<address or range>,<address or range>` limiting
  that account (optional).

### Turning it off

Choose **Turn off** in the same place. Turning it off also brings the
"forgot password" link and account linking back.

If your provider is down and the emergency admin cannot get in either, the
server operator can force the requirement off without the app: set
`GRATIS_SIGN_IN_PROVIDER_ONLY=off` on the `portal-api` service and restart
it. This beats whatever is saved in the app. Everyone can then use any
sign-in method, so turn the setting back on from the app (or remove the
variable and set it again) once the provider works. The "forgot password"
link and account linking are not restored by this override; turning the
setting off in the app does that.

## If something goes wrong

- **The form says the host is not a public sign-in service.** The
  address is `http`, a single-word host, a `.local` name, or resolves to a
  private network. See "A provider on a private network".
- **Fill in addresses says it could not read the address.** Use the
  provider's issuer address without anything after it, for example the
  address that has `/.well-known/openid-configuration` below it. You can
  also paste the full discovery address.
- **Your provider shows a redirect error.** The redirect address does not
  match exactly. Check the alias, the realm name, and that there is no
  trailing slash.
- **A person is asked for an email address, or lands on an error, after
  signing in.** Check that your provider sent an email address for them.
  Some providers only send it when the `email` scope is granted and the
  person has one set.
- **There is no button on the sign-in page.** Check the method in
  **Admin -> Sign-in** is listed, then reload the sign-in page.
- **You want to be sure you cannot lock yourself out.** Keep an account
  that already works signed in on another device until you have tested
  the new method. If you turn on "Require your identity provider", name an
  emergency admin.
- **Everyone gets "This organization requires signing in through its
  identity provider".** The switch is on and the token did not come
  through the chosen method. Sign out and sign in again with the provider.
  If the provider's tokens still do not carry the method, sign in as the
  emergency admin and turn the switch off.

## About the Keycloak admin console

You do not need the Keycloak admin console to add, change or remove a
sign-in method, to manage people, or to change roles. All of that is in
GratisGIS under **Admin**. On a standard install the console is blocked
from the internet at the web server, so it is not reachable from a
browser by accident. Keep its admin password to the person who runs the
server, and treat anything done there as outside what GratisGIS can
check for you. See [Network requirements](./network-requirements.md)
for the addresses your firewall should allow.

## Native apps

The QGIS plugin signs in through the same page and keeps its session for
up to 30 days of inactivity. That long session is held by Keycloak, not by
your provider, so a brokered account works the same way. The Android and
iPhone field apps use the same mechanism.

When your organization requires its identity provider (see below), the
field apps go straight to it and show no password form. A person who still
ends up with a password account is told in plain words to sign out and sign
in again. The one emergency local admin signs in from the phone with
**Emergency admin sign-in** on the sign-in screen, which appears after the
phone has first seen the portal, so on a brand-new phone the button shows up
only after one normal sign-in attempt. A portal that does not send the setting
(an older portal) signs in exactly as before.

Nobody should fear signing out because of this. Unsent work stays on the
phone through a sign-out, a sign-in and a refused sign-in, and the refusal
message says so. Work is kept per account. If someone comes back signed in
as a **second, empty account** (for example their provider sign-in name did
not match their portal username), their earlier work is hidden, not lost. It
shows again once the admin links the accounts. The admin must follow the
steps under "People who already have a portal password" above, in order:
the person sends everything in the Outbox first, because removing the
second account hides whatever is left there for good.
