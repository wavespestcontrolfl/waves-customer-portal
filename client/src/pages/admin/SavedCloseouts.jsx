// admin-ui-standard: v1
// Closeouts this phone saved but could not send, above a technician's route. One stays listed after its visit leaves the day on
// screen; Open brings back the sheet it was made in, to send it again or drop it. The office has them on the Follow-ups tab
// (`listed` off), whose Open comes here as ?savedCloseout=; the rows show here only when this phone could not read one, to tap again.
import { useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { OpenRow, RowCard } from '../../components/protocols/SheetRows';
import { ActionFeedback, Button, UiSurface } from '../../components/ui';
import useSavedFastCompletions, { savedAtLabel } from '../../hooks/useSavedFastCompletions';
import useSavedVisits from '../../hooks/useSavedVisits';

const rowOf = (id, services, offDay) => services.find((service) => String(service.id) === id)
  || { id, customerName: offDay[id]?.customerName, serviceType: offDay[id]?.serviceType || 'Closeout', status: 'unknown', fastCompletionRecoveryOnly: true };

// Opens the closeout a link names, once the day has loaded and the phone was read. One that is gone by then was sent or dropped.
function useLinkedCloseout({ ready, attempts, open }) {
  const [params, setParams] = useSearchParams();
  const id = params.get('savedCloseout');
  useEffect(() => {
    if (!id || !ready) return;
    const next = new URLSearchParams(params);
    next.delete('savedCloseout');
    setParams(next, { replace: true });
    if (attempts.has(id)) void open(id);
  }, [id, ready]);
}

export default function SavedCloseouts({ operatorId, services, sheetOpen, onOpen, listed = true, loading = false }) {
  const saved = useSavedFastCompletions({ operatorId, schedule: services, openSheets: [sheetOpen] });
  const offDay = useSavedVisits([...saved.attempts.keys()], services);
  const open = async (service) => {
    saved.rescanIfUnread();
    const { kind } = await saved.resolveTap(service) || {};
    if (kind) onOpen(service, kind);
  };
  useLinkedCloseout({ ready: !loading && !saved.checkPending, attempts: saved.attempts, open: (id) => open(rowOf(id, services, offDay)) });
  if (sheetOpen || !saved.attempts.size || !(listed || saved.readNotice)) return null;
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
