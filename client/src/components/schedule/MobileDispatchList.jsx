// admin-ui-standard: v1
// Mobile-only scrollable list view for Dispatch.
//
// Replaces the mobile time-grid calendar. Two modes:
//   mode="day"   → single section, today's appointments.
//                  Services come from the parent (already fetched by the
//                  Dispatch page from /admin/schedule?date=).
//   mode="week"  → 7 segments starting Monday of the week `date` falls in.
//                  Fetches /admin/schedule/week?start=<ET-monday>.
//
// ET-anchored: "today," week anchoring, and section headers all compute
// against America/New_York — the business is in SW Florida. No UTC.

import { rangeTotals } from './scheduleTotals';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, MoreHorizontal } from 'lucide-react';
import { usePhoneListPosition, PhoneListPreview } from '../../hooks/usePhoneListReturn';
import { canMarkEnRoute, canRescheduleVisit, compactDayStop } from './visitActions';
import { Badge, buttonStyles } from '../ui';
import { serviceColor } from '../../lib/service-colors';
import { TIMEZONE, etDateString, etParts, isETToday, addETDays } from '../../lib/timezone';
import InlineTechPicker from './InlineTechPicker';
import DispatchReadinessStrip from './DispatchReadinessStrip';
import { ScheduleAccessLine } from './ScheduleAccess';
import VisitNotes from './VisitNotes';
import { openHoursForTech, hourToHHMM, useHourClock, NOT_OCCUPYING } from './openHours';
import { formatTimeWindow } from './timeWindow';
import { paidReportNotSent } from './visitInvoice';
import { stopDirectionsHref } from '../../lib/directionsHref';
import { interleaveMobileRows, mergeCallbackBlockReminders } from './inlineReminders';
import { RouteReminderRow } from './InlineReminderCard';
import { customerMessageHref } from './customerMessageHref';
import './phoneSchedule.css';
import ScheduleStatusTicker from './ScheduleStatusTicker';
import './phoneSchedule.css';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function adminFetch(path) {
  return fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}` },
  }).then(async (r) => {
    if (!r.ok) throw new Error(await r.text().catch(() => `${r.status}`));
    return r.json();
  });
}

function serviceDisplayName(service) {
  return service?.serviceTypeDisplay || service?.serviceType || '';
}

// Monday of the ET week that contains `dateStr` ('YYYY-MM-DD'). Returned
// as the same 'YYYY-MM-DD' shape so it can go straight into the API call.
function mondayOfETWeek(dateStr) {
  const d = new Date(dateStr + 'T12:00:00Z');
  const { dayOfWeek } = etParts(d);
  const offset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek; // Sun → back 6, else back to Mon
  return etDateString(addETDays(d, offset));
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
export function formatWindow(svc) {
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

// Full lexicographic key (start, displayOrder, original index): a total
// order, so another tech's equal-time row sitting between two of one tech's
// stops can't shield that pair from being put in displayOrder.
export function sortByWindow(services) {
  const eff = effectiveStarts(services);
  return services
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
    .map((x) => x.s);
}

// The drive into a stop, drawn as a thin line above its card (owner
// 2026-10-05): "59 min drive from <previous stop>". The server stamps each
// leg on one card only (driveInShown) and names the stop it comes from, so
// the line stays right when techs' stops interleave. Red when the tech would
// land past the customer's 2-hour arrival window (driveLateMin), named in
// clock time (owner 2026-11-01, option A): "23 min drive from <previous
// stop> · 2h 36m past the 4–6 PM window". Absent fields (week view, older payload)
// and a leg without coordinates render nothing, never "0 min".
// Visits that can no longer run late: on the way, being worked, or done.
const ON_THE_WAY = new Set(['en_route', 'on_site', 'in_progress', 'completed']);

// "15 min" under an hour, else "2h 36m" (the day total's style).
function lateLabel(min) {
  const total = Math.round(min);
  if (total < 60) return `${total} min`;
  const h = Math.floor(total / 60);
  return total % 60 ? `${h}h ${total % 60}m` : `${h}h`;
}

function DriveLine({ service, statusById }) {
  if (!service.driveInShown || !Number.isFinite(service.driveFromPrevMin)) return null;
  // The server names the unreached visits that make the stop late
  // (driveLateServiceIds; a completed first card can sit on a stop still
  // at risk). Marking them en route changes their status before the next
  // refresh, so the red drops once every one of them is on the way.
  const atRisk = Array.isArray(service.driveLateServiceIds) && service.driveLateServiceIds.length
    ? service.driveLateServiceIds : [service.id];
  const late = Number.isFinite(service.driveLateMin) && service.driveLateMin > 0
    && atRisk.some((id) => !ON_THE_WAY.has(statusById?.get(id) ?? service.status));
  // A finished visit's drive is history (owner 2026-10-05, idea 6) — unless
  // a later visit at the same stop is still at risk.
  if (service.status === 'completed' && !late) return null;
  const from = service.drivePrevName ? ` from ${service.drivePrevName}` : '';
  // The window the stop misses, as the server measured it (a split visit's
  // later member or a visit group's shared range, not always this card's).
  const missed = service.driveLateWindowStart && service.driveLateWindowEnd
    ? `the ${formatWindow({ windowStart: service.driveLateWindowStart, windowEnd: service.driveLateWindowEnd })} window`
    : 'the arrival window';
  return (
    <div
      data-drive-line="true"
      data-drive-late={late ? 'true' : undefined}
      className={
        'phone-drive-line flex items-center justify-center text-center text-14 u-nums font-medium ' +
        (late ? 'bg-alert-bg text-alert-fg' : 'text-ink-secondary')
      }
    >
      <span className="min-w-0">
        {service.driveFromPrevMin} min drive{from}
        {late && ` · ${lateLabel(service.driveLateMin)} past ${missed}`}
      </span>
    </div>
  );
}

// Week-list section header for each day: Today / Tomorrow / else weekday +
// month-day. The day list has the date strip above it and shows none.
function headerLabel(dateStr) {
  if (isETToday(dateStr)) return 'Today';
  const tomorrow = etDateString(addETDays(new Date(), 1));
  if (dateStr === tomorrow) return 'Tomorrow';
  const d = new Date(dateStr + 'T12:00:00Z');
  return d.toLocaleDateString('en-US', {
    timeZone: TIMEZONE,
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  });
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
      title="Message customer"
      aria-label={label ? `Message ${label}` : 'Message customer'}
    >
      <ButtonLabel>Message</ButtonLabel>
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

function MoreStopButton({ compact, service, onOpenStopMenu, className, height }) {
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
      style={compact ? { height } : { height, width: 44, flex: '0 0 44px' }}
      aria-haspopup="dialog"
      aria-label={name ? `More actions for ${name}` : 'More actions'}
    >
      <MoreHorizontal size={20} strokeWidth={2} aria-hidden />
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
  const label = compact ? [serviceDisplayName(service), service.technicianName].filter(Boolean).join(' · ') : serviceDisplayName(service);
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
      {/* The day card's tags share the rain line, so the time keeps its corner (owner 2026-12-21). */}
      {tags ? <span className="phone-visit-facts">{rainLine}<span className="phone-visit-tags">{tags}</span></span> : rainLine}
    </>
  );
}

function VisitHeading({ service, displayName, done, compact, inlineVisit, children }) {
  const time = compact && !inlineVisit && <span className="phone-visit-time u-nums">{formatWindow(service)}</span>;
  const progress = time && visitProgressTag(service, done);
  return (
    <>
      {progress && <span className="flex items-center gap-2">{progress}{time}</span>}
      {inlineVisit && (
        <span className="phone-next-time u-nums">
          <span>Next visit</span>
          <span>{formatWindow(service)}</span>
        </span>
      )}
      <span className="flex items-baseline gap-2 flex-wrap">
        <span className={'phone-visit-name font-bold text-16 ' + (done ? 'text-ink-tertiary' : 'text-zinc-900')}>
          {displayName}
        </span>
        {!progress && time}
        {!compact && children}
      </span>
    </>
  );
}

function VisitDetails({ service, compact, inlineVisit, tags }) {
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
      <VisitNotes rows={inlineVisit?.notes} />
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

function ReviewVisitButton({ service, inlineVisit, compact, onEdit, className, btnStyle }) {
  if (!inlineVisit) return null;
  return (
    <button
      type="button"
      className={compact ? `${className} phone-review-btn` : className}
      style={btnStyle}
      onClick={(e) => { e.stopPropagation(); onEdit(service); }}
    >
      <ButtonLabel>Review visit</ButtonLabel>
    </button>
  );
}

const STOP_ACTION_BTN_CLASS = buttonStyles({
  variant: 'primary', density: 'comfortable', className: 'stop-action-btn flex-col shrink-0 min-h-12',
});

function stopActionFlags({ service, inlineVisit, compact, onReschedule, onEnRoute, onProtocol, onViewAudit, onMessage, technicians, canAssign, onOpenStopMenu }) {
  const flags = {
    showNavigate: Boolean(service.address),
    showEnRoute: Boolean(onEnRoute) && canMarkEnRoute(service) && (!compact || isETToday(service.scheduledDate)),
    showReview: Boolean(inlineVisit),
    showMessage: Boolean(onMessage && customerMessageHref(service, { requireCustomerId: !canAssign })),
    showMove: Boolean(canAssign && onReschedule && canRescheduleVisit(service)),
    showAudit: service.status === 'completed' && Boolean(onViewAudit) && Boolean(service.customerId || service.customer_id),
    showProtocol: !compact && Boolean(onProtocol),
    // Only admins with a technician list can reassign stops (P1-10: prevents
    // Tech #2 from seeing a primary Tech picker that 403s on select).
    canAssignTechnician: Boolean(!compact && canAssign && technicians?.length),
    showMore: Boolean(onOpenStopMenu),
  };
  return { ...flags, hasActions: Object.values(flags).some(Boolean) };
}

function StopActionSlider(props) {
  const { service, inlineVisit, compact, onEdit, onReschedule, onEnRoute, onProtocol, onViewAudit, onMessage, technicians, canAssign, onOpenStopMenu, onRefresh } = props;
  const { showEnRoute, showAudit, showProtocol, canAssignTechnician, hasActions } = stopActionFlags(props);
  if (!hasActions) return null;
  const btnStyle = compact ? { height: 48 } : { height: 56, gap: 2, flex: '0 0 120px', width: 120, paddingInline: 14 };
  return (
    <div className={compact ? 'phone-stop-actions u-mobile-slider' : 'u-mobile-slider flex items-stretch gap-2 md:flex-wrap'} style={{ marginTop: 10 }}>
      <MapStopButton compact={compact} service={service} className={STOP_ACTION_BTN_CLASS} style={btnStyle} />
      <EnRouteStopButton
        service={service} compact={compact} showEnRoute={showEnRoute}
        onEnRoute={onEnRoute} className={STOP_ACTION_BTN_CLASS} btnStyle={btnStyle}
      />
      <ReviewVisitButton
        service={service} inlineVisit={inlineVisit} compact={compact}
        onEdit={onEdit} className={STOP_ACTION_BTN_CLASS} btnStyle={btnStyle}
      />
      <MessageStopButton
        compact={compact} service={service} onMessage={onMessage} requireCustomerId={!canAssign}
        className={STOP_ACTION_BTN_CLASS} style={btnStyle}
      />
      <MoveStopButton
        compact={compact} service={service} canAssign={canAssign} onReschedule={onReschedule}
        className={STOP_ACTION_BTN_CLASS} style={btnStyle}
      />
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
      {showProtocol && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            e.currentTarget.focus({ preventScroll: true });
            onProtocol(service);
          }}
          className={STOP_ACTION_BTN_CLASS}
          style={btnStyle}
          title="Protocol"
          aria-label="Protocol"
        >
          <ButtonLabel>Protocol</ButtonLabel>
        </button>
      )}
      {canAssignTechnician && (
        <StopTechButton service={service} technicians={technicians} onRefresh={onRefresh}
          primaryBtnClass={STOP_ACTION_BTN_CLASS} btnStyle={btnStyle} />
      )}
      <MoreStopButton
        compact={compact} service={service} onOpenStopMenu={onOpenStopMenu}
        className={STOP_ACTION_BTN_CLASS} height={btnStyle.height}
      />
    </div>
  );
}

function prepaidBadgeTitle(service, open) {
  if (service.prepaidSeriesContext?.totalCoveredVisits > 1) {
    return `Visit ${service.prepaidSeriesContext.visitNumber || '?'} of ${service.prepaidSeriesContext.totalVisitsInSeries} on a prepaid plan`;
  }
  return open ? 'Prepaid — visit still open' : 'Prepaid';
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
  const prepaidVal = service.prepaidAmount ?? service.checkoutPrepaidCredit;
  const hasPrepaid = prepaidVal != null && Number(prepaidVal) > 0;
  return (
    <>
      {service.tier && <Badge tone="neutral">{service.tier}</Badge>}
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
  const { service, inlineVisit, dayCard, onEdit, onProtocol } = props;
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
        <VisitDetails service={service} compact={dayCard} inlineVisit={inlineVisit} tags={tags} />
      </button>
      <DispatchReadinessStrip readiness={service.readiness} onOpen={onProtocol ? () => onProtocol(service) : null} className="mt-2" />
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
  const { service, inlineVisit, dayCard, owesCompletion, onOpenStopMenu } = props;
  const name = String(service.customerName || '').trim();
  const customerMissing = !name;
  const needsAttention =
    service.status === 'skipped' || !service.technicianId || customerMissing;

  const accent = needsAttention
    ? 'var(--waves-ring-alert)'
    : service.status === 'completed'
    ? 'var(--text-tertiary)'
    : serviceColor(service.serviceType).bg;

  const displayName = customerMissing ? 'Unassigned' : name;
  // A finished visit reads quieter than the work still ahead (owner
  // 2026-10-05, idea 6): grey name and a "Done" tag. Badges and buttons
  // (Closeout owed, Audit) keep full strength, and a visit that still owes
  // its closeout stays unfolded.
  const done = service.status === 'completed';
  const folds = done && !owesCompletion?.(service);
  // Long-press opens the stop menu like ⋯ (owner 2026-12-03); a 10 px move, a scroll or a cancelled pointer drops it.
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
      data-next-visit={inlineVisit?.stop.id} data-place-id={service.id} data-place-name={displayName} data-place-detail={formatWindow(service)}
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
              <VisitHeading service={service} displayName={displayName} done={done} compact={dayCard} inlineVisit={inlineVisit}>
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
// hourly timeline, so any hours still pending go in ahead of them.
function withOpenHours(sorted, openHours) {
  const rows = [];
  const pending = [...openHours];
  sorted.forEach((svc) => {
    const start = parseHHMM(svc.windowStart);
    while (pending.length && (start == null || pending[0] * 60 < start)) {
      rows.push({ hour: pending.shift() });
    }
    rows.push({ svc });
  });
  pending.forEach((hour) => rows.push({ hour }));
  return rows;
}

function MobileDayEntry({ entry, inlineVisit, compactDay, dateStr, statusById, reminderBusyId, onReminderStatusChange, onEditReminder, onReassignReminder, onEdit, onReschedule, onEnRoute, onProtocol, onViewAudit, onMessage, owesCompletion, technicians, canAssign, onOpenStopMenu, onRefresh, onCreateSlot, freeFor, soleFreeTech }) {
  if (entry.type === 'reminder') {
    return (
      <Fragment>
        <DriveLine service={entry.reminder} statusById={statusById} />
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
  return (
    <Fragment>
      <DriveLine service={svc} statusById={statusById} />
      <AppointmentRow
        inlineVisit={inlineVisit?.stop === svc ? inlineVisit : null}
        dayCard={compactDay}
        compact={compactDay && onOpenStopMenu && compactDayStop(svc, dateStr)}
        service={svc} onEdit={onEdit} onReschedule={onReschedule} onEnRoute={onEnRoute} onProtocol={onProtocol}
        onViewAudit={onViewAudit} onMessage={onMessage} owesCompletion={owesCompletion}
        technicians={technicians} canAssign={canAssign} onOpenStopMenu={onOpenStopMenu} onRefresh={onRefresh}
      />
    </Fragment>
  );
}

const DAY_HEADER_STYLE = { padding: '8px 14px', minHeight: 44, fontSize: 14, gap: 8 };

function DayTotals({ doneCount, leftCount, openHours, driveLabel }) {
  const openLabel = openHours.length ? `${openHours.length} open ${openHours.length === 1 ? 'hr' : 'hrs'}` : '';
  const travel = driveLabel && `${driveLabel} driving`;
  return (
    <span className="ml-auto text-right">
      {doneCount} done · {leftCount} left
      {openLabel && ` · ${openLabel}`}
      {travel && ` · ${travel}`}
    </span>
  );
}

function DaySegmentHeader({ weekDay, dateStr, rainChance, inlineVisit, dayWeather, dayPlan, doneCount, leftCount, openHours, driveLabel }) {
  if (!weekDay) {
    return (
      <header data-route-totals={Boolean(inlineVisit)} className="schedule-status-header sticky top-0 z-10">
        <ScheduleStatusTicker
          weather={dayWeather} plan={dayPlan}
          totals={{ inlineVisit: Boolean(inlineVisit), doneCount, leftCount, openHoursCount: openHours.length, driveLabel }}
        />
      </header>
    );
  }
  return (
    <header data-route-totals={false}
      className="sticky top-0 z-10 bg-white border-b border-hairline border-zinc-200 flex flex-wrap items-center justify-between u-nums font-bold text-[color:var(--text-primary)]"
      style={DAY_HEADER_STYLE}
    >
      {/* A week section names its day and carries that day's rain chance
          (the week feed stamps no per-stop figure); the day list's date
          strip and status ticker already say both. Rain shows on every day
          with a forecast, like the stops (owner 2026-11-02), alert-red
          from 50%. */}
      <span className="flex items-center min-w-0" style={{ gap: 8 }}>
        <span>{headerLabel(dateStr)}</span>
        {rainChance != null && (
          <span className={rainChance >= 50 ? 'text-alert-fg' : undefined} title={`${rainChance}% chance of rain`}>
            {rainChance}% rain
          </span>
        )}
      </span>
      <DayTotals doneCount={doneCount} leftCount={leftCount}
        openHours={openHours} driveLabel={driveLabel} />
    </header>
  );
}

function DaySegment({ dateStr, inlineVisit, compactDay, dayWeather = null, dayPlan, services, reminders, scheduleBlocks, dayDriveMinutes, onReminderStatusChange, onEditReminder, onReassignReminder, reminderBusyId, weekDay, rainChance, onEdit, onReschedule, onEnRoute, onProtocol, onViewAudit, onMessage, owesCompletion, technicians, canAssign = true, onOpenStopMenu, onRefresh, onCreateSlot, outTechIds, bookingHours }) {
  const sorted = useMemo(() => sortByWindow(services || []), [services]);
  const now = useHourClock();
  // Techs marked out for the day can't take a booking; with the whole roster
  // out there is no open hour to offer. A week segment names its own day's
  // absences (outTechIds); the day list's roster carries outToday.
  const working = (technicians || []).filter((t) => (outTechIds ? !outTechIds.includes(t.id) : !t.outToday));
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
    () => mergeCallbackBlockReminders(reminders, scheduleBlocks),
    [reminders, scheduleBlocks],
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
  const driveLabel = useMemo(() => dayDriveLabel(services || [], reminders || [], dayDriveMinutes), [services, reminders, dayDriveMinutes]);
  // The desktop summary bar's split (completed / still to run); a cancelled,
  // skipped or no-show visit is neither.
  const doneCount = sorted.filter((s) => s.status === 'completed').length;
  const leftCount = sorted.filter((s) => !NOT_OCCUPYING.has(s.status)).length;
  const statusById = useMemo(() => new Map((services || []).map((s) => [s.id, s.status])), [services]);
  return (
    <section>
      <DaySegmentHeader
        weekDay={weekDay} dateStr={dateStr} rainChance={rainChance} inlineVisit={inlineVisit} dayWeather={dayWeather} dayPlan={dayPlan}
        doneCount={doneCount} leftCount={leftCount} openHours={openHours} driveLabel={driveLabel}
      />
      {displayRows.length === 0 ? (
        <div
          className="text-ink-tertiary italic"
          style={{ padding: '14px', fontSize: 14 }}
        >
          No appointments
        </div>
      ) : (
        displayRows.map((entry) => (
          <MobileDayEntry
            key={entry.type === 'reminder' ? `rem-${entry.reminder.id}` : (entry.item.svc ? entry.item.svc.id : `open-${entry.item.hour}`)}
            entry={entry} inlineVisit={inlineVisit} compactDay={compactDay} dateStr={dateStr} statusById={statusById}
            reminderBusyId={reminderBusyId} onReminderStatusChange={onReminderStatusChange} onEditReminder={onEditReminder} onReassignReminder={onReassignReminder}
            onEdit={onEdit} onReschedule={onReschedule} onEnRoute={onEnRoute} onProtocol={onProtocol} onViewAudit={onViewAudit}
            onMessage={onMessage} owesCompletion={owesCompletion} technicians={technicians}
            canAssign={canAssign} onOpenStopMenu={onOpenStopMenu} onRefresh={onRefresh}
            onCreateSlot={onCreateSlot} freeFor={freeFor} soleFreeTech={soleFreeTech}
          />
        ))
      )}
    </section>
  );
}

// The phone week's rows, and the totals of the week they belong to.
function useWeekList({ mode, date, refreshKey, onStatsChange }) {
  const [weekData, setWeekData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const weekStart = useMemo(() => mode === 'week' ? mondayOfETWeek(date) : null, [mode, date]);

  useEffect(() => {
    if (mode !== 'week') return undefined;
    // A superseded request (the user moved on to another week) must not
    // land late and replace the newer week's rows.
    let current = true;
    setLoading(true);
    setError(null);
    adminFetch(`/admin/schedule/week?start=${weekStart}`)
      .then((j) => {
        if (!current) return;
        setWeekData(j);
        setLoading(false);
      })
      .catch((e) => {
        if (!current) return;
        setError(e.message || 'Failed to load week');
        setLoading(false);
      });
    return () => { current = false; };
    // refreshKey bumps when a parent mutation (e.g. a rain-out that moves a
    // stop to another day) invalidates the cached week list.
  }, [mode, weekStart, refreshKey]);

  const weekReady = !loading && !error && weekData?.startDate === weekStart;
  useEffect(() => {
    if (!weekReady) return;
    const days = weekData.days || [];
    onStatsChange?.(rangeTotals({ startDate: weekStart, dayCount: days.length, services: days.flatMap((d) => d.services || []) }));
  }, [weekReady, weekData, weekStart, onStatsChange]);
  return { weekData, setWeekData, weekReady, error };
}

export default function MobileDispatchList({ mode, inlineVisit, compactDay, dayWeather = null, dayPlan, date, outlet, place, dayReady = true, offlineSnapshotAt, services, reminders, scheduleBlocks, dayDriveMinutes, onReminderStatusChange, onEditReminder, onReassignReminder, reminderBusyId, refreshKey, onEdit, onReschedule, onEnRoute, onProtocol, onViewAudit, onMessage, owesCompletion, technicians, canAssign = true, onOpenStopMenu, onRefresh, onCreateSlot, bookingHours, onStatsChange }) {
  const { weekData, setWeekData, weekReady, error } = useWeekList({ mode, date, refreshKey, onStatsChange });

  const listReady = mode === 'day' ? dayReady && !offlineSnapshotAt : weekReady;
  const move = listReady ? onReschedule : undefined;
  usePhoneListPosition(outlet, 'schedule', place, listReady, { date, viewMode: mode });

  const handleEnRoute = useCallback(async (service) => {
    const succeeded = await onEnRoute?.(service);
    if (mode !== 'week' || succeeded === false) return;
    setWeekData((previous) => {
      if (!previous) return previous;
      return {
        ...previous,
        days: (previous.days || []).map((day) => ({
          ...day,
          services: (day.services || []).map((item) =>
            item.id === service.id ? { ...item, status: 'en_route' } : item,
          ),
        })),
      };
    });
  }, [mode, onEnRoute]);
  const enRoute = onEnRoute ? handleEnRoute : undefined;

  if (mode === 'day') {
    return (
      <div className="bg-white [&_button]:appearance-none" data-compact-day={compactDay}>
        <DaySegment
          inlineVisit={inlineVisit} compactDay={compactDay} dayWeather={dayWeather} dayPlan={dayPlan} dateStr={date} services={services} reminders={reminders} scheduleBlocks={scheduleBlocks} dayDriveMinutes={dayDriveMinutes}
          onReminderStatusChange={onReminderStatusChange} onEditReminder={onEditReminder} onReassignReminder={onReassignReminder} reminderBusyId={reminderBusyId} onEdit={onEdit} onReschedule={move}
          onEnRoute={enRoute}
          onProtocol={onProtocol}
          onViewAudit={onViewAudit}
          onMessage={onMessage}
          owesCompletion={owesCompletion}
          technicians={technicians}
          canAssign={canAssign}
          onOpenStopMenu={onOpenStopMenu}
          onRefresh={onRefresh}
          onCreateSlot={onCreateSlot}
          bookingHours={bookingHours}
        />
      </div>
    );
  }

  if (error) {
    return <div className="py-10 text-center text-14 text-alert-fg">{error}</div>;
  }
  if (!weekData) {
    return <PhoneListPreview place={place}>
      <div className="py-10 text-center text-14 text-ink-secondary">Loading week</div>
    </PhoneListPreview>;
  }

  const days = weekData.days || [];
  return (
    <div className="bg-white [&_button]:appearance-none">
      {days.map((d) => (
        <DaySegment
          key={d.date}
          dateStr={d.date}
          weekDay
          rainChance={typeof d.rainChance === 'number' ? d.rainChance : null}
          services={d.services || []} reminders={d.calendarReminders || []} scheduleBlocks={d.scheduleBlocks || []} dayDriveMinutes={d.dayDriveMinutes ?? null}
          onReminderStatusChange={onReminderStatusChange} onEditReminder={onEditReminder} onReassignReminder={onReassignReminder} reminderBusyId={reminderBusyId} onEdit={onEdit} onReschedule={move}
          onEnRoute={enRoute}
          onProtocol={onProtocol}
          onViewAudit={onViewAudit}
          onMessage={onMessage}
          owesCompletion={owesCompletion}
          technicians={technicians}
          canAssign={canAssign}
          onOpenStopMenu={onOpenStopMenu}
          onRefresh={onRefresh}
          // A week still loading shows the previous week's rows: no booking from them.
          onCreateSlot={listReady ? onCreateSlot : undefined}
          outTechIds={d.outTechIds || []}
          bookingHours={weekData.bookingHours}
        />
      ))}
    </div>
  );
}
