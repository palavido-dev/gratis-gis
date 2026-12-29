#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Release smoke test, run on a booted emulator. Installs the shrunk
# (R8) universal release APK, launches it, and requires the field
# engine to load: that is the part a missing keep rule breaks first
# (QuickJS is reached through JNI). Fails on a crash or a timeout.
# Usage: ci/release-smoke.sh path/to/app-universal-release.apk
set -u
apk="${1:?usage: release-smoke.sh <apk>}"
pkg=org.gratisgis.field

# Whatever an earlier run left on the device (another signing key makes the install fail) goes first.
adb uninstall "$pkg" >/dev/null 2>&1 || true
adb install -r "$apk" || { echo "install failed"; exit 1; }
adb logcat -c
adb shell am start -n "$pkg/.MainActivity" || exit 1

for _ in $(seq 1 45); do
  sleep 2
  log="$(adb logcat -d -s GratisGISField:V AndroidRuntime:E)"
  if echo "$log" | grep -q "field engine loaded"; then
    if adb shell pidof "$pkg" >/dev/null; then
      echo "Release APK started and the field engine loaded."
      exit 0
    fi
    echo "Engine loaded but the app is not running."; echo "$log"; exit 1
  fi
  if echo "$log" | grep -q "field engine failed\|FATAL EXCEPTION"; then
    echo "Release APK failed to start:"; echo "$log"; exit 1
  fi
done
echo "Timed out waiting for the field engine."; adb logcat -d | tail -n 80; exit 1
