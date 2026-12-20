/**
 * Self-update for the Android main tablet from this repository's GitHub Releases. Node decides
 * when to check, what to offer and when an install may start; the shell's `AppUpdater` downloads,
 * verifies and installs the APK and reports back through `update.event`.
 */
import * as fs from 'fs';
import * as path from 'path';
import { getDatabase, getSettingValue, upsertSettings, withDatabaseRequest } from '../db';
import { now } from '../services/clock';
import { authorizeMasterPin, type MasterPinAuthResult } from '../services/master-pin';
import { getOpenSession } from '../services/shift-session-gate';
import {
  AUTO_UPDATE_CHECK_SETTING_KEY,
  parseStoredAutoUpdateCheckEnabled,
  type StoredUpdateStatus,
  type UpdateFailureReason,
} from '../update-state';
import { callNative } from './native-bridge';

export const RELEASE_MANIFEST_URL =
  'https://github.com/yahyashareef48/FloCafe-ys/releases/latest/download/android-update.json';
export const MANIFEST_OVERRIDE_FILE = 'update-manifest-url';
export const MANIFEST_TIMEOUT_MS = 15_000;
const MANIFEST_MAX_CHARS = 64 * 1024;
export const FIRST_CHECK_DELAY_MS = 60_000;
export const CHECK_INTERVAL_MS = 12 * 60 * 60_000;
export const CHECK_JITTER_MS = 60 * 60_000;
export const RETRY_BASE_MS = 30 * 60_000;

// ---- Data shapes ------------------------------------------------------------------------------

export interface DeviceInfo {
  packageName: string;
  versionName: string;
  versionCode: number;
  sdkInt: number;
  supportedAbis: string[];
  debuggable: boolean;
  canRequestPackageInstalls: boolean;
  unmetered: boolean;
  manufacturer: string;
  model: string;
  filesDir: string;
}

export interface ApkEntry {
  url: string;
  sha256: string;
  size: number;
}

export interface UpdateManifest {
  schema: 1;
  packageName: string;
  versionName: string;
  versionCode: number;
  minSdk: number;
  releaseDate?: string;
  notesUrl?: string;
  apks: Readonly<Record<string, ApkEntry>>;
}

export type OfferBlock = 'no-build-for-device' | 'min-sdk';

/** A release newer than the installed app. `apk` is null exactly when no build fits the device. */
export interface UpdateOffer {
  versionName: string;
  versionCode: number;
  label: string;
  minSdk: number;
  releaseDate?: string;
  notesUrl?: string;
  apk: (ApkEntry & { abi: string }) | null;
  blocked: OfferBlock | null;
}

export type FailurePhase = 'check' | 'download' | 'verify' | 'install';

export interface UpdateFailure {
  phase: FailurePhase;
  code: string;
  message: string;
}

export type UpdatePhase =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'up-to-date' }
  | { kind: 'offline'; message: string }
  | { kind: 'check-failed'; reason: UpdateFailureReason; failure: UpdateFailure }
  | { kind: 'available'; offer: UpdateOffer; failure?: UpdateFailure }
  | { kind: 'downloading'; offer: UpdateOffer; percent: number }
  | { kind: 'ready'; offer: UpdateOffer; failure?: UpdateFailure };

export interface UpdaterState {
  phase: UpdatePhase;
  device: DeviceInfo | null;
  lastCheckedAt?: string;
}

export type CheckResult =
  | { kind: 'offline'; message: string }
  | { kind: 'failed'; reason: UpdateFailureReason; failure: UpdateFailure }
  | { kind: 'up-to-date' }
  | { kind: 'offer'; offer: UpdateOffer };

export const SHELL_FAILURE_CODES = [
  'network',
  'http',
  'no-space',
  'size-mismatch',
  'hash-mismatch',
  'not-an-apk',
  'package-mismatch',
  'certificate-mismatch',
  'not-newer',
  'min-sdk',
  'permission-needed',
  'blocked',
  'aborted',
  'conflict',
  'storage',
  'incompatible',
  'invalid',
  'unknown',
] as const;

