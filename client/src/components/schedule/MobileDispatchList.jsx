// admin-ui-standard: v1
// The phone's Schedule: one day's visits, reminders and open hours in order.
// The Dispatch page fetches the day (/admin/schedule?date=) and passes it in.
//
// ET-anchored: "today" computes against America/New_York — the business is
// in SW Florida. No UTC.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { HoldUntilFresh, usePhoneListPosition } from '../../hooks/usePhoneListReturn';
import { canMarkEnRoute, canRescheduleVisit, compactDayStop } from './visitActions';
import { Badge, buttonStyles, cn } from '../ui';
import { TierMark } from '../admin/TierShield';
import NoCardMark from '../admin/NoCardMark';
import { serviceColor } from '../../lib/service-colors';
import { isETToday } from '../../lib/timezone';
import { visitCall } from './visitCall';
import InlineTechPicker from './InlineTechPicker';
import DriveLine, { lateMessageVisit } from './DriveLine';
import StockOrderRow from './StockOrderRow';
import { ScheduleAccessLine } from './ScheduleAccess';
import { ResidentGateButton } from '../tech/GateNavigationPanel';
import { accessLinesOf } from '../../lib/schedule-access';
import { openHoursForTech, hourToHHMM, useHourClock, NOT_OCCUPYING } from './openHours';
import { formatTimeWindow } from './timeWindow';
import { toldEarlierText } from './dayOnlyPromise';
import { paidReportNotSent } from './visitInvoice';
import { stopDirectionsHref } from '../../lib/directionsHref';
import { interleaveMobileRows, mergeCallbackBlockReminders } from './inlineReminders';
import { RouteReminderRow } from './InlineReminderCard';
import { customerMessageHref, stopPhone } from './customerMessageHref';
import { onPersonsDay } from './StopScope';
import ScheduleStatusTicker from './ScheduleStatusTicker';
import './phoneSchedule.css';

function serviceDisplayName(service) {
  return service?.serviceTypeDisplay || service?.serviceType || '';
}

function parseHHMM(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (Number.isNaN(hh) || Number.isNaN(mm)) return null;
  return hh * 60 + mm;
}

// "7:00–10:00 AM", "8:00–8:30 AM", "11:00 AM–12:00 PM" (timeWindow.js);
// '—' with no start time.
function formatWindow(svc) {
  return formatTimeWindow(svc?.windowStart, svc?.windowEnd) || '—';
}

// An open hour in the same style as the visits around it: "9:00–10:00 AM".
function formatOpenRow(hour) {
  return formatTimeWindow(hourToHHMM(hour), hourToHHMM(hour + 1));
}

// Tie-proximity display order (server):
// `displayOrder` is a 0-based index within ONE technician's day. This list
// can mix techs, so a pairwise "use displayOrder if same tech" comparator
// would be non-transitive. Instead each stop gets one fixed key: walking a
// tech's stops in displayOrder, its effective start is the max of its own
// windowStart and the previous stop's effective start. That key never
// decreases along a tech's order, so sorting by (effective start, then
// displayOrder) keeps each tech's proximity order and interleaves techs by
// time. Absent displayOrder (gate off) = plain windowStart order.
function effectiveStarts(services) {
  const eff = new Map();
  const byTech = new Map();
  services.forEach((s) => {
    if (!s.technicianId || s.displayOrder == null || parseHHMM(s.windowStart) == null) return;
    if (!byTech.has(s.technicianId)) byTech.set(s.technicianId, []);
    byTech.get(s.technicianId).push(s);
  });
  byTech.forEach((list) => {
    let prev = -Infinity;
    [...list].sort((a, b) => a.displayOrder - b.displayOrder).forEach((s) => {
      prev = Math.max(prev, parseHHMM(s.windowStart));
      eff.set(s, prev);
    });
  });
  return eff;
}

// The job a linked one sits right under (server `linkedBeside`), while it is on the list too.
const linkedLeader = (service, services) => (service.linkedBeside && services.find((s) => s.id === service.linkedBeside)) || null;

// Full lexicographic key (start, displayOrder, original index): a total
// order, so another tech's equal-time row sitting between two of one tech's
// stops can't shield that pair from being put in displayOrder. Jobs linked at
// one home then go right under the first of them.
export function sortByWindow(services) {
  const under = new Map();
  services.forEach((s) => {
    const leader = linkedLeader(s, services);
    if (leader) under.set(leader, [...(under.get(leader) || []), s].sort((a, b) => a.displayOrder - b.displayOrder));
  });
  const placed = new Set([...under.values()].flat());
  const own = services.filter((s) => !placed.has(s));
  const eff = effectiveStarts(own);
  return own
    .map((s, i) => ({
      s,
      i,
      start: eff.has(s) ? eff.get(s) : parseHHMM(s.windowStart),
      order: eff.has(s) ? s.displayOrder : Infinity,
    }))
    .sort((a, b) => {
      if (a.start == null && b.start == null) return a.i - b.i;
      if (a.start == null) return 1;
      if (b.start == null) return -1;
      if (a.start !== b.start) return a.start - b.start;
      if (a.order !== b.order) return a.order < b.order ? -1 : 1;
      return a.i - b.i;
    })
    .flatMap((x) => [x.s, ...(under.get(x.s) || [])]);
}

