// admin-ui-standard: v1
// Booked sheet for "Book at the Table" (GATE_IN_PERSON_CARD, owner 2026-11-02).
//
// Shown by CreateAppointmentModal after a booking saved with "Customer saves
// it here, now". On open it asks POST /admin/schedule/:id/card-request/in-person
// for the secure card page, then offers: hand the phone to the customer (only
// when the Waves Admin app can open the hand-off), show a QR code of the page,
// text the link, or skip. Nothing is charged and no text goes out unless staff
// tap "Text the link". The booking stays whatever happens here.
//
// Hand-off: the app shows the secure page to the customer in a separate,
// isolated web view and covers this page; this tab never navigates.
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import QRCode from 'qrcode';
import useModalFocus from '../../hooks/useModalFocus';
import { describeCardRequestResult } from './cardLinkStatus';
import { HANDOFF_OPEN, getAdminCapabilities, openHandoff } from '../../lib/wavesAdminHandoff';
import { holdReloadWhileSending } from '../../lib/reloadHolds';
import { useAdminPortalShellClass, useFieldPortalClass } from '../tech/fieldPortal';
import { Button, Card, CardBody, UiSurface, cn } from '../ui';

export const POLL_INTERVAL_MS = 4000;

const OVERLAY_STYLE = {
  background: 'rgba(0, 0, 0, 0.5)',
  padding: 'calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))',
};
const PANEL_STYLE = {
  background: 'var(--surface-page, #f3f7fa)',
  color: 'var(--text-primary, #1b2c5b)',
  borderColor: 'var(--border-default, #d7e4ef)',
  boxShadow: 'var(--waves-shadow-panel, 0 1px 2px rgba(27, 44, 91, 0.04))',
};
const SURFACE_CARD_STYLE = {
  background: 'var(--surface-primary, #ffffff)',
  borderColor: 'var(--border-default, #d7e4ef)',
};
const HEADING_STYLE = { color: 'var(--waves-navy, #1b2c5b)' };
const MUTED_TEXT_STYLE = { color: 'var(--text-secondary, #475569)' };
// Keep the QR quiet zone white in both themes.
const QR_QUIET_ZONE_STYLE = { backgroundColor: 'white' };

// "Tue, Nov 3" from a YYYY-MM-DD (noon-anchored so the weekday cannot slip).
export function formatBookedDate(date) {
  const day = String(date || '').split('T')[0];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  const d = new Date(`${day}T12:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

function absoluteHref(url) {
  if (!url) return '';
  try { return new URL(url, window.location.origin).href; } catch { return url; }
}

// Plain-English line for an endpoint outcome that is not a link.
export function describeInPersonOutcome(result, firstName) {
  const who = firstName || 'the customer';
  if (result?.action === 'auto_secured') return { tone: 'good', text: `Auto Pay is already on for ${who}.` };
  const reason = String(result?.reason || '');
  if (reason === 'payer_billed' || reason === 'payer_check_uncertain') {
    return { tone: 'muted', text: 'This visit bills a third-party payer, so no card is asked for.' };
  }
  if (reason === 'request_exists') return { tone: 'muted', text: 'A card request already exists for this visit.' };
  if (reason === 'customer_already_chose') {
    return { tone: 'muted', text: `${who} already chose how to pay on their own phone, so the estimate terms were not asked for here.` };
  }
  if (reason === 'gate_off' || reason === 'template_inactive') {
    return { tone: 'muted', text: 'The card page is not available right now.' };
  }
  if (reason === 'unpriced_visit' || reason === 'zero_price_visit') {
    return { tone: 'muted', text: 'This visit has no price yet, so no card is asked for.' };
  }
  return describeCardRequestResult(result);
}

// Outcome of the existing text route. It still holds the first-time-customers-
// only rule, so a customer with past visits is not texted: say so plainly.
export function describeTextOutcome(result) {
  if (String(result?.reason || '') === 'existing_customer') {
    return { tone: 'muted', text: 'Not texted: this customer has past visits, and the text rule skips them. Use the QR code.' };
  }
  return describeCardRequestResult(result);
}

const statusColor = (tone) => {
  if (tone === 'bad') return 'var(--waves-ring-alert, var(--danger))';
  if (tone === 'good') return 'var(--waves-tint-success-ink, var(--success))';
  return MUTED_TEXT_STYLE.color;
};

function StatusMessage({ tone, role = 'status', children }) {
  return <div role={role} className="text-14 leading-normal" style={{ color: statusColor(tone) }}>{children}</div>;
}

function Row({ children, muted = false }) {
  return <div className={muted ? 'text-14' : 'text-14 font-medium'} style={muted ? MUTED_TEXT_STYLE : undefined}>{children}</div>;
}

function QrPanel({ url, firstName, saved }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 2, width: 240 })
      .then((dataUrl) => { if (!cancelled) setSrc(dataUrl); })
      .catch(() => { if (!cancelled) setSrc(''); });
    return () => { cancelled = true; };
  }, [url]);
  return (
    <div className="flex flex-col items-center gap-2 text-center">
      {src && (
        <img src={src} alt="QR code for the card page" width={240} height={240}
          className="block h-auto w-[256px] max-w-full box-border rounded-[10px] p-2" style={QR_QUIET_ZONE_STYLE} />
      )}
      <StatusMessage tone={saved ? 'good' : 'muted'}>{saved ? 'Saved. Auto Pay is on.' : `Waiting for ${firstName || 'the customer'}'s phone…`}</StatusMessage>
    </div>
  );
}

