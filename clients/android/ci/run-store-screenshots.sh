#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Store listing screenshots from the public demo (workflow "Store screenshots"). Runs on the booted emulator:
# signs in to the demo as its public tester account (user and password in GG_DEMO_USER / GG_DEMO_PASSWORD, from
# repository secrets), puts the session on the device, makes the status bar tidy, runs StoreScreenshotsTest and
# pulls the pictures into build/store-screenshots.
set -u
cd "$(dirname "$0")/.."
PORTAL="https://demo.gratisgis.org"

# The tokens go from the script straight into a file on the emulator: not on the runner's disk, not in the log.
set -o pipefail
node ../../tools/store-screenshots/demo-tokens.mjs --portal "$PORTAL" | adb shell 'cat > /data/local/tmp/gg-demo-tokens.json' || exit 1
set +o pipefail
adb shell chmod 644 /data/local/tmp/gg-demo-tokens.json

# A clean status bar for the pictures: 9:41, full battery, full signal, no notification icons.
adb shell settings put global sysui_demo_allowed 1
for cmd in \
  "-e command enter" \
  "-e command clock -e hhmm 0941" \
  "-e command battery -e level 100 -e plugged false" \
  "-e command network -e wifi show -e level 4 -e fully true" \
  "-e command network -e mobile show -e datatype none -e level 4" \
  "-e command notifications -e visible false"; do
  # shellcheck disable=SC2086
  adb shell am broadcast -a com.android.systemui.demo $cmd > /dev/null || true
done

# Location services on (the app only needs its permission, which the test grants).
adb shell settings put secure location_mode 3 || true
# A slow emulator makes the launcher "not respond"; its dialog would take the app's focus mid-run.
adb shell settings put global hide_error_dialogs 1 || true
# The demo data is around Harrisonburg: put the emulator there so a record is not thousands of miles away.
adb emu geo fix -78.8689 38.4496 || true
# One fix was not enough on the tablet emulator ("Waiting for GPS fix"): send it again every few seconds while the test runs.
( while true; do adb emu geo fix -78.8689 38.4496 > /dev/null 2>&1 || true; sleep 5; done ) &
GEO_PID=$!
adb shell rm -rf /data/local/tmp/gratisgis-screenshots || true
adb logcat -G 16M || true
adb logcat -c || true
./gradlew --no-daemon --console=plain :app:connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=org.gratisgis.field.StoreScreenshotsTest \
  -Pandroid.testInstrumentationRunnerArguments.storeShots=1 \
  -PggTestTimeoutMs=1500000 \
  "-Pandroid.testInstrumentationRunnerArguments.portalUrl=$PORTAL"
status=$?
kill "$GEO_PID" 2>/dev/null || true
mkdir -p build/store-screenshots
# The test logs each step's screen tree and a few facts under the tag StoreShots; keep them with the pictures.
adb logcat -d -s StoreShots:W InView:W > build/store-screenshots/storeshots-log.txt || true
adb pull /data/local/tmp/gratisgis-screenshots/. build/store-screenshots/ || true
adb shell rm -f /data/local/tmp/gg-demo-tokens.json || true
exit $status
