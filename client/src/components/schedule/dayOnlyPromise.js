// The office's create-request field for a locked time, and the words of the "Told: ..." badge. Pure helpers, no styles.

import { formatTimeWindow } from './timeWindow';

/** The create request field: only a checked box sends it (the server stores true; nothing else is written). */
export function askedTimeCreateFields(checked) {
  return checked === true ? { customerAskedTime: true } : {};
}

const SHORT_DAY = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

/** "Tue, Nov 10" from a 'YYYY-MM-DD' (or ISO) date text; '' when it is not a calendar date. */
function shortDay(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  return SHORT_DAY.format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))));
}

/**
 * The badge text for what the customer was told (`told` from the admin schedule feed), or '' for nothing to show. It shows
 * the PROMISE, never the visit's current window (a visit's window is the job's length, and a silent move changes it):
 * level 'day' -> "Told: day only"; level 'hour' -> "Told: {told.window}" (the arrival range the customer heard), or
 * "Told: time not recorded" when the slot is unknown; level 'none' or no `told` (gate off, outside the next 14 days, or a
 * failed read) -> ''. When the promised date (told.date) is known and differs from the visit's current date
 * (`currentDate`, 'YYYY-MM-DD'), the short date leads: "Told: Tue, Nov 10, 9:00 AM - 11:00 AM".
 */
export function toldBadgeText(told, currentDate) {
  if (!told || typeof told !== 'object') return '';
  if (told.level !== 'day' && told.level !== 'hour') return '';
  const body = told.level === 'day' ? 'day only' : (told.window || 'time not recorded');
  const promisedDay = told.date && String(told.date).slice(0, 10) !== String(currentDate || '').slice(0, 10) ? shortDay(told.date) : '';
  return `Told: ${promisedDay ? `${promisedDay}, ` : ''}${body}`;
}

/** The same words for a visit that now starts at another time than its customer was told; '' while the two agree. */
export function toldEarlierText(service) {
  const window = service?.told?.level === 'hour' ? service.told.window : null;
  const start = formatTimeWindow(service?.windowStart);
  return window && start && !window.startsWith(`${start} `) ? toldBadgeText(service.told, service.scheduledDate) : '';
}
