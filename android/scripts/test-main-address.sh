#!/usr/bin/env bash
# Checks which main device a Screen stays with, on a plain JVM (no device or Android SDK needed).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
javac -Xlint:all -Werror -d "$out" \
  "$here/app/src/main/java/com/albaik/pos/MainAddress.java" \
  "$here/tests/MainAddressCheck.java"
java -ea -cp "$out" com.albaik.pos.MainAddressCheck