// "AT" for Alex Tech: two techs sharing a first initial still read apart.
function techInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return parts.map((p) => p[0]).join('').slice(0, 3).toUpperCase() || '?';
}

// The day's drive, each leg counted once: "~2h 10m". Prefers the server's
// unified `dayDriveMinutes` (which folds located calendar reminders into the
// stop chain without double-counting); falls back to summing client legs.
function dayDriveLabel(services, reminders = [], serverDayDriveMinutes = null) {
  if (Number.isFinite(serverDayDriveMinutes) && serverDayDriveMinutes > 0) {
    const h = Math.floor(serverDayDriveMinutes / 60);
    const m = serverDayDriveMinutes % 60;
    return h ? `~${h}h ${m}m` : `~${m}m`;
  }
  const all = [...(services || []), ...(reminders || [])];
  if (all.some((s) => s.driveLegUnknown)) return null;
  const total = all.reduce((sum, s) => (s.driveInShown && Number.isFinite(s.driveFromPrevMin) ? sum + s.driveFromPrevMin : sum), 0);
  if (total <= 0) return null;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `~${h}h ${m}m` : `~${m}m`;
}

// One-word label for a stop card action button.
function ButtonLabel({ children }) {
  return <span className="block max-w-full text-center leading-tight" style={{ fontSize: 14 }}>{children}</span>;
}

function MessageStopButton({ compact, service, onMessage, requireCustomerId, className, style }) {
  if (!onMessage || !customerMessageHref(service, { requireCustomerId })) return null;
  const label = String(service?.customerName || '').trim();
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onMessage(service);
      }}
      className={className}
      style={style}
      title="Text customer"
      aria-label={label ? `Text ${label}` : 'Text customer'}
    >
      <ButtonLabel>Text</ButtonLabel>
    </button>
  );
}

function CallStopButton({ service, office, className, style }) {
  const call = visitCall(service, office);
  if (!call) return null;
  const name = String(service.customerName || '').trim();
  return (
    <button type="button" className={className} style={style} aria-label={name ? `Call ${name}` : 'Call customer'} onClick={call}>
      <ButtonLabel>Call</ButtonLabel>
    </button>
  );
}

function MapStopButton({ compact, service, className, style }) {
  if (!service.address) return null;
  return (
    <a
      href={stopDirectionsHref(service)}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      className={`${className} box-border no-underline`}
      style={style}
      title="Open in Google Maps"
      aria-label={`Open ${service.address} in Google Maps`}
    >
      <ButtonLabel>Map</ButtonLabel>
    </a>
  );
}

function MoreStopButton({ service, onOpenStopMenu, className, style }) {
  if (!onOpenStopMenu) return null;
  const name = String(service.customerName || '').trim();
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onOpenStopMenu(service);
      }}
      className={className}
      style={style}
      aria-haspopup="dialog"
      aria-label={name ? `More actions for ${name}` : 'More actions'}
    >
      <ButtonLabel>More</ButtonLabel>
    </button>
  );
}

function MoveStopButton({ compact, service, canAssign, onReschedule, className, style }) {
  if (!canAssign || !onReschedule || !canRescheduleVisit(service)) return null;
  return (
    <button type="button" className={className} style={style}
      aria-label={`Reschedule ${service.customerName || 'visit'}`} onClick={() => onReschedule(service)}>
      <ButtonLabel>Move</ButtonLabel>
    </button>
  );
}

// Holds time on this stop's day and technician for something that is not a visit.
function BlockStopButton({ service, onBlockTime, className, style }) {
  if (!onBlockTime || !canRescheduleVisit(service)) return null;
  return (
    <button type="button" className={className} style={style}
      aria-label={`Block time near ${service.customerName || 'this visit'}`} onClick={() => onBlockTime(service)}>
      <ButtonLabel>Block</ButtonLabel>
    </button>
  );
}

function StopTechButton({ service, technicians, onRefresh, primaryBtnClass, btnStyle }) {
  const name = service.technicianName?.trim();
  const [open, setOpen] = useState(false);
  const anchor = useRef(null);
  return (
    <div className="relative flex" style={{ flex: '0 0 auto' }} ref={anchor}>
      <button type="button" onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
        className={primaryBtnClass} style={{ ...btnStyle, fontSize: 14 }}
        title={name ? `${name}, tap to reassign` : 'Assign technician'}
        aria-label={name ? `Technician: ${name}` : 'Assign technician'}>
        {!name && <span>+</span>}
        <ButtonLabel>{name ? 'Tech' : 'Assign'}</ButtonLabel>
      </button>
      {open && (
        <InlineTechPicker serviceId={service.id} currentTechId={service.technicianId} technicians={technicians}
          onAssigned={() => onRefresh?.()} onClose={() => setOpen(false)} anchorRect={anchor.current?.getBoundingClientRect()} triggerRef={anchor} />
      )}
    </div>
  );
}

