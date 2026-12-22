'use strict';

/**
 * GET / PUT /api/admin/visit-customer-info/:visitId: the "Customer info" card on a visit (services/visit-customer-info.js).
 * A technician reaches only a visit assigned to them (403 otherwise) and saves only while it is live; an admin reaches any.
 * PUT body: { section: 'sprinklers' | 'pets', customerId, version, changes: {...}, clear: [...] }. A save made over facts
 * that changed since they were read is 409 { code: 'info_changed', info } and writes nothing. Staff only; sends nothing.
 */
const express = require('express');
const { validate: isUuid } = require('uuid');
const db = require('../models/db');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { noStore } = require('../middleware/no-store');
const { rateLimitKey } = require('../middleware/rate-limit-key');
const Contacts = require('../services/customer-contact-requests');
const { readVisitCustomerInfo, saveVisitCustomerInfo } = require('../services/visit-customer-info');

const router = express.Router();
router.use(adminAuthenticate, requireTechOrAdmin, noStore);

const saveLimiter = require('express-rate-limit')({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Too many saves. Wait a few minutes.' },
});

const answer = (work, key = 'info') => async (req, res, next) => {
  try {
    if (!isUuid(req.params.visitId)) return res.status(404).json({ error: 'Scheduled service not found' });
    return res.json({ [key]: await work(req) });
  } catch (err) {
    if (err?.refusal) return res.status(err.refusal.status).json(err.refusal.body);
    // lockOwnedLiveVisit: the visit was reassigned, finished or removed before the save.
    if (['service_not_assigned', 'not_found'].includes(err?.code)) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
};

router.get('/:visitId', answer((req) => readVisitCustomerInfo(db, req, req.params.visitId)));
router.put('/:visitId', saveLimiter, answer((req) => saveVisitCustomerInfo(db, req, req.params.visitId, req.body)));

// The second contact: a technician asks, an admin decides (admin-contact-requests.js). No contact slot is written here.
const contacts = (work) => answer((req) => work(db, req, req.params.visitId, req.body), 'contact');
router.get('/:visitId/contact', contacts(Contacts.readVisitContacts));
router.post('/:visitId/contact', saveLimiter, contacts(Contacts.askForContact));
router.post('/:visitId/contact/withdraw', saveLimiter, contacts(Contacts.withdrawRequest));

module.exports = router;