export type UpdateEvent =
  | { type: 'progress'; receivedBytes: number; totalBytes: number }
  | { type: 'ready'; versionCode: number; versionName: string }
  | {
      type: 'failed';
      phase: Exclude<FailurePhase, 'check'>;
      code: (typeof SHELL_FAILURE_CODES)[number];
      message: string;
    }
  | { type: 'pending-user-action' }
  | { type: 'installing' };

export interface InstallFacts {
  shiftOpen: boolean;
  openOrders: number;
}

export type InstallGate = 'shift-open' | 'orders-open';

export interface AndroidUpdateDetail {
  installed: { versionName: string; versionCode: number; label: string };
  available?: {
    versionName: string;
    versionCode: number;
    label: string;
    sizeBytes: number;
    notesUrl?: string;
  };
  blockedReason?: InstallGate | 'permission-needed' | OfferBlock;
  failure?: UpdateFailure;
  lastCheckedAt?: string;
  autoCheck: boolean;
}

export type AndroidUpdateStatus = StoredUpdateStatus & { android?: AndroidUpdateDetail };

export interface ActionResult {
  success: boolean;
  error?: string;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

// ---- Parsing at the boundaries ----------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function isAllowedUrl(value: unknown, allowHttp: boolean): value is string {
  if (typeof value !== 'string') return false;
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || (allowHttp && protocol === 'http:');
  } catch {
    return false;
  }
}

export function parseManifest(
  raw: unknown,
  expected: { packageName: string; allowHttp: boolean },
): Parsed<UpdateManifest> {
  const fail = (error: string): Parsed<UpdateManifest> => ({ ok: false, error });
  const scheme = expected.allowHttp ? 'http(s)' : 'https';
  if (!isRecord(raw)) return fail('the manifest is not a JSON object');
  if (raw.schema !== 1) return fail(`unsupported manifest schema ${JSON.stringify(raw.schema)}`);
  if (raw.packageName !== expected.packageName)
    return fail(`the manifest is for ${JSON.stringify(raw.packageName)}`);
  const { versionName, versionCode, minSdk, releaseDate, notesUrl } = raw;
  if (typeof versionName !== 'string' || !/^\S{1,64}$/.test(versionName))
    return fail('versionName is missing or malformed');
  if (!isPositiveInteger(versionCode)) return fail('versionCode is not a positive integer');
  if (!isPositiveInteger(minSdk)) return fail('minSdk is not a positive integer');
  if (
    releaseDate !== undefined &&
    (typeof releaseDate !== 'string' || Number.isNaN(Date.parse(releaseDate)))
  )
    return fail('releaseDate is not a date');
  if (notesUrl !== undefined && !isAllowedUrl(notesUrl, expected.allowHttp))
    return fail(`notesUrl is not an ${scheme} URL`);
  if (!isRecord(raw.apks) || Object.keys(raw.apks).length === 0)
    return fail('the manifest lists no APKs');
  const apks: [string, ApkEntry][] = [];
  for (const [abi, entry] of Object.entries(raw.apks)) {
    if (!isRecord(entry)) return fail(`apks.${abi} is not an object`);
    if (!isAllowedUrl(entry.url, expected.allowHttp))
      return fail(`apks.${abi}.url is not an ${scheme} URL`);
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256))
      return fail(`apks.${abi}.sha256 is not 64 lowercase hex characters`);
    if (!isPositiveInteger(entry.size)) return fail(`apks.${abi}.size is not a positive integer`);
    apks.push([abi, { url: entry.url, sha256: entry.sha256, size: entry.size }]);
  }
  return {
    ok: true,
    value: {
      schema: 1,
      packageName: expected.packageName,
      versionName,
      versionCode,
      minSdk,
      ...(releaseDate !== undefined ? { releaseDate } : {}),
      ...(notesUrl !== undefined ? { notesUrl } : {}),
      apks: Object.fromEntries(apks),
    },
  };
}

