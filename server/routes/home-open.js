/**
 * GET /api/home-open: every answer the customer Home screen needs to open, on one connection (docs/speed-rules.md rule 1).
 *
 * The answer is one JSON line per read, sent the moment that read is ready: { path, status, body }. Each read is the
 * ordinary route, asked on this server with the caller's own sign-in, so its permission checks, switches, limits and
 * answer are the ones it gives on its own. A read with no line here is asked for by the app itself
 * (client/src/utils/homeOpening.js holds the same list).
 */
const express = require('express');
const router = express.Router();
const logger = require('../services/logger');
const { authenticate } = require('../middleware/auth');
const { loopbackOrigin } = require('../services/intelligence-bar/admin-write-tools');

const AT_ONCE = 6;
const READ_TIMEOUT_MS = 10000;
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

async function readOne(path, headers, signal) {
  const response = await fetch(`${loopbackOrigin()}/api${path}`, {
    headers, redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
  });
  return { path, status: response.status, body: await response.json() };
}

router.get('/', authenticate, async (req, res) => {
  const left = new AbortController();
  res.on('close', () => left.abort());
  // The limits count a visitor by sign-in or address: both go along, so a read counts as it does on its own.
  const headers = { Accept: 'application/json', Authorization: req.headers.authorization, 'X-Forwarded-For': req.headers['x-forwarded-for'] || req.ip };
  // no-transform: a proxy that holds lines back to squeeze them would make every card wait for the slowest.
  res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform' });
  const waiting = homeReads(req.customerId);
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let path = waiting.shift(); path && !left.signal.aborted; path = waiting.shift()) {
      try {
        const answer = await readOne(path, headers, left.signal);
        if (path === '/tracking/today' && answer.body?.tracker) waiting.push(...trackerReads);
        if (!left.signal.aborted) res.write(`${JSON.stringify(answer)}\n`);
      } catch (err) {
        if (!left.signal.aborted) logger.warn(`[home-open] ${path.split(/[/?]/)[1]} left out: ${err.name}`);
      }
    }
  }));
  res.end();
});

module.exports = router;
