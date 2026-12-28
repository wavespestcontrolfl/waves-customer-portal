// The time that adds the least driving for a caller who has no time yet (owner 2026-12-23), on
// the Schedule's calls list and the same list on Today. It asks the pickers' own search (POST
// /admin/schedule/find-time, hint) in its plain form, which uses the free drive estimate only:
// opening a page must never buy Google road times. It sends the customer's stored map location, because
// the server would pay Google to look up a missing one. Any failure, or no opening, shows nothing.
import { useEffect, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { shortTime } from './UnassignedVisits';
import { addETDays, etDateString, etNowMinutes, formatETDateOnly } from '../../lib/timezone';

const API = import.meta.env.VITE_API_URL || '';
const DAYPART_HOURS = { morning: [0, 12], afternoon: [12, 17], evening: [17, 24] };
const hourOf = (slot) => Number(slot.start_time.slice(0, 2));
const startsIn = (slot, [fromHour, toHour]) => hourOf(slot) >= fromHour && hourOf(slot) < toHour;

// "Thu, Dec 24, 9 AM"
function slotLabel(slot) {
  const hour = hourOf(slot);
  const day = formatETDateOnly(slot.date, { weekday: 'short', month: 'short', day: 'numeric' });
  return `${day}, ${shortTime(`${hour % 12 || 12}:${slot.start_time.slice(3, 5)} ${hour < 12 ? 'AM' : 'PM'}`)}`;
}

// The best-ranked opening that starts in hours ([from, to)), or undefined.
async function readSlot({ customerId, lat, lng, service, dateFrom, dateTo }, hours, signal) {
  const res = await fetch(`${API}/api/admin/schedule/find-time`, {
    method: 'POST',
    signal,
    headers: { Authorization: `Bearer ${getAdminAuthToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hint: true, customerId, lat, lng, serviceType: service || undefined, dateFrom, dateTo, topN: 100, slotStepMinutes: 60,
      sameDayFloorMin: etNowMinutes(), notBeforeMin: hours[0] * 60,
    }),
  });
  const data = res.ok ? await res.json() : null;
  return data?.slots?.find((slot) => startsIn(slot, hours));
}

// In the part of the day the caller asked for, else the best of all.
async function readBestSlot(search, daypart, signal) {
  const asked = DAYPART_HOURS[daypart];
  return (asked && await readSlot(search, asked, signal)) || readSlot(search, [0, 24], signal);
}

export default function HeldBestTime({ row, children }) {
  const [slot, setSlot] = useState(null);
  const { kind, overdue, customer_id: customerId, customer_pin: pin, service, daypart } = row;
  const { lat, lng } = pin || {};
  // An overdue row's own day has passed: it searches from today, like a caller who named no day.
  const date = overdue ? etDateString() : row.date_et;
  const wanted = !!pin && (overdue || kind === 'day_only' || kind === 'needs_time') && date >= etDateString();
  useEffect(() => {
    setSlot(null);
    if (!wanted) return undefined;
    const request = new AbortController();
    // A caller who asked for a day gets that day; one with no day gets the next week.
    const dateTo = kind === 'day_only' && !overdue ? date : etDateString(addETDays(new Date(), 7));
    readBestSlot({ customerId, lat, lng, service, dateFrom: date, dateTo }, daypart, request.signal)
      .then((best) => { if (!request.signal.aborted) setSlot(best); }, () => {});
    return () => request.abort();
  }, [wanted, kind, overdue, customerId, lat, lng, service, daypart, date]);
  if (!slot) return children;
  // The best time already says that none is set, so it takes the row's own line. That line stays when it says
  // more: the row is overdue, or the caller asked for a part of the day that this time is not in.
  const asked = DAYPART_HOURS[daypart];
  return <>{(overdue || (asked && !startsIn(slot, asked))) && children}<span className="block text-ink-secondary u-nums">Best time {slotLabel(slot)}</span></>;
}