export function parseDeviceInfo(raw: unknown): DeviceInfo {
  const bad = (field: string) => new Error(`update.deviceInfo returned a bad ${field}`);
  if (!isRecord(raw)) throw bad('result');
  const text = (field: string): string => {
    const value = raw[field];
    if (typeof value !== 'string') throw bad(field);
    return value;
  };
  const flag = (field: string): boolean => {
    const value = raw[field];
    if (typeof value !== 'boolean') throw bad(field);
    return value;
  };
  const { versionCode, sdkInt, supportedAbis } = raw;
  if (!isPositiveInteger(versionCode)) throw bad('versionCode');
  if (!isPositiveInteger(sdkInt)) throw bad('sdkInt');
  if (!Array.isArray(supportedAbis) || !supportedAbis.every((abi) => typeof abi === 'string'))
    throw bad('supportedAbis');
  return {
    packageName: text('packageName'),
    versionName: text('versionName'),
    versionCode,
    sdkInt,
    supportedAbis,
    debuggable: flag('debuggable'),
    canRequestPackageInstalls: flag('canRequestPackageInstalls'),
    unmetered: flag('unmetered'),
    manufacturer: text('manufacturer'),
    model: text('model'),
    filesDir: text('filesDir'),
  };
}

export function parseUpdateEvent(raw: unknown): UpdateEvent | null {
  if (!isRecord(raw)) return null;
  switch (raw.type) {
    case 'progress':
      return isNonNegativeNumber(raw.receivedBytes) && isNonNegativeNumber(raw.totalBytes)
        ? { type: 'progress', receivedBytes: raw.receivedBytes, totalBytes: raw.totalBytes }
        : null;
    case 'ready':
      return isPositiveInteger(raw.versionCode) && typeof raw.versionName === 'string'
        ? { type: 'ready', versionCode: raw.versionCode, versionName: raw.versionName }
        : null;
    case 'failed': {
      const { phase, code, message } = raw;
      if (phase !== 'download' && phase !== 'verify' && phase !== 'install') return null;
      const known = SHELL_FAILURE_CODES.find((candidate) => candidate === code);
      return {
        type: 'failed',
        phase,
        code: known ?? 'unknown',
        message: typeof message === 'string' ? message : '',
      };
    }
    case 'pending-user-action':
    case 'installing':
      return { type: raw.type };
    default:
      return null;
  }
}

/** Release builds always read the fixed URL; a debuggable build may point at a test server. */
export function resolveManifestSource(
  debuggable: boolean,
  override: string | null,
): Parsed<{ url: string; allowHttp: boolean }> {
  const custom = debuggable ? (override?.trim() ?? '') : '';
  if (!custom) return { ok: true, value: { url: RELEASE_MANIFEST_URL, allowHttp: false } };
  if (!isAllowedUrl(custom, true))
    return { ok: false, error: `${MANIFEST_OVERRIDE_FILE} does not hold an http(s) URL` };
  return { ok: true, value: { url: custom, allowHttp: true } };
}

// ---- Decisions --------------------------------------------------------------------------------

export function buildLabel(versionName: string, versionCode: number): string {
  return `${versionName} (build ${versionCode % 10000})`;
}

export function pickAbi(
  supportedAbis: readonly string[],
  apks: Readonly<Record<string, ApkEntry>>,
): string | null {
  return supportedAbis.find((abi) => Object.prototype.hasOwnProperty.call(apks, abi)) ?? null;
}

