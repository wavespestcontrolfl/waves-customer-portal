// admin-ui-standard: v1
// Check tender (the customer hands over a paper check).
// Checkout mints the invoice before this sheet opens, so the check payment must mark that invoice paid for AR and
// completion-SMS branching. With GATE_CHECK_PHOTO on, a photo of the check is read, and the payment records itself when the
// number is clear and the amount is the invoice's; the sheet then says so and offers Undo while the receipt waits.
import { useEffect, useRef, useState } from 'react';
import { Camera } from 'lucide-react';
import { PaymentSheet, PaymentTotal } from './PaymentSheet';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import useModalFocus from '../../hooks/useModalFocus';
import { holdReloadWhileSending } from '../../lib/reloadHolds';
import { checkPhotoOffered, isSettled, readCheck, recordCheck, undoCheck } from '../../lib/checkPayment';
import { tenderProblem } from './tenderProblem';

// The server keeps the receipt back this long.
const UNDO_MS = 60 * 1000;

function useCheckPhotoOffer(invoiceId) {
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    let live = true;
    if (invoiceId) checkPhotoOffered(invoiceId).then((on) => { if (live) setOffered(on); });
    return () => { live = false; };
  }, [invoiceId]);
  return offered;
}

// One request at a time; a page reload waits for it, and what went wrong is said on the sheet.
function useOneAtATime(invoiceId, amount) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState(null);
  const running = useRef(false);
  const run = async (name, work) => {
    if (running.current) return;
    const problem = tenderProblem(invoiceId, amount);
    if (problem) { setError(problem); return; }
    running.current = true;
    setBusy(name);
    setError(null);
    await holdReloadWhileSending('check-tender', async () => {
      try { await work(); } catch (e) { setError(e.message || 'Failed to record payment'); }
    });
    running.current = false;
    setBusy('');
  };
  return { busy, error, setError, run };
}

function PhotoButton({ again, busy, onPhoto }) {
  const inputRef = useRef(null);
  return (
    <>
      <button type="button" disabled={!!busy} onClick={() => inputRef.current?.click()}
        className={`visit-sheet-panel visit-sheet-photo w-full ${again ? 'min-h-24' : 'min-h-40'} flex flex-col items-center justify-center gap-2 text-18 font-semibold`}>
        <Camera aria-hidden="true" size={again ? 28 : 40} />
        <span aria-live="polite">{busy === 'photo' ? 'Reading…' : again ? 'Retake photo' : 'Take photo of check'}</span>
      </button>
      <input ref={inputRef} type="file" accept="image/*" capture="environment" className="sr-only" tabIndex={-1} aria-label="Photo of check"
        onChange={(event) => {
          const [file] = event.target.files || [];
          event.target.value = '';
          if (file) onPhoto(file);
        }} />
    </>
  );
}

// `unsure`: an Undo was asked for and nobody knows yet whether it happened, so the sheet does not say paid.
function Recorded({ recorded, unsure, amountText, busy, onDone, onUndo }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), recorded.sentAt + UNDO_MS - Date.now());
    return () => clearTimeout(timer);
  }, [recorded.sentAt]);
  return (
    <>
      <PaymentTotal label={unsure ? 'Undo not confirmed' : 'Payment recorded'} amount={amountText} />
      {recorded.number && <PaymentTotal label="Check number" amount={recorded.number} />}
      {recorded.noReceipt && !unsure && (
        <div role="status" className="visit-sheet-panel p-4 text-center text-16">No receipt went out for this payment.</div>
      )}
      {!unsure && <Button density="touch" className="w-full !min-h-12" disabled={!!busy} onClick={onDone}>Done</Button>}
      {recorded.undoId && !late && (
        <Button density="touch" variant="ghost" className="visit-sheet-panel w-full !min-h-12" disabled={!!busy} onClick={onUndo}>
          {busy === 'undo' ? 'Undoing…' : unsure ? 'Try Undo again' : 'Undo'}
        </Button>
      )}
    </>
  );
}

