'use strict';

// Checks android/scripts/make-update-manifest.cjs with dummy APKs and a stand-in aapt2, and its
// "newer than the published release" guard against a local server. Run: node --test <this file>.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test } = require('node:test');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'make-update-manifest.cjs');
const { parseBadging, buildManifest, assertNewerThanPublished, readApk } = require(SCRIPT);

const AAPT2_BADGING = `package: name='com.albaik.pos' versionCode='313000048' versionName='3.13.0' platformBuildVersionName='16' platformBuildVersionCode='36' compileSdkVersion='36' compileSdkVersionCodename='16'
minSdkVersion:'24'
targetSdkVersion:'36'
uses-permission: name='android.permission.INTERNET'
application-label:'Al Baik POS'
application: label='Al Baik POS' icon='res/mipmap-mdpi-v4/ic_launcher.png'
launchable-activity: name='com.albaik.pos.LauncherActivity'  label='' icon=''
supports-screens: 'small' 'normal' 'large' 'xlarge'
native-code: 'x86_64'
`;

/** Dummy APKs plus an aapt2 stand-in that answers from the file name: NAME__key=value,... .apk */
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-manifest-'));
  const aapt2 = path.join(dir, 'aapt2');
  fs.writeFileSync(
    aapt2,
    `#!/usr/bin/env node
const name = require('path').basename(process.argv[4]);
const o = Object.fromEntries((name.split('__')[1] || '').replace(/\\.apk$/, '').split(',').filter(Boolean).map((kv) => kv.split('=')));
const abi = o.abi === undefined ? (name.match(/AlBaikPOS-([^-]+(?:-v8a)?)-/) || [])[1] : o.abi;
const lines = [
  "package: name='" + (o.pkg || 'com.albaik.pos') + "' versionCode='" + (o.code || '313000048') + "' versionName='" + (o.name || '3.13.0') + "' compileSdkVersion='36'",
  "minSdkVersion:'" + (o.min || '24') + "'",
  "targetSdkVersion:'36'",
];
if (o.debug) lines.push('application-debuggable');
if (abi) lines.push('native-code: ' + abi.split('+').map((a) => "'" + a + "'").join(' '));
console.log(lines.join('\\n'));
`,
  );
  fs.chmodSync(aapt2, 0o755);
  const apk = (name, bytes = 4096) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, crypto.randomBytes(bytes));
    return file;
  };
  return { dir, aapt2, apk };
}

function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

test('parses aapt2 and aapt badging', () => {
  assert.deepEqual(parseBadging(AAPT2_BADGING), {
    packageName: 'com.albaik.pos',
    versionCode: 313000048,
    versionName: '3.13.0',
    minSdk: 24,
    abis: ['x86_64'],
    debuggable: false,
  });
  const legacy = parseBadging("package: name='com.albaik.pos' versionCode='7' versionName='1.0'\nsdkVersion:'21'\napplication-debuggable\nnative-code: 'arm64-v8a' 'x86_64'\n");
  assert.equal(legacy.minSdk, 21);
  assert.equal(legacy.debuggable, true);
  assert.deepEqual(legacy.abis, ['arm64-v8a', 'x86_64']);
  assert.throws(() => parseBadging('nothing here'), /no package line/);
});

test('describes both release APKs with their real hash and size', () => {
  const { aapt2, apk } = fixture();
  const arm = apk('AlBaikPOS-arm64-v8a-release.apk', 5000);
  const x86 = apk('AlBaikPOS-x86_64-release.apk', 7000);
  const manifest = buildManifest({
    apks: [readApk(arm, aapt2), readApk(x86, aapt2)],
    repo: 'yahyashareef48/FloCafe-ys',
    tag: 'android-v3.13.0',
    releaseDate: new Date('2026-12-20T12:00:00.123Z'),
  });
  assert.deepEqual(Object.keys(manifest), ['schema', 'packageName', 'versionName', 'versionCode', 'minSdk', 'releaseDate', 'notesUrl', 'apks']);
  assert.deepEqual(manifest, {
    schema: 1,
    packageName: 'com.albaik.pos',
    versionName: '3.13.0',
    versionCode: 313000048,
    minSdk: 24,
    releaseDate: '2026-12-20T12:00:00Z',
    notesUrl: 'https://github.com/yahyashareef48/FloCafe-ys/releases/tag/android-v3.13.0',
    apks: {
      'arm64-v8a': {
        url: 'https://github.com/yahyashareef48/FloCafe-ys/releases/download/android-v3.13.0/AlBaikPOS-arm64-v8a-release.apk',
        sha256: sha256(arm),
        size: 5000,
      },
      x86_64: {
        url: 'https://github.com/yahyashareef48/FloCafe-ys/releases/download/android-v3.13.0/AlBaikPOS-x86_64-release.apk',
        sha256: sha256(x86),
        size: 7000,
      },
    },
  });
  assert.match(manifest.apks.x86_64.sha256, /^[0-9a-f]{64}$/);
});

test('points at another server for the emulator test', () => {
  const { aapt2, apk } = fixture();
  const manifest = buildManifest({
    apks: [readApk(apk('AlBaikPOS-x86_64-release.apk'), aapt2)],
    repo: 'o/r',
    tag: 'android-v3.13.0',
    baseUrl: 'http://127.0.0.1:8765/',
  });
  assert.equal(manifest.apks.x86_64.url, 'http://127.0.0.1:8765/AlBaikPOS-x86_64-release.apk');
});

