// The time that adds the least driving for a caller who has no time yet (owner 2026-12-23), on
// the Schedule's calls list and the same list on Today. It asks the pickers' own search (POST
// /admin/schedule/find-time, hint) in its plain form, which uses the free drive estimate only:
// opening a page must never buy Google road times. Any failure, or no opening, shows nothing.
import { useEffect, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { addETDays, etDateString, etNowMinutes, formatETDateOnly } from '../../lib/timezone';

const API = import.meta.env.VITE_API_URL || '';
const DAYPART_HOURS = { morning: [0, 12], afternoon: [12, 17], evening: [17, 24] };
const hourOf = (slot) => Number(slot.start_time.slice(0, 2));

// The best-ranked opening in the part of the day the caller asked for, else the best of all.
function pickSlot(slots, daypart) {
  const [from, to] = DAYPART_HOURS[daypart] || [0, 24];
  return slots.find((slot) => hourOf(slot) >= from && hourOf(slot) < to) || slots[0];
}

// "Thu, Dec 24, 9:00 AM"
function slotLabel(slot) {
  const hour = hourOf(slot);
  const day = formatETDateOnly(slot.date, { weekday: 'short', month: 'short', day: 'numeric' });
  return `${day}, ${hour % 12 || 12}:${slot.start_time.slice(3, 5)} ${hour < 12 ? 'AM' : 'PM'}`;
}

async function readBestSlot({ customerId, service, daypart, dateFrom, dateTo }, signal) {
  const res = await fetch(`${API}/api/admin/schedule/find-time`, {
    method: 'POST',
    signal,
    headers: { Authorization: `Bearer ${getAdminAuthToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hint: true, customerId, serviceType: service || undefined, dateFrom, dateTo, topN: 100, slotStepMinutes: 60, sameDayFloorMin: etNowMinutes(),
    }),
  });
  const data = res.ok ? await res.json() : null;
  return data?.slots?.length ? pickSlot(data.slots, daypart) : null;
}

export default function HeldBestTime({ row }) {
  const [slot, setSlot] = useState(null);
  const { kind, overdue, customer_id: customerId, service, daypart } = row;
  // An overdue row's own day has passed: it searches from today, like a caller who named no day.
  const date = overdue ? etDateString() : row.date_et;
  // Only a known customer has an address on file to measure from.
  const wanted = !!customerId && (overdue || kind === 'day_only' || kind === 'needs_time') && date >= etDateString();
  useEffect(() => {
    setSlot(null);
    if (!wanted) return undefined;
    const request = new AbortController();
    // A caller who asked for a day gets that day; one with no day gets the next week.
    const dateTo = kind === 'day_only' && !overdue ? date : etDateString(addETDays(new Date(), 7));
    readBestSlot({ customerId, service, daypart, dateFrom: date, dateTo }, request.signal)
      .then((best) => { if (!request.signal.aborted) setSlot(best); }, () => {});
    return () => request.abort();
  }, [wanted, kind, overdue, customerId, service, daypart, date]);
  return slot ? <div className="u-nums">Best time: {slotLabel(slot)}</div> : null;
}
