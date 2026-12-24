'use strict';

const { validDateOnly } = require('../utils/date-only');

// Where a technician's alert opens. Schedule has the route and the alert cards; no alert opens the old Today page
// (owner 2026-12-24).

// The cards themselves, open above the route.
const NOTICES_URL = '/admin/dispatch?tab=schedule&notices=1';

// The visit, open on its day. `alert` tells the page to read the day again first: a phone already on Schedule may
// not have a visit added a minute ago. 'arrival' is the "leave now" alert. No customer detail goes in a link.
function visitAlertUrl(visitId, date, alert = 'visit') {
  if (!visitId || !validDateOnly(date)) return NOTICES_URL;
  return `/admin/dispatch?tab=schedule&date=${date}&appointment=${encodeURIComponent(visitId)}&alert=${alert}`;
}

module.exports = { NOTICES_URL, visitAlertUrl };
