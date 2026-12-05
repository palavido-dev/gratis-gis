# GratisGIS Field for iOS (spike)

A minimal SwiftUI app that proves the iOS loop end to end: it loads the same
field engine bundle the Android app runs (`packages/field-engine`) into
JavaScriptCore, checks its hash, answers one real call, runs the shared form
conformance cases in its unit tests, and ships to TestFlight from a GitHub
macOS runner. It is not the field app yet. Plan: `plan/ios-field-app-plan.md`
in the project files. Signing setup: `docs/operations/ios-signing.md`.

There is no Mac on the project. CI is the build machine.

## Layout

- `project.yml`: XcodeGen spec. The `.xcodeproj` is generated, never committed.
- `GratisFieldSpike/FieldEngine.swift`: the engine host, about 150 lines. It
  decides nothing; it checks the bundle's SHA-256 against `engine-version.json`
  and calls `GratisFieldEngine.call(name, argsJson)`.
- `GratisFieldSpike/ContentView.swift`: the one screen.
- `GratisFieldSpikeTests/EngineTests.swift`: the 31 conformance cases through
  JavaScriptCore, the third engine after V8 (web) and QuickJS (Android).
- Bundle id `org.gratisgis.field`, display name "GratisGIS Field", iOS 16 and up.

## Building (CI does this; with a Mac you can too)

```
pnpm --filter @gratis-gis/field-engine build
mkdir -p clients/ios/GratisFieldSpike/Resources
cp packages/field-engine/dist/gratis-field-engine.js packages/field-engine/dist/engine-version.json clients/ios/GratisFieldSpike/Resources/
cd clients/ios && xcodegen generate
xcodebuild test -project GratisFieldSpike.xcodeproj -scheme GratisFieldSpike \
  -destination 'platform=iOS Simulator,name=iPhone 16' CODE_SIGNING_ALLOWED=NO
```

The engine files are copied in, not committed (`.gitignore`), so the app can
never ship a stale engine.
