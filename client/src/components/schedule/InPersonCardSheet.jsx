// admin-ui-standard: v1
// The card screen (owner 2026-12-29, GATE_IN_PERSON_CARD): a code the customer scans to save a card, after a booking
// (CreateAppointmentModal) or from the red card on any visit (NoCardMark). The office and technicians see the same one.
// The server picks the page behind the code: Auto Pay, or save-only for annual prepay, monthly and one-time customers.
//
// "Fill in here" shows only in the Waves Admin app, which opens the page for the customer in a separate, isolated web
// view and covers this one; this tab never navigates.
import { useCallback, useEffect, useRef, useState } from 'react';
import WavesQr, { makeWavesQr } from '../WavesQr';
import { describeCardRequestResult } from './cardLinkStatus';
import { HANDOFF_OPEN, getAdminCapabilities, openHandoff } from '../../lib/wavesAdminHandoff';
import { holdReloadWhileSending } from '../../lib/reloadHolds';
import { Button, Dialog, DialogBody, DialogHeader, DialogTitle, UiSurface } from '../ui';

export const POLL_INTERVAL_MS = 4000;

const NO_LINK = {
  payer_billed: 'Someone else pays for this visit.',
  payer_check_uncertain: 'We could not check who pays for this visit.',
  unresolved_billing_party_hold: 'We do not know yet who pays for this visit.',
  unresolved_billing_party_lookup_failed: 'We could not check who pays for this visit.',
  customer_already_chose: 'The customer already chose how to pay on their own phone.',
  saved_card_on_file: 'A card is already saved.',
  saved_method_available: 'A card is already saved.',
  card_hold_lane: 'A card is already held for this visit.',
  autopay_paused: 'Auto Pay is paused.',
  completion_in_progress: 'The customer is saving a card right now.',
  gate_off: 'The card page is off.',
  template_inactive: 'The card page is off.',
};
export function describeNoLink(result) {
  if (result?.action === 'auto_secured') return 'Auto Pay is on with the saved card.';
  return NO_LINK[result?.reason] || describeCardRequestResult(result).text;
}

export function describeText(result, firstName) {
  if (result?.action === 'sent') return { tone: 'good', text: `Texted to ${firstName || 'the customer'}` };
  if (result?.reason === 'link_already_sent') return { tone: 'good', text: 'Already texted' };
  if (result?.reason === 'template_inactive') return { tone: 'bad', text: 'This text is off.' };
  return { ...describeCardRequestResult(result), tone: 'bad' };
}

const TONES = { good: 'var(--waves-tint-success-ink, var(--success))', bad: 'var(--waves-ring-alert, var(--danger))' };

function Note({ note }) {
  if (!note) return null;
  return <p role={note.tone === 'bad' ? 'alert' : 'status'} className="m-0 text-14" style={{ color: TONES[note.tone] }}>{note.text}</p>;
}

// The page in hand-off mode, as an absolute link for the app.
function handoffHref(secureUrl) {
  const url = new URL(secureUrl, window.location.origin);
  url.searchParams.set('handoff', '1');
  return url.href;
}

