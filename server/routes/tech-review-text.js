const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const featureGates = require('../config/feature-gates');

// Text a review link to a known customer, and find that customer by name (GATE_STAFF_REVIEW_TEXT, owner 2026-12-21).
// Both staff roles; services/staff-review-text.js decides whose customers a technician reaches.
router.use(adminAuthenticate, requireTechOrAdmin);

// Off: every path answers before any customer read. The setup read's "no" is a plain 200, so nothing logs as failed.
router.use((req, res, next) => {
  if (featureGates.staffReviewTextLive()) return next();
  return req.method === 'GET' && req.path === '/setup' ? res.json({ enabled: false }) : res.status(404).json({ enabled: false });
});

const service = () => require('../services/staff-review-text');
const answer = (work) => async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    return res.json(await work(req));
  } catch (err) {
    if (err instanceof service().ReviewTextRefusal) return res.status(err.status).json({ error: err.message, ...err.extra });
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    return next(err);
  }
};

router.get('/setup', (req, res) => res.json({ enabled: true }));
router.get('/customers', answer((req) => service().searchCustomers(req, req.query)));
router.get('/prepare', answer((req) => service().prepare(req, req.query)));
router.post('/send', answer((req) => service().send(req, req.body || {})));
router.post('/ai-options', answer((req) => service().aiOptions(req, req.body || {})));

module.exports = router;
