// client/src/hooks/useBackdate.js
//
// "Backdated closeout" on the Complete service sheets: an admin closing a visit dated before today may save it to its own
// day, with no customer messages and no automatic charge (`backfill: true` on /complete; the server refuses it from
// anyone but an admin and for any other day, services/complete-scheduled-service.js backfillCompletionPlan).
import { getAdminUser } from '../lib/adminAuth';
import { BACKFILL_DEFAULT_DAYS, visitDaysPast } from '../lib/completion-review-timing';
import { useDraftState } from './useSheetDraft';

export default function useBackdate(service) {
  const daysPast = visitDaysPast(service?.routedScheduledDate);
  const offered = daysPast >= 1 && getAdminUser()?.role === 'admin';
  const [checked, setChecked] = useDraftState('backdate', () => {
    const undone = service?.restoredFromUndo;
    return undone ? undone.backfill === true : daysPast >= BACKFILL_DEFAULT_DAYS;
  });
  const on = offered && checked;
  return { offered, daysPast, on, set: setChecked, field: () => (on ? { backfill: true } : {}) };
}
