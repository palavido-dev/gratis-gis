# GratisGIS for ArcGIS Pro

An ArcGIS Pro add-in for any GratisGIS portal. Work in progress, not part of any release.

What it does today:

- **Sign in** with the browser (PKCE, like the QGIS plugin), or with a personal API key for accounts that cannot use a browser.
- **GratisGIS Catalog** pane: search and browse the portal's data layers (and maps), add a layer to the active map.
- **Publish layer**: send the selected Pro layer to the portal as a data layer.
- **Publish map**: create a portal map from the active map. Local layers are published first.

What it does not do yet: carry Pro symbology and labels across (portal defaults for now), update or overwrite something already published, make a data collection. See `plan/arcgis-pro-addin-plan.md` in the project files for the phases.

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

1. Open `GratisGIS.ArcGISPro.sln` and build `GratisGIS.ProAddIn` (x64). The build fails if no `.esriAddinX` is written.
2. The build produces `GratisGIS.ProAddIn.esriAddinX`. Double click it, or copy it to `Documents\ArcGIS\AddIns\ArcGISPro\` (Pro loads that folder).
3. In Pro, Project > Add-In Manager should list **GratisGIS**. If Pro refuses it, set Add-In Manager security to "Load all add-ins" while testing; the build is not signed.

The add-in compiles with 0 errors on Pro 3.8 and the 65 client tests pass. It has not been loaded in Pro yet, so whether Pro 3.8 accepts a .NET 8 add-in and the DAML ids are still untested.

## Layers that are already on the portal

When you publish a layer or a map, the add-in checks whether the same SDE or file geodatabase feature class was published before, and by anyone you can see. If it was:

- **Publish layer** warns you that a second copy would not follow edits to the first.
- **Publish map** points the map at the existing portal layer instead of uploading the data again. A box in the publish window ("Use the layers already on the portal") lets you upload new copies instead.

Each layer the add-in publishes from one of these sources is tagged `gg-src:` plus a hash of the portal address and the source (server, instance, database and feature class, or the geodatabase path and feature class). The user name, password, version and connection file are left out, so two people's connections to the same database give the same tag. The tag is not a secret and the portal never sees the server name.

A layer with a filter (definition query), a join, hidden fields, a query layer, or only a selection published is never treated as the whole feature class. The add-in only reads from the source. It never changes or deletes anything in SDE.

## Look and feel

The ribbon, catalog panel and publish dialog follow Pro's light or dark theme (the choice is read when the pane or dialog opens). While nobody is signed in the ribbon shows only **Sign in**; once signed in it shows Catalog, Sign out and the Publish buttons. Publishing sends the whole layer by default, with a choice to send only the selected features. A layer filter (definition query) always applies.

Left out for now: item thumbnails. Most portal thumbnails are SVG, which WPF cannot draw, so catalog rows use a type icon instead.

## Server side

Browser sign-in uses the Keycloak client `arcgis-pro-addin` (public, PKCE, loopback redirect). It is optional: an operator turns it on with `ENABLE_ARCGIS_PRO_ADDIN=1` when running `infra/deploy.sh`, which creates the client and adds it to the token allowlist (see `docs/auth-model.md`). Without it, sign in with a personal API key, which works on every portal.

Everything else goes through the existing API: `/api/items`, `/api/ingest/stage`, import jobs, the ArcGIS-compatible FeatureServer, and `/api/users/me/api-keys`.

Layers added to a Pro map are plain FeatureServer URLs, so no token is saved in the project. Pro signs in to them itself the first time (user name plus a personal API key as the password, the same prompt it shows for any secured service) and keeps that in its own credential store. Whether Pro renews that sign-in cleanly is something to confirm on the first test.
