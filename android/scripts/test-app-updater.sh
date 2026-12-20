#!/usr/bin/env bash
# Runs the self-update decision and resumable-download checks on a plain JVM (no device or Android SDK needed).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
javac -Xlint:all -Werror -d "$out" \
  "$here/app/src/main/java/com/albaik/pos/UpdateChecks.java" \
  "$here/app/src/main/java/com/albaik/pos/UpdateDownload.java" \
  "$here/tests/AppUpdaterCheck.java"
java -ea -cp "$out" com.albaik.pos.AppUpdaterCheck
