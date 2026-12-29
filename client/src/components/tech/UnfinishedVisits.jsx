import { useEffect, useState } from 'react';
import useReadAgain from '../../hooks/useReadAgain';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString } from '../../lib/timezone';

const RECHECK_MS = 60000;

// The stop a technician is at comes before those only marked on the way.
const inOrder = (visits) => [...visits.filter((v) => v.status === 'on_site'), ...visits.filter((v) => v.status === 'en_route')];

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
    // The first read joins the page's own read of the day.
    adminFetch(`/admin/schedule?date=${etDateString()}`, checks || round ? undefined : { dedup: true })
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
