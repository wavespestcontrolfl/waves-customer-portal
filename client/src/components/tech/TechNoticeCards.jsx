import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, CalendarClock, CalendarDays, CalendarPlus, CalendarX2, Camera, ClipboardList, Clock, CloudLightning,
  Droplets, MessageSquare, ThermometerSun, Trophy, X,
} from 'lucide-react';
import { useVisitPrepPhotoState } from '../../hooks/useVisitPrepPhotoUrls';
import { etDateString, formatETDate, formatETDateOnly, formatETTime } from '../../lib/timezone';
import ActionSlider from '../admin/ActionSlider';
import arrivalAlertTitle from '../schedule/arrivalAlertTitle';
import { formatTimeWindow } from '../schedule/timeWindow';
import { punchClock, timeClockRequest } from './TechTimeTrackingCard';
import LineTextBox from './LineTextBox';
import { useVisitDirections } from './useNoticeActions';

const DAY_MS = 24 * 60 * 60 * 1000;
const dot = (...parts) => parts.filter(Boolean).join(' · ');

// "8:42 AM" today, "Mon" this week, "Dec 9" before that.
function noticeTime(iso) {
  const at = new Date(iso || NaN);
  if (Number.isNaN(at.getTime())) return '';
  if (etDateString(at) === etDateString()) return formatETTime(at);
  return formatETDate(at, Date.now() - at.getTime() < 6 * DAY_MS ? { weekday: 'short' } : { month: 'short', day: 'numeric' });
}

// The one layout every alert uses (owner 2026-12-22): icon, kind and time, X; the customer; one or two lines; the buttons.
// An alert with no `onDismiss` has no X: it leaves when its work is done.
function NoticeCard({ icon: Icon, kind, tone, time, title, lines = [], onDismiss, dismissDisabled = false, testId, children }) {
  return (
    <article className="tf-notice" data-tone={tone} data-testid={testId} aria-label={kind}>
      <div className="tf-notice-top">
        <Icon aria-hidden="true" />
        {/* A clock time never splits across lines. */}
        <strong>{kind?.replace(/(\d) ([AP]M)/g, '$1\u00a0$2')}</strong>
        {time && <span className="tf-notice-time">{time}</span>}
        {onDismiss && <button type="button" aria-label="Dismiss" onClick={onDismiss} disabled={dismissDisabled}><X aria-hidden="true" /></button>}
      </div>
      {title && <p className="tf-notice-title">{title}</p>}
      {lines.filter(Boolean).map((line) => <p key={line}>{line}</p>)}
      {children}
    </article>
  );
}

// One sideways row. A button that fails says why under the row and can be tapped again.
function NoticeButtons({ label, actions, busy = false, note = '', error = '' }) {
  const [state, setState] = useState({ running: '', error: '' });
  const run = async (action) => {
    if (state.running) return;
    setState({ running: action.key, error: '' });
    try {
      await action.run();
      setState({ running: '', error: '' });
    } catch (err) {
      setState({ running: '', error: String(err?.message || err || 'That did not work. Try again.').slice(0, 160) });
    }
  };
  return (
    <>
      <ActionSlider className="tf-notice-buttons" label={`Actions for ${label}`} actions={actions.filter(Boolean).map((action) => ({
        key: action.key,
        label: (state.running === action.key && action.busyLabel) || action.label,
        disabled: Boolean(busy || state.running || action.disabled),
        ...(action.variant && { variant: action.variant }),
        onClick: () => run(action),
      }))} />
      {note && <p role="status">{note}</p>}
      {(state.error || error) && <p role="alert" className="tf-alert tf-error">{state.error || error}</p>}
    </>
  );
}

