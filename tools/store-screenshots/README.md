# Store screenshots

The "Store screenshots" workflow (`.github/workflows/store-screenshots.yml`, run by hand) takes the pictures for the
App Store and Google Play listings in the real apps, against the public demo portal: the real basemap, the
"Park Amenities Condition Survey (example)" collection and its photos.

| Platform | Test | Sizes |
| --- | --- | --- |
| Android | `StoreScreenshotsTest` (instrumented) | phone 1440x2560 (16:9), 10 inch tablet |
| iOS | `StoreScreenshotTests` (XCUITest) | iPhone 6.9 inch, iPad 13 inch |

Pictures: `01-collections`, `02-map`, `03-list`, `04-form`, `05-photos`, `06-outbox`. They are workflow artifacts
(`store-screenshots-android-*`, `store-screenshots-ios-*`).

## One-time setup

Add two repository secrets (Settings > Secrets and variables > Actions): `STORE_SHOTS_DEMO_USER` and
`STORE_SHOTS_DEMO_PASSWORD`, the demo's public tester account. They are never written in the repository.

## Notes

- `demo-tokens.mjs` signs in the way the apps do (authorization code with PKCE) without a browser. Android starts from
  those tokens; the iOS test seam does the same login inside the app (`DemoWebAuthenticator`).
- The demo resets nightly at 04:00 UTC from its golden copy. Run outside that hour.
- Emulators and simulators have no real GPS or camera; the photos shown are the ones already on the demo records.
- Nothing is sent to the demo. Android seeds rows straight into the device's outbox. iOS refuses every non-read request inside the app except sign-in
  (`BlockedWritesProtocol`), so the record made for the Outbox picture waits there.
- A picture that cannot be reached is skipped and listed (`missed.txt` on iOS, the job log on Android), the others are
  still taken, and the job then fails. The `zz-stopped-*` pictures show where it stopped.
- The tests are skipped in every other run, so the normal CI jobs are unaffected.
- The portal address is fixed to the demo, and the sign-in code refuses any host outside gratisgis.org.
