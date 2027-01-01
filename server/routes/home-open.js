/**
 * GET /api/home-open: every answer the customer Home screen needs to open, on one connection (docs/speed-rules.md rule 1).
 *
 * services/joined-reads.js says how each read is answered. A read with no line here is asked for by the app itself
 * (client/src/utils/homeOpening.js holds the same list).
 */
const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const { sendReads } = require('../services/joined-reads');

const AT_ONCE = 6;
// In the order the screen needs them: who it is, the visit cards, the money, then the rest.
const homeReads = (customerId) => [
  '/auth/me', '/auth/properties?scope=saved',
  '/schedule/next', '/tracking/today', '/services?limit=1&propertyScoped=1',
  '/billing/balance', '/billing/autopay',
  '/requests', `/lawn-health/${customerId}`, '/property-score', '/property-alerts',
  '/customer-notifications/unread-count', '/portal-messages/unread-count', '/photo-id',
  '/misting-system', '/yard-wrapped', '/property/pet-name-ask', '/satisfaction/review-card',
  '/property-recommendations', '/feed/newsletter', '/feed/blog?limit=6',
];
// Asked only when a visit is on today's tracker, which shows them.
const trackerReads = ['/property/preferences', '/feed/weather'];

router.get('/', authenticate, (req, res) => sendReads(req, res, {
  reads: homeReads(req.customerId), atOnce: AT_ONCE, tag: 'home-open',
  more: ({ path, body }) => (path === '/tracking/today' && body?.tracker ? trackerReads : []),
}));

module.exports = router;
