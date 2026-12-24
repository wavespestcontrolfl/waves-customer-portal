// client/src/components/tech/SameDrivewayParts.jsx
// Same-Driveway Tech Flow (PR 1B): BackgroundHoldStrip, DriveOffGuardModal,
// and Customer-home-only carry-over helper.
import { useEffect, useState } from 'react';
import { computeSecondsLeft } from '../../hooks/useUndoSendStage';
import { serviceLabelOf } from '../../pages/tech/sameDrivewayFlow';
import { cn } from '../ui';
import FinishedVisitSheet from './FinishedVisitSheet';

// `name`: the customer the finished stop was for, on the Schedule; Today names the service.
function holdLabel({ hold, name, sec, failed, committing }) {
  const what = name || hold.serviceName;
  if (failed) return `${what} not sent — tap to fix`;
  if (committing) return `Sending ${what}…`;
  return name ? `${name} finished. Sending in ${sec}s` : `Sending ${what} in ${sec}s`;
}

// A visit that went out and still needs something: its row stays until it is opened and done.
function NeedsRow({ hold, name, onOpen }) {
  const who = name || hold.serviceRow?.customerName || hold.serviceName;
  return (
    <div className="tf-open-row tf-hold-pill" role="status">
      <button type="button" className="tf-hold-pill-main" onClick={() => onOpen(hold.serviceId)}><strong>{`${who}: ${hold.needs}`}</strong></button>
      <button type="button" className="tf-hold-pill-undo" onClick={() => onOpen(hold.serviceId)} aria-label={`Open ${who}`}>Open</button>
    </div>
  );
}

function HoldPill({ hold, name = '', onOpenService, onCancelHold, cancelling = false }) {
  const [sec, setSec] = useState(() => computeSecondsLeft(hold.sendAfter));
  useEffect(() => {
    setSec(computeSecondsLeft(hold.sendAfter));
    if (hold.status !== 'pending' || !hold.sendAfter) return undefined;
    const iv = setInterval(() => setSec(computeSecondsLeft(hold.sendAfter)), 500);
    return () => clearInterval(iv);
  }, [hold.sendAfter, hold.status]);
  const failed = hold.status === 'failed';
  const committing = hold.status === 'committing' || (!failed && sec === 0);
  const label = holdLabel({ hold, name, sec, failed, committing });
  return (
    <div className={cn('tf-open-row tf-hold-pill', failed && 'tf-error', name && !failed && 'tf-hold-pill--finished')} role="status">
      <button type="button" className="tf-hold-pill-main" onClick={() => onOpenService?.(hold.serviceRow)} disabled={cancelling}>
        <strong>{label}</strong>
        {failed && hold.error ? <span className="tf-muted"> · {hold.error}</span> : null}
      </button>
      {!committing && onCancelHold ? (
        <button
          type="button"
          className="tf-hold-pill-undo"
          disabled={cancelling}
          onClick={() => onCancelHold(hold)}
          aria-label={`Undo ${name || hold.serviceName}`}
        >
          {cancelling ? 'Undoing…' : 'Undo'}
        </button>
      ) : null}
    </div>
  );
}

export function BackgroundHoldStrip({ holds, onOpenService, onCancelHold = null, cancellingId = null, nameOf = null, canCancel = null, request = null, onDone = null }) {
  const [openId, setOpenId] = useState(null);
  if (!Array.isArray(holds) || !holds.length) return null;
  const opened = holds.find((h) => h.serviceId === openId && h.status === 'sent');
  return (
    <section className="tf-open" aria-label="Held closeouts">
      {holds.map((h) => (h.status === 'sent' ? <NeedsRow key={h.serviceId} hold={h} name={nameOf?.(h)} onOpen={setOpenId} /> : (
        <HoldPill
          key={h.serviceId}
          hold={h}
          onOpenService={onOpenService}
          name={nameOf?.(h)}
          onCancelHold={!canCancel || canCancel(h) ? onCancelHold : null}
          cancelling={cancellingId === h.serviceId}
        />
      )))}
      {opened && <FinishedVisitSheet hold={opened} request={request} onClose={() => setOpenId(null)} onDone={() => { setOpenId(null); onDone?.(opened.serviceId); }} />}
    </section>
  );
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
        <div className="tf-actions tf-actions-stack">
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
