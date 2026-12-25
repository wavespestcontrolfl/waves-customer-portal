// admin-ui-standard: v1
// One technician on the Board: ways to reach them, where they are, and the stops they still have today. The board is live, so what a
// row says is always of now. Only the phone number and the order of the stops are asked for.
import { useCallback } from 'react';
import { Link } from 'react-router-dom';
import useStaffMessageLink from '../../../components/admin/useStaffMessageLink';
import { InfoSheet, OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { formatTimeWindow } from '../../../components/schedule/timeWindow';
import { ActionFeedback, buttonStyles } from '../../../components/ui';
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList from '../followUps/useOfficeList';
import OutToday from './OutToday';
import { OVER, byTime, customerOf, doing, oldGps, stopOf, street, useClock } from './whereabouts';

const readTechnician = (id) => adminFetch(`/admin/dispatch/techs/${id}`);

const BUTTON = buttonStyles({ variant: 'primary', density: 'comfortable', className: 'no-underline' });

function Reach({ tech, phone }) {
  const message = useStaffMessageLink()(tech.id);
  if (!message && !phone) return null;
  return (
    <div className="grid auto-cols-fr grid-flow-col gap-2">
      {message && <Link to={message} className={BUTTON}>Message</Link>}
      {phone && <a href={`tel:${phone.replace(/[^\d+]/g, '')}`} className={BUTTON}>Call</a>}
    </div>
  );
}

function Now({ tech, stop, onOpenJob }) {
  const old = oldGps(tech, useClock());
  const place = stop && [stop.customer_name, street(stop)].filter(Boolean).join(', ');
  return (
    <RowCard title="Now">
      <OpenRow name={doing(tech)} onOpen={stop ? () => onOpenJob(stop.id) : undefined}
        note={(place || old) && <>{place}{old && <span className="block text-alert-fg">{old}</span>}</>} />
    </RowCard>
  );
}

// The stops still to come after the one they are at, in the order of the route. While that is not known for each of them, by their times.
function comingStops(jobs, tech, stop, route = []) {
  const coming = jobs.filter((job) => job.technician_id === tech.id && job !== stop && !OVER.includes(job.status));
  const place = new Map(route.map(({ job_id: id }, index) => [id, index]));
  return coming.sort(coming.every((job) => place.has(job.id)) ? (a, b) => place.get(a.id) - place.get(b.id) : byTime);
}

function Stops({ title, stops, onOpenJob }) {
  if (!stops.length) return null;
  return (
    <RowCard title={title}>
      {stops.map((job) => (
        <OpenRow key={job.id} name={customerOf(job)} value={formatTimeWindow(job.window_start, job.window_end) || 'Any time'} onOpen={() => onOpenJob(job.id)} />
      ))}
    </RowCard>
  );
}

export default function TechnicianSheet({ tech, jobs, jobsById, onOpenJob, onAbsenceChanged, onClose }) {
  // Read again when one of their stops comes, goes or changes.
  const theirs = jobs.filter((job) => job.technician_id === tech.id).map((job) => [job.id, job.status, job.window_start].join(' ')).join();
  const { data, failed, read } = useOfficeList(useCallback(() => readTechnician(tech.id), [tech.id]), theirs);
  const stop = stopOf(tech, jobsById.get(tech.current_job_id));
  const isOut = tech.out_today;
  // An order from before a failed read may be old.
  const coming = comingStops(jobs, tech, stop, failed ? [] : data?.route);
  const missing = [!data && 'phone number', coming.length > 1 && 'order of the stops'].filter(Boolean).join(' and ');
  const stops = <Stops key="stops" title={isOut ? 'Stops' : 'Next'} stops={coming} onOpenJob={onOpenJob} />;
  const out = <OutToday key="out" tech={tech} onChanged={onAbsenceChanged} />;
  return (
    <InfoSheet title={tech.name} swipeToClose={false} onClose={onClose}>
      <Reach tech={tech} phone={data?.phone} />
      {failed && missing && <ActionFeedback error onRetry={read}>The {missing} did not load.</ActionFeedback>}
      {(stop || !isOut) && <Now tech={tech} stop={stop} onOpenJob={onOpenJob} />}
      {isOut ? [out, stops] : [stops, out]}
    </InfoSheet>
  );
}
