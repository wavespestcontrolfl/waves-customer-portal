// admin-ui-standard: v1
// Who the booking rules would give each of today's visits nobody has, and the driving it adds to their day.
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList from '../followUps/useOfficeList';
import { OVER } from './whereabouts';

const readToday = () => adminFetch('/admin/schedule/unassigned?today=true').then(({ visits }) => visits);

/** { [jobId]: "Matt, 9 min more" }. One nobody can take, or not known, is left out. Read again when a visit is added, moved or given out, and when a
 *  technician is out or back. */
export function useClosest(jobs, routes) {
  const waiting = jobs.some((job) => !job.technician_id && !OVER.includes(job.status));
  const version = [
    ...jobs.map((job) => [job.id, job.technician_id, job.window_start, OVER.includes(job.status)]), ...routes.map(({ tech }) => [tech.id, tech.out_today, tech.off_today]),
  ].map((facts) => facts.join(' ')).sort().join();
  const { data } = useOfficeList(waiting ? readToday : null, version);
  const words = ({ suggestedId, addedMinutes }) => {
    const name = routes.find((route) => route.tech.id === suggestedId && !route.tech.out_today)?.name;
    return name && addedMinutes != null ? `${name}, ${addedMinutes} min more` : name;
  };
  return Object.fromEntries((data || []).flatMap((visit) => visit.visitIds.map((id) => [id, words(visit)])));
}