// Rain at the stop, drawn at the two lines the figure already uses: an outline
// cloud that drifts from 40% ("in the forecast"), a filled cloud with falling
// drops from 50% ("coming"). Under 40% the figure stands alone. It sits inside
// the figure's own span, so it takes that span's colour and its white chip on
// the highlighted next visit.
function RainCloud({ rain }) {
  if (!(rain >= 40)) return null;
  const coming = rain >= 50;
  return (
    <svg className={`rain-cloud ${coming ? 'rain-cloud--coming' : 'rain-cloud--forecast'}`} viewBox="0 0 26 22" width="20" height="17"
      role="img" aria-label={coming ? 'Rain coming' : 'Rain in the forecast'}>
      <path className="rain-cloud__body" d="M7 12a4 4 0 0 1 1-8 6 6 0 0 1 11 2 3.5 3.5 0 0 1 0 6z" />
      {coming && [9, 13, 17].map((x) => <path key={x} className="rain-cloud__drop" d={`M${x} 15v3`} />)}
    </svg>
  );
}

function VisitSummary({ service, compact, tags }) {
  const label = compact ? [serviceDisplayName(service), service.technicianId ? service.technicianName : 'Unassigned'].filter(Boolean).join(' · ') : serviceDisplayName(service);
  const told = toldEarlierText(service);
  const rain = service.rainAtStop;
  const rainLine = (!compact || Number.isFinite(rain)) && (
    <span className="phone-visit-rain block u-nums text-ink-tertiary" style={{ fontSize: 14, marginTop: 3 }}>
      {!compact && formatWindow(service)}
      {/* Every stop keeps its own forecast at the window-start hour. */}
      {Number.isFinite(rain) && (
        <span className={rain >= 50 ? 'text-alert-fg font-bold' : rain >= 40 ? 'font-bold' : undefined}
          title={`${rain}% chance of rain at this stop`}>
          {`${compact ? '' : ' · '}${rain}% rain`}
          <RainCloud rain={rain} />
        </span>
      )}
    </span>
  );
  return (
    <>
      {label && <span className="block text-ink-secondary" style={{ fontSize: 14, marginTop: 1 }}>{label}</span>}
      {told && <span className="block text-ink-secondary u-nums" style={{ fontSize: 14, marginTop: 1 }}>{told}</span>}
      {/* The day card's tags share the rain line, so the time keeps its corner (owner 2026-12-21). */}
      {tags ? <span className="phone-visit-facts">{rainLine}<span className="phone-visit-tags">{tags}</span></span> : rainLine}
    </>
  );
}

function VisitHeading({ service, displayName, quiet, done, compact, children }) {
  const time = compact && <span className="phone-visit-time u-nums">{formatWindow(service)}</span>;
  const progress = time && visitProgressTag(service, done);
  return (
    <>
      {progress && <span className="flex items-center gap-2">{progress}{time}</span>}
      <span className="flex items-baseline gap-2 flex-wrap">
        <span className={'phone-visit-name font-bold text-16 ' + (quiet ? 'text-ink-tertiary' : 'text-zinc-900')}>
          {displayName}
        </span>
        {!progress && time}
        {!compact && children}
      </span>
    </>
  );
}

function VisitDetails({ service, compact, tags }) {
  return (
    <>
      {service.address && (
        <span
          className="phone-visit-address block text-ink-secondary"
          style={{ fontSize: 14, marginTop: 2, wordBreak: 'break-word' }}
        >
          {service.address}
        </span>
      )}
      <VisitSummary service={service} compact={compact} tags={tags} />
      {/* The stop's gate and access codes (owner ruling 2026-10-26), inside the button so a tap opens the stop. */}
      <ScheduleAccessLine service={service} />
    </>
  );
}

function EnRouteStopButton({ service, compact, showEnRoute, onEnRoute, className, btnStyle }) {
  if (!showEnRoute) return null;
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onEnRoute(service); }}
      className={compact ? `${className} phone-en-route-btn` : className}
      style={btnStyle}
      title="Tech En Route"
      aria-label="Tech En Route"
    >
      <ButtonLabel>En route</ButtonLabel>
    </button>
  );
}

const STOP_ACTION_LOOK = { variant: 'primary', density: 'comfortable', className: 'stop-action-btn flex-col shrink-0 min-h-12' };
const STOP_ACTION_BTN_CLASS = buttonStyles(STOP_ACTION_LOOK);

// On the way to a stop with a gate (its guidance is there for an open neighborhood too), one tap blocks the resident gate
// the phone stands at (owner 2027-01-02).
const atResidentGate = ({ status, gateGuidance: g, ...service }) => status === 'en_route' && Boolean(g)
  && Boolean(g.entryGate || g.exitGate || g.blockedGates?.length || g.unverifiedCount || accessLinesOf(service).some((l) => l.neighborhood));

