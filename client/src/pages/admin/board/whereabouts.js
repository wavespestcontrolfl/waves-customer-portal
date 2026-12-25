// admin-ui-standard: v1
// What the Board says of a technician: on the roster in one line, and in their pop-up.
import { useEffect, useState } from 'react';

const STATUS = { en_route: 'en route', driving: 'driving', on_site: 'on site', wrapping_up: 'wrapping up', break: 'on break' };
const MOVING = ['en_route', 'driving'];
const OLD_GPS_MINUTES = 5;

// A visit nobody has to go to any more.
export const OVER = ['completed', 'skipped', 'no_show', 'cancelled'];
export const street = (job) => String(job?.address || '').split(',')[0];
export const customerOf = (job) => job.customer_name || street(job) || 'Customer';

const startOf = (job) => job.window_start || '99';
/** Sorts visits by their time, one with no time last. A visit added while the board is open stands at the end of its list. */
export const byTime = (a, b) => startOf(a).localeCompare(startOf(b));

/** The time, a minute at a time. */
export function useClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(clock);
  }, []);
  return now;
}

const minutesOf = (tech) => (MOVING.includes(tech.status) && tech.eta_minutes != null ? `${tech.eta_minutes} min` : null);
const line = (...words) => words.filter(Boolean).join(', ').replace(/^./, (letter) => letter.toUpperCase());

/** "On site", "En route, 12 min", "Off", "Out". `place` ends it when no minutes do. */
export function doing(tech, place) {
  if (tech.out_today) return 'Out';
  return line(tech.off_today && 'off', STATUS[tech.status] || (tech.off_today ? null : 'idle'), minutesOf(tech) || place);
}

/** The stop a technician is at or on the way to. Someone marked out while at a stop is still finishing it. */
export const stopOf = (tech, job) => (job && (!tech.out_today || tech.status === 'on_site') ? job : null);

/** "On site, 1204 Sample St", "En route, 12 min", "Out, still at 1204 Sample St". */
export function whereabouts(tech, job) {
  const place = street(stopOf(tech, job));
  return tech.out_today && place ? `Out, still at ${place}` : doing(tech, place);
}

/** The minutes to a stop come from the last position, so an old one is said. */
export function oldGps(tech, now) {
  if (tech.out_today || !MOVING.includes(tech.status)) return null;
  const minutes = tech.location_updated_at ? Math.floor((now - new Date(tech.location_updated_at)) / 60000) : Infinity;
  if (minutes <= OLD_GPS_MINUTES) return null;
  if (minutes === Infinity) return 'No GPS';
  return `GPS is ${minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} hr`} old`;
}
