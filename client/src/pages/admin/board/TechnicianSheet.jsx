// admin-ui-standard: v1
// One technician on the Board, under the map of their route: ways to reach them, the stops they still have today, and marking them out.
// The board is live, so what a row says is always of now. Only the phone number is asked for here.
import { useCallback } from 'react';
import { Link } from 'react-router-dom';
import useStaffMessageLink from '../../../components/admin/useStaffMessageLink';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { ActionFeedback, buttonStyles } from '../../../components/ui';
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList from '../followUps/useOfficeList';
import Arrival from './Arrival';
import OutToday from './OutToday';
import { timeOf } from './routes';
import { customerOf, doing, oldGps, useClock } from './whereabouts';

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

function StopRow({ stop, onOpen }) {
  const { job } = stop;
  const name = customerOf(job);
  return (
    <OpenRow picture={<span className="w-12 shrink-0 font-semibold u-nums">{timeOf(job)}</span>} name={name} note={job.service_type}
      value={<Arrival stop={stop} />} onOpen={onOpen} />
  );
}

// Off, on a break or with nothing left: no stop below says it. Out says so itself.
function Standing({ tech, stops }) {
  if (tech.out_today || (stops.length && !tech.off_today && tech.status !== 'break')) return null;
  return <RowCard><OpenRow name={doing(tech)} /></RowCard>;
}

export default function TechnicianSheet({ route: { tech, stops }, onOpenJob, onAbsenceChanged }) {
  const { data, failed, read } = useOfficeList(useCallback(() => readTechnician(tech.id), [tech.id]));
  const old = oldGps(tech, useClock());
  const list = stops.length > 0 && (
    <RowCard key="stops">{stops.map((stop) => <StopRow key={stop.job.id} stop={stop} onOpen={() => onOpenJob(stop.job.id)} />)}</RowCard>
  );
  const out = <OutToday key="out" tech={tech} onChanged={onAbsenceChanged} />;
  return (
    <div className="space-y-5">
      <Reach tech={tech} phone={data?.phone} />
      {failed && !data && <ActionFeedback error onRetry={read}>The phone number did not load.</ActionFeedback>}
      {old && <ActionFeedback error>{old}</ActionFeedback>}
      <Standing tech={tech} stops={stops} />
      {tech.out_today ? [out, list] : [list, out]}
    </div>
  );
}
