# GratisGIS for ArcGIS Pro

An ArcGIS Pro add-in for any GratisGIS portal. Work in progress, not part of any release.

What it does today:

- **Sign in** with the browser (PKCE, like the QGIS plugin), or with a personal API key for accounts that cannot use a browser.
- **GratisGIS Catalog** pane: search and browse the portal's data layers (and maps), add a layer to the active map.
- **Publish layer**: send the selected Pro layer to the portal as a data layer.
- **Publish map**: create a portal map from the active map. Local layers are published first.
- **Restore to a time**: opens the portal's restore page for the selected portal layer, in the browser.  It first asks the portal whether you may restore the layer and whether the feature is on, and says why in Pro if not. The screens live in the portal, so Pro and the web share one code base. The page is for the layer's owner and admins, and only when the portal has the feature switched on.

What it does not do yet: update or overwrite something already published, make a data collection. See `plan/arcgis-pro-addin-plan.md` in the project files for the phases.

Publish map carries each layer's symbols, labels, pop-up and scale range, and lists what came across the same, close, or was left out. Some things have no portal equivalent (hatch fills, picture markers, charts, Arcade). They are named in that list.

## Layout

| Path | What |
|---|---|
| `src/GratisGIS.Client` | Portal client: discovery, PKCE sign-in, catalog, ingest and import jobs, map document, FeatureServer URLs and tokens. No Esri assemblies, so it builds and tests anywhere .NET 8 runs. |
| `tests/GratisGIS.Client.Tests` | xUnit tests with a fake HTTP handler. Run in CI. |
| `src/GratisGIS.ProAddIn` | The add-in itself (WPF, Pro SDK). Windows and ArcGIS Pro only. |

## Test the client

```
dotnet test tests/GratisGIS.Client.Tests
```

## Build and load the add-in

Needs Windows, ArcGIS Pro 3.3 or newer, and Visual Studio 2022 17.13 or newer with the **.NET desktop development** workload and the ArcGIS Pro SDK extension.

Build with Visual Studio's MSBuild, not `dotnet build`. The Esri packaging step needs it, and `dotnet build` stops with error MSB4801. From a Developer Command Prompt: `msbuild src\GratisGIS.ProAddIn /p:Configuration=Release /p:Platform=x64 /restore`.

The build restores `Esri.ArcGISPro.Extensions30` from nuget.org, so nuget.org must be one of NuGet's package sources (Visual Studio: Tools > NuGet Package Manager > Package Manager Settings > Package Sources). A machine with only Visual Studio's offline sources fails the restore. Add nuget.org, and the local cache `%userprofile%\.nuget\packages` if you build offline after one good restore. ArcGIS Pro does not have to be installed to compile; it is needed to load the add-in and to sign it.

CI builds the add-in project on a Windows runner for any change under `clients/arcgis-pro`, in Release x64. It only compiles: it does not package, sign or load it.

1. Open `GratisGIS.ArcGISPro.sln` and build `GratisGIS.ProAddIn` (x64). The build fails if no `.esriAddinX` is written.
2. The build produces `GratisGIS.ProAddIn.esriAddinX`. Double click it, or copy it to `Documents\ArcGIS\AddIns\ArcGISPro\` (Pro loads that folder).
3. In Pro, Project > Add-In Manager should list **GratisGIS**. If Pro refuses it, set Add-In Manager security to "Load all add-ins" while testing; the build is not signed.

The add-in compiles with 0 errors on Pro 3.8 and the 154 client tests pass. It has not been loaded in Pro yet, so whether Pro 3.8 accepts a .NET 8 add-in and the DAML ids are still untested.

## Layers that are already on the portal

When you publish a layer or a map, the add-in asks the portal whether the same SDE feature class (or a feature class in a file geodatabase on a network share) was published before, by anyone in your organization whose layer you can see. If so:

- **Publish layer** warns you, naming the existing layers, their owners and publish dates.
- **Publish map** offers, for each such layer, to point the map at an existing portal layer instead of uploading the data again, or to upload a new copy. Each choice shows the layer's title, owner and the day it was published. Reuse is pre-selected only when exactly one single-layer copy exists and it is yours. Otherwise you choose. A portal copy is as of its publish day: later edits in the database are not in it.

How it works: the add-in sends a plain description of the source (server, instance, database and feature class; user names, passwords, the version and the connection file are left out, so two people's connections to the same database match). The portal turns it into a keyed fingerprint with a secret key that belongs to your organization, stores only that, and never returns it. It does not appear in tags, search or any answer, and it is not copied when an item is copied. The lookup only returns layers you can already see.

A layer is never matched when it has a filter (definition query), hidden fields, a join, is a query layer, is on a local-drive file geodatabase (`C:\` is a different folder on every computer), is in a named version, or is only a selection. Lookups give up after 10 seconds and then count as no match. The add-in only reads from the source. It never changes or deletes anything in SDE.

## Look and feel

In the catalog, every item has a "..." button at the right of its row and the same menu on right-click (or the Menu key). The menu lists only what applies to that item, with the main action first ("Add to map" for a layer, "Open in Pro" for a map); double-click or Enter does the main action. The note about signing in to Pro appears only for a layer that is not shared with everyone, and only until one layer has been added.

The ribbon, catalog panel and publish dialog follow Pro's light or dark theme (the choice is read when the pane or dialog opens). While nobody is signed in the ribbon shows only **Sign in**; once signed in it shows Catalog and the Publish buttons (Sign out is in the menu at the right of the account row in the catalog pane, away from the working buttons, because the ribbon cannot pin a button to its right edge). Publishing sends the whole layer by default, with a choice to send only the selected features. A layer filter (definition query) always applies.

Left out for now: item thumbnails. Most portal thumbnails are SVG, which WPF cannot draw, so catalog rows use a type icon instead.

## Server side

Browser sign-in uses the Keycloak client `arcgis-pro-addin` (public, PKCE, loopback redirect). It is optional: an operator turns it on with `ENABLE_ARCGIS_PRO_ADDIN=1` when running `infra/deploy.sh`, which creates the client and adds it to the token allowlist (see `docs/auth-model.md`). Without it, sign in with a personal API key, which works on every portal.

Everything else goes through the existing API: `/api/items`, `/api/ingest/stage`, import jobs, the ArcGIS-compatible FeatureServer, and `/api/users/me/api-keys`.

Pro waits up to 10 minutes for the browser to come back. If the wait ends, or the portal turns the sign-in code down, the message says which and what the portal said, and the pane goes back to the Sign in button. Each sign-in writes its steps (with no token, code or state value) to `%LOCALAPPDATA%\\GratisGIS\\ProAddIn\\signin.log`; attach that file to a report about signing in.

Layers added to a Pro map are plain FeatureServer URLs, so no token is saved in the project. Pro signs in to them itself the first time (user name plus a personal API key as the password, the same prompt it shows for any secured service) and keeps that in its own credential store. Whether Pro renews that sign-in cleanly is something to confirm on the first test.
