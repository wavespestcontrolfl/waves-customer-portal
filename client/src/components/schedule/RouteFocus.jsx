// admin-ui-standard: v1
import { useEffect, useRef, useState } from 'react';
import { Button, buttonStyles } from '../ui';
import { CalendarDays, Check, ChevronRight, ClipboardCheck, MessageCircle, MoreHorizontal, Navigation } from 'lucide-react';
import { formatETDateOnly, formatETTime, isETToday } from '../../lib/timezone';
import { formatWindow, RainCloud, sortByWindow, VisitFactTags } from './MobileDispatchList';
import { onSiteTimeOf } from '../../lib/on-site-time';
import { accessLinesOf } from '../../lib/schedule-access';
import { stopDirectionsHref } from '../../lib/directionsHref';
import { groupServicesIntoStops } from '../../pages/tech/routeStops';
import { shortAddress } from '../../pages/tech/visitBrief';
import StopBrief from './StopBrief';
import DriveLine, { lateMessageVisit } from './DriveLine';
import StockOrderRow from './StockOrderRow';
import { ScheduleAccessLine } from './ScheduleAccess';
import TechServicePhotosModal from '../tech/TechServicePhotosModal';
import VisitNotes, { visitNoteRows } from './VisitNotes';
import { customerMessageHref } from './customerMessageHref';
import { canMarkEnRoute } from './visitActions';
import { NOT_OCCUPYING } from './openHours';
import { HoldUntilFresh } from '../../hooks/usePhoneListReturn';
import './RouteFocus.css';

const KNOWN_ROLES = new Set(['admin', 'technician']);
const ACTIVE_STATUSES = new Set(['on_site', 'en_route']);
const MAX_SEGMENTS = 16;
const normStatus = (svc) => String(svc?.status || '').toLowerCase();

function isSafeTodayFeed({ viewMode, activeTab, date, dataDate, loading, error, offlineSnapshotAt, verifiedRole }) {
  if (viewMode !== 'day' || activeTab !== 'board') return false;
  if (loading || error || offlineSnapshotAt || !KNOWN_ROLES.has(verifiedRole)) return false;
  return Boolean(date) && dataDate === date && isETToday(date);
}

function isUnambiguousSingleTech(sorted, remaining) {
  if (remaining.some((s) => !String(s?.technicianId ?? '').trim())) return false;
  const techIds = new Set();
  for (const s of sorted) {
    const st = normStatus(s);
    if (st !== 'completed' && (!st || NOT_OCCUPYING.has(st))) continue;
    const tid = String(s?.technicianId ?? '').trim();
    if (tid) techIds.add(tid);
  }
  return techIds.size === 1;
}

// When a visit got its current status. One just tapped may not have its time yet, so no time counts as now.
const activeSince = (s) => Date.parse(normStatus(s) === 'en_route' ? s.enRouteAt : onSiteTimeOf(s)) || Infinity;

// Where a tech is: the active stop tapped last, or the first one still to do. `b` comes later in the day than `a`.
function currentStop(a, b) {
  if (!a || !ACTIVE_STATUSES.has(normStatus(b))) return a || b;
  return !ACTIVE_STATUSES.has(normStatus(a)) || activeSince(b) >= activeSince(a) ? b : a;
}

// One row per technician on a mixed phone day, the unassigned stops last.
function teamRows(sorted) {
  const rows = new Map();
  for (const s of sorted) {
    const st = normStatus(s);
    if (st !== 'completed' && (!st || NOT_OCCUPYING.has(st))) continue;
    const id = String(s.technicianId ?? '').trim();
    if (!rows.has(id)) rows.set(id, { id, name: (id && s.technicianName) || (id ? 'Technician' : 'No technician'), done: 0, total: 0, stop: null });
    const row = rows.get(id);
    row.total += 1;
    if (st === 'completed') row.done += 1;
    else row.stop = currentStop(row.stop, s);
  }
  return [...rows.values()].sort((a, b) => Number(!a.id) - Number(!b.id));
}

