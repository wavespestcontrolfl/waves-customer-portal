// client/src/components/tech/SameDrivewayParts.jsx
// Same-Driveway Tech Flow (PR 1B): BackgroundHoldStrip, DriveOffGuardModal,
// and Customer-home-only carry-over helper.
import { useEffect, useState } from 'react';
import { computeSecondsLeft } from '../../hooks/useUndoSendStage';
import { serviceLabelOf } from '../../pages/tech/sameDrivewayFlow';

function HoldPill({ hold, onOpenService }) {
  const [sec, setSec] = useState(() => computeSecondsLeft(hold.sendAfter));
  useEffect(() => {
    setSec(computeSecondsLeft(hold.sendAfter));
    if (hold.status !== 'pending' || !hold.sendAfter) return undefined;
    const iv = setInterval(() => setSec(computeSecondsLeft(hold.sendAfter)), 500);
    return () => clearInterval(iv);
  }, [hold.sendAfter, hold.status]);
  const failed = hold.status === 'failed';
  const label = failed ? `${hold.serviceName} not sent — tap to fix` : `${hold.serviceName} held${sec > 0 ? ` (${sec}s)` : ''} · Undo`;
  return (
    <button type="button" className={failed ? 'tf-open-row tf-error' : 'tf-open-row'} onClick={() => onOpenService?.(hold.serviceRow)}>
      <strong>{label}</strong>{failed && hold.error ? <span className="tf-muted"> · {hold.error}</span> : null}
    </button>
  );
}

export function BackgroundHoldStrip({ holds, onOpenService }) {
  if (!Array.isArray(holds) || !holds.length) return null;
  return <section className="tf-open" aria-label="Held closeouts">{holds.map((h) => <HoldPill key={h.serviceId} hold={h} onOpenService={onOpenService} />)}</section>;
}

export function DriveOffGuardModal({ guard, busy = false, error = '', onCloseService, onNotDoneAlert, onProceedAnyway, onDismiss }) {
  const [showReason, setShowReason] = useState(false);
  const [reason, setReason] = useState('');
  useEffect(() => { setShowReason(false); setReason(''); }, [guard?.openServices?.[0]?.id]);

  if (!guard || !guard.openServices?.length) return null;
  const openSvc = guard.openServices[0];
  const openName = serviceLabelOf(openSvc);
  const customerName = guard.stop?.primary?.customerName || guard.stop?.primary?.customer_name || 'previous stop';
  const extra = guard.openServices.length - 1;

  return (
    <div className="tf-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="drive-off-guard-title">
      <div className="tf-card tf-card-main tf-modal-card">
        <p className="tf-muted">Still open at {customerName}</p>
        <h2 id="drive-off-guard-title">{openName} is not closed yet</h2>
        <p className="tf-muted">
          {extra > 0
            ? `${openName} and ${extra} other service${extra > 1 ? 's' : ''} at this home are still open.`
            : `Close ${openName} before heading to your next stop, or tell the office it was not done today.`}
        </p>
        {showReason && (
          <div style={{ marginTop: 10 }}>
            <label className="tf-muted" htmlFor="drive-off-reason">Optional note for the office (not sent to customer)</label>
            <input id="drive-off-reason" type="text" className="tf-input" maxLength={240} placeholder="e.g., Locked gate, raining, customer asked to hold" value={reason} onChange={(e) => setReason(e.target.value)} disabled={busy} />
          </div>
        )}
        {error && <div className="tf-alert tf-error" role="alert">{error}</div>}
        <div className="tf-actions" style={{ flexDirection: 'column' }}>
          <button type="button" className="tf-button tf-primary" disabled={busy} onClick={() => onCloseService?.(openSvc)}>Close {openName} now</button>
          <button type="button" className="tf-button" disabled={busy} onClick={() => (showReason ? onNotDoneAlert?.(openSvc, reason.trim()) : setShowReason(true))}>
            {showReason ? 'Confirm — tell office (no customer text)' : 'Not done today — tell office'}
          </button>
          <button type="button" className="tf-button tf-ghost" disabled={busy} onClick={() => onProceedAnyway?.()}>Head to next stop anyway</button>
          <button type="button" className="tf-button tf-ghost" disabled={busy} onClick={() => onDismiss?.()}>Stay here</button>
        </div>
      </div>
    </div>
  );
}

export const initialCustomerHomeOf = (service, fallback) => service?.initialCustomerHome || fallback;
