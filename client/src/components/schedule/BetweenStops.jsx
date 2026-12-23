// admin-ui-standard: v1
// The owner's open decisions on the phone's Schedule (owner 2026-12-23): one line under Mine, and a short list behind it.
// Each card uses the route its own screen uses. Anything that reaches a customer asks once first.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { ActionFeedback, Button, Card, Sheet, SheetBody, SheetHeader, UiSurface, buttonStyles, useConfirmDialog } from '../ui';
import AdminLink from '../admin/AdminLink';
import { EstimateSendProvider, useEstimateSend } from '../admin/EstimateSendDialog';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString } from '../../lib/timezone';
import { formatWindow } from './MobileDispatchList';
import { formatPhone } from '../../lib/formatPhone';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';
import './RouteFocus.css';

const PATH = '/admin/needs-me/between-stops';
const REFRESH_MS = 120_000;
const LATER_KEY = 'waves_between_stops_later';
const keyOf = (item) => `${item.kind}:${item.id}`;
const path = (base, id, rest = '') => `${base}/${encodeURIComponent(id)}${rest}`;

// Later hides a card on this phone until tomorrow. It decides nothing.
function readLater() {
  try {
    const saved = JSON.parse(localStorage.getItem(LATER_KEY));
    return saved?.date === etDateString() ? saved.keys : [];
  } catch {
    return [];
  }
}
function saveLater(keys) {
  try {
    localStorage.setItem(LATER_KEY, JSON.stringify({ date: etDateString(), keys }));
  } catch { /* a full or blocked store only means the card comes back */ }
}

function answerYes(item) {
  const form = new FormData();
  // The question's own id: a second tap or a retry is the same answer.
  form.append('clientId', item.id);
  form.append('body', 'Yes');
  form.append('replyToId', item.id);
  return adminFetch(path('/admin/staff-chat/threads', item.technicianId, '/reply'), { method: 'POST', body: form });
}

// The number is read again here, so the question names the one the text goes to. The confirmed words go along: the server
// refuses the send if the draft no longer says them.
async function sendText(item, { confirm }) {
  const draft = await adminFetch(path('/admin/drafts', item.id));
  if (draft.draftResponse !== item.text) throw new Error('This text changed. Read it again before sending.');
  const to = formatPhone(draft.recipientPhone) || 'the customer';
  if (!(await confirm(`Text ${item.name} at ${to}? "${item.text}"`, { confirmLabel: 'Send it' }))) return false;
  return adminFetch(path('/admin/drafts', item.id, '/approve'), { method: 'PUT', body: JSON.stringify({ expectedText: item.text }) });
}

async function sendPayLink(item, { confirm }) {
  if (!(await confirm(`${item.title}. Send the invoice again with its pay link?`, { confirmLabel: 'Send link' }))) return false;
  const sent = await adminFetch(path('/admin/invoices', item.invoiceId, '/send'), { method: 'POST', body: JSON.stringify({ resend: true }) });
  // After hours the text waits for the send window: it is on its way.
  if (!sent?.sms?.ok && !sent?.email?.ok && !sent?.queued_delivery) throw new Error('The link was not sent. Open the invoice to see why.');
  return sent;
}

const CARDS = {
  question: {
    head: (item) => `${item.name} asks`, title: (item) => item.text,
    act: { label: 'Yes', run: answerYes, done: 'Answered' },
    open: (item) => ['Reply', `/admin/communications#tab=sms&staff=${encodeURIComponent(item.technicianId)}`],
  },
  text: {
    head: () => 'Text to approve', title: (item) => (item.asked ? `${item.name}: “${item.asked}”` : item.name), text: (item) => `“${item.text}”`,
    act: { label: 'Send it', run: sendText, done: 'Sent' },
    open: (item) => ['Edit', `/admin/communications?draftId=${encodeURIComponent(item.id)}`],
  },
  payment: {
    head: () => 'Payment failed', title: (item) => item.title, text: (item) => item.text,
    act: { label: 'Send link', run: sendPayLink, done: 'Link sent', offered: (item) => Boolean(item.invoiceId) },
    open: (item) => ['Open', item.link || '/admin/invoices'],
    later: true,
  },
  quote: {
    head: () => 'Quote ready', title: (item) => [item.name, item.service].filter(Boolean).join(', '), text: (item) => item.text,
    act: { label: 'Send quote', run: (item, { sendQuote }) => sendQuote(item.id) },
    open: (item) => ['Open', `/admin/pipeline?tab=estimates&selectedQuote=${encodeURIComponent(item.id)}`],
  },
};