// The visits at the featured door that are still open, the tapped one first.
function membersOf(stop, services) {
  const group = groupServicesIntoStops(services).find((g) => g.services.includes(stop));
  const live = (group?.services || []).filter((s) => s !== stop && !NOT_OCCUPYING.has(normStatus(s)));
  return { members: [stop, ...live], stopKey: group?.key || String(stop.id) };
}

export function selectRouteFocus(params) {
  if (!isSafeTodayFeed(params)) return null;
  const sorted = sortByWindow(Array.isArray(params.services) ? params.services : []);
  const doneCount = sorted.filter((s) => normStatus(s) === 'completed').length;
  const remaining = sorted.filter((s) => Boolean(normStatus(s)) && !NOT_OCCUPYING.has(normStatus(s)));
  if (!remaining.length) return null;
  const counts = { doneCount, totalCount: doneCount + remaining.length, leftCount: remaining.length };
  const activeStops = remaining.filter((s) => ACTIVE_STATUSES.has(normStatus(s)));
  const oneTech = isUnambiguousSingleTech(sorted, remaining);
  if (params.isMobile && !oneTech) {
    const team = teamRows(sorted);
    if (team.length > 1) return { kind: 'team', team, activeCount: activeStops.length, ...counts };
  }
  // A tech who drove on before closing the last stop is at the one tapped last; the others stay under Needs attention.
  if (activeStops.length === 1 || (params.isMobile && oneTech && activeStops.length)) {
    const stop = activeStops.reduce(currentStop);
    const at = membersOf(stop, sorted);
    return { kind: 'active', stop, ...at, unclosed: activeStops.filter((s) => !at.members.includes(s)), ...counts };
  }
  if (activeStops.length > 1) {
    const onSiteCount = activeStops.filter((s) => normStatus(s) === 'on_site').length;
    return { kind: 'multi_active', stops: activeStops, onSiteCount, enRouteCount: activeStops.length - onSiteCount, ...counts };
  }
  if (!oneTech) return null;
  return { kind: 'next', stop: remaining[0], ...membersOf(remaining[0], sorted), ...counts };
}

function stopStatusMeta(kind, stop) {
  const time = formatWindow(stop);
  const win = time === '—' ? '' : time;
  if (kind === 'next') return { dot: 'route-focus-dot--next', label: win ? `Next visit · ${win}` : 'Next visit' };
  if (normStatus(stop) === 'en_route') return { dot: 'route-focus-dot--en-route', label: win ? `En route · ${win}` : 'En route' };
  const start = onSiteTimeOf(stop);
  const detail = start && Number.isFinite(Date.parse(start)) ? 'since ' + formatETTime(start) : win;
  return { dot: '', label: detail ? `On site · ${detail}` : 'On site' };
}

function stopCity(stop) {
  const direct = String(stop?.premise?.city || stop?.city || '').trim();
  if (direct) return direct;
  const parts = String(stop?.address || '').split(',').map((p) => p.trim()).filter(Boolean);
  return parts.length >= 2 && !/^[A-Z]{2}\s+\d{5}/.test(parts[1]) ? parts[1] : '';
}

