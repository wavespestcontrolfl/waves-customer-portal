// admin-ui-standard: v1
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { appointmentUrl } from '../../../components/schedule/visitActions';
import { adminFetch } from '../../../utils/admin-fetch';

const release = ({ id }) => adminFetch(`/admin/schedule/${id}/hold/release`, { method: 'POST', body: '{}' });
const confirmMiss = ({ flag }) => adminFetch(`/admin/dispatch/not-closed-out/${flag}/confirm-miss`, { method: 'POST', body: '{}' });
const notMissed = ({ flag }) => adminFetch(`/admin/dispatch/not-closed-out/${flag}/dismiss`, { method: 'POST', body: '{}' });
const missHandled = ({ flag }) => adminFetch(`/admin/dispatch/not-closed-out/${flag}/done`, { method: 'POST', body: '{}' });
const resolveAlert = ({ id }) => adminFetch(`/admin/dispatch/alerts/${id}/resolve`, { method: 'PATCH' });
const bookOffered = ({ visitId, offered }) => (
  adminFetch(`/admin/dispatch/${visitId}/schedule-followup`, { method: 'POST', body: JSON.stringify({ date: offered }) })
);

// Money from the first booking is still on its way: a second booking would charge for the visit again.
const WAIT = 'followup_prior_invoice_pending_settlement';

/**
 * What the buttons of the rows ask the server. Each settles its own row and sends the customer nothing. `busy` names the buttons at
 * work; `failed` says what went wrong in the row that was tapped last.
 */
export default function useRowActions(onSettled) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState([]);
  const [failed, setFailed] = useState(null);
  const does = (label, ask, then = onSettled) => async (row) => {
    const button = `${label} ${row.id}`;
    setBusy((now) => [...now, button]);
    setFailed(null);
    try {
      await then(await ask(row));
    } catch (error) {
      setFailed({
        id: row.id, message: error.status ? error.message : 'Check your connection and try again.',
        refused: ask === bookOffered && Boolean(error.status) && error.code !== WAIT,
      });
      // Someone else may have settled it: then the row goes, and what was said with it.
      if (error.status) await onSettled();
    } finally {
      setBusy((now) => now.filter((other) => other !== button));
    }
  };
  return {
    busy, failed,
    release: does('Release', release), miss: does('Missed', confirmMiss), undo: does('Undo', notMissed), done: does('Done', resolveAlert),
    // Done with a no-show: one marked as missed is dealt with, any other was not a miss.
    handled: does('Done', (row) => (row.missed ? missHandled : notMissed)(row)),
    // The booked visit opens on its day, where its time can still be moved.
    book: does('Book', bookOffered, ({ appointment }) => navigate(appointmentUrl(appointment.id, appointment.scheduledDate))),
  };
}
