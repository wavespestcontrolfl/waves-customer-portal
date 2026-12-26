// admin-ui-standard: v1
// Closeouts this phone saved but could not send, above the route, for whoever is signed in. One stays listed after its visit
// leaves the day on screen; Open brings back the sheet it was made in, to send it again or drop it.
import { useEffect, useState } from 'react';
import { OpenRow, RowCard } from '../../components/protocols/SheetRows';
import { ActionFeedback, Button, UiSurface } from '../../components/ui';
import useSavedFastCompletions, { savedAtLabel } from '../../hooks/useSavedFastCompletions';
import { adminFetch } from '../../utils/admin-fetch';

// The customer and service of each saved visit that is not on the day on screen, by visit id. The phone's copy names neither.
// A visit it cannot read (no signal, or no longer this technician's) stays out, and is asked for again when the day reloads.
function useOffDayVisits(ids, services) {
  const [visits, setVisits] = useState({});
  const missing = ids.filter((id) => !visits[id] && !services.some((service) => String(service.id) === id)).join(',');
  useEffect(() => {
    if (!missing) return undefined;
    let active = true;
    adminFetch(`/admin/schedule/list?ids=${missing}&from=2000-01-01&status=all&limit=100`).then((data) => {
      if (active) setVisits((known) => ({ ...known, ...Object.fromEntries((data?.services || []).map((visit) => [String(visit.id), visit])) }));
    }).catch(() => { /* the row reads Closeout until a later read answers */ });
    return () => { active = false; };
  }, [missing, services]);
  return visits;
}

const rowOf = (id, services, offDay) => services.find((service) => String(service.id) === id)
  || { id, customerName: offDay[id]?.customerName, serviceType: offDay[id]?.serviceType || 'Closeout', status: 'unknown', fastCompletionRecoveryOnly: true };

export default function SavedCloseouts({ operatorId, services, sheetOpen, onOpen }) {
  const saved = useSavedFastCompletions({ operatorId, schedule: services, openSheets: [sheetOpen] });
  const offDay = useOffDayVisits([...saved.attempts.keys()], services);
  if (sheetOpen || !saved.attempts.size) return null;
  const open = async (service) => {
    saved.rescanIfUnread();
    const { kind } = await saved.resolveTap(service) || {};
    if (kind) onOpen(service, kind);
  };
  return (
    <UiSurface density="comfortable" className="space-y-2 pb-3">
      <RowCard title="Closeouts not sent">
        {[...saved.attempts.values()].map((attempt) => {
          const service = rowOf(attempt.serviceId, services, offDay);
          const name = service.customerName || service.serviceType;
          return <OpenRow key={attempt.serviceId} name={name} note={<>{service.customerName && <span className="block">{service.serviceType}</span>}{savedAtLabel(attempt.storedAt)}</>}
            action={<Button className="shrink-0" aria-label={`Open ${name}`} onClick={() => open(service)}>Open</Button>} />;
        })}
      </RowCard>
      {saved.readNotice && <ActionFeedback error>{saved.readNotice}</ActionFeedback>}
    </UiSurface>
  );
}
