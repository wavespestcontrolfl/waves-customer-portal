'use strict';

// Three spoken questions answered by code (voice-fast.js): my next stop, my schedule on a day, a customer's next visit.
// Every fact comes from the calendar, nothing from a model. A stop is what the technician's own day route counts as one
// (tech-instant-answers.js dayStops), so the ear and the Today page say the same.

const { longDay } = require('./voice-fields');

const STOPS_SAID = 5;

function clockText(time) {
  if (!/^\d{1,2}:\d{2}/.test(time || '')) return time || '';
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h >= 12 ? 'PM' : 'AM'}`;
}

const nameOf = (stop) => [stop.first_name, stop.last_name].filter(Boolean).join(' ') || 'a customer with no name';
const at = (stop) => (stop.window_start ? ` at ${clockText(String(stop.window_start))}` : '');

/** The first stop he has not reached yet. `stops` = what is still open today, in the order of the route. */
function nextStop(stops) {
  const next = stops.find((stop) => !stop.here);
  if (!next) return stops.length ? `${nameOf(stops[0])} is your last stop today.` : 'You have no more stops today.';
  const where = [next.address_line1, next.city].filter(Boolean).join(', ');
  return `Your next stop is ${nameOf(next)}${at(next)}${where ? `, ${where}` : ''}. ${next.service_type}.`;
}

/** "Tuesday, December 22: 6 stops. 9 AM Jane Doe, Venice; ...". Today it is what is left of the day. */
function mySchedule(stops, date, isToday) {
  const day = isToday ? 'today' : `on ${longDay(date)}`;
  if (!stops.length) return `You have no ${isToday ? 'more ' : ''}stops ${day}.`;
  const said = stops.slice(0, STOPS_SAID).map((stop) => [[stop.window_start && clockText(String(stop.window_start)), nameOf(stop)].filter(Boolean).join(' '), stop.city].filter(Boolean).join(', '));
  const more = stops.length - said.length;
  return `You have ${stops.length} stop${stops.length === 1 ? '' : 's'}${isToday ? ' left' : ''} ${day}: ${said.join('; ')}${more ? `; and ${more} more` : ''}.`;
}

const booked = (visit) => `${longDay(visit.date)}${visit.time ? ` at ${clockText(visit.time)}` : ''}. ${visit.service_type}.`;

/** `visits` = what is booked, soonest first; `service` = the kind he asked for, `visit` = the first one of that kind. */
function nextVisit(customer, visits, service, visit) {
  if (visit) return `${customer.name}'s next visit is ${booked(visit)}`;
  if (!visits.length) return `${customer.name} has no visit booked.`;
  const kind = service.replace(/ (?:care|control|service|treatment)\b/gi, ''); // "no lawn visit", not "no lawn care visit"
  return `${customer.name} has no ${kind} visit booked. The next visit is ${booked(visits[0])}`;
}

module.exports = { nextStop, mySchedule, nextVisit, clockText };