const ACTED = { visit_assigned: 'Assigned', visit_unassigned: 'Reassigned', visit_rescheduled: 'Moved', visit_cancelled: 'Cancelled' };
// The server reads the card against its visit as it is now: how a new visit came in, or the last mover of one that
// changed after the card was written.
function actedLine({ type, payload: p }) {
  if (p.actor_line) return p.actor_line;
  return p.actor ? `${p.changed_again ? 'Changed again' : ACTED[type]} ${p.actor}` : '';
}
// Where a visit that left this route is now. A card the server could not name a holder on says only that.
function visitNowLine(p) {
  if (p.ended) return `Now ${p.ended}`;
  if (p.now_with) return `Now with ${p.now_with}`;
  return p.now_elsewhere ? 'Now on another route' : 'Now unassigned';
}
const textBody = (p) => p.body || (p.media_count > 0 ? `${p.media_count} photo${Number(p.media_count) === 1 ? '' : 's'}` : '(empty message)');
const photoDay = (p) => formatETDateOnly(p.scheduled_date, { weekday: 'short', month: 'short', day: 'numeric' });
const visitName = (n) => n.visits?.[0]?.customerName;
// The phone banner needs the headline inside its text; the card shows it once.
const bodyOf = (n) => (n.message || '').replace(`${n.payload.headline}.`, '').replace(/ {2,}/g, ' ').trim();
const plain = (icon, kind, tone) => (n) => ({ icon, kind: n.payload.headline || kind, tone, title: n.payload.customer_name, lines: [bodyOf(n)], testId: 'tech-open-visits' });
// "Tomorrow 9:00 AM" reads "tomorrow 9:00 AM" after another word.
const midLine = (when) => (when || '').replace(/^(Today|Tomorrow|Yesterday)\b/, (day) => day.toLowerCase());
const visitCard = (icon, lines, tone) => (n) => ({
  icon, tone, kind: n.payload.headline || 'Schedule change', title: n.payload.customer_name || 'Customer', lines: lines(n.payload, actedLine(n)), testId: 'visit-notice',
});

// The heading already says the window is ending or the arrival is missing, so the line adds the departure.
function lateLine({ message, visits }) {
  if (!visits?.length) return message;
  const moved = /^Office moved this visit/.test(message || '') ? 'Office moved this visit. ' : '';
  return `${moved}${visits[0].status === 'en_route' ? 'Marked en route.' : 'Not marked en route.'}`;
}

// What each alert says.
const VIEWS = {
  visit_assigned: visitCard(CalendarPlus, (p, acted) => [dot(p.service_type, p.when), dot(p.address, acted)]),
  visit_rescheduled: visitCard(CalendarClock, (p, acted) => [dot(p.service_type, p.when && `Now ${midLine(p.when)}`), dot(p.previous_when && `Was ${midLine(p.previous_when)}`, acted)]),
  visit_unassigned: visitCard(CalendarX2, (p, acted) => [dot(p.service_type, p.when), dot(visitNowLine(p), acted)]),
  visit_cancelled: visitCard(CalendarX2, (p, acted) => [dot(p.service_type, p.when), acted], 'warn'),
  follow_through_tracking: (n) => ({
    icon: AlertTriangle, tone: n.payload.stage === 2 ? 'late' : 'warn', kind: n.payload.stage === 2 ? 'No arrival marked' : arrivalAlertTitle(n.payload),
    title: n.payload.customer_full_name || n.payload.customer_name || 'Customer', lines: [dot(n.payload.service_type, n.payload.when), lateLine(n)], testId: 'tracking-notice',
  }),
  tech_line_sms: ({ payload: p }) => ({
    icon: MessageSquare, kind: p.headline || 'Text on your line', lines: [textBody(p)], testId: 'tech-line-text',
    title: p.customer_name || (p.reply_target === 'onsite' ? 'On-site contact' : (p.from || 'Unknown sender')),
  }),
  customer_visit_photos: (n) => ({
    icon: Camera, kind: 'Customer photos', title: visitName(n), lines: [photoDay(n.payload) ? `For the visit on ${photoDay(n.payload)}` : n.message], testId: 'photo-notice',
  }),
  storm_watch_alert: (n) => ({ icon: CloudLightning, tone: 'warn', kind: 'Storm watch', title: visitName(n), lines: [n.message], testId: 'storm-notice' }),
  weather_safety_advisory: (n) => ({ icon: ThermometerSun, tone: 'warn', kind: 'Weather safety advisory', title: visitName(n), lines: [n.message], testId: 'weather-advisory-notice' }),
  lawn_watering_tech_note: (n) => ({ ...plain(Droplets, 'Water this in before you leave', 'warn')(n), testId: 'lawn-watering-tech-note' }),
  tech_open_visit_nudge: (n) => ({ ...plain(ClipboardList, 'Visits from today still open', 'warn')(n), lines: [] }),
  tech_clock_out_reminder: plain(Clock, 'Clock out when you are done', 'warn'),
  tech_clock_notice: (n) => plain(Clock, 'Time clock', n.payload.kind === 'not_clocked_in' ? 'warn' : undefined)(n),
  tech_auto_clock_out: plain(Clock, 'Your shift was closed automatically', 'warn'),
  truck_left_stop: (n) => ({ icon: ClipboardList, tone: 'warn', kind: 'Still on site', title: n.message, lines: [`On site ${n.payload.minutes} min`], testId: 'truck-left-stop' }),
  onsite_assessment_visit1: (n) => ({ icon: CalendarPlus, kind: 'Treat today approved', title: visitName(n) || n.payload.customer_name, lines: [n.payload.service_type], testId: 'treat-today-notice' }),
  schedule_block_reminder: plain(CalendarDays, 'Block time'),
  series_handover: plain(CalendarDays, 'Visits moved to your schedule'),
};
const winView = (n) => ({ icon: Trophy, tone: 'win', kind: n.payload.headline, lines: [n.message], testId: 'win-notice' });
VIEWS.tech_win = winView;
VIEWS.scoreboard_win = winView;

