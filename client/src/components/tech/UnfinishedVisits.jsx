import { useEffect, useState } from 'react';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString, formatETDateOnly } from '../../lib/timezone';
import { formatTimeWindow } from '../schedule/timeWindow';

const RECHECK_MS = 60000;

export function UnfinishedPriorVisitsStrip({ visits = [] }) {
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
                  <strong>{badge}</strong> · {[formatETDateOnly(visit.scheduledDate, { weekday: 'short', month: 'short', day: 'numeric' }), formatTimeWindow(visit.windowStart)].filter(Boolean).join(' · ')}
                </span>
                <strong>{visit.customerName}</strong>
                <span className="tf-muted">{visit.serviceType}{visit.addressLine1 ? ` · ${visit.addressLine1}` : ''}</span>
              </span>
              <a className="tf-button tf-primary" style={{ width: 'auto', flex: 'none' }} href={href}>Finish</a>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// The same list for the pages that do not read the route themselves. The server sends a technician
// their own visits only. It is read again while something is still open, so a finished visit leaves.
export default function UnfinishedVisits() {
  const [visits, setVisits] = useState([]);
  const [checks, setChecks] = useState(0);
  const waiting = visits.length > 0;
  useEffect(() => {
    let live = true;
    adminFetch(`/admin/schedule?date=${etDateString()}`)
      .then((d) => { if (live) setVisits(Array.isArray(d?.unfinishedPriorVisits) ? d.unfinishedPriorVisits : []); })
      .catch(() => {}); // keep what is known
    return () => { live = false; };
  }, [checks]);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(() => { if (!document.hidden) setChecks((n) => n + 1); }, RECHECK_MS);
    return () => clearInterval(timer);
  }, [waiting]);
  return <UnfinishedPriorVisitsStrip visits={visits} />;
}
