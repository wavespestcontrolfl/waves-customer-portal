'use strict';

/**
 * /api/admin/contact-requests: an admin decides on a second contact entered at a visit
 * (services/customer-contact-requests.js). Admin only: a technician can ask and withdraw (admin-visit-customer-info.js),
 * never decide. Two taps: the preview says what approving does and carries a `version`; approve sends only that version
 * and whether to save the email, and the server rebuilds everything else from the request row.
 */
const express = require('express');
const { validate: isUuid } = require('uuid');
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { noStore } = require('../middleware/no-store');
const Requests = require('../services/customer-contact-requests');

const router = express.Router();
router.use(adminAuthenticate, requireAdmin, noStore);

const answer = (work, idOf = (req) => req.params.id) => async (req, res, next) => {
  try {
    if (!isUuid(idOf(req))) return res.status(404).json({ error: 'Request not found' });
    return res.json(await work(req));
  } catch (err) {
    if (err?.refusal) return res.status(err.refusal.status).json(err.refusal.body);
    return next(err);
  }
};

router.get('/', answer(async (req) => ({ request: await Requests.openRequestFor(db, req.query.customerId) }), (req) => req.query.customerId));
router.get('/:id/preview', answer((req) => Requests.previewApproval(db, req.params.id, { includeEmail: req.query.email === '1' })));
router.post('/:id/approve', answer((req) => Requests.approveRequest(db, req, req.params.id, { version: req.body?.version, includeEmail: req.body?.includeEmail === true })));
router.post('/:id/reject', answer((req) => Requests.rejectRequest(db, req, req.params.id)));

module.exports = router;
