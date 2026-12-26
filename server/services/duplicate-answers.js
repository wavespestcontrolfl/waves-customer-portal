'use strict';

// "These two are not one customer": the one writer of a person's answer, for the Duplicates page and the alert's button.

const db = require('../models/db');

/**
 * Under the pair's own lock, so a merge of the same pair and this answer never interleave. It replaces what an undone
 * merge left there (that one keeps the pair on the page), and any earlier answer.
 */
async function recordNotDuplicate({ idA, idB, reason = null, by }, conn = db) {
  const [a, b] = [idA, idB].sort();
  await conn.transaction(async (trx) => {
    await require('./customer-dedupe').acquirePairAdjudicationLock(trx, a, b);
    await trx('customer_duplicate_dismissals').insert({ customer_id_a: a, customer_id_b: b, reason, created_by: by })
      .onConflict(['customer_id_a', 'customer_id_b']).merge(['reason', 'created_by']);
  });
}

module.exports = { recordNotDuplicate };
