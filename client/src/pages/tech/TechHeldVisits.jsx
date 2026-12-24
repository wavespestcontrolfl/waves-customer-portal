import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { etDateString } from '../../lib/timezone';
import HeldBestTime from '../admin/HeldBestTime';
import { callHref, fromCall, heldWhen, moveLinkLabel, moveVisitHref } from '../admin/HeldVisitsStrip';

// "From calls, not on the calendar" on the Today page (GATE_CALL_HELD_VISIT, owner
// 2026-10-12): visits promised or discussed on a recorded call for today that nothing on the
// calendar carries. The same rows as the Dispatch strip, display only. Mounted for an admin
// login only: a held row belongs to no technician, and a technician login sees its own
// assigned visits and nothing else (the server route is admin-only for the same reason).
// Booking happens in Dispatch; this card links to its Schedule tab on today.

const API = import.meta.env.VITE_API_URL || '';

async function readHeldVisits(date) {
  const res = await fetch(`${API}/api/admin/schedule/held-visits?date=${date}`, {
    headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
  });
  if (!res.ok) throw new Error(`held visits ${res.status}`);
  const data = await res.json();
  return Array.isArray(data?.heldVisits) ? data.heldVisits : [];
}

export default function TechHeldVisits() {
  const [state, setState] = useState({ date: etDateString(), rows: [] });
  // Only the newest read of a still-mounted card may show.
  const mounted = useRef(true);
  const latest = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const load = useCallback(async () => {
    const mine = latest.current + 1;
    latest.current = mine;
    const date = etDateString();
    try {
      const rows = await readHeldVisits(date);
      if (mounted.current && latest.current === mine) setState({ date, rows });
    } catch {
      // No connection, a refused login or a server fault: show nothing. Rows that could not
      // be re-read may be yesterday's or already booked. This card never stands in the way
      // of the route.
      if (mounted.current && latest.current === mine) setState({ date, rows: [] });
    }
  }, []);
  useEffect(() => {
    load();
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, [load]);

  if (state.rows.length === 0) return null;
  return (
    <section className="tf-card tf-card-main" aria-label="From calls, not on the calendar">
      <h2 className="tf-overline">From calls, not on the calendar</h2>
      {state.rows.map((row) => {
        const place = [row.address?.line1, row.address?.line2, row.address?.city].filter(Boolean).join(', ');
        return (
          <div key={row.call_log_id} className="tf-alert">
            <strong>{row.caller_name}</strong>
            <div>{heldWhen(row)}</div>
            {place && <div>{place}</div>}
            {row.service && <div>{row.service}</div>}
            <HeldBestTime row={row} />
            {/* No Call button here, so the number stays readable on this card. */}
            {row.phone && <div className="tf-muted">{row.phone}</div>}
            {row.notes && <div className="tf-muted">{row.notes}</div>}
            <div><Link to={callHref(row.call_log_id)}>{fromCall(row)}</Link></div>
            {/* A move is not a booking: link the old-day visit, never "Book" (Codex #6345 r3). */}
            {row.kind === 'move_day_only' && <div><Link to={moveVisitHref(row)}>{moveLinkLabel(row)}</Link></div>}
          </div>
        );
      })}
      <div className="tf-actions"><Link className="tf-button" to={`/admin/dispatch?tab=schedule&date=${state.date}`}>Dispatch</Link></div>
    </section>
  );
}
