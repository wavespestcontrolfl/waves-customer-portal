import { useContext } from 'react';
import { ArrowRight, BookMarked, BookOpen, Camera, ChevronRight, ClipboardList, CloudRain, FileText, Leaf, MapPin, Navigation, RefreshCw, ShoppingCart, Truck } from 'lucide-react';
import { AdminMobileTitleContext } from '../../components/admin/AdminMobileTitleContext';
import { onSiteStopsOf, serviceWindowLabel, stillOpenStopsOf, stopArrivalMs, stopEmailBounced, stopPropertyAlerts, stopStatusLabel, stopSummaryLabel, stopWindow, stopHasCustomerSentPhotos } from './routeStops';
import { stopDirectionsHref } from '../../lib/directionsHref';
import GateNavigationPanel from '../../components/tech/GateNavigationPanel';
import { formatETTime } from '../../lib/timezone';
import { interleaveWithReminders, techStopMinutes } from '../../components/schedule/inlineReminders';
import EmailBouncedNote from '../../components/schedule/EmailBouncedNote';
import { TechRouteReminderCard } from '../../components/schedule/InlineReminderCard';
import { TechFieldWinCardSlot } from '../../components/techRewards/TechLeanScoreboardCards';

// Today's tool gaps (/api/tech/truck-check `gaps`) by the
// stop's services: the names of the tools a visit's checklist requires that
// the technician's truck lacks.
function gapNamesFor(stop, gaps) {
  if (!Array.isArray(gaps) || !gaps.length) return [];
  const ids = new Set(stop.services.map((row) => String(row.id)));
  return [...new Set(gaps.filter((gap) => ids.has(String(gap.serviceId))).flatMap((gap) => gap.missing || []))];
}

function stopOpenBalanceAmount(stop) {
  let max = 0;
  for (const row of stop?.services || []) {
    const val = Number(row?.billingLane?.openBalance);
    if (Number.isFinite(val) && val > max) max = val;
  }
  return max;
}

// A technician login gets no gate guidance for a visit that has ended, only its entry gate pin.
// A visitor gate belongs to one community, so the same pin on both stops means the same community.
const sameGatePin = (a, b) => Boolean(a && b && a.lat === b.lat && a.lng === b.lng);

function isSameCommunityAsPrevious(stops, stop) {
  const nbId = stop?.primary?.gateGuidance?.neighborhoodId;
  if (!nbId || !Array.isArray(stops)) return false;
  const visited = stops.filter((s) => s.key !== stop.key && s.services.some((r) => r.status === 'completed' || r.status === 'on_site'));
  const last = visited[visited.length - 1]?.primary;
  if (!last) return false;
  return last.gateGuidance?.neighborhoodId === nbId || sameGatePin(last.gateWaypoint, stop.primary.gateWaypoint);
}

function FeaturedStopActions({ stop, sameCommunity, onOpen, disabled }) {
  const service = stop.primary;
  const showDirections = service.address && !service.gateGuidance;
  return (
    <>
      {service.gateGuidance && <GateNavigationPanel key={service.id} service={service} sameCommunity={Boolean(sameCommunity)} />}
      <div className={showDirections ? 'tf-actions tf-actions-pair' : 'tf-actions'}>
        {showDirections && <a className="tf-button tf-btn-outline" href={stopDirectionsHref(service)} target="_blank" rel="noopener noreferrer"><Navigation aria-hidden="true" />Directions</a>}
        <button type="button" className="tf-button tf-primary" onClick={() => onOpen(stop)} disabled={disabled}>Open visit <ArrowRight aria-hidden="true" /></button>
      </div>
    </>
  );
}

function isActiveStop(stop) {
  return stop?.services.some(row => ['on_site', 'en_route'].includes(row.status));
}

