# GratisGIS Field for iOS

The native iOS field app: SwiftUI, with the same rules engine as Android
(`packages/field-engine`, run in JavaScriptCore). It looks and behaves like the
Android app and the PWA field theme. Plan and slice order are in the project
files (`plan/ios-field-app-plan.md`, `plan/ios-slices.md`). Signing and
TestFlight setup: `docs/operations/ios-signing.md`.

There is no Mac on the project. CI is the build machine.

## Layout

- `project.yml`: XcodeGen spec. The `.xcodeproj` is generated, never committed.
- `GratisField/Core/FieldEngine.swift`: the engine host. It decides nothing; it
  checks the bundle's SHA-256 against `engine-version.json` and calls
  `GratisFieldEngine.call(name, argsJson)`.
- `GratisField/Design/`: colour, spacing, radius and type tokens, and the shared
  components (buttons, banner, chip, list row). Same values as Android's
  `core/design`; `ThemeTests` asserts the contrast ratios.
- `GratisField/Navigation/`: the destinations and the router. Collections is
  home; there is no tab bar.
- `GratisField/Screens/`: screens. Those a later slice builds are placeholders.
- `GratisField/Settings/AppSettings.swift`: the Account preferences.
- `GratisField/Localizable.xcstrings`: **generated**, see below.
- `GratisFieldTests/`: unit tests, including all 31 form conformance cases run
  through JavaScriptCore.
- Bundle id `org.gratisgis.field`, display name "GratisGIS Field", iOS 16 and up.

## Strings

Copy is shared with Android: one key, the same words in English, French,
Spanish, German and Brazilian Portuguese. The catalog is generated from every
Android module's `res/values*/strings.xml`:

```
python3 clients/ios/tools/android_strings_to_xcstrings.py          # regenerate
python3 clients/ios/tools/android_strings_to_xcstrings.py --check  # CI runs this
```

Add or change a string on Android, regenerate, and commit both. Use the key in
Swift as `Text("signin_button")` or `String(localized: "signin_button")`.

## Building (CI does this; with a Mac you can too)

```
pnpm --filter @gratis-gis/field-engine build
mkdir -p clients/ios/GratisField/Resources
cp packages/field-engine/dist/gratis-field-engine.js packages/field-engine/dist/engine-version.json clients/ios/GratisField/Resources/
cd clients/ios && xcodegen generate
xcodebuild test -project GratisField.xcodeproj -scheme GratisField \
  -destination 'platform=iOS Simulator,name=iPhone 17' CODE_SIGNING_ALLOWED=NO
```

The engine files are copied in, not committed (`.gitignore`), so the app can
never ship a stale engine.

## Swift packages

`project.yml` pins GRDB with `exactVersion`, because `Package.resolved` is not
committed (the project file is generated). To bump it, change the version in
`project.yml`, run the "iOS field app" workflow on the pull request, and merge
only when the simulator tests pass.

## Simulator UI tests (seeing the app run before a build goes to Matt)

`GratisFieldUITests` drives the real app in the iOS simulator with XCUITest, on a GitHub macOS runner, against a
fixture portal. It is the iOS counterpart of the Android emulator job and uses the same recorded JSON
(`clients/android/core/testing/.../fixtures`), so both apps are tested against one portal. The job is `UI tests on a
simulator` in `.github/workflows/ios-spike.yml`; it runs on every pull request that touches `clients/ios`.

What it covers today (`GratisFieldUITests/FieldFlowTests.swift`): sign in, open a collection that is not downloaded
(live map from the portal's vector tiles), tap a feature on the live map, the form's Attachments section, a layer
switched off staying off after a trip to the Outbox, and submit then sync through the Outbox. What it cannot cover:
the simulator has no camera and no real GPS, so photos and receiver accuracy still need a phone.

How it is wired:

- **Fixture portal**: `ci/fixture-portal.mjs`, plain Node, https on `localhost:8443`. It answers the same routes as
  Android's `FixturePortal.kt`, plus the layers' `.mvt` tiles (cut from the recorded GeoJSON), and logs every request.
  Test hooks under `/__fixture/` (`requests`, `reset`, `fail`, `set`) let a test assert on what the app sent or make
  the portal refuse something. A real portal stack (Docker) is not used: macOS runners cannot run Docker, and a
  fixed fixture keeps the flows deterministic.
- **Trust**: CI makes a throwaway certificate and adds it to the simulator's keychain
  (`xcrun simctl keychain <udid> add-root-cert`), so the app talks https like it does to a real portal. Nothing in
  the app relaxes its https rule.
- **Test seam** (`GratisField/Core/UITestSeam.swift`, Debug builds only, switched on by `GG_UITEST=1`): every
  launch starts clean, and a stand-in answers the system sign-in sheet (which a test cannot drive). Discovery,
  PKCE, the state check and the token exchange still run against the fixture. The Release archive that goes to
  TestFlight compiles the seam out.
- **Known bugs**: a test for a bug that is still open is wrapped in `XCTExpectFailure(..., strict: false)` with the
  bug named. The run stays green while it is open and the test passes once it is fixed; then delete the wrapper.

### Using the screenshots

Every test takes a shot at each step (`NN-<Class>-<step>.png`, with a text dump of the screen's element tree next to
it), plus one at the end, so a failed run still shows how far it got. They come out two ways:

- **`ci-screenshots` branch** (readable from a cloud thread, which cannot download Actions artifacts): small JPEGs in
  `ios-ui/pr-<number>/` (or `ios-ui/<branch>` for a push), replaced on each run, with `result.txt` (per test
  pass or fail, assertion messages, the portal requests) and `element-trees.tgz`. From a cloud thread:
  `git fetch origin ci-screenshots` then `git show FETCH_HEAD:ios-ui/pr-1234/result.txt`, or
  `git worktree add /tmp/shots FETCH_HEAD` and Read the `.jpg` files. Fork pull requests are skipped (no write token).
- **Actions artifact `ios-ui-screenshots`** (full size PNGs, the app log), and `ios-ui-test-results` (the
  `.xcresult`), for anyone who can open the run page.

An iOS slice that changes what a screen does should add or extend a flow in `FieldFlowTests.swift`, look at the
screenshots of its own pull request before asking Matt to test a TestFlight build, and fix what they show first.
A screen needs an `accessibilityIdentifier` (or a stable label) for a test to find it; add one when you add a control.

Run it on a Mac by hand: start the portal with a certificate you trust in the simulator (see the job for the
openssl and `simctl keychain` lines), then
`xcodebuild test -project GratisField.xcodeproj -scheme GratisFieldUI -destination 'platform=iOS Simulator,name=iPhone 17'`.

## License

AGPL-3.0-or-later, like the rest of the repository, plus an additional
permission that lets the app be distributed through Apple's App Store. See
[APP-STORE-EXCEPTION.md](./APP-STORE-EXCEPTION.md). Only the owner and signed
CLA contributors may change this folder (see
[docs/legal/PROTECTED-PATHS.md](../../docs/legal/PROTECTED-PATHS.md)).