export function evaluateManifest(manifest: UpdateManifest, device: DeviceInfo): CheckResult {
  if (manifest.versionCode <= device.versionCode) return { kind: 'up-to-date' };
  const abi = pickAbi(device.supportedAbis, manifest.apks);
  const apk = abi === null ? null : { abi, ...manifest.apks[abi] };
  return {
    kind: 'offer',
    offer: {
      versionName: manifest.versionName,
      versionCode: manifest.versionCode,
      label: buildLabel(manifest.versionName, manifest.versionCode),
      minSdk: manifest.minSdk,
      ...(manifest.releaseDate !== undefined ? { releaseDate: manifest.releaseDate } : {}),
      ...(manifest.notesUrl !== undefined ? { notesUrl: manifest.notesUrl } : {}),
      apk,
      blocked:
        apk === null ? 'no-build-for-device' : manifest.minSdk > device.sdkInt ? 'min-sdk' : null,
    },
  };
}

/**
 * Folds a finished check into the state it started from. A failed check never drops an update
 * that is already offered, downloading or staged: automatic checks fail quietly.
 */
export function applyCheckResult(previous: UpdatePhase, result: CheckResult): UpdatePhase {
  const held =
    previous.kind === 'available' || previous.kind === 'downloading' || previous.kind === 'ready'
      ? previous
      : null;
  switch (result.kind) {
    case 'offline':
      return held ?? { kind: 'offline', message: result.message };
    case 'failed':
      return held ?? { kind: 'check-failed', reason: result.reason, failure: result.failure };
    case 'up-to-date':
      return { kind: 'up-to-date' };
    case 'offer':
      if (held && held.offer.versionCode === result.offer.versionCode && held.kind !== 'available')
        return held;
      return { kind: 'available', offer: result.offer };
  }
}

export function shouldAutoDownload(
  phase: UpdatePhase,
  autoCheck: boolean,
  unmetered: boolean,
): phase is Extract<UpdatePhase, { kind: 'available' }> {
  return phase.kind === 'available' && phase.offer.blocked === null && autoCheck && unmetered;
}

export function downloadPercent(receivedBytes: number, totalBytes: number): number {
  if (totalBytes <= 0) return 0;
  return Math.min(100, Math.floor((receivedBytes / totalBytes) * 1000) / 10);
}

/** Samsung reports Auto Blocker as a plain `blocked`; the screen needs to say how to turn it off. */
export function displayFailureCode(code: string, manufacturer: string | undefined): string {
  return code === 'blocked' && /samsung/i.test(manufacturer ?? '') ? 'auto-blocker' : code;
}

export function applyEvent(state: UpdaterState, event: UpdateEvent): UpdaterState {
  const { phase } = state;
  if (phase.kind !== 'available' && phase.kind !== 'downloading' && phase.kind !== 'ready')
    return state;
  const { offer } = phase;
  switch (event.type) {
    case 'progress': {
      if (phase.kind !== 'downloading') return state;
      const total = event.totalBytes > 0 ? event.totalBytes : (offer.apk?.size ?? 0);
      return {
        ...state,
        phase: { ...phase, percent: downloadPercent(event.receivedBytes, total) },
      };
    }
    case 'ready':
      return event.versionCode === offer.versionCode
        ? { ...state, phase: { kind: 'ready', offer } }
        : state;
    case 'failed': {
      if (event.code === 'permission-needed') {
        return {
          phase: phase.kind === 'ready' ? { kind: 'ready', offer } : phase,
          device: state.device && { ...state.device, canRequestPackageInstalls: false },
          ...(state.lastCheckedAt ? { lastCheckedAt: state.lastCheckedAt } : {}),
        };
      }
      const failure: UpdateFailure = {
        phase: event.phase,
        code: displayFailureCode(event.code, state.device?.manufacturer),
        message: event.message,
      };
      // An `invalid` install failure means the shell has no usable staged APK for this build.
      const keepsDownload =
        event.phase === 'install' && phase.kind === 'ready' && event.code !== 'invalid';
      return { ...state, phase: { kind: keepsDownload ? 'ready' : 'available', offer, failure } };
    }
    case 'pending-user-action':
    case 'installing':
      return phase.kind === 'ready' && phase.failure
        ? { ...state, phase: { kind: 'ready', offer } }
        : state;
  }
}