function DecisionCard({ item, tools, onDone, onLater }) {
  const card = CARDS[item.kind];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const [openLabel, href] = card.open(item);
  const offered = card.act.offered?.(item) ?? true;
  const run = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await card.act.run(item, tools);
      if (result) onDone(item, card.act.done);
    } catch (err) {
      setError(err.message || 'That did not go through. Try again.');
      tools.reload();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return (
    <Card className="p-4">
      <div className="text-14 text-ink-secondary">{card.head(item)}</div>
      <div className="mt-1 text-16 font-semibold text-ink-primary [overflow-wrap:anywhere]">{card.title(item)}</div>
      {card.text?.(item) && <div className="mt-1 text-16 text-ink-primary [overflow-wrap:anywhere]">{card.text(item)}</div>}
      {error && <ActionFeedback error className="mt-2">{error}</ActionFeedback>}
      <div className="mt-3 flex gap-2">
        {offered && <Button variant="primary" className="min-h-12 flex-1" disabled={busy} onClick={run}>{card.act.label}</Button>}
        {(!card.later || !offered) && <AdminLink href={href} className={buttonStyles({ variant: 'ghost', density: 'touch', className: 'flex-1 no-underline' })}>{openLabel}</AdminLink>}
        {card.later && <Button variant="ghost" className="min-h-12 flex-1" disabled={busy} onClick={() => onLater(item)}>Later</Button>}
      </div>
    </Card>
  );
}

const FAILED_WORDS = { list: 'the list', questions: 'technician questions', texts: 'texts to approve', payments: 'failed payments', quotes: 'quotes' };

function DecisionList({ items, failed, nextStop, onClose, onDone, onLater, onRetry, note }) {
  const [confirm, confirmDialog] = useConfirmDialog();
  const sendQuote = useEstimateSend();
  return (
    <UiSurface density="touch" className="flex min-h-0 flex-1 flex-col">
      <SheetHeader>
        <div className="min-w-0">
          <h2 className="m-0 text-18 font-semibold text-ink-primary">Between stops</h2>
          <div className="text-14 text-ink-secondary">{[`${items.length} waiting`, nextStop && `next stop ${nextStop}`].filter(Boolean).join(' · ')}</div>
        </div>
        <Button variant="ghost" onClick={onClose}>Close</Button>
      </SheetHeader>
      <SheetBody className="bg-[var(--surface-page)]">
        {note && <ActionFeedback className="mb-3">{note}</ActionFeedback>}
        {failed.length > 0 && <ActionFeedback error onRetry={onRetry} className="mb-3">{`Could not load ${failed.map((kind) => FAILED_WORDS[kind]).join(' or ')}.`}</ActionFeedback>}
        {!items.length && !failed.length && <div className="py-8 text-center text-16 text-ink-secondary">Nothing waiting</div>}
        <ul className="m-0 flex flex-col gap-3 p-0">
          {items.map((item) => <li key={keyOf(item)} className="list-none"><DecisionCard item={item} tools={{ confirm, sendQuote, reload: onRetry }} onDone={onDone} onLater={onLater} /></li>)}
        </ul>
      </SheetBody>
      {confirmDialog}
    </UiSurface>
  );
}

function useBetweenStops() {
  const [data, setData] = useState({ items: [], failed: [] });
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    const next = await adminFetch(PATH).catch(() => null);
    // A read that began before a card was decided would bring it back.
    if (mine !== seq.current) return;
    setData((now) => (Array.isArray(next?.items) ? { items: next.items, failed: next.failed || [] } : { ...now, failed: ['list'] }));
  }, []);
  const drop = (item) => {
    seq.current += 1;
    setData((now) => ({ ...now, items: now.items.filter((other) => keyOf(other) !== keyOf(item)) }));
  };
  useEffect(() => { load(); }, [load]);
  useVisiblePageRefresh(load, { intervalMs: REFRESH_MS });
  return { ...data, load, drop };
}

// None waiting and the row still here: something could not be read, and the list behind it says what.
function rowWords(count) {
  if (!count) return 'Could not check what needs you';
  return count === 1 ? '1 thing needs you' : `${count} things need you`;
}

function BetweenStopsRow({ nextStop }) {
  const { items, failed, load, drop } = useBetweenStops();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [later, setLater] = useState(readLater);
  const waiting = items.filter((item) => !later.includes(keyOf(item)));
  const putOff = (item) => {
    const keys = [...later, keyOf(item)];
    saveLater(keys);
    setLater(keys);
  };
  const done = (item, words) => {
    setNote(words || '');
    // The failed payment stays open until the money is in: with its link sent, it waits until tomorrow.
    if (item.kind === 'payment') putOff(item);
    // A quote's own screen says what happened to it, so the list is read again instead.
    if (words) drop(item);
    load();
  };
  if (!waiting.length && !failed.length && !open) return null;
  return (
    <>
      <div className="route-shortcuts">
        <button type="button" aria-haspopup="dialog" onClick={() => { setNote(''); setOpen(true); }}>
          <span>{rowWords(waiting.length)}</span>
          <ChevronRight aria-hidden="true" size={18} />
        </button>
      </div>
      <Sheet open={open} onClose={() => setOpen(false)} ariaLabel="Between stops">
        <EstimateSendProvider>
          <DecisionList items={waiting} failed={failed} nextStop={nextStop} note={note} onClose={() => setOpen(false)}
            onDone={done} onLater={putOff} onRetry={load} />
        </EstimateSendProvider>
      </Sheet>
    </>
  );
}

// The office's own phone, on today's stops. `focus` is the current stop card (selectRouteFocus).
export default function BetweenStops({ compactDay, isAdminRole, date, focus }) {
  if (!compactDay || !isAdminRole || date !== etDateString()) return null;
  return <BetweenStopsRow nextStop={focus?.kind === 'next' && focus.stop?.windowStart ? formatWindow(focus.stop) : ''} />;
}
