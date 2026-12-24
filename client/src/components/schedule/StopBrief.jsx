// admin-ui-standard: v1
// The visit's brief on the phone's current stop: why we are here, what we promised, how to get in, the home's notes, what
// to collect, what the customer asked for and past visits. It starts closed behind Show more; only the safety warnings always show (owner 2026-12-23).
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown } from 'lucide-react';
import { Button, buttonStyles } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';
import { accessLinesOf } from '../../lib/schedule-access';
import { etDateString, formatETDateOnly } from '../../lib/timezone';
import CustomerAskedSection from '../../pages/tech/CustomerAskedSection';
import PastVisitsSection from '../../pages/tech/PastVisitsSection';
import VisitTextsSection from '../../pages/tech/VisitTextsSection';
import { fmtMoney, stopCollectSummary, visitMoneySummary } from '../../pages/tech/visitBrief';
import { lineTag } from './ScheduleAccess';
import { homeNoteFor } from '../../pages/tech/HomeNoteSection';
import { visitNoteRows } from './VisitNotes';
import './StopBrief.css';

const EMPTY = { key: '', byService: {}, failed: false };

// `peek` reads the brief without marking the customer's photos as seen: the card opens by itself.
function useStopBriefs(services) {
  // A visit moved to another of the customer's homes is asked about again.
  const key = JSON.stringify(services.map((s) => [s.id, s.customerId, s.propertyId, s.address]));
  const [state, setState] = useState(EMPTY);
  const turn = useRef(0);
  const load = () => {
    turn.current += 1;
    const mine = turn.current;
    const ids = JSON.parse(key).map(([id]) => id);
    return Promise.allSettled(ids.map((id) => adminFetch(`/admin/schedule/${encodeURIComponent(id)}/visit-brief?peek=1`))).then((results) => {
      if (turn.current !== mine) return;
      setState((prev) => {
        // A later read that fails leaves what is already shown.
        const byService = prev.key === key ? { ...prev.byService } : {};
        results.forEach((r, i) => { if (r.status === 'fulfilled' && r.value) byService[ids[i]] = { brief: r.value }; });
        return { key, byService, failed: results.some((r, i) => r.status === 'rejected' && !byService[ids[i]]) };
      });
    });
  };
  useEffect(() => {
    load();
    return () => { turn.current += 1; };
  }, [key]);
  // A request the customer sends on the drive over shows on the way back from Maps, and within a minute at the door.
  useVisiblePageRefresh(load, { intervalMs: 60_000 });
  // Another stop's answer never shows on this one.
  return state.key === key ? state : EMPTY;
}

function accessRow(service) {
  const lines = accessLinesOf(service);
  if (!lines.length) return null;
  const text = lines.map((l) => [l.label, l.value, lineTag(l) && `(${lineTag(l)})`].filter(Boolean).join(' ')).join(' · ');
  return { key: 'access', label: 'Get in', text, warn: lines.some((l) => l.unconfirmed) };
}

const SOURCE_WORDS = { call: 'call', lead: 'quote request', sms: 'text', email: 'email' };
const shortDay = (day) => formatETDateOnly(String(day).slice(0, 10), { month: 'short', day: 'numeric' });

// Rows that belong to one service of the stop (its reason, its note): the same words once, and named by service on a stop
// with several, unless every service says them.
function serviceRows(memberBits, rowsOf) {
  const rows = new Map();
  for (const member of memberBits) {
    for (const row of rowsOf(member)) {
      const seen = rows.get(row.key) || { row, types: [] };
      seen.types.push(member.service.serviceTypeDisplay || member.service.serviceType);
      rows.set(row.key, seen);
    }
  }
  return [...rows.values()].map(({ row, types }) => (
    types.length === memberBits.length ? row : { ...row, source: [types.filter(Boolean).join(' + '), row.source].filter(Boolean).join(', ') }));
}