export function installGate(facts: InstallFacts): InstallGate | null {
  if (facts.shiftOpen) return 'shift-open';
  if (facts.openOrders > 0) return 'orders-open';
  return null;
}

export function nextCheckDelay(consecutiveFailures: number, random: number): number {
  if (consecutiveFailures <= 0)
    return CHECK_INTERVAL_MS + Math.round((random * 2 - 1) * CHECK_JITTER_MS);
  return Math.min(CHECK_INTERVAL_MS, RETRY_BASE_MS * 2 ** (consecutiveFailures - 1));
}

export function toUpdateStatus(
  state: UpdaterState,
  context: { autoCheck: boolean; gate: InstallGate | null },
): AndroidUpdateStatus {
  const { phase, device } = state;
  const offer = 'offer' in phase ? phase.offer : undefined;
  const release = offer
    ? { version: offer.label, ...(offer.releaseDate ? { releaseDate: offer.releaseDate } : {}) }
    : {};
  const base: StoredUpdateStatus = (() => {
    switch (phase.kind) {
      case 'idle':
        return { status: 'not-checked-yet' };
      case 'checking':
        return { status: 'checking' };
      case 'up-to-date':
        return { status: 'up-to-date' };
      case 'offline':
        return { status: 'offline', reason: 'unknown', error: phase.message };
      case 'check-failed':
        return { status: 'check-failed', reason: phase.reason, error: phase.failure.message };
      case 'available':
        return { status: 'available', ...release };
      case 'downloading':
        return { status: 'downloading', ...release, percent: phase.percent };
      case 'ready':
        return { status: 'ready-to-install', ...release };
    }
  })();
  if (!device) return base;
  const failure = 'failure' in phase ? phase.failure : undefined;
  const blockedReason =
    phase.kind === 'available'
      ? (phase.offer.blocked ?? undefined)
      : phase.kind === 'ready'
        ? (context.gate ?? (device.canRequestPackageInstalls ? undefined : 'permission-needed'))
        : undefined;
  return {
    ...base,
    android: {
      installed: {
        versionName: device.versionName,
        versionCode: device.versionCode,
        label: buildLabel(device.versionName, device.versionCode),
      },
      ...(offer
        ? {
            available: {
              versionName: offer.versionName,
              versionCode: offer.versionCode,
              label: offer.label,
              sizeBytes: offer.apk?.size ?? 0,
              ...(offer.notesUrl ? { notesUrl: offer.notesUrl } : {}),
            },
          }
        : {}),
      ...(blockedReason ? { blockedReason } : {}),
      ...(failure ? { failure } : {}),
      ...(state.lastCheckedAt ? { lastCheckedAt: state.lastCheckedAt } : {}),
      autoCheck: context.autoCheck,
    },
  };
}

// ---- The updater: bridge, network and timers --------------------------------------------------

export interface AppUpdaterDeps {
  callNative: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  readInstallFacts: () => Promise<InstallFacts>;
  readAutoCheck: () => Promise<boolean>;
  writeAutoCheck: (enabled: boolean) => Promise<void>;
  authorize: (pin: string | undefined) => MasterPinAuthResult;
  /** Records the approved install and checkpoints the database before Android replaces the app. */
  prepareInstall: (change: { from: string; to: string }) => Promise<void>;
  schedule: (run: () => void, delayMs: number) => () => void;
  random: () => number;
  now: () => Date;
  log: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
}

