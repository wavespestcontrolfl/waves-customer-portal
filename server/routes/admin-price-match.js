// Admin review queue for price-match email drafts (PR3 of the price-scan lane).
// Owner-only (requireAdmin): the send target is an external SiteOne rep, so only
// the owner reviews proof links + per-unit pricing and clicks send.
const express = require('express');

const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const draftSvc = require('../services/price-scan/price-match-draft');
const { runWeeklyScan, throwIfScanFailed } = require('../services/price-scan/weekly-scan');
const { loadWeek, decide } = require('../services/price-scan/my-list');
const { findPrices } = require('../services/price-scan/find-prices');
const { runExclusive } = require('../utils/cron-lock');
const { formatETDate } = require('../utils/datetime-et');

router.use(adminAuthenticate, requireAdmin);

const actorOf = (req) => (req.technician && (req.technician.name || req.technician.email)) || null;

// GET /api/admin/price-match/drafts?status=active|history: one line per draft, newest first.
// active (the default) = pending + sending, so a draft stuck mid-send is never hidden.
// history = sent, dismissed and out of date, a page at a time: ?limit=5&before=<id of the last line read>.
// `more` says whether another page follows. The old lists (sent, dismissed, all) are refused: a tab that still asks for
// one must never be answered with the waiting drafts.
const HISTORY = ['sent', 'dismissed', 'superseded'];
const PG_INT_MAX = 2147483647;
// A whole number above zero from the query string, else the fallback.
const wholeNumber = (value, fallback) => {
  const n = Math.floor(Number(value));
  return n > 0 && n <= PG_INT_MAX ? n : fallback;
};
router.get('/drafts', async (req, res, next) => {
  try {
    const view = req.query.status || 'active';
    if (view === 'active') return res.json({ drafts: await draftSvc.listDrafts(db, { status: ['pending', 'sending'] }) });
    if (view !== 'history') return res.status(400).json({ code: 'unknown_status', error: 'This list moved. Reload the page.' });
    const limit = Math.min(50, wholeNumber(req.query.limit, 5));
    const rows = await draftSvc.listDrafts(db, { status: HISTORY, limit: limit + 1, before: wholeNumber(req.query.before, null) });
    return res.json({ drafts: rows.slice(0, limit), more: rows.length > limit });
  } catch (err) { return next(err); }
});

// GET /api/admin/price-match/drafts/:id — full draft (subject/html/text + matches)
router.get('/drafts/:id', async (req, res, next) => {
  try {
    const draft = await draftSvc.getDraft(db, Number(req.params.id));
    if (!draft) return res.status(404).json({ error: 'not_found' });
    return res.json({ draft });
  } catch (err) { return next(err); }
});

// GET /api/admin/price-match/week?days=30: what we overpay SiteOne, what went up, and the owner's list. Read-only.
router.get('/week', async (req, res, next) => {
  try {
    const days = Math.min(365, Math.max(1, Math.floor(Number(req.query.days)) || 30));
    return res.json(await loadWeek({ days }));
  } catch (err) { return next(err); }
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET /api/admin/price-match/search?q=taurus (or ?id=<product>): the prices we hold for a product and its approved generics. Read-only.
router.get('/search', async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const id = UUID_RE.test(String(req.query.id)) ? String(req.query.id).toLowerCase() : null;
    if (!id && (q.length < 2 || q.length > 100)) return res.status(400).json({ error: 'Type at least two letters of the name, or its EPA or SiteOne number.' });
    return res.json(await findPrices({ q, id }));
  } catch (err) { return next(err); }
});

// POST /api/admin/price-match/list { key, name, status, ... }: what the owner decided about one item. Sends nothing.
router.post('/list', async (req, res, next) => {
  try {
    const item = await decide(req.body || {}, { by: actorOf(req) });
    if (!item) return res.status(400).json({ error: 'Name the item and what to do with it.' });
    return res.json({ item });
  } catch (err) { return next(err); }
});

// Human-readable copy for a non-ok send result. The machine `reason` is echoed as
// `code` so the client can tell an ACTIONABLE failure (config/recipient — the email
// did NOT go out, fix and retry) from a benign state race. `already_*` reasons fall
// through to the generic state-changed message.
// The screen shows the first, second and fourth to staff as they stand, so they are in staff words.
const SEND_FAIL_COPY = {
  not_configured: 'Email sending is not set up on the server, so the email was not sent.',
  rejected: 'The email was refused, so it was not sent. Check the address it goes to, then try again.',
  claim_lost: 'This draft changed state before it could send — showing the latest.',
  send_attempt_unrecorded: 'Nothing was sent: the send could not be saved first. Try again.',
  not_found: 'Draft not found.',
};
const sendFailMessage = (result) => {
  const reason = result.reason || 'unknown';
  if (reason === 'rejected' && result.status) return `The email was refused (code ${result.status}), so it was not sent. Check the address it goes to, then try again.`;
  if (reason === 'too_soon') return `Mark was emailed on ${formatETDate(result.lastSentAt)}. Mark is asked once a month, unless one item saves $100 a year or more. You can still forward your own copy.`;
  return SEND_FAIL_COPY[reason]
    || (reason.startsWith('already_') ? 'This draft already changed state — showing the latest.' : `Send failed (${reason}).`);
};

