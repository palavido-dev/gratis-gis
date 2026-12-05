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