function stopActionFlags({ service, compact, onReschedule, onEnRoute, onBlockTime, onProtocol, onViewAudit, onMessage, technicians, canAssign, onOpenStopMenu }) {
  const flags = {
    showNavigate: Boolean(service.address),
    showEnRoute: Boolean(onEnRoute) && canMarkEnRoute(service) && (!compact || isETToday(service.scheduledDate)),
    showMessage: Boolean(onMessage && customerMessageHref(service, { requireCustomerId: !canAssign })),
    showCall: Boolean(stopPhone(service)),
    showMove: Boolean(canAssign && onReschedule && canRescheduleVisit(service)),
    showBlock: Boolean(onBlockTime && canRescheduleVisit(service)),
    showAudit: service.status === 'completed' && Boolean(onViewAudit) && Boolean(service.customerId || service.customer_id),
    showProtocol: Boolean(onProtocol),
    // Only admins with a technician list can reassign stops (P1-10: prevents
    // Tech #2 from seeing a primary Tech picker that 403s on select).
    canAssignTechnician: Boolean(!compact && canAssign && technicians?.length),
    showMore: Boolean(onOpenStopMenu),
  };
  return { ...flags, hasActions: Object.values(flags).some(Boolean) };
}

// The owner's order (2026-12-24): Map, En route, Move, Block, Call, Text. Three show whole before a slide.
// Resident only takes En route's place once that is tapped, at a gated stop.
function StopActionSlider(props) {
  const { service, compact, onReschedule, onEnRoute, onBlockTime, onProtocol, onViewAudit, onMessage, technicians, canAssign, onOpenStopMenu, onRefresh } = props;
  const { showEnRoute, showAudit, showProtocol, canAssignTechnician, hasActions } = stopActionFlags(props);
  const [gateNote, setGateNote] = useState('');
  if (!hasActions) return null;
  const btnStyle = compact ? { height: 48 } : { height: 56, gap: 2, flex: '0 0 100px', width: 100, paddingInline: 10 };
  return (
    // An iPhone does not focus a tapped button, and a window that closes gives the focus back to what had it.
    <><div className={compact ? 'phone-stop-actions u-mobile-slider' : 'u-mobile-slider flex items-stretch gap-2 md:flex-wrap'} style={{ marginTop: 10 }}
      onClickCapture={(e) => e.target.closest('button')?.focus({ preventScroll: true })}>
      <MapStopButton compact={compact} service={service} className={STOP_ACTION_BTN_CLASS} style={btnStyle} />
      <EnRouteStopButton
        service={service} compact={compact} showEnRoute={showEnRoute}
        onEnRoute={onEnRoute} className={STOP_ACTION_BTN_CLASS} btnStyle={btnStyle}
      />
      {atResidentGate(service) && <ResidentGateButton {...STOP_ACTION_LOOK} style={btnStyle} visitId={service.id} onSaved={(note) => { setGateNote(note); onRefresh?.(); }} />}
      <MoveStopButton
        compact={compact} service={service} canAssign={canAssign} onReschedule={onReschedule}
        className={STOP_ACTION_BTN_CLASS} style={btnStyle}
      />
      <BlockStopButton service={service} onBlockTime={onBlockTime} className={STOP_ACTION_BTN_CLASS} style={btnStyle} />
      <CallStopButton service={service} office={canAssign} className={STOP_ACTION_BTN_CLASS} style={btnStyle} />
      <MessageStopButton
        compact={compact} service={service} onMessage={onMessage} requireCustomerId={!canAssign}
        className={STOP_ACTION_BTN_CLASS} style={btnStyle}
      />
      {showProtocol && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onProtocol(service);
          }}
          className={STOP_ACTION_BTN_CLASS}
          style={btnStyle}
          title="Brief"
          aria-label={service.customerName ? `Brief for ${service.customerName}` : 'Brief'}
        >
          <ButtonLabel>Brief</ButtonLabel>
        </button>
      )}
      {showAudit && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onViewAudit(service); }}
          className={STOP_ACTION_BTN_CLASS}
          style={btnStyle}
          title="View completion audit"
          aria-label="View completion audit"
        >
          <ButtonLabel>Audit</ButtonLabel>
        </button>
      )}
      {canAssignTechnician && (
        <StopTechButton service={service} technicians={technicians} onRefresh={onRefresh}
          primaryBtnClass={STOP_ACTION_BTN_CLASS} btnStyle={btnStyle} />
      )}
      <MoreStopButton service={service} onOpenStopMenu={onOpenStopMenu} className={STOP_ACTION_BTN_CLASS} style={btnStyle} />
    </div>
    {gateNote && <div role="status" className="mt-2 text-14 text-ink-secondary">{gateNote}</div>}</>
  );
}

function prepaidBadgeTitle(service, open) {
  if (service.prepaidSeriesContext?.totalCoveredVisits > 1) {
    return `Visit ${service.prepaidSeriesContext.visitNumber || '?'} of ${service.prepaidSeriesContext.totalVisitsInSeries} on a prepaid plan`;
  }
  return open ? 'Prepaid, visit still open' : 'Prepaid';
}

// Where the visit stands right now. Null until the tech is on the way.
function visitProgressTag(service, done) {
  if (done) return <Badge tone="neutral" density="comfortable">Done</Badge>;
  if (service.status === 'on_site') return <Badge tone="strong" active>On site</Badge>;
  if (service.status === 'en_route') return <Badge tone="accent" active>En route</Badge>;
  return null;
}

