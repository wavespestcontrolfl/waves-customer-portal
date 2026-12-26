// admin-ui-standard: v1
// Closeouts this phone saved but could not send, above the route, for whoever is signed in. One stays listed after its visit
// leaves the day on screen; Open brings back the sheet it was made in, to send it again or drop it.
import { OpenRow, RowCard } from '../../components/protocols/SheetRows';
import { ActionFeedback, Button, UiSurface } from '../../components/ui';
import useSavedFastCompletions, { savedAtLabel } from '../../hooks/useSavedFastCompletions';

const rowOf = (attempt, services) => services.find((service) => String(service.id) === attempt.serviceId)
  || { id: attempt.serviceId, serviceType: attempt.summary || 'Closeout', status: 'unknown', fastCompletionRecoveryOnly: true };

export default function SavedCloseouts({ operatorId, services, sheetOpen, onOpen }) {
  const saved = useSavedFastCompletions({ operatorId, schedule: services, openSheets: [sheetOpen] });
  if (sheetOpen || !saved.attempts.size) return null;
  const open = async (service) => {
    saved.rescanIfUnread();
    const { kind } = await saved.resolveTap(service) || {};
    if (kind) onOpen(service, kind);
  };
  return (
    <UiSurface density="comfortable" className="space-y-2 pb-3">
      <RowCard title="Not sent">
        {[...saved.attempts.values()].map((attempt) => {
          const service = rowOf(attempt, services);
          const name = service.customerName || service.serviceType;
          return <OpenRow key={attempt.serviceId} name={name} note={[service.customerName && service.serviceType, savedAtLabel(attempt.storedAt)].filter(Boolean).join(', ')}
            action={<Button className="shrink-0" aria-label={`Open ${name}`} onClick={() => open(service)}>Open</Button>} />;
        })}
      </RowCard>
      {saved.readNotice && <ActionFeedback error>{saved.readNotice}</ActionFeedback>}
    </UiSurface>
  );
}
