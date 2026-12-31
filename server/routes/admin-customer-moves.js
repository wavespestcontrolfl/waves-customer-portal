/**
 * Admin moving routes (owner 2026-11-02), mounted
 * under /api/admin/customers so Customer 360's Moving card can call them.
 *
 *   GET  /:id/moves         the customer's latest 5 moves and where "Text
 *                           moving link" opens ({ phone, hasTexts }). With
 *                           GATE_MOVING_ESTIMATE on, each
 *                           move carries new_home ({ action, estimateId,
 *                           reason }) for the "Estimate for new home" button;
 *                           each move carries apply ({ action,
 *                           reason }) for the "Apply move" button. A prepay
 *                           or monthly refusal adds steps (BILLING_STEPS).
 *   GET  /:id/moves/:moveId/estimate-source
 *                           what the estimator needs to start the new
 *                           house's estimate (moving PR B1). 404 when
 *                           GATE_MOVING_ESTIMATE is off; 409 { code, error }
 *                           when the move cannot get one.
 *   GET  /:id/moves/:moveId/apply-preview
 *                           what "Apply move" would do (moving PR B2): the
 *                           primary change, the old-house plans that stop
 *                           after move-out, the termite pickup task, and the
 *                           version the confirm must send. 409 { code, error }
 *                           when the move cannot be applied.
 *   POST /:id/moves/:moveId/apply { version }
 *                           apply it. 409 apply_changed when the preview is
 *                           stale; a step that fails answers { code, error,
 *                           progress } and the next confirm resumes it.
 *   POST /:id/moving-link   open (or reuse) the customer's move and answer its
 *                           link { url, moveId, status }. Sends nothing.
 *   POST /:id/moving-email  email the link on this staff click { ok, sent, reason }.
 *
 * The list, the link and the email also answer a technician for a customer on
 * their route; the rest are requireAdmin. Per route: this router shares the
 * /api/admin/customers prefix with routers that admit technicians, so it must
 * not gate paths it does not own.
 */
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const { isTechnicianRequest, lockOwnCustomer, ownCustomerOnly } = require('../services/technician-visit-scope');
const { movingEstimateLive, techQuickLinkTextsLive } = require('../config/feature-gates');
const Moves = require('../services/customer-moves');
// A knex error message carries the query's bindings (typed addresses, link
// tokens): log the code only (AGENTS.md, no PII in logs).
const errCode = (err) => String(err?.code || err?.name || 'error');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const adminOnly = [adminAuthenticate, requireAdmin];
// The card's status and its link (owner 2026-12-30): the office, or a technician for a customer on their route. A technician
// reads the newest move only (and, for a text, the phone to write to: their inbox may not hold the thread; none while they may not text links), and of the new home whether its address is known and its city. The new home's estimate and
// Apply move change what the customer is billed: the office's.
const MOVE_FIELDS = ['id', 'status', 'closed_reason', 'closed_at', 'link_sent_at', 'link_channel', 'submitted_at', 'address_verdict', 'move_out_date', 'move_in_date', 'applied_at', 'pause_reminder_at', 'pause_reminder_sent',
  'pause_state', 'paused_at', 'pause_ends_on'];
function moveForTechnician(move) {
  const address = typeof move.normalized_address === 'string' ? JSON.parse(move.normalized_address) : move.normalized_address;
  return {
    ...Object.fromEntries(MOVE_FIELDS.map((field) => [field, move[field]])),
    typed_address: Boolean(move.typed_address),
    normalized_address: address ? { city: address.city } : null,
  };
}

async function liveCustomer(req, res, next) {
  const id = String(req.params.id || '');
  if (!UUID_RE.test(id)) return res.status(404).json({ error: 'Customer not found' });
  try {
    const customer = await db('customers').where({ id }).whereNull('deleted_at').first('id');
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    return next();
  } catch (err) {
    logger.error(`[admin-customer-moves] customer lookup failed (${errCode(err)})`);
    return res.status(500).json({ error: 'Could not load the customer' });
  }
}