// Which buttons each alert offers, the one it asks for first. A maker that returns nothing leaves its button out.
const BUTTONS = {
  visit_assigned: ({ a, visit, href }) => [a.open(visit), a.map(visit, href), a.message(visit)],
  visit_unassigned: ({ a, p }) => [a.day(p.date)],
  follow_through_tracking: ({ a, visit, p }) => (p.stage === 2
    ? [a.open(visit), a.message(visit), a.quickMove(visit, 'running_late')]
    : [a.enRoute(visit), a.message(visit), a.quickMove(visit, 'running_late'), a.open(visit)]),
  storm_watch_alert: ({ a, visit, done }) => [a.quickMove(visit, 'weather_rain', done), a.message(visit), a.open(visit)],
  // Heat and wind never offer a move (owner 2026-11-26).
  weather_safety_advisory: ({ a, visit }) => [a.open(visit)],
  lawn_watering_tech_note: ({ a, visit }) => [a.open(visit)],
  truck_left_stop: ({ a, visit, p, dismiss }) => [a.closeOut(visit, p.minutes), { key: 'back', label: "I'm coming back", run: dismiss }],
  schedule_block_reminder: ({ a, p }) => [a.day(p.date)],
  series_handover: ({ a }) => [a.day()],
  tech_win: ({ a, p }) => [p.scoreboard && a.scoreboard()],
};
BUTTONS.visit_rescheduled = BUTTONS.visit_assigned;
BUTTONS.visit_cancelled = BUTTONS.visit_unassigned;
BUTTONS.scoreboard_win = BUTTONS.tech_win;
const WITH_MAP = new Set(['visit_assigned', 'visit_rescheduled']);

function PlainNotice({ n, view, tools, busy, onDismiss, onDone }) {
  const visit = n.visits?.[0] || null;
  const href = useVisitDirections(WITH_MAP.has(n.type) ? visit : null, tools.request);
  const actions = BUTTONS[n.type]?.({ a: tools.actions, visit, href, p: n.payload, done: onDone, dismiss: onDismiss }) || [];
  return <NoticeCard {...view} onDismiss={onDismiss}><NoticeButtons label={view.title || view.kind} actions={actions} busy={busy} /></NoticeCard>;
}

// With no visit in reach the only way on is Messages. The visit's phone is the customer's, not the phone of an on-site
// contact who wrote, so that card offers no Message or Call.
function textActions({ a, visit, onsite, canReply, open, onReply }) {
  if (!visit) return [a.messages()];
  const reply = canReply ? !open && { key: 'reply', label: 'Reply', run: onReply } : !onsite && a.message(visit);
  // Leaving would lose the words being written.
  return [reply, !onsite && a.call(visit), !open && a.open(visit)];
}