function FocusFrame({ label, doneCount, totalCount, leftCount, activeCount, routeContext, children }) {
  const segCount = Math.min(totalCount, MAX_SEGMENTS);
  const doneSegs = totalCount <= MAX_SEGMENTS ? doneCount : Math.round((doneCount / totalCount) * segCount);
  const activeSegs = activeCount > 0 && doneSegs < segCount ? Math.min(activeCount, segCount - doneSegs) : 0;
  return (
    <section className="route-focus" data-testid="route-focus" aria-label={label}>
      <svg className="route-focus-art" viewBox="0 0 420 240" preserveAspectRatio="xMaxYMax slice" aria-hidden="true">
        <defs>
          <pattern id="rf-halftone" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.15" fill="#04395e" fillOpacity="0.34" /></pattern>
          <clipPath id="rf-dot-clip"><path d="M185 240 C248 214, 308 158, 355 96 C380 63, 402 46, 420 40 L420 240 Z" /></clipPath>
        </defs>
        <path d="M0 218 C110 210, 212 162, 294 94 C342 54, 384 30, 420 22 L420 240 L0 240 Z" fill="#0969a3" fillOpacity="0.46" />
        <path d="M98 240 C190 212, 276 154, 344 82 C372 52, 398 38, 420 32 L420 240 Z" fill="#0d88cf" fillOpacity="0.48" />
        <path d="M214 240 C276 218, 336 178, 384 128 C399 112, 411 102, 420 96 L420 240 Z" fill="#22a7e8" fillOpacity="0.44" />
        <rect x="180" y="34" width="240" height="206" fill="url(#rf-halftone)" clipPath="url(#rf-dot-clip)" />
      </svg>
      <div className="route-focus-inner">
        <div className="route-focus-progress u-nums">
          <span><strong>{doneCount} of {totalCount} done</strong>{routeContext}</span><span>{leftCount} left</span>
        </div>
        <div className="route-focus-meter" role="progressbar" aria-valuemin={0} aria-valuemax={totalCount} aria-valuenow={doneCount} aria-label={`${doneCount} of ${totalCount} stops done`}>
          {Array.from({ length: segCount }, (_, i) => (
            <span key={i} className={`route-focus-seg ${i < doneSegs ? 'route-focus-seg--done' : i < doneSegs + activeSegs ? 'route-focus-seg--active' : ''}`} />
          ))}
        </div>
        {children}
      </div>
    </section>
  );
}

function MultiActiveBody({ focus, onSelectStop }) {
  const breakdown = [focus.onSiteCount && `${focus.onSiteCount} on site`, focus.enRouteCount && `${focus.enRouteCount} en route`].filter(Boolean).join(' · ');
  return (
    <>
      <div className="route-focus-head">
        <span className="route-focus-customer">Multiple stops active</span>
        <span className="route-focus-status"><span className="route-focus-dot" aria-hidden="true" />{breakdown}</span>
      </div>
      <h2 className="route-focus-address">{focus.stops.length} active visits</h2>
      <div className="route-focus-multi-list">
        {focus.stops.map((s) => {
          const label = `${String(s.customerName || '').trim() || 'Unassigned'} · ${normStatus(s) === 'on_site' ? 'On site' : 'En route'}`;
          return onSelectStop ? (
            <button
              key={s.id}
              type="button"
              className="route-focus-multi-chip cursor-pointer border-0 u-focus-ring"
              onClick={() => onSelectStop(s)}
            >
              {label}
            </button>
          ) : (
            <span key={s.id} className="route-focus-multi-chip">{label}</span>
          );
        })}
      </div>
    </>
  );
}

function FocusAccess({ stop }) {
  const notes = visitNoteRows(stop);
  if (!accessLinesOf(stop).length && !notes.length) return null;
  return (
    <div className="route-focus-access">
      <ScheduleAccessLine service={stop} />
      <VisitNotes rows={notes} />
    </div>
  );
}

function FocusActions({ stop, rawName, isAdmin, onMessage, onViewStop, onOpenStopMenu }) {
  const canMessage = Boolean(onMessage && customerMessageHref(stop, { requireCustomerId: !isAdmin }));
  return (
    <div className="route-focus-actions u-mobile-slider">
      {canMessage && <Button variant="primary" density="comfortable" className="flex-1 min-w-fit min-h-12 gap-2 px-2 whitespace-nowrap" onClick={() => onMessage(stop)} title="Message customer" aria-label={rawName ? `Message ${rawName}` : 'Message customer'}><MessageCircle size={18} strokeWidth={2.2} aria-hidden="true" /><span>Message</span></Button>}
      {onViewStop && <Button variant="primary" density="comfortable" className="flex-1 min-w-fit min-h-12 px-2 whitespace-nowrap" onClick={() => onViewStop(stop)}>View stop</Button>}
      {onOpenStopMenu && <Button variant="primary" density="comfortable" className="shrink-0 w-12 min-h-12 px-0" onClick={() => onOpenStopMenu(stop)} aria-haspopup="dialog" aria-label={rawName ? `More actions for ${rawName}` : 'More actions'}><MoreHorizontal size={20} strokeWidth={2.2} aria-hidden="true" /></Button>}
    </div>
  );
}