test('refuses APKs that must not be published', () => {
  const { aapt2, apk } = fixture();
  const make = (...names) => () =>
    buildManifest({ apks: names.map((n) => readApk(apk(n), aapt2)), repo: 'o/r', tag: 'android-v3.13.0' });
  assert.throws(make('AlBaikPOS-x86_64-debug__debug=1.apk'), /debug build/);
  assert.throws(make('AlBaikPOS-x86_64-release__pkg=com.other.apk'), /not com\.albaik\.pos/);
  assert.throws(make('AlBaikPOS-arm64-v8a-release.apk', 'AlBaikPOS-x86_64-release__code=313000049.apk'), /versionCode/);
  assert.throws(make('AlBaikPOS-arm64-v8a-release.apk', 'AlBaikPOS-x86_64-release__min=26.apk'), /minSdk/);
  assert.throws(make('AlBaikPOS-x86_64-release__abi=.apk'), /exactly one ABI, found none/);
  assert.throws(make('AlBaikPOS-x86_64-release__abi=x86_64+arm64-v8a.apk'), /exactly one ABI/);
  assert.throws(make('AlBaikPOS-x86_64-release.apk', 'copy__abi=x86_64.apk'), /Two APKs for x86_64/);
  assert.throws(make('AlBaikPOS-x86_64-release__code=0.apk'), /no usable versionCode/);
  assert.throws(() => buildManifest({ apks: [], repo: 'o/r', tag: 'android-v3.13.0' }), /No APKs/);
});

test('needs a tag that names the APK version', () => {
  const { aapt2, apk } = fixture();
  const apks = [readApk(apk('AlBaikPOS-x86_64-release.apk'), aapt2)];
  assert.throws(() => buildManifest({ apks, repo: 'o/r', tag: 'android-v3.12.0' }), /use android-v3\.13\.0/);
  assert.throws(() => buildManifest({ apks, repo: 'o/r', tag: 'v3.13.0' }), /does not match/);
  assert.throws(() => buildManifest({ apks, repo: 'not a repo', tag: 'android-v3.13.0' }), /Not a GitHub repository/);
  assert.equal(buildManifest({ apks, repo: 'o/r', tag: 'android-v3.13.0-2' }).notesUrl, 'https://github.com/o/r/releases/tag/android-v3.13.0-2');
});

test('the release guard allows a first release and refuses a code that is not higher', async () => {
  const published = { status: 404, body: '' };
  const { server, url } = await serve((req, res) => {
    if (req.url === '/latest/download/android-update.json') {
      res.writeHead(302, { Location: '/download/android-v3.12.0/android-update.json' });
      res.end();
      return;
    }
    res.writeHead(published.status, { 'Content-Type': 'application/json' });
    res.end(published.body);
  });
  const latest = `${url}/latest/download/android-update.json`;
  try {
    assert.equal(await assertNewerThanPublished(313000048, latest), null, 'a 404 means no release yet');
    published.status = 200;
    published.body = JSON.stringify({ schema: 1, versionCode: 313000040 });
    assert.equal(await assertNewerThanPublished(313000048, latest), 313000040, 'a lower published code passes');
    published.body = JSON.stringify({ schema: 1, versionCode: 313000048 });
    await assert.rejects(assertNewerThanPublished(313000048, latest), /not greater than the published 313000048/);
    published.body = JSON.stringify({ schema: 1, versionCode: 313009999 });
    await assert.rejects(assertNewerThanPublished(313000048, latest), /not greater/);
    published.body = JSON.stringify({ schema: 1 });
    await assert.rejects(assertNewerThanPublished(313000048, latest), /no versionCode/);
    published.status = 500;
    await assert.rejects(assertNewerThanPublished(313000048, latest), /HTTP 500/);
  } finally {
    server.close();
  }
});

test('the command line writes the manifest only when the guard passes', async () => {
  const { dir, aapt2, apk } = fixture();
  const apks = [apk('AlBaikPOS-arm64-v8a-release.apk'), apk('AlBaikPOS-x86_64-release.apk')];
  const published = { status: 404, body: '' };
  const { server, url } = await serve((req, res) => {
    res.writeHead(published.status, { 'Content-Type': 'application/json' });
    res.end(published.body);
  });
  const run = (out) =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [SCRIPT, '--repo', 'o/r', '--tag', 'android-v3.13.0', '--out', out, '--previous-url', `${url}/android-update.json`, ...apks],
        { env: { ...process.env, AAPT2: aapt2 } },
      );
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (code) => resolve({ code, stderr }));
    });
  try {
    const first = path.join(dir, 'first.json');
    const ok = await run(first);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(JSON.parse(fs.readFileSync(first, 'utf8')).versionCode, 313000048);

    published.status = 200;
    published.body = JSON.stringify({ versionCode: 313000048 });
    const second = path.join(dir, 'second.json');
    const refused = await run(second);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /::error::versionCode 313000048 is not greater/);
    assert.equal(fs.existsSync(second), false, 'no manifest is written for a refused release');
  } finally {
    server.close();
  }
  const usage = spawnSync(process.execPath, [SCRIPT, '--repo', 'o/r'], { encoding: 'utf8', env: { ...process.env, AAPT2: aapt2 } });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /--repo, --tag and --out are required/);
});
