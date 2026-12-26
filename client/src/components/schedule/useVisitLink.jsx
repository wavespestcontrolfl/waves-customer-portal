// admin-ui-standard: v1
// A link to one visit (?date=&appointment=) opens it on its day. A link from a phone alert (&alert=visit or arrival) reads
// the day again first, so a visit added a minute ago is there, and brings the "leave now" alert with it (owner 2026-12-24).
import { useCallback, useEffect, useRef, useState } from 'react';
import { adminFetch } from '../../utils/admin-fetch';
import { findTrackingNoticeForVisit } from '../../pages/tech/routeStops';
import { Button } from '../ui/Button';
import { Dialog, DialogBody } from '../ui/Dialog';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const rowIn = (day, id) => (day?.services || []).find((service) => String(service.id) === id);

// The visit's open arrival alert. The visit still opens when the alerts cannot be read.
const readArrival = (id) => adminFetch('/tech/notifications')
  .then((feed) => findTrackingNoticeForVisit(feed?.notifications, id)).catch(() => null);

function MissingVisit({ missing, onClose }) {
  if (!missing) return null;
  return (
    <Dialog open size="sm" onClose={onClose} aria-label={missing.title}>
      <DialogBody>
        <h2 className="m-0 text-18 font-bold">{missing.title}</h2>
        <p role="status" className="mt-2 mb-4 text-16">{missing.body}</p>
        <Button density="touch" className="w-full" onClick={onClose}>Done</Button>
      </DialogBody>
    </Dialog>
  );
}

const GONE = { title: 'Visit not on this day', body: 'It moved to another day or to someone else.' };
const UNREAD = { title: 'Could not load this visit', body: 'Check your signal, then open it again.' };
// The copy this phone saved (`savedAt`) may be older than the visit.
const notThere = (day) => (day && !day.savedAt ? GONE : UNREAD);

/**
 * Waits until the page shows the linked day. `onOpen(visit, params)` opens it. `selected` is the visit whose sheet is open. Returns the open arrival alert, for the visit's sheet, and the dialog to render.
 */
export default function useVisitLink({ params, setParams, loading, data, date, viewMode, setDate, setViewMode, fetchDay, selected, onOpen }) {
  const [arrival, setArrival] = useState(null);
  const [missing, setMissing] = useState(null);
  const latest = useRef({});
  latest.current = { date, selected, onOpen };
  const turn = useRef(0);
  useEffect(() => () => { turn.current += 1; }, []);

  const openFromAlert = useCallback(async (id, day, known, linked) => {
    turn.current += 1;
    const mine = turn.current;
    const before = latest.current.selected;
    setMissing(null);
    const [read, notice] = await Promise.all([fetchDay(day, { silent: true }), readArrival(id)]);
    // Another link, another day, or a visit the person opened while this was read: that comes first. The alert's card stays.
    const { selected: open, date: shown } = latest.current;
    if (turn.current !== mine || shown !== day || (open && open !== before)) return;
    const visit = rowIn(read || known, id);
    // Its Move and En route need the day as it is now, not what was loaded before.
    setArrival(visit && read && !read.savedAt ? notice : null);
    if (visit) latest.current.onOpen(visit, linked);
    else setMissing(notThere(read));
  }, [fetchDay]);

  useEffect(() => {
    const id = params.get('appointment');
    if (!id) return;
    const day = DAY.test(params.get('date') || '') ? params.get('date') : null;
    if (day && (date !== day || viewMode !== 'day')) {
      setViewMode('day');
      setDate(day);
      return;
    }
    if (loading || !data || (day && data.date && data.date !== day)) return;
    const next = new URLSearchParams(params);
    ['appointment', 'moveVisit', 'alert'].forEach((key) => next.delete(key));
    setParams(next, { replace: true });
    if (params.has('alert')) { void openFromAlert(id, date, data, params); return; }
    turn.current += 1;
    const visit = rowIn(data, id);
    if (visit) latest.current.onOpen(visit, params);
    else setMissing(notThere(data));
  }, [params, setParams, loading, data, date, viewMode, setDate, setViewMode, openFromAlert]);

  const closeArrival = useCallback(() => setArrival(null), []);
  return { arrival, closeArrival, missingVisit: <MissingVisit missing={missing} onClose={() => setMissing(null)} /> };
}
