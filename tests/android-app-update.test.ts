/**
 * Android self-update - main/android/app-update.ts.
 *
 * Part 1: the pure decisions: manifest parsing, ABI choice, version comparison and the build
 * label, the install gate, the shell event reducer, auto-download, the manifest source (release
 * builds ignore the debug override and refuse http), and the check schedule.
 * Part 2: the updater against a real database under the Android platform host, with the real
 * Master PIN, shift, order and KDS queries, and a scripted shell and network.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-android-update-'));
const userData = path.join(testDir, 'data');
const filesDir = path.join(testDir, 'files');
fs.mkdirSync(userData, { recursive: true });
fs.mkdirSync(filesDir, { recursive: true });
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => userData, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

const bcrypt = require('bcryptjs');
const {
  assertOrThrow,
  assertEqualOrThrow,
  initTestDb,
  closeDatabase,
  getDatabase,
  seedOwnerUser,
} = require('./helpers/test-setup');
const platform = require('../main/platform');
const { createAndroidPlatformHost } = require('../main/platform/android-host');
const { createKeyedSafeStorage } = require('../main/platform/keyed-safe-storage');
const update = require('../main/android/app-update') as typeof import('../main/android/app-update');
const { createAndroidHostActionHandler } = require('../main/android/host-action-routes');

type DeviceInfo = import('../main/android/app-update').DeviceInfo;
type UpdateManifest = import('../main/android/app-update').UpdateManifest;
type UpdaterState = import('../main/android/app-update').UpdaterState;

const HEX = 'ab'.repeat(32);
const RELEASE = { packageName: 'com.albaik.pos', allowHttp: false };

function manifestJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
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
        sha256: HEX,
        size: 44040192,
      },
      x86_64: {
        url: 'https://github.com/yahyashareef48/FloCafe-ys/releases/download/android-v3.13.0/AlBaikPOS-x86_64-release.apk',
        sha256: 'cd'.repeat(32),
        size: 45088768,
      },
    },
    ...overrides,
  };
}

const DEVICE: DeviceInfo = {
  packageName: 'com.albaik.pos',
  versionName: '3.12.0',
  versionCode: 312000040,
  sdkInt: 34,
  supportedAbis: ['arm64-v8a', 'armeabi-v7a', 'armeabi'],
  debuggable: false,
  canRequestPackageInstalls: true,
  unmetered: true,
  manufacturer: 'samsung',
  model: 'SM-X710',
  filesDir,
};

function parsedManifest(overrides: Record<string, unknown> = {}): UpdateManifest {
  const result = update.parseManifest(manifestJson(overrides), RELEASE);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function offerOf(manifest = parsedManifest(), device = DEVICE) {
  const result = update.evaluateManifest(manifest, device);
  if (result.kind !== 'offer') throw new Error('expected an offer');
  return result.offer;
}

function pureDecisions(): void {
  console.log('\n--- Manifest parsing ---');
  const good = update.parseManifest(manifestJson(), RELEASE);
  assertOrThrow(good.ok, 'a CI manifest parses');
  assertEqualOrThrow(
    good.ok && good.value.apks['arm64-v8a'].size,
    44040192,
    'APK entries keep size',
  );
  const rejects: Array<[string, unknown, { packageName: string; allowHttp: boolean }?]> = [
    ['not an object', [1, 2]],
    ['schema 2', manifestJson({ schema: 2 })],
    ['another package', manifestJson({ packageName: 'com.evil.pos' })],
    ['fractional versionCode', manifestJson({ versionCode: 313000048.5 })],
    ['string versionCode', manifestJson({ versionCode: '313000048' })],
    ['negative versionCode', manifestJson({ versionCode: -1 })],
    ['missing minSdk', manifestJson({ minSdk: undefined })],
    ['empty versionName', manifestJson({ versionName: '' })],
    ['no APKs', manifestJson({ apks: {} })],
    [
      'uppercase hash',
      manifestJson({
        apks: { x86_64: { url: 'https://h/a.apk', sha256: 'AB'.repeat(32), size: 1 } },
      }),
    ],
    [
      'short hash',
      manifestJson({
        apks: { x86_64: { url: 'https://h/a.apk', sha256: 'ab'.repeat(31), size: 1 } },
      }),
    ],
    [
      'zero size',
      manifestJson({ apks: { x86_64: { url: 'https://h/a.apk', sha256: HEX, size: 0 } } }),
    ],
    [
      'negative size',
      manifestJson({ apks: { x86_64: { url: 'https://h/a.apk', sha256: HEX, size: -5 } } }),
    ],
    [
      'http APK in a release build',
      manifestJson({ apks: { x86_64: { url: 'http://h/a.apk', sha256: HEX, size: 1 } } }),
    ],
    [
      'javascript: APK URL',
      manifestJson({ apks: { x86_64: { url: 'javascript:alert(1)', sha256: HEX, size: 1 } } }),
    ],
    ['http notes in a release build', manifestJson({ notesUrl: 'http://h/notes' })],
    ['bad releaseDate', manifestJson({ releaseDate: 'yesterday' })],
  ];
  for (const [name, raw, expected] of rejects) {
    const result = update.parseManifest(raw, expected ?? RELEASE);
    assertOrThrow(!result.ok, `rejects ${name}${result.ok ? '' : ` (${result.error})`}`);
  }
  const httpDebug = update.parseManifest(
    manifestJson({ apks: { x86_64: { url: 'http://10.0.2.2:8000/a.apk', sha256: HEX, size: 1 } } }),
    { packageName: 'com.albaik.pos', allowHttp: true },
  );
  assertOrThrow(httpDebug.ok, 'http APK URLs are accepted when the debug override allows them');
  const proto = update.parseManifest(
    JSON.parse(
      `{"schema":1,"packageName":"com.albaik.pos","versionName":"1","versionCode":2,"minSdk":24,"apks":{"__proto__":{"url":"https://h/a.apk","sha256":"${HEX}","size":1}}}`,
    ),
    RELEASE,
  );
  assertOrThrow(
    proto.ok && Object.getPrototypeOf(proto.value.apks) === Object.prototype,
    'an APK key named __proto__ cannot replace the prototype',
  );

  console.log('\n--- ABI choice ---');
  const apks = parsedManifest().apks;
  assertEqualOrThrow(
    update.pickAbi(['arm64-v8a', 'x86_64'], apks),
    'arm64-v8a',
    'first supported ABI wins',
  );
  assertEqualOrThrow(
    update.pickAbi(['x86_64', 'arm64-v8a'], apks),
    'x86_64',
    'device order decides',
  );
  assertEqualOrThrow(
    update.pickAbi(['armeabi-v7a', 'arm64-v8a'], apks),
    'arm64-v8a',
    'skips ABIs with no build',
  );
  assertEqualOrThrow(update.pickAbi(['armeabi-v7a'], apks), null, 'no shared ABI picks nothing');
  assertEqualOrThrow(
    update.pickAbi(['toString', 'constructor'], apks),
    null,
    'inherited keys are not builds',
  );

  console.log('\n--- Newer, same and older versions, and the label ---');
  const newer = update.evaluateManifest(parsedManifest(), DEVICE);
  assertEqualOrThrow(newer.kind, 'offer', 'a higher versionCode is offered');
  const offer = offerOf();
  assertEqualOrThrow(offer.label, '3.13.0 (build 48)', 'label is versionName and the build number');
  assertEqualOrThrow(offer.apk?.abi, 'arm64-v8a', 'the offer carries the chosen APK');
  assertEqualOrThrow(offer.blocked, null, 'an offer with a build for this device is installable');
  assertEqualOrThrow(
    update.evaluateManifest(parsedManifest({ versionCode: DEVICE.versionCode }), DEVICE).kind,
    'up-to-date',
    'the same versionCode is up to date',
  );
  assertEqualOrThrow(
    update.evaluateManifest(parsedManifest({ versionCode: DEVICE.versionCode - 1 }), DEVICE).kind,
    'up-to-date',
    'an older versionCode is never offered',
  );
  assertEqualOrThrow(
    update.buildLabel('3.13.0', 313009999),
    '3.13.0 (build 9999)',
    'label at build 9999',
  );
  assertEqualOrThrow(
    update.buildLabel('3.14.0', 314000001),
    '3.14.0 (build 1)',
    'label after a version bump',
  );
  assertEqualOrThrow(
    offerOf(parsedManifest(), { ...DEVICE, supportedAbis: ['armeabi-v7a'] }).blocked,
    'no-build-for-device',
    'no build for the device blocks the offer',
  );
  assertEqualOrThrow(
    offerOf(parsedManifest({ minSdk: 35 })).blocked,
    'min-sdk',
    'a minSdk above the device blocks the offer',
  );

  console.log('\n--- Install gate ---');
  const facts = { shiftOpen: false, openOrders: 0 };
  assertEqualOrThrow(update.installGate(facts), null, 'no shift and no orders: install may start');
  assertEqualOrThrow(
    update.installGate({ ...facts, shiftOpen: true }),
    'shift-open',
    'an open shift blocks',
  );
  assertEqualOrThrow(
    update.installGate({ ...facts, openOrders: 2 }),
    'orders-open',
    'open orders block',
  );
  assertEqualOrThrow(
    update.installGate({ shiftOpen: true, openOrders: 3 }),
    'shift-open',
    'the shift is reported first',
  );

  console.log('\n--- Shell event reducer ---');
  const downloading: UpdaterState = {
    phase: { kind: 'downloading', offer, percent: 0 },
    device: DEVICE,
  };
  const progressed = update.applyEvent(downloading, {
    type: 'progress',
    receivedBytes: 17616077,
    totalBytes: 44040192,
  });
  assertEqualOrThrow(
    progressed.phase.kind === 'downloading' && progressed.phase.percent,
    40,
    'progress becomes a percentage',
  );
  const ready = update.applyEvent(progressed, {
    type: 'ready',
    versionCode: 313000048,
    versionName: '3.13.0',
  });
  assertEqualOrThrow(ready.phase.kind, 'ready', 'ready for the offered versionCode stages it');
  assertEqualOrThrow(
    update.applyEvent(downloading, { type: 'ready', versionCode: 1, versionName: 'x' }).phase.kind,
    'downloading',
    'ready for another versionCode is ignored',
  );
  const downloadFailed = update.applyEvent(downloading, {
    type: 'failed',
    phase: 'download',
    code: 'no-space',
    message: 'Needs 88 MB',
  });
  assertEqualOrThrow(
    downloadFailed.phase.kind,
    'available',
    'a failed download offers the update again',
  );
  assertEqualOrThrow(
    'failure' in downloadFailed.phase && downloadFailed.phase.failure?.code,
    'no-space',
    'the failure code is kept',
  );
  assertEqualOrThrow(
    update.applyEvent(ready, {
      type: 'failed',
      phase: 'verify',
      code: 'hash-mismatch',
      message: '',
    }).phase.kind,
    'available',
    'a staged file that fails verification must be downloaded again',
  );
  const installFailed = update.applyEvent(
    { ...ready, device: { ...DEVICE, manufacturer: 'Google' } },
    { type: 'failed', phase: 'install', code: 'aborted', message: 'User cancelled' },
  );
  assertEqualOrThrow(
    installFailed.phase.kind,
    'ready',
    'a cancelled install keeps the staged update',
  );
  assertEqualOrThrow(
    'failure' in installFailed.phase && installFailed.phase.failure?.code,
    'aborted',
    'the cancel is reported',
  );
  const samsung = update.applyEvent(ready, {
    type: 'failed',
    phase: 'install',
    code: 'blocked',
    message: 'STATUS_FAILURE_BLOCKED',
  });
  assertEqualOrThrow(
    'failure' in samsung.phase && samsung.phase.failure?.code,
    'auto-blocker',
    'blocked on a Samsung is reported as Auto Blocker',
  );
  const pixel = update.applyEvent(
    { ...ready, device: { ...DEVICE, manufacturer: 'Google' } },
    { type: 'failed', phase: 'install', code: 'blocked', message: '' },
  );
  assertEqualOrThrow(
    'failure' in pixel.phase && pixel.phase.failure?.code,
    'blocked',
    'blocked elsewhere stays blocked',
  );
  const permission = update.applyEvent(ready, {
    type: 'failed',
    phase: 'install',
    code: 'permission-needed',
    message: '',
  });
  assertEqualOrThrow(
    permission.phase.kind,
    'ready',
    'a missing install permission keeps the update staged',
  );
  assertEqualOrThrow(
    permission.device?.canRequestPackageInstalls,
    false,
    'a missing install permission is remembered',
  );
  assertEqualOrThrow(
    JSON.stringify(update.applyEvent(installFailed, { type: 'pending-user-action' }).phase),
    JSON.stringify(ready.phase),
    'the system confirm dialog clears the earlier failure',
  );
  const installing = update.applyEvent(ready, { type: 'installing' });
  assertEqualOrThrow(installing.phase.kind, 'ready', 'installing keeps the staged update');
  const waitingForPerson = update.applyEvent(installing, { type: 'pending-user-action' });
  const cancelled = update.applyEvent(waitingForPerson, {
    type: 'failed',
    phase: 'install',
    code: 'aborted',
    message: 'User cancelled',
  });
  assertEqualOrThrow(
    cancelled.phase.kind === 'ready' && cancelled.phase.failure?.code,
    'aborted',
    'a cancel after installing returns to ready with the failure shown',
  );
  const nothingStaged = update.applyEvent(ready, {
    type: 'failed',
    phase: 'install',
    code: 'invalid',
    message: 'No verified download of build 313000048; download it again.',
  });
  assertEqualOrThrow(
    nothingStaged.phase.kind === 'available' && nothingStaged.phase.failure?.code,
    'invalid',
    'an install with nothing staged asks for the download again',
  );
  const badRequest = update.applyEvent(downloading, {
    type: 'failed',
    phase: 'download',
    code: 'invalid',
    message: 'The APK URL must use https',
  });
  assertEqualOrThrow(
    badRequest.phase.kind === 'available' && badRequest.phase.failure?.phase,
    'download',
    'a refused download request offers the update again',
  );
  assertEqualOrThrow(
    update.parseUpdateEvent({
      type: 'failed',
      phase: 'install',
      code: 'session-timeout',
      message: '',
    })?.type === 'failed' &&
      (
        update.parseUpdateEvent({
          type: 'failed',
          phase: 'install',
          code: 'session-timeout',
          message: '',
        }) as { code: string }
      ).code,
    'unknown',
    'a failure code the contract does not list reads as unknown',
  );
  const idle: UpdaterState = { phase: { kind: 'idle' }, device: DEVICE };
  assertEqualOrThrow(
    update.applyEvent(idle, { type: 'ready', versionCode: 313000048, versionName: '3.13.0' }),
    idle,
    'events with no offer are ignored',
  );
  assertEqualOrThrow(
    update.parseUpdateEvent({ type: 'progress', receivedBytes: -1, totalBytes: 2 }),
    null,
    'malformed events are dropped',
  );
  const unknownCode = update.parseUpdateEvent({
    type: 'failed',
    phase: 'install',
    code: 'weird',
    message: 'x',
  });
  assertEqualOrThrow(
    unknownCode?.type === 'failed' && unknownCode.code,
    'unknown',
    'unknown failure codes read as unknown',
  );

  console.log('\n--- Auto-download and checks that fail ---');
  const available = { kind: 'available' as const, offer };
  assertOrThrow(
    update.shouldAutoDownload(available, true, true),
    'auto-downloads on an unmetered network',
  );
  assertOrThrow(
    !update.shouldAutoDownload(available, true, false),
    'never auto-downloads on a metered network',
  );
  assertOrThrow(
    !update.shouldAutoDownload(available, false, true),
    'never auto-downloads with automatic checks off',
  );
  assertOrThrow(
    !update.shouldAutoDownload(
      { kind: 'available', offer: offerOf(parsedManifest({ minSdk: 35 })) },
      true,
      true,
    ),
    'never auto-downloads a blocked offer',
  );
  assertEqualOrThrow(
    update.applyCheckResult({ kind: 'up-to-date' }, { kind: 'offline', message: 'fetch failed' })
      .kind,
    'offline',
    'a network error reads as offline',
  );
  assertEqualOrThrow(
    update.applyCheckResult(available, { kind: 'offline', message: 'fetch failed' }),
    available,
    'a failed check keeps an offered update',
  );
  assertEqualOrThrow(
    update.applyCheckResult(ready.phase, { kind: 'offer', offer }),
    ready.phase,
    'checking again keeps the staged update',
  );

  console.log('\n--- Manifest source ---');
  assertEqualOrThrow(
    JSON.stringify(update.resolveManifestSource(false, 'http://10.0.2.2:8000/m.json')),
    JSON.stringify({ ok: true, value: { url: update.RELEASE_MANIFEST_URL, allowHttp: false } }),
    'a release build ignores the override file and accepts https only',
  );
  assertEqualOrThrow(
    JSON.stringify(update.resolveManifestSource(true, ' http://10.0.2.2:8000/m.json\n')),
    JSON.stringify({ ok: true, value: { url: 'http://10.0.2.2:8000/m.json', allowHttp: true } }),
    'a debuggable build reads the trimmed override and accepts http',
  );
  assertEqualOrThrow(
    JSON.stringify(update.resolveManifestSource(true, null)),
    JSON.stringify({ ok: true, value: { url: update.RELEASE_MANIFEST_URL, allowHttp: false } }),
    'a debuggable build without an override uses the release URL',
  );
  assertOrThrow(
    !update.resolveManifestSource(true, 'file:///sdcard/m.json').ok,
    'the override must be http(s)',
  );

  console.log('\n--- Schedule ---');
  assertEqualOrThrow(
    update.nextCheckDelay(0, 0),
    11 * 3600_000,
    'checks every 12 h, at least 11 h',
  );
  assertEqualOrThrow(update.nextCheckDelay(0, 1), 13 * 3600_000, 'checks every 12 h, at most 13 h');
  assertEqualOrThrow(
    update.nextCheckDelay(1, 0.5),
    30 * 60_000,
    'the first failure retries in 30 min',
  );
  assertEqualOrThrow(update.nextCheckDelay(3, 0.5), 2 * 3600_000, 'failures back off');
  assertEqualOrThrow(update.nextCheckDelay(20, 0.5), 12 * 3600_000, 'back-off stops at 12 h');

  console.log('\n--- Status the renderer reads ---');
  const status = update.toUpdateStatus(downloading, { autoCheck: true, gate: null });
  assertEqualOrThrow(status.status, 'downloading', 'uses the existing update states');
  assertEqualOrThrow(
    status.version,
    '3.13.0 (build 48)',
    'version is the label of the available build',
  );
  assertEqualOrThrow(
    status.android?.installed.label,
    '3.12.0 (build 40)',
    'the installed label is reported',
  );
  assertEqualOrThrow(
    status.android?.available?.sizeBytes,
    44040192,
    'the download size is reported',
  );
  assertEqualOrThrow(
    update.toUpdateStatus(ready, { autoCheck: true, gate: 'shift-open' }).android?.blockedReason,
    'shift-open',
    'a staged update reports why it cannot install',
  );
  assertEqualOrThrow(
    update.toUpdateStatus(permission, { autoCheck: true, gate: null }).android?.blockedReason,
    'permission-needed',
    'a missing install permission is reported',
  );
  assertEqualOrThrow(
    update.toUpdateStatus(
      { phase: { kind: 'idle' }, device: null },
      { autoCheck: true, gate: null },
    ).android,
    undefined,
    'no Android detail before the device is known',
  );
}

// ---- Part 2 -------------------------------------------------------------------------------------

type Call = { method: string; params: Record<string, any> };

function scriptedShell() {
  const calls: Call[] = [];
  let device: DeviceInfo = { ...DEVICE };
  const results: Record<string, unknown> = {
    'update.download': { accepted: true },
    'update.install': { status: 'committed' },
    'update.openInstallPermission': { opened: true },
    'update.discard': {},
  };
  return {
    calls,
    results,
    setDevice: (patch: Partial<DeviceInfo>) => {
      device = { ...device, ...patch };
    },
    callNative: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === 'update.deviceInfo') return device;
      if (method in results) return results[method];
      throw new Error(`unexpected bridge call ${method}`);
    },
    methods: () => calls.map((c) => c.method).filter((m) => m !== 'update.deviceInfo'),
  };
}

function scriptedNetwork() {
  const urls: string[] = [];
  let reply: () => Response = () => new Response(JSON.stringify(manifestJson()), { status: 200 });
  return {
    urls,
    respond: (next: () => Response) => {
      reply = next;
    },
    fetch: async (url: string, init: RequestInit) => {
      urls.push(url);
      assertOrThrow(
        init.signal instanceof AbortSignal,
        'the manifest request has a timeout signal',
      );
      return reply();
    },
  };
}

function manualClock() {
  let pending: { run: () => void; delayMs: number } | null = null;
  return {
    pending: () => pending,
    schedule: (run: () => void, delayMs: number) => {
      const entry = { run, delayMs };
      pending = entry;
      return () => {
        if (pending === entry) pending = null;
      };
    },
    fire: async () => {
      const entry = pending;
      assertOrThrow(entry !== null, 'a check is scheduled');
      pending = null;
      entry!.run();
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

function makeUpdater() {
  const shell = scriptedShell();
  const network = scriptedNetwork();
  const clock = manualClock();
  const log: string[] = [];
  const updater = update.createAndroidAppUpdater({
    ...update.androidAppUpdaterDeps(),
    callNative: shell.callNative,
    fetch: network.fetch,
    schedule: clock.schedule,
    random: () => 0.5,
    now: () => new Date('2026-12-20T10:00:00Z'),
    log: { info: (...a) => log.push(a.join(' ')), warn: (...a) => log.push(a.join(' ')) },
  });
  return { updater, shell, network, clock, log };
}

function setAutoCheck(value: 'true' | 'false' | null): void {
  getDatabase().prepare('DELETE FROM settings WHERE key = ?').run('updates.auto_check_enabled');
  if (value)
    getDatabase()
      .prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES ('updates.auto_check_enabled', ?, '')",
      )
      .run(value);
}

async function updaterOnDevice(): Promise<void> {
  const db = getDatabase();
  const ownerId = seedOwnerUser(db).userId;

  console.log('\n--- Real shift and order queries ---');
  assertEqualOrThrow(
    JSON.stringify(update.readInstallFacts()),
    JSON.stringify({ shiftOpen: false, openOrders: 0 }),
    'an empty store has nothing open',
  );
  db.prepare(
    "INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, status) VALUES (?, 'Owner', '2026-12-20 08:00:00', 'open')",
  ).run(ownerId);
  assertEqualOrThrow(update.readInstallFacts().shiftOpen, true, 'an open cash session is seen');
  const orderId = Number(
    db.prepare("INSERT INTO orders (order_number, status) VALUES ('ORD-U-1', 'pending')").run()
      .lastInsertRowid,
  );
  db.prepare(
    "INSERT INTO order_items (order_id, product_id, product_name, unit_price, subtotal, total, status) VALUES (?, 'p-1', 'Chai', 30, 30, 30, 'preparing')",
  ).run(orderId);
  assertEqualOrThrow(update.readInstallFacts().openOrders, 1, 'a pending order is open');
  db.prepare("UPDATE orders SET status = 'completed' WHERE id = ?").run(orderId);
  assertEqualOrThrow(update.readInstallFacts().openOrders, 0, 'a paid order is not open');
  // A paid order keeps a voided, refunded or never-served line forever; it must not block.
  for (const line of ['refunded', 'voided', 'void_adjustment', 'pending', 'served']) {
    db.prepare(
      "INSERT INTO order_items (order_id, product_id, product_name, unit_price, subtotal, total, status) VALUES (?, 'p-2', 'Tea', 30, 30, 30, ?)",
    ).run(orderId, line);
  }
  db.prepare("UPDATE cash_sessions SET status = 'closed', closed_at = '2026-12-20 22:00:00'").run();
  assertEqualOrThrow(
    update.installGate(update.readInstallFacts()),
    null,
    'a paid order with refunded, voided or unserved lines never blocks an install',
  );
  db.prepare("UPDATE cash_sessions SET status = 'open', closed_at = NULL").run();
  for (const finished of ['voided', 'void_adjustment', 'refunded', 'partially_refunded', 'paid']) {
    db.prepare('INSERT INTO orders (order_number, status) VALUES (?, ?)').run(
      `ORD-F-${finished}`,
      finished,
    );
  }
  assertEqualOrThrow(
    update.readInstallFacts().openOrders,
    0,
    'voided, refunded and paid orders never block an install',
  );
  const servedOrder = Number(
    db.prepare("INSERT INTO orders (order_number, status) VALUES ('ORD-U-S', 'served')").run()
      .lastInsertRowid,
  );
  assertEqualOrThrow(update.readInstallFacts().openOrders, 1, 'a served, unpaid order is open');
  db.prepare('DELETE FROM orders WHERE id = ?').run(servedOrder);

  console.log('\n--- Unmetered: found, downloaded, staged, gated, installed ---');
  setAutoCheck(null);
  const { updater, shell, network } = makeUpdater();
  const before = await updater.status();
  assertEqualOrThrow(before.status, 'not-checked-yet', 'nothing is checked before the first check');
  const afterCheck = await updater.check();
  assertEqualOrThrow(
    network.urls.at(-1),
    update.RELEASE_MANIFEST_URL,
    'a release build reads the fixed manifest URL',
  );
  assertEqualOrThrow(
    afterCheck.status,
    'downloading',
    'auto-check on and unmetered: the download starts',
  );
  const download = shell.calls.find((c) => c.method === 'update.download');
  assertEqualOrThrow(
    JSON.stringify(download?.params),
    JSON.stringify({
      url: (manifestJson().apks as any)['arm64-v8a'].url,
      sha256: HEX,
      size: 44040192,
      versionCode: 313000048,
      versionName: '3.13.0',
    }),
    'the shell is asked for the arm64-v8a APK with its hash and size',
  );
  assertEqualOrThrow(
    afterCheck.android?.lastCheckedAt,
    '2026-12-20T10:00:00.000Z',
    'the check time is reported',
  );
  updater.handleEvent({ type: 'progress', receivedBytes: 17616077, totalBytes: 44040192 });
  assertEqualOrThrow((await updater.status()).percent, 40, 'progress events move the percentage');
  assertEqualOrThrow(
    updater.handleEvent({ type: 'nonsense' }).accepted,
    false,
    'malformed events are refused',
  );
  updater.handleEvent({ type: 'ready', versionCode: 313000048, versionName: '3.13.0' });
  const staged = await updater.status();
  assertEqualOrThrow(staged.status, 'ready-to-install', 'a verified download is ready to install');
  assertEqualOrThrow(
    staged.android?.blockedReason,
    'shift-open',
    'the open shift blocks the install',
  );

  const installCalls = () => shell.calls.filter((c) => c.method === 'update.install').length;
  const blockedByShift = await updater.install('2468');
  assertEqualOrThrow(blockedByShift.success, false, 'install is refused while the shift is open');
  assertOrThrow(
    /shift/i.test(blockedByShift.error ?? ''),
    `the refusal names the shift (${blockedByShift.error})`,
  );
  db.prepare("UPDATE cash_sessions SET status = 'closed', closed_at = '2026-12-20 22:00:00'").run();
  const pendingOrder = Number(
    db.prepare("INSERT INTO orders (order_number, status) VALUES ('ORD-U-2', 'ready')").run()
      .lastInsertRowid,
  );
  assertEqualOrThrow(
    (await updater.status()).android?.blockedReason,
    'orders-open',
    'an open order blocks the install',
  );
  const blockedByOrder = await updater.install('2468');
  assertOrThrow(
    !blockedByOrder.success && /orders/i.test(blockedByOrder.error ?? ''),
    'install is refused while orders are open',
  );
  db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(pendingOrder);
  assertEqualOrThrow(
    (await updater.status()).android?.blockedReason,
    undefined,
    'nothing blocks the install now',
  );
  const wrongPin = await updater.install('1111');
  assertEqualOrThrow(wrongPin.error, 'Invalid Master PIN', 'the Master PIN is checked');
  assertEqualOrThrow(installCalls(), 0, 'no refused attempt reached the shell');

  db.pragma('wal_autocheckpoint = 0');
  db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('wal-probe', 'x', '')").run();
  const walFile = `${db.name}-wal`;
  assertOrThrow(fs.statSync(walFile).size > 0, 'the write-ahead log has pages before the install');
  const installed = await updater.install('2468');
  assertEqualOrThrow(
    installed.success,
    true,
    'the install starts with the Master PIN and nothing open',
  );
  assertEqualOrThrow(
    JSON.stringify(shell.calls.find((c) => c.method === 'update.install')?.params),
    JSON.stringify({ versionCode: 313000048 }),
    'the shell installs the staged versionCode',
  );
  assertEqualOrThrow(
    fs.statSync(walFile).size,
    0,
    'the database is checkpointed before the install',
  );
  const audit = db
    .prepare("SELECT value FROM settings WHERE key = 'android_update_last_install'")
    .get();
  assertEqualOrThrow(
    audit?.value,
    '3.12.0 (build 40) -> 3.13.0 (build 48)',
    'the approved install is audited',
  );
  db.pragma('wal_autocheckpoint = 1000');

  updater.handleEvent({ type: 'failed', phase: 'install', code: 'aborted', message: 'cancelled' });
  const cancelled = await updater.status();
  assertEqualOrThrow(
    cancelled.status,
    'ready-to-install',
    'a cancelled system dialog leaves the update staged',
  );
  assertEqualOrThrow(cancelled.android?.failure?.code, 'aborted', 'the cancel is shown');

  console.log('\n--- Install permission ---');
  shell.results['update.install'] = { status: 'permission-needed' };
  const needsPermission = await updater.install('2468');
  assertOrThrow(
    !needsPermission.success && /allow installs/i.test(needsPermission.error ?? ''),
    'install asks for the permission',
  );
  shell.setDevice({ canRequestPackageInstalls: false });
  assertEqualOrThrow(
    (await updater.status()).android?.blockedReason,
    'permission-needed',
    'the status says installs must be allowed',
  );
  assertEqualOrThrow(
    (await updater.openInstallPermission()).success,
    true,
    'the permission screen opens',
  );
  assertEqualOrThrow(shell.methods().at(-1), 'update.openInstallPermission', 'through the shell');
  shell.setDevice({ canRequestPackageInstalls: true });
  assertEqualOrThrow(
    (await updater.status()).android?.blockedReason,
    undefined,
    'the next poll sees the permission granted',
  );

  console.log('\n--- Metered, auto-check off, offline, errors ---');
  {
    const { updater: metered, shell: s } = makeUpdater();
    s.setDevice({ unmetered: false });
    assertEqualOrThrow(
      (await metered.check()).status,
      'available',
      'on a metered network the update waits',
    );
    assertOrThrow(
      !s.methods().includes('update.download'),
      'nothing downloads on a metered network',
    );
    assertEqualOrThrow(
      (await metered.download()).success,
      true,
      'a manual download works on any network',
    );
    assertEqualOrThrow(
      s.methods().at(-1),
      'update.download',
      'the manual download reaches the shell',
    );
  }
  {
    setAutoCheck('false');
    const { updater: manual, shell: s } = makeUpdater();
    const status = await manual.check();
    assertEqualOrThrow(
      status.status,
      'available',
      'with automatic checks off a manual check still works',
    );
    assertEqualOrThrow(status.android?.autoCheck, false, 'the status reports automatic checks off');
    assertOrThrow(!s.methods().includes('update.download'), 'and nothing downloads by itself');
    setAutoCheck(null);
  }
  {
    const { updater: offline, network: n, log } = makeUpdater();
    n.respond(() => {
      throw new TypeError('fetch failed');
    });
    const status = await offline.check();
    assertEqualOrThrow(status.status, 'offline', 'a network error is offline');
    assertOrThrow(
      log.some((line) => line.includes('fetch failed')),
      'the failure goes to the log',
    );
    n.respond(() => new Response('Not Found', { status: 404 }));
    const missing = await offline.check();
    assertEqualOrThrow(
      `${missing.status}/${missing.reason}`,
      'check-failed/manifest-missing',
      'no published manifest',
    );
    n.respond(() => new Response(JSON.stringify(manifestJson({ schema: 9 })), { status: 200 }));
    const invalid = await offline.check();
    assertEqualOrThrow(invalid.android?.failure?.code, 'invalid', 'a bad manifest is refused');
    n.respond(
      () =>
        new Response(JSON.stringify(manifestJson({ versionCode: DEVICE.versionCode })), {
          status: 200,
        }),
    );
    const same = await offline.check();
    assertEqualOrThrow(same.status, 'up-to-date', 'the same build is up to date');
  }
  {
    const { updater: noBuild, shell: s } = makeUpdater();
    s.setDevice({ supportedAbis: ['armeabi-v7a'] });
    const status = await noBuild.check();
    assertEqualOrThrow(
      status.android?.blockedReason,
      'no-build-for-device',
      'a 32-bit tablet gets no build',
    );
    assertEqualOrThrow((await noBuild.download()).success, false, 'and cannot download one');
  }
  {
    const { updater: upToDate, shell: s } = makeUpdater();
    s.setDevice({ versionCode: 313000048, versionName: '3.13.0' });
    await upToDate.check();
    await new Promise((resolve) => setImmediate(resolve));
    assertOrThrow(
      s.methods().includes('update.discard'),
      'an up-to-date tablet discards leftover staged files',
    );
  }

  console.log('\n--- Debug override file ---');
  fs.writeFileSync(
    path.join(filesDir, update.MANIFEST_OVERRIDE_FILE),
    'http://10.0.2.2:8765/android-update.json\n',
  );
  {
    const { updater: release, network: n } = makeUpdater();
    n.respond(
      () =>
        new Response(
          JSON.stringify(
            manifestJson({
              apks: { 'arm64-v8a': { url: 'http://10.0.2.2:8765/a.apk', sha256: HEX, size: 9 } },
            }),
          ),
          { status: 200 },
        ),
    );
    const status = await release.check();
    assertEqualOrThrow(
      n.urls[0],
      update.RELEASE_MANIFEST_URL,
      'a release build ignores the override file',
    );
    assertEqualOrThrow(
      status.android?.failure?.code,
      'invalid',
      'a release build refuses http APK URLs',
    );
  }
  {
    const { updater: debug, shell: s, network: n } = makeUpdater();
    s.setDevice({ debuggable: true });
    n.respond(
      () =>
        new Response(
          JSON.stringify(
            manifestJson({
              apks: { 'arm64-v8a': { url: 'http://10.0.2.2:8765/a.apk', sha256: HEX, size: 9 } },
            }),
          ),
          { status: 200 },
        ),
    );
    const status = await debug.check();
    assertEqualOrThrow(
      n.urls[0],
      'http://10.0.2.2:8765/android-update.json',
      'a debuggable build reads the override',
    );
    assertEqualOrThrow(status.status, 'downloading', 'and accepts its http APK');
  }
  fs.rmSync(path.join(filesDir, update.MANIFEST_OVERRIDE_FILE));

  console.log('\n--- Schedule and the auto-check setting ---');
  {
    const { updater: scheduled, network: n, clock } = makeUpdater();
    scheduled.start();
    assertEqualOrThrow(clock.pending()?.delayMs, 60_000, 'the first check is a minute after start');
    assertEqualOrThrow(n.urls.length, 0, 'nothing is fetched before then');
    n.respond(() => {
      throw new TypeError('fetch failed');
    });
    await clock.fire();
    assertEqualOrThrow(n.urls.length, 1, 'the scheduled check runs');
    assertEqualOrThrow(clock.pending()?.delayMs, 30 * 60_000, 'an offline check retries in 30 min');
    await clock.fire();
    assertEqualOrThrow(clock.pending()?.delayMs, 60 * 60_000, 'and backs off');
    n.respond(
      () => new Response(JSON.stringify(manifestJson({ versionCode: 1 })), { status: 200 }),
    );
    await clock.fire();
    assertEqualOrThrow(clock.pending()?.delayMs, 12 * 3600_000, 'a good check waits about 12 h');
    assertEqualOrThrow(
      JSON.stringify(await scheduled.autoCheck(false)),
      JSON.stringify({ success: true, enabled: false }),
      'automatic checks turn off',
    );
    assertEqualOrThrow(clock.pending(), null, 'turning them off cancels the next check');
    assertEqualOrThrow(
      db.prepare("SELECT value FROM settings WHERE key = 'updates.auto_check_enabled'").get().value,
      'false',
      'the desktop auto-check setting key holds the choice',
    );
    assertEqualOrThrow(
      JSON.stringify(await scheduled.autoCheck(undefined)),
      JSON.stringify({ enabled: false }),
      'the choice reads back',
    );
    await scheduled.autoCheck(true);
    assertEqualOrThrow(clock.pending()?.delayMs, 60_000, 'turning them on checks a minute later');
    setAutoCheck('false');
    const fetchesBefore = n.urls.length;
    await clock.fire();
    assertEqualOrThrow(n.urls.length, fetchesBefore, 'no automatic check runs while they are off');
    assertEqualOrThrow(clock.pending(), null, 'and none is scheduled');
    scheduled.stop();
    setAutoCheck(null);
  }

  console.log('\n--- Host action routes ---');
  {
    const { updater: routed, shell: s } = makeUpdater();
    const handle = createAndroidHostActionHandler(undefined, routed);
    const status = await handle('/update-status', {});
    assertEqualOrThrow(status.status, 'not-checked-yet', '/update-status answers');
    assertOrThrow(
      typeof status.info?.version === 'string',
      '/update-status carries the app version',
    );
    assertEqualOrThrow(
      (await handle('/update-check', {})).status,
      'downloading',
      '/update-check returns the status after the check',
    );
    assertEqualOrThrow(
      JSON.stringify(await handle('/update-auto-check', {})),
      JSON.stringify({ enabled: true }),
      '/update-auto-check reads',
    );
    assertEqualOrThrow(
      (await handle('/update-auto-check', { enabled: true })).success,
      true,
      '/update-auto-check writes',
    );
    assertEqualOrThrow(
      (await handle('/update-download', {})).success,
      true,
      '/update-download answers',
    );
    assertEqualOrThrow(
      (await handle('/update-install', { pin: '2468' })).success,
      false,
      '/update-install refuses with nothing staged',
    );
    assertEqualOrThrow(
      (await handle('/update-open-install-permission', {})).success,
      true,
      '/update-open-install-permission opens',
    );
    assertEqualOrThrow(s.methods().at(-1), 'update.openInstallPermission', 'through the shell');
  }
}

async function shellOrdering(): Promise<void> {
  const db = getDatabase();
  db.prepare("UPDATE cash_sessions SET status = 'closed' WHERE status = 'open'").run();
  db.prepare(
    "UPDATE orders SET status = 'cancelled' WHERE status NOT IN ('completed', 'cancelled')",
  ).run();
  db.prepare(
    "UPDATE order_items SET status = 'served' WHERE status NOT IN ('completed', 'cancelled', 'refunded', 'void_adjustment', 'voided')",
  ).run();
  setAutoCheck(null);
  const staged = { type: 'ready', versionCode: 313000048, versionName: '3.13.0' };

  console.log(
    '\n--- Shell ordering: an already-staged build answers and reports ready back to back ---',
  );
  const orderedUpdater = (
    onDownload: (updater: ReturnType<typeof update.createAndroidAppUpdater>) => Promise<unknown>,
  ) => {
    const shell = scriptedShell();
    shell.setDevice({ unmetered: false });
    const updater = update.createAndroidAppUpdater({
      ...update.androidAppUpdaterDeps(),
      callNative: (method, params) =>
        method === 'update.download' ? onDownload(updater) : shell.callNative(method, params),
      fetch: async () => new Response(JSON.stringify(manifestJson()), { status: 200 }),
      schedule: () => () => undefined,
      random: () => 0.5,
      now: () => new Date('2026-12-20T10:00:00Z'),
      log: { info: () => undefined, warn: () => undefined },
    });
    return updater;
  };
  {
    const updater = orderedUpdater(async (u) => {
      u.handleEvent(staged);
      return { accepted: true };
    });
    await updater.check();
    assertEqualOrThrow(
      (await updater.download()).success,
      true,
      'the download request is accepted',
    );
    assertEqualOrThrow(
      (await updater.status()).status,
      'ready-to-install',
      'ready handled before the reply stays ready',
    );
  }
  {
    const updater = orderedUpdater(async (u) => {
      queueMicrotask(() => u.handleEvent(staged));
      return { accepted: true };
    });
    await updater.check();
    assertEqualOrThrow(
      (await updater.download()).success,
      true,
      'the download request is accepted',
    );
    await new Promise((resolve) => setImmediate(resolve));
    assertEqualOrThrow(
      (await updater.status()).status,
      'ready-to-install',
      'ready handled just after the reply is ready',
    );
  }
  {
    const updater = orderedUpdater(async (u) => {
      u.handleEvent(staged);
      throw new Error('Native call update.download timed out');
    });
    await updater.check();
    await updater.download();
    assertEqualOrThrow(
      (await updater.status()).status,
      'ready-to-install',
      'a lost reply cannot undo a staged build',
    );
  }

  console.log('\n--- Shell ordering: errors after a reply arrive as events ---');
  {
    const { updater, shell } = makeUpdater();
    shell.setDevice({ unmetered: false });
    await updater.check();
    await updater.download();
    updater.handleEvent({
      type: 'failed',
      phase: 'download',
      code: 'invalid',
      message: 'The APK URL must use https',
    });
    const refused = await updater.status();
    assertEqualOrThrow(refused.status, 'available', 'a refused download offers the update again');
    assertEqualOrThrow(refused.android?.failure?.code, 'invalid', 'the refusal is shown');

    await updater.download();
    updater.handleEvent(staged);
    assertEqualOrThrow((await updater.install('2468')).success, true, 'the install is committed');
    updater.handleEvent({ type: 'installing' });
    assertEqualOrThrow(
      (await updater.status()).status,
      'ready-to-install',
      'installing leaves the update ready in case Android stops',
    );
    updater.handleEvent({ type: 'pending-user-action' });
    updater.handleEvent({
      type: 'failed',
      phase: 'install',
      code: 'aborted',
      message: 'Cancelled',
    });
    const aborted = await updater.status();
    assertEqualOrThrow(aborted.status, 'ready-to-install', 'a cancelled install can be retried');
    assertEqualOrThrow(aborted.android?.failure?.code, 'aborted', 'the cancel is shown');

    assertEqualOrThrow((await updater.install('2468')).success, true, 'the retry is committed');
    updater.handleEvent({ type: 'installing' });
    updater.handleEvent({
      type: 'failed',
      phase: 'install',
      code: 'invalid',
      message: 'No verified download of build 313000048; download it again.',
    });
    const missing = await updater.status();
    assertEqualOrThrow(missing.status, 'available', 'a missing staged APK asks for a new download');
    assertEqualOrThrow(missing.android?.failure?.phase, 'install', 'the install failure is shown');
    await new Promise((resolve) => setImmediate(resolve));
    assertEqualOrThrow(
      shell.methods().at(-1),
      'update.discard',
      'an APK Android rejected is deleted, so the next download fetches it again',
    );
    const before = shell.methods().length;
    assertEqualOrThrow((await updater.download()).success, true, 'the update downloads again');
    assertEqualOrThrow(shell.methods().length, before + 1, 'the new download reaches the shell');
  }

  console.log('\n--- Download during a check waits for it ---');
  {
    const { updater, shell } = makeUpdater();
    shell.setDevice({ unmetered: false });
    const checking = updater.check();
    const download = await updater.download();
    await checking;
    assertEqualOrThrow(download.success, true, 'Download pressed while checking still downloads');
    assertEqualOrThrow(
      shell.methods().filter((m) => m === 'update.download').length,
      1,
      'exactly one download is requested',
    );
  }
}

async function main(): Promise<void> {
  pureDecisions();
  const key = randomBytes(32);
  platform.setPlatformHost(
    createAndroidPlatformHost({
      userDataDir: userData,
      documentsDir: path.join(testDir, 'documents'),
      version: '3.12.0',
      locale: 'en-IN',
      countryCode: 'IN',
      secretKey: key,
      openExternal: async () => undefined,
    }),
  );
  fs.writeFileSync(
    path.join(userData, 'master-pin.enc'),
    createKeyedSafeStorage(key).encryptString(
      JSON.stringify({ hash: bcrypt.hashSync('2468', 4), createdAt: 'x', updatedAt: 'x' }),
    ),
  );
  initTestDb();
  try {
    await updaterOnDevice();
    await shellOrdering();
  } finally {
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
  console.log('\nandroid-app-update: all assertions passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
