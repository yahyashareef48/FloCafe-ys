#!/usr/bin/env bash
# CI smoke test: installs the x86_64 debug APK on a running emulator, waits for the
# on-device servers, and inspects the live POS WebView over Chrome DevTools.
set -uo pipefail
APK="$1"
OUT="${2:-android-smoke}"
RELEASE_APK="${3:-}"
PKG=com.albaik.pos
SCRIPTS="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$OUT"

adb logcat -c || true
adb install -r -g "$APK"
# Stores exempt the POS from battery optimisation, so its one-time prompt stays out of the screenshots.
adb shell dumpsys deviceidle whitelist "+$PKG" > /dev/null
adb shell am start -W -n "$PKG/.MainActivity" --ez albaik.debug.mainMode true
for port in 3001 3002 3003; do adb forward tcp:$port tcp:$port; done

ok=0
for i in $(seq 1 240); do
  if curl -fsS -m 2 http://127.0.0.1:3001/api/health > "$OUT/health.json" 2>/dev/null; then ok=1; echo "health OK after ${i}s"; break; fi
  sleep 1
done

{
  echo "health_ok=$ok"
  for port in 3001 3002 3003; do
    echo "port_${port}=$(curl -s -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1:$port/)"
  done
  echo "kds_standalone=$(curl -s -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1:3002/kds-standalone/)"
  echo "server_standalone=$(curl -s -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1:3003/server-standalone/)"
  echo "--- listening sockets (00000000 = all interfaces, 0100007F = loopback) ---"
  adb shell cat /proc/net/tcp | awk 'NR > 1 && $4 == "0A" { print $2 }'
} | tee "$OUT/summary.txt"

checks=1
if [ "$ok" = 1 ]; then
  # The Bluetooth print check needs the radio on; the emulator has a virtual adapter.
  adb shell cmd bluetooth_manager enable >/dev/null 2>&1 || adb shell svc bluetooth enable >/dev/null 2>&1 || true
  for i in $(seq 1 15); do [ "$(adb shell settings get global bluetooth_on | tr -d '\r')" = 1 ] && break; sleep 1; done
  echo "bluetooth_on=$(adb shell settings get global bluetooth_on | tr -d '\r')"
  sleep 10
  pid="$(adb shell pidof "$PKG" | tr -d '\r')"
  adb forward tcp:9222 "localabstract:webview_devtools_remote_${pid}"
  node "$SCRIPTS/cdp-check.cjs" 9222 | tee "$OUT/webview-checks.txt"
  checks=${PIPESTATUS[0]}
fi

echo "--- Receipt formatting steps reached on the device ---"
adb shell run-as "$PKG" cat no_backup/flo-data/logs/format-probe.log 2>&1 | tee "$OUT/format-probe.log" || true

