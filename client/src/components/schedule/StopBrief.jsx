// admin-ui-standard: v1
// The stop's brief, opened from any open row of the phone's Schedule (owner 2026-12-24): what to be careful of,
// why we are here, what we promised, how to get in, the home's notes, what to collect, the customer's photos and requests, and past visits. One button, Details.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button, CloseButton, Sheet, SheetBody, SheetHeader, UiSurface } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';
import { accessLinesOf } from '../../lib/schedule-access';
import { formatETDateOnly } from '../../lib/timezone';
import CustomerAskedSection from '../../pages/tech/CustomerAskedSection';
import DoOnSiteSection, { noteWithoutOnSite } from '../../pages/tech/DoOnSiteSection';
import PastVisitsSection from '../../pages/tech/PastVisitsSection';
import VisitTextsSection from '../../pages/tech/VisitTextsSection';
import { fmtMoney, stopCollectSummary, visitMoneySummary } from '../../pages/tech/visitBrief';
import { lineTag } from './ScheduleAccess';
import CustomerInfoCard from '../visit/CustomerInfoCard';
import HomeNoteSection from '../../pages/tech/HomeNoteSection';
import { visitNoteRows } from './VisitNotes';
import { NOT_OCCUPYING } from './openHours';
import { groupServicesIntoStops } from '../../pages/tech/routeStops';
import StopBriefPhotos from './StopBriefPhotos';
import { carefulRows } from './stopBriefWarnings';
import { useProductWarnings } from '../ProductWarnings';
import './StopBrief.css';

const EMPTY = { key: '', byService: {}, failed: false, loaded: false };

// `peek` reads the brief without marking the customer's photos as seen: StopBriefPhotos does that once they show.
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
        return { key, byService, loaded: true, failed: results.some((r, i) => r.status === 'rejected' && !byService[ids[i]]) };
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
  return { ...(state.key === key ? state : EMPTY), reload: load };
}

function accessRow(service) {
  const lines = accessLinesOf(service);
  if (!lines.length) return null;
  const text = lines.map((l) => [l.label, l.value, lineTag(l) && `(${lineTag(l)})`].filter(Boolean).join(' ')).join(' · ');
  return { key: 'access', label: 'Get in', text, warn: lines.some((l) => l.unconfirmed) };
}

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

// Why we are here, what the customer still waits for and what they emailed lately. Each service has its own
// reason (the call that booked it); requests and emails are the customer's, so each shows once. Where and when it was said is
// left out (owner 2026-12-24); that it may be about another home is not.
function contextRows(memberBits) {
  const from = (context) => (context.account_wide ? 'May be about another home' : '');
  const why = serviceRows(memberBits, ({ facts }) => {
    const context = facts?.visit_context;
    if (!context?.why) return [];
    const { text } = context.why;
    return [{ key: `Why: ${text}`, label: 'Why', text, source: from(context) }];
  });
  const open = new Map();
  for (const [label, list] of [['Waiting', 'waiting'], ['Emailed', 'emails']]) {
    for (const context of memberBits.map((m) => m.facts?.visit_context).filter(Boolean)) {
      for (const { text } of context[list] || []) {
        open.set(`${label}: ${text}`, { key: `${label}: ${text}`, label, text, source: from(context) });
      }
    }
  }
  return [...why, ...open.values()];
}

function awayRows(services, byService) {
  const lines = services.map((s) => byService[s.id]?.brief?.awayWatch?.lines).find((l) => l?.length) || [];
  return lines.map((text) => ({ key: `away: ${text}`, label: 'Away', text }));
}

// The AI's notes ahead of a WDO inspection: a list per question, one line each.
function wdoRows(wdo) {
  if (!wdo) return [];
  const risk = [wdo.risk_score, wdo.risk_reason].filter(Boolean).join('. ');
  return [
    ['Risk', [risk]], ['Look at', wdo.top_3_priorities], ['Weak spots', wdo.vulnerabilities],
    ['Find out', wdo.top_3_unknowns], ['Ask', wdo.homeowner_questions],
  ].map(([label, lines]) => ({ key: `wdo: ${label}`, label, text: (lines || []).filter(Boolean).join('\n') })).filter((row) => row.text);
}

