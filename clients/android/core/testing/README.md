# :core:testing

The fixture portal, fake sign-in tokens and the screenshot helper. Nothing here
ships in the APK.

## What is in it

- `FixturePortal`: a Ktor `MockEngine` that serves recorded JSON for one portal.
  Hand `portal.engine()` to `PortalClient` or `AuthSession` (both already take an
  engine) and they run unchanged, with no network.
- `FixtureTokens`: an unsigned JWT and a `TokenSet` that does not expire, so a
  test can start signed in.
- `Screenshots.captureScreen(name)`: saves the emulator screen as a PNG in
  `/data/local/tmp/gratisgis-screenshots`; the CI `Android emulator` job pulls
  that folder and uploads it as the `android-emulator-screenshots-0` and `-1` artifacts (one per shard).
- `src/main/resources/fixtures/`: the recorded JSON and the PMTiles basemap.

## What the portal serves

One `data_collection` ("Fixture field survey") over one map and one v3 data
layer with three sublayers (`points`, `lines`, `polygons`, one feature each).
The point layer is bound to a form with text, integer, single choice, date and
photo questions. One offline area has a ready package, which is the small
PMTiles file (`basemap.pmtiles`, about 3 KB, vector tiles for zoom 8 to 14 over
the fixture extent: a water polygon, a road and a town label). The portal also
answers the feature insert, presign, presigned PUT, attachment, queue manifest,
OIDC discovery and token routes.

Every request is recorded in `portal.requests`, so a test can assert on order
and headers. `portal.failNext("/features", 500)` refuses the next matching
request; `portal.networkDown = true` makes every request fail like a dead
connection. `portal.reset()` clears all of it.

Edits: a PATCH or DELETE of a feature answers the new head
(`obs-after-<globalId>`). `portal.conflictNext(globalId, currentJson)` makes
the next one answer 409 `feature-conflict` with that `current` version (or
`"null"` for deleted in between), and `portal.setLiveFeature(globalId,
featureJson)` is what the single-feature lookup (`?entity=`) returns, which the
re-apply probe reads.

## Adding a fixture

1. Get the real response. Call a real portal (a throwaway org on a dev install
   is fine), or read the controller in `apps/portal-api/src` and the type in
   `packages/shared-types`. Do not write a shape from memory: the JVM test
   `FixturePortalTest` decodes the fixture through the app's own models and
   will catch a drift, but only for the routes it covers.
2. Strip anything personal, and write absolute URLs as `{{BASE}}/...`; the
   portal replaces `{{BASE}}` with its base URL when it serves a JSON body.
3. Save the file under `src/main/resources/fixtures/`.
4. Add a route in `FixturePortal.route` or `itemsRoute`, and a case in
   `FixturePortalTest` that reads it through `PortalClient`.
5. Keep binary fixtures small (a few hundred KB at most). The PMTiles file is
   built by `tools/build_fixture_pmtiles.py` (`pip install pmtiles
   mapbox-vector-tile`); change the script and rebuild rather than editing the
   file.

## Using it in an emulator test

The app exposes a test seam, `FieldApplication.useTestPortal(...)`. In
`clients/android/app/src/androidTest`, `FixtureSession.install()` clears the
database, points the app at the fixture and (by default) starts signed in:

```kotlin
FixtureSession.install(signedIn = true)
val scenario = ActivityScenario.launch(MainActivity::class.java)
```

`FixtureSession` needs `FieldApplication` and `MainActivity`, so it lives in
`app/src/androidTest` (`:core:testing` cannot depend on `:app`). App-level
emulator tests that launch `MainActivity` against the fixture go there, in a new
test class per brief. Feature modules test their own composables directly with
`fieldComposeRule()` (in `app/src/androidTest/.../ComposeRules.kt`; a module that has no such helper should copy it: the rule gets a standard test dispatcher so screen effects come back to the main thread, and the test waits with `fieldSettle()`, never a bare `waitForIdle()`), and hand `PortalClient` or `AuthSession` a
`portal.engine()` where they need the network.
