#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Runs the instrumented tests on the booted emulator, then pulls the
# screenshots the tests saved (core/testing Screenshots) into
# build/emulator-screenshots, whether the tests passed or not. Gradle
# uninstalls the app after the run, so the screenshots live outside it.
set -u
cd "$(dirname "$0")/.."
adb shell rm -rf /data/local/tmp/gratisgis-screenshots || true
./gradlew --no-daemon --console=plain connectedDebugAndroidTest
status=$?
mkdir -p build/emulator-screenshots
adb pull /data/local/tmp/gratisgis-screenshots/. build/emulator-screenshots/ || true
exit $status
