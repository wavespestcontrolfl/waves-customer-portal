/**
 * GET /api/home-open: every answer a customer screen needs to open, on one connection (docs/speed-rules.md rule 1).
 * ?screen=visits, billing or plan names the screen; without it, Home.
 *
 * The answer is one JSON line per read, sent the moment that read is ready: { path, status, body }. Each read is the
 * ordinary route, asked on this server with the caller's own sign-in, so its permission checks, switches, limits and
 * answer are the ones it gives on its own. A read with no line here is asked for by the app itself
 * (client/src/utils/homeOpening.js reads the same list).
 */
const express = require('express');
const router = express.Router();
const logger = require('../services/logger');
const { authenticate } = require('../middleware/auth');
const { loopbackOrigin } = require('../services/intelligence-bar/admin-write-tools');

const READS = require('../../shared/opening-reads.json');

const AT_ONCE = 6;
const READ_TIMEOUT_MS = 10000;
const readsOf = (list, customerId) => (list || []).map((path) => path.replace(':customerId', customerId));

// What one answer shows the screen will ask for next: a visit on today's tracker, or a wallet this account may open.
function nextReads(screen, { path, body }) {
  if (path === '/tracking/today' && body?.tracker) return READS.whenTracked;
  const walletOpen = path === '/auth/me' && body?.id && body.cancelled !== true && body.payerWalletLocked !== true;
  return (walletOpen && READS.whenWalletOpen[screen]) || [];
}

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
  const screen = ['visits', 'billing', 'plan'].includes(req.query.screen) ? req.query.screen : 'home';
  const waiting = readsOf(READS[screen], req.customerId);
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let path = waiting.shift(); path && !left.signal.aborted; path = waiting.shift()) {
      try {
        const answer = await readOne(path, headers, left.signal);
        waiting.push(...nextReads(screen, answer));
        if (!left.signal.aborted) res.write(`${JSON.stringify(answer)}\n`);
      } catch (err) {
        if (!left.signal.aborted) logger.warn(`[home-open] ${path.split(/[/?]/)[1]} left out: ${err.name}`);
      }
    }
  }));
  res.end();
});

module.exports = router;
