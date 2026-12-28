// admin-ui-standard: v1
import { savedAtLabel } from '../../../hooks/useSavedFastCompletions';
import { appointmentUrl } from '../../../components/schedule/visitActions';

const dayOf = (value) => (value ? String(value).slice(0, 10) : null);

// A visit no list knows: today's, or one the server already has as closed. With no signal only its closeout is known.
function visitOf(id, visit) {
  const day = dayOf(visit?.scheduledDate);
  return {
    id, day, href: day ? appointmentUrl(id, day) : undefined,
    name: visit?.customerName || 'Closeout', service: visit?.serviceType, technician: visit?.technicianName, status: visit?.status,
  };
}

/** The open visits with the closeouts this phone saved but could not send: first in `recent`, whatever their age, and one row a visit. */
export default function withUnsent({ recent, older, noArrival }, attempts, visits) {
  const known = new Map([...recent, ...older, ...noArrival].map((row) => [String(row.id), row]));
  const unsent = [...attempts.values()].sort((a, b) => b.storedAt - a.storedAt).map(({ serviceId: id, storedAt }) => ({
    ...(known.get(id) || visitOf(id, visits[id])), unsent: true, savedAt: savedAtLabel(storedAt),
  }));
  const rest = (rows) => rows.filter((row) => !attempts.has(String(row.id)));
  return { recent: [...unsent, ...rest(recent)], older: rest(older), noArrival: rest(noArrival) };
}
