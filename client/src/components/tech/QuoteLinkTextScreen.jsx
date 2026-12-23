// admin-ui-standard: v1
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2 } from 'lucide-react';
import { Button, Field, Input } from '../ui';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useBlockBackNavigation from '../../hooks/useBlockBackNavigation';
import { formatPhone } from '../../lib/formatPhone';
import { adminFetch } from '../../utils/admin-fetch';

// Text me the link (GATE_WALKUP_LINK_TEXT, owner 2026-12-21): a person types their own number on a staff phone and gets
// one text with the quote link. They read this screen, so it has no staff, credit or pay words, and a refusal never
// says why: the server sends one neutral line.
const PATH = '/tech/walkup-link-text';
const GOLD = 'w-full !h-12 !min-h-[48px] !rounded-[10px] !text-16 font-semibold !bg-[var(--waves-gold)] !border-[var(--waves-gold-border)] !text-[var(--waves-gold-ink)]';
const UNCLEAR = 'We are not sure it went. Check your phone, or scan the code.';

/** { enabled, consentText }: whether the texting switch is on, and the words the person agrees to. */
export function useQuoteLinkText(open) {
  const [setup, setSetup] = useState({ enabled: false });
  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    Promise.resolve().then(() => adminFetch(`${PATH}/setup`))
      .then((answer) => { if (live) setSetup(answer?.enabled === true && answer.consentText ? answer : { enabled: false }); })
      .catch(() => { if (live) setSetup({ enabled: false }); });
    return () => { live = false; };
  }, [open]);
  return setup;
}

function NumberForm({ busy, setBusy, consentText, onSent, onStopped }) {
  const [phone, setPhone] = useState('');
  const [problem, setProblem] = useState('');
  const sending = useRef(false);

  const submit = async (event) => {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setProblem('');
    try {
      const answer = await adminFetch(PATH, { method: 'POST', body: JSON.stringify({ phone }) });
      if (answer?.sent) onSent(phone); else onStopped(UNCLEAR);
    } catch (err) {
      if (err?.status === 422 || err?.status === 429) setProblem(err.message);
      else onStopped(err?.status === 409 ? err.message : UNCLEAR, err?.status === 409 ? phone : '');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <p className="text-18 font-semibold m-0">Get your quote link by text</p>
      <Field label="Your mobile number" htmlFor="quote-link-phone">
        <Input id="quote-link-phone" name="phone" type="tel" inputMode="tel" autoComplete="off" autoFocus placeholder="(941) 555-0100"
          className="!h-14 !text-20" value={phone} disabled={busy} onChange={(event) => setPhone(formatPhone(event.target.value))} />
      </Field>
      {problem && <p role="alert" className="text-16 text-alert-fg m-0">{problem}</p>}
      <Button type="submit" variant="primary" className={GOLD} disabled={busy}>
        {busy ? 'Sending…' : 'Text me the link'}
      </Button>
      <p className="text-14 text-[var(--text-secondary)] leading-relaxed m-0">{consentText}</p>
    </form>
  );
}

export default function QuoteLinkTextScreen({ consentText, onClose }) {
  const [stopped, setStopped] = useState('');
  const [refused, setRefused] = useState(''); // the number, when another one may be tried
  const [sent, setSent] = useState(''); // the number it went to
  const [busy, setBusy] = useState(false); // a text on its way cannot be cancelled
  useLockBodyScroll(true);
  useBlockBackNavigation(true);

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="Text me the link"
      className="admin-shell-v2 fixed inset-0 z-[200] overflow-y-auto bg-[var(--surface-page)] text-[var(--text-primary)]"
      style={{ paddingTop: 'calc(16px + env(safe-area-inset-top, 0px))', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
      <div className="mx-auto flex w-full max-w-md flex-col gap-6 px-5">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-22 font-semibold m-0">Waves Pest Control</h1>
          {!sent && !stopped && <Button type="button" variant="ghost" className="min-h-[44px]" disabled={busy} onClick={onClose}>Cancel</Button>}
        </div>
        {!sent && !stopped && <NumberForm busy={busy} setBusy={setBusy} consentText={consentText} onSent={setSent} onStopped={(words, number) => { setStopped(words); setRefused(number || ''); }} />}
        {sent && <p role="status" className="flex items-center gap-2 text-20 font-semibold m-0"><CheckCircle2 size={26} aria-hidden="true" />Sent to {sent}</p>}
        {sent && <p className="text-16 m-0">Your quote link is on your phone. Please hand this phone back.</p>}
        {refused && <p className="text-18 font-semibold m-0">{refused}</p>}
        {stopped && <p role="alert" className="text-18 m-0">{stopped}</p>}
        {sent && <Button type="button" variant="primary" className={GOLD} onClick={onClose}>Done</Button>}
        {stopped && <Button type="button" variant="primary" className={GOLD} onClick={onClose}>Show the code</Button>}
        {refused && <Button type="button" variant="primary" className={GOLD} onClick={() => { setStopped(''); setRefused(''); }}>Change number</Button>}
      </div>
    </div>,
    document.body,
  );
}
