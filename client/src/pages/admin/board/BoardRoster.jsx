// admin-ui-standard: v1
// Board's roster: where each technician is, and today's visits nobody has yet.
import { useEffect, useState } from 'react';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { formatTimeWindow } from '../../../components/schedule/timeWindow';
import { ActionFeedback, Button, cn } from '../../../components/ui';

const STATUS = { en_route: 'en route', driving: 'driving', on_site: 'on site', wrapping_up: 'wrapping up', break: 'on break' };
const MOVING = ['en_route', 'driving'];
const OVER = ['completed', 'skipped', 'no_show', 'cancelled'];
const OLD_GPS_MINUTES = 5;

const street = (job) => String(job?.address || '').split(',')[0];
const startOf = (job) => job.window_start || '99';

// "On site, 1204 Sample St", "En route, 12 min", "Out". Someone marked out while at a stop is still finishing it.
function whereabouts(tech, job) {
  const stop = street(job);
  if (tech.out_today) return tech.status === 'on_site' && stop ? `Out, still at ${stop}` : 'Out';
  const minutes = MOVING.includes(tech.status) && tech.eta_minutes != null && `${tech.eta_minutes} min`;
  const doing = STATUS[tech.status] || (tech.off_today ? null : 'idle');
  const words = [tech.off_today && 'off', doing, minutes || stop].filter(Boolean).join(', ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// The minutes to a stop come from the last position, so an old one is said.
function oldGps(tech, now) {
  if (tech.out_today || !MOVING.includes(tech.status)) return null;
  const minutes = tech.location_updated_at ? Math.floor((now - new Date(tech.location_updated_at)) / 60000) : Infinity;
  if (minutes <= OLD_GPS_MINUTES) return null;
  if (minutes === Infinity) return 'No GPS';
  return `GPS is ${minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} hr`} old`;
}

// The map gives a visit to the row its pin is dropped on (`data-tech-card-id`, read by DispatchMap). One who is out takes none.
function TechnicianRow({ tech, job, now, dragging, onOpen }) {
  const old = oldGps(tech, now);
  const target = tech.out_today ? {} : { 'data-tech-card-id': tech.id, className: cn(dragging && 'ring-2 ring-inset ring-waves-blue') };
  return (
    <OpenRow {...target} name={tech.name} onOpen={onOpen}
      note={<>{whereabouts(tech, job)}{old && <span className="block text-alert-fg">{old}</span>}</>} />
  );
}

function UnassignedRow({ job, onOpen }) {
  const name = job.customer_name || street(job) || 'Customer';
  return (
    <OpenRow name={name} note={formatTimeWindow(job.window_start, job.window_end) || 'Any time'}
      action={<Button aria-label={`Assign ${name}`} onClick={onOpen} className="shrink-0">Assign</Button>} />
  );
}

export default function BoardRoster({ techs, jobs, jobsById, dragging, onOpenTech, onOpenJob, className }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(clock);
  }, []);
  const unassigned = jobs.filter((job) => !job.technician_id && !OVER.includes(job.status)).sort((a, b) => startOf(a).localeCompare(startOf(b)));
  if (!techs.length && !unassigned.length) return <ActionFeedback className={className}>No technicians and no unassigned visits.</ActionFeedback>;
  return (
    <div className={cn('space-y-5', className)}>
      {techs.length > 0 && (
        <RowCard title="Technicians">
          {techs.map((tech) => (
            <TechnicianRow key={tech.id} tech={tech} job={jobsById.get(tech.current_job_id)} now={now} dragging={dragging} onOpen={() => onOpenTech(tech.id)} />
          ))}
        </RowCard>
      )}
      {unassigned.length > 0 && (
        <RowCard title="Unassigned">
          {unassigned.map((job) => <UnassignedRow key={job.id} job={job} onOpen={() => onOpenJob(job.id)} />)}
        </RowCard>
      )}
    </div>
  );
}
