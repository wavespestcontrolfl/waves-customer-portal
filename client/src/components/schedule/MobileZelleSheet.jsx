// admin-ui-standard: v1
// Zelle at the visit: a code the customer scans with their bank's app, or our number to type. Nothing is recorded here: the
// invoice stays open until the money reaches the bank, and the bank feed then matches it by amount and payer name (it carries no
// memo; the memo is for us). The server decides when Zelle is safe to offer (services/visit-zelle.js), and it is asked again
// every 45 seconds and whenever the app comes back. The code is down while it asks, so an old one never stays up.
import { useCallback, useEffect, useRef, useState } from 'react';
import WavesQr, { makeWavesQr } from '../WavesQr';
import useModalFocus from '../../hooks/useModalFocus';
import { formatPhone } from '../../lib/formatPhone';
import { zelleQrLink } from '../../lib/zelleQrLink';
import { Button } from '../ui/Button';
import { PaymentSheet, PaymentTotal } from './PaymentSheet';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const RECHECK_MS = 45_000; // as on the customer's pay page
const READ_TIMEOUT_MS = 10_000;
const WHY_NOT = {
  card_held: 'A card is held for this visit and may already have been charged. Check that first: Zelle could charge them twice.',
  auto_pay: 'This customer is on Auto Pay. Paying by Zelle too could charge them twice.',
  not_sent: 'Zelle works once this invoice has been sent to the customer.',
};

async function readZelle(invoiceId) {
  const r = await fetch(`${API_BASE}/admin/invoices/${encodeURIComponent(invoiceId)}/zelle`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    headers: { Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}` },
  });
  if (!r.ok) throw new Error('zelle read failed');
  const zelle = await r.json();
  if (!zelle.available) return { phase: 'none', amountDue: zelle.amountDue, why: WHY_NOT[zelle.reason] || 'This invoice can’t be paid by Zelle right now.' };
  return { phase: 'ready', ...zelle, src: await makeWavesQr(zelleQrLink(zelle.recipient)) };
}

function useZelle(invoiceId, onAmountDue) {
  const [state, setState] = useState({ phase: 'loading' });
  const latest = useRef(0);
  const report = useRef(onAmountDue);
  report.current = onAmountDue;
  const load = useCallback(() => {
    const mine = ++latest.current;
    const show = (next) => {
      if (mine !== latest.current) return;
      setState(next);
      if (Number.isFinite(next.amountDue)) report.current?.(next.amountDue); // also when Zelle is refused: a part payment does that
    };
    setState({ phase: 'loading' });
    readZelle(invoiceId).then(show, () => show({ phase: 'failed' }));
  }, [invoiceId]);
  useEffect(() => {
    load();
    const onVisibility = () => { if (document.visibilityState === 'visible') load(); };
    const timer = setInterval(onVisibility, RECHECK_MS);
    document.addEventListener('visibilitychange', onVisibility);
    return () => { latest.current += 1; clearInterval(timer); document.removeEventListener('visibilitychange', onVisibility); };
  }, [load]);
  return { state, load };
}

// One clipboard, so one confirmation: `last` is what was copied. A new recipient is a new value, and its button asks again.
function CopyButton({ what, value, last, onCopy, ...props }) {
  const copy = () => navigator.clipboard.writeText(value).then(() => onCopy({ value, ok: true }), () => onCopy({ value, ok: false }));
  const mine = last?.value === value ? last : null;
  const label = !mine ? `Copy ${what}` : mine.ok ? `Copied ${what}` : `Could not copy ${what}`;
  return <Button density="touch" className="w-full !min-h-12" onClick={copy} {...props}><span aria-live="polite">{label}</span></Button>;
}

function ZelleCode({ zelle, invoiceToken }) {
  const [last, setLast] = useState(null);
  const isEmail = zelle.recipient.includes('@');
  const number = isEmail ? zelle.recipient : formatPhone(zelle.recipient);
  return (
    <>
      <PaymentTotal amount={`$${Number(zelle.amountDue).toFixed(2)}`} />
      <div className="visit-sheet-panel p-4 text-center space-y-3">
        <WavesQr src={zelle.src} label="Pay with Zelle" />
        <div className="text-18 font-semibold break-words">{number}</div>
        <div className="text-16 visit-sheet-muted">Memo: invoice {zelle.invoiceNumber}</div>
      </div>
      <CopyButton what={isEmail ? 'email' : 'number'} value={number} last={last} onCopy={setLast} />
      {invoiceToken && <CopyButton what="payment link" last={last} onCopy={setLast} variant="ghost" className="visit-sheet-panel w-full !min-h-12" value={new URL(`/pay/${invoiceToken}`, window.location.origin).href} />}
    </>
  );
}

// `onAmountDue` hears the balance the server gave, so the list behind this sheet never collects an older one.
export default function MobileZelleSheet({ desktopVisible = false, stackedOverSheet = false, invoiceId, invoiceToken, onAmountDue, onClose }) {
  const { state, load } = useZelle(invoiceId, onAmountDue);
  const dialogRef = useModalFocus(true, () => onClose?.());
  return (
    <PaymentSheet ref={dialogRef} title="Zelle" back onClose={onClose} desktopVisible={desktopVisible} stackedOverSheet={stackedOverSheet}>
      {state.phase === 'loading' && <div role="status" className="text-center text-16 visit-sheet-muted">Loading…</div>}
      {state.phase === 'none' && <div role="alert" className="text-center text-16 text-alert-fg">{state.why}</div>}
      {state.phase === 'failed' && (
        <>
          <div role="alert" className="text-center text-16 text-alert-fg">The Zelle code did not load.</div>
          <Button density="touch" className="w-full !min-h-12" onClick={load}>Retry</Button>
        </>
      )}
      {state.phase === 'ready' && <ZelleCode zelle={state} invoiceToken={invoiceToken} />}
    </PaymentSheet>
  );
}