// What the call booking writes ahead of the customer's own words: how it was booked, the call's code, who was assigned.
const BOOKED_BY_CALL = /^\s*Booked via phone call\.\s*(?:Call SID: \w+\.\s*)?(?:Auto-assigned technician: .+?\.(?:\s+|$))?/;

// The visit's note without the lines "Customer asked" already shows. A booking line keeps what the booking added after the
// customer's words ("Self-booked. Notes: Text me first — Unit: 5"), and every other instruction stays.
function noteWithoutAsked(note, asked) {
  return note.split('\n').map((raw) => {
    const words = raw.replace(BOOKED_BY_CALL, '');
    const line = words.replace(/^\s*Self-booked\.\s*Notes:\s*/, '').replace(/\s+/g, ' ').trim();
    if (asked.some((text) => text.includes(line))) return '';
    const said = asked.find((text) => line.startsWith(`${text} — `));
    return said ? line.slice(said.length + 3) : words.trim();
  }).filter(Boolean).join('\n');
}

function visitRows(memberBits) {
  const asked = memberBits.flatMap((m) => m.facts?.customer_asked?.items || []).map((item) => item.text).filter(Boolean);
  return serviceRows(memberBits, (member) => (member.service.propertyAlerts || [])
    .filter((a) => a?.text && (a.type === 'note' || a.type === 'mowing'))
    .map(({ type, text }) => (type === 'note' ? { label: 'Visit', text: noteWithoutAsked(noteWithoutOnSite(text, member), asked) } : { label: 'Mowing', text }))
    .filter((row) => row.text)
    .map((row) => ({ key: `${row.label}: ${row.text}`, clamp: true, ...row })));
}

