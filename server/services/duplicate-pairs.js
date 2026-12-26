'use strict';

/**
 * Every customer pair the Duplicates page lists, for the alerts that name them (attention-bells.js, dashboard-alerts.js).
 * One reader over the page's own three lists (same phone; same address; same name), behind the same gates, so an alert
 * never names a pair the page does not show. Reads only.
 *
 * Fails closed: when the "not a duplicate" answers cannot be read this throws, so an answered pair never comes back.
 * `hideUndone`: an undone merge is an answer too. The pair stays on the page and in the count, but it does not ring again.
 */

const db = require('../models/db');
const { duplicatesSameAddressLive, duplicatesSameNameLive } = require('../config/feature-gates');

const LISTS = [
  { kind: 'phone', find: 'findDuplicateGroups', live: () => true },
  { kind: 'same_address', find: 'findSameAddressGroups', live: () => duplicatesSameAddressLive() },
  { kind: 'same_name', find: 'findSameNameGroups', live: () => duplicatesSameNameLive() },
];

// [{ id, kind, winner, loser, evidence, tier, reasons }]. `id` is the two customer ids in order, so A+B and B+A are one pair.
async function customerDuplicatePairs(conn = db, { hideUndone = false } = {}) {
  const dedupe = require('./customer-dedupe');
  const pairs = new Map();
  for (const { kind, find, live } of LISTS) {
    if (!live()) continue;
    const groups = await dedupe[find](conn, { failClosedOnDismissals: true, respectUndoMergeSuppression: hideUndone });
    const found = groups.flatMap(({ winner, candidates }) => candidates.map(({ loser, evidence, tier, reasons }) => ({ kind, winner, loser, evidence, tier, reasons })));
    for (const pair of found) {
      const id = [String(pair.winner.id), String(pair.loser.id)].sort().join(':');
      if (!pairs.has(id)) pairs.set(id, { id, ...pair });
    }
  }
  return [...pairs.values()];
}

module.exports = { customerDuplicatePairs };