function StopCard({ stop, onOpen, disabled, featured = false, index, gaps, sameCommunity }) {
  const service = stop.primary;
  const name = service.customerName || service.customer_name || 'Customer';
  const active = isActiveStop(stop);
  const serviceLabel = stopSummaryLabel(stop) || service.serviceTypeDisplay || service.serviceType || service.service_type || 'Service';
  const customerSentPhotos = stopHasCustomerSentPhotos(stop);
  const toolGap = gapNamesFor(stop, gaps);
  const openBalance = stopOpenBalanceAmount(stop);
  if (!featured) return (
    <button type="button" className="tf-stop" onClick={() => onOpen(stop)} disabled={disabled}>
      <span className="tf-stop-number">{index + 1}</span>
      <span className="tf-stop-copy">
        <span className="tf-muted">{serviceWindowLabel(stopWindow(stop)) || 'Time not set'} · {stopStatusLabel(stop)}</span>
        <strong>{name}</strong>
        <span className="tf-muted">{service.address}</span>
        <span className="tf-muted">{serviceLabel}</span>
        {openBalance > 0 && <span className="tf-tag">Balance due: ${openBalance.toFixed(2)}</span>}
        {customerSentPhotos && <span className="tf-tag">📷 Customer sent photos</span>}
        {toolGap.length > 0 && <span className="tf-tag">Tool not on truck</span>}
      </span>
      <ChevronRight size={20} aria-hidden="true" />
    </button>
  );
  return (
    <article className="tf-card tf-next">
      <div className="tf-card-top tf-card-top--next">
        <Navigation size={16} aria-hidden="true" />
        <span>{active ? 'Current visit' : 'Up next'}</span>
        <span aria-hidden="true">·</span>
        <span>{serviceWindowLabel(stopWindow(stop)) || 'Time not set'}</span>
      </div>
      <div className="tf-card-main">
        <h2>{name}</h2>
        <p className="tf-muted">{service.address}</p>
        <div className="tf-tags">
          <span className="tf-tag">{serviceLabel}</span>
          {openBalance > 0 && <span className="tf-tag">Balance due: ${openBalance.toFixed(2)}</span>}
          {customerSentPhotos && <span className="tf-tag">📷 Customer sent photos</span>}
        </div>
        {toolGap.length > 0 && <div className="tf-alert tf-error">Not on your truck: {toolGap.join(', ')}</div>}
        <EmailBouncedNote bounced={stopEmailBounced(stop)} className="tf-alert" />
        {stopPropertyAlerts(stop).map((alert, i) => (
          <div key={i} className={`tf-alert ${alert?.type === 'chemical' ? 'tf-error' : ''}`}>
            {typeof alert === 'string' ? alert : alert.text}
          </div>
        ))}
        <FeaturedStopActions sameCommunity={sameCommunity} onOpen={onOpen} stop={stop} disabled={disabled} />
      </div>
    </article>
  );
}

