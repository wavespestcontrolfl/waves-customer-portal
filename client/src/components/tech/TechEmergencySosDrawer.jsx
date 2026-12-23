// admin-ui-standard: v1
import useEmergencySosOutbox from '../../hooks/useEmergencySosOutbox';
import { Button, Sheet, SheetBody, SheetHeader } from '../ui';
import EmergencyContactsView from './EmergencyContactsView';

// The same emergency screen as Quick Links, in the admin side panel. Opened from Today. The outbox stays here so an unsent alert outlives a closed panel.
export default function TechEmergencySosDrawer({ open, onClose, serviceId = null, reporterId = null }) {
  const outbox = useEmergencySosOutbox({ active: open, reporterId, serviceId });

  return (
    <Sheet open={open} onClose={onClose} width="lg" ariaLabel="Emergency">
      <SheetHeader>
        <h2 className="m-0 text-18 font-semibold text-zinc-900">Emergency</h2>
        <Button variant="ghost" density="comfortable" className="min-h-12" onClick={onClose}>Close</Button>
      </SheetHeader>
      <SheetBody>
        <EmergencyContactsView active={open} serviceId={serviceId} reporterId={reporterId} outbox={outbox} />
      </SheetBody>
    </Sheet>
  );
}