// POST /api/admin/price-match/drafts/:id/send — owner approves; emails Mark
router.post('/drafts/:id/send', async (req, res, next) => {
  try {
    const result = await draftSvc.sendDraft(db, Number(req.params.id), { actor: actorOf(req) });
    // Echo `code` (machine reason) + `error` (human) so the client surfaces an
    // actionable config/recipient failure instead of hiding it as a stale race.
    if (!result.ok) return res.status(409).json({ ...result, code: result.reason || 'unknown', error: sendFailMessage(result) });
    // IDs only — no recipient email / admin name in logs (PII).
    const logFields = { draftId: Number(req.params.id), technicianId: req.technicianId, messageId: result.messageId || null };
    if (result.reconcile) logger.error('price-match draft sent but not finalized — reconcile', logFields);
    else logger.info('price-match draft sent', logFields);
    return res.json(result);
  } catch (err) { return next(err); }
});

// POST /api/admin/price-match/drafts/:id/dismiss — drop without sending
router.post('/drafts/:id/dismiss', async (req, res, next) => {
  try {
    const row = await draftSvc.dismissDraft(db, Number(req.params.id), { actor: actorOf(req) });
    if (!row) return res.status(409).json({ code: 'not_pending', error: 'Draft can no longer be dismissed (a fresh in-flight send is protected until its claim goes stale).' });
    return res.json({ draft: row });
  } catch (err) { return next(err); }
});

// POST /api/admin/price-match/drafts/:id/reset — recover a draft stuck in 'sending'
// (crash between claim and finalize) back to pending for re-review.
router.post('/drafts/:id/reset', async (req, res, next) => {
  try {
    const row = await draftSvc.resetStuckDraft(db, Number(req.params.id));
    if (!row) return res.status(409).json({ code: 'not_sending', error: 'Draft is not resettable (only a stale claim whose send was never attempted can be reset).' });
    logger.info('price-match draft reset from sending', { draftId: Number(req.params.id), technicianId: req.technicianId });
    return res.json({ draft: row });
  } catch (err) { return next(err); }
});

// POST /api/admin/price-match/scan — owner manually triggers the weekly scan to
// validate it before enabling the cron. requireAdmin only, so it's unaffected by
// the GATE_PRICE_SCAN cron gate. body { mode }:
//   'select' (default) — fast: returns the products that WOULD be scanned, no
//                        browser launch, no draft. Use to verify selection.
//   'run'              — full live scan + draft. Can take minutes (live scrapes),
//                        so it runs fire-and-forget under the same lock as the cron
//                        (no overlap / duplicate drafts); poll the drafts list for
//                        the result.
router.post('/scan', async (req, res, next) => {
  try {
    const mode = req.body && req.body.mode === 'run' ? 'run' : 'select';
    if (mode === 'select') {
      const result = await runWeeklyScan({ selectOnly: true });
      return res.json(result);
    }
    // 202 only once the lock body is actually running: a lock skip (the
    // cron's tick holds the lease, or no holder slot is free) must answer
    // 409, not claim a scan that never started. The scan itself outlives
    // the request, so the response is sent from inside the body.
    let responded = false;
    const respond = (status, body) => {
      if (responded) return;
      responded = true;
      res.status(status).json(body);
    };
    void runExclusive('price-scan-weekly', async () => {
      respond(202, { ok: true, started: true });
      const result = await runWeeklyScan();
      logger.info(`[price-match] manual scan run by ${req.technicianId}: ${JSON.stringify(result)}`);
      // An interrupted or degraded scan records a failed job_health row, not a success.
      throwIfScanFailed(result);
    })
      .then((outcome) => {
        if (outcome && outcome.skipped === true) {
          respond(409, { ok: false, started: false, reason: outcome.reason });
        }
      })
      .catch((err) => {
        logger.error(`[price-match] manual scan failed: ${err.message}`);
        respond(500, { ok: false, started: false, error: 'scan failed' });
      });
    return undefined;
  } catch (err) { return next(err); }
});

module.exports = router;
