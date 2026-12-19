'use client';

import { useTranslations } from 'use-intl';
import { ApproverSelect } from '@/components/ApproverSelect';
import type { useManagerApprovers } from '@/hooks/useManagerApprovers';

/** Approver picker and manager PIN, as the discount approval in checkout shows them. */
export function ManagerApprovalFields({
  approvers,
  approverId,
  onApproverChange,
  pin,
  onPinChange,
  disabled = false,
  idPrefix,
}: {
  approvers: ReturnType<typeof useManagerApprovers>;
  approverId: string | null;
  onApproverChange: (id: string) => void;
  pin: string;
  onPinChange: (pin: string) => void;
  disabled?: boolean;
  idPrefix: string;
}) {
  const tPos = useTranslations('pos');
  return (
    <div className="space-y-2">
      <ApproverSelect
        id={`${idPrefix}Approver`}
        approvers={approvers.approvers}
        selectedApproverId={approverId ?? approvers.selectedApproverId}
        onSelectApprover={(id) => {
          onApproverChange(id);
          onPinChange('');
        }}
        loading={approvers.loading}
        loadFailed={approvers.loadFailed}
        disabled={disabled}
      />
      <input
        type="password"
        value={pin}
        onChange={(event) => onPinChange(event.target.value)}
        placeholder={tPos('managerPin')}
        aria-label={tPos('managerPin')}
        maxLength={6}
        disabled={disabled}
        className="w-full min-h-11 px-3 py-2 text-sm border border-border rounded-lg outline-none focus:ring-2 focus:ring-brand/30 bg-card"
      />
    </div>
  );
}

/** The approval a filled-in form gives, or null while it is incomplete. */
export function approvalFrom(
  approvers: ReturnType<typeof useManagerApprovers>,
  approverId: string | null,
  pin: string,
): { approverId: string; overridePin: string } | null {
  const id = approverId ?? approvers.selectedApproverId;
  if (!pin.trim() || !id || approvers.loading || approvers.loadFailed) return null;
  return { approverId: id, overridePin: pin.trim() };
}
