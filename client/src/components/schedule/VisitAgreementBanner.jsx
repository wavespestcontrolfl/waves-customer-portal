// admin-ui-standard: v1
import { useEffect, useState } from 'react';
import { useAdminDialogs } from '../../hooks/useAdminDialogs';
import { Button } from '../ui/Button';

// Pre-visit agreement heads-up for the appointment detail sheet.
// Uses the same amber operational card palette as BillingLaneCard so an
// unsigned or missing WDO/wood agreement stands out before treatment starts,
// without blocking job completion or billing.

const WARN = {
  bg: 'var(--waves-tint-warn-bg, var(--tech-warn-bg, #fffbeb))',
  border: 'var(--waves-tint-warn-border, var(--tech-warn-line, #fde68a))',
  ink: 'var(--waves-tint-warn-ink, var(--tech-warn-text, #92400e))',
};
const GOOD = {
  bg: 'var(--waves-tint-success-bg, var(--status-green-bg, #ecfdf5))',
  border: 'var(--waves-tint-success-border, var(--status-green, #a7f3d0))',
  ink: 'var(--waves-tint-success-ink, var(--status-green, #065f46))',
};
const BAD = {
  bg: 'var(--waves-tint-alert-bg, var(--status-red-bg, #fef2f2))',
  border: 'var(--waves-tint-alert-border, var(--status-red, #fecaca))',
  ink: 'var(--waves-ring-alert, var(--status-red, #b91c1c))',
};

function headingForStatus(status, contracts) {
  if (status === 'missing') return 'No written agreement on file';
  if (status === 'expired') return 'Agreement link expired';
  const hasDraftOnly = contracts.length > 0 && contracts.every((c) => c.rawStatus === 'draft');
  return hasDraftOnly ? 'Agreement draft not sent yet' : 'Agreement awaiting signature';
}

function summaryForStatus(status, contracts) {
  if (status === 'missing') {
    return 'Wood and termite treatments require a signed agreement before applying product. Check with the office before starting.';
  }
  const primary = contracts[0];
  const countSuffix = contracts.length > 1 ? ` (+${contracts.length - 1} more)` : '';
  const title = primary?.title ? `${primary.title}${countSuffix}` : 'Service agreement';
  if (status === 'expired') {
    return `${title} has not been signed and its signing link expired. Resend a fresh link before starting.`;
  }
  if (primary?.rawStatus === 'draft') {
    return `${title} is still in draft and has not been sent to the customer yet.`;
  }
  return `${title} has not been signed yet. Have the customer sign before treatment starts.`;
}

function ResendNotice({ notice }) {
  if (!notice) return null;
  const palette = notice.tone === 'ok' ? GOOD : BAD;
  return (
    <div
      data-testid="visit-agreement-notice"
      style={{
        marginTop: 8,
        padding: '6px 10px',
        borderRadius: 6,
        fontSize: 14,
        fontWeight: 600,
        background: palette.bg,
        border: `1px solid ${palette.border}`,
        color: palette.ink,
      }}
    >
      {notice.text}
    </div>
  );
}

function ResendButton({ contract, busy, onResend, needsConfirmation }) {
  const { ask, dialog } = useAdminDialogs(contract.id);
  async function requestResend() {
    const label = contract.title || 'this service agreement';
    if (needsConfirmation && !(await ask(
      `Email a fresh signing link for "${label}" to ${contract.recipientEmailHint || 'the customer on file'}?`,
      { title: 'Resend signing link?', confirmLabel: 'Email link' },
    ))) return;
    onResend(contract);
  }
  return <>
    <Button density="touch" className="mt-3 w-full" disabled={busy || Boolean(dialog)} onClick={requestResend}>
      {busy ? 'Sending signing link…' : 'Resend signing link'}
    </Button>
    {dialog}
  </>;
}

function useVisitAgreementState({ serviceId, adminFetch, externalInfo }) {
  const [fetchedInfo, setFetchedInfo] = useState(null);
  const [resendingId, setResendingId] = useState(null);
  const [notice, setNotice] = useState(null);

  useEffect(() => {
    if (externalInfo !== undefined || !serviceId || !adminFetch) return undefined;
    let cancelled = false;
    setFetchedInfo(null);
    setNotice(null);
    adminFetch(`/admin/dispatch/${serviceId}/agreement-status`)
      .then((data) => { if (!cancelled) setFetchedInfo(data); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [serviceId, adminFetch, externalInfo]);

  const sendResend = async (contract) => {
    if (!contract?.id || !serviceId || !adminFetch) return;
    setResendingId(contract.id);
    setNotice(null);
    try {
      const result = await adminFetch(`/admin/dispatch/${serviceId}/agreement-resend`, {
        method: 'POST',
        body: JSON.stringify({ contractId: contract.id }),
      });
      setNotice({ tone: 'ok', text: `Signing link emailed to ${result?.sentTo || contract.recipientEmailHint || 'customer on file'}.` });
    } catch (e) {
      setNotice({ tone: 'bad', text: `Resend failed: ${e.message}` });
    } finally {
      setResendingId(null);
    }
  };

  return {
    agreementInfo: externalInfo !== undefined ? externalInfo : fetchedInfo,
    resendingId,
    notice,
    sendResend,
  };
}

function resolveBannerProps(props, state) {
  const contracts = Array.isArray(state.agreementInfo?.contracts) ? state.agreementInfo.contracts : [];
  const primary = contracts[0] || {};
  const resendHandler = props.onResend || (props.adminFetch ? state.sendResend : null);
  return {
    contracts,
    primary,
    resendHandler,
    resendingId: props.resendingId || state.resendingId,
    resendNotice: props.resendNotice || state.notice,
    canResend: Boolean(props.adminActions && resendHandler && primary.id && primary.canResend),
  };
}

export default function VisitAgreementBanner(props) {
  return <AgreementBanner key={props.serviceId} {...props} />;
}

function AgreementBanner(props) {
  const state = useVisitAgreementState({ serviceId: props.serviceId, adminFetch: props.adminFetch, externalInfo: props.agreementInfo });
  if (!state.agreementInfo || state.agreementInfo.status === 'ok') return null;
  const { contracts, primary, resendHandler, resendingId, resendNotice, canResend } = resolveBannerProps(props, state);

  return (
    <div
      data-testid="visit-agreement-banner"
      style={{ background: WARN.bg, border: `1px solid ${WARN.border}`, borderRadius: 14, padding: '12px 14px', ...props.style }}
    >
      <div style={{ fontSize: 14, fontWeight: 700, color: WARN.ink, lineHeight: 1.3 }}>
        {headingForStatus(state.agreementInfo.status, contracts)}
      </div>
      <div style={{ fontSize: 14, color: WARN.ink, marginTop: 4, lineHeight: 1.45 }}>
        {summaryForStatus(state.agreementInfo.status, contracts)}
      </div>
      {primary.recipientEmailHint && (
        <div style={{ fontSize: 14, color: WARN.ink, marginTop: 4, opacity: 0.9, overflowWrap: 'anywhere' }}>
          Recipient: {primary.recipientEmailHint}
        </div>
      )}
      {canResend && <ResendButton key={JSON.stringify([primary.id, primary.recipientEmailHint, primary.title, !!props.onResend])}
        needsConfirmation={!props.onResend} contract={primary} busy={resendingId === primary.id} onResend={resendHandler} />}
      <ResendNotice notice={resendNotice} />
    </div>
  );
}
