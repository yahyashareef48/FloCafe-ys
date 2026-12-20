'use strict';

// Drives the app updating itself in the emulator, the way a store owner would from Settings >
// Updates, and checks that the tablet's data survives. ci-smoke.sh serves the release APK and its
// manifest first. Screenshots go to <out-dir>.
// Usage: node cdp-self-update.cjs <forwarded-devtools-port> <out-dir> <android-update.json>
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { connect } = require('./cdp.cjs');

const PKG = 'com.albaik.pos';
const API = 'http://127.0.0.1:3001/api';
const OWNER = { email: 'owner@ci.example', password: 'CiUpdate123', masterPin: '2468', store: 'CI Update Store' };

const [port, outDir, manifestPath] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const label = `${manifest.versionName} (build ${manifest.versionCode % 10000})`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const adb = (...args) => spawnSync('adb', args, { encoding: 'utf8' }).stdout || '';

let failed = 0;
function check(ok, what, detail) {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` (${detail})`}`);
  return ok;
}

function screenshot(name) {
  fs.writeFileSync(path.join(outDir, name), spawnSync('adb', ['exec-out', 'screencap', '-p']).stdout);
  console.log(`screenshot ${name}`);
}

const pidOf = () => adb('shell', 'pidof', PKG).trim();

function installedVersionCode() {
  const match = /versionCode=(\d+)/.exec(adb('shell', 'dumpsys', 'package', PKG));
  return match ? Number(match[1]) : 0;
}

/** Visible UI nodes from uiautomator, which also sees the system installer dialog. */
function uiNodes() {
  for (let attempt = 0; attempt < 3; attempt++) {
    adb('shell', 'uiautomator', 'dump', '/sdcard/ui.xml');
    const xml = adb('shell', 'cat', '/sdcard/ui.xml');
    if (xml.includes('<hierarchy')) {
      return [...xml.matchAll(/<node [^>]*>/g)].map(([node]) => {
        const attr = (name) => (new RegExp(`${name}="([^"]*)"`).exec(node) || [])[1] || '';
        const b = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(attr('bounds')) || [0, 0, 0, 0, 0];
        return { text: attr('text'), desc: attr('content-desc'), pkg: attr('package'), x: (+b[1] + +b[3]) >> 1, y: (+b[2] + +b[4]) >> 1 };
      });
    }
  }
  return [];
}

