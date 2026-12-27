// admin-ui-standard: v1
// Under the map of everyone: each technician with their next stop, and today's visits nobody has yet.
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { formatTimeWindow } from '../../../components/schedule/timeWindow';
import { ActionFeedback, Button, cn } from '../../../components/ui';
import TechPhoto from '../../../components/dispatch/TechPhoto';
import Arrival from './Arrival';
import { timeOf } from './routes';
import { OVER, byTime, customerOf, oldGps, useClock, whereabouts } from './whereabouts';

const ON_THE_WAY = ['idle', 'en_route', 'driving'];

// Where they are is said when their next stop does not tell it: they are at another one, off, out or done.
function RowNote({ tech, next, job, old }) {
  const elsewhere = !next || tech.out_today || tech.off_today || !ON_THE_WAY.includes(tech.status);
  return (
    <>
      {elsewhere && <span className="block">{whereabouts(tech, job)}</span>}
      {next && <span className="block">{timeOf(next.job)} {customerOf(next.job)}</span>}
      {old && <span className="block text-alert-fg">{old}</span>}
    </>
  );
}

// The map gives a visit to the row its pin is dropped on (`data-tech-card-id`, read by DispatchMap). One who is out takes none.
function TechnicianRow({ route: { tech, name, color, next }, job, now, dragging, onOpen }) {
  const target = tech.out_today ? {} : { 'data-tech-card-id': tech.id, className: cn(dragging && 'ring-2 ring-inset ring-waves-blue') };
  return (
    <OpenRow {...target} picture={<TechPhoto tech={tech} color={color} />} name={name} onOpen={onOpen}
      note={<RowNote tech={tech} next={next} job={job} old={oldGps(tech, now)} />} value={next && <Arrival stop={next} />} />
  );
}

function UnassignedRow({ job, onOpen }) {
  const name = customerOf(job);
  return (
    <OpenRow name={name} note={formatTimeWindow(job.window_start, job.window_end) || 'Any time'}
      action={<Button aria-label={`Assign ${name}`} onClick={onOpen} className="shrink-0">Assign</Button>} />
  );
}

export default function BoardRoster({ routes, jobs, jobsById, dragging, onOpenTech, onOpenJob }) {
  const now = useClock();
  const unassigned = jobs.filter((job) => !job.technician_id && !OVER.includes(job.status)).sort(byTime);
  if (!routes.length && !unassigned.length) return <ActionFeedback>No technicians and no unassigned visits.</ActionFeedback>;
  return (
    <div className="space-y-5">
      {routes.length > 0 && (
        <RowCard>
          {routes.map((route) => (
            <TechnicianRow key={route.tech.id} route={route} job={jobsById.get(route.tech.current_job_id)} now={now} dragging={dragging} onOpen={() => onOpenTech(route.tech.id)} />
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
