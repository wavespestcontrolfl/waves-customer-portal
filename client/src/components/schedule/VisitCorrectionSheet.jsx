// admin-ui-standard: v1
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAdminDialogs } from '../../hooks/useAdminDialogs';
import { Button } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import VisitSheet from './VisitSheet';
import { useVisitCorrections, VisitCorrectionFields } from './VisitCorrections';

// Edit on a technician's own finished visit (owner 2026-12-30): its time on site and re-entry times. Its price is the office's by then.
export default function VisitCorrectionSheet({ service, onClose, onSaved }) {
  const corrections = useVisitCorrections(service, adminFetch);
  const { onSite, reentry, problem } = corrections;
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState(null);
  const { ask, dialog } = useAdminDialogs(service.id);
  const changed = onSite !== undefined || Boolean(reentry);

  const close = async () => {
    if (savingRef.current) return;
    if (changed && !(await ask('Discard your changes?', { title: 'Unsaved changes', confirmLabel: 'Discard changes', cancelLabel: 'Keep editing' }))) return;
    onClose?.();
  };

  const save = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      if (onSite !== undefined) await adminFetch(`/admin/dispatch/${service.id}/time-on-site`, { method: 'PATCH', body: JSON.stringify({ minutes: onSite }) });
      if (reentry) await adminFetch(`/admin/dispatch/${service.id}/reentry`, { method: 'PATCH', body: JSON.stringify(reentry) });
      onSaved?.();
    } catch (err) {
      setError(err?.message || 'Not saved. Try again.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return createPortal(
    <VisitSheet title={service.serviceType || 'Visit'} onClose={close} busy={saving} className="z-[115] overflow-y-auto"
      action={<Button disabled={!changed || Boolean(problem) || saving || Boolean(dialog)} onClick={save}>{saving ? 'Saving…' : 'Save'}</Button>}>
      {dialog}
      <div className="mx-auto max-w-[560px] px-4 pt-4 pb-[calc(140px+env(safe-area-inset-bottom,0px))]">
        <VisitCorrectionFields corrections={corrections} />
        {(problem || error) && <div role="alert" className="text-14 text-alert-fg">{problem || error}</div>}
      </div>
    </VisitSheet>,
    document.body,
  );
}