// Reply opens the compose box: POST /tech/line/sms texts the customer of `reply_visit_id` from the technician's own
// line. The send names this card (replyToNoticeId) and the server refuses it if the phone on file changed since. While
// the box is open or sending, the feed keeps the card on screen; a send in flight holds the page and the X.
function TextNotice({ n, view, tools, busy, onDismiss }) {
  const { techLine, request, actions: a, onReplyState } = tools;
  const [replyOpen, setReplyOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const visit = n.visits?.[0] || null;
  const onsite = n.payload.reply_target === 'onsite';
  // An open box outlives its visit's facts: a poll must not take the draft away.
  const canReply = Boolean(n.payload.reply_visit_id && techLine?.line && (visit || replyOpen));
  const open = canReply && replyOpen;
  useEffect(() => { onReplyState(n.id, { open, sending: canReply && sending }); }, [n.id, open, canReply, sending, onReplyState]);
  useEffect(() => () => onReplyState(n.id, { open: false, sending: false }), [n.id, onReplyState]);
  const { note, error } = tools.callNote(visit);
  return (
    <NoticeCard {...view} onDismiss={onDismiss} dismissDisabled={sending}>
      {open && (
        <LineTextBox
          heading={onsite ? `Reply to ${n.payload.customer_name || 'on-site contact'} from your line ${techLine.line.formatted}` : `Text from your line ${techLine.line.formatted}`}
          to={onsite ? { onSiteVisitId: n.payload.reply_visit_id } : { customerId: visit?.customerId, phone: visit?.customerPhone }}
          onSend={(text) => request('/tech/line/sms', { method: 'POST', body: JSON.stringify({ scheduledServiceId: n.payload.reply_visit_id, ...text, replyToNoticeId: n.id }) })}
          onClose={() => setReplyOpen(false)}
          onBusyChange={setSending}
        />
      )}
      <NoticeButtons label={view.title} busy={busy || sending} actions={textActions({ a, visit, onsite, canReply, open, onReply: () => setReplyOpen(true) })}
        note={note} error={error} />
    </NoticeCard>
  );
}

function CustomerPhotos({ visitId, request }) {
  const { urls, loaded, failed, retry } = useVisitPrepPhotoState(visitId, true, request, '');
  const photos = Object.entries(urls);
  if (photos.length) {
    return (
      <div className="tf-notice-photos">
        {photos.map(([id, url], i) => <a key={id} href={url} target="_blank" rel="noopener noreferrer"><img src={url} alt={`From the customer, ${i + 1} of ${photos.length}`} /></a>)}
      </div>
    );
  }
  if (failed) return <p role="alert">The photos did not load. <button type="button" className="tf-button tf-primary" onClick={retry}>Retry</button></p>;
  return <p role="status">{loaded ? 'These photos are no longer on file.' : 'Loading photos…'}</p>;
}

function PhotoNotice({ n, view, tools, busy, onDismiss }) {
  const [open, setOpen] = useState(false);
  const visit = n.visits?.[0] || null;
  const { actions: a, request } = tools;
  return (
    <NoticeCard {...view} onDismiss={onDismiss}>
      {open && visit && <CustomerPhotos visitId={visit.id} request={request} />}
      <NoticeButtons label={view.title || view.kind} busy={busy} actions={visit
        ? [{ key: 'photos', label: open ? 'Hide' : 'Photos', run: () => setOpen(!open) }, a.message(visit), a.open(visit)] : []} />
    </NoticeCard>
  );
}

const clockOf = (iso) => new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
// What the truck says about a visit still open. Never that the work was done.
function truckLine(truck) {
  if (!truck) return '';
  return truck.minutes ? `Truck there ${truck.minutes} min, from ${clockOf(truck.from)}` : 'Truck not seen at this address';
}
// The truck's minutes fill in the time on site, unless another visit at the same door shares them.
const ownMinutes = (truck) => (truck?.minutes && truck.minutes < 1000 && !truck.shared ? truck.minutes : null);

// A visit the truck never reached is more likely to be moved than finished: Open offers both.
const visitStep = (a, visit, truck) => (truck?.seen === false ? { ...a.open(visit), variant: 'secondary' } : a.finish(visit, ownMinutes(truck)));

// The evening reminder. A visit started on an earlier day has its own row or card on a technician's page, so it is only
// counted here. An admin's page has no such rows (`earlierOnPage` false), so there they follow today's, newest first.
const EARLIER_FIRST = 5;
function OpenVisitsNotice({ n, view, tools, busy, onDismiss }) {
  const [showAll, setShowAll] = useState(false);
  const { visit_ids: today = [], carryover_ids: earlier = [] } = n.payload;
  const left = (n.visits || []).filter((v) => v.status !== 'completed');
  const listedBelow = (v) => !today.includes(v.id) && ['en_route', 'on_site'].includes(v.status);
  const older = left.filter(listedBelow).sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const shown = tools.earlierOnPage ? 0 : showAll ? older.length : EARLIER_FIRST;
  const rows = [...left.filter((v) => !listedBelow(v)), ...older.slice(0, shown)];
  const below = left.length - rows.length;
  const truck = n.payload.truck || {};
  const named = today.length + earlier.length > 0;
  return (
    <NoticeCard {...view} onDismiss={onDismiss}>
      {rows.map((v) => (
        <div key={v.id} className="tf-notice-visit">
          <p><strong>{v.customerName || 'Customer'}</strong>{dot(today.includes(v.id) ? formatTimeWindow(v.windowStart) : photoDay({ scheduled_date: v.date }), v.serviceType)}{truck[v.id] && <>{'\n'}<span>{truckLine(truck[v.id])}</span></>}</p>
          <NoticeButtons label={v.customerName || 'this visit'} actions={[visitStep(tools.actions, v, truck[v.id])]} busy={busy} />
        </div>
      ))}
      {below > 0 && tools.earlierOnPage && <p>{`${below} from earlier days, listed on this page.`}</p>}
      {below > 0 && !tools.earlierOnPage && (
        <div className="tf-notice-visit">
          <p>{`${below} more from earlier days`}</p>
          <NoticeButtons label="earlier days" actions={[{ key: 'earlier', label: 'More', variant: 'secondary', run: () => setShowAll(true) }]} busy={busy} />
        </div>
      )}
      {named && !left.length && <p>Nothing left to finish here.</p>}
      {!named && <p>{bodyOf(n)}</p>}
      {n.payload.clock_out && <StillClockedIn busy={busy} />}
    </NoticeCard>
  );
}

// Clock in and Clock out show only while the clock agrees. `null` = it could not be read.
function useClockedIn(needed) {
  const [clockedIn, setClockedIn] = useState(undefined);
  useEffect(() => {
    if (!needed) return undefined;
    let live = true;
    const read = () => timeClockRequest('/status').then((s) => s.clockedIn === true, () => null).then((v) => { if (live) setClockedIn(v); });
    read();
    window.addEventListener('waves:time-clock-changed', read);
    return () => { live = false; window.removeEventListener('waves:time-clock-changed', read); };
  }, [needed]);
  return clockedIn;
}

const PUNCH = {
  in: { key: 'clock-in', label: 'Clock in', busyLabel: 'Clocking in…', path: '/clock-in' },
  out: { key: 'clock-out', label: 'Clock out', busyLabel: 'Clocking out…', path: '/clock-out' },
};
function clockStep(n) {
  if (n.type === 'tech_clock_out_reminder') return 'out';
  return n.payload.kind === 'not_clocked_in' ? 'in' : null;
}

function ClockNotice({ n, view, tools, busy, onDismiss }) {
  const step = clockStep(n);
  const clockedIn = useClockedIn(Boolean(step));
  const punch = step && clockedIn === (step === 'out') && { ...PUNCH[step], run: () => punchClock(PUNCH[step].path, { location: true, after: onDismiss }) };
  const openClock = (!step || clockedIn === null) && tools.actions.clock();
  return <NoticeCard {...view} onDismiss={onDismiss}><NoticeButtons label={view.kind} actions={[punch, openClock]} busy={busy} /></NoticeCard>;
}

// The evening card's second half: gone once they clock out, here or anywhere else.
function StillClockedIn({ busy }) {
  const clockedIn = useClockedIn(true);
  if (clockedIn !== true) return null;
  return (
    <div className="tf-notice-visit">
      <p>You are still clocked in.</p>
      <NoticeButtons label="your shift" actions={[{ ...PUNCH.out, run: () => punchClock(PUNCH.out.path, { location: true }) }]} busy={busy} />
    </div>
  );
}

// Work after the last stop (fuel, supplies): POST /api/tech/timetracking/report-missed-time logs it and tells the office.
const makeMissedSubmissionId = () => `mt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

function MissedTimeForm({ workDate, onSending, onSent, onCancel }) {
  const [form, setForm] = useState({ minutes: '', note: '' });
  const [sending, setSending] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const submissionId = useRef(makeMissedSubmissionId());
  useEffect(() => { onSending(sending); return () => onSending(false); }, [sending, onSending]);
  const edit = (field) => (e) => { setForm({ ...form, [field]: e.target.value }); submissionId.current = makeMissedSubmissionId(); };
  const submit = async (e) => {
    e.preventDefault();
    const note = form.note.trim();
    const minutes = form.minutes.trim();
    if (note.length < 3) { setErrMsg('Add a short note describing the extra work (at least 3 characters).'); return; }
    setSending(true);
    setErrMsg('');
    try {
      await timeClockRequest('/report-missed-time', { method: 'POST', body: JSON.stringify({ note, submissionId: submissionId.current, workDate, ...(minutes ? { minutes: Number(minutes) } : {}) }) });
      onSent();
    } catch {
      setErrMsg('Could not send right now. Try again or let the office know.');
      setSending(false);
    }
  };
  return (
    <form onSubmit={submit} data-testid="missed-time-form" className="tf-notice-form">
      <input className="tf-input" type="number" min="1" max="480" inputMode="numeric" placeholder="Extra minutes (optional)" value={form.minutes} onChange={edit('minutes')} />
      <textarea className="tf-input" rows={2} maxLength={300} placeholder="What did you work on after your last stop? (e.g., fueled truck, supply run)" value={form.note} onChange={edit('note')} />
      {errMsg && <p role="alert" className="tf-alert tf-error">{errMsg}</p>}
      <div className="tf-notice-buttons">
        <button type="submit" className="tf-button tf-primary" disabled={sending}>{sending ? 'Sending…' : 'Send'}</button>
        <button type="button" className="tf-button tf-ghost" disabled={sending} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

// Like an open Reply, an open report keeps its card on screen: folded away it would lose the words. A sent one stays too
// (`kept`, which locks no other card), or a second report would reach payroll as a new one.
function ShiftClosedNotice({ n, view, tools, busy, onDismiss }) {
  const { onReplyState } = tools;
  const [step, setStep] = useState('');
  const [sending, setSending] = useState(false);
  useEffect(() => { onReplyState(n.id, { open: step === 'open', sending, kept: step === 'sent' }); }, [n.id, step, sending, onReplyState]);
  useEffect(() => () => onReplyState(n.id, { open: false, sending: false }), [n.id, onReplyState]);
  const workDate = n.payload.work_date;
  return (
    <NoticeCard {...view} lines={step ? [] : view.lines} onDismiss={onDismiss} dismissDisabled={sending}>
      {step === 'open' && <MissedTimeForm workDate={workDate} onSending={setSending} onSent={() => setStep('sent')} onCancel={() => setStep('')} />}
      {step === 'sent' && <p role="status" data-testid="missed-time-sent">Missed time sent to the office for payroll review.</p>}
      {/* An undated card from before work_date was stored would report the wrong day. */}
      <NoticeButtons label={view.kind} busy={busy} actions={[workDate && !step && { key: 'missed', label: 'Report', run: () => setStep('open') }]} />
    </NoticeCard>
  );
}

const SPECIAL = {
  tech_line_sms: TextNotice,
  customer_visit_photos: PhotoNotice,
  tech_open_visit_nudge: OpenVisitsNotice,
  tech_clock_notice: ClockNotice,
  tech_clock_out_reminder: ClockNotice,
  tech_auto_clock_out: ShiftClosedNotice,
};

export default function TechNotice({ n: row, tools, busy, onDismiss, onDone }) {
  if (!VIEWS[row.type]) return null;
  const n = { ...row, payload: row.payload || {} };
  const view = { ...VIEWS[n.type](n), time: noticeTime(n.created_at) };
  const Card = SPECIAL[n.type] || PlainNotice;
  return <Card n={n} view={view} tools={tools} busy={busy} onDismiss={onDismiss} onDone={onDone} />;
}
