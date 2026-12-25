// admin-ui-standard: v1
// Board's roster: where each technician is, and today's visits nobody has yet.
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { formatTimeWindow } from '../../../components/schedule/timeWindow';
import { ActionFeedback, Button, cn } from '../../../components/ui';
import { OVER, customerOf, oldGps, useClock, whereabouts } from './whereabouts';

const startOf = (job) => job.window_start || '99';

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
  const name = customerOf(job);
  return (
    <OpenRow name={name} note={formatTimeWindow(job.window_start, job.window_end) || 'Any time'}
      action={<Button aria-label={`Assign ${name}`} onClick={onOpen} className="shrink-0">Assign</Button>} />
  );
}

export default function BoardRoster({ techs, jobs, jobsById, dragging, onOpenTech, onOpenJob, className }) {
  const now = useClock();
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
