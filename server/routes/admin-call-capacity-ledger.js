'use strict';

/**
 * Admin API for Matt's Area-Capacity View + Weekly 15-Minute Promise Ledger
 * (Phase 2b, owner 2026-12-18 "go all", $0/mo, read-only, admin-only).
 *
 *   GET /api/admin/call-capacity-ledger?days=7
 */

const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { loadCallCapacityPromiseLedger } = require('../services/call-capacity-promise-ledger');

router.use(adminAuthenticate, requireAdmin);

router.get('/', async (req, res, next) => {
  try {
    const rawDays = req.query.days;
    const days = rawDays === undefined || rawDays === '' ? 7 : Number(rawDays);
    if (!Number.isInteger(days) || days < 1 || days > 14) {
      return res.status(400).json({ error: 'days must be a whole number from 1 to 14.' });
    }
    const payload = await loadCallCapacityPromiseLedger({ days });
    return res.json(payload);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
