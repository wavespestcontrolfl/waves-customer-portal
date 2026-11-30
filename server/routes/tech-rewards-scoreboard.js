/**
 * A technician's own rewards scoreboard (Monthly Scorecard v2 PR 8), dark behind GATE_TECH_REWARDS_SCOREBOARD.
 *
 * GET /?month=YYYY-MM           { scoreboard }: the signed-in technician's Monthly Scorecard v2 (6 parts,
 *                               flat monthly bonus, monthly reviews + step, streak, busy-season top prize,
 *                               flat stay bonus, YTD commission). No customer PII.
 * GET /year-statement?year=YYYY { statement }: the signed-in technician's pay statement for one calendar year,
 *                               from their finalized paychecks (services/tech-rewards-year-statement.js).
 * GET /availability             { available }: light check for showing the Scoreboard tab.
 *
 * Own numbers only (owner ruling 2026-11-04): a technician sees their own numbers, never another technician's.
 * Off answers 404 { enabled: false } after staff login check and before any query. Read only. No-store.
 */
const express = require('express');
const logger = require('../services/logger');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { techRewardsScoreboardLive } = require('../config/feature-gates');
const scoreboard = require('../services/tech-rewards-scoreboard');
const scoreboardV2 = require('../services/tech-scorecard-v2-scoreboard');
const { getYearStatement } = require('../services/tech-rewards-year-statement');

const router = express.Router();

const gateOn = () => typeof techRewardsScoreboardLive === 'function' && techRewardsScoreboardLive();

router.use(adminAuthenticate, requireTechOrAdmin);
router.get('/availability', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json({ available: gateOn() });
});
router.use((req, res, next) => {
  if (!gateOn()) return res.status(404).json({ enabled: false });
  return next();
});
router.use((req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });

// Own numbers only: a technicianId naming anyone other than the caller is refused before any read.
router.use((req, res, next) => {
  const asked = req.query.technicianId;
  if (asked !== undefined && (typeof asked !== 'string' || asked.toLowerCase() !== String(req.technicianId).toLowerCase())) {
    return res.status(403).json({ error: 'You can view only your own scoreboard.' });
  }
  return next();
});

function fail(res, err, what) {
  if (err instanceof scoreboard.ScoreboardError) return res.status(err.status).json({ error: err.message });
  logger.error(`[tech-rewards-scoreboard] ${what} read failed (${err.code || err.name || 'error'})`);
  return res.status(500).json({ error: `The ${what} failed to load. Try again.` });
}

router.get('/', async (req, res) => {
  try {
    return res.json({ scoreboard: await scoreboardV2.getScoreboardV2(req.technicianId, { month: req.query.month }) });
  } catch (err) { return fail(res, err, 'scoreboard'); }
});

router.get('/year-statement', async (req, res) => {
  try {
    return res.json({ statement: await getYearStatement(req.technicianId, req.query.year) });
  } catch (err) { return fail(res, err, 'pay statement'); }
});

module.exports = router;
