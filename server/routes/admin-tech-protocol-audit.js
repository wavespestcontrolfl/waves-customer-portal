/**
 * The Audit tab in Staff > Pay: which lawn visits followed their protocol, worked out by services/lawn-protocol-check.js.
 * Admin only, read-only.
 *
 * GET /?period=   one time of the chart tabs (chart-window.js PERIODS, usual 6m): { unit, unfinished, buckets: [{ start, end }],
 *                 techs: [{ id, name, notChecked, buckets: [{ start, end, checked, followed }] }], visits: those that did not follow }.
 */
const express = require('express');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { sendCharts } = require('../services/chart-window');
const { lawnProtocolCheck } = require('../services/lawn-protocol-check');

const router = express.Router();
router.use(adminAuthenticate);
router.use(requireAdmin);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

router.get('/', sendCharts('6m', (period) => lawnProtocolCheck(period)));

// The error text can carry SQL (with customer names): log a code only.
router.use((err, req, res, _next) => {
  logger.error(`[admin-tech-protocol-audit] check failed (${err.code || err.name || 'error'})`);
  res.status(500).json({ error: 'Could not check the visits.' });
});

module.exports = router;
