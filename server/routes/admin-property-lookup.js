const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { performPropertyLookup } = require('./property-lookup-v2');
const { lookupOptionsFor } = require('../services/property-lookup/lookup-callers');

router.use(adminAuthenticate, requireTechOrAdmin);

// GET /api/admin/lookup/property?address=...
router.get('/property', async (req, res, next) => {
  try {
    const { address } = req.query;
    if (!address) return res.status(400).json({ error: 'Address required' });

    // Scope decision: lookup-callers.js (admin_lookup_get: no answer surface).
    const lookup = await performPropertyLookup(address, lookupOptionsFor('admin_lookup_get'));

    res.json({
      property: lookup.propertyRecord || lookup.rentcast || null,
      satellite: lookup.satellite,
      enriched: lookup.enriched,
      aiAnalysis: lookup.aiAnalysis,
      errors: lookup.errors,
      meta: lookup.meta,
    });
  } catch (err) { next(err); }
});

module.exports = router;
