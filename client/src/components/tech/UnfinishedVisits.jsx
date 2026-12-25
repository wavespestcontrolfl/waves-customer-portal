import { useEffect, useState } from 'react';
import { Clock } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import useReadAgain from '../../hooks/useReadAgain';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString, formatETDateOnly } from '../../lib/timezone';
import { formatTimeWindow } from '../schedule/timeWindow';
import { appointmentUrl, finishVisitUrl } from '../schedule/visitActions';
import { NoticeButtons, NoticeCard } from './TechNoticeCards';

const RECHECK_MS = 60000;

const SHOWN = 3;

// The stop a technician is at comes before those only marked on the way.
const inOrder = (visits) => [...visits.filter((v) => v.status === 'on_site'), ...visits.filter((v) => v.status === 'en_route')];

// No X: it leaves when the visit is finished.
function UnfinishedCard({ visit, busy }) {
  const navigate = useNavigate();
  return (
    <NoticeCard icon={Clock} tone="warn" kind="Unfinished visit" title={visit.customerName}
      time={formatETDateOnly(visit.scheduledDate, { weekday: 'short', month: 'short', day: 'numeric' })}
      lines={[
        [visit.status === 'on_site' ? 'Marked on site' : 'Marked en route', formatTimeWindow(visit.windowStart)].filter(Boolean).join(' · '),
        [visit.serviceType, visit.addressLine1].filter(Boolean).join(' · '),
      ]}>
      <NoticeButtons label={visit.customerName} busy={busy} actions={[
        { key: 'finish', label: 'Finish', run: () => navigate(finishVisitUrl(visit.id, visit.scheduledDate)) },
        { key: 'open', label: 'Open', run: () => navigate(appointmentUrl(visit.id, visit.scheduledDate)) },
      ]} />
    </NoticeCard>
  );
}

// One alert card per visit left open on an earlier day.
export function UnfinishedPriorVisitsStrip({ visits = [], busy = false }) {
  const [showAll, setShowAll] = useState(false);
  if (!Array.isArray(visits) || !visits.length) return null;
  const ordered = inOrder(visits);
  const shown = showAll ? ordered : ordered.slice(0, SHOWN);
  return (
    <section className="tf-notice-stack" aria-label="Unfinished visits from prior days">
      {shown.map((visit) => <UnfinishedCard key={visit.id} visit={visit} busy={busy} />)}
      {ordered.length > shown.length && <button type="button" className="tf-button tf-primary" aria-label={`Load ${ordered.length - shown.length} more unfinished`} onClick={() => setShowAll(true)}>Load</button>}
    </section>
  );
}

// The same visits for the page that does not read the route itself. The server sends a technician
// their own visits only; `onDay` gets today's from the same read (null when it failed) and when that read began. It is read again while something is still open, so a finished visit leaves.
export default function useUnfinishedVisits(onDay) {
  const [visits, setVisits] = useState([]);
  const [checks, setChecks] = useState(0);
  const [round, failed] = useReadAgain();
  const waiting = visits.length > 0;
  useEffect(() => {
    let live = true;
    const readAt = Date.now();
    adminFetch(`/admin/schedule?date=${etDateString()}`)
      .then((d) => {
        if (!live) return;
        setVisits(Array.isArray(d?.unfinishedPriorVisits) ? d.unfinishedPriorVisits : []);
        onDay?.(Array.isArray(d?.services) ? d.services : [], readAt);
      })
      .catch((err) => { if (live) { onDay?.(null, readAt); failed(err); } }); // keep what is known
    return () => { live = false; };
  }, [checks, round, failed, onDay]);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(() => { if (!document.hidden) setChecks((n) => n + 1); }, RECHECK_MS);
    return () => clearInterval(timer);
  }, [waiting]);
  return inOrder(visits);
}
