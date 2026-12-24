'use strict';

// A spoken question answered by code (voice-fast.js): a customer's next visit. Every fact comes from the calendar, nothing from
// a model.

const { longDay } = require('./voice-fields');

function clockText(time) {
  if (!/^\d{1,2}:\d{2}/.test(time || '')) return time || '';
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h >= 12 ? 'PM' : 'AM'}`;
}

const booked = (visit) => `${longDay(visit.date)}${visit.time ? ` at ${clockText(visit.time)}` : ''}. ${visit.service_type}.`;

/** `visits` = what is booked, soonest first; `service` = the kind he asked for, `visit` = the first one of that kind. */
function nextVisit(customer, visits, service, visit) {
  if (visit) return `${customer.name}'s next visit is ${booked(visit)}`;
  if (!visits.length) return `${customer.name} has no visit booked.`;
  return `${customer.name} has no ${service} visit booked. The next visit is ${booked(visits[0])}`;
}

module.exports = { nextVisit, clockText };
