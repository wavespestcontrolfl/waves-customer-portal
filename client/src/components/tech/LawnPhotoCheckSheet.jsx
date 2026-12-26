// The lawn photo check, opened from the stop's More menu: the photos taken before spraying and what the AI saw in them.
import { useEffect, useState } from 'react';
import { Button, Sheet, SheetBody, SheetHeader, UiSurface } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import LawnPreSprayPhotoCard from './LawnPreSprayPhotoCard';
import './tech-field.css';

export default function LawnPhotoCheckSheet({ service, onClose }) {
  const [earlier, setEarlier] = useState({ loaded: false, brief: null });
  const [busy, setBusy] = useState(false);
  // A check already done for this visit shows first. If it cannot be read, a new one can still be taken.
  useEffect(() => {
    let active = true;
    adminFetch(`/admin/schedule/${encodeURIComponent(service.id)}/visit-brief?peek=1`).catch(() => null)
      .then((answer) => { if (active) setEarlier({ loaded: true, brief: answer?.facts?.lawnPreSprayBrief?.photoBrief || null }); });
    return () => { active = false; };
  }, [service.id]);
  const close = () => { if (!busy) onClose(); };
  return (
    <Sheet open onClose={close} ariaLabel="Photo check">
      <UiSurface density="touch" className="flex min-h-0 flex-1 flex-col">
        <SheetHeader>
          <h2 className="m-0 min-w-0 text-18 font-semibold text-ink-primary [overflow-wrap:anywhere]">{service.customerName || 'Photo check'}</h2>
          <Button variant="ghost" disabled={busy} onClick={close}>Close</Button>
        </SheetHeader>
        <SheetBody className="tech-field !min-h-0">
          {earlier.loaded
            ? <LawnPreSprayPhotoCard service={service} request={adminFetch} initialBrief={earlier.brief} startOpen onBusyChange={setBusy} />
            : <p role="status" className="m-0 text-14">Loading…</p>}
        </SheetBody>
      </UiSurface>
    </Sheet>
  );
}
