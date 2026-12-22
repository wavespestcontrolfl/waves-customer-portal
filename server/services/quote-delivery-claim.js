/**
 * The delivery claim on a quote while its link is being sent. A county flag on
 * the premise withdraws a published quote (website-quote-withdrawal.js); while a
 * claim is fresh that withdrawal refuses to commit, so nobody receives a link
 * that has just stopped working. The same protocol as the admin send and the
 * extension. Used by the quote run (public-quote.js) and by the text that goes
 * ten minutes later (quote-tool-text.js).
 */

const { randomUUID } = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { ADDRESS_UNVERIFIED_ABSENT_SQL, DELIVERY_CLAIM_NOT_LIVE_SQL, estimateOffCustomerSurface } = require('../utils/estimate-claim-sql');

const CLAIM_STAMP_SQL = "jsonb_set(COALESCE(estimate_data, '{}'::jsonb), '{estimatorEngine}', COALESCE(estimate_data->'estimatorEngine', '{}'::jsonb) || jsonb_build_object('delivering_at', ?::text, 'delivering_token', ?::text), true)";

// A GROUPED quote's link renders its published siblings too: every link-visible
// one is locked in id order. null = one of them is off the customer surface.
async function lockVisibleSiblings(trx, estimateId, groupId) {
  const siblings = await trx('estimates')
    .where({ estimate_group_id: groupId })
    .whereNot({ id: estimateId })
    .whereNull('archived_at')
    // …'sending' too: the public renderer's link-visible scope
    // includes it (codex r51 P1); a sibling under another sender's
    // live claim refuses this claim, which withholds the sends.
    .whereIn('status', ['sending', 'sent', 'viewed', 'expired'])
    .whereRaw("(status <> 'expired' OR ((sent_at IS NOT NULL OR viewed_at IS NOT NULL) AND COALESCE(disposition, '') <> 'expired_unsent'))")
    .orderBy('id')
    .forUpdate()
    .select('id', 'estimate_data');
  if (siblings.some((sib) => estimateOffCustomerSurface({ estimate_data: sib.estimate_data }))) return null;
  return siblings.map((sib) => sib.id);
}

/**
 * Claims the quote and its link-visible siblings with one token. null = off the
 * customer surface, or under another sender's live claim: do not send the link.
 * Throws on a database error or a short sibling claim, with nothing stamped.
 */
async function takeQuoteDeliveryClaim(estimateId) {
  const token = randomUUID();
  const taken = await db.transaction(async (trx) => {
    // Group advisory lock first, then the anchor, then the siblings (codex r48 P1).
    const groupRow = await trx('estimates').where({ id: estimateId }).first('estimate_group_id');
    if (groupRow?.estimate_group_id) {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['estimate-group-send', String(groupRow.estimate_group_id)]);
    }
    const row = await trx('estimates')
      .where({ id: estimateId })
      .whereNull('archived_at')
      .whereRaw(ADDRESS_UNVERIFIED_ABSENT_SQL)
      .whereRaw(DELIVERY_CLAIM_NOT_LIVE_SQL)
      .forUpdate()
      .first('id');
    if (!row) return false;
    const siblingIds = groupRow?.estimate_group_id ? await lockVisibleSiblings(trx, estimateId, groupRow.estimate_group_id) : [];
    if (!siblingIds) return false;
    const claimedAt = new Date().toISOString();
    await trx('estimates').where({ id: estimateId }).update({
      estimate_data: trx.raw(CLAIM_STAMP_SQL, [claimedAt, token]),
      updated_at: trx.fn.now(),
    });
    if (siblingIds.length) {
      const stamped = await trx('estimates')
        .whereIn('id', siblingIds)
        .whereRaw(DELIVERY_CLAIM_NOT_LIVE_SQL)
        .update({ estimate_data: trx.raw(CLAIM_STAMP_SQL, [claimedAt, token]), updated_at: trx.fn.now() });
      // Any short claim rolls the whole attempt back.
      if (Number(stamped) !== siblingIds.length) {
        throw Object.assign(new Error('sibling delivery claim unavailable'), { code: 'SIBLING_CLAIM_UNAVAILABLE' });
      }
    }
    return true;
  });
  return taken ? token : null;
}

/** Token-fenced; the shared release also completes a deferred invalidation. Never throws. */
async function releaseQuoteDeliveryClaim(estimateId, token) {
  try {
    const adminEstimates = require('../routes/admin-estimates');
    await adminEstimates.clearEstimateDeliveryClaim(estimateId, token);
    const groupRow = await db('estimates').where({ id: estimateId }).first('id', 'estimate_group_id');
    if (groupRow?.estimate_group_id) await adminEstimates.clearGroupSiblingDeliveryClaims(groupRow, token);
  } catch (err) {
    logger.warn(`[quote-delivery-claim] release failed (ages out by TTL): ${err.code || err.name || 'db_error'}`);
  }
}

module.exports = { takeQuoteDeliveryClaim, releaseQuoteDeliveryClaim };