update_checks=0
if [ "$checks" = 0 ] && [ -n "$RELEASE_APK" ]; then
  echo "--- The app updates itself to the release APK and keeps the tablet's data ---"
  update_checks=1
  proof="$OUT/self-update"
  serve="$(mktemp -d)"
  mkdir -p "$proof"
  # Kept for the native crash report at the end; the update check reads a fresh log.
  adb logcat -d > "$OUT/logcat-before-update.txt" || true
  adb logcat -c || true
  # The runner stands in for GitHub Releases, reached from the device through adb reverse.
  update_port=8765
  cp "$RELEASE_APK" "$serve/"
  node "$SCRIPTS/make-update-manifest.cjs" --repo "${GITHUB_REPOSITORY:-yahyashareef48/FloCafe-ys}" \
    --tag "android-v$(node -p "require('$SCRIPTS/../../package.json').version")" --base-url "http://127.0.0.1:$update_port" \
    --out "$serve/android-update.json" "$serve/$(basename "$RELEASE_APK")" > /dev/null
  cp "$serve/android-update.json" "$proof/android-update.json"
  node "$SCRIPTS/update-server.cjs" "$serve" "$update_port" --rate 4000000 --drop-after 8000000 > "$proof/update-server.log" 2>&1 &
  server=$!
  adb reverse "tcp:$update_port" "tcp:$update_port"
  # Debuggable builds read this override; release builds only use the GitHub URL.
  adb shell "run-as $PKG sh -c 'mkdir -p files && echo http://127.0.0.1:$update_port/android-update.json > files/update-manifest-url'"
  adb shell appops set "$PKG" REQUEST_INSTALL_PACKAGES allow
  adb shell rm -f /sdcard/self-update-*.mp4 /sdcard/self-update-stop
  # screenrecord stops at 3 minutes, so record in pieces until told to stop.
  # shellcheck disable=SC2016 # expanded by the device shell
  adb shell 'i=1; while [ ! -f /sdcard/self-update-stop ] && [ $i -le 5 ]; do screenrecord --bit-rate 600000 --time-limit 170 /sdcard/self-update-$i.mp4; i=$((i+1)); done' > /dev/null 2>&1 &
  recorder=$!
  sleep 2
  pid="$(adb shell pidof "$PKG" | tr -d '\r')"
  adb forward tcp:9224 "localabstract:webview_devtools_remote_${pid}"
  node "$SCRIPTS/cdp-self-update.cjs" 9224 "$proof" "$serve/android-update.json" | tee "$proof/checks.txt"
  update_checks=${PIPESTATUS[0]}
  adb shell touch /sdcard/self-update-stop
  adb shell pkill -INT screenrecord || true
  sleep 3
  wait "$recorder" || true
  for video in $(adb shell ls /sdcard/ | tr -d '\r' | grep '^self-update-.*\.mp4$'); do adb pull "/sdcard/$video" "$proof/" > /dev/null; done
  kill "$server" || true
  if grep -q '"dropped":true' "$proof/update-server.log" && grep -q '"status":206' "$proof/update-server.log"; then
    echo "PASS the download resumed with a Range request after the connection dropped"
  else
    echo "FAIL the download did not resume after the dropped connection"
    update_checks=1
  fi
  adb logcat -d > "$OUT/logcat-release.txt" || true
  if grep -q 'Schema up to date' "$OUT/logcat-release.txt" && ! grep -q 'Schema: v0' "$OUT/logcat-release.txt"; then
    echo "PASS the updated app opened the existing database"
  else
    echo "FAIL the updated app did not reuse the existing database"
    grep -E 'AlBaikNode.*\[DB\]' "$OUT/logcat-release.txt" | head -20
    update_checks=1
  fi
  ls -la "$proof"
  # Back to the debug build (same key, one build lower) for the checks below, which use debug-only launch options.
  adb install -r -d "$APK" || update_checks=1
fi

