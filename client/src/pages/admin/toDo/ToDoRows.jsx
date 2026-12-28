// admin-ui-standard: v1
// What waits for a technician, one row each: the button does it. A row leaves when its work is done.
import { Link } from 'react-router-dom';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { appointmentUrl, finishVisitUrl } from '../../../components/schedule/visitActions';
import { onboardingLink } from '../../../components/staffDocuments/OnboardingCard';
import { TRUCK_CHECK_LINK, TRUCK_PHOTOS_LINK } from '../../../components/tech/TechTruckCheckCard';
import { Button, buttonStyles } from '../../../components/ui';
import { formatETDateOnly } from '../../../lib/timezone';

const shortDay = (day) => formatETDateOnly(day, { month: 'short', day: 'numeric' });

function Go({ label, name, to }) {
  return <Link to={to} aria-label={`${label} ${name}`} className={buttonStyles({ density: 'comfortable', className: 'shrink-0 no-underline' })}>{label}</Link>;
}

export default function ToDoRows({ visits, week, documents, truckDue, photosDue, busy, onSign }) {
  if (![visits.length, week, documents.length, truckDue, photosDue].some(Boolean)) return null;
  return (
    <RowCard>
      {visits.map(({ id, customerName, scheduledDate }) => (
        <OpenRow key={id} name={customerName || 'Customer'} note={`Not closed out, ${shortDay(scheduledDate)}`} to={appointmentUrl(id, scheduledDate)}
          action={<Go label="Close" name={customerName || 'visit'} to={finishVisitUrl(id, scheduledDate)} />} />
      ))}
      {week && (
        <OpenRow name="Timecard" note={`Week of ${shortDay(week.weekStart)}`}
          action={<Button className="shrink-0" aria-label="Sign timecard" disabled={busy} onClick={onSign}>Sign</Button>} />
      )}
      {documents.map((doc) => (
        <OpenRow key={doc.version_id} name={doc.title} action={<Go label="Sign" name={doc.title} to={onboardingLink(doc)} />} />
      ))}
      {truckDue && <OpenRow name="Truck check" action={<Go label="Check" name="truck" to={TRUCK_CHECK_LINK} />} />}
      {photosDue && <OpenRow name="Truck photos" action={<Go label="Take" name="truck photos" to={TRUCK_PHOTOS_LINK} />} />}
    </RowCard>
  );
}