// The stop's one next step, always in the same spot (owner 2026-12-23): Go, then Close out. The truck's GPS records the arrival.
function stopStep(stop) {
  if (canMarkEnRoute(stop)) return { step: 'go', label: 'Go', Icon: Navigation };
  return { step: 'close', label: 'Close out', Icon: Check };
}

// A second tap meant for the last label must not land on the new one.
const STEP_SETTLE_MS = 1000;

function StopMainButton({ stop, onGo, onReviewVisit }) {
  const { step, label, Icon } = stopStep(stop);
  const [busy, setBusy] = useState(false);
  const shownAt = useRef(-STEP_SETTLE_MS);
  const lastStep = useRef(step);
  useEffect(() => {
    if (lastStep.current === step) return;
    lastStep.current = step;
    shownAt.current = performance.now();
  }, [step]);
  const run = async (event) => {
    if (busy || performance.now() - shownAt.current < STEP_SETTLE_MS) {
      event.preventDefault();
      return;
    }
    if (step === 'close') {
      onReviewVisit(stop);
      return;
    }
    setBusy(true);
    try {
      await onGo(stop, event);
    } finally {
      setBusy(false);
    }
  };
  const content = <><Icon size={20} strokeWidth={2.2} aria-hidden="true" /><span>{label}</span></>;
  const className = 'route-focus-step w-full gap-2 no-underline';
  // Go is a real link: a phone opens Maps only from the tap itself.
  if (step === 'go' && stop.address) {
    return (
      <a href={stopDirectionsHref(stop)} target="_blank" rel="noopener noreferrer" aria-disabled={busy || undefined}
        className={buttonStyles({ density: 'touch', className })} onClick={run}>{content}</a>
    );
  }
  return <Button density="touch" className={className} disabled={busy} onClick={run}>{content}</Button>;
}

function StopPhotosButton({ stop, className }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={className} onClick={() => setOpen(true)} aria-haspopup="dialog">Photos</button>
      {open && <TechServicePhotosModal serviceId={stop.id} customerName={stop.customerName} onClose={() => setOpen(false)} />}
    </>
  );
}

function PhoneStopActions({ stop, rawName, isAdmin, onGo, onReviewVisit, onMessage, onProtocol, onOpenStopMenu }) {
  const canMessage = Boolean(onMessage && customerMessageHref(stop, { requireCustomerId: !isAdmin }));
  const onSite = normStatus(stop) === 'on_site';
  const showProtocol = Boolean(onSite && onProtocol);
  // The menu leaves out what this card already has.
  const openMenu = () => onOpenStopMenu({ ...stop, onCard: { message: canMessage, protocol: showProtocol } });
  const quiet = 'route-focus-quiet flex-1 min-w-fit min-h-12 px-2 whitespace-nowrap no-underline';
  const quietStyle = buttonStyles({ variant: 'ghost', density: 'touch', className: quiet });
  return (
    <div className="route-focus-phone-actions">
      <StopMainButton key={stop.id} stop={stop} onGo={onGo} onReviewVisit={onReviewVisit} />
      <div className="route-focus-actions u-mobile-slider">
        {!onSite && stop.address && <a className={quietStyle} href={stopDirectionsHref(stop)} target="_blank" rel="noopener noreferrer">{canMarkEnRoute(stop) ? 'Map only' : 'Map'}</a>}
        {onSite && <StopPhotosButton key={stop.id} stop={stop} className={quietStyle} />}
        {showProtocol && <button type="button" className={quietStyle} onClick={() => onProtocol(stop)}>Protocol</button>}
        {canMessage && <button type="button" className={quietStyle} onClick={() => onMessage(stop)} aria-label={rawName ? `Message ${rawName}` : 'Message customer'}>Message</button>}
        {onOpenStopMenu && <button type="button" className={quietStyle} onClick={openMenu} aria-haspopup="dialog" aria-label={rawName ? `More actions for ${rawName}` : 'More actions'}>More</button>}
      </div>
    </div>
  );
}