export interface AndroidAppUpdater {
  start(): void;
  stop(): void;
  status(): Promise<AndroidUpdateStatus>;
  check(): Promise<AndroidUpdateStatus>;
  download(): Promise<ActionResult>;
  install(pin: unknown): Promise<ActionResult>;
  autoCheck(enabled: boolean | undefined): Promise<{ enabled: boolean } | ActionResult>;
  openInstallPermission(): Promise<ActionResult>;
  handleEvent(data: unknown): { accepted: boolean };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readManifestOverride(device: DeviceInfo): string | null {
  if (!device.debuggable) return null;
  try {
    return fs.readFileSync(path.join(device.filesDir, MANIFEST_OVERRIDE_FILE), 'utf8');
  } catch {
    return null;
  }
}

export function createAndroidAppUpdater(deps: AppUpdaterDeps): AndroidAppUpdater {
  let state: UpdaterState = { phase: { kind: 'idle' }, device: null };
  let checkInFlight: Promise<AndroidUpdateStatus> | null = null;
  let installing = false;
  let running = false;
  let failedChecks = 0;
  let cancelTimer: (() => void) | null = null;

  const readAutoCheck = () => deps.readAutoCheck().catch(() => true);

  async function refreshDevice(): Promise<DeviceInfo> {
    const device = parseDeviceInfo(await deps.callNative('update.deviceInfo', {}));
    state = { ...state, device };
    return device;
  }

  async function status(): Promise<AndroidUpdateStatus> {
    if (state.phase.kind === 'ready' && state.device && !state.device.canRequestPackageInstalls)
      await refreshDevice().catch(() => undefined);
    const [autoCheck, gate] = await Promise.all([
      readAutoCheck(),
      state.phase.kind === 'ready'
        ? deps
            .readInstallFacts()
            .then(installGate)
            .catch(() => null)
        : null,
    ]);
    return toUpdateStatus(state, { autoCheck, gate });
  }

  async function fetchCheckResult(): Promise<CheckResult> {
    const failed = (
      code: string,
      message: string,
      reason: UpdateFailureReason = 'unknown',
    ): CheckResult => ({ kind: 'failed', reason, failure: { phase: 'check', code, message } });
    let device: DeviceInfo;
    try {
      device = await refreshDevice();
    } catch (error) {
      return failed('unknown', `Could not read this device: ${describe(error)}`);
    }
    const source = resolveManifestSource(device.debuggable, readManifestOverride(device));
    if (!source.ok) return failed('invalid', source.error);
    let response: Response;
    let body: string;
    try {
      response = await deps.fetch(source.value.url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
      });
      body = await response.text();
    } catch (error) {
      return { kind: 'offline', message: describe(error) };
    }
    if (!response.ok)
      return failed(
        'http',
        `The update server answered HTTP ${response.status}`,
        response.status === 404 ? 'manifest-missing' : 'unknown',
      );
    if (body.length > MANIFEST_MAX_CHARS) return failed('invalid', 'The manifest is too large');
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      return failed('invalid', 'The manifest is not JSON');
    }
    const manifest = parseManifest(raw, {
      packageName: device.packageName,
      allowHttp: source.value.allowHttp,
    });
    if (!manifest.ok) return failed('invalid', `Bad manifest: ${manifest.error}`);
    return evaluateManifest(manifest.value, device);
  }

  async function startDownload(offer: UpdateOffer): Promise<ActionResult> {
    if (!offer.apk || offer.blocked) return { success: false, error: 'No build fits this device.' };
    state = { ...state, phase: { kind: 'downloading', offer, percent: 0 } };
    try {
      await deps.callNative('update.download', {
        url: offer.apk.url,
        sha256: offer.apk.sha256,
        size: offer.apk.size,
        versionCode: offer.versionCode,
        versionName: offer.versionName,
      });
      return { success: true };
    } catch (error) {
      const message = describe(error);
      if (state.phase.kind === 'downloading' && state.phase.offer === offer) {
        state = {
          ...state,
          phase: {
            kind: 'available',
            offer,
            failure: { phase: 'download', code: 'unknown', message },
          },
        };
      }
      return { success: false, error: message };
    }
  }

  async function runCheck(): Promise<AndroidUpdateStatus> {
    const previous = state.phase;
    if (previous.kind !== 'available' && previous.kind !== 'ready')
      state = { ...state, phase: { kind: 'checking' } };
    const result = await fetchCheckResult();
    const base = state.phase.kind === 'checking' ? previous : state.phase;
    state = {
      ...state,
      phase: applyCheckResult(base, result),
      lastCheckedAt: deps.now().toISOString(),
    };
    if (result.kind === 'offline' || result.kind === 'failed')
      deps.log.warn(
        '[Update] Android update check failed:',
        result.kind === 'offline' ? result.message : result.failure.message,
      );
    if (result.kind === 'up-to-date')
      void deps
        .callNative('update.discard', {})
        .catch((error) =>
          deps.log.warn('[Update] Could not discard staged update files:', describe(error)),
        );
    const phase = state.phase;
    if (shouldAutoDownload(phase, await readAutoCheck(), state.device?.unmetered === true)) {
      deps.log.info(`[Update] Downloading ${phase.offer.label} on an unmetered network`);
      await startDownload(phase.offer);
    }
    return status();
  }

  function check(): Promise<AndroidUpdateStatus> {
    if (state.phase.kind === 'downloading') return status();
    checkInFlight ??= runCheck().finally(() => {
      checkInFlight = null;
    });
    return checkInFlight;
  }

  function scheduleCheck(delayMs: number): void {
    cancelTimer?.();
    cancelTimer = deps.schedule(() => {
      cancelTimer = null;
      void automaticCheck();
    }, delayMs);
  }

  async function automaticCheck(): Promise<void> {
    if (!running || !(await readAutoCheck())) return;
    await check().catch((error) =>
      deps.log.warn('[Update] Automatic check failed:', describe(error)),
    );
    failedChecks =
      state.phase.kind === 'offline' || state.phase.kind === 'check-failed' ? failedChecks + 1 : 0;
    if (running) scheduleCheck(nextCheckDelay(failedChecks, deps.random()));
  }

  async function install(pin: unknown): Promise<ActionResult> {
    const { phase, device } = state;
    if (phase.kind !== 'ready' || !device)
      return { success: false, error: 'No downloaded update is ready to install.' };
    if (installing) return { success: false, error: 'The install is already starting.' };
    installing = true;
    try {
      let gate: InstallGate | null;
      try {
        gate = installGate(await deps.readInstallFacts());
      } catch (error) {
        deps.log.warn('[Update] Could not read open shifts and orders:', describe(error));
        return { success: false, error: 'Could not check for an open shift or orders. Try again.' };
      }
      if (gate === 'shift-open')
        return { success: false, error: 'Close the shift first, then install the update.' };
      if (gate === 'orders-open')
        return {
          success: false,
          error: 'Finish or cancel open orders first, then install the update.',
        };
      const auth = deps.authorize(typeof pin === 'string' ? pin : undefined);
      if (!auth.ok) {
        deps.log.warn(`[Update] Install denied by the Master PIN gate: ${auth.error}`);
        return { success: false, error: auth.error };
      }
      await deps.prepareInstall({
        from: buildLabel(device.versionName, device.versionCode),
        to: phase.offer.label,
      });
      const result = await deps.callNative('update.install', {
        versionCode: phase.offer.versionCode,
      });
      if (isRecord(result) && result.status === 'permission-needed') {
        if (state.device)
          state = { ...state, device: { ...state.device, canRequestPackageInstalls: false } };
        return {
          success: false,
          error: 'Allow installs from Al Baik POS on the screen that opened, then install again.',
        };
      }
      return { success: true };
    } catch (error) {
      deps.log.warn('[Update] Install could not start:', describe(error));
      return { success: false, error: describe(error) };
    } finally {
      installing = false;
    }
  }

  return {
    start() {
      running = true;
      void refreshDevice().catch((error) =>
        deps.log.warn('[Update] Could not read update device info:', describe(error)),
      );
      scheduleCheck(FIRST_CHECK_DELAY_MS);
    },
    stop() {
      running = false;
      cancelTimer?.();
      cancelTimer = null;
    },
    status,
    check,
    async download() {
      if (checkInFlight) await checkInFlight.catch(() => undefined);
      const { phase } = state;
      if (phase.kind === 'downloading' || phase.kind === 'ready') return { success: true };
      if (phase.kind !== 'available')
        return { success: false, error: 'No update is waiting to download.' };
      return startDownload(phase.offer);
    },
    install,
    async autoCheck(enabled) {
      if (enabled === undefined) return { enabled: await readAutoCheck() };
      try {
        await deps.writeAutoCheck(enabled);
      } catch (error) {
        deps.log.warn('[Update] Could not save the automatic update preference:', describe(error));
        return { success: false, error: 'Could not save the automatic update preference' };
      }
      if (running) {
        if (enabled) scheduleCheck(FIRST_CHECK_DELAY_MS);
        else {
          cancelTimer?.();
          cancelTimer = null;
        }
      }
      return { success: true, enabled };
    },
    async openInstallPermission() {
      try {
        await deps.callNative('update.openInstallPermission', {});
        return { success: true };
      } catch (error) {
        return { success: false, error: describe(error) };
      }
    },
    handleEvent(data) {
      const event = parseUpdateEvent(data);
      if (!event) {
        deps.log.warn('[Update] Ignoring a malformed update.event');
        return { accepted: false };
      }
      if (event.type === 'failed')
        deps.log.warn(`[Update] ${event.phase} failed (${event.code}): ${event.message}`);
      else if (event.type !== 'progress') deps.log.info(`[Update] Shell reported ${event.type}`);
      state = applyEvent(state, event);
      // Android rejected the staged APK itself, so the next download must fetch it again.
      if (event.type === 'failed' && event.phase === 'install' && event.code === 'invalid')
        void deps
          .callNative('update.discard', {})
          .catch((error) =>
            deps.log.warn('[Update] Could not discard staged update files:', describe(error)),
          );
      return { accepted: true };
    },
  };
}

