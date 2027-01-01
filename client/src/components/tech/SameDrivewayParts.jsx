// client/src/components/tech/SameDrivewayParts.jsx
// Same-Driveway Tech Flow (PR 1B): BackgroundHoldStrip
// and Customer-home-only carry-over helper.
import { Suspense, useEffect, useRef, useState } from 'react';
import { computeSecondsLeft } from '../../hooks/useUndoSendStage';
import { lazyPanel } from '../LazyPanel';
import { cn } from '../ui';

const FinishedVisitSheet = lazyPanel(() => import('./FinishedVisitSheet'), { dialog: 'Visit complete' });

// `name`: the customer the finished stop was for, on the Schedule; Today names the service.
function holdLabel({ hold, name, sec, failed, committing }) {
  const what = name || hold.serviceName;
  if (failed) return `${what} not sent. Tap to fix`;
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

// The payment screen opens by itself when a held send goes out with a bill to take, unless something is already open (owner
// 2026-12-30). Its row stays either way.
function useOpensOnBill(holds, setOpenId) {
  const activeRef = useRef(new Set());
  useEffect(() => {
    const rows = holds || [];
    const due = rows.find((h) => h.status === 'sent' && h.needs === 'payment due' && activeRef.current.has(h.stageId));
    activeRef.current = new Set(rows.filter((h) => h.status === 'pending' || h.status === 'committing').map((h) => h.stageId));
    if (due && !document.querySelector('[role="dialog"]')) setOpenId((open) => open || due.serviceId);
  }, [holds, setOpenId]);
}

export function BackgroundHoldStrip({ holds, onOpenService, onCancelHold = null, cancellingId = null, nameOf = null, canCancel = null, request = null, onDone = null }) {
  const [openId, setOpenId] = useState(null);
  useOpensOnBill(holds, setOpenId);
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
      {opened && (
        <Suspense fallback={null}>
          <FinishedVisitSheet hold={opened} request={request} onClose={() => setOpenId(null)} onDone={() => { setOpenId(null); onDone?.(opened.serviceId); }} />
        </Suspense>
      )}
    </section>
  );
}

export const initialCustomerHomeOf = (service, fallback) => service?.initialCustomerHome || fallback;
