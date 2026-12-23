const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const featureGates = require('../config/feature-gates');
const { sendLink, LinkTextRefusal, CONSENT_TEXT } = require('../services/walkup-link-text');

// Text me the link: a person types their own number on a staff phone (GATE_WALKUP_LINK_TEXT, owner 2026-12-21).
router.use(adminAuthenticate, requireTechOrAdmin);

router.get('/setup', (req, res) => {
  const enabled = featureGates.walkupLinkTextLive();
  res.json({ enabled, ...(enabled ? { consentText: CONSENT_TEXT } : {}) });
});

router.post('/', async (req, res, next) => {
  if (!featureGates.walkupLinkTextLive()) return res.status(404).json({ enabled: false });
  try {
    return res.json(await sendLink(req, req.body || {}));
  } catch (err) {
    return err instanceof LinkTextRefusal ? res.status(err.status).json({ error: err.message }) : next(err);
  }
});

module.exports = router;
