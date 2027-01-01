/**
 * GET /api/admin/schedule/side-lists?ask=<path>&ask=<path>: the small lists around Schedule, on one connection.
 *
 * The screen names the lists it wants (client/src/utils/joinedReads.js). services/joined-reads.js answers each one as its
 * own route does for this caller, so a technician who asks for an office list gets that route's refusal.
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { sendReads } = require('../services/joined-reads');

// Together they stay under 10 database connections.
const AT_ONCE = 4;
// Quick ones first, so that none of them waits behind a slow one.
const LISTS = [
  '/api/tech/truck-day/ready', '/api/admin/schedule/held-visits', '/api/admin/schedule/reminders', '/api/admin/schedule/unassigned',
  '/api/admin/schedule/on-hold', '/api/admin/inventory/order-cart', '/api/admin/inventory/tech-cart', '/api/tech/follow-ups',
  '/api/admin/dispatch/alerts', '/api/admin/schedule/forgotten-money', '/api/admin/command-center/stale-visits', '/api/admin/schedule/recurring-alerts',
];
const placeOf = (path) => (typeof path === 'string' ? LISTS.indexOf(`/api${path.split('?')[0]}`) : -1);

router.get('/', adminAuthenticate, requireTechOrAdmin, (req, res) => {
  const reads = [...new Set([req.query.ask].flat())].filter((path) => placeOf(path) >= 0)
    .sort((a, b) => placeOf(a) - placeOf(b)).slice(0, LISTS.length);
  return sendReads(req, res, { reads, atOnce: AT_ONCE, tag: 'side-lists' });
});

module.exports = router;
