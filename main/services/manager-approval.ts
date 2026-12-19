import { getDatabase, verifyPinAsync } from '../db';
import { hasPermission } from './authorization';
import {
  checkPinRateLimit,
  clearPinRateLimit,
  isPinRateLimited,
  normalizeIpForRateLimit,
  withPinVerificationLock,
} from '../middleware/security';
import type { PermissionId } from '../../shared/permissions';

export interface ManagerApproval {
  id: string;
  verifiedPinHash: string;
  permission: PermissionId;
}

interface ApproverRow {
  id: string;
  pin_hash: string | null;
  is_active: number;
}

function invalidPin(): Error {
  return Object.assign(new Error('Invalid manager PIN'), {
    statusCode: 403,
    code: 'approval_invalid',
  });
}

function rateLimited(): Error {
  return Object.assign(new Error('Too many PIN attempts. Try again in 15 minutes.'), {
    statusCode: 429,
  });
}

/**
 * Verifies a manager PIN for an action: the approver must be active, hold `permission` and own
 * the PIN. Uses the shared PIN rate limiter keyed per client and scope. Callers re-check the
 * approver inside their write transaction with `revalidateManagerApproval`.
 */
export async function verifyManagerApproval(input: {
  pin: unknown;
  approverId?: unknown;
  permission: PermissionId;
  scope: string;
  ip?: string;
}): Promise<ManagerApproval> {
  const rateLimitKey = `pin:${normalizeIpForRateLimit(input.ip || 'unknown')}:offer-${input.scope}`;
  if (isPinRateLimited(rateLimitKey)) throw rateLimited();
  if (typeof input.pin !== 'string' || !/^\d{4,6}$/.test(input.pin)) {
    checkPinRateLimit(rateLimitKey);
    throw invalidPin();
  }
  const pin = input.pin;
  const approverId =
    input.approverId !== undefined && input.approverId !== null && String(input.approverId).trim()
      ? String(input.approverId).trim()
      : null;
  const db = getDatabase();

  return withPinVerificationLock(rateLimitKey, async () => {
    if (isPinRateLimited(rateLimitKey)) throw rateLimited();
    const candidates = approverId
      ? (db
          .prepare('SELECT id, pin_hash, is_active FROM users WHERE id = ?')
          .all(approverId) as ApproverRow[])
      : (db
          .prepare(
            'SELECT id, pin_hash, is_active FROM users WHERE pin_hash IS NOT NULL AND is_active = 1',
          )
          .all() as ApproverRow[]);
    for (const candidate of candidates) {
      if (
        candidate.is_active === 1 &&
        candidate.pin_hash &&
        hasPermission(candidate.id, input.permission) &&
        (await verifyPinAsync(candidate.pin_hash, pin))
      ) {
        clearPinRateLimit(rateLimitKey);
        return {
          id: candidate.id,
          verifiedPinHash: candidate.pin_hash,
          permission: input.permission,
        };
      }
    }
    checkPinRateLimit(rateLimitKey);
    throw invalidPin();
  });
}

/** Re-checks a verified approver inside the write transaction. */
export function revalidateManagerApproval(
  db: ReturnType<typeof getDatabase>,
  approval: ManagerApproval,
): void {
  const approver = db
    .prepare('SELECT id, pin_hash, is_active FROM users WHERE id = ?')
    .get(approval.id) as ApproverRow | undefined;
  if (
    !approver ||
    approver.is_active !== 1 ||
    approver.pin_hash !== approval.verifiedPinHash ||
    !hasPermission(approver.id, approval.permission)
  ) {
    throw invalidPin();
  }
}
