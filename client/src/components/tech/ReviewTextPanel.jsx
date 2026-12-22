// admin-ui-standard: v1
import { useEffect, useRef, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { Button, Input, Textarea } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';

// Text a review link to a known customer, and find that customer by name (GATE_STAFF_REVIEW_TEXT, owner 2026-12-21).
// The server decides who can be texted and why not; this only shows its words. Staff screens: a customer never sees them.
const PATH = '/tech/review-text';
const BTN = '!h-12 !min-h-[48px] !rounded-[10px] text-14 font-semibold';
export const GOLD_BTN = `${BTN} !bg-[var(--waves-gold)] !border-[var(--waves-gold-border)] !text-[var(--waves-gold-ink)]`;
const NOTE = 'text-14 text-[var(--text-secondary)] m-0';
const query = (values) => new URLSearchParams(Object.entries(values).filter(([, value]) => value)).toString();
const post = (path, body) => adminFetch(`${PATH}/${path}`, { method: 'POST', body: JSON.stringify(body) });

/** True once the server says the texting switch is on for staff. */
export function useReviewTextOn(open = true) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    Promise.resolve().then(() => adminFetch(`${PATH}/setup`))
      .then((answer) => { if (live) setOn(answer?.enabled === true); })
      .catch(() => { if (live) setOn(false); });
    return () => { live = false; };
  }, [open]);
  return on;
}

