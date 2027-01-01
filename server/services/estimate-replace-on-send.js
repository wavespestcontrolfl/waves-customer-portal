// A newly sent estimate replaces the customer's older open one for the same
// address (owner 2026-12-31). The older row is archived by the same code as the
// Archive button and carries a marker naming its replacement, so its customer
// link can open the new estimate. Unarchiving the old row clears the marker.
// Never throws: the send it follows has already reached the customer.

const db = require('../models/db');
const logger = require('./logger');
const { lockCustomerComms } = require('../utils/customer-comms-lock');

const MARKER = 'replacedBySentEstimate';
const OPEN_STATUSES = ['sent', 'viewed'];
const MAX_CHAIN = 5;

const dataOf = (row) => {
  const data = row?.estimate_data;
  if (typeof data !== 'string') return data || {};
  try { return JSON.parse(data) || {}; } catch { return {}; }
};

// An ordinary single-address estimate. Groups, commercial proposals, new-home
// estimates, plan quotes and price-locked rows keep their own rules.
function ordinary(row) {
  return Boolean(row?.customer_id) && !row.estimate_group_id && !row.price_locked_at
    && !dataOf(row).proposal && !dataOf(row).move
    && !require('./cancellation-resolution/restart').retiresWithLineage(row);
}

// The new estimate must price every service line the old one priced. A line the
// classifier cannot read on either side keeps the old estimate open.
function coversServices(older, newer) {
  const { estimateServiceLines } = require('./call-estimate-service-match');
  const [oldLines, newLines] = [estimateServiceLines(older), estimateServiceLines(newer)];
  return oldLines.length > 0 && oldLines.every((line) => newLines.includes(line));
}

function replaces(newer, older) {
  return OPEN_STATUSES.includes(older.status) && !older.archived_at && ordinary(older)
    && new Date(older.created_at) < new Date(newer.created_at)
    && (!older.expires_at || new Date(older.expires_at) > new Date())
    && require('./estimate-draft-retire').sameProperty({
      draft_property_id: older.property_id, sent_property_id: newer.property_id,
      draft_address: older.address, sent_address: newer.address,
    })
    && coversServices(older, newer);
}

// Under the customer's lock: both rows are read again, so a customer who
// accepted either one in the meantime keeps it.
async function replaceOne(conn, newerId, olderId, customerId) {
  return conn.transaction(async (trx) => {
    await lockCustomerComms(trx, customerId);
    const rows = await trx('estimates').whereIn('id', [newerId, olderId]).where({ customer_id: customerId });
    const newer = rows.find((row) => row.id === newerId);
    const older = rows.find((row) => row.id === olderId);
    if (!newer || !older || !OPEN_STATUSES.includes(newer.status) || newer.archived_at || !ordinary(newer) || !replaces(newer, older)) return false;
    await require('./estimate-archive').archiveEstimate(older, { conn: trx });
    await trx('estimates').where({ id: olderId }).update({
      estimate_data: trx.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ [MARKER]: { estimateId: newerId, at: new Date().toISOString() } })]),
    });
    await require('./slot-reservation').releaseEstimateHolds({ estimateId: olderId, database: trx });
    await require('./audit-log').recordAuditEvent({
      actor_type: 'system', action: 'estimate.replaced_by_sent_estimate', resource_type: 'estimate', resource_id: olderId,
      metadata: { replaced_by_estimate_id: newerId }, trx,
    });
    return true;
  });
}

// `delivered`: the send reached the customer on a real channel. A suppressed or
// failed send replaces nothing.
async function replaceOlderOpenEstimates(sent, { delivered = false, conn = db } = {}) {
  const replaced = [];
  try {
    if (!delivered || !ordinary(sent)) return replaced;
    const older = await conn('estimates')
      .where({ customer_id: sent.customer_id }).whereNot({ id: sent.id })
      .whereIn('status', OPEN_STATUSES).whereNull('archived_at');
    for (const row of older.filter((candidate) => replaces(sent, candidate))) {
      // One refused row (a deposit, a change mid-flight) never stops the rest.
      const done = await replaceOne(conn, sent.id, row.id, sent.customer_id)
        .catch((err) => logger.warn(`[estimate-replace-on-send] estimate ${row.id} kept open beside ${sent.id}: ${err.message}`));
      if (done) replaced.push(row.id);
    }
  } catch (err) {
    logger.warn(`[estimate-replace-on-send] check failed for estimate ${sent?.id}: ${err.message}`);
  }
  if (replaced.length) logger.info(`[estimate-replace-on-send] estimate ${sent.id} replaced ${replaced.join(', ')}`);
  return replaced;
}

// The estimate an archived, replaced row now points at: the end of a chain of
// up to MAX_CHAIN replacements, or null when a link is missing or it is longer. The caller decides whether it may be shown.
async function replacementFor(conn, estimate) {
  let current = estimate;
  for (let hop = 0; hop <= MAX_CHAIN; hop += 1) {
    const nextId = current?.archived_at ? dataOf(current)[MARKER]?.estimateId : null;
    if (!nextId) return current === estimate ? null : current;
    if (hop === MAX_CHAIN) return null;
    current = await conn('estimates').where({ id: nextId, customer_id: estimate.customer_id }).first();
    if (!current) return null;
  }
  return null;
}

module.exports = { replaceOlderOpenEstimates, replacementFor, MARKER };