// Everything else a tag can say: tier, closeout, report and prepaid.
function VisitFactTags({ service, done, owesCompletion }) {
  const prepaidVal = service.prepaidAmount;
  const hasPrepaid = prepaidVal != null && Number(prepaidVal) > 0;
  return (
    <>
      {service.status === 'skipped' && <Badge tone="neutral">Skipped</Badge>}
      <TierMark tier={service.tier} />
      <NoCardMark service={service} />
      {service.linkedJobs && <Badge tone="accent">Linked</Badge>}
      {owesCompletion?.(service) && <Badge tone="alert" active>Closeout owed</Badge>}
      {paidReportNotSent(service) && <Badge tone="warn" active>Paid, report not sent</Badge>}
      {hasPrepaid && (
        done ? (
          <span
            className="ui-tag inline-flex items-center gap-1.5 font-bold"
            style={{ minHeight: 24, color: 'var(--waves-tint-success-ink)', fontSize: 14 }}
            title={prepaidBadgeTitle(service, false)}
          >
            <span aria-hidden className="ui-tag-dot" />
            Paid
          </span>
        ) : (
          <Badge tone="neutral" title={prepaidBadgeTitle(service, true)}>Prepaid</Badge>
        )
      )}
    </>
  );
}

// The tappable stop: its details, the readiness strip and the action row.
// `heading` sits inside the tap target; `press` carries the long-press.
function StopBody({ heading, tags, press, padding, ...props }) {
  const { service, dayCard, onEdit, onProtocol } = props;
  return (
    <div style={{ padding }}>
      <button
        type="button"
        onClick={press.tap((event) => {
          event.currentTarget.focus({ preventScroll: true });
          onEdit?.(service);
        })}
        {...press.pressProps}
        className="phone-visit-info block w-full border-0 text-left bg-white active:bg-zinc-50 u-focus-ring select-none"
        style={{ WebkitTouchCallout: 'none' }}
      >
        {heading}
        <VisitDetails service={service} compact={dayCard} tags={tags} />
      </button>
      <StockOrderRow readiness={service.readiness} onOpen={onProtocol ? () => onProtocol(service) : null} />
      <StopActionSlider {...props} />
    </div>
  );
}

// A finished visit folds to one line so the work still ahead sits closer
// (owner 2026-12-20); tapping the line opens and closes the full stop.
function DoneVisitFold({ displayName, badges, press, ...props }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button" onClick={press.tap(() => setOpen((v) => !v))} aria-expanded={open} {...press.pressProps}
        className="flex items-center w-full border-0 text-left bg-white active:bg-zinc-50 u-focus-ring select-none"
        style={{ minHeight: 48, padding: '6px 14px', gap: 8, WebkitTouchCallout: 'none' }}
      >
        <span className="phone-visit-name font-bold text-16 text-ink-tertiary truncate min-w-0">{displayName}</span>
        <span className="flex items-center shrink-0" style={{ gap: 6 }}>{badges}</span>
        <span className="ml-auto shrink-0 u-nums text-ink-secondary" style={{ fontSize: 14 }}>{formatTimeWindow(props.service.windowStart) || '—'}</span>
        <ChevronDown size={18} aria-hidden className="shrink-0 text-ink-secondary" style={open ? { transform: 'rotate(180deg)' } : undefined} />
      </button>
      {open && <StopBody {...props} press={press} padding="0 14px 12px" />}
    </>
  );
}

