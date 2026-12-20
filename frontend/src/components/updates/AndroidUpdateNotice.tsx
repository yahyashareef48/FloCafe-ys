'use client';

/** Android self-update detail: why an install cannot start yet, and what went wrong. */

import { AlertTriangle } from 'lucide-react';
import { useLocale, useTranslations } from 'use-intl';
import { Ltr } from '@/components/layout/Ltr';
import type { AndroidUpdateDetail } from '@/types/electron';

const BLOCKED_KEYS = {
  'shift-open': 'androidBlockedShiftOpen',
  'orders-open': 'androidBlockedOrdersOpen',
  'permission-needed': 'androidBlockedPermission',
  'no-build-for-device': 'androidBlockedNoBuild',
  'min-sdk': 'androidBlockedMinSdk',
} as const;

const FAILURE_KEYS = {
  network: 'androidFailNetwork',
  http: 'androidFailNetwork',
  'no-space': 'androidFailSpace',
  storage: 'androidFailSpace',
  'size-mismatch': 'androidFailDamaged',
  'hash-mismatch': 'androidFailDamaged',
  'not-an-apk': 'androidFailDamaged',
  invalid: 'androidFailDamaged',
  'package-mismatch': 'androidFailNotGenuine',
  'certificate-mismatch': 'androidFailNotGenuine',
  'not-newer': 'androidFailIncompatible',
  'min-sdk': 'androidFailIncompatible',
  incompatible: 'androidFailIncompatible',
  conflict: 'androidFailIncompatible',
  blocked: 'androidFailBlocked',
  'auto-blocker': 'androidFailAutoBlocker',
  aborted: 'androidFailCancelled',
} as const;

function failureKey(code: string) {
  return Object.prototype.hasOwnProperty.call(FAILURE_KEYS, code)
    ? FAILURE_KEYS[code as keyof typeof FAILURE_KEYS]
    : 'androidFailGeneric';
}

export function useDownloadSize(bytes: number | undefined): string | null {
  const locale = useLocale();
  if (!bytes) return null;
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: 'megabyte',
    maximumFractionDigits: 1,
  }).format(bytes / (1024 * 1024));
}

export function AndroidUpdateNotice({
  detail,
  onAllowInstalls,
}: {
  detail: AndroidUpdateDetail;
  onAllowInstalls: () => void;
}) {
  const t = useTranslations('update');
  const tSettings = useTranslations('settings');
  const failure = detail.failure && detail.failure.phase !== 'check' ? detail.failure : null;

  return (
    <>
      {detail.blockedReason && (
        <div
          className="mt-3 flex flex-wrap items-center gap-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
          data-testid="android-update-blocked"
        >
          <AlertTriangle size={16} className="shrink-0" aria-hidden />
          <span className="flex-1">{t(BLOCKED_KEYS[detail.blockedReason])}</span>
          {detail.blockedReason === 'permission-needed' && (
            <button
              type="button"
              onClick={onAllowInstalls}
              data-testid="android-allow-installs"
              className="rounded-md bg-amber-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-700"
            >
              {t('androidAllowInstallsButton')}
            </button>
          )}
        </div>
      )}
      {failure && (
        <div className="mt-3" data-testid="android-update-failure">
          <p className="text-sm text-red-600 dark:text-red-300">{t(failureKey(failure.code))}</p>
          {failure.message && (
            <details className="mt-1">
              <summary className="text-xs text-muted-foreground cursor-pointer">
                {tSettings('errorDetails')}
              </summary>
              <p className="text-xs text-muted-foreground mt-0.5 break-all">
                <Ltr>
                  {failure.code}: {failure.message}
                </Ltr>
              </p>
            </details>
          )}
        </div>
      )}
    </>
  );
}
