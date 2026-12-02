'use strict';

const express = require('express');
const db = require('../models/db');
const { authenticate } = require('../middleware/auth');
const { noStore } = require('../middleware/no-store');
const {
  SUPPORTED_PROGRAM_GUIDE_LINES,
  buildPortalProgramGuide,
} = require('../services/portal-program-guides');

const router = express.Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(noStore);
router.use(authenticate);

// GET /api/program-guides/:serviceLine — authenticated account-holder read of
// the seasonal program overview (Lawn Care, Pest Control, Tree & Shrub, Mosquito)
// tailored to the active customer's local jurisdiction and plan options.
router.get('/:serviceLine', async (req, res, next) => {
  try {
    const { serviceLine } = req.params;
    if (!SUPPORTED_PROGRAM_GUIDE_LINES.includes(serviceLine)) {
      return res.status(400).json({ error: 'Unsupported program guide service line' });
    }

    const rawPropertyId = req.query.propertyId != null ? String(req.query.propertyId).trim() : '';
    const propertyId = rawPropertyId || null;
    if (propertyId && !UUID_RE.test(propertyId)) {
      return res.status(400).json({ error: 'Invalid propertyId' });
    }

    const result = await buildPortalProgramGuide({
      db,
      customer: req.customer,
      serviceLine,
      propertyId,
    });

    if (!result.available) {
      return res.status(404).json({ available: false, reason: result.reason });
    }

    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