export default function MobileCheckTenderSheet({
  desktopVisible = false,
  stackedOverSheet = false,
  invoiceId,
  amount,           // invoice total (dollars)
  onClose,
  onUnconfirmed,    // leaving while nobody knows whether the payment stands: nothing more is collected on the old balance
  onRecorded,
}) {
  const offered = useCheckPhotoOffer(invoiceId);
  const { busy, error, setError, run } = useOneAtATime(invoiceId, amount);
  const [checkNumber, setCheckNumber] = useState('');
  const [photographed, setPhotographed] = useState(false);
  // { payload, number, undoId, sentAt, noReceipt }: the sheet stays to say so when a photo recorded the payment, or when the server
  // sent no receipt ({ receipt: { manual: true } }: a part-paid invoice, whose receipt would name the whole bill).
  const [recorded, setRecorded] = useState(null);
  // An Undo that failed or was never answered, or a payment never answered on an invoice no longer open: the sheet does not say paid, nor collect again.
  const [unsure, setUnsure] = useState(false);
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const finish = (payload) => { onRecorded?.(payload); onClose?.(); };
  const startOver = () => {
    setRecorded(null);
    setUnsure(false);
    setCheckNumber('');
    setPhotographed(false);
  };
  // Leaving while unsure reports no payment: the visit stays as it was and reads the invoice again.
  const settled = recorded ? () => finish(recorded.payload) : onClose;
  const back = unsure ? onUnconfirmed : settled;
  const dialogRef = useModalFocus(true, () => { if (!busy) back?.(); });
  const amountText = `$${Number(amount || 0).toFixed(2)}`;

  const record = async (number, byPhoto) => {
    const sentAt = Date.now(); // the minute counts from here, so Undo is gone before the receipt goes
    const data = await recordCheck(invoiceId, { number, amount, holdReceipt: byPhoto }).catch(async (e) => {
      if (e.status >= 400 && e.status < 500) throw e;
      // The answer never came. Settled now does not prove it was this check, so nothing is confirmed here.
      if (!(await isSettled(invoiceId))) throw e;
      setUnsure(true);
      throw new Error('No answer came back, and this invoice is no longer open. Ask the office before you take another payment.');
    });
    const payload = { amount: Number(amount || 0), method: 'check', invoice: data.invoice };
    const noReceipt = !!data.receipt?.manual;
    if (!byPhoto && !noReceipt) { finish(payload); return; }
    setRecorded({ payload, number, noReceipt, sentAt, undoId: byPhoto ? data.paymentId : null });
  };
  const readPhoto = (file) => run('photo', async () => {
    setPhotographed(true);
    setCheckNumber(''); // a retake that fails leaves no number from the last photo
    const { number, problem } = await readCheck(invoiceId, file, amount);
    if (!open.current) return; // the sheet is gone, and its Undo with it
    setCheckNumber(number);
    if (problem) setError(problem);
    else await record(number, true);
  });
  const undo = () => run('undo', async () => {
    try {
      await undoCheck(invoiceId, recorded.undoId);
    } catch (e) {
      setUnsure(true);
      if (await isSettled(invoiceId)) throw e; // settled does not prove it is still this check, so it stays not confirmed
    }
    startOver();
  });
  const problem = error && <div role="alert" className="text-center text-16 text-alert-fg">{error}</div>;

  return (
    <PaymentSheet
      ref={dialogRef}
      title="Check payment"
      back
      onClose={back}
      busy={!!busy}
      desktopVisible={desktopVisible}
      stackedOverSheet={stackedOverSheet}
    >
      {recorded ? (
        <>
          <Recorded recorded={recorded} unsure={unsure} amountText={amountText} busy={busy} onDone={back} onUndo={undo} />
          {problem}
        </>
      ) : (
        <>
          <PaymentTotal amount={amountText} />
          {offered && !unsure && <PhotoButton again={photographed} busy={busy} onPhoto={readPhoto} />}
          {problem}
          <label className="block text-14 font-medium">
            Check number
            <Input
              density="touch"
              inputMode="numeric"
              value={checkNumber}
              disabled={!!busy}
              onChange={(e) => setCheckNumber(e.target.value)}
              className="mt-2 w-full !min-h-12"
            />
          </label>
          <Button density="touch" className="w-full !min-h-12" disabled={!!busy || unsure || (offered && !checkNumber.trim())}
            onClick={() => run('record', () => record(checkNumber.trim(), false))}>
            {busy === 'record' ? 'Recording…' : 'Record payment'}
          </Button>
        </>
      )}
    </PaymentSheet>
  );
}