// The link for this visit, its code, and whether the customer has finished it (asked every 4 seconds).
function useCardLink({ visitId, adminFetch }) {
  const [state, setState] = useState({ phase: 'loading' });
  const [saved, setSaved] = useState(false);
  const load = useCallback(async () => {
    setState({ phase: 'loading' });
    try {
      const link = await adminFetch(`/admin/schedule/${visitId}/card-request/in-person`, { method: 'POST' });
      if (link?.action !== 'link_created') { setState({ phase: 'none', text: describeNoLink(link) }); return; }
      setState({ phase: 'link', link, src: await makeWavesQr(new URL(link.secureUrl, window.location.origin).href) });
    } catch {
      setState({ phase: 'failed' });
    }
  }, [visitId, adminFetch]);
  useEffect(() => { load(); }, [load]);

  const requestId = state.link?.requestId;
  const check = useCallback(async () => {
    const answer = await adminFetch(`/admin/schedule/${visitId}/card-request?requestId=${encodeURIComponent(requestId)}`);
    if (answer?.saved) setSaved(true);
  }, [visitId, adminFetch, requestId]);
  useEffect(() => {
    if (!requestId || saved) return undefined;
    const timer = setInterval(() => { check().catch(() => {}); }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [requestId, saved, check]);
  return { state, saved, load, check };
}

function CodeScreen({ visitId, firstName, adminFetch, link, src, check }) {
  const [canFill, setCanFill] = useState(false);
  const [busy, setBusy] = useState(null); // null | 'fill' | 'text'
  const [note, setNote] = useState(null);
  const busyRef = useRef(false);
  useEffect(() => {
    let live = true;
    getAdminCapabilities().then((caps) => { if (live) setCanFill(caps.includes(HANDOFF_OPEN)); });
    return () => { live = false; };
  }, []);

  const run = async (name, act) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(name);
    setNote(null);
    try { setNote(await act()); } finally { busyRef.current = false; setBusy(null); }
  };
  const text = () => run('text', () => adminFetch(`/admin/schedule/${visitId}/card-request/in-person/text`, { method: 'POST' })
    .then((result) => describeText(result, firstName), () => ({ tone: 'bad', text: 'The text did not send.' })));
  const fill = () => run('fill', () => holdReloadWhileSending('in-person-card-handoff', async () => {
    const outcome = await openHandoff({ url: handoffHref(link.secureUrl), firstName });
    if (outcome.status === 'failed') return { tone: 'bad', text: outcome.message || 'The form did not open.' };
    await check().catch(() => {});
    return null;
  }));

  return (
    <div className="grid gap-3 text-center">
      <WavesQr src={src} label="Scan to save a card" />
      <p className="m-0 text-16 font-medium">Scan to save a card</p>
      <p className="m-0 text-14">No charge today</p>
      <Note note={note} />
      {(canFill || link.canText) && (
        <div className="flex gap-2">
          {canFill && <Button type="button" className="flex-1" disabled={busy !== null} onClick={fill}>Fill in here</Button>}
          {link.canText && <Button type="button" className="flex-1" disabled={busy !== null} onClick={text}>{busy === 'text' ? 'Sending…' : 'Text the link'}</Button>}
        </div>
      )}
    </div>
  );
}

function ScreenBody({ state, saved, load, onClose, ...rest }) {
  if (saved) return (
    <div className="grid gap-4 text-center">
      <p role="status" className="m-0 text-16 font-medium">Card saved</p>
      <Button type="button" onClick={onClose}>Done</Button>
    </div>
  );
  if (state.phase === 'link') return <CodeScreen {...rest} link={state.link} src={state.src} />;
  if (state.phase === 'none') return <p role="status" className="m-0 text-16">{state.text}</p>;
  if (state.phase === 'failed') return (
    <div className="grid gap-3">
      <Note note={{ tone: 'bad', text: 'The code did not load.' }} />
      <Button type="button" onClick={load}>Retry</Button>
    </div>
  );
  return <p role="status" className="m-0 py-36 text-center text-14">Making the code…</p>;
}

export default function InPersonCardSheet({ visitId, firstName, adminFetch, onClose }) {
  const { state, saved, load, check } = useCardLink({ visitId, adminFetch });
  const close = () => onClose?.({ saved });
  return (
    <UiSurface density="touch">
      <Dialog open size="sm" layer={1100} onClose={close}>
        <DialogHeader onClose={close}><DialogTitle>{state.link?.saveOnly ? 'Save a card' : 'Card for Auto Pay'}</DialogTitle></DialogHeader>
        <DialogBody>
          <ScreenBody state={state} saved={saved} load={load} check={check} onClose={close} visitId={visitId} firstName={firstName} adminFetch={adminFetch} />
        </DialogBody>
      </Dialog>
    </UiSurface>
  );
}
