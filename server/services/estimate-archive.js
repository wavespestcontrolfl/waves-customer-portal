// The one staff archive of an estimate: the Archive button (routes/admin-estimates.js) and a new
// estimate that replaces the lead's old one (admin-estimate-persistence.js). An archived estimate
// leaves the default list and its customer link stops working; unarchive restores both.

const db = require('../models/db');

const LIVE_STATUSES = ['sent', 'viewed'];

const refusal = (message, statusCode) => Object.assign(new Error(message), { statusCode });

// EXACTLY the conversion sweep's predicates (narrow paid-invoice/completed-service evidence +
// none-before disqualifiers) — a pending booking or customer stage must not mint a conversion here.
// Inside a caller's transaction the read runs in a savepoint, so a failed read cannot abort it; a
// failed read answers false, and the classification stays archived_unresolved.
async function convertedAnotherWay(conn, estimateId) {
  const read = (q) => {
    const { whereConversionEligibilitySignal, whereNoConversionBeforeEstimate } = require('./estimate-conversion-guard');
    return q('estimates')
      .where({ id: estimateId })
      .whereNotNull('customer_id')
      .modify(whereConversionEligibilitySignal)
      .modify(whereNoConversionBeforeEstimate)
      .first('id');
  };
  try {
    return Boolean(await (conn.isTransaction ? conn.transaction(read) : read(conn)));
  } catch {
    return false;
  }
}

// Parking a LIVE courtship is a loss outcome too (estimator audit 2026-08-29 P0): an optional staff
// disposition wins; otherwise the row is classified, so it never vanishes from the loss picture.
// Terminal rows already carry theirs. The conversion sweep only scans unarchived rows, so its
// criteria are applied before defaulting to a loss (GH codex P1).
async function dispositionUpdates(conn, estimate, given) {
  if (!LIVE_STATUSES.includes(estimate.status) || estimate.disposition) return {};
  if (given?.disposition !== undefined || given?.declineReason !== undefined) {
    const staff = require('./estimate-disposition').staffDispositionUpdates(given);
    if (staff.error) throw refusal(staff.error, 400);
    return staff.updates;
  }
  return {
    disposition: await convertedAnotherWay(conn, estimate.id) ? 'converted_other_path' : 'archived_unresolved',
    disposition_source: 'system',
    disposition_at: conn.fn.now(),
  };
}

/**
 * Archive `estimate` (a row the caller read). Throws an error with a statusCode when refused.
 * `given` is the optional staff reason ({ disposition, declineReason, … }).
 */
async function archiveEstimate(estimate, { conn = db, given = null } = {}) {
  // Never park a LIVE estimate holding a received (unconsumed, unrefunded) acceptance deposit: it is
  // the customer's money for this estimate. Same rule as the converted-customer auto-archive sweep.
  // Terminal rows archive freely: the deposit sweep already covers them.
  if (LIVE_STATUSES.includes(estimate.status)) {
    const heldDeposit = await conn('estimate_deposits')
      .where({ estimate_id: estimate.id, status: 'received' })
      .first('id');
    if (heldDeposit) {
      throw refusal('This estimate holds a customer deposit. Decline it or let it expire first — the refund runs automatically from those states; archiving now would strand the deposit.', 409);
    }
  }
  const disposition = await dispositionUpdates(conn, estimate, given);
  // Predicate on the OBSERVED state, not just id (codex pre-push P1 TOCTOU): a public decline /
  // accept / conversion sweep committing after the caller's read must not be overwritten by this
  // stale archive classification — the racing writer owns the row's story.
  const [updated] = await conn('estimates')
    .where({ id: estimate.id, status: estimate.status })
    .whereNull('archived_at')
    .modify((q) => (estimate.disposition
      ? q.where({ disposition: estimate.disposition })
      : q.whereNull('disposition')))
    .update({ archived_at: conn.fn.now(), updated_at: conn.fn.now(), ...disposition })
    .returning('*');
  if (!updated) throw refusal('Estimate changed while you were archiving it. Refresh and retry.', 409);
  // Post-write verification (GH codex P2): conversion evidence can commit between the
  // classification SELECT and the archive UPDATE, and the sweep never rescans archived rows — so
  // after a SYSTEM archived_unresolved stamp, re-run the same predicates once.
  if (updated.disposition === 'archived_unresolved' && updated.disposition_source === 'system'
      && await convertedAnotherWay(conn, updated.id)) {
    const [upgraded] = await conn('estimates')
      .where({ id: updated.id, disposition: 'archived_unresolved' })
      .update({ disposition: 'converted_other_path' })
      .returning('*');
    if (upgraded) return upgraded;
  }
  return updated;
}

module.exports = { archiveEstimate };
