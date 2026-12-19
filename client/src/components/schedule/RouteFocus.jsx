import { useState } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, ClipboardCheck, MessageCircle, MoreHorizontal } from 'lucide-react';
import { formatETDateOnly, formatETTime, isETToday } from '../../lib/timezone';
import { formatWindow, sortByWindow } from './MobileDispatchList';
import { onSiteTimeOf } from '../../lib/on-site-time';
import { accessLinesOf } from '../../lib/schedule-access';
import { shortAddress } from '../../pages/tech/visitBrief';
import { ScheduleAccessLine } from './ScheduleAccess';
import { customerMessageHref } from './customerMessageHref';
import { compactDayStop } from './visitActions';
import { NOT_OCCUPYING } from './openHours';
import './RouteFocus.css';

const KNOWN_ROLES = new Set(['admin', 'technician']);
const ACTIVE_STATUSES = new Set(['on_site', 'en_route']);
const ACCESS_NOTE_TYPES = new Set(['pet', 'pet_plan', 'access', 'special', 'chemical', 'service_pref']);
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

export function selectRouteFocus(params) {
  if (!isSafeTodayFeed(params)) return null;
  const sorted = sortByWindow(Array.isArray(params.services) ? params.services : []);
  const doneCount = sorted.filter((s) => normStatus(s) === 'completed').length;
  const remaining = sorted.filter((s) => Boolean(normStatus(s)) && !NOT_OCCUPYING.has(normStatus(s)));
  const totalCount = doneCount + remaining.length;
  if (totalCount === 0) return null;
  const activeStops = remaining.filter((s) => ACTIVE_STATUSES.has(normStatus(s)));
  if (activeStops.length === 1) {
    const stop = activeStops[0];
    const next = remaining[0] === stop && isUnambiguousSingleTech(sorted, remaining) ? remaining[1] : null;
    return { kind: 'active', stop, next, doneCount, totalCount, leftCount: remaining.length };
  }
  if (activeStops.length > 1) {
    const onSiteCount = activeStops.filter((s) => normStatus(s) === 'on_site').length;
    return { kind: 'multi_active', stops: activeStops, onSiteCount, enRouteCount: activeStops.length - onSiteCount, doneCount, totalCount, leftCount: remaining.length };
  }
  if (!remaining.length || !isUnambiguousSingleTech(sorted, remaining)) return null;
  return { kind: 'next', stop: remaining[0], firstInList: remaining[0] === sorted[0], doneCount, totalCount, leftCount: remaining.length };
}