function TeamBody({ team, onSelectStop }) {
  return (
    <div className="route-focus-team">
      {team.map(({ id, name, done, total, stop }) => {
        const meta = stop && stopStatusMeta(ACTIVE_STATUSES.has(normStatus(stop)) ? 'active' : 'next', stop);
        const where = meta
          ? <span className="route-focus-team-where"><span className={`route-focus-dot ${meta.dot}`} aria-hidden="true" /><span>{`${meta.label} · ${String(stop.customerName || '').trim() || 'Unassigned'}`}</span></span>
          : <span>All done</span>;
        const text = <><span className="route-focus-team-head u-nums"><strong>{name}</strong><span>{done} of {total} done</span></span>{where}</>;
        return stop && ACTIVE_STATUSES.has(normStatus(stop))
          ? <button key={id} type="button" className="route-focus-team-row u-focus-ring" onClick={() => onSelectStop(stop)}>{text}</button>
          : <div key={id || 'none'} className="route-focus-team-row">{text}</div>;
      })}
    </div>
  );
}

function streetOf(stop) {
  const premise = stop.premise;
  return (premise?.line1 && [premise.line1, premise.line2].filter(Boolean).join(', '))
    || shortAddress(stop.address) || stop.address || 'No address on file';
}

// What the list row said about payment, the rain, the drive and the products, now that the visit shows once. Another visit at the same door
// keeps its own row, with its own actions.
function PhoneStopFacts({ stop, visitsById, onLate, onProtocol }) {
  const rain = stop.rainAtStop;
  return (
    <>
      <div className="route-focus-tags"><VisitFactTags service={{ ...stop, tier: null, ...(stop.prepaidYearEnds && { prepaidAmount: null }) }} /></div>
      <div className="route-focus-facts">
        <DriveLine service={stop} visitsById={visitsById} onMessage={onLate} />
        {Number.isFinite(rain) && rain >= 40 && <span className="route-focus-rain">{rain}% rain<RainCloud rain={rain} /></span>}
      </div>
      <StockOrderRow readiness={stop.readiness} onOpen={onProtocol ? () => onProtocol(stop) : null} />
    </>
  );
}

function StopCard({ focus, ...props }) {
  const { isMobile, verifiedRole, staffId, services, onProtocol, onOpenDetails } = props;
  const isAdmin = verifiedRole === 'admin';
  const { stop, kind, members } = focus;
  const rawName = String(stop.customerName || '').trim();
  const types = [...new Set(members.map((s) => String(s.serviceTypeDisplay || s.serviceType || '').trim()))];
  const subtitle = [stopCity(stop), ...types].filter(Boolean).join(' · ');
  const ending = members.find((s) => s.prepaidYearEnds);
  const statusMeta = stopStatusMeta(kind, stop);
  // Today holds the signed-in person's own stops only.
  const ownStop = String(stop.technicianId ?? '') === staffId;
  const visitsById = new Map(services.map((s) => [s.id, s]));
  // The late line texts its own customer, so the row under the button does not repeat Message.
  const lateVisit = isMobile && props.onMessageLate ? lateMessageVisit(stop, visitsById, { requireCustomerId: !isAdmin }) : null;
  return (
    <div className="route-focus-body">
      <div className="route-focus-main">
        <div className="route-focus-head">
          <span className="route-focus-customer">{rawName || 'Unassigned'}</span>
          <span className="route-focus-status"><span className={`route-focus-dot ${statusMeta.dot}`} aria-hidden="true" />{statusMeta.label}</span>
        </div>
        <h2 className="route-focus-address">{streetOf(stop)}</h2>
        {subtitle && <div className="route-focus-sub">{subtitle}</div>}
        {ending && <div className="route-focus-sub">{ending.prepaidYearPlan} ends {formatETDateOnly(ending.prepaidYearEnds, { month: 'short', day: 'numeric' })}. Ask about next year.</div>}
        {isMobile
          ? <PhoneStopFacts stop={stop} visitsById={visitsById} onLate={lateVisit && (() => props.onMessageLate(lateVisit, stop))} onProtocol={onProtocol} />
          : <FocusAccess stop={stop} />}
      </div>
      {isMobile
        ? <PhoneStopActions {...props} onMessage={lateVisit === stop ? undefined : props.onMessage} stop={stop} rawName={rawName} isAdmin={isAdmin} />
        : <FocusActions {...props} stop={stop} rawName={rawName} isAdmin={isAdmin} />}
      {/* Below the button, so a brief that loads late or opens never moves it. */}
      {isMobile && <StopBrief key={stop.id} services={members} onOpenDetails={onOpenDetails}
        fullBriefHref={ownStop ? `/admin/today?visit=${encodeURIComponent(focus.stopKey)}` : null}>{props.showMoreExtra}</StopBrief>}
    </div>
  );
}

