/**
 * Owner preview of technician Scoreboard v2 (Monthly Scorecard v2 PR 8). Admin only, NOT behind
 * GATE_TECH_REWARDS_SCOREBOARD so the owner checks numbers and handles reviews before turning tech view on.
 *
 * GET  /                                        { technicians: [{ id, name, active? }] }
 * GET  /waiting-on-you                          { waitingOnYou: { totalCount, truckPhotoChecks, topPrizeChoices, missingHireDates } }
 * GET  /sales-check                             { asOf, dueCount, items } technician sales to check or with a step left
 * POST /sales-check/:estimateId { kind, apply } preview (rolled back) or save one sale check or later step (owner-only)
 * GET  /ladder-start                            { startsOn, letter, givenOn, ladderOn, locked }
 * PUT  /ladder-start { startsOn, letter, givenOn } save the sales ladder's start and written notice (owner-only)
 * POST /truck-photo-checks/:checkId/resolve     resolve a flagged payday truck photo check (owner-only)
 * GET  /:technicianId?month=YYYY-MM             { scoreboard } (Scoreboard v2, same service & numbers as tech view)
 * PUT  /:technicianId/season-prize-choice       set Cash ($500) vs 2 paid days off for busy-season top prize (owner-only)
 * POST /:technicianId/perks { title }           send a perk; it pops up on the technician's scoreboard (owner-only)
 * PUT  /:technicianId/truck-care { letter, signedOn }  the signed letter that puts truck care in their score (owner-only)
 * POST /:technicianId/truck-care/excuse { task }        take one missed truck task out of the score (owner-only)
 * GET  /:technicianId/year-statement?year=YYYY  { statement } (yearly pay statement)
 *
 * Owner monthly rating was removed per owner 2026-11-27 ruling. No-store.
 */
const express = require('express');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { requireFullAccess } = require('../services/intelligence-bar/ib-access');
const scoreboard = require('../services/tech-rewards-scoreboard');
const scoreboardV2 = require('../services/tech-scorecard-v2-scoreboard');
const { MonthlyScorecardError, setMonthlySafetyCap } = require('../services/tech-scorecard-v2-monthly');
const { setSeasonPrizeChoice } = require('../services/tech-rewards-pay-lines');
const { PayrollError } = require('../services/payroll-w4');
const truckPhotoCheck = require('../services/tech-truck-photo-check');
const { sendPerk } = require('../services/tech-scoreboard-game');
const { listSales, checkSale } = require('../services/commission-sales-check');
const { getLadderStart, saveLadderStart } = require('../services/sales-ladder-start');
const { saveTerms, excuseTask } = require('../services/tech-truck-care');
const { getYearStatement } = require('../services/tech-rewards-year-statement');

const router = express.Router();
router.use(adminAuthenticate);
router.use(requireAdmin);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

function fail(res, err, what) {
  if (err instanceof scoreboard.ScoreboardError) return res.status(err.status).json({ error: err.message });
  if (err instanceof PayrollError) return res.status(err.status).json({ error: err.message });
  if (err instanceof MonthlyScorecardError) {
    const status = err.code === 'TECHNICIAN_NOT_FOUND' ? 404
      : (err.code === 'MONTHLY_BONUS_ALREADY_PAID' ? 409 : 400);
    return res.status(status).json({ error: err.message, code: err.code });
  }
  if (err && err.statusCode) {
    return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  logger.error(`[admin-tech-rewards-scoreboard] ${what} failed (${err.code || err.name || 'error'})`);
  return res.status(500).json({ error: `Could not ${what}.` });
}

router.get('/', async (req, res) => {
  try {
    res.json({ technicians: await scoreboard.listTechnicians() });
  } catch (err) { fail(res, err, 'list technicians'); }
});

router.get('/waiting-on-you', async (req, res) => {
  try {
    res.json({ waitingOnYou: await scoreboardV2.getWaitingOnYou() });
  } catch (err) { fail(res, err, 'load waiting-on-you items'); }
});

router.get('/sales-check', async (req, res) => {
  try {
    res.json(await listSales());
  } catch (err) { fail(res, err, 'load the sales'); }
});

router.post('/sales-check/:estimateId', requireFullAccess, async (req, res) => {
  try {
    const body = req.body || {};
    res.json(await checkSale(req.params.estimateId, body, { actorId: req.technicianId, apply: body.apply === true }));
  } catch (err) { fail(res, err, 'save the sale check'); }
});

router.get('/ladder-start', async (req, res) => {
  try {
    res.json(await getLadderStart());
  } catch (err) { fail(res, err, 'load the sales ladder'); }
});

router.put('/ladder-start', requireFullAccess, async (req, res) => {
  try {
    res.json(await saveLadderStart(req.body, { actorId: req.technicianId }));
  } catch (err) { fail(res, err, 'save the sales ladder'); }
});

router.post('/truck-photo-checks/:checkId/resolve', requireFullAccess, async (req, res) => {
  try {
    const check = await truckPhotoCheck.resolveTruckPhotoReview(
      req.params.checkId,
      req.body || {},
      { actorId: req.technicianId || null },
    );
    res.json({ check });
  } catch (err) { fail(res, err, 'resolve the truck photo check'); }
});

router.put('/:technicianId/season-prize-choice', requireFullAccess, async (req, res) => {
  try {
    const saved = await setSeasonPrizeChoice(
      req.params.technicianId,
      req.body?.seasonYear,
      req.body?.choice,
      { id: req.technicianId || null },
    );
    res.json({ choice: saved });
  } catch (err) { fail(res, err, 'save the busy-season prize choice'); }
});

router.post('/:technicianId/perks', requireFullAccess, async (req, res) => {
  try {
    res.json({ perk: await sendPerk(req.params.technicianId, req.body?.title, { actorId: req.technicianId || null }) });
  } catch (err) { fail(res, err, 'send the perk'); }
});

router.put('/:technicianId/safety-cap', requireFullAccess, async (req, res) => {
  try {
    const result = await setMonthlySafetyCap({
      technicianId: req.params.technicianId,
      yearMonth: req.body?.month,
      reason: req.body?.reason,
      note: req.body?.note,
      clear: req.body?.clear === true,
      actorId: req.technicianId || null,
    });
    res.json(result);
  } catch (err) { fail(res, err, 'update the monthly safety cap'); }
});

router.put('/:technicianId/truck-care', requireFullAccess, async (req, res) => {
  try {
    res.json({ truckCare: await saveTerms(req.params.technicianId, req.body, { actorId: req.technicianId || null }) });
  } catch (err) { fail(res, err, 'save the signed letter'); }
});

router.post('/:technicianId/truck-care/excuse', requireFullAccess, async (req, res) => {
  try {
    res.json(await excuseTask(req.params.technicianId, req.body?.task, { actorId: req.technicianId || null }));
  } catch (err) { fail(res, err, 'excuse the truck task'); }
});

router.get('/:technicianId', async (req, res) => {
  try {
    res.json({ scoreboard: await scoreboardV2.getScoreboardV2(req.params.technicianId, { month: req.query.month, includeAdminNotes: true }) });
  } catch (err) { fail(res, err, 'load the scoreboard'); }
});

router.get('/:technicianId/year-statement', async (req, res) => {
  try {
    res.json({ statement: await getYearStatement(req.params.technicianId, req.query.year) });
  } catch (err) { fail(res, err, 'load the pay statement'); }
});

module.exports = router;