// Why we are here, what we promised, what the customer still waits for and what they emailed lately, each with where and when it was said. Each
// service has its own reason (the call that booked it); promises and requests are the customer's, so each shows once.
function contextRows(memberBits) {
  const from = (context, source, day) => [SOURCE_WORDS[source], day && shortDay(day), context.account_wide && 'may be about another home'].filter(Boolean).join(', ');
  const why = serviceRows(memberBits, ({ facts }) => {
    const context = facts?.visit_context;
    if (!context?.why) return [];
    const { text, source, at } = context.why;
    return [{ key: `Why: ${text}`, label: 'Why', text, source: from(context, source, etDateString(new Date(at))) }];
  });
  const open = new Map();
  for (const [label, list] of [['We owe', 'we_owe'], ['Waiting', 'waiting'], ['Emailed', 'emails']]) {
    for (const context of memberBits.map((m) => m.facts?.visit_context).filter(Boolean)) {
      for (const { text, source, since } of context[list] || []) {
        open.set(`${label}: ${text}`, { key: `${label}: ${text}`, label, text, source: from(context, source, since) });
      }
    }
  }
  return [...why, ...open.values()];
}

// "About this home", kept off the card when the visit has moved to another customer since the answer.
function homeNoteRow(services, byService) {
  const carried = homeNoteFor(services, byService);
  const service = carried && services.find((s) => s.id === carried.id);
  if (!carried?.note?.body || carried.customerId !== (service.customerId || service.customer_id)) return null;
  return { key: 'home', label: 'Home', text: carried.note.body, clamp: true };
}

function awayRows(services, byService) {
  const lines = services.map((s) => byService[s.id]?.brief?.awayWatch?.lines).find((l) => l?.length) || [];
  return lines.map((text) => ({ key: `away: ${text}`, label: 'Away', text }));
}

// The visit's note without the lines "Customer asked" already shows. A booking line keeps what the booking added after the
// customer's words ("Self-booked. Notes: Text me first — Unit: 5"), and every other instruction stays.
function noteWithoutAsked(note, asked) {
  return note.split('\n').map((raw) => {
    const line = raw.replace(/^\s*Self-booked\.\s*Notes:\s*/, '').replace(/\s+/g, ' ').trim();
    if (asked.some((text) => text.includes(line))) return '';
    const words = asked.find((text) => line.startsWith(`${text} — `));
    return words ? line.slice(words.length + 3) : raw.trim();
  }).filter(Boolean).join('\n');
}

function visitRows(memberBits) {
  const asked = memberBits.flatMap((m) => m.facts?.customer_asked?.items || []).map((item) => item.text).filter(Boolean);
  return serviceRows(memberBits, ({ service }) => (service.propertyAlerts || [])
    .filter((a) => a?.text && (a.type === 'note' || a.type === 'mowing'))
    .map(({ type, text }) => (type === 'note' ? { label: 'Visit', text: noteWithoutAsked(text, asked) } : { label: 'Mowing', text }))
    .filter((row) => row.text)
    .map((row) => ({ key: `${row.label}: ${row.text}`, clamp: true, ...row })));
}

function lastVisitRow(service, memberBits) {
  const past = memberBits.map((m) => m.facts?.past_visits).filter(Array.isArray);
  // The visit history below already leads with the last visit.
  if (past.some((visits) => visits.length)) return null;
  const isNew = (service.propertyAlerts || []).some((a) => a?.type === 'new_customer');
  if (past.length) return { key: 'last', label: 'Last visit', text: isNew ? 'None yet, new customer' : 'None yet' };
  const last = { date: service.lastLineServiceDate, notes: service.lastLineServiceNotes, type: service.lastLineServiceType };
  if (!last.date) return null;
  return { key: 'last', label: 'Last visit', text: [shortDay(last.date), last.notes || last.type].filter(Boolean).join('. '), clamp: true };
}

function moneyRow(services) {
  const { collectNeeded, amount } = stopCollectSummary({ services });
  const headlines = [...new Set(services.map((s) => visitMoneySummary(s).headline).filter(Boolean))];
  const due = collectNeeded && amount > 0 ? `${fmtMoney(amount)} today` : headlines.join(' · ');
  const open = Math.max(0, ...services.map((s) => Number(s.billingLane?.openBalance) || 0));
  const text = [due, open > 0 && `${fmtMoney(open)} open balance`].filter(Boolean).join(' · ');
  return text ? { key: 'money', label: 'Collect', text } : null;
}

