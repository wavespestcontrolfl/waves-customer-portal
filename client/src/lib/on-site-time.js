// client/src/lib/on-site-time.js
//
// The "Time on-site" clock of the Complete service page: when the technician
// checked in, and the elapsed h:mm:ss since. Moved out of pages/admin/SchedulePage.jsx
// unchanged so the full completion form and the lawn Fast Complete sheet show the
// same clock from the same rule.

/** The check-in time of a visit: its on-site status-log entry, else `checkInTime`. */
export function onSiteTimeOf(service) {
  const entry = (service?.statusLog || []).find((e) => e.status === 'on_site');
  return entry ? entry.at : service?.checkInTime;
}

/** The minutes a visit opened from "Finish Dana P.?" starts with in Adjust time on site; '' = use the timer. */
export const onSiteMinutesOf = (service) => service?.onSiteMinutes || '';

/** `service`, read again for its form, with the minutes `openedFrom` came with when it is that visit. */
export const withOnSiteMinutes = (service, openedFrom) => (String(openedFrom?.id) === String(service.id)
  ? { ...service, onSiteMinutes: openedFrom.onSiteMinutes } : service);

/** "m:ss", or "h:mm:ss" past the hour; "0:00" with no time. */
export function elapsedSince(isoTime) {
  if (!isoTime) return '0:00';
  const diff = Math.max(
    0,
    Math.floor((Date.now() - new Date(isoTime).getTime()) / 1000),
  );
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** "12 min", or "3 hr 12 min" past the hour: the Complete sheets' clock (owner 2026-12-30: no seconds). */
export function timeOnSiteText(isoTime) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(isoTime)) / 60000)) || 0;
  const hours = Math.floor(minutes / 60);
  return [hours && `${hours} hr`, (minutes % 60 || !hours) && `${minutes % 60} min`].filter(Boolean).join(' ');
}