function AppointmentRow(props) {
  const { service, dayCard, owesCompletion, onOpenStopMenu } = props;
  const name = String(service.customerName || '').trim();
  const customerMissing = !name;
  const skipped = service.status === 'skipped';
  const done = service.status === 'completed';
  const quiet = done || skipped;
  const needsAttention = !skipped && (!service.technicianId || customerMissing);

  const accent = needsAttention
    ? 'var(--waves-ring-alert)'
    : quiet
    ? 'var(--text-tertiary)'
    : serviceColor(service.serviceType).bg;

  const displayName = customerMissing ? 'Unassigned' : name;
  // A finished visit reads quieter than the work still ahead (owner
  // 2026-10-05, idea 6): grey name and a "Done" tag. Badges and buttons
  // (Closeout owed, Audit) keep full strength, and a visit that still owes
  // its closeout stays unfolded.
  const folds = done && !owesCompletion?.(service);
  // Long-press opens the stop menu like More (owner 2026-12-03); a 10 px move, a scroll or a cancelled pointer drops it.
  const longPress = useRef({ timer: null, x: 0, y: 0, triggered: false, onScroll: null });
  const endLongPress = useCallback(() => {
    const press = longPress.current;
    clearTimeout(press.timer);
    press.timer = null;
    if (press.onScroll) window.removeEventListener('scroll', press.onScroll, true);
    press.onScroll = null;
  }, []);
  useEffect(() => endLongPress, [endLongPress]);
  const handlePointerDown = useCallback((event) => {
    const press = longPress.current;
    press.triggered = false;
    if (!onOpenStopMenu) return;
    endLongPress();
    press.x = event.clientX;
    press.y = event.clientY;
    press.onScroll = endLongPress;
    window.addEventListener('scroll', endLongPress, true);
    press.timer = setTimeout(() => {
      endLongPress();
      press.triggered = true;
      onOpenStopMenu(service);
    }, 500);
  }, [onOpenStopMenu, service, endLongPress]);
  const handlePointerMove = useCallback((event) => {
    const press = longPress.current;
    if (press.timer && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) endLongPress();
  }, [endLongPress]);
  const press = {
    // The tap that ends a long-press is not a tap.
    tap: (onTap) => (event) => { if (!longPress.current.triggered) onTap(event); },
    pressProps: {
      onPointerDown: handlePointerDown, onPointerMove: handlePointerMove, onPointerUp: endLongPress,
      onPointerCancel: endLongPress, onPointerLeave: endLongPress, onContextMenu: (e) => e.preventDefault(),
    },
  };
  const factTags = <VisitFactTags service={service} done={done} owesCompletion={owesCompletion} />;
  const badges = <>{visitProgressTag(service, done)}{factTags}</>;

  return (
    <div
      data-place-id={service.id}
      className={'flex items-stretch bg-white border-b border-hairline border-zinc-200' + (dayCard && !folds ? ' phone-day-stop' : '')}
    >
      <span
        aria-hidden
        style={{ width: 4, background: accent, borderRadius: 2, flexShrink: 0 }}
      />
      <div className="flex-1 min-w-0">
        {folds ? (
          <DoneVisitFold {...props} dayCard={false} press={press} displayName={displayName} badges={badges} />
        ) : (
          <StopBody
            {...props} press={press} padding={dayCard ? '10px' : '12px 14px'}
            heading={(
              <VisitHeading service={service} displayName={displayName} quiet={quiet} done={done} compact={dayCard}>
                {badges}
              </VisitHeading>
            )}
            tags={dayCard && factTags}
          />
        )}
      </div>
    </div>
  );
}

// The day's skipped visits, folded to one line under the last stop (owner
// 2026-12-29): off the route, but still there when the customer calls.
function SkippedVisits({ visits, ...props }) {
  const [open, setOpen] = useState(false);
  if (!visits.length) return null;
  return (
    <>
      <div className={'bg-white border-b border-hairline border-zinc-200' + (props.dayCard ? ' phone-day-stop' : '')}>
        <button
          type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
          className="flex items-center w-full border-0 text-left bg-white active:bg-zinc-50 u-focus-ring"
          style={{ minHeight: 48, padding: '6px 14px' }}
        >
          <span className="u-nums font-medium text-ink-secondary" style={{ fontSize: 14 }}>{visits.length} skipped</span>
          <ChevronDown size={18} aria-hidden className="ml-auto shrink-0 text-ink-secondary" style={open ? { transform: 'rotate(180deg)' } : undefined} />
        </button>
      </div>
      {open && visits.map((service) => <AppointmentRow key={service.id} {...props} service={service} />)}
    </>
  );
}

// An empty hour in the day list: tapping it opens New appointment with the
// day and hour filled in.
// `free` names who can take the hour when more than one tech works the day
// (owner 2026-10-05): the list mixes techs, so a booked hour can still read
// Open for someone else.
function OpenHourRow({ hour, onBook, free }) {
  const names = (free || []).map((t) => t.name).filter(Boolean);
  return (
    <div className="bg-[var(--surface-page)] border-b border-hairline border-[var(--border-default)]" style={{ padding: '6px 10px' }}>
      <button
        type="button"
        onClick={onBook}
        className="open-hour-row flex items-center w-full text-left rounded-[10px] border border-dashed border-[var(--border-strong)] bg-[var(--surface-primary)] hover:border-[var(--waves-ocean)] hover:bg-[var(--surface-hover)] active:bg-[var(--surface-active)] u-focus-ring"
        style={{ height: 44, padding: '0 12px', gap: 12 }}
        aria-label={`Book open hour ${formatOpenRow(hour)}`}
        aria-description={names.length ? `Free: ${names.join(', ')}` : undefined}
        title={names.length ? `Free: ${names.join(', ')}` : undefined}
      >
        <span className="u-nums font-bold text-[color:var(--text-primary)]" style={{ fontSize: 14, minWidth: 92 }}>
          {formatOpenRow(hour)}
        </span>
        {free && free.length > 0 && (
          <span className="flex items-center" style={{ gap: 3 }} aria-hidden>
            {free.slice(0, 3).map((t) => (
              <span
                key={t.id}
                className="inline-flex items-center justify-center rounded-md waves-pill-selected font-bold u-nums"
                style={{ minWidth: 28, height: 24, padding: '0 6px', fontSize: 14 }}
              >
                {techInitials(t.name)}
              </span>
            ))}
            {free.length > 3 && <span className="text-ink-tertiary" style={{ fontSize: 14 }}>+{free.length - 3}</span>}
          </span>
        )}
        <span className="text-ink-tertiary" style={{ fontSize: 14 }}>Open</span>
        <span className="open-hour-book ml-auto font-bold text-[color:var(--waves-ocean)]" style={{ fontSize: 14 }}>+ Book</span>
      </button>
    </div>
  );
}

