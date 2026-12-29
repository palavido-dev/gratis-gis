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
# The app and every test package left on the device by an earlier run go first, so each run starts clean.
for p in $(adb shell pm list packages org.gratisgis | tr -d '\r' | sed 's/^package://'); do
  adb uninstall "$p" >/dev/null 2>&1 || true
done
# GG_SHARD_COUNT and GG_SHARD_INDEX (set by CI) run one slice of the tests: AndroidJUnitRunner's numShards and
# shardIndex. Without them every test runs, as on a developer's machine.
shard=()
if [ -n "${GG_SHARD_COUNT:-}" ]; then
  shard=("-Pandroid.testInstrumentationRunnerArguments.numShards=$GG_SHARD_COUNT" "-Pandroid.testInstrumentationRunnerArguments.shardIndex=${GG_SHARD_INDEX:?}")
fi
# Probe: which tests to run, and a picture of the screen every 5 seconds meanwhile.
mkdir -p build/probe-shots
( i=0; while true; do adb exec-out screencap -p > "build/probe-shots/shot-$(printf %04d $i).png" 2>/dev/null; i=$((i+1)); sleep 5; done ) &
shots=$!
two="org.gratisgis.field.FormTypesTest#aFormWithPageBreaksIsFilledOnePageAtATime,org.gratisgis.field.FormTypesTest#anAudioClipAndAFileAreListedRemovedAndReleasedWithTheRecord"
if [ "${GG_PROBE:-}" = capture ]; then cls="org.gratisgis.field.CaptureTest,$two"; else cls="org.gratisgis.field.FieldLoopTest,$two"; fi
./gradlew --no-daemon --console=plain "${shard[@]}" -PggTestTimeoutMs=120000 "-Pandroid.testInstrumentationRunnerArguments.class=$cls" :app:connectedDebugAndroidTest
status=$?
kill $shots 2>/dev/null || true
mkdir -p build/emulator-screenshots
adb pull /data/local/tmp/gratisgis-screenshots/. build/emulator-screenshots/ || true
exit $status