function briefRows(services, memberBits, byService) {
  const primary = services[0];
  const notes = visitNoteRows(primary);
  return [
    ...notes.filter((row) => row.warn),
    ...contextRows(memberBits),
    accessRow(primary),
    homeNoteRow(services, byService),
    ...awayRows(services, byService),
    ...notes.filter((row) => !row.warn),
    ...visitRows(memberBits),
    lastVisitRow(primary, memberBits),
    moneyRow(services),
  ].filter(Boolean);
}

// Two lines, and an arrow only when there is more: a tap opens the words in place.
function LongText({ text }) {
  const words = useRef(null);
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = words.current;
    if (open || !el) return undefined;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [text, open, cut]);
  const body = <span ref={words} className={open ? undefined : 'stop-brief-clamp'}>{text}</span>;
  if (!cut) return body;
  return (
    <button type="button" className="stop-brief-long u-focus-ring" aria-expanded={open} onClick={() => setOpen(!open)}>
      {body}
      <ChevronDown size={18} aria-hidden="true" />
    </button>
  );
}

function MoreBrief({ services, memberBits, byService, failed, fullBriefHref, onOpenDetails }) {
  const photos = memberBits.reduce((n, m) => n + (m.facts?.customerFlagged?.length || 0), 0);
  return (
    <div className="stop-brief-more">
      {failed && <p role="status" className="stop-brief-status">Some of this visit could not load.</p>}
      <CustomerAskedSection memberBits={memberBits} />
      {services.map((s) => <VisitTextsSection key={s.id} service={s} byService={byService} request={adminFetch} />)}
      <PastVisitsSection memberBits={memberBits} />
      {photos > 0 && <p className="stop-brief-status">The customer sent photos. Open the full brief to see them.</p>}
      <div className="stop-brief-links">
        {fullBriefHref && <Link to={fullBriefHref} className={buttonStyles({ density: 'touch', className: 'flex-1 no-underline' })}>Full brief</Link>}
        <Button density="touch" className="flex-1" onClick={() => onOpenDetails(services[0])}>Visit details</Button>
      </div>
    </div>
  );
}

export default function StopBrief({ services, fullBriefHref, onOpenDetails, children }) {
  const [open, setOpen] = useState(false);
  const { byService, failed } = useStopBriefs(services);
  const memberBits = services.map((service) => ({ service, facts: byService[service.id]?.brief?.facts }));
  // Closed, only a sensitivity, a service instruction or "Do not spray" shows.
  const rows = open ? briefRows(services, memberBits, byService) : visitNoteRows(services[0]).filter((row) => row.warn);
  return (
    <div className="stop-brief" data-testid="stop-brief">
      {rows.length > 0 && <dl>
        {rows.map(({ key, label, text, source, warn, clamp }) => (
          <div key={key} className={warn ? 'stop-brief-row stop-brief-row--warn' : 'stop-brief-row'}>
            {/* A long label breaks after its slash, never inside a word. */}
            <dt>{label.split('/').flatMap((part, i) => (i ? ['/', <wbr key={part} />, part] : [part]))}</dt>
            <dd>
              {clamp ? <LongText key={text} text={text} /> : <span>{text}</span>}
              {source && <span className="stop-brief-source">{source}</span>}
            </dd>
          </div>
        ))}
      </dl>}
      {open && (
        <MoreBrief services={services} memberBits={memberBits} byService={byService} failed={failed}
          fullBriefHref={fullBriefHref} onOpenDetails={onOpenDetails} />
      )}
      {open && children}
      <button type="button" className="stop-brief-toggle u-focus-ring" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Show less' : 'Show more'}
        <ChevronDown size={18} aria-hidden="true" style={open ? { transform: 'rotate(180deg)' } : undefined} />
      </button>
    </div>
  );
}
