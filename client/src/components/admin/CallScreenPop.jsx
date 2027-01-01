import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { adminFetch } from '../../lib/adminFetch';
import ServiceSearchResults from '../schedule/ServiceSearchResults';
import useCallScreenPop from '../../hooks/useCallScreenPop';
import useCallerAddress from '../../hooks/useCallerAddress';
import { formatPhone } from '../../lib/formatPhone';
import { confirmLeaveIfGuarded } from '../../lib/navigation-guard';
import { useTechNavigationLock } from '../tech/TechNavigationLock';
import { CalendarCheck, HelpCircle, MapPin, Phone, User, X } from 'lucide-react';
import AddressAutocomplete from '../AddressAutocomplete';
import { ActionFeedback, Button, Card, Field, SearchInput, cn, inputStyles } from '../ui';
import { MapsMark, sourceMark } from './brandMarks';
import { StatusItem, StatusTicker } from '../schedule/ScheduleStatusTicker';
import './callScreenPop.css';

// A known customer is the normal case, so only the other callers are named.
const CALLER_LABELS = { lead: 'Open lead', new: 'New caller', partner: 'Referral partner' };
// The rest of open_questions is a script for a new caller and notes on a lead: nobody is waiting on an answer.
const WAITING_KINDS = new Set(['unanswered_text', 'open_commitment']);
const VISIT_STATUS_LABELS = { en_route: 'En route', on_site: 'On site' };

const formatElapsed = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;