const FOCUS_LABELS = { next: 'Next visit', active: 'Current visit', multi_active: 'Active visits summary', team: 'Everyone today' };
const activeCountOf = (focus) => focus.activeCount ?? focus.stops?.length ?? (focus.kind === 'active' ? 1 : 0);

function VisitCard({ focus, ...props }) {
  const selectActiveStop = props.isMobile ? props.onReviewVisit : props.onViewStop;
  return (
    <FocusFrame label={FOCUS_LABELS[focus.kind]} doneCount={focus.doneCount} totalCount={focus.totalCount} leftCount={focus.leftCount}
      activeCount={activeCountOf(focus)} routeContext={props.verifiedRole === 'admin' ? '' : ' · My route'}>
      {focus.kind === 'team' && <TeamBody team={focus.team} onSelectStop={selectActiveStop} />}
      {focus.kind === 'multi_active' && <MultiActiveBody focus={focus} onSelectStop={selectActiveStop} />}
      {focus.stop && <StopCard {...props} focus={focus} />}
    </FocusFrame>
  );
}

function PendingCloseouts({ focus, services, owesCompletion, onReviewVisit }) {
  const owed = [...(focus.unclosed || []), ...(owesCompletion ? services.filter(owesCompletion) : [])];
  if (!owed.length) return null;
  return (
    <div className="route-shortcuts">
      <h3>Needs attention</h3>
      {owed.map((stop) => (
        <button key={stop.id} type="button" onClick={() => onReviewVisit(stop)}>
          <ClipboardCheck aria-hidden="true" size={19} />
          <span>Finish closeout · {streetOf(stop)}</span>
          <ChevronRight aria-hidden="true" size={18} />
        </button>
      ))}
    </div>
  );
}

export function PendingDayControls({ date, onToday }) {
  return (
    <div className="route-date-controls">
      <button type="button" className="route-calendar" onClick={onToday} aria-label="Go to today">
        <CalendarDays aria-hidden="true" size={19} />
        <span>{formatETDateOnly(date, { weekday: 'short', month: 'short', day: 'numeric' })}</span>
        Today
      </button>
    </div>
  );
}

export default function RouteFocus({ children, focus = undefined, held = false, ...props }) {
  const shown = focus === undefined ? selectRouteFocus(props) : focus;
  if (!shown) return children ?? null;
  return <>
    <HoldUntilFresh held={held} noted><VisitCard {...props} focus={shown} /></HoldUntilFresh>
    {children}
    {props.isMobile && children && <HoldUntilFresh held={held} noted><PendingCloseouts {...props} focus={shown} /></HoldUntilFresh>}
  </>;
}
