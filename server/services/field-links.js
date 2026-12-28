'use strict';

const { validDateOnly } = require('../utils/date-only');

// Where a technician's alert opens. Schedule has the route and the alert cards; no alert opens the old Today page
// (owner 2026-12-24).

// The cards themselves, open above the route.
const NOTICES_URL = '/admin/dispatch?tab=schedule&notices=1';
// A message from the office, open in its own sheet (FieldCommands). A phone on the older app still gets the cards.
const OFFICE_MESSAGE_URL = `${NOTICES_URL}&office=1`;
// The same for an alert an admin gets too: with technician alerts off (tech-alerts.js) there are no cards, so the route.
const noticesUrl = () => (require('./tech-alerts').techAlertsOn() ? NOTICES_URL : require('./tech-alerts').SCHEDULE_URL);

// The visit, open on its day. `alert` tells the page to read the day again first: a phone already on Schedule may
// not have a visit added a minute ago. 'arrival' is the "leave now" alert. No customer detail goes in a link.
function visitAlertUrl(visitId, date, alert = 'visit') {
  if (!visitId || !validDateOnly(date)) return noticesUrl();
  return `/admin/dispatch?tab=schedule&date=${date}&appointment=${encodeURIComponent(visitId)}&alert=${alert}`;
}

module.exports = { NOTICES_URL, OFFICE_MESSAGE_URL, noticesUrl, visitAlertUrl };