router.get('/:id/moves', adminAuthenticate, requireTechOrAdmin, ownCustomerOnly, async (req, res) => {
  const id = String(req.params.id || '');
  if (!UUID_RE.test(id)) return res.status(404).json({ error: 'Customer not found' });
  try {
    const [rows, text] = await Promise.all([Moves.recentMoves(id, 5), Moves.textTarget(id)]);
    if (isTechnicianRequest(req)) {
      return res.json({ estimateEnabled: false, moves: rows.slice(0, 1).map(moveForTechnician), text: techQuickLinkTextsLive() ? { phone: text.phone, hasTexts: false } : null });
    }
    const estimateEnabled = movingEstimateLive();
    const moves = await Promise.all(rows.map(async (move) => ({
      ...move,
      new_home: estimateEnabled ? await Moves.newHomeAction(move) : null,
      apply: await Moves.applyAction(move),
    })));
    return res.json({ estimateEnabled, moves, text });
  } catch (err) {
    logger.error(`[admin-customer-moves] list failed (${errCode(err)})`);
    return res.status(500).json({ error: 'Could not load moves' });
  }
});

// The customer's move, opened if there is none. For a technician the route is proven again in the transaction that opens it.
function openMove(req) {
  const open = (conn) => Moves.openMoveForCustomer(req.params.id, { actorId: req.technicianId || null, conn });
  if (!isTechnicianRequest(req)) return open();
  return db.transaction(async (trx) => {
    if (await lockOwnCustomer(trx, req, req.params.id)) return open(trx);
    throw Object.assign(new Error('Customer not found'), { statusCode: 404, isOperational: true });
  });
}

router.post('/:id/moving-link', adminAuthenticate, requireTechOrAdmin, ownCustomerOnly, liveCustomer, async (req, res) => {
  try {
    const move = await openMove(req);
    const url = await Moves.movingLinkFor(move);
    return res.json({ url, moveId: move.id, status: move.status });
  } catch (err) {
    if (err.isOperational) return res.status(err.statusCode).json({ error: err.message });
    logger.error(`[admin-customer-moves] link failed (${errCode(err)})`);
    return res.status(500).json({ error: 'Could not make the moving link' });
  }
});

router.post('/:id/moving-email', adminAuthenticate, requireTechOrAdmin, ownCustomerOnly, liveCustomer, async (req, res) => {
  try {
    const result = await Moves.sendMovingEmail({ move: await openMove(req), actorId: req.technicianId || null });
    return res.json({ ok: result.ok, sent: result.sent, reason: result.reason, moveId: result.moveId });
  } catch (err) {
    if (err.isOperational) return res.status(err.statusCode).json({ error: err.message });
    logger.error(`[admin-customer-moves] email failed (${errCode(err)})`);
    return res.status(500).json({ error: 'Could not send the moving email' });
  }
});

router.get('/:id/moves/:moveId/estimate-source', ...adminOnly, liveCustomer, async (req, res) => {
  try {
    return res.json(await Moves.moveEstimateSource(req.params.id, String(req.params.moveId || '')));
  } catch (err) {
    if (err instanceof Moves.MoveError) return res.status(err.status).json(moveErrorBody(err));
    logger.error(`[admin-customer-moves] estimate source failed (${errCode(err)})`);
    return res.status(500).json({ error: 'Could not load the move for an estimate' });
  }
});

function moveErrorBody(err) {
  return {
    error: err.message,
    code: err.code,
    ...(err.estimateId ? { estimateId: err.estimateId } : {}),
    ...(err.progress ? { progress: err.progress } : {}),
  };
}

router.get('/:id/moves/:moveId/apply-preview', ...adminOnly, liveCustomer, async (req, res) => {
  try {
    return res.json(await Moves.applyMovePreview(req.params.id, String(req.params.moveId || '')));
  } catch (err) {
    if (err instanceof Moves.MoveError) return res.status(err.status).json(moveErrorBody(err));
    logger.error(`[admin-customer-moves] apply preview failed (${errCode(err)})`);
    return res.status(500).json({ error: 'Could not read what Apply move would do' });
  }
});

router.post('/:id/moves/:moveId/apply', ...adminOnly, liveCustomer, async (req, res) => {
  try {
    const version = typeof req.body?.version === 'string' ? req.body.version : '';
    const result = await Moves.applyMove(req.params.id, String(req.params.moveId || ''), {
      version, actorId: req.technicianId || null,
    });
    return res.json(result);
  } catch (err) {
    if (err instanceof Moves.MoveError) return res.status(err.status).json(moveErrorBody(err));
    logger.error(`[admin-customer-moves] apply failed (${errCode(err)})`);
    return res.status(500).json({
      error: 'Apply move stopped. Refresh the card: it shows what is left, and Apply move resumes from there.',
      ...(err && err.progress ? { progress: err.progress } : {}),
    });
  }
});

module.exports = router;