const cardSaved = (state) => state?.request?.status === 'completed' || !!state?.autopayActive;

// Poll the visit's card state every 4 s while `active` (the QR code is on
// screen) and stop for good once the card is saved.
function useSavedPolling({ active, adminFetch, visitId }) {
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!active || saved) return undefined;
    let stopped = false;
    const tick = () => {
      adminFetch(`/admin/schedule/${visitId}/card-request`)
        .then((state) => {
          if (stopped) return;
          if (cardSaved(state)) setSaved(true);
        })
        .catch(() => {});
    };
    const timer = setInterval(tick, POLL_INTERVAL_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [active, saved, adminFetch, visitId]);
  return saved;
}

// The secure page in hand-off mode, as an absolute link for the app.
function handoffHref(secureUrl) {
  const url = new URL(secureUrl, window.location.origin);
  url.searchParams.set('handoff', '1');
  return url.href;
}

// "Hand the phone to {first}": shown only when the app answers the capabilities
// ask with 'handoffOpen'. Taps open the isolated customer view; when it ends the
// card state is read again and the result is said plainly.
function useHandoff({ secureUrl, firstName, adminFetch, visitId, mountedRef }) {
  const [canHandoff, setCanHandoff] = useState(false);
  const [phase, setPhase] = useState('idle'); // idle | with
  const [result, setResult] = useState(null);
  const activeRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    getAdminCapabilities().then((caps) => { if (!cancelled) setCanHandoff(caps.includes(HANDOFF_OPEN)); });
    return () => { cancelled = true; };
  }, []);
  const start = async () => {
    if (activeRef.current || phase === 'with') return;
    activeRef.current = true;
    setPhase('with');
    setResult(null);
    await holdReloadWhileSending('in-person-card-handoff', async () => {
      try {
        const outcome = await openHandoff({ url: handoffHref(secureUrl), firstName });
        if (!mountedRef.current) return;
        if (outcome.status === 'failed') {
          setPhase('idle');
          setResult({ tone: 'bad', text: outcome.message || 'The hand-off did not start. Use the QR code instead.' });
          return;
        }
        let state = null;
        try { state = await adminFetch(`/admin/schedule/${visitId}/card-request`); } catch { /* said below */ }
        if (!mountedRef.current) return;
        setPhase('idle');
        if (cardSaved(state)) setResult({ tone: 'good', text: 'Saved. Auto Pay is on.' });
        else if (state) setResult({ tone: 'muted', text: 'Not saved yet. Hand the phone over again or use the QR code.' });
        else setResult({ tone: 'bad', text: 'Could not check whether the card was saved.' });
      } finally {
        activeRef.current = false;
      }
    });
  };
  return { canHandoff, phase, result, start };
}

// The four choices once the card page exists: hand over the phone, QR code,
// text the link, or not now.
function CardActions({ secureUrl, firstName, adminFetch, visitId, onClose }) {
  const [qrOpen, setQrOpen] = useState(false);
  const [textState, setTextState] = useState(null); // null | 'sending' | { tone, text }
  const textSendingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const saved = useSavedPolling({ active: qrOpen, adminFetch, visitId });
  const first = firstName || 'the customer';
  const handoff = useHandoff({ secureUrl, firstName, adminFetch, visitId, mountedRef });
  const textTheLink = () => {
    if (textSendingRef.current || textState === 'sending') return;
    textSendingRef.current = true;
    setTextState('sending');
    adminFetch(`/admin/schedule/${visitId}/card-request`, { method: 'POST' })
      .then((r) => { if (mountedRef.current) setTextState(describeTextOutcome(r)); })
      .catch(() => { if (mountedRef.current) setTextState({ tone: 'bad', text: 'Send failed — try again' }); })
      .finally(() => { textSendingRef.current = false; });
  };
  const actionClass = handoff.canHandoff ? 'shrink-0 whitespace-nowrap' : 'min-w-0 !px-2 whitespace-normal leading-tight';

  return (
    <div className="flex flex-col gap-3">
      <div>
        <h3 className="m-0 mb-1.5 text-16 font-medium" style={HEADING_STYLE}>Card for Auto Pay</h3>
        <p className="m-0 text-14 leading-normal" style={MUTED_TEXT_STYLE}>
          {handoff.canHandoff
            ? `${first} can save a card now: hand them your phone, show the QR code for their own phone, or text the link.`
            : `${first} can save a card now on their own phone: show the QR code, or text the link.`}
          {' '}Nothing is charged today. Auto Pay charges after each completed service.
        </p>
      </div>

      <div role="group" aria-label="Card for Auto Pay actions"
        className={handoff.canHandoff ? 'u-scroll-strip flex items-center gap-2 px-1 py-1' : 'grid grid-cols-2 gap-2'}>
        {handoff.canHandoff && (
          <Button type="button" className="shrink-0 max-w-full !h-auto !whitespace-normal py-2 [overflow-wrap:anywhere]"
            disabled={handoff.phase === 'with'} onClick={handoff.start}>
            {handoff.phase === 'with' ? `With ${first}…` : `Hand the phone to ${first}`}
          </Button>
        )}
        <Button type="button" className={actionClass} aria-expanded={qrOpen} onClick={() => setQrOpen((open) => !open)}>
          {qrOpen ? 'Hide the QR code' : 'Show a QR code'}
        </Button>
        <Button type="button" className={actionClass} disabled={textState === 'sending'} onClick={textTheLink}>{textState === 'sending' ? 'Sending…' : 'Text the link'}</Button>
      </div>
      {handoff.result && <StatusMessage tone={handoff.result.tone}>{handoff.result.text}</StatusMessage>}
      {qrOpen && <QrPanel url={absoluteHref(secureUrl)} firstName={firstName} saved={saved} />}
      {textState && textState !== 'sending' && <StatusMessage tone={textState.tone}>{textState.text}</StatusMessage>}

      <Button type="button" variant="ghost" className="w-full" onClick={onClose}>Not now</Button>
    </div>
  );
}

