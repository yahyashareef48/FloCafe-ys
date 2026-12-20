#!/usr/bin/env node
'use strict';

// Writes android-update.json, the manifest tablets read to find a newer APK (schema 1, see
// docs/architecture/android.md). Package, version, minSdk and ABI come from each APK via aapt2.
//
// node android/scripts/make-update-manifest.cjs --repo owner/name --tag android-v3.13.0 \
//   --out android-update.json [--base-url URL] [--previous-url URL] APK...

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const PACKAGE_NAME = 'com.albaik.pos';

function findAapt2(env = process.env) {
  if (env.AAPT2) return env.AAPT2;
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Error('Set ANDROID_HOME or AAPT2 so aapt2 can be found');
  const tools = path.join(sdk, 'build-tools');
  const versions = fs
    .readdirSync(tools)
    .filter((version) => fs.existsSync(path.join(tools, version, 'aapt2')))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (versions.length === 0) throw new Error(`No aapt2 under ${tools}`);
  return path.join(tools, versions[versions.length - 1], 'aapt2');
}

/** Reads `aapt2 dump badging` output (aapt's `sdkVersion` spelling is accepted too). */
function parseBadging(text) {
  const pkg = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'/m.exec(text);
  const minSdk = /^(?:minSdkVersion|sdkVersion):'(\d+)'/m.exec(text);
  if (!pkg) throw new Error('aapt2 printed no package line');
  if (!minSdk) throw new Error('aapt2 printed no minimum SDK');
  const nativeCode = /^native-code: (.*)$/m.exec(text);
  return {
    packageName: pkg[1],
    versionCode: Number(pkg[2]),
    versionName: pkg[3],
    minSdk: Number(minSdk[1]),
    abis: nativeCode ? [...nativeCode[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : [],
    debuggable: /^application-debuggable$/m.test(text),
  };
}

function readApk(file, aapt2) {
  const badging = parseBadging(execFileSync(aapt2, ['dump', 'badging', file], { encoding: 'utf8', maxBuffer: 16 << 20 }));
  const bytes = fs.readFileSync(file);
  return {
    ...badging,
    name: path.basename(file),
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

function buildManifest({ apks, repo, tag, baseUrl, releaseDate = new Date() }) {
  if (apks.length === 0) throw new Error('No APKs given');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) throw new Error(`Not a GitHub repository: ${repo}`);
  const [first] = apks;
  const entries = {};
  for (const apk of apks) {
    if (apk.packageName !== PACKAGE_NAME) throw new Error(`${apk.name} is ${apk.packageName}, not ${PACKAGE_NAME}`);
    if (apk.debuggable) throw new Error(`${apk.name} is a debug build; only release APKs are published`);
    if (!Number.isSafeInteger(apk.versionCode) || apk.versionCode <= 0) throw new Error(`${apk.name} has no usable versionCode`);
    for (const field of ['versionCode', 'versionName', 'minSdk']) {
      if (apk[field] !== first[field]) throw new Error(`${apk.name} has ${field} ${apk[field]}, ${first.name} has ${first[field]}`);
    }
    if (apk.abis.length !== 1) throw new Error(`${apk.name} must hold native code for exactly one ABI, found ${apk.abis.join(', ') || 'none'}`);
    const [abi] = apk.abis;
    if (entries[abi]) throw new Error(`Two APKs for ${abi}`);
    const url = baseUrl
      ? `${baseUrl.replace(/\/+$/, '')}/${apk.name}`
      : `https://github.com/${repo}/releases/download/${tag}/${apk.name}`;
    entries[abi] = { url, sha256: apk.sha256, size: apk.size };
  }
  const expectedTag = `android-v${first.versionName}`;
  if (tag !== expectedTag && !String(tag).startsWith(`${expectedTag}-`)) {
    throw new Error(`Tag ${tag} does not match the APK version ${first.versionName}; use ${expectedTag}`);
  }
  return {
    schema: 1,
    packageName: PACKAGE_NAME,
    versionName: first.versionName,
    versionCode: first.versionCode,
    minSdk: first.minSdk,
    releaseDate: releaseDate.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    notesUrl: `https://github.com/${repo}/releases/tag/${tag}`,
    apks: entries,
  };
}

/** Android refuses an update whose versionCode is not higher, so a release must beat the one tablets see. */
async function assertNewerThanPublished(versionCode, url, fetchImpl = fetch) {
  const response = await fetchImpl(url, { redirect: 'follow' });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Could not read the published manifest at ${url}: HTTP ${response.status}`);
  const published = await response.json();
  if (!Number.isSafeInteger(published.versionCode)) throw new Error(`The published manifest at ${url} has no versionCode`);
  if (versionCode <= published.versionCode) {
    throw new Error(`versionCode ${versionCode} is not greater than the published ${published.versionCode}; tablets would refuse it`);
  }
  return published.versionCode;
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      tag: { type: 'string' },
      out: { type: 'string' },
      'base-url': { type: 'string' },
      'previous-url': { type: 'string' },
    },
  });
  if (!values.repo || !values.tag || !values.out) throw new Error('--repo, --tag and --out are required');
  const aapt2 = findAapt2();
  const manifest = buildManifest({
    apks: positionals.map((file) => readApk(file, aapt2)),
    repo: values.repo,
    tag: values.tag,
    baseUrl: values['base-url'],
  });
  if (values['previous-url']) {
    const previous = await assertNewerThanPublished(manifest.versionCode, values['previous-url']);
    console.log(previous === null ? 'No published manifest yet.' : `Published versionCode ${previous} < ${manifest.versionCode}.`);
  }
  fs.writeFileSync(values.out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify(manifest, null, 2));
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}

module.exports = { parseBadging, readApk, buildManifest, assertNewerThanPublished, findAapt2, PACKAGE_NAME };