const visitedLabel = (day) => new Date(`${day}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

export function FindReviewCustomer({ onPick }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState({ q: '', customers: [], error: '' });
  const words = q.trim();

  useEffect(() => {
    if (words.length < 2) return undefined;
    let live = true;
    const timer = setTimeout(() => {
      adminFetch(`${PATH}/customers?${query({ q: words })}`)
        .then((answer) => { if (live) setFound({ q: words, customers: answer?.customers || [], error: '' }); })
        .catch((err) => { if (live) setFound({ q: words, customers: [], error: err?.message || 'The search did not work. Try again.' }); });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [words]);

  const ready = words.length >= 2 && found.q === words;
  return (
    <div className="space-y-3">
      <Input aria-label="Customer name" type="search" autoComplete="off" autoFocus placeholder="Customer name" value={q}
        onChange={(event) => setQ(event.target.value)} className="!h-12 !rounded-[10px] !text-16" />
      {words.length < 2 && <p className={NOTE}>Type at least 2 letters of the name.</p>}
      {words.length >= 2 && !ready && <p role="status" className={NOTE}>Looking…</p>}
      {ready && found.error && <p role="alert" className="text-14 text-alert-fg m-0">{found.error}</p>}
      {ready && !found.error && !found.customers.length && <p role="status" className={NOTE}>No customer found with that name.</p>}
      {ready && found.customers.length > 0 && (
        <ul className="list-none m-0 p-0 space-y-2">
          {found.customers.map((customer) => (
            <li key={customer.visitId || customer.customerId}>
              <button type="button" onClick={() => onPick(customer)}
                className="w-full min-h-[56px] cursor-pointer rounded-[10px] border border-solid border-[var(--border-subtle)] bg-transparent px-3 py-2 text-left text-[var(--text-primary)] u-focus-ring">
                <span className="block text-16 font-semibold">{customer.name}</span>
                <span className="block text-14 text-[var(--text-secondary)]">
                  {[[customer.street, customer.city].filter(Boolean).join(', '), customer.visitedOn && `visited ${visitedLabel(customer.visitedOn)}`].filter(Boolean).join(' · ')}
                </span>
                {customer.alreadyReviewed && <span className="block text-14 font-semibold">Already left a review</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// The first tap asks for ideas about the sentence as typed; the next taps go through them. An edited sentence asks again.
function useAiIdeas({ ids, middle, setMiddle, setProblem }) {
  const [ideas, setIdeas] = useState([]);
  const [busy, setBusy] = useState(false);
  const at = ideas.indexOf(middle);
  const next = async () => {
    setProblem('');
    if (at >= 0 && ideas.length > 1) return setMiddle(ideas[(at + 1) % ideas.length]);
    setBusy(true);
    try {
      const answer = await post('ai-options', { ...ids, cue: middle });
      if (!answer?.options?.length) return setProblem(answer?.skipReason || 'No ideas came back. Type your own sentence.');
      setIdeas(answer.options);
      return setMiddle(answer.options[0]);
    } catch (err) {
      return setProblem(err?.message || 'Write with AI did not answer. Type your own sentence.');
    } finally {
      setBusy(false);
    }
  };
  return { next, busy, label: at >= 0 ? 'Try another' : 'Write with AI' };
}

// Only the server's own words say what happened. A page from a proxy, or no answer, can follow a text that did go out.
const UNKNOWN = 'No clear answer came back, so the text may have gone out. Close this and open it again to check.';
const toldBy = (err) => Boolean(err?.status) && (err.status < 500 || (err.status === 502 && Boolean(err.details?.error)));

function ComposeForm({ ids, draft, onSent }) {
  const [middle, setMiddle] = useState(draft.middle);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [done, setDone] = useState(false); // refused or unknown: this form must not send again
  const sending = useRef(false);
  const ai = useAiIdeas({ ids, middle, setMiddle, setProblem });

  const send = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setProblem('');
    try {
      const answer = await post('send', { ...ids, middle, lastFour: draft.lastFour, lastAskedAt: draft.lastAskedAt });
      if (answer?.sent) return onSent();
      setProblem(answer?.error || 'The text was not sent.');
      setDone(true);
    } catch (err) {
      setProblem(toldBy(err) ? err.message : UNKNOWN);
      setDone(![422, 429].includes(err?.status)); // wording, or too many taps: nothing was sent, so try again
    } finally {
      sending.current = false;
      setBusy(false);
    }
    return undefined;
  };

  const locked = busy || done || ai.busy;
  return (
    <div className="space-y-3">
      <p className={NOTE}>The text they will get:</p>
      <p className="text-16 m-0">{draft.greeting}</p>
      <Textarea aria-label="Your sentence" rows={2} maxLength={160} value={middle} disabled={locked}
        onChange={(event) => setMiddle(event.target.value)} className="!rounded-[10px] !text-16" />
      <p className="text-16 m-0">{draft.closing} <span className="text-[var(--text-secondary)]">[their review link]</span></p>
      {draft.lastAsked && <p className={NOTE}>Last review text: {draft.lastAsked}.</p>}
      {problem && <p role="alert" className="text-14 text-alert-fg m-0">{problem}</p>}
      {!done && (
        <div className="flex gap-2">
          {draft.aiAvailable && (
            <Button type="button" variant="secondary" className={`${BTN} flex-1`} disabled={locked || middle.trim().length < 2} onClick={ai.next}>
              {ai.busy ? 'Writing…' : ai.label}
            </Button>
          )}
          <Button type="button" variant="primary" className={`${GOLD_BTN} flex-1`} disabled={locked || !middle.trim()} onClick={send}>
            {busy ? 'Sending…' : 'Send text'}
          </Button>
        </div>
      )}
    </div>
  );
}

function useDraft(ids) {
  const [state, setState] = useState({ draft: null, error: '' });
  useEffect(() => {
    let live = true;
    adminFetch(`${PATH}/prepare?${query(ids)}`)
      .then((draft) => { if (live) setState({ draft, error: '' }); })
      .catch((err) => { if (live) setState({ draft: null, error: err?.message || 'This customer did not load. Try again.' }); });
    return () => { live = false; };
  }, [ids]);
  return state;
}

function Recipient({ draft }) {
  return (
    <p className="text-16 font-semibold m-0">
      {draft.name}{draft.lastFour && !draft.cannotSend && <span className="font-normal"> · number ending {draft.lastFour}</span>}
    </p>
  );
}

/** One customer: the text, or why it cannot go. onShowCode puts the code back on the screen; onDone closes it all. */
export function ReviewTextCompose({ visitId = null, customerId = null, onShowCode, onDone }) {
  const [ids] = useState(() => (visitId ? { visitId } : { customerId }));
  const [sent, setSent] = useState(false);
  const { draft, error } = useDraft(ids);
  if (!draft && !error) return <p role="status" className={NOTE}>Loading…</p>;

  const stopped = error || draft.cannotSend;
  return (
    <div className="space-y-3 text-[var(--text-primary)]">
      {draft && <Recipient draft={draft} />}
      {stopped && <p role="alert" className="text-16 m-0">{stopped}</p>}
      {stopped && <Button type="button" variant="secondary" className={`${BTN} w-full`} onClick={onShowCode}>Show the code</Button>}
      {sent && <p role="status" className="flex items-center gap-2 text-18 font-semibold m-0"><CheckCircle2 size={24} aria-hidden="true" />Review link sent</p>}
      {sent && <Button type="button" variant="primary" className={`${GOLD_BTN} w-full`} onClick={onDone}>Done</Button>}
      {!stopped && !sent && <ComposeForm ids={ids} draft={draft} onSent={() => setSent(true)} />}
    </div>
  );
}