// ---- Production wiring ------------------------------------------------------------------------

export function readInstallFacts(): InstallFacts {
  const db = getDatabase();
  const { n } = db
    .prepare(
      "SELECT COUNT(*) AS n FROM orders WHERE status IN ('pending', 'preparing', 'ready', 'served')",
    )
    .get() as { n: number };
  return {
    shiftOpen: getOpenSession(db) !== undefined,
    openOrders: n,
  };
}

export function androidAppUpdaterDeps(): AppUpdaterDeps {
  return {
    callNative: (method, params) => callNative(method, params, { timeoutMs: 30_000 }),
    fetch: (url, init) => fetch(url, init),
    readInstallFacts: () => withDatabaseRequest(readInstallFacts),
    readAutoCheck: () =>
      withDatabaseRequest(() =>
        parseStoredAutoUpdateCheckEnabled(getSettingValue(AUTO_UPDATE_CHECK_SETTING_KEY)),
      ),
    writeAutoCheck: (enabled) =>
      withDatabaseRequest(() =>
        upsertSettings({ [AUTO_UPDATE_CHECK_SETTING_KEY]: enabled ? 'true' : 'false' }),
      ),
    authorize: (pin) => authorizeMasterPin(pin, 'ipc:restart-and-install'),
    prepareInstall: ({ from, to }) =>
      withDatabaseRequest(() => {
        upsertSettings({
          android_update_last_install_at: now(),
          android_update_last_install: `${from} -> ${to}`,
        });
        console.warn(`[Update] Master PIN approved installing ${to} over ${from}`);
        getDatabase().pragma('wal_checkpoint(TRUNCATE)');
      }),
    schedule: (run, delayMs) => {
      const timer = setTimeout(run, delayMs);
      timer.unref();
      return () => clearTimeout(timer);
    },
    random: Math.random,
    now: () => new Date(),
    log: { info: (...args) => console.log(...args), warn: (...args) => console.warn(...args) },
  };
}
