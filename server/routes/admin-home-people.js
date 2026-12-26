/**
 * People at a customer's home (services/home-people.js). Admin only: every row names another customer.
 *
 * GET    /api/admin/home-people/:customerId            -> { people: [...] }
 * PUT    /api/admin/home-people/:customerId/:personId  body { role }: tie them, or change the role
 * DELETE /api/admin/home-people/:customerId/:personId  take the tie away (either way round)
 */
const express = require('express');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { HomePeopleError, listHomePeople, setHomePerson, removeHomePerson } = require('../services/home-people');

const router = express.Router();
router.use(adminAuthenticate, requireAdmin);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS = { bad_role: 400, same_record: 400 };
const by = (req) => `admin:${req.technician?.name || req.technicianId || 'unknown'}`.slice(0, 100);

// Both ids, folded the way Postgres stores them; a bad one answers 400 before anything is read.
router.param('customerId', (req, res, next, id) => (UUID.test(id) ? next() : res.status(400).json({ error: 'Unknown customer' })));
router.param('personId', (req, res, next, id) => (UUID.test(id) ? next() : res.status(400).json({ error: 'Unknown customer' })));

const handle = (work) => async (req, res) => {
  try {
    return res.json(await work(req, req.params.customerId.toLowerCase(), req.params.personId?.toLowerCase()));
  } catch (err) {
    if (err instanceof HomePeopleError) return res.status(STATUS[err.code] || 409).json({ error: err.message });
    logger.error(`[admin-home-people] ${req.method} failed: ${err.code || err.name}`);
    return res.status(500).json({ error: 'Could not load or save the people at this home' });
  }
};

router.get('/:customerId', handle(async (_req, customerId) => ({ people: await listHomePeople(customerId) })));
router.put('/:customerId/:personId', handle(async (req, homeId, personId) => {
  await setHomePerson({ homeId, personId, role: String(req.body?.role || ''), setBy: by(req) });
  return { ok: true };
}));
router.delete('/:customerId/:personId', handle(async (req, customerId, otherId) => {
  await removeHomePerson({ customerId, otherId, removedBy: by(req) });
  return { ok: true };
}));

module.exports = router;
