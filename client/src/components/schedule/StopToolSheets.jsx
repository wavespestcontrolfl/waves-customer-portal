// admin-ui-standard: v1
// Screens of the stop's More menu: visual notes, recap clips, the switch that offers treatment today and the no-show report.
import { useState } from 'react';
import { ActionFeedback, Button, Sheet, SheetBody, SheetHeader, Switch, UiSurface } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import TechRecapCapture from '../../pages/tech/TechRecapCapture';
import VisualNotesPanel from '../tech/VisualNotesPanel';
import '../tech/tech-field.css';

// A save under way holds the screen open: closing would hide whether it worked.
export function ToolSheet({ label, service, busy = false, onClose, children }) {
  const close = () => { if (!busy) onClose(); };
  return (
    <Sheet open swipeToClose={!busy} onClose={close} ariaLabel={label}>
      <UiSurface density="touch" className="flex min-h-0 flex-1 flex-col">
        <SheetHeader>
          <h2 className="m-0 min-w-0 text-18 font-semibold text-ink-primary [overflow-wrap:anywhere]">{service.customerName || label}</h2>
          <Button variant="ghost" disabled={busy} onClick={close}>Close</Button>
        </SheetHeader>
        <SheetBody className="tech-field !min-h-0">{children}</SheetBody>
      </UiSurface>
    </Sheet>
  );
}

export function VisualNotesSheet({ service, onClose }) {
  const [busy, setBusy] = useState(false);
  return <ToolSheet label="Visual notes" service={service} busy={busy} onClose={onClose}><VisualNotesPanel service={service} onBusyChange={setBusy} /></ToolSheet>;
}

// An upload goes on after the screen closes. `recovery` lives in the menu, so a clip that failed is still there to retry.
export function ClipsSheet({ service, staffId, recovery, onClose }) {
  return (
    <ToolSheet label="Clips" service={service} onClose={onClose}>
      <TechRecapCapture service={service} request={adminFetch} staffId={staffId} recoveryStore={recovery.store} recoveryRevision={recovery.revision} onRecoveryChange={recovery.onChange} />
    </ToolSheet>
  );
}

// Lets the customer's open estimate offer today as the first visit. Off until the technician turns it on.
export function TreatTodaySheet({ service, onChanged, onClose }) {
  const offer = service.onsiteTreatTodayOffer;
  const [on, setOn] = useState(offer.active === true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const change = async (enabled) => {
    setBusy(true);
    setError('');
    try {
      const saved = await adminFetch(`/admin/schedule/${encodeURIComponent(service.id)}/onsite-treat-today`, {
        method: 'POST', body: JSON.stringify({ estimateId: offer.estimateId, enabled }),
      });
      setOn(saved.active === true);
      onChanged?.();
    } catch (err) {
      setError(err.message || 'That did not save. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <ToolSheet label="Treat today" service={service} busy={busy} onClose={onClose}>
      <Switch id="treat-today" label="Offer treatment today" checked={on} disabled={busy} onChange={change} />
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </ToolSheet>
  );
}

// Tells the office that nobody was home. The visit, the card on file and the customer are untouched.
export function NoShowSheet({ service, onClose }) {
  const [busy, setBusy] = useState(false);
  const [told, setTold] = useState(false);
  const [error, setError] = useState('');
  const tell = async () => {
    setBusy(true);
    setError('');
    try {
      await adminFetch(`/admin/schedule/${encodeURIComponent(service.id)}/no-show-report`, { method: 'POST' });
      setTold(true);
    } catch (err) {
      setError(err.message || 'That did not reach the office. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <ToolSheet label="No-show" service={service} busy={busy} onClose={onClose}>
      {told ? <ActionFeedback>The office knows. They decide what happens next.</ActionFeedback> : (
        <>
          <p className="m-0 mb-4 text-16 text-ink-primary">Nobody home? The customer is not told or charged.</p>
          <Button variant="primary" className="w-full !min-h-12" loading={busy} disabled={busy} onClick={tell}>Tell the office</Button>
        </>
      )}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </ToolSheet>
  );
}
