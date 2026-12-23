const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');

// The review code a finished visit shows by itself; services/visit-review-code.js decides whether there is one.
// POST because it makes a link. Nothing is sent.
router.use(adminAuthenticate, requireTechOrAdmin);
router.post('/:visitId', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    return res.json(await require('../services/visit-review-code').visitReviewCode(req, req.params.visitId));
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