async function api(route, body, token) {
  const response = await fetch(`${API}${route}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function waitFor(what, timeoutMs, probe) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await probe().catch(() => undefined);
    if (value) return value;
    await sleep(1000);
  }
  console.log(`gave up waiting for ${what} after ${timeoutMs / 1000}s`);
  return undefined;
}

async function main() {
  const before = installedVersionCode();
  console.log(`installed versionCode ${before}; offered ${manifest.versionCode} (${label})`);
  check(before > 0 && before < manifest.versionCode, 'the installed debug build is older than the offered release', before);

  const setup = await api('/auth/setup/initialize', {
    name: 'CI Owner',
    email: OWNER.email,
    password: OWNER.password,
    business_type: 'restaurant',
    setup_profile: 'empty',
    service_model: 'qsr',
    terms_accepted: true,
    country: 'US',
    store_name: OWNER.store,
    master_pin: OWNER.masterPin,
    owner_approval_pin: '1357',
    owner_approval_pin_confirmation: '1357',
  });
  check(setup.status === 200, 'the store is set up with an owner and a Master PIN', JSON.stringify(setup));

  const page = await connect(port, 'http://127.0.0.1:3001');
  const evaluate = (expression) => page.evaluate(expression);
  const status = () => evaluate('window.electronAPI.getUpdateStatus()');
  const signedIn = await evaluate(`fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(${JSON.stringify({ email: OWNER.email, password: OWNER.password })}) })
    .then((r) => r.json())
    .then((d) => { localStorage.setItem('token', d.access_token); localStorage.setItem('tenant', JSON.stringify(d.tenants[0])); return !!d.access_token; })`);
  check(signedIn === true, 'the owner signs in');
  const shift = await evaluate("fetch('/api/cash-sessions/current', { headers: { Authorization: 'Bearer ' + localStorage.getItem('token') } }).then((r) => r.json())");
  check(shift === null, 'no shift is open', JSON.stringify(shift));
  // Only this test's clicks drive the update; the scheduled check would race them.
  console.log(`setAutoUpdateCheck(false): ${JSON.stringify(await evaluate('window.electronAPI.setAutoUpdateCheck(false)').catch((error) => ({ error: error.message })))}`);
  await evaluate("location.href = '/settings/?tab=updates'; true");
  await sleep(8000);

  const checked = await evaluate('window.electronAPI.checkForUpdates()').catch((error) => ({ error: error.message }));
  console.log(`checkForUpdates: ${JSON.stringify(checked)}`);
  const offered = await waitFor('the update check', 60000, async () => {
    const s = await status();
    return s && !['checking', 'not-checked-yet'].includes(s.status) ? s : undefined;
  });
  console.log(`status after the check: ${JSON.stringify(offered)}`);
  check(['available', 'downloading', 'ready-to-install'].includes(offered?.status) && offered.android?.available?.versionCode === manifest.versionCode,
    'Settings > Updates offers the release build', offered && offered.status);
  await sleep(3000);
  screenshot('01-update-available.png');

  if (offered?.status === 'available') {
    console.log(`downloadUpdate: ${JSON.stringify(await evaluate('window.electronAPI.downloadUpdate()').catch((error) => ({ error: error.message })))}`);
  }
  let sawDownloading = false;
  const ready = await waitFor('the download', 240000, async () => {
    const s = await status();
    if (s?.status === 'downloading' && !sawDownloading) {
      sawDownloading = true;
      console.log(`downloading: ${JSON.stringify(s)}`);
      await sleep(2500);
      screenshot('02-downloading.png');
    }
    return s?.status === 'ready-to-install' ? s : undefined;
  });
  console.log(`status after the download: ${JSON.stringify(ready || (await status().catch(() => null)))}`);
  check(sawDownloading || offered?.status === 'ready-to-install', 'the download shows its progress');
  check(Boolean(ready), 'the download is verified and ready to install');
  await sleep(3000);
  screenshot('03-ready-to-install.png');

  const pidBefore = pidOf();
  const install = await evaluate(
    `Promise.race([window.electronAPI.restartAndInstall(${JSON.stringify(OWNER.masterPin)}), new Promise((r) => setTimeout(() => r({ pending: true }), 20000))])`,
  ).catch((error) => ({ connectionClosed: error.message }));
  console.log(`restartAndInstall: ${JSON.stringify(install)}`);
  check(install?.success === true || Boolean(install?.connectionClosed), 'the Master PIN starts the install', JSON.stringify(install));
  page.close();

  let dialog = false;
  const updated = await waitFor('the new build to be installed', 180000, async () => {
    if (installedVersionCode() === manifest.versionCode) return true;
    const button = uiNodes().find((n) => /packageinstaller/.test(n.pkg) && /^(update|install)$/i.test(n.text || n.desc));
    if (button) {
      if (!dialog) screenshot('04-system-dialog.png');
      dialog = true;
      console.log(`tapping "${button.text}" in ${button.pkg} at ${button.x},${button.y}`);
      adb('shell', 'input', 'tap', String(button.x), String(button.y));
    }
    return false;
  });
  console.log(dialog ? 'Android asked for confirmation; the test tapped Update.' : 'Android installed the update without a confirmation dialog.');
  if (!dialog) screenshot('04-installing-no-dialog.png');
  check(Boolean(updated) && installedVersionCode() === manifest.versionCode, 'Android now has the release versionCode', installedVersionCode());
  console.log(adb('shell', 'dumpsys', 'package', PKG).split('\n').filter((l) => /versionCode=|versionName=|installerPackageName=|updateOwner|lastUpdateTime=/.test(l)).join('\n'));

  const health = await waitFor('the POS server after the update', 120000, async () => (await api('/health')).status === 200);
  const pidAfter = pidOf();
  check(Boolean(health) && pidAfter !== '' && pidAfter !== pidBefore, 'the POS server restarts by itself after the update', `pid ${pidBefore} -> ${pidAfter}`);

  const after = await api('/auth/setup/status').catch((error) => ({ body: { error: error.message } }));
  check(after.body?.needsSetup === false && after.body?.userCount >= 1, 'the store set up before the update is still there', JSON.stringify(after.body));
  const login = await api('/auth/login', { email: OWNER.email, password: OWNER.password }).catch((error) => ({ body: { error: error.message } }));
  check(Boolean(login.body?.access_token), 'the owner still signs in with the same password', login.status);

  adb('shell', 'cmd', 'statusbar', 'expand-notifications');
  await sleep(3000);
  screenshot('05-updated-notification.png');
  const notice = uiNodes().some((n) => n.text.includes(`updated to ${label}`));
  check(notice, `the notification says "Al Baik POS updated to ${label}."`);
  adb('shell', 'cmd', 'statusbar', 'collapse');

  adb('shell', 'am', 'start', '-W', '-n', `${PKG}/.LauncherActivity`);
  await sleep(10000);
  screenshot('06-after-update.png');

  console.log(failed ? `${failed} self-update check(s) failed` : 'all self-update checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.log(`FAIL the self-update run stopped: ${error.stack || error.message}`);
  process.exit(1);
});