// Appointments in list order with each open hour placed before the first
// visit that starts after it. Windowless visits sort last, after the whole
// hourly timeline, so any hours still pending go in ahead of them. Each row
// keeps the `start` it is placed by: a linked job's is its first one's.
function withOpenHours(sorted, openHours) {
  const rows = [];
  const pending = [...openHours];
  sorted.forEach((svc) => {
    const start = parseHHMM((linkedLeader(svc, sorted) || svc).windowStart);
    while (pending.length && (start == null || pending[0] * 60 < start)) {
      rows.push({ hour: pending.shift() });
    }
    rows.push({ svc, start });
  });
  pending.forEach((hour) => rows.push({ hour }));
  return rows;
}

function MobileDayEntry({ entry, prevName, compactDay, dateStr, visitsById, reminderBusyId, onReminderStatusChange, onEditReminder, onReassignReminder, onEdit, onReschedule, onBlockTime, onEnRoute, onProtocol, onViewAudit, onMessage, onMessageLate, owesCompletion, technicians, canAssign, onOpenStopMenu, onRefresh, onCreateSlot, freeFor, soleFreeTech }) {
  if (entry.type === 'reminder') {
    return (
      <Fragment>
        <DriveLine service={entry.reminder} visitsById={visitsById} prevName={prevName} />
        <RouteReminderRow
          reminder={entry.reminder} mobile busy={reminderBusyId === entry.reminder.id}
          onStatusChange={onReminderStatusChange} onEdit={onEditReminder} onReassign={onReassignReminder}
          technicians={technicians} canAssign={canAssign}
        />
      </Fragment>
    );
  }
  const { svc, hour } = entry.item;
  if (!svc) {
    return (
      <OpenHourRow
        hour={hour}
        free={freeFor(hour)}
        onBook={() => onCreateSlot({ date: dateStr, windowStart: hourToHHMM(hour), windowEnd: hourToHHMM(hour + 1), techId: soleFreeTech(hour) })}
      />
    );
  }
  // A late line texts its own customer, so that card's row does not repeat the button.
  const lateVisit = onMessageLate && isETToday(dateStr) ? lateMessageVisit(svc, visitsById, { requireCustomerId: !canAssign }) : null;
  return (
    <Fragment>
      <DriveLine service={svc} visitsById={visitsById} prevName={prevName} onMessage={lateVisit && (() => onMessageLate(lateVisit, svc))} />
      <AppointmentRow
        dayCard={compactDay}
        compact={compactDay && onOpenStopMenu && compactDayStop(svc, dateStr)}
        service={svc} onEdit={onEdit} onReschedule={onReschedule} onBlockTime={onBlockTime} onEnRoute={onEnRoute} onProtocol={onProtocol}
        onViewAudit={onViewAudit} onMessage={lateVisit === svc ? undefined : onMessage} owesCompletion={owesCompletion}
        technicians={technicians} canAssign={canAssign} onOpenStopMenu={onOpenStopMenu} onRefresh={onRefresh}
      />
    </Fragment>
  );
}