function lastVisitRow(service, memberBits) {
  const past = memberBits.map((m) => m.facts?.past_visits).filter(Array.isArray);
  // The visit history below already leads with the last visit.
  if (past.some((visits) => visits.length)) return null;
  const isNew = (service.propertyAlerts || []).some((a) => a?.type === 'new_customer');
  if (isNew) return { key: 'last', label: 'Last visit', text: 'New customer' };
  if (past.length) return null;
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

// A plan to offer that this home does not have. Flag, under More, sends it to the office.
function addonRow(memberBits) {
  const prompt = memberBits.map((m) => m.facts?.addon_prompt).find(Boolean);
  return prompt ? { key: 'addon', label: 'Offer', text: prompt.headline } : null;
}

function prepaidYearRow(services) {
  const ending = services.find((s) => s.prepaidYearEnds);
  if (!ending) return null;
  return { key: 'year', label: 'Prepaid', text: `${ending.prepaidYearPlan} ends ${shortDay(ending.prepaidYearEnds)}. Ask about next year.` };
}

function briefRows(services, memberBits, byService, productWarnings) {
  const primary = services[0];
  const notes = visitNoteRows(primary);
  return [
    ...notes.filter((row) => row.warn),
    ...carefulRows(memberBits, { productWarnings }),
    ...contextRows(memberBits),
    ...memberBits.flatMap((m) => wdoRows(m.wdo)),
    accessRow(primary),
    ...awayRows(services, byService),
    ...notes.filter((row) => !row.warn),
    ...visitRows(memberBits),
    lastVisitRow(primary, memberBits),
    moneyRow(services),
    prepaidYearRow(services),
    addonRow(memberBits),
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

// Sprinklers, pets and the second contact, to read in full or change. Closed, because the rows above already say the pets.
function CustomerInfoRow({ service, onSaved }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-3">
      <button type="button" className="flex min-h-12 w-full items-center justify-between border-0 bg-transparent p-0 text-left text-14 font-medium text-ink-primary u-focus-ring" aria-expanded={open} onClick={() => setOpen(!open)}>
        Sprinklers, pets, second contact
        <ChevronDown size={18} aria-hidden="true" style={open ? { transform: 'rotate(180deg)' } : undefined} />
      </button>
      {open && <CustomerInfoCard bare request={adminFetch} serviceId={service.id} customerId={service.customerId} onChanged={onSaved} />}
    </div>
  );
}

function MoreBrief({ services, memberBits, byService, loaded, failed, onSaved, onDraft, onOpenDetails }) {
  return (
    <div className="stop-brief-more">
      {!loaded && <p role="status" className="stop-brief-status">Loading the rest…</p>}
      {failed && <p role="status" className="stop-brief-status">Some of this visit could not load.</p>}
      <HomeNoteSection request={adminFetch} stopKey={services.map((s) => s.id).join()} services={services} byService={byService} onSaved={onSaved} onDraft={onDraft} />
      <CustomerAskedSection memberBits={memberBits} />
      <StopBriefPhotos memberBits={memberBits} />
      {services.map((s) => <VisitTextsSection key={s.id} service={s} byService={byService} request={adminFetch} />)}
      <PastVisitsSection memberBits={memberBits} />
      <CustomerInfoRow service={services[0]} onSaved={onSaved} />
      <Button density="touch" className="mt-3 w-full" onClick={() => onOpenDetails(services[0])}>Details</Button>
    </div>
  );
}

export function StopBrief({ services, onDraft, onOpenDetails }) {
  const { byService, loaded, failed, reload } = useStopBriefs(services);
  const memberBits = services.map((service) => {
    const { facts, accessFlags, brief } = byService[service.id]?.brief || {};
    return { service, facts, accessFlags, wdo: brief?.type === 'wdo_inspection' ? brief.brief : null };
  });
  const rows = briefRows(services, memberBits, byService, useProductWarnings());
  return (
    <div className="stop-brief" data-testid="stop-brief">
      <DoOnSiteSection memberBits={memberBits} style={{ padding: '10px 12px 8px', borderBottom: '1px solid var(--border-default)' }} />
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
      <MoreBrief services={services} memberBits={memberBits} byService={byService} loaded={loaded} failed={failed} onSaved={reload} onDraft={onDraft} onOpenDetails={onOpenDetails} />
    </div>
  );
}

// The visits at the same door that are still open, the tapped one first.
function membersOf(visit, dayServices) {
  const stop = dayServices.find((s) => s.id === visit.id) || visit;
  const group = groupServicesIntoStops(dayServices).find((g) => g.services.includes(stop));
  return [stop, ...(group?.services || []).filter((s) => s !== stop && !NOT_OCCUPYING.has(s.status))];
}

export default function StopBriefSheet({ visit, dayServices, onOpenDetails, onClose }) {
  const [drafting, setDrafting] = useState(false);
  if (!visit) return null;
  const services = membersOf(visit, dayServices);
  return (
    <Sheet open onClose={onClose} swipeToClose={!drafting} ariaLabel={`Brief for ${visit.customerName || 'visit'}`}>
      <UiSurface density="touch" className="flex min-h-0 flex-1 flex-col">
        <SheetHeader>
          <div className="min-w-0">
            <h2 className="m-0 text-18 font-semibold text-ink-primary [overflow-wrap:anywhere]">{visit.customerName || 'Visit'}</h2>
            <div className="text-14 text-ink-secondary">Brief</div>
          </div>
          <CloseButton onClick={onClose} />
        </SheetHeader>
        <SheetBody className="bg-[var(--surface-page)]">
          <StopBrief services={services} onDraft={setDrafting} onOpenDetails={(service) => { onClose(); onOpenDetails(service); }} />
        </SheetBody>
      </UiSurface>
    </Sheet>
  );
}