function SheetBody({
  visitId, date, time, serviceName, estimateAccepted, estimateRef, confirmationText,
  firstName, adminFetch, onClose,
}) {
  const adminShellClass = useAdminPortalShellClass();
  const fieldPortalClass = useFieldPortalClass();
  const dialogRef = useModalFocus(true, onClose);
  const [phase, setPhase] = useState('loading'); // loading | error | result
  const [result, setResult] = useState(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const load = useCallback(() => {
    setPhase('loading');
    adminFetch(`/admin/schedule/${visitId}/card-request/in-person`, { method: 'POST' })
      .then((r) => {
        if (!mountedRef.current) return;
        setResult(r || null);
        setPhase('result');
      })
      .catch(() => { if (mountedRef.current) setPhase('error'); });
  }, [adminFetch, visitId]);

  useEffect(() => { load(); }, [load]);

  const secureUrl = result?.action === 'link_created' && result.secureUrl ? result.secureUrl : null;

  const outcome = phase === 'result' && !secureUrl ? describeInPersonOutcome(result, firstName) : null;

  return (
    <UiSurface
      density="touch"
      className={cn(adminShellClass, fieldPortalClass, 'fixed inset-0 z-[1100] flex items-center justify-center box-border')}
      style={OVERLAY_STYLE}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="in-person-card-title"
        data-modal-panel="true"
        className="w-full max-w-[440px] max-h-full overflow-y-auto overscroll-contain box-border rounded-[14px] border border-solid p-4 sm:p-5 outline-none [overflow-wrap:anywhere]"
        style={PANEL_STYLE}
      >
        <h2 id="in-person-card-title" className="m-0 mb-3 text-18 font-medium" style={HEADING_STYLE}>Booked</h2>
        <Card className="mb-4 rounded-[14px] border border-solid" style={SURFACE_CARD_STYLE}>
          <CardBody className="flex flex-col gap-1.5 px-4 py-3 u-nums">
            <Row>{formatBookedDate(date)}{time ? `, ${time}` : ''}</Row>
            {serviceName && <Row>{serviceName}</Row>}
            {estimateAccepted && <Row muted>{estimateRef ? `Estimate ${estimateRef} marked accepted` : 'Estimate marked accepted'}</Row>}
            {confirmationText && <Row muted>Confirmation text going out</Row>}
          </CardBody>
        </Card>

        {phase === 'loading' && (
          <div role="status" className="py-2 text-14 leading-[1.45]" style={MUTED_TEXT_STYLE}>Getting the card page ready…</div>
        )}

        {phase === 'error' && (
          <div className="flex flex-col gap-3">
            <StatusMessage tone="bad" role="alert">The card page did not load. The booking is saved.</StatusMessage>
            <div className="grid grid-cols-2 gap-2">
              <Button type="button" className="w-full" onClick={load}>Try again</Button>
              <Button type="button" variant="ghost" className="w-full" onClick={onClose}>Not now</Button>
            </div>
          </div>
        )}

        {outcome && (
          <div className="flex flex-col gap-3">
            <h3 className="m-0 text-16 font-medium" style={HEADING_STYLE}>Card for Auto Pay</h3>
            <StatusMessage tone={outcome.tone}>{outcome.text}</StatusMessage>
            <Button type="button" className="w-full" onClick={onClose}>Done</Button>
          </div>
        )}

        {phase === 'result' && secureUrl && (
          <CardActions secureUrl={secureUrl} firstName={firstName} adminFetch={adminFetch} visitId={visitId} onClose={onClose} />
        )}
      </div>
    </UiSurface>
  );
}

export default function InPersonCardSheet(props) {
  return createPortal(<SheetBody {...props} />, document.body);
}