crash_checks=1
if [ "$checks" = 0 ]; then
  echo "--- A crash leaves a report in Documents/AlBaikPOS/logs ---"
  wait_health() { for i in $(seq 1 120); do curl -fsS -m 2 http://127.0.0.1:3001/api/health > /dev/null 2>&1 && return 0; sleep 1; done; return 1; }
  logs=/sdcard/Documents/AlBaikPOS/logs
  adb shell rm -rf "$logs"
  adb shell am start -W -n "$PKG/.LauncherActivity" > /dev/null
  wait_health
  # By pid: the package name also matches the WebView renderer, which the app survives.
  adb shell am crash "$(adb shell pidof "$PKG" | tr -d '\r')"
  sleep 3
  adb shell am start -W -n "$PKG/.LauncherActivity" > /dev/null
  wait_health
  sleep 3
  adb shell ls "$logs" | tee "$OUT/crash-logs.txt"
  adb shell 'cat '"$logs"'/exit-*.txt' > "$OUT/exit-report.txt" 2>/dev/null || true
  head -n 8 "$OUT/exit-report.txt"
  if grep -q '^crash-' "$OUT/crash-logs.txt" && grep -q '^exit-' "$OUT/crash-logs.txt" && grep -q 'End of the POS server log' "$OUT/exit-report.txt" \
    && grep -q 'bluetooth: connecting to 00:11:22:AA:BB:CC' "$OUT/exit-report.txt" && grep -q 'printViaUSB called' "$OUT/exit-report.txt"; then
    echo "PASS a crash is saved, and the next start records how the app ended with the printing steps and server log"
    crash_checks=0
  else
    echo "FAIL no crash report was saved"
  fi
  curl -fsS -m 5 http://127.0.0.1:3001/api/health > /dev/null || { echo "FAIL the POS server did not come back after the crash"; crash_checks=1; }
  adb shell am force-stop "$PKG"
fi

# The self-update check above set up the store this signs in to.
vpn_checks=0
if [ "$crash_checks" = 0 ] && [ -n "$RELEASE_APK" ]; then
  echo "--- Settings offers the tablet's private-VPN address to devices outside the store ---"
  # Stands in for the VPN app: another interface holding an address from the range VPNs use.
  adb shell 'su 0 sh -c "ip link add dummy0 type dummy 2>/dev/null; ip addr add 100.101.102.103/32 dev dummy0; ip link set dummy0 up; ip -4 addr"'
  adb shell am start -W -n "$PKG/.LauncherActivity" > /dev/null
  wait_health
  pid="$(adb shell pidof "$PKG" | tr -d '\r')"
  adb forward tcp:9225 "localabstract:webview_devtools_remote_${pid}"
  node "$SCRIPTS/cdp-vpn-address.cjs" 9225 100.101.102.103 "$OUT/vpn-address.png" | tee "$OUT/vpn-checks.txt"
  vpn_checks=${PIPESTATUS[0]}
fi

screen_checks=0
# Runs a Screen against a stand-in main device on the CI host, then takes that device away and back.
screen_check() {
  local host="$1" name="$2" bind="$3" log="$OUT/fake-main-$2.log" fake pid before after
  echo "--- Screen mode with its main device at $host ---"
  node "$SCRIPTS/fake-main-server.cjs" 3902 "$bind" > "$log" 2>&1 &
  fake=$!
  sleep 1
  # A running Screen would only be brought to the front, with the address it already has.
  adb shell am force-stop "$PKG"
  adb shell am start -W -n "$PKG/.LauncherActivity" --es albaik.debug.screen "KITCHEN,$host,3902"
  sleep 8
  pid="$(adb shell pidof "$PKG" | tr -d '\r')"
  adb forward tcp:9223 "localabstract:webview_devtools_remote_${pid}"
  node "$SCRIPTS/cdp-screen-check.cjs" 9223 "http://$host:3902" | tee "$OUT/screen-checks-$name.txt"
  [ "${PIPESTATUS[0]}" = 0 ] || screen_checks=1
  adb exec-out screencap -p > "$OUT/screen-mode-$name.png" || true

  echo "--- The Screen reconnects when the main device comes back ---"
  kill "$fake"
  sleep 50
  adb exec-out screencap -p > "$OUT/screen-reconnecting-$name.png" || true
  before="$(grep -c 'GET /kds-standalone/ page' "$log")"
  node "$SCRIPTS/fake-main-server.cjs" 3902 "$bind" >> "$log" 2>&1 &
  fake=$!
  sleep 15
  after="$(grep -c 'GET /kds-standalone/ page' "$log")"
  adb exec-out screencap -p > "$OUT/screen-reconnected-$name.png" || true
  kill "$fake"
  echo "page requests before=$before after=$after"
  if [ "$after" -gt "$before" ]; then
    echo "PASS the Screen reloaded the page from $host after the main device returned"
  else
    echo "FAIL the Screen did not reload the page after the main device returned"
    screen_checks=1
  fi
}
if [ "$checks" = 0 ]; then
  screen_check 10.0.2.2 wifi 127.0.0.1
  # An address from the private-VPN range, routed to the CI host.
  sudo ip addr add 100.101.102.104/32 dev lo
  screen_check 100.101.102.104 vpn 100.101.102.104
else
  screen_checks=1
fi

adb exec-out screencap -p > "$OUT/screen.png" || true
adb logcat -d > "$OUT/logcat-full.txt" || true
grep -E 'AlBaik|AndroidRuntime|FATAL|Fatal signal|DEBUG +:|ActivityManager.*com\.albaik\.pos|libc +:.*com\.albaik' "$OUT/logcat-full.txt" | grep -v s_glBindAttribLocation > "$OUT/logcat-app.txt" || true
tail -n 120 "$OUT/logcat-app.txt"
for log in "$OUT/logcat-before-update.txt" "$OUT/logcat-full.txt"; do
  [ -f "$log" ] && grep -q 'Fatal signal' "$log" || continue
  echo "--- Native crash in the app process ($(basename "$log")) ---"
  grep -E 'Fatal signal|F DEBUG|F libc' "$log" | head -n 120
done

for port in 3001 3002 3003; do
  hex="$(printf '%04X' $port)"
  grep -q "00000000:$hex" "$OUT/summary.txt" || { echo "port $port is not listening on all interfaces"; exit 1; }
done
[ "$ok" = 1 ] && [ "$checks" = 0 ] && [ "$update_checks" = 0 ] && [ "$crash_checks" = 0 ] && [ "$vpn_checks" = 0 ] && [ "$screen_checks" = 0 ]
