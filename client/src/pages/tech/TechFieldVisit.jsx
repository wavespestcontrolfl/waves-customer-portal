import { ArrowLeft, MapPin, Navigation } from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import EmailBouncedNote from '../../components/schedule/EmailBouncedNote';
import FirstVisitCheck from '../../components/tech/FirstVisitCheck';
import { stopEmailBounced, stopPropertyAlerts, stopStatusLabel, TERMINAL_STATUSES, visitActionService } from './routeStops';
import { stopDirectionsHref } from '../../lib/directionsHref';
import GateNavigationPanel from '../../components/tech/GateNavigationPanel';
import VisitSopButtons from '../../components/protocols/VisitSop';
import { useTechBasePath } from '../../components/tech/techBasePath';

const isLawn = (service) => /lawn/i.test(service.serviceTypeDisplay || service.serviceType || service.service_type || '');

// The lawn how-to guides, for a stop with a lawn service. The guide page returns to this visit.
function GuidesButton({ busy }) {
  const navigate = useNavigate();
  const base = useTechBasePath();
  const [searchParams] = useSearchParams();
  const open = () => navigate(`${base}/reference?section=articles&visit=${encodeURIComponent(searchParams.get('visit'))}`);
  return <button type="button" className="tf-button tf-btn-outline" disabled={busy} onClick={open}>Guides</button>;
}

function RouteError({ error, busy, onRetry }) {
  return <div className="tf-alert tf-error" role="alert">{error}{busy && <p role="status">Current action is still in progress.</p>}<div><button type="button" className="tf-button" onClick={onRetry}>Retry</button></div></div>;
}

// The visit job card (product checks, mix amounts, label limits, order list)
// opens from the Today visit (owner 2026-11-04); without a handler there is no button.
// The card is per scheduled service, so a grouped stop (pest and lawn at one home)
// gets one button for each member, named by its service.
function JobCardButtons({ services, onJobCard }) {
  if (!onJobCard) return null;
  if (services.length <= 1) return <button type="button" className="tf-button tf-btn-outline" aria-label="Job card" onClick={() => onJobCard(services[0])}>Job</button>;
  return services.map((row) => {
    const name = row.serviceTypeDisplay || row.serviceType || row.service_type || 'Service';
    return <button key={row.id} type="button" className="tf-button tf-btn-outline" onClick={() => onJobCard(row)}>Job: {name}</button>;
  });
}

function VisitHeading({ stop, service }) {
  return (
    <>
      <div className="tf-visit-head">
        {stop.services.length > 1 && <p className="tf-muted">{stopStatusLabel(stop)}</p>}
        <h1>{service.customerName || service.customer_name || 'Current visit'}</h1>
        <p className="tf-muted">{service.address}</p>
      </div>
      <div className="tf-tags">{stop.services.map((row) => <span key={row.id} className="tf-tag">{row.serviceTypeDisplay || row.serviceType || row.service_type || 'Service'} · {(row.status || 'pending').replace(/_/g, ' ')}</span>)}</div>
    </>
  );
}

function VisitAlerts({ stop }) {
  return stopPropertyAlerts(stop).map((alert, index) => (
    <div key={index} className={`tf-alert ${alert?.type === 'chemical' ? 'tf-error' : ''}`}>
      {alert?.type === 'access' && <strong className="tf-alert-title">Access</strong>}
      <div>{typeof alert === 'string' ? alert : alert.text}</div>
    </div>
  ));
}

function primaryVisitAction({ stop, service, status, outOfSync, pending, onEnRoute, onSite, onSync }) {
  if (outOfSync) return <button type="button" className="tf-button tf-primary" disabled={pending} onClick={() => onSync(stop)}>Sync</button>;
  if (['pending', 'confirmed', 'rescheduled'].includes(status)) return <button type="button" className="tf-button tf-primary" disabled={pending} onClick={() => onEnRoute(service.id)}>En route</button>;
  if (status === 'en_route') return <button type="button" className="tf-button tf-primary" disabled={pending} onClick={() => onSite(service.id)}><MapPin aria-hidden="true" />On site</button>;
  return null;
}

function VisitActionButtons({ stop, service, requested, status, outOfSync, liveCount, pending, busy, onEnRoute, onSite, onSync, onMove, onManage, onJobCard, onProtocols }) {
  const directions = service.address ? <a className="tf-button tf-btn-outline" href={stopDirectionsHref(service)} target="_blank" rel="noopener noreferrer"><Navigation aria-hidden="true" />Directions</a> : null;
  const primary = primaryVisitAction({ stop, service, status, outOfSync, pending, onEnRoute, onSite, onSync });
  const hasSecondary = liveCount > 0 || Boolean(onManage) || Boolean(onJobCard);
  return (
    <>
      {(directions || primary) && (
        <div className={`tf-actions${directions && primary ? ' tf-actions-pair' : ''}`}>
          {directions}
          {primary}
        </div>
      )}
      {hasSecondary && (
        <div className="tf-actions">
          {liveCount > 0 && <button type="button" className="tf-button tf-btn-outline" disabled={pending} onClick={() => onMove(service)}>Move</button>}
          {onManage && <button type="button" className="tf-button tf-btn-outline" disabled={pending} onClick={() => onManage(requested)}>Manage</button>}
          <JobCardButtons services={stop.services} onJobCard={onJobCard} />
        </div>
      )}
      {onProtocols && (
        <div className="tf-actions">
          {onJobCard && <VisitSopButtons services={stop.services} />}
          <button type="button" className="tf-button tf-btn-protocols" disabled={busy} onClick={onProtocols}>Protocols</button>
          {stop.services.some(isLawn) && <GuidesButton busy={busy} />}
        </div>
      )}
    </>
  );
}

export default function TechFieldVisit({ stop, targetService = null, loading, error, onBack, onRetry, busy, enRouteState, onSiteState, onEnRoute, onSite, onSync, onMove, onManage = null, onJobCard, onProtocols, arrivalBanner = null, backgroundHolds, onWrongHouse, children }) {
  const back = <button type="button" className="tf-button tf-back-btn" onClick={onBack} disabled={busy}><ArrowLeft aria-hidden="true" />Today</button>;
  const routeError = error && <RouteError error={error} busy={busy} onRetry={onRetry} />;
  if (loading) return <>{back}<p role="status">Loading visit…</p></>;
  if (error && !busy) return <>{back}{routeError}</>;
  if (!stop) return <>{back}<div className="tf-card tf-card-main"><h1>Visit unavailable</h1><p>This stop is no longer on your assigned route for today.</p><button type="button" className="tf-button" onClick={onRetry}>Refresh</button></div></>;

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
    <section className="tf-card tf-card-main">
      <VisitHeading stop={stop} service={service} />
      <FirstVisitCheck key={service.id} service={service} onChanged={onWrongHouse} />
      <VisitAlerts stop={stop} />
      <EmailBouncedNote bounced={stopEmailBounced(stop)} className="tf-alert" />
      <VisitActionButtons
        stop={stop} service={service} requested={requested} status={status}
        outOfSync={outOfSync} liveCount={live.length} pending={pending} busy={busy}
        onEnRoute={onEnRoute} onSite={onSite} onSync={onSync}
        onMove={onMove} onManage={onManage} onJobCard={onJobCard} onProtocols={onProtocols}
      />
      <GateNavigationPanel service={service} />
    </section>
    {pending && <p role="status">Updating visit…</p>}
    {feedback && <p role="status" className={`tf-alert ${feedback.isError ? 'tf-error' : ''}`}>{feedback.message}</p>}
    {backgroundHolds}
    {children}
    </div>
  </>;
}