// Today's three regions, each its own component so the page's decision
// structure stays readable (and under the complexity limit).
function TodayHeading({ loading, refreshing, error, completed, stops, serviceCount, openCount, onRetry }) {
  const phoneTitle = useContext(AdminMobileTitleContext);
  const repeatPhoneTitle = phoneTitle === 'Today';
  return (
    <div className="tf-page-heading">
      <div>
        <h1 className={repeatPhoneTitle ? 'sr-only' : undefined}>Today</h1>
        <p className="tf-today-date">
          {new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric' })}
        </p>
        {!loading && !error && (
          <p className="tf-muted">
            {`${completed} of ${stops.length} stops complete${openCount > 0 ? ` · ${openCount} still open` : ''} · ${serviceCount} services`}
          </p>
        )}
      </div>
      <button type="button" className="tf-button tf-refresh-btn" aria-label="Refresh route" onClick={onRetry} disabled={loading || refreshing}><RefreshCw aria-hidden="true" /></button>
    </div>
  );
}

// Stops the tech arrived at earlier and has not finished in the app, under
// the current visit (in the page flow, never floating over it).
function StillOpen({ stops, onOpen, disabled }) {
  if (!stops.length) return null;
  return (
    <section className="tf-open" aria-label="Still open from earlier">
      <h2 className="tf-overline">Still open from earlier</h2>
      {stops.map((stop) => {
        const ms = stopArrivalMs(stop);
        const name = stop.primary.customerName || stop.primary.customer_name || 'Customer';
        return (
          <button key={stop.key} type="button" className="tf-open-row" onClick={() => onOpen(stop)} disabled={disabled}>
            {name}{ms !== null && ` · arrived ${formatETTime(new Date(ms))}`}
          </button>
        );
      })}
    </section>
  );
}

function stopSortMinutes(stop) {
  return techStopMinutes(stop, stopWindow(stop));
}

function RouteColumn({ loading, error, stops, inlineReminders = [], onReminderStatusChange = null, onEditReminder = null, reminderBusyId = null, nextStop, completed, onOpen, busy, toolGaps }) {
  const stillOpen = loading || error ? [] : stillOpenStopsOf(stops, nextStop);
  const emptyTitle = stops.length === 0 ? 'No stops scheduled today' : completed === stops.length ? 'All stops completed' : 'No remaining stops';
  const routeEntries = interleaveWithReminders(stops, inlineReminders, stopSortMinutes);
  return (
    <div className="tf-col">
      <div className="tf-area-next">
        {loading ? <p role="status">Loading your route…</p> : !error && (nextStop
          ? <StopCard stop={nextStop} featured onOpen={onOpen} disabled={busy} gaps={toolGaps} sameCommunity={isSameCommunityAsPrevious(stops, nextStop)} />
          : <div className="tf-card tf-card-main"><MapPin aria-hidden="true" /><h2>{emptyTitle}</h2><p className="tf-muted">Refresh to check for schedule updates.</p></div>)}
        <StillOpen stops={stillOpen} onOpen={onOpen} disabled={busy} />
        <TechFieldWinCardSlot refreshKey={`${completed}:${stops.length}`}
          compact={stops.some(isActiveStop)} />
      </div>
      {!loading && !error && routeEntries.length > 0 && (
        <section className="tf-area-route">
          <h2 className="tf-overline">Your route</h2>
          <div className="tf-route">
            {routeEntries.map((entry) => (entry.type === 'reminder' ? (
              <TechRouteReminderCard
                key={`rem-${entry.reminder.id}`}
                reminder={entry.reminder}
                busy={reminderBusyId === entry.reminder.id}
                onStatusChange={onReminderStatusChange}
                onEdit={onEditReminder}
              />
            ) : (
              <StopCard key={entry.item.key} stop={entry.item} index={entry.index} onOpen={onOpen} disabled={busy} gaps={toolGaps} />
            )))}
          </div>
        </section>
      )}
    </div>
  );
}

function SideColumn({ handoffCards, scheduleChanges, truckCheck, timeClock, hideTimeClock, followThrough }) {
  return (
    <div className="tf-col">
      {(handoffCards || scheduleChanges) && (
        <div className="tf-area-changes" style={handoffCards ? { display: 'grid', gap: 12 } : undefined}>{handoffCards}{scheduleChanges}</div>
      )}
      {truckCheck && <div className="tf-area-truck">{truckCheck}</div>}
      {!hideTimeClock && timeClock && <div className="tf-area-clock">{timeClock}</div>}
      <div className="tf-area-follow">{followThrough}</div>
    </div>
  );
}

function UnfinishedPriorVisitsStrip({ visits = [] }) {
  if (!Array.isArray(visits) || !visits.length) return null;
  const onSite = visits.filter((v) => v.status === 'on_site');
  const enRoute = visits.filter((v) => v.status === 'en_route');
  const ordered = [...onSite, ...enRoute];
  return (
    <section className="tf-card" aria-label="Unfinished visits from prior days">
      <div className="tf-card-top">
        <strong>Unfinished visits ({ordered.length})</strong>
        <span className="tf-muted">
          {[onSite.length ? `${onSite.length} on site` : '', enRoute.length ? `${enRoute.length} en route` : ''].filter(Boolean).join(' · ')}
        </span>
      </div>
      <div className="tf-list">
        {ordered.map((visit) => {
          const href = `/admin/dispatch?tab=schedule&date=${encodeURIComponent(visit.scheduledDate)}&completeService=${encodeURIComponent(visit.id)}&completeSheet=1`;
          const badge = visit.status === 'on_site' ? 'On site' : 'En route';
          return (
            <div key={visit.id} className="tf-stop" style={{ cursor: 'default' }}>
              <span className="tf-stop-copy">
                <span className="tf-muted">
                  <strong>{badge}</strong> · {visit.scheduledDate}{visit.windowStart ? ` · ${visit.windowStart}` : ''}
                </span>
                <strong>{visit.customerName}</strong>
                <span className="tf-muted">{visit.serviceType}{visit.addressLine1 ? ` · ${visit.addressLine1}` : ''}</span>
              </span>
              <a className="tf-button tf-button-primary" href={href}>Finish</a>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function MoreSection({ hideTimeClock, timecardSignoff, timekeeping }) {
  return (
    <div className="tf-page">
      <h1>More</h1><p className="tf-muted">Your shift and field resources</p>
      {!hideTimeClock && timecardSignoff}
      {timekeeping}
    </div>
  );
}

const TOOL_ICONS = {
  protocol: BookOpen, reference: BookMarked, lawn: Leaf, social: Camera,
  project: FileText, estimate: ClipboardList, truck: Truck, order: ShoppingCart,
};

function ToolGroupSection({ title, items }) {
  if (!items.length) return null;
  return (
    <section className="tf-tools-group" aria-label={title}>
      <h2 className="tf-tools-group-title">{title}</h2>
      <div className="tf-card tf-tool-group-card">
        {items.map(({ label, description, icon, onClick, disabled }) => {
          const Icon = TOOL_ICONS[icon] || FileText;
          return (
            <button type="button" key={label} className="tf-tool" onClick={onClick} disabled={disabled}>
              <span className="tf-tool-icon" aria-hidden="true"><Icon size={20} /></span>
              <span><strong>{label}</strong><small>{description}</small></span>
              <ChevronRight size={20} aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </section>
  );
}

function ToolsSection({ tools = [] }) {
  return (
    <div className="tf-page">
      <div className="tf-page-heading"><h1>Tools</h1></div>
      <ToolGroupSection title="Reference" items={tools.filter((tool) => tool.group === 'reference')} />
      <ToolGroupSection title="Field work" items={tools.filter((tool) => tool.group !== 'reference')} />
    </div>
  );
}

export default function TechFieldHome({ section, truckCheck, toolGaps, stops, inlineReminders, onReminderStatusChange, onEditReminder, reminderBusyId, nextStop, loading, refreshing = false, error, notice, rainChance, onRetry, onOpen, busy, tools, timekeeping, timecardSignoff, visit, followThrough, handoffCards = null, scheduleChanges = null, timeClock = null, hideTimeClock, onboarding, heldVisits, backgroundHolds = null, unfinishedPriorVisits, reminders = null }) {
  if (section === 'tools') return <ToolsSection tools={tools} />;
  if (section === 'more') return <MoreSection hideTimeClock={hideTimeClock} timecardSignoff={timecardSignoff} timekeeping={timekeeping} />;
  // The saved-copy warning must sit above the visit view too: a reopen at a
  // persisted ?visit= URL lands here, never on the route list.
  const savedNotice = notice && !error && <div role="status" className="tf-alert">{notice}<div><button type="button" className="tf-button" onClick={onRetry} disabled={loading || refreshing}>Try again</button></div></div>;
  if (visit) return <div className="tf-page">{savedNotice}{visit}</div>;
  const completed = stops.filter((stop) => stop.services.every((service) => service.status === 'completed')).length;
  const openCount = onSiteStopsOf(stops).length;
  const serviceCount = stops.reduce((count, stop) => count + stop.services.length, 0);
  // Phone: schedule changes, up next, time clock, route, follow-through, in
  // that order. Computer: up next + route on the left, the rest on the right
  // (tech-field.css .tf-today-grid; approved mockup 2026-10-03).
  return (
    <div className="tf-page">
      <TodayHeading loading={loading} refreshing={refreshing} error={error} completed={completed} stops={stops} serviceCount={serviceCount} openCount={openCount} onRetry={onRetry} />
      {onboarding}
      {rainChance >= 40 && <div className="tf-alert"><CloudRain size={18} aria-hidden="true" /> {rainChance}% rain today</div>}
      {error && <div role="alert" className="tf-alert tf-error">{error}<div><button type="button" className="tf-button" onClick={onRetry}>Retry route</button></div></div>}
      {savedNotice}
      {reminders}
      <UnfinishedPriorVisitsStrip visits={unfinishedPriorVisits} />
      {backgroundHolds}
      {heldVisits}
      {!loading && !error && stops.length > 0 && <div className="tf-progress" aria-hidden="true">{stops.map((stop) => <span key={stop.key} className={stop.services.every((s) => s.status === 'completed') ? 'done' : stop.key === nextStop?.key ? 'current' : stop.services.some((s) => s.status === 'on_site') ? 'open' : ''} />)}</div>}
      <div className="tf-today-grid">
        <RouteColumn loading={loading} error={error} stops={stops} inlineReminders={inlineReminders} onReminderStatusChange={onReminderStatusChange} onEditReminder={onEditReminder} reminderBusyId={reminderBusyId} nextStop={nextStop} completed={completed} onOpen={onOpen} busy={busy} toolGaps={toolGaps} />
        <SideColumn handoffCards={handoffCards} scheduleChanges={scheduleChanges} truckCheck={truckCheck} timeClock={timeClock} hideTimeClock={hideTimeClock} followThrough={followThrough} />
      </div>
    </div>
  );
}