// DaySegment uses this same sort and only interleaves hours and reminders.
// Never replace the summary when an earlier service or a closeout needs attention.
export function selectRouteLayout(params) {
  const focus = selectRouteFocus(params);
  if (!params.compactDay || params.verifiedRole !== 'admin' || focus?.kind !== 'next' || !focus.firstInList) return { focus };
  const { stop } = focus;
  if (!compactDayStop(stop, params.date) || !stop.address || (params.owesCompletion && params.services.some(params.owesCompletion))) return { focus };
  return { focus, inlineVisit: { stop, notes: accessNotesOf(stop) } };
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

function accessNotesOf(stop) {
  const seen = new Set();
  const notes = [];
  for (const alert of Array.isArray(stop?.propertyAlerts) ? stop.propertyAlerts : []) {
    if (!alert || !ACCESS_NOTE_TYPES.has(alert.type)) continue;
    const text = String(alert.text || '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    notes.push({ text, warn: alert.type === 'chemical' || alert.type === 'service_pref' });
  }
  return notes;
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
  const notes = accessNotesOf(stop);
  if (!accessLinesOf(stop).length && !notes.length) return null;
  return (
    <div className="route-focus-access">
      <ScheduleAccessLine service={stop} />
      {notes.length > 0 && <div className="route-focus-notes">{notes.map((n) => <span key={n.text} className={n.warn ? 'route-focus-note route-focus-note--warn' : 'route-focus-note'}>{n.text}</span>)}</div>}
    </div>
  );
}

function FocusActions({ stop, rawName, isAdmin, isMobile, onMessage, onReviewVisit, onViewStop, onOpenStopMenu }) {
  const canMessage = Boolean(onMessage && customerMessageHref(stop, { requireCustomerId: !isAdmin }));
  const primaryAction = isMobile ? onReviewVisit : onViewStop;
  return (
    <div className="route-focus-actions">
      {canMessage && <button type="button" className="route-focus-btn route-focus-btn--message" onClick={() => onMessage(stop)} title="Message customer" aria-label={rawName ? `Message ${rawName}` : 'Message customer'}><MessageCircle size={18} strokeWidth={2.2} aria-hidden="true" /><span>Message</span></button>}
      {primaryAction && <button type="button" className="route-focus-btn route-focus-btn--primary" onClick={() => primaryAction(stop)}>{isMobile ? 'Review visit' : 'View stop'}</button>}
      {onOpenStopMenu && <button type="button" className="route-focus-btn route-focus-btn--more" onClick={() => onOpenStopMenu(stop)} aria-haspopup="dialog" aria-label={rawName ? `More actions for ${rawName}` : 'More actions'}><MoreHorizontal size={20} strokeWidth={2.2} aria-hidden="true" /></button>}
    </div>
  );
}

function streetOf(stop) {
  const premise = stop.premise;
  return (premise?.line1 && [premise.line1, premise.line2].filter(Boolean).join(', '))
    || shortAddress(stop.address) || stop.address || 'No address on file';
}

function VisitCard({ focus, isMobile, verifiedRole, onReviewVisit, onViewStop, onMessage, onOpenStopMenu }) {
  const isAdmin = verifiedRole === 'admin';
  const routeContext = !isAdmin ? ' · My route' : '';
  const selectActiveStop = isMobile ? onReviewVisit : onViewStop;
  if (focus.kind === 'multi_active') return <FocusFrame label="Active visits summary" doneCount={focus.doneCount} totalCount={focus.totalCount} leftCount={focus.leftCount} activeCount={focus.stops.length} routeContext={routeContext}><MultiActiveBody focus={focus} onSelectStop={selectActiveStop} /></FocusFrame>;
  const { stop, kind } = focus;
  const rawName = String(stop.customerName || '').trim();
  const street = streetOf(stop);
  const subtitle = [stopCity(stop), String(stop.serviceTypeDisplay || stop.serviceType || '').trim()].filter(Boolean).join(' · ');
  const statusMeta = stopStatusMeta(kind, stop);
  return (
    <FocusFrame label={kind === 'next' ? 'Next visit' : 'Current visit'} doneCount={focus.doneCount} totalCount={focus.totalCount} leftCount={focus.leftCount} activeCount={kind === 'active' ? 1 : 0} routeContext={routeContext}>
      <div className="route-focus-body">
        <div className="route-focus-main">
          <div className="route-focus-head">
            <span className="route-focus-customer">{rawName || 'Unassigned'}</span>
            <span className="route-focus-status"><span className={`route-focus-dot ${statusMeta.dot}`} aria-hidden="true" />{statusMeta.label}</span>
          </div>
          <h2 className="route-focus-address">{street}</h2>
          {subtitle && <div className="route-focus-sub">{subtitle}</div>}
          <FocusAccess stop={stop} />
        </div>
        <FocusActions stop={stop} rawName={rawName} isAdmin={isAdmin} isMobile={isMobile} onMessage={onMessage} onReviewVisit={onReviewVisit} onViewStop={onViewStop} onOpenStopMenu={onOpenStopMenu} />
      </div>
    </FocusFrame>
  );
}

function ReplyShortcut({ unread, replies }) {
  const needsReply = replies?.total;
  const isFallback = !replies;
  const label = isFallback
    ? `${unread} unread ${unread === 1 ? 'conversation needs' : 'conversations need'} a reply`
    : `${needsReply} ${needsReply === 1 ? 'chat needs' : 'chats need'} a reply`;

  return (
    <Link to="/admin/communications?needsResponse=true#tab=sms">
      <MessageCircle size={19} aria-hidden="true" />
      <span>{label}</span>
      {replies?.unread > 0 && <strong>{replies.unread} unread</strong>}
      <ChevronRight size={18} aria-hidden="true" />
    </Link>
  );
}

function RouteShortcuts({ focus, inlineVisit, unread, verifiedRole, services, owesCompletion, onReviewVisit }) {
  const outlet = useOutletContext();
  const replies = verifiedRole === 'admin' ? outlet?.needsReplyConversations : null;
  const showReplies = (replies?.total ?? unread) > 0;
  const owed = owesCompletion ? services.filter(owesCompletion) : [];
  const next = focus.next;
  const needsAttention = showReplies || owed.length > 0;
  if (!next && !needsAttention) return null;
  return (
    <div className={inlineVisit ? 'route-shortcuts phone-today-alerts' : 'route-shortcuts'}>
      {needsAttention && <h3 className={inlineVisit ? 'sr-only' : undefined}>Needs attention</h3>}
      {showReplies && <ReplyShortcut unread={unread} replies={replies} />}
      {owed.map((stop) => (
        <button key={stop.id} type="button" onClick={() => onReviewVisit(stop)}>
          <ClipboardCheck aria-hidden="true" size={19} />
          <span>Finish closeout · {streetOf(stop)}</span>
          <ChevronRight aria-hidden="true" size={18} />
        </button>
      ))}
      {next && <>
        <h3>Up next</h3>
        <button type="button" onClick={() => onReviewVisit(next)}>
          <span>{streetOf(next)}<small>{[next.customerName, formatWindow(next)].filter(Boolean).join(' · ')}</small></span>
          <ChevronRight aria-hidden="true" size={18} />
        </button>
      </>}
    </div>
  );
}

export function PendingDayControls({ date, onShiftDay, onToday }) {
  return (
    <div className="route-date-controls">
      <button type="button" aria-label="Previous day" onClick={() => onShiftDay(-1)}><ChevronLeft aria-hidden="true" size={21} /></button>
      <button type="button" className="route-calendar" onClick={onToday} aria-label="Go to today">
        <CalendarDays aria-hidden="true" size={19} />
        <span>{formatETDateOnly(date, { weekday: 'short', month: 'short', day: 'numeric' })}</span>
        Today
      </button>
      <button type="button" aria-label="Next day" onClick={() => onShiftDay(1)}><ChevronRight aria-hidden="true" size={21} /></button>
    </div>
  );
}

export default function RouteFocus({ children, layout, ...props }) {
  const [expanded, setExpanded] = useState(false);
  const { focus, inlineVisit } = layout ?? selectRouteLayout(props);
  if (!focus) return children ?? null;
  if (inlineVisit) return <>{children}<RouteShortcuts {...props} focus={focus} inlineVisit={inlineVisit} /></>;
  const compact = props.isMobile && Boolean(children);
  return <>
    <VisitCard {...props} focus={focus} />
    {compact && <>
      <RouteShortcuts {...props} focus={focus} />
      <div className="route-date-controls">
        {props.onShiftDay && <button type="button" aria-label="Previous day" onClick={() => props.onShiftDay(-1)}><ChevronLeft aria-hidden="true" size={21} /></button>}
        <button type="button" className="route-calendar" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <CalendarDays aria-hidden="true" size={19} />
          <span>Calendar &amp; search<small>{formatETDateOnly(props.date, { weekday: 'short', month: 'short', day: 'numeric' })}</small></span>
          <ChevronDown aria-hidden="true" size={18} />
        </button>
        {props.onShiftDay && <button type="button" aria-label="Next day" onClick={() => props.onShiftDay(1)}><ChevronRight aria-hidden="true" size={21} /></button>}
      </div>
    </>}
    {(!compact || expanded) && children}
  </>;
}
