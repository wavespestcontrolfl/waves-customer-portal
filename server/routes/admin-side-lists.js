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
const LISTS = new Set([
  '/admin/schedule/reminders', '/admin/schedule/held-visits', '/admin/schedule/unassigned', '/admin/schedule/recurring-alerts',
  '/admin/schedule/forgotten-money', '/admin/schedule/on-hold', '/admin/command-center/stale-visits', '/admin/dispatch/alerts',
  '/admin/inventory/order-cart', '/admin/inventory/tech-cart', '/tech/follow-ups', '/tech/truck-day/ready',
]);
const isList = (path) => typeof path === 'string' && LISTS.has(path.split('?')[0]);

router.get('/', adminAuthenticate, requireTechOrAdmin, (req, res) => {
  const reads = [...new Set([req.query.ask].flat())].filter(isList).slice(0, LISTS.size);
  return sendReads(req, res, { reads, atOnce: AT_ONCE, tag: 'side-lists' });
});

module.exports = router;
