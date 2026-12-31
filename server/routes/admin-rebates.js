// Inventory > Vendors > Rebates (owner only): the programs we watch, what the owner decided and the money they owe us.
const express = require('express');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { loadRebates, decide, removePaid } = require('../services/price-scan/rebates');

const router = express.Router();
router.use(adminAuthenticate, requireAdmin);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const actorOf = (req) => req.technician?.name || req.technician?.email || null;

// A save answers with the new list, so the screen never shows the old one after it.
const saved = (save) => async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id) || !(await save(req))) return res.status(404).json({ error: 'That one is not on the list any more. Reload the page.' });
    return res.json(await loadRebates());
  } catch (err) {
    return err.status === 400 ? res.status(400).json({ error: err.message }) : next(err);
  }
};

router.get('/', async (_req, res, next) => {
  try { return res.json(await loadRebates()); } catch (err) { return next(err); }
});
router.post('/:id', saved((req) => decide(req.params.id, req.body || {}, { by: actorOf(req) })));
router.delete('/paid/:id', saved((req) => removePaid(req.params.id)));

module.exports = router;
