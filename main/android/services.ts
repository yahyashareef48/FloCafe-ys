/** Starts and stops the Android main-tablet runtime in the same order as the Electron shell. */
import {
  beginDatabaseShutdown,
  closeDatabase,
  initDatabase,
  removeKeptBackups,
  waitForDatabaseRequests,
} from '../db';
import { startServer, stopServer } from '../server';
import { getServerPort } from '../server-state';
import { getKdsPort, startKdsServer, stopKdsServer } from '../kds-server';
import { getServerAppPort, startServerApp, stopServerApp } from '../server-app';
import { cloudSync } from '../services/cloud-sync';
import { googleDrive } from '../services/google-drive';
import { localBackup } from '../services/local-backup';
import {
  requestShutdown as requestWhatsAppShutdown,
  shutdown as shutdownWhatsApp,
} from '../services/whatsapp';
import { initPrinter } from '../printers/thermal';
import { createShutdownCoordinator, waitForHttpShutdownWork } from '../shutdown';
import { androidAppUpdaterDeps, createAndroidAppUpdater } from './app-update';
import { createAndroidHostActionHandler, type HostActionHandler } from './host-action-routes';

export interface AndroidRuntimeInfo {
  serverPort: number;
  kdsPort: number;
  serverAppPort: number;
}

const shutdownController = new AbortController();
const appUpdater = createAndroidAppUpdater(androidAppUpdaterDeps());

const cleanup = createShutdownCoordinator(() => [
  { name: 'app updater', run: () => appUpdater.stop(), blocksDatabase: true },
  { name: 'Server App', run: () => stopServerApp(), blocksDatabase: true },
  { name: 'Main server', run: () => stopServer(), blocksDatabase: true },
  { name: 'KDS server', run: () => stopKdsServer(), blocksDatabase: true },
  { name: 'cloud sync', run: () => cloudSync.shutdown(), blocksDatabase: true },
  { name: 'Google Drive', run: () => googleDrive.stop(), blocksDatabase: true },
  { name: 'local backup', run: () => localBackup.stop(), blocksDatabase: true },
  { name: 'WhatsApp', run: () => shutdownWhatsApp(), blocksDatabase: true },
  { name: 'HTTP handler cleanup', run: () => waitForHttpShutdownWork(), blocksDatabase: true },
  { name: 'database admission', run: () => beginDatabaseShutdown(), blocksDatabase: true },
  { name: 'database requests', run: () => waitForDatabaseRequests(), blocksDatabase: true },
  { name: 'database', run: () => closeDatabase(), databaseClose: true },
]);

export function isAndroidShutdownRequested(): boolean {
  return shutdownController.signal.aborted;
}

function throwIfShutdownRequested(): void {
  if (shutdownController.signal.aborted) {
    throw Object.assign(new Error('Android runtime startup cancelled during shutdown'), {
      code: 'ERR_SHUTDOWN_ABORTED',
    });
  }
}

// Mirrors the Electron initialize() order. Telemetry, PostHog, cloud sync, Google Drive and
// scheduled backups are never started on Android.
export async function startAndroidServices(): Promise<AndroidRuntimeInfo> {
  initDatabase();
  const removedBackups = removeKeptBackups();
  if (removedBackups > 0)
    console.log(`[Android] Removed ${removedBackups} kept backup(s); backups are off`);
  throwIfShutdownRequested();
  await startServer();
  throwIfShutdownRequested();
  await startKdsServer();
  throwIfShutdownRequested();
  await startServerApp();
  throwIfShutdownRequested();
  await initPrinter();
  appUpdater.start();
  return {
    serverPort: getServerPort(),
    kdsPort: getKdsPort(),
    serverAppPort: getServerAppPort(),
  };
}

export function androidHostActions(): HostActionHandler {
  return createAndroidHostActionHandler(shutdownController.signal, appUpdater);
}

export function handleAppUpdateEvent(data: unknown): { accepted: boolean } {
  return appUpdater.handleEvent(data);
}

export async function stopAndroidServices(): Promise<void> {
  if (!shutdownController.signal.aborted) {
    requestWhatsAppShutdown();
    shutdownController.abort();
  }
  await cleanup();
}
