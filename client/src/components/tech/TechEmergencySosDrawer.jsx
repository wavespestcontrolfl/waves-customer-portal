import useEmergencySosOutbox from '../../hooks/useEmergencySosOutbox';
import EmergencyContactsView from './EmergencyContactsView';

// Offline-safe field shortcut mounted on Today (TechFieldShell).
// Shares the exact same non-customer data and reporter-scoped outbox as
// Messages -> Emergency. The drawer styles are local to the field workspace.
export default function TechEmergencySosDrawer({ open, onClose, serviceId = null, reporterId = null }) {
  const outbox = useEmergencySosOutbox({ active: open, reporterId, serviceId });

  if (!open) return null;

  return (
    <div className="tf-drawer-backdrop" role="dialog" aria-modal="true" aria-label="Emergency SOS">
      <div className="tf-drawer tf-sos-drawer">
        <div className="tf-drawer-head">
          <div>
            <strong>Emergency Contacts &amp; Chemical Index</strong>
            <div className="tf-muted">Eye flush: fresh-water tank or nearest hose spigot (never a mix tank)</div>
          </div>
          <button type="button" className="tf-button" onClick={onClose}>Close</button>
        </div>

        <div className="tf-drawer-body">
          <EmergencyContactsView
            variant="drawer"
            active={open}
            serviceId={serviceId}
            reporterId={reporterId}
            outbox={outbox}
          />
        </div>
      </div>
    </div>
  );
}
