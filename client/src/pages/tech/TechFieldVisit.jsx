import { ArrowLeft, MapPin, Navigation } from 'lucide-react';
import { stopStatusLabel, TERMINAL_STATUSES, visitActionService } from './routeStops';
import { stopDirectionsHref } from '../../lib/directionsHref';
import GateNavigationPanel from '../../components/tech/GateNavigationPanel';

function RouteError({ error, busy, onRetry }) {
  return <div className="tf-alert tf-error" role="alert">{error}{busy && <p role="status">Current action is still in progress.</p>}<div><button type="button" className="tf-button" onClick={onRetry}>Retry route</button></div></div>;
}

// The visit job card (product checks, mix amounts, label limits, Order more)
// opens from the Today visit (owner 2026-11-04); without a handler there is no button.
// The card is per scheduled service, so a grouped stop (pest and lawn at one home)
// gets one button for each member, named by its service.
function JobCardButtons({ services, onJobCard }) {
  if (!onJobCard) return null;
  if (services.length <= 1) return <button type="button" className="tf-button" onClick={() => onJobCard(services[0])}>Job card</button>;
  return services.map((row) => {
    const name = row.serviceTypeDisplay || row.serviceType || row.service_type || 'Service';
    return <button key={row.id} type="button" className="tf-button" onClick={() => onJobCard(row)}>Job card: {name}</button>;
  });
}

function VisitActionButtons({ stop, service, requested, status, outOfSync, liveCount, pending, onEnRoute, onSite, onSync, onMove, onManage, onJobCard }) {
  return (
    <div className="tf-actions">
      {service.address && <a className="tf-button" href={stopDirectionsHref(service)} target="_blank" rel="noopener noreferrer"><Navigation aria-hidden="true" />Directions</a>}
      {!outOfSync && ['pending', 'confirmed', 'rescheduled'].includes(status) && <button type="button" className="tf-button" disabled={pending} onClick={() => onEnRoute(service.id)}>En route</button>}
      {!outOfSync && status === 'en_route' && <button type="button" className="tf-button" disabled={pending} onClick={() => onSite(service.id)}><MapPin aria-hidden="true" />On site</button>}
      {outOfSync && <button type="button" className="tf-button" disabled={pending} onClick={() => onSync(stop)}>Sync stop</button>}
      {liveCount > 0 && <button type="button" className="tf-button" disabled={pending} onClick={() => onMove(service)}>Quick Move</button>}
      {onManage && <button type="button" className="tf-button" disabled={pending} onClick={() => onManage(requested)}>Manage</button>}
      <JobCardButtons services={stop.services} onJobCard={onJobCard} />
    </div>
  );
}

export default function TechFieldVisit({ stop, targetService = null, loading, error, onBack, onRetry, busy, enRouteState, onSiteState, onEnRoute, onSite, onSync, onMove, onManage = null, onJobCard, arrivalBanner = null, backgroundHolds, children }) {
  const back = <button type="button" className="tf-button" onClick={onBack} disabled={busy}><ArrowLeft aria-hidden="true" />Today</button>;
  const routeError = error && <RouteError error={error} busy={busy} onRetry={onRetry} />;
  if (loading) return <>{back}<p role="status">Loading visit…</p></>;
  if (error && !busy) return <>{back}{routeError}</>;
  if (!stop) return <>{back}<div className="tf-card tf-card-main"><h1>Visit unavailable</h1><p>This stop is no longer on your assigned route for today.</p><button type="button" className="tf-button" onClick={onRetry}>Refresh route</button></div></>;

  const requested = targetService || stop.primary;
  const live = stop.services.filter((row) => !TERMINAL_STATUSES.has(row.status));
  // Preserve exact target for appointment details (Manage), while keeping route-level actions on a live member once requested completes.
  const service = visitActionService(stop, targetService);
  const status = service.status;
  const feedback = [onSiteState, enRouteState].find((state) => state.serviceId === service.id && state.message);
  const pending = !!(enRouteState.pendingId || onSiteState.pendingId);
  const outOfSync = live.some((row) => ['on_site', 'en_route'].includes(row.status))
    && live.some((row) => row.status !== status || (row.trackState && service.trackState && row.trackState !== service.trackState));
  return <>
    {back}
    {routeError}
    {/* Keep pending contact state mounted while stale visit controls are hidden. */}
    <div hidden={Boolean(error)}>
    {arrivalBanner}
    <div className="tf-section-title"><p className="tf-muted">{stopStatusLabel(stop)}</p><h1>{service.customerName || service.customer_name || 'Current visit'}</h1><p className="tf-muted">{service.address}</p></div>
    <div className="tf-tags">{stop.services.map((row) => <span key={row.id} className="tf-tag">{row.serviceTypeDisplay || row.serviceType || row.service_type || 'Service'} · {(row.status || 'pending').replace(/_/g, ' ')}</span>)}</div>
    <VisitActionButtons
      stop={stop} service={service} requested={requested} status={status}
      outOfSync={outOfSync} liveCount={live.length} pending={pending}
      onEnRoute={onEnRoute} onSite={onSite} onSync={onSync}
      onMove={onMove} onManage={onManage} onJobCard={onJobCard}
    />
    <GateNavigationPanel service={service} />
    {pending && <p role="status">Updating visit…</p>}
    {feedback && <p role="status" className={`tf-alert ${feedback.isError ? 'tf-error' : ''}`}>{feedback.message}</p>}
    {backgroundHolds}
    {children}
    </div>
  </>;
}