function DaySegment({ dateStr, onlyTechId, compactDay, dayWeather = null, dayPlan, services, reminders, scheduleBlocks, dayDriveMinutes, onReminderStatusChange, onEditReminder, onReassignReminder, reminderBusyId, onEdit, onReschedule, onBlockTime, onEnRoute, onProtocol, onViewAudit, onMessage, onMessageLate, owesCompletion, technicians, canAssign = true, onOpenStopMenu, onRefresh, onCreateSlot, bookingHours }) {
  // One person's day lists their stops and the unassigned ones; an open hour is still judged against every visit.
  const shown = useMemo(() => (services || []).filter((s) => !onlyTechId || onPersonsDay(s, onlyTechId)), [services, onlyTechId]);
  const [sorted, skipped] = useMemo(() => [false, true].map((skip) => sortByWindow(shown.filter((s) => (s.status === 'skipped') === skip))), [shown]);
  const now = useHourClock();
  // Techs marked out for the day can't take a booking; with the whole roster
  // out there is no open hour to offer.
  const working = (technicians || []).filter((t) => !t.outToday && (!onlyTechId || String(t.id) === onlyTechId));
  const allOut = (technicians || []).length > 0 && working.length === 0;
  const workingKey = working.map((t) => t.id).join(',');
  // An hour is open when ANY working tech is free in it (their own visits
  // plus every unassigned one, as the desktop grid judges each column);
  // `freeTechs` names who, so a single free tech is preselected. With no
  // roster, the whole day's visits decide.
  const { openHours, freeTechs } = useMemo(() => {
    if (!onCreateSlot || allOut) return { openHours: [], freeTechs: new Map() };
    const opts = { now, bookingHours, reminders, scheduleBlocks };
    if (!working.length) return { openHours: openHoursForTech(dateStr, services || [], null, opts), freeTechs: new Map() };
    const unassigned = (services || []).filter((s) => !s.technicianId);
    const free = new Map();
    for (const t of working) {
      const own = (services || []).filter((s) => s.technicianId === t.id);
      for (const h of openHoursForTech(dateStr, [...own, ...unassigned], t.id, opts)) {
        if (!free.has(h)) free.set(h, []);
        free.get(h).push(t.id);
      }
    }
    return { openHours: [...free.keys()].sort((a, b) => a - b), freeTechs: free };
    // workingKey stands in for the filtered roster array.
  }, [onCreateSlot, allOut, dateStr, services, reminders, scheduleBlocks, now, bookingHours, workingKey]);
  const rows = useMemo(() => withOpenHours(sorted, openHours), [sorted, openHours]);
  const displayReminders = useMemo(
    () => mergeCallbackBlockReminders(reminders, scheduleBlocks)
      .filter((r) => !onlyTechId || !r.assignedToId || String(r.assignedToId) === onlyTechId),
    [reminders, scheduleBlocks, onlyTechId],
  );
  const displayRows = useMemo(
    () => interleaveMobileRows({ rows, sorted, reminders: displayReminders, dateStr, parseTime: parseHHMM }),
    [rows, sorted, displayReminders, dateStr],
  );
  // The one tech free in that hour, if only one is.
  const soleFreeTech = (hour) => {
    const ids = freeTechs.get(hour);
    return ids && ids.length === 1 ? ids[0] : undefined;
  };
  // Who is free in an hour, shown only when more than one tech works.
  const freeFor = (hour) => (working.length > 1
    ? (freeTechs.get(hour) || []).map((id) => working.find((t) => t.id === id)).filter(Boolean)
    : null);
  const driveLabel = useMemo(() => dayDriveLabel(shown, displayReminders, onlyTechId ? null : dayDriveMinutes), [shown, displayReminders, onlyTechId, dayDriveMinutes]);
  // The desktop summary bar's split (completed / still to run); a cancelled
  // or no-show visit is neither.
  const doneCount = sorted.filter((s) => s.status === 'completed').length;
  const leftCount = sorted.filter((s) => !NOT_OCCUPYING.has(s.status)).length;
  const visitsById = useMemo(() => new Map((services || []).map((s) => [s.id, s])), [services]);
  return (
    <section>
      {/* A technician's route has no strip: each stop says its own rain (owner 2026-12-24). */}
      {dayPlan?.strip !== false && (
        <header className="schedule-status-header sticky top-0 z-10">
          <ScheduleStatusTicker
            weather={dayWeather} plan={dayPlan}
            totals={{ doneCount, leftCount, openHoursCount: openHours.length, driveLabel }}
          />
        </header>
      )}
      {displayRows.length === 0 ? (
        <div
          className="text-ink-tertiary italic"
          style={{ padding: '14px', fontSize: 14 }}
        >
          No appointments
        </div>
      ) : (
        displayRows.map((entry, i) => (
          <MobileDayEntry
            key={entry.type === 'reminder' ? `rem-${entry.reminder.id}` : (entry.item.svc ? entry.item.svc.id : `open-${entry.item.hour}`)}
            entry={entry} prevName={displayRows[i - 1]?.item?.svc?.customerName} compactDay={compactDay} dateStr={dateStr} visitsById={visitsById}
            reminderBusyId={reminderBusyId} onReminderStatusChange={onReminderStatusChange} onEditReminder={onEditReminder} onReassignReminder={onReassignReminder}
            onEdit={onEdit} onReschedule={onReschedule} onBlockTime={onBlockTime} onEnRoute={onEnRoute} onProtocol={onProtocol} onViewAudit={onViewAudit}
            onMessage={onMessage} onMessageLate={onMessageLate} owesCompletion={owesCompletion} technicians={technicians}
            canAssign={canAssign} onOpenStopMenu={onOpenStopMenu} onRefresh={onRefresh}
            onCreateSlot={onCreateSlot} freeFor={freeFor} soleFreeTech={soleFreeTech}
          />
        ))
      )}
      <SkippedVisits
        visits={skipped} dayCard={compactDay} onEdit={onEdit} onProtocol={onProtocol} onViewAudit={onViewAudit} onMessage={onMessage}
        owesCompletion={owesCompletion} technicians={technicians} canAssign={canAssign} onOpenStopMenu={onOpenStopMenu} onRefresh={onRefresh} />
    </section>
  );
}

export default function MobileDispatchList({ date, outlet, place, dayReady = true, held = false, offlineSnapshotAt, onReschedule, onBlockTime, onCreateSlot, ...day }) {
  // A held list draws the same rows and buttons, locked.
  const shown = (dayReady && !offlineSnapshotAt) || held;
  // On the saved copy nothing can be booked, held or given to someone else, and it does not know the day's blocks.
  const booking = offlineSnapshotAt ? { technicians: [] } : { onBlockTime, onCreateSlot };
  usePhoneListPosition(outlet, 'schedule', place, shown, { date });
  return (
    <HoldUntilFresh held={held}><div className={cn(!day.compactDay && 'bg-white', '[&_button]:appearance-none')} data-compact-day={day.compactDay}>
      <DaySegment {...day} {...booking} dateStr={date} onReschedule={shown ? onReschedule : undefined} />
    </div></HoldUntilFresh>
  );
}