function formatShortDate(iso) {
  if (!iso) return '';
  const dt = new Date(`${iso}T12:00:00`);
  return Number.isNaN(dt.getTime()) ? iso : dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

function formatHour(hhmm) {
  if (!hhmm) return '';
  const [hStr, mStr = '00'] = String(hhmm).split(':');
  const h = Number(hStr);
  if (!Number.isFinite(h)) return hhmm;
  const h12 = h % 12 || 12;
  return `${h12}${mStr === '00' ? '' : `:${mStr}`} ${h >= 12 ? 'PM' : 'AM'}`;
}

const formatWindow = (start, end) => (start && end ? `${formatHour(start)} - ${formatHour(end)}` : formatHour(start));
const barStatusText = (state, sec) => (state === 'ended' ? 'Call ended' : (state === 'ringing' ? 'Incoming call' : `Live call ${formatElapsed(sec)}`));

// A caller with no customer record takes the address picked on the card along.
function setAddress(p, address) {
  for (const key of ['line1', 'city', 'state', 'zip', 'lat', 'lng']) if (address?.[key] != null && address[key] !== '') p.set(key, address[key]);
}

function buildSlotUrl(slot, customerId, propertyId = null, { picked, service } = {}) {
  const p = new URLSearchParams({ tab: 'schedule', book: '1' });
  if (customerId) p.set('customer', customerId);
  if (propertyId) p.set('propertyId', propertyId);
  if (slot.date) p.set('date', slot.date);
  if (slot.window_start) p.set('windowStart', slot.window_start);
  // With no customer, or for a picked service, the time never pins a technician who may not do the job.
  if (slot.technician_id && customerId && !service) p.set('techId', slot.technician_id);
  setAddress(p, picked);
  if (service) { p.set('service', service.name); p.set('servicePicked', '1'); }
  return `/admin/dispatch?${p.toString()}`;
}
function buildQuoteUrl(detail, addressText) {
  const p = new URLSearchParams({ tab: 'new' });
  if (detail.lead) { p.set('leadId', detail.lead.id); p.set('customerName', detail.lead.name); }
  if (detail.caller_phone) p.set('customerPhone', detail.caller_phone);
  if (addressText) p.set('address', addressText);
  return `/admin/pipeline?${p.toString()}`;
}
function buildMoveUrl(visit) {
  const p = new URLSearchParams({ tab: 'schedule' });
  if (visit.date) p.set('date', visit.date);
  if (visit.id) p.set('appointment', visit.id);
  return `/admin/dispatch?${p.toString()}`;
}

const countLabel = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

const sourceIcon = (source) => sourceMark(source) || Phone;

function callBarItems({ callerName, source, address, visitCount, questionCount }, status) {
  return [
    { id: 'status', label: status },
    { id: 'name', Icon: source ? sourceIcon(source) : User, label: callerName },
    source && { id: 'source', label: source.label },
    address && { id: 'address', Icon: MapPin, label: address },
    visitCount > 0 && { id: 'visits', Icon: CalendarCheck, label: countLabel(visitCount, 'visit') },
    questionCount > 0 && { id: 'questions', Icon: HelpCircle, label: countLabel(questionCount, 'question') },
  ].filter(Boolean);
}

function CallMark({ state }) {
  return <span className="phone-drive-car" data-still={state === 'ended' || undefined} aria-hidden="true"><Phone size={15} strokeWidth={2.2} /></span>;
}

function CallStatus({ activeCall, elapsedSec }) {
  return <strong className="call-status u-nums">{barStatusText(activeCall.state, elapsedSec)}</strong>;
}

// On a phone the call and the caller's facts slide past on one line in the Schedule ticker, so nothing is cut off.
// A computer has room for them all. A tap anywhere but the X opens the caller; the phone is the button a keyboard reaches.
function ThinCallBar({ isMobile, activeCall, items, open, onToggle, onDismiss }) {
  const onTap = () => {
    // The ticker holds still while focused, and the tap focused it.
    document.activeElement?.blur();
    onToggle();
  };
  return (
    <div role="region" aria-label="Active inbound call bar" data-testid="call-screen-pop-bar" data-phone={isMobile || undefined} className="call-bar">
      <button type="button" aria-label={open ? 'Minimize call' : 'Open call'} onClick={onToggle} className="call-bar__open u-focus-ring"><CallMark state={activeCall.state} /></button>
      <div className="call-bar__facts" data-testid="call-screen-pop-facts" onClick={onTap}>
        {isMobile
          ? <StatusTicker items={items} label="Caller summary" />
          : items.map((item) => <StatusItem key={item.id} item={item} />)}
      </div>
      <Button density="comfortable" variant="ghost" onClick={onDismiss} aria-label="Dismiss call screen-pop" className="call-x"><X size={20} aria-hidden="true" /></Button>
    </div>
  );
}

function Section({ title, children }) {
  return <section aria-label={title}><h3 className="call-title">{title}</h3>{children}</section>;
}

function Visits({ visits, onNavigate }) {
  if (!visits.length) return null;
  return (
    <Section title="Visits">
      <Card className="call-card">
        {visits.map((v) => (
          <div key={v.id} data-testid="screen-pop-open-visit" className="call-row">
            <div className="call-row__text">
              <strong className="u-nums">{formatShortDate(v.date)}{v.window_start ? `, ${formatWindow(v.window_start, v.window_end)}` : ''}</strong>
              <span>{[VISIT_STATUS_LABELS[v.status], v.service_type, v.technician_name].filter(Boolean).join(' · ')}</span>
            </div>
            <Button density="comfortable" onClick={() => onNavigate(buildMoveUrl(v))}>Move</Button>
          </div>
        ))}
      </Card>
    </Section>
  );
}

// The same dashed "+ Book" row as an open hour on the Schedule day list. Best first, as the server ranks them.
function OpenTimes({ slots, onBook }) {
  const severalTechs = new Set(slots.map((slot) => slot.technician_id)).size > 1;
  return (
    <Section title="Best times">
      <div className="call-times">
        {slots.map((slot, i) => (
          <button key={`${slot.date}-${slot.window_start}-${slot.technician_id || i}`} type="button" data-testid="screen-pop-slot" onClick={() => onBook(slot)} className="call-time u-focus-ring">
            <strong className="u-nums">{formatShortDate(slot.date)}, {formatHour(slot.window_start)}</strong>
            <span className="u-nums">{[severalTechs && slot.technician_name, slot.detour_minutes != null && `+${slot.detour_minutes} min drive`].filter(Boolean).join(' · ')}</span>
            <strong className="call-time__book">+ Book</strong>
          </button>
        ))}
      </div>
    </Section>
  );
}

// Five empty rows hold the space the times fill, so nothing moves under a thumb when they arrive.
function WaitingTimes() {
  return (
    <Section title="Best times">
      <div className="call-times" role="status" aria-label="Finding times">
        {[1, 2, 3, 4, 5].map((row) => <div key={row} className="call-time" aria-hidden="true" />)}
      </div>
    </Section>
  );
}

function CallerTimes({ caller, onBook }) {
  const { status, slots } = caller;
  if (status === 'error') return <ActionFeedback error>Times did not load. <Button density="comfortable" onClick={caller.retry}>Retry</Button></ActionFeedback>;
  if (slots.length) return <OpenTimes slots={slots} onBook={onBook} />;
  if (status === 'ready') return <div>No open times</div>;
  return status === 'loading' ? <WaitingTimes /> : null;
}

// Not a customer yet: the address is the one thing the route search needs.
function CallerAddress({ caller }) {
  return (
    <Field label="Address" error={caller.status === 'unplaced' ? 'Pick this address from the list.' : undefined}>
      <AddressAutocomplete appearance="admin" geocodeOnBlur={false} className={inputStyles({ density: 'comfortable' })} placeholder="" value={caller.text} onChange={caller.type} onSelect={caller.pick} />
    </Field>
  );
}

// Optional: the job sets how long a visit the times must fit, and New Appointment opens with it added.
function CallerService({ caller }) {
  const [text, setText] = useState('');
  const [found, setFound] = useState({ loading: false, rows: [] });
  const query = text.trim();
  useEffect(() => {
    if (!query) return undefined;
    let live = true;
    setFound({ loading: true, rows: [] });
    const timer = setTimeout(async () => {
      const rows = await adminFetch(`/admin/services?${new URLSearchParams({ search: query, is_active: 'true', picker: '1', sellable: 'true', limit: '50' })}`)
        .then(async (res) => (res.ok ? (await res.json()).services || [] : null)).catch(() => null);
      if (live) setFound({ loading: false, rows });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [query]);
  if (caller.service) {
    return (
      <div className="ui-field">
        <span className="ui-label">Service</span>
        <Card className="call-card"><div className="call-row !py-1 !pr-1">
          <div className="call-row__text"><strong>{caller.service.name}</strong></div>
          <Button density="comfortable" variant="ghost" aria-label="Remove service" onClick={() => caller.setService(null)} className="call-x"><X size={20} aria-hidden="true" /></Button>
        </div></Card>
      </div>
    );
  }
  return (
    <div>
      <Field label="Service"><SearchInput aria-label="Service" value={text} onChange={(e) => setText(e.target.value)} /></Field>
      {query && <ServiceSearchResults query={query} results={found.rows} loading={found.loading} onSelect={(svc) => { setText(''); caller.setService(svc); }} />}
    </div>
  );
}

function Questions({ questions }) {
  if (!questions.length) return null;
  return (
    <Section title="Questions">
      <Card className="call-card" data-testid="screen-pop-open-questions">
        {questions.map((q, i) => (
          <div key={`${q.kind}-${i}`} className="call-row">
            <div className="call-row__text"><strong className="text-alert-fg">{q.label}</strong><span className="call-row__main">{q.text}</span></div>
          </div>
        ))}
      </Card>
    </Section>
  );
}

function historyRows(ctx) {
  return [
    ...(ctx.recent_calls || []).map((c) => ({ id: c.id, title: 'Last call', text: c.summary })),
    ...(ctx.recent_texts || []).map((t, i) => ({ id: `sms-${i}`, title: 'Last text', text: t.text })),
    ctx.last_visit && { id: 'last', title: 'Last visit', text: [formatShortDate(ctx.last_visit.date), ctx.last_visit.service_type].filter(Boolean).join(' · ') },
    ...(ctx.property_notes || []).map((n, i) => ({ id: `note-${i}`, title: 'Note', text: n })),
  ].filter(Boolean);
}

function History({ ctx, onNavigate }) {
  const rows = historyRows(ctx);
  const quotes = ctx.open_estimates || [];
  if (!rows.length && !quotes.length && !(ctx.balance_due > 0)) return null;
  return (
    <Section title="History">
      <Card className="call-card">
        {ctx.balance_due > 0 && <div className="call-row"><strong className="text-alert-fg u-nums">Balance due: ${Number(ctx.balance_due).toFixed(2)}</strong></div>}
        {quotes.map((est) => (
          <div key={est.id} className="call-row">
            <div className="call-row__text"><strong>Open quote</strong><span>{[est.service, est.price_summary].filter(Boolean).join(' · ')}</span></div>
            <Button density="comfortable" onClick={() => onNavigate(`/admin/pipeline?tab=estimates&estimateId=${encodeURIComponent(est.id)}`)}>Quote</Button>
          </div>
        ))}
        {rows.map((row) => <div key={row.id} className="call-row"><div className="call-row__text"><strong>{row.title}</strong><span>{row.text}</span></div></div>)}
      </Card>
    </Section>
  );
}

function PropertySwitcher({ properties, selectedId, onSelect }) {
  if (properties.length < 2) return null;
  return (
    <div role="group" aria-label="Select property" className="call-homes u-scroll-strip">
      {properties.map((p) => {
        const active = String(p.id) === String(selectedId);
        const label = p.label || p.address || 'Property';
        return <button key={p.id} type="button" aria-pressed={active} aria-label={label} onClick={() => onSelect(p.id)} className={cn('call-home u-focus-ring', active ? 'waves-pill-selected' : 'waves-seg-btn')}>{label.split(',')[0]}</button>;
      })}
    </div>
  );
}

function CallActions({ detail, caller, onNavigate }) {
  const cid = detail?.customer?.id || null;
  const pid = detail?.selected_property_id || null;
  const secondaryPath = cid ? `/admin/customers?customerId=${encodeURIComponent(cid)}` : buildQuoteUrl(detail || {}, caller.text);
  return (
    <div className="call-actions">
      <Button density="comfortable" disabled={!detail} onClick={() => onNavigate(buildSlotUrl({}, cid, pid, caller))}>Book</Button>
      <Button density="comfortable" disabled={!detail} onClick={() => onNavigate(secondaryPath)}>{cid ? 'Customer' : 'Quote'}</Button>
    </div>
  );
}

function CallHead({ activeCall, elapsedSec, callerName, callerType, source, address, homePeople, onClose }) {
  const SourceIcon = source && sourceIcon(source);
  return (
    <>
      <div className="call-head__status">
        <CallMark state={activeCall.state} />
        <CallStatus activeCall={activeCall} elapsedSec={elapsedSec} />
        {CALLER_LABELS[callerType] && <span>{CALLER_LABELS[callerType]}</span>}
        <Button density="comfortable" variant="ghost" aria-label="Minimize call screen-pop" onClick={onClose} className="call-x"><X size={20} aria-hidden="true" /></Button>
      </div>
      <h2 className="ui-record-title">{callerName}</h2>
      {source && <div className="call-head__address"><SourceIcon size={18} aria-hidden /><span>{source.label}</span></div>}
      {address && <div className="call-head__address"><MapsMark size={18} /><span>{address}</span></div>}
      <div className="call-head__people">{homePeople.map((p) => (
        <div key={`${p.name}-${p.role}`} data-testid="screen-pop-home-person">{p.is_home ? `${p.role}: ${p.name}` : `${p.role} at the home of ${p.name}`}</div>
      ))}</div>
    </>
  );
}

// The card's own times are for a one-hour job. A picked service has its own, once the home has a place on the map.
function CustomerTimes({ detail, caller, onBook }) {
  if (caller.service && detail.place) return <CallerTimes caller={caller} onBook={onBook} />;
  const slots = detail.best_slots || [];
  if (slots.length) return <OpenTimes slots={slots} onBook={onBook} />;
  return <Button density="comfortable" className="w-full" onClick={() => onBook({})}>Enter address to see 5 best slots</Button>;
}

function CallBody({ detail, caller, onNavigate }) {
  const customerId = detail.customer?.id || null;
  const onBook = (slot) => onNavigate(buildSlotUrl(slot, customerId, detail.selected_property_id || null, caller));
  return (
    <>
      <Visits visits={detail.open_visits || []} onNavigate={onNavigate} />
      {!customerId && <CallerAddress caller={caller} />}
      <CallerService caller={caller} />
      {customerId ? <CustomerTimes detail={detail} caller={caller} onBook={onBook} /> : <CallerTimes caller={caller} onBook={onBook} />}
      <Questions questions={detail.open_questions || []} />
      <History ctx={detail.previous_context || {}} onNavigate={onNavigate} />
    </>
  );
}

function ScreenPopDrawer({ isMobile, activeCall, elapsedSec, detail, caller, loadingDetail, view, onClose, onSelectProperty, onNavigate }) {
  return (
    <aside role="dialog" aria-label="Inbound call screen-pop" data-testid="call-screen-pop-drawer" data-phone={isMobile || undefined} className="call-drawer">
      <div className="call-head">
        <CallHead activeCall={activeCall} elapsedSec={elapsedSec} callerName={view.callerName} callerType={view.callerType} source={view.source} address={detail?.lead ? null : view.address} homePeople={detail?.home_people || []} onClose={onClose} />
        <CallActions detail={detail} caller={caller} onNavigate={onNavigate} />
      </div>
      <PropertySwitcher properties={detail?.properties || []} selectedId={detail?.selected_property_id} onSelect={onSelectProperty} />
      <div className="call-body">
        {detail ? <CallBody detail={detail} caller={caller} onNavigate={onNavigate} /> : <div>{loadingDetail ? 'Loading caller context...' : 'Caller context unavailable.'}</div>}
      </div>
    </aside>
  );
}

function deriveCallView(activeCall, detail) {
  return {
    callerName: formatPhone(detail?.caller_name || activeCall.caller_name) || 'Incoming Caller',
    callerType: detail?.caller_type || activeCall.caller_type || 'new',
    source: detail ? detail.source : activeCall.source,
    address: detail?.customer?.address || detail?.lead?.address || activeCall.address || null,
    visitCount: detail?.open_visits?.length || 0,
    questionCount: (detail?.open_questions || []).filter((q) => WAITING_KINDS.has(q.kind)).length,
  };
}

export default function CallScreenPop({ isMobile = false }) {
  const navigate = useNavigate();
  const fieldLock = useTechNavigationLock();
  const { activeCall, detail, loadingDetail, open, setOpen, elapsedSec, dismiss, selectProperty } = useCallScreenPop(true);
  const caller = useCallerAddress(detail);
  if (!activeCall) return null;

  const view = deriveCallView(activeCall, detail);
  const onNavigate = (path) => {
    if (fieldLock?.navigationBusy || !confirmLeaveIfGuarded()) return;
    setOpen(false);
    navigate(path);
  };

  return (
    <div style={{ fontFamily: 'Roboto, sans-serif' }} data-testid="call-screen-pop-root">
      <ThinCallBar isMobile={isMobile} activeCall={activeCall} items={callBarItems(view, barStatusText(activeCall.state, elapsedSec))} open={open} onToggle={() => setOpen((v) => !v)} onDismiss={dismiss} />
      {open && <ScreenPopDrawer isMobile={isMobile} activeCall={activeCall} elapsedSec={elapsedSec} detail={detail} caller={caller} loadingDetail={loadingDetail} view={view} onClose={() => setOpen(false)} onSelectProperty={selectProperty} onNavigate={onNavigate} />}
    </div>
  );
}
