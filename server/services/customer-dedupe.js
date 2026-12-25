/**
 * customer-dedupe — duplicate-customer detection, tiering, and merge executor.
 *
 * Duplicates are grouped by normalized 10-digit phone, then tiered:
 *   green  — names compatible (equal, or one side empty/"Unknown"), addresses
 *            compatible (normalized street key match, or the loser has none),
 *            and the losing row is a shell (no Stripe/billing/portal
 *            artifacts). Safe to auto-merge on the gated cron.
 *   yellow — anything ambiguous: name conflicts, address disagreement (often a
 *            genuine multi-property customer — offer link-as-property, not
 *            merge), unit/zip conflicts, or billing on the losing row. Surfaces
 *            in the /admin/customers/duplicates review queue.
 *   red    — different last names AND different addresses on a shared line:
 *            almost certainly two people. Report-only; never one-click merged.
 *
 * Two profiles of one multi-property account (same customers.account_id) at
 * two different house numbers share the phone by design and are never listed
 * (separateAccountProperties; owner rulings 2026-08-15 and 2026-10-26).
 *
 * A second, review-only group kind sits beside the phone groups (owner ruling
 * 2026-10-03, GATE_DUPLICATES_SAME_ADDRESS): "same address, different phone" —
 * two live residential customers at the same premise (customer-address-match's
 * canonical comparator, unit-strict) who share NO phone. A family member who
 * calls from another number mints a second customer; the office finds and
 * merges it here after the fact instead of the call pausing. Those groups are
 * NEVER green: findSameAddressGroups is a separate function the auto-merge
 * cron does not call, and executeMerge refuses mode 'auto' for that kind.
 *
 * A third review-only kind (GATE_DUPLICATES_SAME_NAME): "same name, different
 * phone and address" — live customers whose normalized first AND last name are
 * equal and that neither queue above lists (a call through a relay service or a
 * garbled imported address mints one). Same guarantees: findSameNameGroups is
 * never read by the auto-merge cron and executeMerge refuses mode 'auto'.
 *
 * The merge executor discovers every FK column referencing customers(id) from
 * information_schema at run time (110+ tables and growing — a hardcoded list
 * would rot silently) and repoints each inside one transaction. The losing row
 * is soft-deleted with its phone/email replaced by sentinels, because intake
 * phone lookups (webhook, call pipeline) match on raw phone and do not all
 * filter deleted_at — a merged-away row must never be matchable again. The
 * full original row is preserved in customer_merge_journal.
 */
const db = require('../models/db');
const { savepointRead: ledgerReferenceRead } = require('../utils/savepoint-read');
const AutomationMerge = require('./merge-automation-enrollments');
const logger = require('./logger');
const { HOLD_FLAG, isDisputeHoldReason, embedPriorHoldReason, withoutPriorHoldReason, priorHoldReasonOf } = require('./collections/collection-hold');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const { BILLING_DELIVERY_FIELDS, mergedBillingChannelUpdates } = require('./billing-delivery-channels');
const { pairCustomersAtSameAddress } = require('./customer-address-match');
const { normalizePropertyType } = require('./pricing-engine/commercial-helpers');
const { isResidenceProperty } = require('./customer-properties');
const { FORMER_CUSTOMER_STAGES } = require('./customer-stages');
// The retire write's sentinel phone (merge-retired.js) marks a merged-away row.
const { MERGE_RETIRED_PHONE_PREFIX } = require('./merge-retired');
const { NEW_SOD_COLUMNS, NEW_SOD_DATE_COLUMNS, clearedNewSodColumns } = require('./lawn-sod-holds');
const {
  CONTROLLER_TIMER_FIELDS, clearedControllerTimer, controllerTimerOf, hasControllerTimer, settleKeptControllerTimer,
} = require('./controller-timer');
const { dateOnlyString } = require('../utils/datetime-et');

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

function phone10(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

// Suffix and directional words are identity-bearing ("100 Oak St" is not
// "100 Oak Ave"; "100 1st St N" is not "100 1st St S") — so they are
// CANONICALIZED, never dropped: every spelled-out variant maps to its short
// form and the whole street is squashed so spacing variants ("De Soto" vs
// "Desoto") compare equal. Real prod pairs pinned in tests: "221 36th St NE"
// ≡ "221 36th Street Northeast", "5350 Desoto Rd" ≡ "5350 De Soto Rd Apt
// 1418" (same key, unit captured separately). A missing-vs-present suffix or
// directional now reads as a conflict — that fails toward the review queue,
// never toward an auto-merge.
const STREET_WORD_CANON = {
  street: 'st', str: 'st',
  avenue: 'ave', av: 'ave',
  road: 'rd', drive: 'dr', lane: 'ln', court: 'ct',
  circle: 'cir', terrace: 'ter', trail: 'trl', boulevard: 'blvd',
  place: 'pl', parkway: 'pkwy', highway: 'hwy', glen: 'gln',
  cove: 'cv', point: 'pt', bend: 'bnd', crossing: 'xing',
  north: 'n', south: 's', east: 'e', west: 'w',
  northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw',
};
// Units may carry a hyphenated suffix letter ("Apt 12-B") that distinguishes
// separate properties — the hyphen survives until the unit is captured, then
// strips from the captured value so "12-B" ≡ "12B" but ≠ "12-C".
const UNIT_RE = /\b(?:apt|apartment|unit|ste|suite|lot|bldg|building|trlr|rm)\s*#?\s*([a-z0-9]+(?:-[a-z0-9]+)*)\b/;

function normalizeStreetKey(raw) {
  if (!raw) return null;
  let s = String(raw).toLowerCase()
    .replace(/[.,#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let unit = null;
  const unitMatch = s.match(UNIT_RE);
  if (unitMatch) {
    unit = unitMatch[1].replace(/-/g, '');
    s = s.replace(unitMatch[0], ' ');
  }
  s = s.replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  const m = s.match(/^(\d+[a-z]?)\s+(.+)$/);
  if (!m) return null;
  const number = m[1];
  const words = m[2].split(' ').filter(Boolean).map((w) => STREET_WORD_CANON[w] || w);
  if (!words.length) return null;
  return { key: `${number} ${words.join('')}`, unit };
}

function normName(raw) {
  const v = String(raw || '').trim().toLowerCase();
  return (v === 'unknown' || v === 'n/a' || v === 'na') ? '' : v;
}

// Compatible = equal or one side missing. "Trent Ryles" vs "Trent Ryals" is a
// conflict on purpose — typo-variants go to the review queue, never auto-merge.
function namesCompatible(a, b) {
  const ok = (x, y) => !x || !y || x === y;
  return ok(normName(a.first_name), normName(b.first_name))
    && ok(normName(a.last_name), normName(b.last_name));
}

// A unit can live in address_line2 ("Apt 4", "#4", or a bare "4") instead of
// embedded in line1 — both must feed the unit comparison or same-building
// different-unit rows read as a clean match.
function unitFromLine2(line2) {
  if (!line2) return null;
  const s = String(line2).toLowerCase().replace(/[.,#]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const m = s.match(UNIT_RE);
  if (m) return m[1].replace(/-/g, '');
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s) && s.length <= 8 ? s.replace(/-/g, '') : null;
}

// Case-preserving unit substring from a raw address_line1 ("...Apt 1418" →
// "Apt 1418") — used when a merge must carry a loser-only unit onto a
// street-only winner's address_line2.
function rawUnitText(line1) {
  if (!line1) return null;
  const m = String(line1).match(/\b(?:apt|apartment|unit|ste|suite|lot|bldg|building|trlr|rm)\s*#?\s*[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*\b/i);
  return m ? m[0].trim() : null;
}

function addressCompat(winner, loser) {
  const wRaw = String(winner.address_line1 || '').trim();
  const lRaw = String(loser.address_line1 || '').trim();
  const wk = normalizeStreetKey(winner.address_line1);
  const lk = normalizeStreetKey(loser.address_line1);
  // A NON-EMPTY address that doesn't parse (PO Box, lot name, no leading
  // street number) is not "missing" — it's an address we can't compare.
  // Identical raw strings still match; anything else fails toward review,
  // never toward an auto-merge. Not a positive conflict either: a PO Box vs
  // a street address can be the same person's mailing/service split, so it
  // must not feed the two-people red rule.
  if ((wRaw && !wk) || (lRaw && !lk)) {
    if (!lRaw) return { status: 'loser_missing' };
    if (!wRaw) return { status: 'winner_missing' };
    const squash = (s) => s.toLowerCase().replace(/\s+/g, ' ');
    return squash(wRaw) === squash(lRaw) ? { status: 'match' } : { status: 'unparsable' };
  }
  if (!lk && !wk) return { status: 'both_missing' };
  if (!lk) return { status: 'loser_missing' };
  if (!wk) return { status: 'winner_missing' };
  if (wk.key !== lk.key) return { status: 'conflict' };
  const wUnit = wk.unit || unitFromLine2(winner.address_line2);
  const lUnit = lk.unit || unitFromLine2(loser.address_line2);
  if (wUnit && lUnit && wUnit !== lUnit) return { status: 'unit_conflict' };
  const wz = String(winner.zip || '').slice(0, 5);
  const lz = String(loser.zip || '').slice(0, 5);
  if (wz && lz && wz !== lz) return { status: 'zip_conflict' };
  // ZIP is nullable — when it can't disambiguate, the city must: the same
  // street key exists in multiple service-area cities (100 Main St Bradenton
  // vs Sarasota are different properties).
  if (!(wz && lz)) {
    const wc = String(winner.city || '').trim().toLowerCase();
    const lc = String(loser.city || '').trim().toLowerCase();
    if (wc && lc && wc !== lc) return { status: 'city_conflict' };
  }
  return { status: 'match' };
}

const ADDRESS_COMPATIBLE = new Set(['match', 'loser_missing', 'winner_missing', 'both_missing']);
// Every way two addresses can be POSITIVELY different (as opposed to merely
// unknown). Any of these plus differing last names = two people = red.
const ADDRESS_CONFLICTS = new Set(['conflict', 'unit_conflict', 'zip_conflict', 'city_conflict']);

// ---------------------------------------------------------------------------
// Hard blockers — what makes a losing row NOT a shell
// ---------------------------------------------------------------------------

// Row counts in any of these tables mean the loser has real business history.
// Green (auto) refuses ALL of them; manual merges repoint them (that is the
// point of a merge) but still refuse the both-have-Stripe case below.
const AUTO_BLOCKER_TABLES = [
  'payment_methods', 'invoices', 'payments', 'scheduled_services',
  'service_records', 'customer_contracts', 'annual_prepay_terms',
  'estimate_deposits', 'estimate_card_holds', 'termite_bonds',
  'customer_credit_ledger',
  // An assigned promo/referral/custom discount is billing state the discount
  // engine reads at invoice/estimate time — silently repointing one onto a
  // live account grants a discount nobody approved. Review queue instead.
  'customer_discounts',
  // Same-family membership drives the 10% Multi-Home Discount — auto-merge must
  // never silently grant or drop discount eligibility. Review queue instead.
  'multi_home_family_members',
  // Active plan holds carry held_monthly_rate & moved_visits (partial unique on
  // customer_id + family_key WHERE status='active') — operator review required.
  'plan_holds',
  // Issued price-change notices carry emailed tokens & delivery/viewing history
  // — never delete or overwrite a colliding notice on auto-merge.
  'price_change_notices',
];

// Batched: one grouped count per table for the whole candidate set, not one
// query per (loser, table) — detection runs on dashboard/API paths.
async function batchAutoBlockers(database, losers) {
  const byId = new Map(losers.map((l) => [l.id, []]));
  for (const loser of losers) {
    if (loser.stripe_customer_id) byId.get(loser.id).push('stripe_customer_id');
    if (loser.password_hash) byId.get(loser.id).push('portal_login');
    // A default third-party payer is billing state: invoice creation resolves
    // scheduled_service.payer_id ?? customers.payer_id, so silently retiring
    // a payer-linked row flips the merged account to self-pay and bills the
    // homeowner instead of the AP payer. Review-queue only; the manual path
    // transfers or refuses inside executeMerge.
    if (loser.payer_id) byId.get(loser.id).push('third_party_payer');
    // A non-null billing_mode (per_application / annual_prepay) is billing
    // state: the monthly cron reads NULL as legacy monthly membership, so
    // retiring the only row that carries the mode flips the merged account
    // to the wrong cadence. Review-queue only; the manual path transfers or
    // refuses inside executeMerge.
    if (loser.billing_mode) byId.get(loser.id).push('billing_mode');
    // A priced row (admin-set monthly_rate on a lead) carries accepted
    // billing terms the backfill deliberately does not copy — losing them
    // before the first invoice exists is unrecoverable. Review queue.
    if (Number(loser.monthly_rate) > 0) byId.get(loser.id).push('monthly_rate');
    // A live-stage row (any stage whereLiveCustomer treats as a real
    // customer — active, won, or at-risk) is never a disposable shell:
    // retiring it would drop account state (stage/tier/rate) the merge
    // deliberately does not copy. A won/at_risk row can carry pricing and
    // membership state before its first invoice exists. Also feeds winner
    // selection: live rows weigh like billed rows.
    if (REAL_CUSTOMER_STAGES.has(loser.pipeline_stage)) byId.get(loser.id).push('live_stage');
  }
  const ids = [...byId.keys()];
  if (!ids.length) return byId;
  for (const table of AUTO_BLOCKER_TABLES) {
    try {
      const rows = await database(table).whereIn('customer_id', ids)
        .groupBy('customer_id').select('customer_id').count('* as n');
      for (const row of rows) {
        if (Number(row.n) > 0 && byId.has(row.customer_id)) byId.get(row.customer_id).push(table);
      }
    } catch (e) {
      // Fail closed: a table we can't check is a table we can't clear.
      logger.warn(`[customer-dedupe] blocker check failed on ${table}: ${e.message}`);
      ids.forEach((id) => byId.get(id).push(`${table} (check failed)`));
    }
  }
  return byId;
}

async function loserAutoBlockers(database, loser) {
  const map = await batchAutoBlockers(database, [loser]);
  return map.get(loser.id) || [];
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

// The stages whereLiveCustomer treats as a real customer — mirrored here so
// blocker/winner logic can't drift from the live-customer definition.
const REAL_CUSTOMER_STAGES = new Set(['active_customer', 'won', 'at_risk']);

function winnerScore(row) {
  return (row.stripe_customer_id ? 8 : 0)
    + (row.password_hash ? 4 : 0)
    + (REAL_CUSTOMER_STAGES.has(row.pipeline_stage) ? 2 : 0);
}

// extraScore lets detection weight real business rows (invoices, scheduled
// services, ...) ABOVE the static column signals — a newer billed row must
// never lose to an older shell, because executeMerge deliberately backfills
// only contact fields and would retire the billed row's account state
// (tier/rate/member_since) with it.
// Final tie-breaker is the customer id: equal scores with identical
// created_at (bulk imports) must not fall back to the input row order, or the
// queue read and a later eligibility read (neither has an ORDER BY) can pick
// different winners for the same unchanged group (Codex #5858 round 3 P2).
function pickWinner(rows, extraScore = () => 0) {
  return [...rows].sort((a, b) =>
    ((winnerScore(b) + extraScore(b)) - (winnerScore(a) + extraScore(a)))
    || (new Date(a.created_at) - new Date(b.created_at))
    || String(a.id).localeCompare(String(b.id)))[0];
}

// ---------------------------------------------------------------------------
// Same-person cluster (public quote wizard)
// ---------------------------------------------------------------------------

const SAME_PERSON_MAX_ROWS = 10;

function isLiveRow(row) {
  return row.active !== false && !row.deleted_at;
}

// addressCompat is permissive on purpose (a missing unit or locality is not a
// conflict, and two identical unparseable lines match). Linking a public
// quote needs POSITIVE agreement instead, read through the shared address
// normalizer (Codex #7249 rounds 1-2 found three unit shapes this file's own
// first-token unit parse merged: "Floor 2"/"Floor 3", "Bldg C Apt 2"/"Bldg C
// Apt 3", and inline "Bldg 2"/"Apt 2"):
// - the street part (any trailing inline unit peeled by splitStreetLineUnit)
//   parses to the same street key, with no unit text left inside it;
// - the full unit keys are equal (premiseUnitKey: the inline unit and line 2
//   joined, then keyed by unitLineValueKey, where Apt/Unit/Suite/# are one
//   dwelling designator while Bldg/Floor/Space/Lot stay, so "Bldg 2" never
//   equals "Apt 2", and a multi-part unit compares every part; no unit on
//   both rows counts as equal);
// - the ZIPs are equal, or, when either ZIP is blank, both cities are
//   present and equal.
function strictPremise(row) {
  const { splitStreetLineUnit, premiseUnitKey } = require('../utils/address-normalizer');
  const streetKey = normalizeStreetKey(splitStreetLineUnit(String(row.address_line1 || '')).street);
  if (!streetKey || streetKey.unit) return null;
  return { street: streetKey.key, unit: premiseUnitKey(row.address_line1, row.address_line2) };
}

function samePremiseStrict(a, b) {
  if (addressCompat(a, b).status !== 'match') return false;
  const pa = strictPremise(a);
  const pb = strictPremise(b);
  if (!pa || !pb || pa.street !== pb.street || pa.unit !== pb.unit) return false;
  const az = String(a.zip || '').slice(0, 5);
  const bz = String(b.zip || '').slice(0, 5);
  if (az && bz) return az === bz;
  const ac = String(a.city || '').trim().toLowerCase();
  return Boolean(ac) && ac === String(b.city || '').trim().toLowerCase();
}

function everySamePerson(a, b) {
  return namesCompatible(a, b) && samePremiseStrict(a, b);
}

// A phone that matches 2..10 customer rows which are ALL one person at ONE
// premise (names compatible, the same parsed street, unit and ZIP or city,
// pairwise AND against what the visitor typed) resolves to the row the nightly sweep would keep.
// Anything else returns null: a shared household or business line is not
// one person, so the caller must not link to an arbitrary row of it.
// typed = { first_name, last_name, address_line1, address_line2, city, zip }.
async function resolveSamePersonCluster(database, rows, typed = {}) {
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > SAME_PERSON_MAX_ROWS) return null;
  if (!rows.every(isLiveRow)) return null;
  for (let i = 0; i < rows.length; i += 1) {
    if (!everySamePerson(typed, rows[i])) return null;
    for (let j = i + 1; j < rows.length; j += 1) {
      if (!everySamePerson(rows[i], rows[j])) return null;
    }
  }
  const blockersById = await batchAutoBlockers(database, rows);
  const businessBoost = (r) => 16 * (blockersById.get(r.id) || [])
    .filter((b) => b !== 'stripe_customer_id' && b !== 'portal_login').length;
  return pickWinner(rows, businessBoost);
}

function pairKey(idA, idB) {
  return idA < idB ? [idA, idB] : [idB, idA];
}

// revertMerge's dismissal (see below) uses this EXACT reason as a sentinel
// so runAutoMergeSweep alone can recognize and skip it — a regular "not a
// duplicate" verdict (blank or free-text reason from POST /dismiss) never
// collides with it. findDuplicateGroups treats it as a NON-hiding dismissal
// by default (Codex round 1 P2): recording customer_duplicate_dismissals on
// undo used to hide the pair from the review queue and every eligibility
// check FOREVER, with no reopen endpoint — an undone merge must stay
// reviewable for a human to re-merge on purpose, it must just never be
// auto-merged again.
const UNDO_MERGE_DISMISSAL_REASON = 'undo_merge';

// Detection output travels to the admin browser via the review-queue route —
// never ship the stored credential hash or raw Stripe id; the UI only needs
// existence booleans for its badges.
function sanitizeCustomer(row) {
  const { password_hash: passwordHash, stripe_customer_id: stripeCustomerId, ...rest } = row;
  return { ...rest, has_portal_login: !!passwordHash, has_stripe: !!stripeCustomerId };
}

// The pure pair verdict (tier + reasons) from two customer rows and the
// loser's blocker list — shared by findDuplicateGroups' queue build and
// executeMerge's per-pair under-lock recheck for the auto sweep, so the two
// can never drift.
function classifyPair(winner, loser, blockers) {
  const addr = addressCompat(winner, loser);
  const namesOk = namesCompatible(winner, loser);
  const reasons = [];
  if (!namesOk) reasons.push('name_conflict');
  if (!ADDRESS_COMPATIBLE.has(addr.status)) reasons.push(`address_${addr.status}`);
  blockers.forEach((blocker) => reasons.push(`loser_has_${blocker}`));
  const lastNamesDiffer = normName(winner.last_name) && normName(loser.last_name)
    && normName(winner.last_name) !== normName(loser.last_name);
  let tier = 'green';
  // Different last name at a POSITIVELY different address (different
  // street, unit, ZIP, or city) = two people sharing a line.
  if (lastNamesDiffer && ADDRESS_CONFLICTS.has(addr.status)) tier = 'red';
  else if (reasons.length) tier = 'yellow';
  return { loser, tier, reasons, namesOk, addrStatus: addr.status };
}

// Two profiles of ONE multi-property account (customers.account_id: the
// property switcher's rows, one per home) at two different house numbers are
// that account's separate properties, not a duplicate — the phone is shared by
// design. Owner verdict 2026-08-15 ("not duplicates — separate records kept
// intentionally") on every such pair, and 2026-10-26: stop listing them. The
// queue hides the pair like a dismissed one (after tiering and demotion, so no
// other pair's tier moves); such a pair is never green, so the auto sweep is
// unchanged. Narrower than the same-name queue's whole-account skip on purpose:
// one premise entered twice on an account (same house number, the street
// spelled another way, or no parsable address) still lists.
function separateAccountProperties(winner, loser) {
  if (!winner.account_id || winner.account_id !== loser.account_id) return false;
  const w = normalizeStreetKey(winner.address_line1);
  const l = normalizeStreetKey(loser.address_line1);
  return Boolean(w && l && w.key.split(' ')[0] !== l.key.split(' ')[0]);
}

// Every column the group build + blocker probes + winner pick read — ONE
// list so the queue read and the sweep's under-lock group re-read can't
// drift apart in what they see.
const DUPLICATE_GROUP_COLUMNS = ['id', 'first_name', 'last_name', 'email', 'phone', 'address_line1',
  'address_line2', 'city', 'zip', 'stripe_customer_id', 'password_hash',
  'pipeline_stage', 'lead_source', 'created_at', 'payer_id', 'billing_mode', 'monthly_rate', 'account_id'];

// ONE phone group → its identity clusters, each with a picked winner and the
// classified (tier + reasons) candidates under it — group-level demotion
// included. Pure over the member rows + their blocker lists. Shared by
// findDuplicateGroups' queue build and the auto sweep's under-lock recheck
// (lockedPairAutoEligibility), so a pair the queue would demote or re-win
// can never read green under the lock (Codex #4694 round 4 P1).
function buildPhoneGroupCandidates(members, blockersById) {
  const evaluatePair = (winner, loser) => classifyPair(winner, loser, blockersById.get(loser.id) || []);
  // Partition the phone group into IDENTITY CLUSTERS: repeatedly pick the
  // strongest remaining row and pull in every name-compatible member.
  // Multiple clusters = the phone is shared by multiple identities. Each
  // cluster gets its own group + winner, so loser-vs-loser duplicates of a
  // second identity are surfaced and mergeable — not stuck behind a single
  // picked winner they conflict with.
  //
  // Cluster SEEDS must have a known name: a blank/"Unknown" row is
  // name-compatible with everyone, so seeding from it would collapse
  // genuinely distinct identities into one cluster and hide the conflict.
  // Unnamed rows attach to the single known identity when there is exactly
  // one; with multiple known identities they are unattributable and form
  // their own cluster, which flips multiIdentity and demotes everything to
  // review.
  // Weight = COUNT of business signals (billing tables + active stage),
  // excluding stripe/portal which winnerScore already weighs — a Stripe-only
  // shell (24 under a binary boost) must never outrank a row with actual
  // invoices/services.
  const businessBoost = (r) => 16 * (blockersById.get(r.id) || [])
    .filter((b) => b !== 'stripe_customer_id' && b !== 'portal_login').length;
  const hasKnownName = (m) => !!(normName(m.first_name) || normName(m.last_name));
  let pool = members.filter(hasKnownName);
  const unnamed = members.filter((m) => !hasKnownName(m));
  const clusters = [];
  while (pool.length) {
    const w = pickWinner(pool, businessBoost);
    const mine = [w];
    const rest = [];
    for (const m of pool) {
      if (m.id === w.id) continue;
      (namesCompatible(w, m) ? mine : rest).push(m);
    }
    clusters.push(mine);
    pool = rest;
  }
  if (unnamed.length) {
    if (clusters.length === 1) {
      clusters[0].push(...unnamed);
    } else {
      const w = pickWinner(unnamed, businessBoost);
      clusters.push([w, ...unnamed.filter((m) => m.id !== w.id)]);
    }
  }
  // Re-pick each cluster's winner AFTER membership settles: named rows seed
  // clusters (identity), but an unnamed row appended later can be the real
  // account (invoices/Stripe/active) — it must be the kept row, with the
  // name backfilled from the merged duplicate, not retired under a shell.
  const finalClusters = clusters.map((cluster) => {
    const w = pickWinner(cluster, businessBoost);
    return [w, ...cluster.filter((m) => m.id !== w.id)];
  });
  // Conflict evidence is structural (cluster count), NOT queue-visibility:
  // dismissing a red pair hides it from the queue, but the other identity
  // still exists as a cluster, so the shells stay demoted below.
  const multiIdentity = finalClusters.length > 1;

  return finalClusters.map((cluster, idx) => {
    const winner = cluster[0];
    const candidates = cluster.slice(1).map((loser) => evaluatePair(winner, loser));
    // Cross-identity pairs surface once, on the first cluster's card, so
    // the shared-phone conflict stays visible and dismissable.
    if (idx === 0) {
      for (const other of finalClusters.slice(1)) candidates.push(evaluatePair(winner, other[0]));
    }
    if (multiIdentity) {
      for (const c of candidates) {
        if (c.tier === 'green') {
          c.tier = 'yellow';
          c.reasons.push('group_has_identity_conflict');
        }
      }
    }
    return { winner, candidates };
  });
}

// The operator's "not a duplicate" verdicts as a Set of `${a}:${b}` pair keys
// (ids ordered by pairKey) — ONE reader for the phone queue and the
// same-address queue. The dismissals table is keyed on the customer PAIR, not
// a phone, so a pair that shares no phone is dismissable with no schema change.
async function readDismissedPairKeys(database, { failClosedOnDismissals = false, respectUndoMergeSuppression = false } = {}) {
  // Fail-open: an unreadable dismissals table only means an adjudicated pair
  // re-appears in the queue — never hide detection behind it.
  try {
    return new Set(
      (await database('customer_duplicate_dismissals').select('customer_id_a', 'customer_id_b', 'reason'))
        // An undo-merge suppression hides the pair ONLY from the automatic
        // sweep (respectUndoMergeSuppression: true) — every other caller
        // (the review queue, dashboard alert, IB tool, manual-merge
        // eligibility recheck) must keep surfacing it so a human can still
        // choose to re-merge it.
        .filter((d) => respectUndoMergeSuppression || d.reason !== UNDO_MERGE_DISMISSAL_REASON)
        .map((d) => `${d.customer_id_a}:${d.customer_id_b}`),
    );
  } catch (e) {
    // Display fails OPEN (a dismissed pair reappearing in the queue is
    // annoying, not dangerous). The auto-WRITER fails CLOSED: merging blind
    // to operator "not a duplicate" verdicts is how a dismissed pair gets
    // auto-merged anyway.
    if (failClosedOnDismissals) throw e;
    logger.warn(`[customer-dedupe] dismissals read failed (continuing without): ${e.message}`);
    return new Set();
  }
}

async function findDuplicateGroups(database = db, { failClosedOnDismissals = false, respectUndoMergeSuppression = false } = {}) {
  // Live ROWS only (active + not deleted) — deliberately NOT restricted to
  // whereLiveCustomer's real-customer stages: the duplicates this tool exists
  // to clean up ARE lead-stage shells (intake guards refuse ambiguous
  // linking and mint new_lead rows on repeat calls — every green shell in
  // the prod dry-run is one). Retiring a shell that duplicates a real
  // customer is the feature; identity compatibility + the shell blockers,
  // not pipeline stage, are what make it safe. The active/deleted filter
  // still matters: a churned inactive record must never be picked as a
  // winner — its Stripe/portal signals would outrank a NEW active shell and
  // the merge would retire the active row into a hidden customer.
  const rows = await database('customers')
    .where('active', true)
    .whereNull('deleted_at')
    .whereRaw("COALESCE(phone, '') <> ''")
    .select(...DUPLICATE_GROUP_COLUMNS);
  const byPhone = new Map();
  for (const row of rows) {
    const p10 = phone10(row.phone);
    if (!p10) continue;
    if (!byPhone.has(p10)) byPhone.set(p10, []);
    byPhone.get(p10).push(row);
  }

  const dismissed = await readDismissedPairKeys(database, { failClosedOnDismissals, respectUndoMergeSuppression });

  // Batch the blocker lookups across every duplicate-phone member up front —
  // cross-identity candidates need them too, not just same-cluster losers.
  const allMembers = [];
  for (const members of byPhone.values()) {
    if (members.length >= 2) allMembers.push(...members);
  }
  const blockersById = await batchAutoBlockers(database, allMembers);

  const groups = [];
  for (const [p10, members] of byPhone) {
    if (members.length < 2) continue;
    for (const { winner, candidates } of buildPhoneGroupCandidates(members, blockersById)) {
      // Dismissals filter the VISIBLE queue only — after demotion, so
      // adjudicating one pair never re-greens the rest of the group. Two
      // properties of one account leave it the same way.
      const visible = candidates.filter((c) => {
        const [a, b] = pairKey(winner.id, c.loser.id);
        return !dismissed.has(`${a}:${b}`) && !separateAccountProperties(winner, c.loser);
      });
      if (visible.length) {
        groups.push({
          phone10: p10,
          winner: sanitizeCustomer(winner),
          candidates: visible.map((c) => ({
            loser: sanitizeCustomer(c.loser),
            tier: c.tier,
            reasons: c.reasons,
            evidence: { phone10: p10, names_compatible: c.namesOk, address: c.addrStatus },
          })),
        });
      }
    }
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Same address, different phone (review-only; GATE_DUPLICATES_SAME_ADDRESS)
// ---------------------------------------------------------------------------

const SAME_ADDRESS_KIND = 'same_address';
// Always the first reason on a same-address candidate: the page labels the
// section from the group kind, and this keeps the reason list non-empty so the
// pair can never read as an unqualified green.
const SAME_ADDRESS_REASON = 'same_address_different_phone';
// The pair is at one address but a record has no usable phone (blank or
// malformed), so "different phone" would be a lie: still listed (a likely
// duplicate household), labeled plainly.
const SAME_ADDRESS_PHONE_MISSING_REASON = 'same_address_phone_missing';
// Same address AND the same phone, but a record is not in the phone queue
// (not marked active), so this section is the only place the pair shows.
const SAME_ADDRESS_PHONE_SHARED_REASON = 'same_address_phone_shared';

// Contact-slot columns the carry prediction reads. Selected for same-address
// rows only so the card can say what the merge will do with the phone; they
// are stripped before the row is shipped to the browser.
const SAME_ADDRESS_SLOT_COLUMNS = [
  'service_contact_name', 'service_contact_phone', 'service_contact_email', 'service_contact_role',
  'service_contact2_name', 'service_contact2_phone', 'service_contact2_email', 'service_contact2_role',
  'service_contact3_name', 'service_contact3_phone', 'service_contact3_email', 'service_contact3_role',
];

// Visits that still describe a real future appointment (the ICS eligibility
// helper's own set — one definition of "upcoming").
const UPCOMING_VISIT_STATUSES = ['pending', 'confirmed'];

// Commercial (and multi-unit / HOA / business) rows are never same-household
// candidates. The canonical classifier lives in pricing-engine/commercial-
// helpers; the tier column carries a 'commercial' sentinel the same way
// rate-review's isCommercialCustomer reads it.
function isCommercialRow(row) {
  return normalizePropertyType(row.property_type) === 'commercial'
    || normalizePropertyType(row.waveguard_tier) === 'commercial';
}

// The phone queue's own live-row rule (findDuplicateGroups: active = true, not
// deleted, a parseable phone) — ONE predicate so a pair deferred to that queue
// is really visible there. `active IS NULL` is live for the same-address read
// but NOT for the phone queue, which this change must leave exactly as it is.
function qualifiesForPhoneQueue(row) {
  return row.active === true && !row.deleted_at && !!phone10(row.phone);
}

// Pure, two stages (buildSameAddressGroups runs both). Stage 1 —
// sameAddressEdges: customers = live rows (DUPLICATE_GROUP_COLUMNS +
// property_type, waveguard_tier); properties = active customer_properties rows
// ({ customer_id, address_line1, address_line2, city, zip, property_type });
// dismissed = Set of pairKey strings. Returns the pair edges: same premise,
// no shared phone, residential, not dismissed. Stage 2 —
// assembleSameAddressGroups: winner + candidates per group, review-only: tier
// is 'yellow' unless the existing two-people rule reads the pair red, never
// 'green'.
function sameAddressEdges({ customers, properties = [], dismissed = new Set() }) {
  const byId = new Map();
  for (const row of customers) {
    if (row.active === false || row.deleted_at || isCommercialRow(row)) continue;
    byId.set(String(row.id), row);
  }
  const { isStackedUnitPropertyType } = require('./estimator-engine/unit-scope-model');
  // customers.address_* is the MIRROR of the customer's primary property
  // (is_primary). When that primary row exists and is not a residence (a
  // rental, a family member's home, a client-managed address, commercial) the
  // mirrored address is not where the customer lives either, so it must not be
  // a candidate. No property row at all (legacy): the customer row stays.
  const primaryProp = new Map();
  for (const prop of properties) {
    if (prop.is_primary === true && byId.has(String(prop.customer_id))) primaryProp.set(String(prop.customer_id), prop);
  }
  const isResidence = (prop) => !isCommercialRow(prop) && isResidenceProperty(prop);
  const candidates = [];
  for (const row of byId.values()) {
    const primary = primaryProp.get(String(row.id));
    if (primary && !isResidence(primary)) continue;
    candidates.push({
      customerId: row.id, matchedVia: 'primary',
      address_line1: row.address_line1, address_line2: row.address_line2, city: row.city, zip: row.zip,
      // Stacked-building types match only on a named, equal unit.
      multiUnit: isStackedUnitPropertyType(row.property_type) || (primary ? isStackedUnitPropertyType(primary.property_type) : false),
    });
  }
  for (const prop of properties) {
    // A saved property counts only when it can be where the customer LIVES
    // (customer-properties' own residence rule): a rental, a family member's
    // home or a client-managed address must not pair its owner with whoever
    // actually lives there.
    if (!byId.has(String(prop.customer_id)) || !isResidence(prop)) continue;
    candidates.push({
      customerId: prop.customer_id, matchedVia: 'property',
      address_line1: prop.address_line1, address_line2: prop.address_line2, city: prop.city, zip: prop.zip,
      multiUnit: isStackedUnitPropertyType(prop.property_type) || (!prop.property_type && isStackedUnitPropertyType(byId.get(String(prop.customer_id)).property_type)),
    });
  }
  // Edges: same premise, not dismissed, and not a pair the PHONE queue lists.
  // A shared phone defers to the phone queue only when BOTH rows actually
  // qualify for it (qualifiesForPhoneQueue — the phone queue's own live-row
  // predicate); otherwise the pair would vanish from both, so it stays here,
  // labeled as sharing a phone.
  const edges = new Map();
  for (const pair of pairCustomersAtSameAddress(candidates)) {
    const a = byId.get(pair.a);
    const b = byId.get(pair.b);
    if (!a || !b) continue;
    const pa = phone10(a.phone);
    if (pa && pa === phone10(b.phone) && qualifiesForPhoneQueue(a) && qualifiesForPhoneQueue(b)) continue;
    const [lo, hi] = pairKey(a.id, b.id);
    if (dismissed.has(`${lo}:${hi}`)) continue;
    edges.set(`${lo}:${hi}`, {
      ids: [lo, hi],
      via: { [pair.a]: pair.via.a, [pair.b]: pair.via.b },
      matched: { [pair.a]: pair.matched.a, [pair.b]: pair.matched.b },
    });
  }
  return { byId, edges };
}

function assembleSameAddressGroups({ byId, edges: allEdges }, { blockersById = new Map(), upcomingVisits = null } = {}) {
  const edges = new Map(allEdges);
  const businessBoost = (r) => 16 * (blockersById.get(r.id) || [])
    .filter((b) => b !== 'stripe_customer_id' && b !== 'portal_login').length;
  const groups = [];
  // Each round: the strongest remaining row wins, its direct neighbours are
  // the candidates, and every edge among the group's own members is spent
  // (merging them into the winner covers it). Edges to outsiders survive for a
  // later round, so no pair is dropped and the loop always shrinks.
  while (edges.size) {
    const inEdges = new Set();
    for (const { ids } of edges.values()) ids.forEach((id) => inEdges.add(id));
    const winner = pickWinner([...inEdges].map((id) => byId.get(id)), businessBoost);
    const losers = [];
    for (const { ids } of edges.values()) {
      if (ids.includes(winner.id)) losers.push(byId.get(ids[0] === winner.id ? ids[1] : ids[0]));
    }
    const verdicts = new Map(losers.map((loser) => [loser.id, classifyPair(winner, loser, blockersById.get(loser.id) || [])]));
    const edgeOf = (loserId) => {
      const [lo, hi] = pairKey(winner.id, loserId);
      return edges.get(`${lo}:${hi}`);
    };
    groups.push({
      kind: SAME_ADDRESS_KIND,
      phone10: null,
      winner: decorateSameAddress(sanitizeCustomer(winner), winner, upcomingVisits),
      candidates: losers.map((loser) => {
        const verdict = verdicts.get(loser.id);
        const { via, matched } = edgeOf(loser.id);
        const phones = { winner: phone10(winner.phone) ? 'usable' : 'none', loser: phone10(loser.phone) ? 'usable' : 'none' };
        const phonesMissing = phones.winner === 'none' || phones.loser === 'none';
        const phonesShared = !phonesMissing && phone10(winner.phone) === phone10(loser.phone);
        // What a merge would do with the loser's phone — the executor's own
        // prediction, so the confirmation copy can never promise otherwise.
        const { status: carryStatus, slot: carrySlot } = predictWinnerBackfills(winner, loser).phoneCarry;
        return {
          loser: decorateSameAddress(sanitizeCustomer(loser), loser, upcomingVisits),
          // Review-only by construction: green never leaves this function.
          tier: verdict.tier === 'red' ? 'red' : 'yellow',
          reasons: [sameAddressLeadReason({ phonesMissing, phonesShared }), ...verdict.reasons],
          evidence: {
            kind: SAME_ADDRESS_KIND,
            // True only when BOTH records have a usable phone and the keys
            // differ. A shared key is normally the phone queue's pair; it is
            // listed here only when a record is not in that queue.
            phones_differ: !phonesMissing && !phonesShared,
            phones,
            phone_state: phonesShared ? 'shared_phone' : (phones.winner === 'none' && phones.loser === 'none' ? 'both_missing' : (phonesMissing ? 'one_missing' : 'both_usable')),
            phone_carry: { status: carryStatus, slot: carrySlot },
            names_compatible: verdict.namesOk,
            address: verdict.addrStatus,
            matched_via: { winner: via[winner.id], loser: via[loser.id] },
            // The address each side matched on (a customer's own row or a saved
            // property), so the page can show the premise the pair shares.
            matched_address: { winner: matched[winner.id], loser: matched[loser.id] },
          },
        };
      }),
    });
    // Spend the winner's own edges (all shown above), plus an edge between two
    // of its candidates ONLY when merging both into the winner can cover it —
    // a red candidate cannot be merged, so an edge that touches one stays for
    // a later round (it may be the only mergeable pair among the three).
    const coverable = new Set(losers.filter((l) => verdicts.get(l.id).tier !== 'red').map((l) => l.id));
    for (const [key, { ids }] of [...edges]) {
      const [x, y] = ids;
      const winnerEdge = x === winner.id || y === winner.id;
      if (winnerEdge || (coverable.has(x) && coverable.has(y))) edges.delete(key);
    }
  }
  return groups;
}

function buildSameAddressGroups(input) {
  return assembleSameAddressGroups(sameAddressEdges(input), input);
}

function sameAddressLeadReason({ phonesMissing, phonesShared }) {
  if (phonesMissing) return SAME_ADDRESS_PHONE_MISSING_REASON;
  return phonesShared ? SAME_ADDRESS_PHONE_SHARED_REASON : SAME_ADDRESS_REASON;
}

function decorateSameAddress(sanitized, row, upcomingVisits) {
  const shipped = { ...sanitized };
  for (const col of SAME_ADDRESS_SLOT_COLUMNS) delete shipped[col];
  return {
    ...shipped,
    upcoming_visits: upcomingVisits ? (upcomingVisits.get(String(row.id)) || 0) : null,
  };
}

// ONE bounded read (a fixed handful of queries, never per customer): the live
// customers that have a street address on the row or on an active property,
// those properties, the dismissals, the blocker counts for the members of a
// pair, and one grouped upcoming-visit count. Cost is one scan of the live
// customers table (the phone queue already does the same) plus an in-memory
// bucket-by-house-number pairing, so it grows linearly with customers.
// The rows same-address detection reads. ids = null reads the whole live
// table (the queue); an id list narrows every leg to those customers (the
// merge-time pair recheck, which must not rescan the building under locks).
async function readSameAddressRows(database, ids = null, { failClosed = false } = {}) {
  const customerColumns = [...DUPLICATE_GROUP_COLUMNS, 'active', 'deleted_at', 'property_type', 'waveguard_tier', ...SAME_ADDRESS_SLOT_COLUMNS].map((c) => `c.${c}`);
  const customerQuery = database('customers as c')
    .where((q) => q.where('c.active', true).orWhereNull('c.active'))
    .whereNull('c.deleted_at')
    .where((q) => q
      .whereRaw("COALESCE(c.address_line1, '') <> ''")
      .orWhereExists(function hasPropertyAddress() {
        this.select(database.raw('1')).from('customer_properties as p0')
          .whereRaw('p0.customer_id = c.id')
          .where('p0.active', true)
          .whereRaw("COALESCE(p0.address_line1, '') <> ''");
      }));
  if (ids) customerQuery.whereIn('c.id', ids);
  const customers = await customerQuery.select(...customerColumns);
  let properties = [];
  try {
    const propertyQuery = database('customer_properties as cp')
      .join('customers as c', 'cp.customer_id', 'c.id')
      .where('cp.active', true)
      .where((q) => q.where('c.active', true).orWhereNull('c.active'))
      .whereNull('c.deleted_at')
      .whereRaw("COALESCE(cp.address_line1, '') <> ''");
    if (ids) propertyQuery.whereIn('c.id', ids);
    // relationship / occupancy_type decide whether a saved property is where
    // the customer lives (customer-properties' isResidenceProperty).
    properties = await propertyQuery.select('cp.customer_id', 'cp.address_line1', 'cp.address_line2', 'cp.city', 'cp.zip',
      'cp.property_type', 'cp.occupancy_type', 'cp.relationship', 'cp.is_primary');
  } catch (e) {
    // Best-effort like customer-address-match's property leg: without it only
    // customer-row addresses pair, which under-reports, never over-merges.
    // An alert reads it fail-closed: a short list would close standing bells.
    if (failClosed) throw e;
    logger.warn(`[customer-dedupe] same-address property leg skipped: ${e.message}`);
  }
  return { customers, properties };
}

// Upcoming (pending / confirmed, today or later) visit counts for a set of
// customers, one grouped query. null when unreadable: the card then simply
// omits the count (best-effort, never fails the queue).
async function readUpcomingVisitCounts(database, customerIds, label) {
  try {
    const { etDateString } = require('../utils/datetime-et');
    const rows = await database('scheduled_services')
      .whereIn('customer_id', customerIds)
      .whereIn('status', UPCOMING_VISIT_STATUSES)
      .where('scheduled_date', '>=', etDateString())
      .groupBy('customer_id')
      .select('customer_id')
      .count('* as n');
    return new Map(rows.map((r) => [String(r.customer_id), Number(r.n)]));
  } catch (e) {
    logger.warn(`[customer-dedupe] ${label} upcoming-visit counts unavailable: ${e.message}`);
    return null;
  }
}

async function findSameAddressGroups(database = db, { failClosedOnDismissals = false, respectUndoMergeSuppression = false } = {}) {
  const { customers, properties } = await readSameAddressRows(database, null, { failClosed: failClosedOnDismissals });
  const dismissed = await readDismissedPairKeys(database, { failClosedOnDismissals, respectUndoMergeSuppression });

  // Detect first without blockers/visit counts, then fetch those for the
  // pair members only (one grouped query per blocker table, as the phone
  // queue does).
  const detected = sameAddressEdges({ customers, properties, dismissed });
  if (!detected.edges.size) return [];
  const memberIds = new Set();
  for (const { ids } of detected.edges.values()) ids.forEach((id) => memberIds.add(id));
  const members = customers.filter((r) => memberIds.has(r.id));
  const blockersById = await batchAutoBlockers(database, members);
  const upcomingVisits = await readUpcomingVisitCounts(database, [...memberIds], 'same-address');
  return assembleSameAddressGroups(detected, { blockersById, upcomingVisits });
}

// The merge-time recheck for ONE same-address pair, scoped to that pair: its
// two customers, their properties, their dismissal row and their blockers. It
// runs under the merge's customer row locks, so it must never rescan the
// building the way the queue read does. Same verdict shape as the phone
// path's duplicatePairEligibility. The kept row must also still be the
// stronger of the two by the queue's own pick (a billed row never loses to a
// shell), the pair-level form of "the queue's winner".
async function sameAddressPairEligibility(winnerId, loserId, database = db) {
  const gone = { eligible: false, code: 'not_in_queue', reason: 'Pair is no longer in the duplicate queue', candidate: null };
  const [a, b] = pairKey(winnerId, loserId);
  let dismissals;
  try {
    dismissals = await database('customer_duplicate_dismissals').where({ customer_id_a: a, customer_id_b: b }).select('reason');
  } catch (e) {
    logger.warn(`[customer-dedupe] same-address pair recheck: dismissals unreadable, refusing: ${e.message}`);
    return { eligible: false, code: 'dismissals_unreadable', reason: 'Operator dismissal verdicts could not be read — refusing to treat this pair as mergeable right now', candidate: null };
  }
  // An undo-merge sentinel does not hide the pair from a human (manual path).
  if (dismissals.some((d) => d.reason !== UNDO_MERGE_DISMISSAL_REASON)) return gone;
  const { customers, properties } = await readSameAddressRows(database, [winnerId, loserId]);
  const detected = sameAddressEdges({ customers, properties });
  if (!detected.edges.has(`${a}:${b}`)) return gone;
  const winner = detected.byId.get(String(winnerId));
  const loser = detected.byId.get(String(loserId));
  const blockersById = await batchAutoBlockers(database, [winner, loser]);
  const businessBoost = (r) => 16 * (blockersById.get(r.id) || [])
    .filter((x) => x !== 'stripe_customer_id' && x !== 'portal_login').length;
  if (pickWinner([winner, loser], businessBoost).id !== winner.id) return gone;
  const verdict = classifyPair(winner, loser, blockersById.get(loser.id) || []);
  const phonesMissing = !phone10(winner.phone) || !phone10(loser.phone);
  const phonesShared = !phonesMissing && phone10(winner.phone) === phone10(loser.phone);
  const candidate = { tier: verdict.tier === 'red' ? 'red' : 'yellow', reasons: [sameAddressLeadReason({ phonesMissing, phonesShared }), ...verdict.reasons] };
  if (candidate.tier === 'red') {
    return { eligible: false, code: 'red_pair', reason: 'This pair looks like two different people and cannot be merged from the queue', candidate };
  }
  if (candidate.reasons.some((r) => r.startsWith('address_'))) {
    return { eligible: false, code: 'address_conflict', reason: "This duplicate has a different service address — use 'Merge + keep address' so the address isn't lost", candidate };
  }
  return { eligible: true, code: 'eligible', reason: null, candidate };
}

// ---------------------------------------------------------------------------
// Same name, different phone and address (review-only; GATE_DUPLICATES_SAME_NAME)
// ---------------------------------------------------------------------------

const SAME_NAME_KIND = 'same_name';
// Always the first reason on a same-name candidate (the page labels the
// section from the group kind; the reason list is never empty, so the pair can
// never read as an unqualified green).
const SAME_NAME_REASON = 'same_name_different_phone';
// A record has no usable phone, so "different phone" would be a lie.
const SAME_NAME_PHONE_MISSING_REASON = 'same_name_phone_missing';
// Same phone, but a record is not in the phone queue (not marked active), so
// this section is the only place the pair shows.
const SAME_NAME_PHONE_SHARED_REASON = 'same_name_phone_shared';

// The bucket key: first AND last name, after normName (so 'Unknown' / 'N/A' /
// 'NA' placeholders are blank), periods and commas dropped and spaces squashed.
// A one-letter side (an initial) is not a name: no key, never paired.
// A name's PLACEHOLDER test compares letters only (every non-letter stripped,
// lowercased), so no punctuation spelling can slip past it: "Unknown.",
// "Unknown!", "(Unknown)", "N.A.", "n.a", "N/A-", "N / A" are all blank, exactly
// like "Unknown" and "N/A". The key itself is NOT changed beyond that: a real
// name keeps lowercase / periods and commas dropped / spaces squashed.
const SAME_NAME_PLACEHOLDER_LETTERS = ['unknown', 'na'];
const lettersOnly = (v) => String(v || '').toLowerCase().replace(/[^\p{L}]/gu, '');
function sameNamePart(raw) {
  const part = String(raw || '').trim().toLowerCase().replace(/[.,]/g, '').replace(/\s+/g, ' ').trim();
  const letters = lettersOnly(part);
  return !letters || SAME_NAME_PLACEHOLDER_LETTERS.includes(letters) ? '' : part;
}

// A usable name part has at least two letters (an initial, or a part made of
// punctuation or digits, is not a name).
function sameNameKey(row) {
  const first = sameNamePart(row.first_name);
  const last = sameNamePart(row.last_name);
  if (lettersOnly(first).length < 2 || lettersOnly(last).length < 2) return null;
  return `${first}|${last}`;
}

// The SAME normalization in SQL, placeholder rule included, kept for reference
// and tests. The merge-time reload does NOT filter on it (see sameNameLooseSql):
// whitespace classes and unicode case mapping can differ between JS and
// Postgres, and a member the SQL silently dropped would be a hidden stronger
// twin.
const sameNamePartSql = (col) => {
  const canon = `btrim(regexp_replace(regexp_replace(lower(btrim(${col})), '[.,]', '', 'g'), '\\s+', ' ', 'g'))`;
  const letters = `regexp_replace(lower(${col}), '[^[:alpha:]]', '', 'g')`;
  return `(CASE WHEN ${letters} IN ('', 'unknown', 'na') THEN '' ELSE ${canon} END)`;
};

// A deliberately LOOSER SQL form used only to fetch a SUPERSET of a name group:
// lowercase with whitespace (every unicode space JS's \s covers), periods and
// commas removed, and NOTHING else removed, so non-ASCII letters are kept (a
// fully non-ASCII name never collapses to an empty key and never matches
// unrelated names). Any two names the JS key calls equal also match here. The
// exact test is always the JS key, applied to what this returns
// (sameNameGroupSql callers filter, and lock only true members). An empty loose
// key can never match everything: sameNameGroupSql refuses it.
const SAME_NAME_LOOSE_STRIP = '[\\s.,\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]';
const sameNameLooseSql = (col) => `regexp_replace(lower(${col}), '${SAME_NAME_LOOSE_STRIP}', '', 'g')`;
const sameNameLooseJs = (v) => String(v || '').toLowerCase().replace(/[\s.,\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/g, '');
function sameNameGroupSql(query, first, last) {
  const f = sameNameLooseJs(first);
  const l = sameNameLooseJs(last);
  // An empty loose key would equal every blank name: no group, no rows.
  if (!f || !l) return query.whereRaw('1 = 0');
  return query
    .whereRaw(`${sameNameLooseSql('c.first_name')} = ?`, [f])
    .whereRaw(`${sameNameLooseSql('c.last_name')} = ?`, [l]);
}

// The liveness rule of the same-name kind, ONE definition for the JS filter and
// the SQL filter. It is the phone queue's own live-ROW rule (findDuplicateGroups:
// active = true, not deleted, and deliberately NOT whereLiveCustomer's customer
// stages: the duplicates this tool exists to clean up are lead-stage shells that
// intake minted on a repeat call) PLUS the shared FORMER_CUSTOMER_STAGES
// (churned / past_customer / dormant): a legacy active = NULL row or a former
// customer is neither the kept row nor the retired one in this queue, so a
// merge can never retire a current customer into a record live flows omit.
function isSameNameLiveRow(row) {
  return row.active === true && !row.deleted_at && !FORMER_CUSTOMER_STAGES.includes(row.pipeline_stage);
}
function whereSameNameLive(query, alias = 'c') {
  return query
    .where(`${alias}.active`, true)
    .whereNull(`${alias}.deleted_at`)
    .where((q) => q.whereNull(`${alias}.pipeline_stage`).orWhereNotIn(`${alias}.pipeline_stage`, FORMER_CUSTOMER_STAGES));
}

// ONE name comparison for the whole same-name kind. The key (above) treats
// "O.Neil" and "ONeil" as one name, but classifyPair's normName keeps the
// punctuation, which would read them as two different last names (red). The
// same-name verdict therefore runs on rows whose names are already in the key's
// form, in the finder, the pair recheck and the executor's locked re-check
// alike. The phone and same-address queues keep classifying exactly as before.
function canonicalNameRow(row) {
  return { ...row, first_name: sameNamePart(row.first_name), last_name: sameNamePart(row.last_name) };
}

function classifySameNamePair(winner, loser, blockers) {
  return classifyPair(canonicalNameRow(winner), canonicalNameRow(loser), blockers);
}

function sameNameLeadReason({ phonesMissing, phonesShared }) {
  if (phonesMissing) return SAME_NAME_PHONE_MISSING_REASON;
  return phonesShared ? SAME_NAME_PHONE_SHARED_REASON : SAME_NAME_REASON;
}

// Pure, two stages (buildSameNameGroups runs both). Stage 1 — sameNameEdges:
// customers = live rows (the same columns the same-address read carries,
// account_id included); properties = active customer_properties rows; dismissed = Set
// of pairKey strings. Customers are BUCKETED by the name key, so only pairs
// inside one bucket are ever looked at (no all-pairs scan). A pair is an edge
// unless it is dismissed, two profiles of one account, a pair the phone queue
// lists, or a pair the same-address queue lists (it owns same-name pairs that
// are also at one premise). Different or missing phone and address are the
// point, so neither is required. Stage 2 — assembleSameNameGroups: winner +
// candidates per group; review-only, tier 'yellow' unless the existing
// two-people rule reads the pair red; never 'green'.
function sameNameEdges({ customers, properties = [], dismissed = new Set() }) {
  const buckets = new Map();
  for (const row of customers) {
    if (!isSameNameLiveRow(row) || isCommercialRow(row)) continue;
    const key = sameNameKey(row);
    if (!key) continue;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  const byId = new Map();
  const edges = new Map();
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    // The same-address queue's own pairing, over this bucket only.
    const bucketIds = new Set(bucket.map((r) => String(r.id)));
    const atSameAddress = sameAddressEdges({
      customers: bucket,
      properties: properties.filter((p) => bucketIds.has(String(p.customer_id))),
    }).edges;
    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        const a = bucket[i];
        const b = bucket[j];
        if (a.account_id && a.account_id === b.account_id) continue;
        const [lo, hi] = pairKey(a.id, b.id);
        const edgeKey = `${lo}:${hi}`;
        if (dismissed.has(edgeKey) || atSameAddress.has(edgeKey)) continue;
        const pa = phone10(a.phone);
        if (pa && pa === phone10(b.phone) && qualifiesForPhoneQueue(a) && qualifiesForPhoneQueue(b)) continue;
        byId.set(String(a.id), a);
        byId.set(String(b.id), b);
        edges.set(edgeKey, { ids: [lo, hi] });
      }
    }
  }
  return { byId, edges };
}

function assembleSameNameGroups({ byId, edges: allEdges }, { blockersById = new Map(), upcomingVisits = null } = {}) {
  const edges = new Map(allEdges);
  const businessBoost = (r) => 16 * (blockersById.get(r.id) || [])
    .filter((b) => b !== 'stripe_customer_id' && b !== 'portal_login').length;
  const addressOf = (r) => ({ address_line1: r.address_line1 || null, address_line2: r.address_line2 || null, city: r.city || null, zip: r.zip || null });
  const groups = [];
  // Same round structure as assembleSameAddressGroups: the strongest remaining
  // row wins, its direct neighbours are the candidates, edges among coverable
  // members are spent, edges to outsiders survive for a later round.
  while (edges.size) {
    const inEdges = new Set();
    for (const { ids } of edges.values()) ids.forEach((id) => inEdges.add(id));
    const winner = pickWinner([...inEdges].map((id) => byId.get(id)), businessBoost);
    const losers = [];
    for (const { ids } of edges.values()) {
      if (ids.includes(winner.id)) losers.push(byId.get(ids[0] === winner.id ? ids[1] : ids[0]));
    }
    const verdicts = new Map(losers.map((loser) => [loser.id, classifySameNamePair(winner, loser, blockersById.get(loser.id) || [])]));
    groups.push({
      kind: SAME_NAME_KIND,
      phone10: null,
      winner: decorateSameAddress(sanitizeCustomer(winner), winner, upcomingVisits),
      candidates: losers.map((loser) => {
        const verdict = verdicts.get(loser.id);
        const phones = { winner: phone10(winner.phone) ? 'usable' : 'none', loser: phone10(loser.phone) ? 'usable' : 'none' };
        const phonesMissing = phones.winner === 'none' || phones.loser === 'none';
        const phonesShared = !phonesMissing && phone10(winner.phone) === phone10(loser.phone);
        // What a merge would do with the loser's phone: the executor's own
        // prediction, so the confirmation copy can never promise otherwise.
        const predicted = predictWinnerBackfills(winner, loser);
        const { status: carryStatus, slot: carrySlot } = predicted.phoneCarry;
        return {
          loser: decorateSameAddress(sanitizeCustomer(loser), loser, upcomingVisits),
          tier: verdict.tier === 'red' ? 'red' : 'yellow',
          reasons: [sameNameLeadReason({ phonesMissing, phonesShared }), ...verdict.reasons],
          evidence: {
            kind: SAME_NAME_KIND,
            phones_differ: !phonesMissing && !phonesShared,
            phones,
            phone_state: phonesShared ? 'shared_phone' : (phones.winner === 'none' && phones.loser === 'none' ? 'both_missing' : (phonesMissing ? 'one_missing' : 'both_usable')),
            // Both numbers and both addresses, side by side, so the office can
            // judge the pair from the card alone.
            phone_numbers: { winner: winner.phone || null, loser: loser.phone || null },
            addresses: { winner: addressOf(winner), loser: addressOf(loser) },
            phone_carry: { status: carryStatus, slot: carrySlot },
            // What a plain merge does with the other address, from the
            // executor's own backfill prediction: a kept customer with no street
            // address TAKES the other record's whole address ('copied'); one
            // with an address keeps it and the other is not saved ('kept').
            address_outcome: predicted.backfills.address_line1 ? 'copied' : 'kept',
            names_compatible: verdict.namesOk,
            address: verdict.addrStatus,
          },
        };
      }),
    });
    const coverable = new Set(losers.filter((l) => verdicts.get(l.id).tier !== 'red').map((l) => l.id));
    for (const [key, { ids }] of [...edges]) {
      const [x, y] = ids;
      const winnerEdge = x === winner.id || y === winner.id;
      if (winnerEdge || (coverable.has(x) && coverable.has(y))) edges.delete(key);
    }
  }
  return groups;
}

function buildSameNameGroups(input) {
  return assembleSameNameGroups(sameNameEdges(input), input);
}

// Live customers with a usable first AND last name (ids = null reads the whole
// live table; an id list narrows it for the merge-time pair recheck), plus the
// active saved properties of those customers that have a name twin (the
// same-address queue's premise test needs them). Property read is best-effort,
// like the same-address read: without it only customer-row addresses count as
// "same address", which can only list MORE same-name pairs, never merge one.
async function readSameNameRows(database, ids = null, group = null, { failClosed = false } = {}) {
  const customerColumns = [...DUPLICATE_GROUP_COLUMNS, 'active', 'deleted_at', 'property_type', 'waveguard_tier', ...SAME_ADDRESS_SLOT_COLUMNS].map((c) => `c.${c}`);
  const customerQuery = whereSameNameLive(database('customers as c'))
    .whereRaw("COALESCE(TRIM(c.first_name), '') <> ''")
    .whereRaw("COALESCE(TRIM(c.last_name), '') <> ''");
  if (group) {
    // The whole name group of a pair: every live customer whose normalized
    // first AND last name equal the pair's, plus the pair itself.
    customerQuery.where((q) => q.whereIn('c.id', group.ids)
      .orWhere((n) => sameNameGroupSql(n, group.first, group.last)));
  } else if (ids) {
    customerQuery.whereIn('c.id', ids);
  }
  let customers = await customerQuery.select(...customerColumns);
  // The SQL read above is a superset; the JS key is the exact test.
  if (group) {
    const groupKey = `${group.first}|${group.last}`;
    customers = customers.filter((r) => group.ids.some((id) => String(id) === String(r.id)) || sameNameKey(r) === groupKey);
  }
  // Only customers with a name twin need their properties read.
  const keyCounts = new Map();
  for (const row of customers) {
    const key = sameNameKey(row);
    if (key) keyCounts.set(key, (keyCounts.get(key) || 0) + 1);
  }
  const twinIds = customers.filter((r) => (keyCounts.get(sameNameKey(r)) || 0) > 1).map((r) => r.id);
  let properties = [];
  if (twinIds.length) {
    try {
      properties = await database('customer_properties as cp')
        .whereIn('cp.customer_id', twinIds)
        .where('cp.active', true)
        .whereRaw("COALESCE(cp.address_line1, '') <> ''")
        .select('cp.customer_id', 'cp.address_line1', 'cp.address_line2', 'cp.city', 'cp.zip',
          'cp.property_type', 'cp.occupancy_type', 'cp.relationship', 'cp.is_primary');
    } catch (e) {
      if (failClosed) throw e;
      logger.warn(`[customer-dedupe] same-name property leg skipped: ${e.message}`);
    }
  }
  return { customers, properties };
}

async function findSameNameGroups(database = db, { failClosedOnDismissals = false, respectUndoMergeSuppression = false } = {}) {
  const { customers, properties } = await readSameNameRows(database, null, null, { failClosed: failClosedOnDismissals });
  const dismissed = await readDismissedPairKeys(database, { failClosedOnDismissals, respectUndoMergeSuppression });
  const detected = sameNameEdges({ customers, properties, dismissed });
  if (!detected.edges.size) return [];
  const memberIds = new Set();
  for (const { ids } of detected.edges.values()) ids.forEach((id) => memberIds.add(id));
  const members = customers.filter((r) => memberIds.has(r.id));
  const blockersById = await batchAutoBlockers(database, members);
  const upcomingVisits = await readUpcomingVisitCounts(database, [...memberIds], 'same-name');
  return assembleSameNameGroups(detected, { blockersById, upcomingVisits });
}

// The merge-time recheck for ONE same-name pair, validated against the
// COMPLETE current name group, never the two rows alone: with three or more
// customers sharing a name the queue picks ONE winner for the group, so a pair
// is mergeable only when this exact winner -> loser edge is still on a card.
// A candidate named over another candidate, or a newly stronger third twin,
// therefore refuses (not_in_queue). The group is reloaded (customers, their
// properties, their dismissals, their blockers) and put through the same
// edge + assembly code the queue uses. It runs under the merge's row locks, so
// it reads only this name's group, never the table. Same verdict shape as
// sameAddressPairEligibility with ONE difference: the two addresses differ by
// definition, so an address reason is NOT a refusal here. Both actions admit
// the pair (a plain merge keeps the kept customer's address; link-as-property
// keeps the other address as a second property); the executor's own row-level
// refusals (two Stripe profiles, two payers, billing modes) still apply.
async function sameNamePairEligibility(winnerId, loserId, database = db) {
  const gone = { eligible: false, code: 'not_in_queue', reason: 'Pair is no longer in the duplicate queue', candidate: null };
  const seed = (await readSameNameRows(database, [winnerId, loserId])).customers;
  const seedWinner = seed.find((r) => String(r.id) === String(winnerId));
  const seedLoser = seed.find((r) => String(r.id) === String(loserId));
  if (!seedWinner || !seedLoser) return gone;
  const key = sameNameKey(seedWinner);
  if (!key || key !== sameNameKey(seedLoser)) return gone;
  const { customers, properties } = await readSameNameRows(database, null, {
    ids: [winnerId, loserId],
    first: sameNamePart(seedWinner.first_name),
    last: sameNamePart(seedWinner.last_name),
  });
  const memberIds = customers.map((r) => r.id);
  let dismissals;
  try {
    dismissals = await database('customer_duplicate_dismissals')
      .whereIn('customer_id_a', memberIds).whereIn('customer_id_b', memberIds)
      .select('customer_id_a', 'customer_id_b', 'reason');
  } catch (e) {
    logger.warn(`[customer-dedupe] same-name pair recheck: dismissals unreadable, refusing: ${e.message}`);
    return { eligible: false, code: 'dismissals_unreadable', reason: 'Operator dismissal verdicts could not be read — refusing to treat this pair as mergeable right now', candidate: null };
  }
  // An undo-merge sentinel does not hide the pair from a human (manual path).
  const dismissed = new Set(dismissals
    .filter((d) => d.reason !== UNDO_MERGE_DISMISSAL_REASON)
    .map((d) => pairKey(d.customer_id_a, d.customer_id_b).join(':')));
  const detected = sameNameEdges({ customers, properties, dismissed });
  if (!detected.edges.size) return gone;
  const blockersById = await batchAutoBlockers(database, customers);
  const groups = assembleSameNameGroups(detected, { blockersById });
  const found = groups.find((g) => String(g.winner.id) === String(winnerId));
  const candidate = found && found.candidates.find((c) => String(c.loser.id) === String(loserId));
  if (!candidate) return gone;
  const verdict = { tier: candidate.tier, reasons: candidate.reasons };
  if (verdict.tier === 'red') {
    return { eligible: false, code: 'red_pair', reason: 'This pair looks like two different people and cannot be merged from the queue', candidate: verdict };
  }
  return { eligible: true, code: 'eligible', reason: null, candidate: verdict };
}

// Canonical duplicate-eligibility recheck — the SINGLE place that answers
// "is this exact (winnerId, loserId) pair still a live, mergeable duplicate
// candidate right now?" Originally inlined in admin-customer-duplicates.js
// handleMerge; every other caller (the IB merge_customers tool, the task
// context's pair authority) reuses this instead of re-deriving tier/reasons
// logic of its own. Returns exactly one of four outcomes:
//   not_in_queue      — the pair isn't a live candidate under this winner
//   red_pair          — tiered red: looks like two different people
//   address_conflict  — the loser carries a different/incomparable service
//                        address (a plain merge would retire its only copy);
//                        callers that support link-as-property (only the
//                        admin duplicates route does) may still proceed
//   eligible           — safe to merge; candidate.tier/reasons carried along
//   dismissals_unreadable — the operator "not a duplicate" verdicts could
//                        not be read; a merge decision never falls open
//                        past them (display does, this does not)
// Manual callers only: this reads the queue as a human sees it, so an
// undo-merge sentinel does NOT hide the pair (a human may deliberately
// re-merge a pair from the still-reviewable queue after an undo). The
// automatic sweep's under-lock recheck is lockedPairAutoEligibility, which
// refuses on that sentinel and never rebuilds the queue.
async function duplicatePairEligibility(winnerId, loserId, database = db, { kind = 'phone' } = {}) {
  // kind 'same_address' (admin route, gate on) answers from the pair-scoped
  // same-address recheck; every other caller keeps the phone queue.
  if (kind === SAME_ADDRESS_KIND) return sameAddressPairEligibility(winnerId, loserId, database);
  if (kind === SAME_NAME_KIND) return sameNamePairEligibility(winnerId, loserId, database);
  let groups;
  try {
    groups = await findDuplicateGroups(database, { failClosedOnDismissals: true });
  } catch (e) {
    logger.warn(`[customer-dedupe] duplicatePairEligibility: dismissals unreadable, refusing: ${e.message}`);
    return { eligible: false, code: 'dismissals_unreadable', reason: 'Operator dismissal verdicts could not be read — refusing to treat this pair as mergeable right now', candidate: null };
  }
  const group = groups.find((g) => g.winner.id === winnerId);
  const candidate = group?.candidates.find((c) => c.loser.id === loserId);
  return phoneCandidateVerdict(candidate);
}

// The verdict on ONE phone-queue candidate (null = the pair is not listed).
// Shared by duplicatePairEligibility and duplicateWinnerFor so both read a
// candidate the same way.
// `requireSameIdentity` (the delete tool): a candidate whose reasons name an
// identity conflict (a different name, or a phone group that holds more than
// one identity) is a POSSIBLE match, not a confirmed duplicate, and is refused.
// Address and loser-history reasons keep their own refusals (the address one
// below; the history one is the delete tool's emptiness scan).
const NON_IDENTITY_REASON_RE = /^(address_|loser_has_)/;
const POSSIBLE_MATCH_REASON = 'the queue lists this as a possible match, not a confirmed duplicate; use merge_customers';

function phoneCandidateVerdict(candidate, { requireSameIdentity = false } = {}) {
  if (!candidate) {
    return { eligible: false, code: 'not_in_queue', reason: 'Pair is no longer in the duplicate queue', candidate: null };
  }
  if (candidate.tier === 'red') {
    return { eligible: false, code: 'red_pair', reason: 'This pair looks like two different people and cannot be merged from the queue', candidate };
  }
  if (candidate.reasons.some((r) => r.startsWith('address_'))) {
    return { eligible: false, code: 'address_conflict', reason: "This duplicate has a different service address — use 'Merge + keep address' so the address isn't lost", candidate };
  }
  if (requireSameIdentity && candidate.reasons.some((r) => !NON_IDENTITY_REASON_RE.test(r))) {
    return { eligible: false, code: 'possible_match_only', reason: POSSIBLE_MATCH_REASON, candidate };
  }
  return { eligible: true, code: 'eligible', reason: null, candidate };
}

// The queue's own answer to "which live record is this one a duplicate of?",
// from ONE queue build (a single findDuplicateGroups scan, however many
// records share the phone). Returns { winnerId, ...verdict } for the group
// that lists `loserId` as a candidate (an eligible one wins over a refused
// one), or { winnerId: null, eligible: false, code: 'not_in_queue' } when no
// group lists it. Same dismissal fail-closed rule as duplicatePairEligibility.
async function duplicateWinnerFor(loserId, database = db, { requireSameIdentity = false } = {}) {
  let groups;
  try {
    groups = await findDuplicateGroups(database, { failClosedOnDismissals: true });
  } catch (e) {
    logger.warn(`[customer-dedupe] duplicateWinnerFor: dismissals unreadable, refusing: ${e.message}`);
    return { winnerId: null, eligible: false, code: 'dismissals_unreadable', reason: 'Operator dismissal verdicts could not be read — refusing to treat this record as a mergeable duplicate right now', candidate: null };
  }
  let refused = null;
  for (const group of groups) {
    const candidate = group.candidates.find((c) => c.loser.id === loserId);
    if (!candidate) continue;
    const verdict = { winnerId: group.winner.id, ...phoneCandidateVerdict(candidate, { requireSameIdentity }) };
    if (verdict.eligible) return verdict;
    refused = refused || verdict;
  }
  return refused || { winnerId: null, ...phoneCandidateVerdict(null) };
}

// The auto sweep's under-lock eligibility recheck, scoped to ONE pair: the
// two locked customer rows (already read FOR UPDATE by executeMerge), this
// pair's dismissal row (ANY verdict refuses — an operator's "not a
// duplicate" and revertMerge's undo sentinel alike; the manual path is the
// only one allowed past the sentinel), and the loser's own blocker probes.
// Fails CLOSED on an unreadable dismissals table, like the sweep's snapshot.
async function lockedPairAutoEligibility(trx, winner, loser) {
  const [a, b] = pairKey(winner.id, loser.id);
  let verdicts;
  try {
    verdicts = await trx('customer_duplicate_dismissals')
      .where({ customer_id_a: a, customer_id_b: b })
      .select('reason');
  } catch (e) {
    logger.warn(`[customer-dedupe] locked pair recheck: dismissals unreadable, refusing: ${e.message}`);
    return { eligible: false, code: 'dismissals_unreadable', reason: 'Operator dismissal verdicts could not be read — refusing to treat this pair as mergeable right now', candidate: null };
  }
  if (verdicts.length) {
    const undone = verdicts.some((v) => v.reason === UNDO_MERGE_DISMISSAL_REASON);
    return { eligible: false, code: undone ? 'undo_merge_suppressed' : 'dismissed', reason: 'Pair was adjudicated since the sweep snapshot', candidate: null };
  }
  const stillLive = winner.active !== false && loser.active !== false
    && !winner.deleted_at && !loser.deleted_at
    && phone10(winner.phone) && phone10(winner.phone) === phone10(loser.phone);
  if (!stillLive) {
    return { eligible: false, code: 'not_in_queue', reason: 'Pair is no longer a live duplicate candidate', candidate: null };
  }
  // Re-read the whole PHONE GROUP under the lock (Codex round 4 P1): the
  // queue's verdict on this pair is group-level — a third active customer
  // on the same line created or renamed since the sweep snapshot makes the
  // group multi-identity (every green demoted to review) or changes which
  // row wins. Classifying only the two locked rows would read green where
  // a fresh queue read would refuse. Same normalized-phone predicate the
  // other phone lookups use (contact-correction-queue,
  // call-created-customer-line-type); scoped to this line's rows, never
  // the queue's all-customers scan. Same live-ROW filter as the queue
  // build (active + not deleted, any pipeline stage).
  const p10 = phone10(winner.phone);
  let members;
  try {
    members = await trx('customers')
      .where('active', true)
      .whereNull('deleted_at')
      .whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [p10])
      .select(...DUPLICATE_GROUP_COLUMNS);
  } catch (e) {
    logger.warn(`[customer-dedupe] locked pair recheck: phone group unreadable, refusing: ${e.message}`);
    return { eligible: false, code: 'group_unreadable', reason: 'The phone group could not be re-read under the lock — refusing to treat this pair as mergeable right now', candidate: null };
  }
  // The two locked rows are the authoritative versions of themselves; every
  // other member is a third row on the line the snapshot may never have seen.
  const lockedById = new Map([[winner.id, winner], [loser.id, loser]]);
  const group = [winner, loser, ...members.filter((m) => !lockedById.has(m.id))]
    .filter((m) => phone10(m.phone) === p10);
  const blockersById = await batchAutoBlockers(trx, group);
  const cluster = buildPhoneGroupCandidates(group, blockersById).find((g) => g.winner.id === winner.id);
  const verdict = cluster?.candidates.find((c) => c.loser.id === loser.id) || null;
  if (!verdict) {
    return { eligible: false, code: 'not_in_queue', reason: 'Pair is no longer a queue candidate under this winner (the line\'s winner or cluster membership changed)', candidate: null };
  }
  if (verdict.tier !== 'green') {
    return { eligible: false, code: verdict.tier === 'red' ? 'red_pair' : 'not_green', reason: `Pair is no longer green (${verdict.reasons.join(', ')})`, candidate: verdict };
  }
  return { eligible: true, code: 'eligible', reason: null, candidate: verdict };
}

// ---------------------------------------------------------------------------
// Merge executor
// ---------------------------------------------------------------------------

// Never repointed: the journal must keep pointing at the historical loser, a
// dismissal pair must not collapse into a self-pair.
// customer_plan_rates is deliberately excluded from the generic FK repoint
// (codex #3245 r8): the merge never copies customers.monthly_rate (a
// positive loser rate is an auto-merge blocker; a manual merge drops it),
// so the loser's per-family attribution must die with the loser too —
// repointing would import components the winner's scalar knows nothing
// about (and same-family rows would abort the merge on the unique
// constraint). The loser's rows are explicitly deleted instead.
// Field credit allocations retain the account that supplied the accepted
// value. Their append-only guard must not abort an unrelated account merge.
// Geocode reviews describe one customer's primary-address snapshot. Keep the
// retired account's evidence attached to it: inheriting it would assert a new
// verification, and two singleton rows must not abort an ordinary merge.
// The every-visit list of people a call named (customer_reminder_contacts, call-visit-recipient.js) stays on the account
// the call was about: a merge never moves a texting grant onto another account, and an undo has nothing to restore. The
// merged account lists nobody until a call names the person again; the list's copies that move with their visits stand
// only while the visit's customer lists the number, so they send nothing.
const REPOINT_EXCLUDED_TABLES = new Set([
  'customer_merge_journal',
  'customer_duplicate_dismissals',
  'customer_plan_rates',
  'field_credit_allocations',
  'customer_geocode_reviews',
  'customer_reminder_contacts',
  // Open 6-digit email-change codes belong solely to the profile that requested
  // them: open rows on the loser are voided before the sweep so they never
  // transfer onto the winner or collide on customer_email_change_requests_open_uidx.
  'customer_email_change_requests',
  // Deliberately FK-free per-customer evidence / spelling retry tables: keep
  // historical evidence attached to the original customer_id without colliding.
  'call_email_spelling_retries',
  'visit_access_states',
  'visit_access_verdicts',
  // Per-customer gate-code filing hash ledger (PK = customer_id): same contract
  // as customer_geocode_reviews — keep on retired loser; the filing sweep
  // reconciles winner's current code naturally without colliding or breaking undo.
  'neighborhood_access_filings',
  // Monthly plan price history (mrr-snapshot.js): each row is what that account
  // paid in that month. It stays on the retired account like the filings above:
  // a month both records were saved in would otherwise fold and drop a price no
  // job can rebuild once the month has closed. A reader maps merges through
  // customer_merge_journal.
  'customer_plan_snapshots',
]);

// Above this many rows in one table the journal records count-only instead of
// per-row ids (an unbounded id list would bloat the journal row); the revert
// endpoint treats count-only tables as not auto-revertible and reports them.
const REPOINT_ID_CAP = 10000;

// Tables whose PK is not a plain `id` column: the merge-time id capture AND
// the undo's verification/reverse-repoint select and match by THIS column
// instead, so their repoints journal REAL key lists and restore exactly
// (journal keys stay `${table}.${fk_column}`; the PK override is looked up
// by table name on both sides).
//   customer_refresh_tokens — PK jti (20260716000000). Without the
//   override its repoints journaled count-only and the undo skipped them,
//   leaving the restored loser's sessions winner-assigned so
//   rotateRefreshSession rejected every refresh. Repointing back BY JTI
//   restores the pre-merge session state precisely — the rows are
//   ownership pointers + hashed fingerprints, so no token rotation is
//   needed or wanted. PRE-UPGRADE journals recorded this table count-only;
//   those keep the skip-and-report path (sessions are neither financial
//   nor consent — a stale winner-assigned session merely fails rotation
//   and forces a re-login).
const REPOINT_PK_COLUMNS = {
  customer_refresh_tokens: 'jti',
  estimate_roof_points: 'estimate_id',
};

// One-row-per-customer preference tables: when both sides have a row, the
// loser's row can't just be dropped — it may hold opted-OUT notification
// consent or gate/pet/safety details the winner's row lacks. Boolean
// semantics differ by table:
//   notification_prefs   — booleans are CONSENT: AND (false/opted-out wins, a
//                          merge can never widen consent). Its *_channel
//                          strings (sms|email|both) take the LEAST-SMS value
//                          (email > sms > both) so an explicit email-only
//                          choice on either row can never resume SMS.
//   property_preferences — booleans are FACTS (irrigation_system, ...): OR
//                          (known-true survives; dropping a safety fact is
//                          the failure mode).
// Everything else: empty winner fields fill from the loser, then the loser's
// row is removed. Anything not copied survives in the journal snapshot.
const SINGLETON_BOOLEAN_SEMANTICS = { notification_prefs: 'and', property_preferences: 'or' };
// Channel-choice stamps on notification_prefs: provenance, not SMS consent, so
// they never pass through the boolean AND rule (each is settled on its own).
// NOTICE_CHOICE_COLUMNS: each `<column>_explicit` stamp says a person picked the
// channel (migrations 20260829000001, 20261105020000); its default, false, says nobody did.
const NOTICE_CHOICE_COLUMNS = ['service_reminder_24h_channel', 'service_reminder_72h_channel', 'en_route_channel',
  'tech_arrived_channel', 'service_complete_channel', 'payment_receipt_channel'];
const CHANNEL_CHOICE_STAMPS = new Set(['request_channel_explicit', 'appointment_confirmation_channel_explicit',
  ...NOTICE_CHOICE_COLUMNS.map((col) => `${col}_explicit`)]);

// The notice stamps after a merge: each says whether the person whose channel was kept chose it. Folding the stamp as
// consent let a duplicate nobody touched erase the kept customer's own Text choice; and when both records say Text, the
// duplicate's choice (possibly another person's) does not become the kept customer's.
function mergedNoticeChoices(winnerRow, loserRow, updates) {
  const stamps = {};
  for (const col of NOTICE_CHOICE_COLUMNS) {
    const stamp = `${col}_explicit`;
    const chosen = (Object.hasOwn(updates, col) ? loserRow : winnerRow)[stamp] === true;
    if (Object.hasOwn(winnerRow, stamp) && Boolean(winnerRow[stamp]) !== chosen) stamps[stamp] = chosen;
  }
  return stamps;
}

// The notification_prefs columns the fold must not touch:
//  - billing delivery channels are native text[], not JSONB: mergedBillingChannelUpdates keeps their intersection or
//    refuses incompatible choices
//  - the choice stamps are settled on their own (mergedConfirmationChoice, mergedNoticeChoices, the request stamp)
//  - payment receipts are always on after a merge
//  - a loser value that is only the column's default may not overrule the kept customer's own setting: reports to a
//    billing contact are off by default and mean nothing on a record with no billing contact, and an unstamped Text
//    channel (the default) is no answer to a channel the kept customer chose
function isSettledOutsideFold(col, winnerRow, loserRow) {
  if (Object.values(BILLING_DELIVERY_FIELDS).includes(col) || CHANNEL_CHOICE_STAMPS.has(col) || col === 'payment_receipt') return true;
  if (col === 'service_report_notify_billing') return !loserRow.billing_email;
  return NOTICE_CHOICE_COLUMNS.includes(col) && loserRow[col] === 'sms'
    && loserRow[`${col}_explicit`] === false && winnerRow[`${col}_explicit`] === true;
}

// The confirmation channel's choice stamp after a merge:
// the kept row reads as chosen when either row was chosen or predates the stamp
// (anything but false). A merge can keep or add a choice, never turn one back
// into a default, because a lost Text choice would let a first-visit confirmation
// go out by email too. Returns the update for the winner row, or {}.
function mergedConfirmationChoice(winnerRow, loserRow) {
  if (!Object.hasOwn(winnerRow, 'appointment_confirmation_channel_explicit')) return {};
  const chosen = [winnerRow, loserRow].some((row) => row.appointment_confirmation_channel_explicit !== false);
  return winnerRow.appointment_confirmation_channel_explicit === chosen ? {} : { appointment_confirmation_channel_explicit: chosen };
}
const CHANNEL_RESTRICTIVENESS = { email: 3, push: 2, sms: 1, both: 0 };
// Column defaults that mean "never filled in", not a real choice — a winner
// holding one of these must still take the loser's actual value (pet details,
// preferred day) before the loser's row is deleted.
const PREF_DEFAULT_SENTINELS = {
  property_preferences: new Set([0, '0', 'no_preference']),
};

// The new-sod record of a property_preferences row as plain journal values (dates as YYYY-MM-DD), keyed by
// column. Used for the merge's before-image so an undo can put the exact record back.
function newSodBeforeImage(row) {
  const image = {};
  for (const col of NEW_SOD_COLUMNS) {
    // Only the two day columns are normalized; covers and area are text and go back verbatim.
    if (row[col] == null) image[col] = null;
    else image[col] = NEW_SOD_DATE_COLUMNS.includes(col) ? dateOnlyString(row[col]) : row[col];
  }
  return image;
}

// The sprinkler timer's premise for one merge: winnerStays, whether the address backfill (predictWinnerBackfills)
// leaves the kept customer's own home unchanged, by the test an address edit uses (homesDiffer, as in
// propagateCustomerAddressChange). A backfilled unit or a first address changes it, so their own timer is settled as
// an address edit would settle it (cleared), never kept on a home it was not entered for. (The new-sod record keeps
// sodFollowsMerge.) The loser's timer needs no premise: it never comes over. Whether two customer records are one
// home is an address judgment (a PO box, a condo street with no unit, a unit read as a city), and a wrong yes puts
// one home's timer on another; the app asks again instead.
function timerPremiseOf(winner, loser) {
  const fanout = require('./customer-address-fanout');
  const after = { ...winner, ...predictWinnerBackfills(winner, loser).backfills };
  return { winnerStays: !fanout.homesDiffer(winner, after) };
}

// A preferences row that moved WHOLE to a kept customer with none (the FK sweep) carries the loser's sprinkler
// timer. The merge clears it: the timer never changes hands (timerPremiseOf), and the app asks the kept customer
// again. The original is journaled ({ row_id, before }, the new-sod record's shape), so the undo puts it back on the
// row it returns to the loser, and refuses while a timer entered since is on that row.
// (Two colliding rows go through mergeSingletonPrefRow instead; those merges are never auto-undone.)
// No 42703 tolerance: the columns come from a migration that runs before this code does.
// Returns the journal entry, or null when no row moved whole.
async function settleMovedPrefTimer(trx, winnerId, repointed) {
  if (typeof repointed['property_preferences.customer_id'] !== 'number') return null;
  const moved = await trx('property_preferences').where({ customer_id: winnerId }).forUpdate()
    .first('id', ...CONTROLLER_TIMER_FIELDS);
  if (!moved) return null;
  if (hasControllerTimer(moved)) {
    await trx('property_preferences').where({ id: moved.id }).update(clearedControllerTimer());
    repointed['property_preferences.sprinkler_timer_cleared'] = 1;
  }
  return { row_id: moved.id, before: controllerTimerOf(moved) };
}

// The kept customer's own preferences row when nothing folded into it or moved (the loser had none). When the
// backfill changes their home (timerPremiseOf's winnerStays is false), their timer is settled as an address edit
// settles it: cleared (settleKeptControllerTimer), and journaled with the home it describes (`home`: their own
// address before the merge, the five columns a merge can backfill), so an undo that leaves them at exactly that
// address puts it back (guardKeptPrefTimerOnUndo).
// A fold settles it in mergeSingletonPrefRow instead; a row that moved whole means the kept customer had none.
// Returns the journal entry ({ row_id, before, home }), or null when nothing was cleared.
async function settleKeptPrefTimer(trx, winner, repointed, premise) {
  if (premise.winnerStays !== false || repointed['property_preferences.customer_id'] !== undefined) return null;
  const own = await trx('property_preferences').where({ customer_id: winner.id }).forUpdate()
    .first('id', ...CONTROLLER_TIMER_FIELDS);
  const settled = settleKeptControllerTimer(own, premise);
  if (!Object.keys(settled).length) return null;
  await trx('property_preferences').where({ id: own.id }).update(settled);
  repointed['property_preferences.kept_customer_sprinkler_timer_cleared'] = 1;
  const home = Object.fromEntries([...ADDRESS_BACKFILL_FIELDS].map((col) => [col, winner[col] ?? null]));
  return { row_id: own.id, before: controllerTimerOf(own), home };
}

// The timer entry an undo must guard and restore, or null when this undo does not return its row.
// returnedPrefIds: the preference rows this undo moves back (a row that moved on since is not its to judge).
// The merge left no timer on the row (settleMovedPrefTimer clears it), so the undo refuses on any timer there now,
// and puts the journaled one back on an empty row: the row returns to the loser, whose home the timer describes.
// It reads no address and no home stamp.
function movedPrefTimerToUndo(recorded, returnedPrefIds) {
  // A merge from before the timer existed journaled none; the row it moved whole carried no timer then.
  const movedIds = recorded.tables['property_preferences.customer_id'];
  const entry = recorded.moved_pref_timer
    || { row_id: recorded.moved_pref_new_sod?.row_id || (Array.isArray(movedIds) ? movedIds[0] : null), before: controllerTimerOf(null) };
  return entry.row_id && returnedPrefIds.has(entry.row_id) ? entry : null;
}

// The whole records the merge cleared on a preferences row it moved whole, as the undo guards and restores them:
// [{ entry, columns, key, refusal }]. The new-sod record is judged on its journaled row whoever holds it now (as on
// main); the timer only on a row this undo returns (movedPrefTimerToUndo). Shared by revertMerge and the merges
// list's mirror (movedPrefUndoRefusals), so the list never offers an undo this guard refuses.
function movedPrefRecordsOf(recorded, returnedPrefIds) {
  return [
    { entry: recorded.moved_pref_new_sod, columns: NEW_SOD_COLUMNS, key: 'property_preferences.new_sod',
      refusal: 'A sod record was entered for the kept customer after this merge moved the loser\'s preferences row to it; undoing would hand that record to the restored customer. Clear or move that record first, then revert (the original record is in the journal)' },
    { entry: movedPrefTimerToUndo(recorded, returnedPrefIds), columns: CONTROLLER_TIMER_FIELDS, key: 'property_preferences.sprinkler_timer',
      refusal: 'A sprinkler timer was entered for the kept customer after this merge moved the loser\'s preferences row to it; undoing would hand that timer to the restored customer. Clear that timer first, then revert (the original timer is in the journal)' },
  ].filter(({ entry }) => entry && entry.row_id && entry.before);
}

// A value in any column of the record on its row now: the merge left none there, so it was entered since.
function movedPrefRecordRefuses(row, { columns }) {
  return Boolean(row) && columns.some((c) => row[c] != null);
}

// Two preference rows fold (both customers have one; mergeSingletonPrefRow): the fold can overwrite or clear the kept
// customer's timer, and it deletes the other row with its timer. Such a merge is never auto-undone (the undo refuses
// and says to restore by hand from the journal), so the journal keeps both timers as they were, each with its owner
// and row: { kept_customer, merged_away }, each { customer_id, row_id, brand, model, app }. null when the two rows
// do not both exist (nothing folds) or neither holds a timer. Read under the property-preferences locks, before the
// FK sweep folds the rows.
async function snapshotFoldedPrefTimers(trx, winnerId, loserId) {
  const rows = await trx('property_preferences').whereIn('customer_id', [winnerId, loserId]).forUpdate()
    .select('id', 'customer_id', ...CONTROLLER_TIMER_FIELDS);
  const rowOf = (customerId) => rows.find((row) => String(row.customer_id) === String(customerId));
  const [kept, mergedAway] = [rowOf(winnerId), rowOf(loserId)];
  if (!kept || !mergedAway || !(hasControllerTimer(kept) || hasControllerTimer(mergedAway))) return null;
  const entry = (row) => ({ customer_id: row.customer_id, row_id: row.id, ...controllerTimerOf(row) });
  return { kept_customer: entry(kept), merged_away: entry(mergedAway) };
}

// The undo's guard for the whole records the merge cleared on a preferences row it returns (the new-sod record, the
// sprinkler timer), before any write: each row is read FOR UPDATE. The merge left none of these records on the row,
// so any value there now was entered since and refuses the undo; an empty row never does. Returns the records the
// undo must put back: each journaled record that holds a value.
async function guardMovedPrefRecords(trx, records, refuse) {
  const toRestore = [];
  for (const record of records) {
    const { entry, columns, refusal } = record;
    const row = await trx('property_preferences').where({ id: entry.row_id }).forUpdate().first('id', 'customer_id', ...columns);
    if (movedPrefRecordRefuses(row, record)) refuse(refusal);
    if (columns.some((c) => entry.before[c] != null)) toRestore.push(record);
  }
  return toRestore;
}

// The merges list's mirror of guardMovedPrefRecords (route contract: never offer an undo the endpoint would 409).
// journals: [{ id, winnerId, recorded }] for the listed merges not undone. One read of every preference row they
// journaled as moved; the rows still on the kept customer are the ones the undo returns (its reverse-repoint
// verify). Returns the journal ids whose undo the guard refuses. A failed read returns every journal that names a
// moved preference row (fail closed).
async function movedPrefUndoRefusals(database, journals) {
  const rowIdsOf = (recorded) => {
    const movedIds = recorded?.tables?.['property_preferences.customer_id'];
    return [recorded?.moved_pref_new_sod?.row_id, recorded?.moved_pref_timer?.row_id, ...(Array.isArray(movedIds) ? movedIds : [])]
      .filter((rowId) => rowId != null);
  };
  const candidates = journals.filter(({ recorded }) => recorded?.tables && rowIdsOf(recorded).length);
  if (!candidates.length) return new Set();
  let rowById;
  try {
    const rows = await database('property_preferences')
      .whereIn('id', [...new Set(candidates.flatMap(({ recorded }) => rowIdsOf(recorded)))])
      .select('id', 'customer_id', ...NEW_SOD_COLUMNS, ...CONTROLLER_TIMER_FIELDS);
    rowById = new Map(rows.map((row) => [String(row.id), row]));
  } catch (err) {
    logger.warn(`[customer-dedupe] moved preference rows lookup for revertible flags failed (marking affected merges non-revertible): ${err.message}`);
    return new Set(candidates.map(({ id }) => id));
  }
  const refused = new Set();
  for (const { id, winnerId, recorded } of candidates) {
    const movedIds = recorded.tables['property_preferences.customer_id'];
    const returnedPrefIds = new Set((Array.isArray(movedIds) ? movedIds : [])
      .filter((rowId) => String(rowById.get(String(rowId))?.customer_id) === String(winnerId)));
    const records = movedPrefRecordsOf(recorded, returnedPrefIds);
    if (records.some((record) => movedPrefRecordRefuses(rowById.get(String(record.entry.row_id)), record))) refused.add(id);
  }
  return refused;
}

// Puts each journaled record back, only where the row belongs to ownerId (the loser again, for a row the undo
// returns; the kept customer, for their own row) and every column is still empty.
async function restoreMovedPrefRecords(trx, toRestore, ownerId, skipped) {
  for (const { entry, columns, key } of toRestore) {
    let restoreQuery = trx('property_preferences').where({ id: entry.row_id, customer_id: ownerId });
    for (const col of columns) restoreQuery = restoreQuery.whereNull(col);
    const restored = await restoreQuery.update(entry.before);
    // (a record entered since was refused before any write; here the row simply did not come back)
    if (!restored) skipped.push({ key, reason: 'rows_changed_during_revert' });
  }
}

// The undo and the kept customer's own preferences row, on every undo.
// 1. When the undo changes their home (it takes back an inherited street or unit: homesDiffer between their address
//    now and after the undo; blanking a city or ZIP is not a move), a sprinkler timer on that row describes the home
//    they lose, whoever entered it: the undo refuses (the same posture as the unstamped-visit guard).
// 2. When this merge cleared their own timer because its backfill changed their home (`journaled`,
//    settleKeptPrefTimer's entry), the timer goes back only on their own empty row, and only when their address after
//    the undo is exactly the one it described (`journaled.home`): the same text in each of the five columns a merge
//    can backfill, a blank matching only a blank. No address is judged "the same home" here; any difference (a move,
//    a state or city corrected, a unit removed and another added) leaves the timer cleared and reports it in
//    `skipped`, and the journal keeps it. An inherited unit staff removed before the undo leaves exactly the old
//    address, so the timer goes back then too.
// Returns the records for restoreMovedPrefRecords: [] or one.
async function guardKeptPrefTimerOnUndo(trx, winner, winnerPatch, journaled, { refuse, skipped }) {
  const afterUndo = { ...winner, ...winnerPatch };
  const homeChanges = require('./customer-address-fanout').homesDiffer(winner, afterUndo);
  if (!homeChanges && !journaled) return [];
  const row = await trx('property_preferences').where({ customer_id: winner.id }).forUpdate()
    .first('id', ...CONTROLLER_TIMER_FIELDS);
  if (homeChanges && hasControllerTimer(row)) {
    refuse('A sprinkler timer is on file for the kept customer, and this undo takes back the address the merge gave them, so the timer would describe a home they no longer have. Clear that timer first, then revert');
  }
  if (!journaled) return [];
  const key = 'property_preferences.kept_customer_sprinkler_timer';
  const addressText = (value) => String(value ?? '').trim();
  const sameAddress = Boolean(journaled.home)
    && [...ADDRESS_BACKFILL_FIELDS].every((col) => addressText(journaled.home[col]) === addressText(afterUndo[col]));
  const reason = (row?.id !== journaled.row_id && 'row_missing_or_moved')
    || (hasControllerTimer(row) && 'winner_value_changed_since_merge')
    || (!sameAddress && 'home_changed_since_merge');
  if (reason) {
    skipped.push({ key, reason });
    return [];
  }
  return [{ entry: journaled, columns: CONTROLLER_TIMER_FIELDS, key }];
}

// property_preferences columns that are part of one whole record about one home (the new-sod record, the
// sprinkler timer on file). The merge settles each record as a group, never column by column.
const WHOLE_RECORD_PREF_COLUMNS = new Set([...NEW_SOD_COLUMNS, ...CONTROLLER_TIMER_FIELDS]);

// copyNewSod (property_preferences only): the loser's new-sod record describes the loser's HOME, so it is
// copied onto a winner with no sod date only when the merge is a SAME-home one (the executor passes true then).
// The four sod columns are one fact: they are copied together or not at all, never one by one.
// Anywhere the answer is not known the record is not copied.
// The sprinkler timer on file (CONTROLLER_TIMER_FIELDS: brand, model, phone-app answer) is one fact about one home
// in the same way, never filled column by column (a column-by-column fill could build a timer nobody has), and never
// taken from the loser's row: the kept customer's own timer stays while the merge leaves their home unchanged, else
// it is cleared (timerPremise from timerPremiseOf; settleKeptControllerTimer). The loser's goes with its row, and
// the executor journals both before the fold (snapshotFoldedPrefTimers). No premise changes nothing.
async function mergeSingletonPrefRow(trx, table, column, winnerId, loserId, { copyNewSod = false, timerPremise } = {}) {
  const lockedRows = new Map();
  // Match preference saves: lock by customer ID, independent of merge roles.
  for (const id of [winnerId, loserId].sort()) {
    lockedRows.set(id, await trx(table).where(column, id).forUpdate().first());
  }
  const loserRow = lockedRows.get(loserId);
  if (!loserRow) return 'no loser row';
  const winnerRow = lockedRows.get(winnerId);
  if (!winnerRow) {
    // A moved row sheds a legacy receipts-off flag too (see the merge below).
    const receiptsOn = table === 'notification_prefs' && loserRow.payment_receipt === false
      ? { payment_receipt: true } : {};
    const count = await trx(table).where(column, loserId).update({ [column]: winnerId, ...receiptsOn });
    return count;
  }
  const booleanMode = SINGLETON_BOOLEAN_SEMANTICS[table] || 'and';
  const sentinels = PREF_DEFAULT_SENTINELS[table];
  // Empty jsonb defaults ([] / {}) mean "never filled in" exactly like null:
  // a winner with special_features [] must still take the loser's real
  // access/pet/irrigation details before the loser's row is deleted. knex
  // returns jsonb as parsed values, but check string forms too.
  const isEmptyJson = (v) => {
    if (Array.isArray(v)) return v.length === 0;
    if (v && typeof v === 'object' && v.constructor === Object) return Object.keys(v).length === 0;
    if (typeof v === 'string') { const s = v.trim(); return s === '[]' || s === '{}'; }
    return false;
  };
  const isDefaultish = (v) => v === null || v === '' || isEmptyJson(v) || (sentinels ? sentinels.has(v) : false);
  // Plain arrays/objects headed for a jsonb column must be stringified: the
  // pg driver would otherwise encode a JS array as a Postgres ARRAY literal,
  // which jsonb rejects. Dates and other typed objects pass through.
  const forUpdate = (v) => (Array.isArray(v) || (v && typeof v === 'object' && v.constructor === Object))
    ? JSON.stringify(v) : v;
  const updates = table === 'notification_prefs'
    ? { ...mergedBillingChannelUpdates(winnerRow, loserRow), ...mergedConfirmationChoice(winnerRow, loserRow) }
    : {};
  // Customers cannot turn payment receipts off (owner ruling 2026-09-26): a
  // legacy payment_receipt=false never survives on the kept row.
  if (table === 'notification_prefs' && winnerRow.payment_receipt === false) updates.payment_receipt = true;
  for (const [col, loserVal] of Object.entries(loserRow)) {
    if (['id', column, 'created_at', 'updated_at'].includes(col)) continue;
    if (table === 'notification_prefs' && isSettledOutsideFold(col, winnerRow, loserRow)) continue;
    // The new-sod record and the sprinkler timer on file are each settled as one group below, never column by column.
    if (table === 'property_preferences' && WHOLE_RECORD_PREF_COLUMNS.has(col)) continue;
    const winnerVal = winnerRow[col];
    if (typeof loserVal === 'boolean' && typeof winnerVal === 'boolean') {
      if (booleanMode === 'and' && winnerVal && !loserVal) updates[col] = false;
      if (booleanMode === 'or' && !winnerVal && loserVal) updates[col] = true;
    } else if (
      table === 'notification_prefs' && col.endsWith('_channel')
      && CHANNEL_RESTRICTIVENESS[winnerVal] !== undefined && CHANNEL_RESTRICTIVENESS[loserVal] !== undefined
    ) {
      // A known untouched request Email default must not erase an App
      // choice. Explicit and historically unknown Email still win.
      const winnerRank = col === 'request_channel' && winnerVal === 'email' && loserVal === 'push'
        && winnerRow.request_channel_explicit === false ? -1 : CHANNEL_RESTRICTIVENESS[winnerVal];
      const loserRank = col === 'request_channel' && loserVal === 'email' && winnerVal === 'push'
        && loserRow.request_channel_explicit === false ? -1 : CHANNEL_RESTRICTIVENESS[loserVal];
      if (loserRank > winnerRank) updates[col] = loserVal;
    } else if (isDefaultish(winnerVal) && !isDefaultish(loserVal)) {
      updates[col] = forUpdate(loserVal);
    }
  }
  Object.assign(updates, mergedNoticeChoices(winnerRow, loserRow, updates));
  // The new-sod record (a fact about one home): on a same-home merge a winner with no sod date takes the
  // loser's whole record; a winner that has a date keeps its own record untouched. A different-homes merge
  // never copies it (the winner's primary home did not move).
  if (table === 'property_preferences' && copyNewSod && !winnerRow.sod_laid_on && loserRow.sod_laid_on) {
    for (const col of NEW_SOD_COLUMNS) updates[col] = loserRow[col] ?? null;
  }
  // The kept customer's own sprinkler timer, settled whole on its own premise.
  Object.assign(updates, settleKeptControllerTimer(winnerRow, timerPremise));
  if (table === 'notification_prefs' && Object.hasOwn(winnerRow, 'request_channel_explicit')) {
    const channel = updates.request_channel || winnerRow.request_channel;
    const matching = [winnerRow, loserRow].filter((row) => row.request_channel === channel);
    const explicit = matching.some((row) => row.request_channel_explicit === true) ? true
      : matching.some((row) => row.request_channel_explicit !== false) ? null : false;
    if (winnerRow.request_channel_explicit !== explicit) updates.request_channel_explicit = explicit;
  }
  if (Object.keys(updates).length) {
    const requestOnly = table === 'notification_prefs'
      && Object.keys(updates).every((col) => ['request_channel', 'request_channel_explicit'].includes(col));
    await trx(table).where(column, winnerId).update({ ...updates,
      ...(!requestOnly ? { updated_at: trx.fn.now() } : {}) });
  }
  await trx(table).where(column, loserId).del();
  return `merged ${Object.keys(updates).length} fields into winner row, dropped loser row`;
}

// conversations dedupe on a partial unique (customer_id, channel,
// our_endpoint_id): both duplicates can hold the SAME SMS/email thread.
// Colliding threads MERGE instead of aborting: the loser conversation's
// messages move to the winner's thread FIRST (the FK is ON DELETE CASCADE —
// deleting first would destroy the history), AI-decision and training rows
// follow (SET NULL FKs — a delete would orphan them), counters and
// last-activity stamps fold in, then the empty loser row drops. NULL
// endpoints never collide (Postgres treats unique NULLs as distinct), so a
// collision always has a concrete winner thread to merge into.
const CONVERSATION_CHILD_TABLES = ['messages', 'agent_decisions', 'reply_training_examples'];

function laterOf(a, b) {
  if (!a) return b;
  if (!b) return a;
  return new Date(a) > new Date(b) ? a : b;
}

async function mergeConversationRows(trx, table, column, winnerId, loserId) {
  const rows = await trx(table).where(column, loserId).select('*');
  let moved = 0;
  let merged = 0;
  for (const row of rows) {
    try {
      await trx.transaction(async (sp) => {
        await sp(table).where({ id: row.id }).update({ [column]: winnerId });
      });
      moved += 1;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      const target = await trx(table)
        .where({ [column]: winnerId, channel: row.channel, our_endpoint_id: row.our_endpoint_id })
        .first();
      if (!target) throw new Error(`conversations merge: collision without a winner thread for ${row.id}`);
      for (const child of CONVERSATION_CHILD_TABLES) {
        await trx(child).where({ conversation_id: row.id }).update({ conversation_id: target.id });
      }
      await trx(table).where({ id: target.id }).update({
        message_count: Number(target.message_count || 0) + Number(row.message_count || 0),
        last_message_at: laterOf(target.last_message_at, row.last_message_at),
        last_inbound_at: laterOf(target.last_inbound_at, row.last_inbound_at),
        updated_at: trx.fn.now(),
      });
      await trx(table).where({ id: row.id }).del();
      merged += 1;
    }
  }
  return `moved ${moved}, merged ${merged} thread(s) into the winner's conversations`;
}

// customer_properties carries two partial uniques — one primary per customer,
// one active row per (customer, address_key). Repoint row-by-row: the loser's
// properties demote from primary ONLY when the winner already has a live
// primary (an address-less shell winner inherits the loser's primary intact —
// otherwise the merged customer ends up with no primary service address), and
// an address the winner already holds active comes across deactivated instead
// of colliding (the winner's copy of that address is the live one).
async function repointCustomerProperties(trx, table, column, winnerId, loserId) {
  const winnerPrimary = await trx(table)
    .where({ [column]: winnerId, is_primary: true, active: true })
    .first('id');
  const demote = winnerPrimary ? { is_primary: false } : {};
  const rows = await trx(table).where(column, loserId).select('id');
  let moved = 0;
  let deactivated = 0;
  for (const { id } of rows) {
    try {
      await trx.transaction(async (sp) => {
        await sp(table).where({ id }).update({ [column]: winnerId, ...demote });
        // Per-property appointment toggles follow the property to its new
        // owner (app property scope, PR 3).
        if (table === 'customer_properties') await require('./property-notification-prefs').repointPropertyPrefs(id, winnerId, sp);
      });
      moved += 1;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      await trx(table).where({ id }).update({ [column]: winnerId, is_primary: false, active: false });
      deactivated += 1;
    }
  }
  return `moved ${moved}, deactivated ${deactivated} (winner already had the address)`;
}

// Generated per-customer period rows (e.g. customer_mrr_snapshots, unique on
// (period_month, customer_id)): both duplicates can legitimately be in the
// same month's snapshot. The winner's row is the authoritative one — repoint
// the loser's rows for periods the winner lacks, drop the colliding ones.
// The journal snapshot keeps nothing here because these are derived rows,
// regenerated by their own jobs.
async function repointRowwiseDropCollisions(trx, table, column, winnerId, loserId) {
  const rows = await trx(table).where(column, loserId).select('id');
  let moved = 0;
  let dropped = 0;
  for (const { id } of rows) {
    try {
      await trx.transaction(async (sp) => {
        await sp(table).where({ id }).update({ [column]: winnerId });
      });
      moved += 1;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      await trx(table).where({ id }).del();
      dropped += 1;
    }
  }
  return `moved ${moved}, dropped ${dropped} duplicate row(s) (winner already has them)`;
}

// customer_health_alerts: at most one OPEN rule alert per (customer_id,
// alert_type) — customer_health_alerts_active_rule_uniq (migration
// 20260626000012), which covers only the rule types below. Both duplicates
// holding an open rule alert of the same type is one signal twice, scored at
// different times: the NEWER open row stays open (the index migration's own
// keep-the-most-recent dedupe) and the older one is DISMISSED, never deleted,
// so its history and executed actions stay on the merged account. Both rows
// are re-read under FOR UPDATE after the collision: the alert status route
// takes no merge lock, so a row closed in between is no longer a collision
// (ops 2026-10-22: a shared alert aborted a merge with "repoint failed on
// customer_health_alerts.customer_id"; Codex #6431 r1).
const HEALTH_ALERT_UNIQUE_RULE_TYPES = ['score_drop', 'critical_risk', 'service_gap', 'payment_issue',
  'low_engagement', 'satisfaction_drop', 'new_customer_risk'];
const HEALTH_ALERT_OPEN_STATUSES = ['new', 'acknowledged'];

// Registered for customer_health_alerts only, whose one customer FK is
// customer_id: a literal table and column, so this is not a dynamic writer
// (annual-prepay-term-states' dynamic-mutation audit stays at its count).
async function repointHealthAlertsDismissCollisions(trx, _table, _column, winnerId, loserId) {
  const rows = await trx('customer_health_alerts').where({ customer_id: loserId }).select('id');
  const move = (id, patch = {}) => trx.transaction(async (sp) => {
    await sp('customer_health_alerts').where({ id }).update({ customer_id: winnerId, ...patch });
  });
  let moved = 0;
  let dismissed = 0;
  for (const { id } of rows) {
    try {
      await move(id);
      moved += 1;
      continue;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
    }
    const loserRow = await trx('customer_health_alerts').where({ id }).forUpdate().first('id', 'alert_type', 'status', 'created_at');
    const winnerRow = loserRow && await trx('customer_health_alerts')
      .where({ customer_id: winnerId, alert_type: loserRow.alert_type })
      .whereIn('status', HEALTH_ALERT_OPEN_STATUSES)
      .forUpdate()
      .first('id', 'created_at');
    if (!loserRow || !winnerRow || !HEALTH_ALERT_OPEN_STATUSES.includes(loserRow.status)) {
      // Closed in between: nothing collides now, so the row moves as-is.
      await move(id);
      moved += 1;
    } else if (new Date(loserRow.created_at) > new Date(winnerRow.created_at)) {
      await trx('customer_health_alerts').where({ id: winnerRow.id }).update({ status: 'dismissed', updated_at: trx.fn.now() });
      await move(id);
      dismissed += 1;
    } else {
      await move(id, { status: 'dismissed', updated_at: trx.fn.now() });
      dismissed += 1;
    }
  }
  return `moved ${moved}, dismissed ${dismissed} older duplicate open alert(s) (the newer one stays open)`;
}

// irrigation_week_plans: UNIQUE(customer_id, week_ending). The row that
// matters is the available one (published_at or sent_at) — it is the decision the customer
// received and the report renders, and the Monday sweep's first dedupe key
// (hasSentWeekPlan). Keeping the winner's row blindly could delete the
// loser's sent snapshot in favour of an unsent one: the report then hides
// the plan the customer got and the sweep resends a possibly different
// plan (codex #3565 gh-r15). An available row beats a draft; equal
// availability ranks retain the winner's row. Actual email delivery ranks
// above app publication, which never mints an email delivery timestamp.
// "Delivered" for a week-plan row: stamped sent_at, OR a durable customer-week
// delivery record (email_messages at trigger_event_id
// `irrigation.weekly:<customer>:<week>`, provider-accepted status) whose
// `plan:<hash>` category names THIS row's decision — SendGrid can accept the
// email while markWeekPlanSent fails, leaving sent_at null on the plan the
// customer actually received (codex #3565 gh-r17). Read at collision time,
// before the merge rewrites the loser's trigger identity.
async function weekPlanDelivered(trx, row, customerId) {
  if (!row) return false;
  if (row.sent_at) return true;
  if (!row.decision_hash) return false;
  const weekEnding = row.week_ending instanceof Date
    ? row.week_ending.toISOString().slice(0, 10)
    : String(row.week_ending || '').slice(0, 10);
  const msgs = await trx('email_messages')
    .where({ trigger_event_id: `irrigation.weekly:${customerId}:${weekEnding}` })
    .whereIn('status', ['sent', 'delivered', 'opened', 'clicked'])
    .select('categories');
  const wanted = `plan:${row.decision_hash}`;
  return msgs.some((m) => {
    let list = m.categories;
    if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
    return Array.isArray(list) && list.includes(wanted);
  });
}

async function repointWeekPlansKeepAvailable(trx, table, column, winnerId, loserId) {
  const rows = await trx(table).where(column, loserId).select('id', 'week_ending', 'sent_at', 'published_at', 'decision_hash');
  let moved = 0;
  let replaced = 0;
  let dropped = 0;
  let stamped = 0;
  // Rank: stamped email > accepted email awaiting a stamp > app publication
  // > unpublished draft. The inbox decision must survive a publication collision.
  // The higher rank survives; ties keep the winner's row. A retained row that
  // is accepted-but-unstamped is stamped here — once the two customers'
  // delivery records share one identity, weekPlanDeliveryState may name the
  // deleted row's hash, so the survivor could otherwise never be stamped
  // and the report plan would stay absent (codex gh-r18).
  const rank = async (row, customerId) => {
    if (!row) return -1;
    if (row.sent_at) return 3;
    if (await weekPlanDelivered(trx, row, customerId)) return 2;
    return row.published_at ? 1 : 0;
  };
  for (const row of rows) {
    try {
      await trx.transaction(async (sp) => {
        await sp(table).where({ id: row.id }).update({ [column]: winnerId });
      });
      moved += 1;
      // A moved row the provider accepted but markWeekPlanSent never stamped
      // is reconciled here too — the report reads only stamped rows, and the
      // rewritten delivery identity later proves acceptance (codex gh-r21).
      if (!row.sent_at && await weekPlanDelivered(trx, row, loserId)) {
        await trx(table).where({ id: row.id }).update({ sent_at: trx.fn.now(), updated_at: trx.fn.now() });
        stamped += 1;
      }
      continue;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
    }
    const winnerRow = await trx(table).where({ [column]: winnerId, week_ending: row.week_ending }).first('id', 'sent_at', 'published_at', 'week_ending', 'decision_hash');
    const loserRank = await rank(row, loserId);
    const winnerRank = await rank(winnerRow, winnerId);
    let kept;
    let keptRank;
    if (winnerRow && loserRank > winnerRank) {
      await trx.transaction(async (sp) => {
        await sp(table).where({ id: winnerRow.id }).del();
        await sp(table).where({ id: row.id }).update({ [column]: winnerId });
      });
      replaced += 1;
      kept = row; keptRank = loserRank;
    } else {
      await trx(table).where({ id: row.id }).del();
      dropped += 1;
      kept = winnerRow; keptRank = winnerRank;
    }
    if (kept && keptRank === 2) {
      await trx(table).where({ id: kept.id }).update({ sent_at: trx.fn.now(), updated_at: trx.fn.now() });
      stamped += 1;
    }
  }
  return `moved ${moved}, replaced ${replaced} winner row(s) with the loser's available snapshot, dropped ${dropped} duplicate row(s), stamped ${stamped} accepted-but-unstamped survivor(s)`;
}

// collections_flags: at most one ACTIVE row per (customer, flag) — both
// duplicate profiles carrying the same active hold is the same instruction,
// not divergent data. The winner's copy stays live; the loser's colliding
// copy comes across RELEASED so the history (who flagged, when) survives
// (codex r6: absent this, a shared do_not_text/collection_hold aborted the
// whole merge).
//
// The one flag whose REASON matters is collection_hold: only a DISPUTE-reason
// hold stops automatic card charges (collections/collection-hold.js). When the
// winner already carries a fallback (wrong-number / wrong-party) hold and the
// loser's colliding row is a dispute hold, releasing the loser's copy would
// silently drop the dispute stop — so the winner's surviving row is promoted
// to the dispute reason first (its who/when history stays; the prior reason is
// kept in the trailer). The reverse (winner dispute, loser fallback) carries the
// loser's fallback into the surviving dispute's trailer the same way: the loser's
// row is released, so without it releasing that dispute would drop the outreach
// block the fallback carried. A winner dispute that already has a trailer keeps its own.
async function repointFlagsReleaseCollisions(trx, table, column, winnerId, loserId) {
  const rows = await trx(table).where(column, loserId).select('id', 'flag', 'reason', 'released_at');
  let moved = 0;
  let released = 0;
  let promoted = 0;
  let carried = 0;
  for (const { id, flag, reason, released_at: releasedAt } of rows) {
    try {
      await trx.transaction(async (sp) => {
        await sp(table).where({ id }).update({ [column]: winnerId });
      });
      moved += 1;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      if (table === 'collections_flags' && flag === HOLD_FLAG && releasedAt == null) {
        // Locked: the flag-only release route does not take the merge's customer
        // locks, so without FOR UPDATE a release landing after this read would
        // leave the trailer on a released row and drop both holds.
        const winnerRow = await trx(table).where({ [column]: winnerId, flag: HOLD_FLAG }).whereNull('released_at').forUpdate().first('id', 'reason');
        if (!winnerRow) {
          // The winner's hold was released after the collision: nothing collides
          // now, so the loser's active hold moves across as-is.
          try {
            await trx.transaction(async (sp) => {
              await sp(table).where({ id }).update({ [column]: winnerId });
            });
            moved += 1;
            continue;
          } catch (e2) {
            if (!(e2 && e2.code === '23505')) throw e2;
          }
        }
        if (winnerRow) {
          // Same trailer placeDisputeHold writes: releasing the dispute restores the
          // fallback hold (collection-hold-admin) instead of dropping its outreach block.
          // The loser's row is released below, so whatever fallback it carried must end up
          // on the surviving row. ONE update site: at most one new reason per collision.
          const loserIsDispute = isDisputeHoldReason(reason);
          const winnerIsDispute = isDisputeHoldReason(winnerRow.reason);
          let mergedReason = null;
          if (loserIsDispute && !winnerIsDispute) {
            // Loser dispute over the winner's fallback: the winner's row is promoted to the
            // dispute (a loser dispute that itself carries a trailer keeps only the winner's).
            mergedReason = embedPriorHoldReason(withoutPriorHoldReason(String(reason).trim()), winnerRow.reason);
            promoted += 1;
          } else if (winnerIsDispute && !priorHoldReasonOf(winnerRow.reason)) {
            // Winner's plain dispute: carry the loser's fallback into its trailer, whether the
            // loser is itself a fallback hold or a dispute that had a fallback under it.
            const fallback = loserIsDispute ? priorHoldReasonOf(reason) : { prior: reason };
            if (fallback) {
              mergedReason = embedPriorHoldReason(winnerRow.reason, fallback.prior);
              carried += 1;
            }
          }
          if (mergedReason !== null) await trx(table).where({ id: winnerRow.id }).update({ reason: mergedReason });
        }
      }
      await trx(table).where({ id }).update({ [column]: winnerId, released_at: trx.fn.now() });
      released += 1;
    }
  }
  return `moved ${moved}, released ${released} (winner already carried the active flag)${promoted ? `, promoted ${promoted} winner hold(s) to the dispute reason` : ''}${carried ? `, carried ${carried} fallback hold(s) into the surviving dispute` : ''}`;
}

// customer_pin_suggestions: one OPEN row per customer (partial unique index). The loser's open suggestion is
// retired (superseded, its bell closed) and its closed history moves to the winner; the winner's open row stays.
// executeMerge retires it before the sweep, so this handler is the backstop for a row opened in between.
async function retirePinSuggestionsBeforeSweep(trx, loserId) {
  const pins = require('./customer-pin-suggestions');
  try {
    await trx.transaction((sp) => pins.retireOnMerge(sp, loserId));
  } catch (err) {
    // The full retire failed (in its own savepoint, so the merge transaction is intact). Fall back, still inside
    // this merge, to the minimal safe state: the open suggestion superseded and its bell closed. If even that
    // fails the error propagates and the merge aborts: a failed merge can be retried, a half-reconciled one cannot.
    logger.warn('[customer-dedupe] retiring the loser pin suggestion failed; using the minimal fallback', { error: err.code || err.name });
    await trx.transaction((sp) => pins.retireOnMergeMinimal(sp, loserId));
  }
}

// Registered for customer_pin_suggestions only, whose one customer FK is
// customer_id: a literal table and column, so this is not a dynamic writer.
async function repointPinSuggestions(trx, _table, _column, winnerId, loserId) {
  await require('./customer-pin-suggestions').retireOnMerge(trx, loserId);
  return trx('customer_pin_suggestions').where({ customer_id: loserId }).update({ customer_id: winnerId });
}

// service_contact_notification_prefs: PK (customer_id, phone_key) — an
// on-location contact's OWN notification choices (contact login,
// GATE_CONTACT_LOGIN). Both duplicate profiles holding a row for the SAME
// phone is one person's choices recorded twice, so they fold MOST
// RESTRICTIVELY — the table's posture everywhere (a choice only narrows;
// notification_prefs folds with 'and' for the same reason): a purpose or
// master switch off on either side stays off, a single-channel delivery
// choice beats 'both' / unset (two different single channels keep the
// winner's), and an attestation on either side stands (the same number
// agreed). Phones the winner has no row for move across whole. The undo
// refuses after a fold, as after every collision handler (codex #6363 r12 P1).
function foldContactPrefRows(winnerRow, loserRow) {
  const { CONTACT_PREF_TOGGLES, CHANNEL_COLUMN_FOR } = require('./contact-notification-prefs');
  const patch = {};
  for (const col of [...CONTACT_PREF_TOGGLES, 'sms_enabled', 'email_enabled']) {
    patch[col] = (winnerRow[col] === false || loserRow[col] === false) ? false : (winnerRow[col] ?? loserRow[col] ?? null);
  }
  for (const [purpose, col] of Object.entries(CHANNEL_COLUMN_FOR)) {
    const kept = winnerRow[col] || null;
    const other = loserRow[col] || null;
    // Two DIFFERENT single-channel choices (sms on one side, email on the
    // other) leave no channel both agreed to — the purpose folds to OFF
    // rather than widening either side's choice (codex #6363 r13 P1).
    if (kept && other && kept !== 'both' && other !== 'both' && kept !== other) patch[purpose] = false;
    patch[col] = (kept && kept !== 'both') ? kept : (other || kept);
  }
  patch.consent_attested_at = winnerRow.consent_attested_at || loserRow.consent_attested_at || null;
  return patch;
}

async function foldContactNotificationPrefs(trx, table, column, winnerId, loserId) {
  const loserRows = await trx(table).where(column, loserId).select('*');
  let moved = 0;
  let folded = 0;
  for (const row of loserRows) {
    const existing = await trx(table).where({ [column]: winnerId, phone_key: row.phone_key }).first();
    if (!existing) {
      await trx(table).where({ [column]: loserId, phone_key: row.phone_key }).update({ [column]: winnerId });
      moved += 1;
      continue;
    }
    await trx(table).where({ [column]: winnerId, phone_key: row.phone_key })
      .update({ ...foldContactPrefRows(existing, row), updated_at: trx.fn.now() });
    await trx(table).where({ [column]: loserId, phone_key: row.phone_key }).del();
    folded += 1;
  }
  return `moved ${moved}, folded ${folded} row(s) most-restrictively into the winner's`;
}

// After the winner's backfill (codex #6363 r25 P2): the sweep repointed (or
// folded) the loser's service_contact_notification_prefs rows onto the winner
// BEFORE the slots were reconciled, so a loser-only contact that found no free
// slot on the winner left its row behind — adding that number later would
// resurrect its old channel choices and consent_attested_at under a new
// contact identity. Drop every winner row whose phone occupies none of the
// winner's FINAL slots (the row as backfilled). Returns the count; a non-zero
// count makes the merge non-replayable, like a fold.
async function pruneDiscardedContactPrefs(trx, winnerId, finalWinner) {
  const slotPhones = require('./customer-contact').getServiceContactSlots(finalWinner).map((s) => s.phone);
  // The contact families the sweep repointed onto the winner go the same way
  // as the choices rows (codex #6363 r36 P2): a loser-only contact the winner
  // had no free slot for would otherwise keep a live family on the winner,
  // refused only while its number is absent and valid again without a new
  // code the day the holder adds that number to a slot. Not journaled — the
  // undo cannot un-revoke a session; a re-login is the cost.
  await require('../middleware/auth').revokeRemovedContactRefreshSessions(trx, winnerId, slotPhones);
  const keep = slotPhones.map(phone10).filter(Boolean);
  const table = 'service_contact_notification_prefs';
  let discarded;
  try {
    const q = trx(table).where({ customer_id: winnerId });
    if (keep.length) q.whereNotIn('phone_key', keep);
    discarded = (await q.select('phone_key')).map((row) => row.phone_key);
  } catch (err) {
    if (err && err.code === '42P01') return 0;
    throw err;
  }
  if (!discarded.length) return 0;
  await trx(table).where({ customer_id: winnerId }).whereIn('phone_key', discarded).del();
  return discarded.length;
}

// home_notes (UNIQUE customer_id, "About this home"): staff-typed text must survive a merge. When both profiles have a
// note the kept customer's row becomes "<kept body>\n(merged) <archived body>" and the archived row goes; a note only the
// archived profile had is simply repointed (the sweep's own update), one only the kept profile has never reaches here. The
// table allows 2100 characters (two full 1000-character notes plus the 10-character joint), so two saved notes always fit; a
// chain of merges that would pass it aborts the merge (nothing is cut) so a person shortens one note first. The journal
// lists this table in collision_handlers, so the revert endpoint refuses the merge: undo cannot split a joined note. No
// body is read into any log or journal field; only the table name is recorded. A failed join UPDATE is rethrown as the
// operation and database error code only.
const HOME_NOTE_JOINT = '\n(merged) ';
const HOME_NOTE_TABLE_MAX = 2100;
async function mergeHomeNotes(trx, table, column, winnerId, loserId, { performedById = null } = {}) {
  const rows = new Map();
  for (const id of [winnerId, loserId].sort()) rows.set(id, await trx(table).where(column, id).forUpdate().first());
  const loserRow = rows.get(loserId);
  const winnerRow = rows.get(winnerId);
  if (!loserRow) return 'no loser note';
  // The writes name home_notes and customer_id literally (not the handler's table/column arguments): the annual-prepay
  // dynamic-writer ratchet counts only writes through a dynamic table, and this one never touches another table.
  if (!winnerRow) return trx('home_notes').where('customer_id', loserId).update({ customer_id: winnerId });
  const joined = `${winnerRow.body}${HOME_NOTE_JOINT}${loserRow.body}`;
  if (joined.length > HOME_NOTE_TABLE_MAX) {
    throw new Error(`home notes are too long to join (${joined.length} characters, limit ${HOME_NOTE_TABLE_MAX}): shorten one note, then merge again`);
  }
  try {
    await trx('home_notes').where('customer_id', winnerId).update({
      body: joined,
      revision: Number(winnerRow.revision) + 1,
      // The joined text is nobody's single edit: the author is the admin who ran the merge, or none (the byline then shows
      // the date alone), never the kept customer's last editor.
      updated_by_type: 'admin',
      updated_by_id: performedById || null,
      updated_at: trx.fn.now(),
    });
  } catch (err) {
    // A failed UPDATE's message can carry its bound values (both notes), and merge errors are logged: only the operation and
    // the database error code go on.
    throw Object.assign(new Error(`home note join failed (update, ${(err && err.code) || 'unknown'})`), { code: 'home_note_join_failed' });
  }
  await trx('home_notes').where('customer_id', loserId).del();
  return 'joined the two notes on the kept customer';
}

async function repointMultiHomeFamilyMembers(trx, _table, _column, winnerId, loserId, { performedById = null } = {}) {
  const loserRow = await trx('multi_home_family_members').where({ customer_id: loserId }).forUpdate().first('id', 'family_id');
  if (!loserRow) return 'moved 0, dropped 0';
  const winnerRow = await trx('multi_home_family_members').where({ customer_id: winnerId }).forUpdate().first('id', 'family_id');
  if (!winnerRow) {
    await trx('multi_home_family_members').where({ id: loserRow.id }).update({ customer_id: winnerId });
    return 'moved 1, dropped 0';
  }
  const { recordAuditEvent } = require('./audit-log');
  await trx('multi_home_family_members').where({ id: loserRow.id }).del();
  await recordAuditEvent({
    actor_type: 'admin',
    actor_id: performedById || null,
    action: 'multi_home_family.unlinked',
    resource_type: 'customer',
    resource_id: loserId,
    metadata: { familyId: loserRow.family_id, reason: 'customer_merge_collision', mergedIntoCustomerId: winnerId },
    trx,
    critical: true,
  });
  let cleanedOrphan = 0;
  const remaining = await trx('multi_home_family_members').where({ family_id: loserRow.family_id }).forUpdate().select('id', 'customer_id');
  if (remaining.length === 1) {
    await trx('multi_home_family_members').where({ id: remaining[0].id }).del();
    cleanedOrphan = 1;
    await recordAuditEvent({
      actor_type: 'admin',
      actor_id: performedById || null,
      action: 'multi_home_family.unlinked',
      resource_type: 'customer',
      resource_id: remaining[0].customer_id,
      metadata: { familyId: loserRow.family_id, reason: 'last_member_after_merge', mergedIntoCustomerId: winnerId },
      trx,
      critical: true,
    });
  }
  return `dropped 1 duplicate family row, cleaned ${cleanedOrphan} singleton orphan`;
}

async function repointCustomerMoves(trx, _table, column, winnerId, loserId) {
  const rows = await trx('customer_moves').where(column, loserId).select('id', 'status', 'pause_state', 'paused_at', 'service_request_id');
  let moved = 0;
  let closed = 0;
  for (const row of rows) {
    try {
      await trx.transaction(async (sp) => {
        await sp('customer_moves').where({ id: row.id }).update({ [column]: winnerId });
      });
      moved += 1;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      // Non-blocking try-lock avoids lock-order deadlocks while holding both
      // customer locks; abort so callers can retry cleanly if a move fence is busy.
      const lockRes = await trx.raw('SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?::text)) AS locked', ['customer-move-apply', String(row.id)]);
      if (lockRes?.rows?.[0]?.locked === false) {
        throw Object.assign(new Error('Duplicate customer move is currently being updated — retry merging in a moment'), {
          statusCode: 409,
          isOperational: true,
        });
      }
      const fresh = await trx('customer_moves')
        .where({ id: row.id })
        .forUpdate()
        .first('id', 'status', 'pause_state', 'paused_at', 'service_request_id') || row;
      if (fresh.paused_at || (fresh.pause_state && fresh.pause_state !== 'none')) {
        throw new Error('Both customers have live moves and the duplicate move has already started its pause workflow — reconcile the paused move before merging');
      }
      if (fresh.status === 'closed') {
        await trx('customer_moves').where({ id: row.id }).update({ [column]: winnerId });
        moved += 1;
        continue;
      }
      await trx('customer_moves').where({ id: row.id }).update({
        [column]: winnerId,
        status: 'closed',
        closed_reason: 'cancelled',
        closed_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      });
      if (fresh.service_request_id) {
        await trx('service_requests')
          .where({ id: fresh.service_request_id })
          .whereNotIn('status', ['resolved', 'closed', 'cancelled', 'completed'])
          .update({
            status: 'resolved',
            resolved_at: trx.fn.now(),
            status_version: trx.raw('COALESCE(status_version, 0) + 1'),
            updated_at: trx.fn.now(),
          });
      }
      closed += 1;
    }
  }
  return `moved ${moved}, closed ${closed} colliding live move(s) (winner already has an open move)`;
}

async function repointPromoCodesNullCollisions(trx, table, column, winnerId, loserId) {
  const promoTable = table === 'invoice_promo_codes' ? 'invoice_promo_codes' : 'estimate_promo_codes';
  const rows = await trx(promoTable).where(column, loserId).select('id');
  let moved = 0;
  let unlinked = 0;
  for (const { id } of rows) {
    try {
      await trx.transaction(async (sp) => {
        await sp(promoTable).where({ id }).update({ [column]: winnerId });
      });
      moved += 1;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      // Preserve financial promo-redemption audit row without violating the
      // partial unique redeemed-per-customer index (winner already holds a
      // redeemed row for this discount_id, so repeat redemption stays blocked).
      if (promoTable === 'invoice_promo_codes') {
        await trx('invoice_promo_codes').where({ id }).update({ [column]: null, updated_at: trx.fn.now() });
      } else {
        await trx('estimate_promo_codes').where({ id }).update({ [column]: null, updated_at: trx.fn.now() });
      }
      unlinked += 1;
    }
  }
  return `moved ${moved}, detached ${unlinked} duplicate redeemed promo row(s) (winner already redeemed)`;
}

async function repointClickFollowupActions(trx, _table, column, winnerId, loserId) {
  const rows = await trx('click_followup_actions').where(column, loserId).select('id', 'status', 'draft_id');
  let moved = 0;
  let dismissed = 0;
  for (const row of rows) {
    try {
      await trx.transaction(async (sp) => {
        await sp('click_followup_actions').where({ id: row.id }).update({ [column]: winnerId });
      });
      moved += 1;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      await trx('click_followup_actions').where({ id: row.id }).update({
        [column]: winnerId,
        status: 'dismissed',
        updated_at: trx.fn.now(),
      });
      if (row.draft_id) {
        await trx('message_drafts')
          .where({ id: row.draft_id, status: 'pending' })
          .update({ status: 'rejected' });
      }
      dismissed += 1;
    }
  }
  return `moved ${moved}, dismissed ${dismissed} duplicate open click-followup row(s)`;
}

async function repointReviewSequences(trx, _table, column, winnerId, loserId) {
  const rows = await trx('review_sequences').where(column, loserId).select('id', 'status');
  let moved = 0;
  let stopped = 0;
  for (const row of rows) {
    try {
      await trx.transaction(async (sp) => {
        await sp('review_sequences').where({ id: row.id }).update({ [column]: winnerId });
      });
      moved += 1;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      const ReviewService = require('./review-request');
      const { stopped: seqStopped } = await ReviewService.stopReviewSequence(row.id, 'manual', {
        trx,
        repoint: { column, winnerId },
      });
      if (!seqStopped) {
        throw new Error('Review sequence is currently mid-send — retry merging in a moment');
      }
      stopped += 1;
    }
  }
  return `moved ${moved}, stopped ${stopped} duplicate active review sequence(s)`;
}

async function repointAppointmentCardRequests(trx, _table, column, winnerId, loserId) {
  const rows = await trx('appointment_card_requests').where(column, loserId).select('id', 'kind', 'status');
  let moved = 0;
  let expired = 0;
  let keptOnArchived = 0;
  for (const row of rows) {
    // Previously issued standalone Auto Pay links (completed/expired/cancelled)
    // stay bound to their original customer_id so token lookups never reveal
    // the surviving customer's firstName (completing/pending still hit the guard).
    if (row.kind === 'customer' && row.status !== 'pending' && row.status !== 'completing') {
      keptOnArchived += 1;
      continue;
    }
    try {
      await trx.transaction(async (sp) => {
        await sp('appointment_card_requests').where({ id: row.id }).update({ [column]: winnerId });
      });
      moved += 1;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      if (row.kind !== 'customer' || row.status !== 'pending') {
        throw new Error('Both customers have an in-flight standalone Auto Pay setup link — wait for it to finish before merging');
      }
      // Expire in place on loserId without repointing onto winnerId, so an
      // already-sent setup token link can never expose the survivor's first name.
      const updated = await trx('appointment_card_requests')
        .where({ id: row.id, [column]: loserId, kind: 'customer', status: 'pending' })
        .update({
          status: 'expired',
          updated_at: trx.fn.now(),
        });
      if (updated !== 1) {
        throw new Error('Standalone Auto Pay setup link changed while merging — wait for it to finish before merging');
      }
      expired += 1;
    }
  }
  return `moved ${moved}, expired ${expired} duplicate pending Auto Pay setup link(s), kept ${keptOnArchived} historical link(s) on archived profile`;
}

async function repointCustomerAccessCodes(trx, _table, column, winnerId, loserId) {
  const rows = await trx('customer_access_codes')
    .where(column, loserId)
    .forUpdate()
    .select('id', 'source_type', 'source_id', 'kind', 'value_hash', 'instructions', 'life', 'status', 'property_id', 'scheduled_service_id');
  let moved = 0;
  let dropped = 0;
  for (const row of rows) {
    try {
      await trx.transaction(async (sp) => {
        await sp('customer_access_codes').where({ id: row.id }).update({ [column]: winnerId });
      });
      moved += 1;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      // Match the FULL unique index customer_access_codes_source_uniq (incl.
      // md5(coalesce(instructions, ''))) and lock the conflicting winner row
      // before comparing life, status, property, and visit scope.
      const existing = row.source_id
        ? await trx('customer_access_codes')
          .where({
            [column]: winnerId,
            source_type: row.source_type,
            source_id: row.source_id,
            kind: row.kind,
            value_hash: row.value_hash,
          })
          .whereRaw("md5(coalesce(instructions, '')) = md5(coalesce(?, ''))", [row.instructions || ''])
          .forUpdate()
          .first('id', 'life', 'status', 'property_id', 'scheduled_service_id')
        : null;
      const sameDecisionAndScope = existing
        && existing.life === row.life
        && existing.status === row.status
        && (existing.property_id ?? null) === (row.property_id ?? null)
        && (existing.scheduled_service_id ?? null) === (row.scheduled_service_id ?? null);
      if (!sameDecisionAndScope) {
        throw new Error('Both customers have conflicting access-code decisions or property/visit scopes — reconcile access codes before merging');
      }
      await trx('customer_access_codes').where({ id: row.id }).del();
      dropped += 1;
    }
  }
  return `moved ${moved}, dropped ${dropped} identical duplicate access-code row(s)`;
}

async function repointCustomerSignals(trx, _table, column, winnerId, loserId) {
  const rows = await trx('customer_signals').where(column, loserId).select('id');
  let moved = 0;
  let resolved = 0;
  for (const row of rows) {
    try {
      await trx.transaction(async (sp) => {
        await sp('customer_signals').where({ id: row.id }).update({ [column]: winnerId });
      });
      moved += 1;
    } catch (e) {
      if (!(e && e.code === '23505')) throw e;
      await trx('customer_signals').where({ id: row.id }).update({
        [column]: winnerId,
        resolved: true,
        resolved_at: trx.fn.now(),
        resolved_by: 'admin_manual',
        updated_at: trx.fn.now(),
      });
      resolved += 1;
    }
  }
  return `moved ${moved}, resolved ${resolved} duplicate unresolved signal(s) in place`;
}

async function assertNoActiveEmailSpellingRetry(trx, winnerId, loserId) {
  let exists = null;
  try {
    exists = await trx('information_schema.tables')
      .where({ table_schema: 'public', table_name: 'call_email_spelling_retries' })
      .first('table_name');
  } catch {
    return;
  }
  if (!exists || exists.table_name !== 'call_email_spelling_retries') return;
  const cutoff = new Date(Date.now() - 72 * 3600 * 1000);
  const active = await trx('call_email_spelling_retries')
    .whereIn('customer_id', [winnerId, loserId])
    .where({ status: 'resending' })
    .where('created_at', '>', cutoff)
    .first('id');
  if (active) {
    throw new Error('An email spelling retry is currently resending for one of these records — wait for delivery to settle before merging');
  }
}

async function voidOpenEmailChangeRequestsBeforeSweep(trx, loserId, winnerId = null) {
  if (winnerId) await assertNoActiveEmailSpellingRetry(trx, winnerId, loserId);
  let exists = null;
  try {
    exists = await trx('information_schema.tables')
      .where({ table_schema: 'public', table_name: 'customer_email_change_requests' })
      .first('table_name');
  } catch {
    return;
  }
  if (!exists || exists.table_name !== 'customer_email_change_requests') return;
  await trx('customer_email_change_requests')
    .where({ customer_id: loserId })
    .whereNull('consumed_at')
    .update({ consumed_at: trx.fn.now(), updated_at: trx.fn.now() });
}

// Acquire move advisory locks and settle standalone Auto Pay setup links BEFORE
// the generic FK sweep runs: without this, a non-colliding merge transfers an
// issued standalone Auto Pay token onto the survivor (exposing firstName), or
// repoints a live move while applyMove is between steps.
async function runOptionalTableStep(trx, fn) {
  if (typeof trx.transaction === 'function') {
    await trx.transaction(async (sp) => fn(sp));
  } else {
    await fn(trx);
  }
}

async function prepareCustomerMovesAndCardRequestsBeforeSweep(trx, loserId) {
  // A second-contact request still waiting on the retired profile is closed (one open row per customer); decided ones move.
  await require('./customer-contact-requests').supersedeForCustomer(trx, loserId, 'merged into another account');
  try {
    await runOptionalTableStep(trx, async (conn) => {
      const liveMoves = await conn('customer_moves')
        .where({ customer_id: loserId })
        .whereIn('status', ['open', 'submitted'])
        .select('id');
      for (const mv of liveMoves) {
        const lockRes = await conn.raw('SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?::text)) AS locked', ['customer-move-apply', String(mv.id)]);
        if (lockRes?.rows?.[0]?.locked === false) {
          throw Object.assign(new Error('Duplicate customer move is currently being updated — retry merging in a moment'), {
            statusCode: 409,
            isOperational: true,
          });
        }
      }
    });
  } catch (e) {
    if (!(e && e.code === '42P01')) throw e;
  }
  try {
    await runOptionalTableStep(trx, async (conn) => {
      const cardReqs = await conn('appointment_card_requests')
        .where({ customer_id: loserId, kind: 'customer' })
        .forUpdate()
        .select('id', 'status');
      if (cardReqs.some((r) => r.status === 'completing')) {
        throw new Error('Archived customer has an in-flight standalone Auto Pay setup link — wait for it to finish before merging');
      }
      const pendingIds = cardReqs.filter((r) => r.status === 'pending').map((r) => r.id);
      if (pendingIds.length) {
        await conn('appointment_card_requests')
          .whereIn('id', pendingIds)
          .update({ status: 'expired', updated_at: trx.fn.now() });
      }
    });
  } catch (e) {
    if (!(e && e.code === '42P01')) throw e;
  }
}

async function reconcileMergedMoveFromProperty(trx, winnerId, repointed = null) {
  if (repointed && !repointed['customer_moves.customer_id']) return;
  let liveMove = null;
  try {
    await runOptionalTableStep(trx, async (conn) => {
      liveMove = await conn('customer_moves')
        .where({ customer_id: winnerId })
        .whereIn('status', ['open', 'submitted'])
        .whereNotNull('from_property_id')
        .first('id', 'from_property_id');
    });
  } catch (e) {
    if (e && e.code === '42P01') return;
    throw e;
  }
  if (!liveMove) return;
  const fromProp = await trx('customer_properties')
    .where({ id: liveMove.from_property_id })
    .first('id', 'active', 'address_key', 'address_line1', 'address_line2', 'city', 'zip');
  if (!fromProp || fromProp.active === true) return;
  const activeProps = await trx('customer_properties')
    .where({ customer_id: winnerId, active: true })
    .select('id', 'address_key', 'address_line1', 'address_line2', 'city', 'zip');
  const fanout = require('./customer-address-fanout');
  const matches = activeProps.filter((p) => (
    (fromProp.address_key && p.address_key && p.address_key === fromProp.address_key)
    || (!fromProp.address_key && !fanout.homesDiffer(fromProp, p))
  ));
  if (matches.length !== 1) {
    throw new Error('Cannot match the merged move\'s origin home to a unique active property on the surviving customer — reconcile the move before merging');
  }
  await trx('customer_moves')
    .where({ id: liveMove.id })
    .update({ from_property_id: matches[0].id, updated_at: trx.fn.now() });
}

const UNIQUE_COLLISION_HANDLERS = {
  customer_pin_suggestions: repointPinSuggestions,
  service_contact_notification_prefs: foldContactNotificationPrefs,
  notification_prefs: mergeSingletonPrefRow,
  property_preferences: mergeSingletonPrefRow,
  customer_properties: repointCustomerProperties,
  conversations: mergeConversationRows,
  // Derived / duplicate-safe per-customer rows: the winner's copy is
  // authoritative (regenerated by their own jobs, or an already-earned
  // badge); the loser's colliding copies drop instead of aborting the merge.
  // Deliberately NOT customer_turf_profiles — that is operator-authored data
  // and a collision there should abort for a human to reconcile.
  customer_mrr_snapshots: repointRowwiseDropCollisions,
  customer_ltv: repointRowwiseDropCollisions,
  customer_health_scores: repointRowwiseDropCollisions,
  customer_badges: repointRowwiseDropCollisions,
  badge_reward_queue: repointRowwiseDropCollisions,
  // UNIQUE(customer_id, tag): both duplicates carrying the same CRM tag is
  // identical content, not divergent data — move the tags the winner lacks,
  // drop the loser's copies of tags the winner already has.
  customer_tags: repointRowwiseDropCollisions,
  // UNIQUE(customer_id, dedupe_key): both duplicate profiles receiving the
  // same rule/date advisory is identical content (the same alert about the
  // same property) — keep the winner's ledger row, drop the loser's copy
  // (codex #3390: absent here, a shared alert aborted the whole merge).
  customer_alerts: repointRowwiseDropCollisions,
  // UNIQUE(customer_id, week_ending): both duplicate profiles holding a
  // Monday watering-plan snapshot for the same week — the DELIVERED
  // snapshot survives (sent_at, or a provider-accepted delivery record
  // naming its decision; ties keep the winner's); never abort the merge
  // (codex #3565 gh-r14/r15/r17).
  irrigation_week_plans: repointWeekPlansKeepAvailable,
  collections_flags: repointFlagsReleaseCollisions,
  customer_health_alerts: repointHealthAlertsDismissCollisions,
  // UNIQUE(customer_id): both duplicate profiles linked as "Same family" — the
  // winner's membership is kept, the loser's copy drops with audit trail and
  // singleton orphan cleanup so no 1-member ghost family blocks future links.
  multi_home_family_members: repointMultiHomeFamilyMembers,
  // Partial unique one open/submitted move per customer: close the loser's
  // colliding live move instead of aborting the merge with 23505.
  customer_moves: repointCustomerMoves,
  // UNIQUE(template_key, customer_id): both finished one email automation: one enrollment stays with the sends of both.
  automation_enrollments: AutomationMerge.repointAutomationEnrollments,
  // Partial unique redeemed promo code per (discount_id, customer): preserve
  // audit rows by detaching the duplicate nullable customer link on 23505.
  estimate_promo_codes: repointPromoCodesNullCollisions,
  invoice_promo_codes: repointPromoCodesNullCollisions,
  // Partial unique on push:open beacons per (customer_id, page, subject_id).
  customer_page_views: repointRowwiseDropCollisions,
  // Unique source/code entries captured on both duplicate profiles: drop only
  // when status, property_id, and scheduled_service_id match; refuse conflicts.
  customer_access_codes: repointCustomerAccessCodes,
  // Partial unique unresolved signal per (customer_id, signal_type): resolve
  // duplicate in place on 23505 so retention_outreach.trigger_signal_id stays intact.
  customer_signals: repointCustomerSignals,
  // Partial unique one open (pending|drafted) click follow-up per customer:
  // dismiss the colliding duplicate loser action so history survives.
  click_followup_actions: repointClickFollowupActions,
  // Partial unique one active review drip per customer: stop colliding active
  // loser sequence so review_requests history stays intact without double drips.
  review_sequences: repointReviewSequences,
  // Partial unique one pending/completing standalone Auto Pay setup link per
  // customer: expire duplicate pending link; abort if a completion is in flight.
  appointment_card_requests: repointAppointmentCardRequests,
  // UNIQUE(customer_id): both duplicate profiles holding an "About this home" note — typed staff text, never dropped:
  // the two are joined into the kept customer's one row (mergeHomeNotes).
  home_notes: mergeHomeNotes,
};

// Customer ids also hide behind polymorphic recipient columns the
// schema-driven sweep cannot recognize (no *customer_id name, no declared
// FK). Each (table, type column, id column) triple repoints only rows
// explicitly typed 'customer', so the winner keeps the loser's notification
// and email history. audit_log's actor_type/actor_id pair is deliberately
// NOT listed — an audit row records who actually acted, and the journal
// snapshot preserves that identity.
const POLYMORPHIC_CUSTOMER_POINTERS = [
  { table: 'notifications', typeColumn: 'recipient_type', idColumn: 'recipient_id' },
  { table: 'email_messages', typeColumn: 'recipient_type', idColumn: 'recipient_id' },
  // Pending data-hygiene proposals resolve their target through BOTH pairs
  // (apply reads resource_id AND scope_id) — left behind, they 404/stale or
  // act on the retired profile instead of following the merged account.
  { table: 'data_hygiene_proposals', typeColumn: 'scope_type', idColumn: 'scope_id' },
  { table: 'data_hygiene_proposals', typeColumn: 'resource_type', idColumn: 'resource_id' },
];

// The referral_promoters balance/counter columns executeMerge ADDS from the
// loser's enrollment onto the winner's when both are enrolled (the loser's
// row is then retired as a code alias). One list, shared by the executor
// and the effect reader below, so a preview can never disclose a different
// set than the fold moves.
const REFERRAL_FOLD_COUNTERS = ['referral_balance_cents', 'total_earned_cents',
  'total_paid_out_cents', 'total_clicks', 'total_referrals_sent', 'total_referrals_converted',
  'available_balance_cents', 'pending_earnings_cents'];

// The most-restrictive customer-level autopay/credit settings the winner
// INHERITS from the loser (applied by executeMerge under its locks; read by
// the IB merge preview so the approval card shows them). Pure: same inputs,
// same answer, on any row shape that carries the three columns.
//   autopay_enabled=false      — a retired row that turned autopay off keeps it off.
//                                The column DEFAULTS to false (20260815000001), so
//                                false alone is not a choice: `loserHadAutopay` false
//                                (hadAutopayHistory) says nobody ever set it, and the
//                                kept customer's own Auto Pay stays as it is
//   auto_apply_account_credit  — the account-credit auto-apply opt-in (owner
//                                ruling 2026-08-28) is consent the same way:
//                                the loser's ledger and cached balance move
//                                to the winner, so "don't apply my credit"
//                                must survive on the surviving row. It defaults to
//                                false too, but nothing records who set it, so false
//                                always wins (the credit is kept, never spent)
//   autopay_paused_until       — a longer, still-future pause wins (+ its reason)
function inheritedAutopayRestrictions(winner, loser, now = Date.now(), { loserHadAutopay = true } = {}) {
  const restrictions = {};
  if (loserHadAutopay && loser.autopay_enabled === false && winner.autopay_enabled !== false) {
    restrictions.autopay_enabled = false;
  }
  if (loser.auto_apply_account_credit === false && winner.auto_apply_account_credit === true) {
    restrictions.auto_apply_account_credit = false;
  }
  const pauseTs = (v) => (v ? new Date(v).getTime() : null);
  const loserPause = pauseTs(loser.autopay_paused_until);
  const winnerPause = pauseTs(winner.autopay_paused_until);
  if (loserPause && loserPause > now && (!winnerPause || loserPause > winnerPause)) {
    restrictions.autopay_paused_until = loser.autopay_paused_until;
    if (loser.autopay_pause_reason) restrictions.autopay_pause_reason = loser.autopay_pause_reason;
  }
  return restrictions;
}

// Whether anyone ever dealt with Auto Pay on this record: a saved card now or once, or an `autopay_` row in its log
// (every turn-off commits one with the state change). The log's other rows are written for customers who never enrolled
// too: the daily billing run's skips, a declined manual charge, a new billing day. Read BEFORE the sweep moves both to the winner. A failed read throws: the merge stops
// rather than guess about a charge setting.
async function hadAutopayHistory(database, customerId) {
  const card = await database('payment_methods').where({ customer_id: customerId }).first('id');
  return Boolean(card || await database('autopay_log').where({ customer_id: customerId }).whereRaw("(starts_with(event_type, 'autopay_') OR starts_with(event_type, 'payment_method_'))").first('id'));
}

// ---------------------------------------------------------------------------
// Winner backfill prediction (pure) — what executeMerge copies onto the
// surviving row from the retired one. ONE rule, used by the executor under
// its locks and by the IB merge preview (disclosed + pinned on the card), so
// a preview can never describe a different backfill than the merge applies.
// `derivedStripeCustomerId` is the executor's saved-card derivation (needs
// payment_methods reads); previews pass null and disclose that caveat.
// ---------------------------------------------------------------------------
function promoteWinnerAsPrimaryRule(winner, loser) {
  return Boolean(
    loser.is_primary_profile
    && loser.account_id
    && loser.account_id === winner.account_id
    && !winner.is_primary_profile,
  );
}

// Epoch ms of a Date or timestamp string, or null when empty / unparseable.
function timestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// An UNVERIFIED anonymous intake shell: a row an anonymous web visitor's own
// typed contact details created and nobody has worked since. The intake routes
// stamp it: pipeline_stage stays 'new_lead' (public-quote.js, lead-webhook.js,
// inspection-public.js all insert it), plus lead_source 'website_quote'
// (public quote) or 'lead_pipeline' (inspection lead), last_contact_type
// 'website_quote' / 'form_submission', or a form_id (lead webhook).
const UNVERIFIED_INTAKE_LEAD_SOURCES = new Set(['website_quote', 'lead_pipeline']);
const UNVERIFIED_INTAKE_CONTACT_TYPES = new Set(['website_quote', 'form_submission']);
function isUnverifiedIntakeShell(row) {
  if (!row || row.pipeline_stage !== 'new_lead') return false;
  return UNVERIFIED_INTAKE_LEAD_SOURCES.has(row.lead_source)
    || UNVERIFIED_INTAKE_CONTACT_TYPES.has(row.last_contact_type)
    || !isEmptyValue(row.form_id);
}

// The AUTOMATIC merge must not merge an untouched anonymous intake row whose
// typed email would fill or differ from the kept customer's email. Invoice and
// report mail go to customers.email, and the visitor typed it unverified. Left
// for the office: the pair stays on the Duplicates page for a manual merge.
// Returns the skip reason or null.
const UNVERIFIED_INTAKE_EMAIL_REASON = 'unverified_intake_email';
function unverifiedIntakeEmailSkip(winner, loser) {
  const sameEmail = String(winner.email || '').trim().toLowerCase()
    === String(loser.email || '').trim().toLowerCase();
  // Loser shell: its email would fill or differ from the kept customer's.
  if (isUnverifiedIntakeShell(loser) && !isEmptyValue(loser.email) && !sameEmail) return UNVERIFIED_INTAKE_EMAIL_REASON;
  // Winner shell (an older intake row kept over a newer real one): the
  // survivor would carry the visitor-typed email forward. Both directions
  // are left for the office.
  if (isUnverifiedIntakeShell(winner) && !isEmptyValue(winner.email) && !sameEmail) return UNVERIFIED_INTAKE_EMAIL_REASON;
  return null;
}

const {
  revertWouldLiftSlotRestrictions: checkRevertSlotRestrictions,
  carrySlotPreferenceArrays,
} = require('./customer-dedupe-slot-guards');
const revertWouldLiftSlotRestrictions = (args) => checkRevertSlotRestrictions({ ...args, phone10, mergeWrittenValueUnchanged });

function predictWinnerBackfills(winner, loser, { derivedStripeCustomerId = null } = {}) {
  const winnerPriorValues = {};
  const backfills = {};
  const addressStatus = addressCompat(winner, loser).status;
  const winnerHasStreet = !isEmptyValue(winner.address_line1);
  for (const field of BACKFILL_FIELDS) {
    // Once the winner has a street, its address columns are one premise tuple:
    // fill a missing component only when the canonical comparator proves the
    // loser belongs to that same premise. A different home may still move over
    // as a secondary property, but must never donate its unit/city/ZIP to the
    // winner's account-address mirror. A truly addressless winner still takes
    // the loser's whole tuple in the replacement block below.
    if (winnerHasStreet && ADDRESS_BACKFILL_FIELDS.has(field) && addressStatus !== 'match') continue;
    if (isEmptyValue(winner[field]) && !isEmptyValue(loser[field])) backfills[field] = loser[field];
  }
  // An address backfills as a TUPLE: a winner with no street but a stale
  // city/ZIP absorbing the loser's real service address must not mint a
  // mixed address (dispatch and report fallbacks read these columns
  // together). When the street comes from the loser, the whole tuple does.
  if (backfills.address_line1) {
    // The tuple REPLACES the winner's partial address wholesale — journal
    // any non-empty prior value being overwritten (e.g. the winner's
    // original ZIP) so the undo can put it back. Empty priors need no
    // record: the generic backfill-clear already vacates those to null.
    for (const field of ['address_line2', 'city', 'state', 'zip']) {
      if (!isEmptyValue(winner[field])) winnerPriorValues[field] = winner[field];
    }
    backfills.address_line2 = loser.address_line2 || null;
    backfills.city = loser.city || null;
    backfills.state = loser.state || null;
    backfills.zip = loser.zip || null;
  }
  // A loser-only Stripe profile must move with its payment methods: the
  // repointed payment_methods rows live on THAT Stripe customer, and a
  // later ensureStripeCustomer(winner) would mint a fresh profile and
  // strand every saved card. (Both-have-Stripe was refused above.)
  if (!winner.stripe_customer_id && (loser.stripe_customer_id || derivedStripeCustomerId)) {
    backfills.stripe_customer_id = loser.stripe_customer_id || derivedStripeCustomerId;
  }
  // A loser-only third-party payer default transfers the same way —
  // without it the merged account self-pays and bills the homeowner
  // instead of the AP payer. (Different-payers was refused above.)
  if (!winner.payer_id && loser.payer_id) {
    backfills.payer_id = loser.payer_id;
  }
  // A loser-only billing mode transfers the same way; per_application_fee
  // rides along when the winner has none (the completion biller reads it
  // with the mode).
  if (!winner.billing_mode && loser.billing_mode) {
    backfills.billing_mode = loser.billing_mode;
    if (isEmptyValue(winner.per_application_fee) && !isEmptyValue(loser.per_application_fee)) {
      backfills.per_application_fee = loser.per_application_fee;
    }
  }
  // A street-only winner absorbing a unit-bearing loser (same street key,
  // one-sided unit = a compatible match) must keep the unit — it is the
  // only piece of the service address that distinguishes the apartment.
  // The loser's line2 copies as-is; a unit embedded in the loser's line1
  // is re-extracted with case preserved.
  const winnerKey = normalizeStreetKey(winner.address_line1);
  const loserKey = normalizeStreetKey(loser.address_line1);
  const winnerHasUnit = Boolean((winnerKey && winnerKey.unit) || unitFromLine2(winner.address_line2));
  const loserUnitText = loser.address_line2
    || rawUnitText(loser.address_line1)
    || null;
  if (addressStatus === 'match'
    && !winnerHasUnit && winnerKey && loserKey && winnerKey.key === loserKey.key
    && ((loserKey && loserKey.unit) || unitFromLine2(loser.address_line2))
    && isEmptyValue(winner.address_line2) && loserUnitText) {
    backfills.address_line2 = loserUnitText;
  }
  if (promoteWinnerAsPrimaryRule(winner, loser)) {
    backfills.is_primary_profile = true;
  }
  // On-location service contacts route appointment/service-report comms
  // (customer-contact.js): copy slot-WISE, never field-wise — mixing one
  // slot's name with another's phone would invent a contact that doesn't
  // exist. A slot moves only when the winner's whole slot is empty.
  const CONTACT_SLOTS = [
    ['service_contact_name', 'service_contact_phone', 'service_contact_email', 'service_contact_role'],
    ['service_contact2_name', 'service_contact2_phone', 'service_contact2_email', 'service_contact2_role'],
    ['service_contact3_name', 'service_contact3_phone', 'service_contact3_email', 'service_contact3_role'],
  ];
  let movedContactSlot = false;
  let movedContactPhone = false;
  const movedPhoneKeys = new Set();
  const winnerHadAnyContact = CONTACT_SLOTS.some((slot) => slot.some((f) => !isEmptyValue(winner[f])));
  for (const slot of CONTACT_SLOTS) {
    const winnerSlotEmpty = slot.every((f) => isEmptyValue(winner[f]));
    if (!winnerSlotEmpty) continue;
    for (const f of slot) {
      if (!isEmptyValue(loser[f])) {
        backfills[f] = loser[f];
        movedContactSlot = true;
        // slot[1] is the phone column — only a moved TEXTING target can
        // invalidate the winner's SMS-consent stamp below.
        if (f === slot[1]) {
          movedContactPhone = true;
          movedPhoneKeys.add(String(loser[f]).replace(/\D/g, '').slice(-10));
        }
      }
    }
  }
  // The loser's OWN phone (same-address merges only — a phone-group pair
  // already shares the number): retiring the loser swaps its phone for a
  // sentinel, so without this the person who calls from that number next
  // would not find the surviving customer (the call pipeline matches the
  // primary phone and these three slots). It goes into the winner's first
  // slot still empty after the loser's own slots moved in. Consent is NOT
  // copied: the slot stamp describes other people, so the number is recorded
  // as an unconsented slot phone (held out of texting until its own YES,
  // #5467), and the loser's contact-consent stamp is never applied for it.
  // No free slot: nothing is written; phoneCarry says so for the merge result.
  const phoneCarry = { status: 'not_applicable', phone_key: null, slot: null };
  let carriedPhoneKey = null;
  const loserPhoneKey = phone10(loser.phone);
  if (loserPhoneKey && loserPhoneKey !== phone10(winner.phone)) {
    phoneCarry.phone_key = loserPhoneKey;
    // Only the columns the call pipeline MATCHES on count as "already
    // there" (primary phone + the three slots). secondary_phone is not
    // searched by findCustomerForCallContact, so a number held only there
    // still needs a slot or the person's next call would mint a duplicate.
    const winnerHolds = [...CONTACT_SLOTS.map((slot) => winner[slot[1]]),
      ...CONTACT_SLOTS.map((slot) => backfills[slot[1]])]
      .some((value) => phone10(value) === loserPhoneKey);
    if (winnerHolds) {
      phoneCarry.status = 'already_on_winner';
    } else {
      const freeIdx = CONTACT_SLOTS.findIndex((slot) => slot.every((f) => isEmptyValue(winner[f]) && isEmptyValue(backfills[f])));
      if (freeIdx === -1) {
        phoneCarry.status = 'no_free_slot';
      } else {
        const [nameCol, phoneCol, , roleCol] = CONTACT_SLOTS[freeIdx];
        const loserName = [loser.first_name, loser.last_name].filter((v) => !isEmptyValue(v)).join(' ');
        if (loserName) backfills[nameCol] = loserName;
        backfills[phoneCol] = loser.phone;
        backfills[roleCol] = 'family_member';
        carriedPhoneKey = loserPhoneKey;
        phoneCarry.status = 'carried';
        phoneCarry.slot = freeIdx + 1;
      }
    }
  }
  // Consent artifact travels WITH the contacts it describes (#2948) — but
  // ONLY when the resulting contact list is exactly the loser's (winner
  // had no contacts at all and no stamp). If the winner already held any
  // contact — including one whose stamp an admin edit cleared — carrying
  // the loser's stamp would re-authorize texting people it never
  // described; leave it cleared and require re-attestation instead.
  if (movedContactSlot
    && !winnerHadAnyContact
    && isEmptyValue(winner.service_contacts_consent_at)
    && !isEmptyValue(loser.service_contacts_consent_at)) {
    backfills.service_contacts_consent_at = loser.service_contacts_consent_at;
    backfills.service_contacts_consent_source = loser.service_contacts_consent_source;
    backfills.service_contacts_consent_text_version = loser.service_contacts_consent_text_version;
  } else if (movedContactPhone && winnerHadAnyContact
    && !isEmptyValue(winner.service_contacts_consent_at)) {
    // Mixed list: the winner's stamp described only the winner's own
    // contacts; loser slots just joined the row, so the stamp no longer
    // describes the stored list — clear it and require re-attestation.
    backfills.service_contacts_consent_at = null;
    backfills.service_contacts_consent_source = null;
    backfills.service_contacts_consent_text_version = null;
    // winner_backfills records the APPLIED value (null) — journal the
    // winner's PRIOR stamps separately so an undo can restore them once
    // the appended loser contacts are gone (the stamp describes the
    // winner's own list again). Pre-upgrade journals lack this key and
    // keep today's behavior (stamp stays cleared; re-attest by hand).
    winnerPriorValues.service_contacts_consent_at = winner.service_contacts_consent_at;
    winnerPriorValues.service_contacts_consent_source = winner.service_contacts_consent_source ?? null;
    winnerPriorValues.service_contacts_consent_text_version = winner.service_contacts_consent_text_version ?? null;
  }
  // Per-phone consent boundary (#5467, service_preferences): a loser contact
  // phone the call pipeline held out of texting until its own YES
  // (unconsented_slot_phone_keys), or one the loser's cleared stamp covered
  // (consent_covered_phone_keys), keeps that standing on the winner when the
  // phone ends up in the winner's slots. The winner's prior blob is journaled
  // so an undo restores it.
  const prefsObj = (row) => {
    const raw = row.service_preferences;
    if (raw && typeof raw === 'object') return raw;
    try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
  };
  const loserPrefs = prefsObj(loser);
  const winnerPrefs = prefsObj(winner);
  // Every phone in the winner's FINAL slot set (its own slots plus the ones
  // moving in): a held loser phone the winner already carries keeps its hold
  // too (the loser's recipient_optin row is repointed to the winner).
  const ten = (v) => String(v || '').replace(/\D/g, '').slice(-10);
  const finalSlotKeys = new Set([
    ...CONTACT_SLOTS.map((slot) => ten(winner[slot[1]])).filter(Boolean),
    ...movedPhoneKeys,
  ]);
  const carried = carrySlotPreferenceArrays(loserPrefs, winnerPrefs, finalSlotKeys, winner, backfills);
  if (carriedPhoneKey) {
    carried.unconsented_slot_phone_keys = [...new Set([
      ...(carried.unconsented_slot_phone_keys || (Array.isArray(winnerPrefs.unconsented_slot_phone_keys) ? winnerPrefs.unconsented_slot_phone_keys : [])),
      carriedPhoneKey,
    ])];
  }
  // When this merge CLEARED the winner's own stamp (a mixed list), the
  // winner's existing slot phones were covered by it (grandfathered, often no
  // recipient_optin row): record them as covered, as an ordinary unconsented
  // add does, so a later YES can restore the account stamp.
  if (Object.prototype.hasOwnProperty.call(backfills, 'service_contacts_consent_at') && backfills.service_contacts_consent_at === null) {
    const winnerOwn = CONTACT_SLOTS.map((slot) => ten(winner[slot[1]])).filter(Boolean);
    carried.consent_covered_phone_keys = [...new Set([
      ...(carried.consent_covered_phone_keys || (Array.isArray(winnerPrefs.consent_covered_phone_keys) ? winnerPrefs.consent_covered_phone_keys : [])),
      ...winnerOwn,
    ])];
  }
  if (Object.keys(carried).length) {
    backfills.service_preferences = { ...winnerPrefs, ...carried };
    if (!isEmptyValue(winner.service_preferences)) winnerPriorValues.service_preferences = winner.service_preferences;
  }
  // Acceptance-terms stamp (GATE_ESTIMATE_ACCEPTANCE_TERMS): the loser's
  // estimate_acceptances rows repoint to the winner below, so the winner's
  // customer-level "latest version accepted on any estimate" must absorb a
  // newer (or only) loser version. Versions are 'vYYYY-MM' — string order is
  // chronological. The winner's prior value is journaled for the undo.
  if (!isEmptyValue(loser.accepted_terms_version)
    && (isEmptyValue(winner.accepted_terms_version)
      || String(loser.accepted_terms_version) > String(winner.accepted_terms_version))) {
    if (!isEmptyValue(winner.accepted_terms_version)) winnerPriorValues.accepted_terms_version = winner.accepted_terms_version;
    backfills.accepted_terms_version = loser.accepted_terms_version;
  }
  // Rented termite stations are physical equipment in the ground: whichever
  // customer record survives, Waves still owns them. When no station rows
  // were ever pinned this flag is the ONLY evidence — cancellation-processor
  // `rentedTermiteStationState` falls back to it and otherwise reports
  // `no_rented_stations`, so the retrieval task is never raised and the
  // stations are abandoned (codex #4348 r15 P1). It is not a BACKFILL_FIELDS
  // candidate because `false` is not an empty value, so the generic rule
  // would never copy it and retiring the loser cleared it silently. OR
  // semantics, and deliberately fail-safe in that direction: a retrieval task
  // raised for stations already collected is one an admin closes, whereas the
  // miss leaves Waves equipment on a former customer's property. The same
  // flag decides `owned_by` for stations mapped later (termite-stations.js).
  if (loser.termite_stations_rented === true && winner.termite_stations_rented !== true) {
    backfills.termite_stations_rented = true;
    // The column is NOT NULL (migration 20260726000003). Every backfill
    // without a journaled prior is VACATED TO NULL by revertMerge, which
    // would throw and roll back the entire undo — so the winner's own
    // pre-merge `false` is recorded explicitly here (pre-push audit P1 on
    // the r15 fix). The restore pass keeps a literal `false`; only null and
    // undefined priors are skipped.
    winnerPriorValues.termite_stations_rented = false;
  }
  // Portal activity stamp: the loser's customer_page_views
  // rows repoint to the winner, so the winner's customers.last_seen_at must
  // absorb a newer (or only) loser value — GREATEST(winner, loser). It is not a
  // BACKFILL_FIELDS candidate: a non-empty older winner value would never be
  // replaced by the generic fill-if-empty rule. The winner's own prior value is
  // journaled (when it had one) so the undo restores it; a null prior vacates
  // to null through the generic clear. Never runs a backwards step: an equal
  // or older loser value leaves the winner untouched.
  const loserSeenMs = timestampMs(loser.last_seen_at);
  if (loserSeenMs !== null) {
    const winnerSeenMs = timestampMs(winner.last_seen_at);
    if (winnerSeenMs === null || loserSeenMs > winnerSeenMs) {
      if (winnerSeenMs !== null) winnerPriorValues.last_seen_at = winner.last_seen_at;
      backfills.last_seen_at = loser.last_seen_at;
    }
  }
  return { backfills, winnerPriorValues, phoneCarry };
}

// Saved cards live on a specific STRIPE customer: charge paths attach
// PaymentIntents to ensureStripeCustomer(winner), so a moved method
// attached elsewhere would strand and autopay/card-on-file charges fail.
// When neither customer row names a Stripe profile but the saved cards on
// either side agree on one, the merge adopts it (derivedStripeCustomerId);
// cards on a profile other than the survivor's are a conflict the merge
// refuses. ONE reader, used by the executor under its locks and by the IB
// preview (disclosed + pinned), so the card shows the profile the winner
// will actually adopt. `from` says whose cards identified it — journaled so
// an undo knows where the id belongs.
/**
 * Pure, deterministic row-level merge refusals — the checks executeMerge
 * throws on before it reads a single child row. Exported so the IB preview
 * runs the SAME rule and refuses the proposal (an actionable "resolve X
 * first") instead of handing the operator a confirmation card that can
 * never succeed. Returns { code, message } or null.
 *
 * - inactive winner: retiring an active customer into an inactive winner
 *   would hide them from every live-customer surface.
 * - two Stripe profiles / two third-party payers / two billing modes: a
 *   human billing decision, never picked by a merge. (A loser-only value
 *   transfers with the winner backfills — invoice precedence is
 *   scheduled_service.payer_id ?? customers.payer_id, and the monthly cron
 *   treats a NULL mode as legacy monthly membership, so dropping the only
 *   marker would flip billing.)
 * - same per_application mode, different fees: completion billing reads the
 *   surviving row's fee for visits without an explicit price, so the
 *   loser's moved visits would invoice at the wrong accepted amount.
 */
function rowLevelMergeConflict(winner, loser) {
  if (winner.active === false) {
    return { code: 'winner_inactive', message: 'winner is inactive — reactivate it first or keep the other row' };
  }
  if (winner.stripe_customer_id && loser.stripe_customer_id
    && winner.stripe_customer_id !== loser.stripe_customer_id) {
    return { code: 'stripe_profile_conflict', message: 'both customers have Stripe profiles — resolve in Stripe first' };
  }
  if (winner.payer_id && loser.payer_id && winner.payer_id !== loser.payer_id) {
    return { code: 'payer_conflict', message: 'customers have different third-party payers — resolve billing first' };
  }
  if (winner.billing_mode && loser.billing_mode && winner.billing_mode !== loser.billing_mode) {
    return { code: 'billing_mode_conflict', message: 'customers have different billing modes — reconcile billing first' };
  }
  if (winner.billing_mode === 'per_application' && loser.billing_mode === 'per_application') {
    const wFee = Number(winner.per_application_fee);
    const lFee = Number(loser.per_application_fee);
    if (Number.isFinite(wFee) && Number.isFinite(lFee) && wFee !== lFee) {
      return { code: 'per_application_fee_conflict', message: 'customers have different per-application fees — reconcile billing first' };
    }
  }
  return null;
}

/**
 * The DB-dependent deterministic refusals — the same class as
 * rowLevelMergeConflict, but each needs a query, so they live in one
 * async rule the executor throws on and the IB preview runs before it
 * builds a card (codex #4348 r7 P2: an operator was still able to approve
 * a legacy/special billing-mode pair, a loser belonging to a multi-property
 * account with other live members, or an addressed winner whose only primary
 * property is inactive, and watch the executor refuse it). `database` is any
 * knex handle — the preview reads unlocked, executeMerge re-reads under its
 * row locks. Returns { code, message } or null.
 */
async function dbLevelMergeConflict(database, winner, loser) {
  const [winnerPrefs, loserPrefs] = await Promise.all([winner, loser].map((row) => (
    database('notification_prefs').where({ customer_id: row.id }).first()
  )));
  try {
    mergedBillingChannelUpdates(winnerPrefs, loserPrefs);
  } catch (err) {
    if (err.mergeConflictCode === 'billing_delivery_channels_conflict') {
      return { code: err.mergeConflictCode, message: err.message };
    }
    throw err;
  }
  const automationConflict = await AutomationMerge.automationMergeConflict(database, winner.id, loser.id);
  if (automationConflict) return automationConflict;
  // An incompatible winner address must be anchored before the property sweep.
  // ensurePrimaryProperty deliberately preserves an existing inactive primary,
  // so this state can never satisfy the executor's active-primary invariant.
  // Refuse it in the shared preflight so previews never offer an approval that
  // the locked write will deterministically reject.
  if (!isEmptyValue(winner.address_line1) && addressCompat(winner, loser).status !== 'match') {
    const primary = await database('customer_properties')
      .where({ customer_id: winner.id, is_primary: true })
      .first('id', 'active');
    if (primary?.active === false) {
      return {
        code: 'inactive_primary_property_conflict',
        message: 'surviving customer has an inactive primary property — reactivate it or reconcile saved properties before merging',
      };
    }
  }
  // Legacy NULL is a real cadence too — the monthly cron treats NULL as
  // monthly membership, and completion billing reads the SURVIVOR's mode.
  // Mixing a special-mode side with a legacy side is only safe when the
  // side whose cadence would flip has no billing artifacts to flip: a
  // null-mode winner adopting the loser's special mode flips its own
  // history; a special-mode winner absorbs the loser's legacy visits into
  // special billing.
  const winnerMode = winner.billing_mode || null;
  const loserMode = loser.billing_mode || null;
  if ((winnerMode === null) !== (loserMode === null)) {
    const flippingSideId = winnerMode === null ? winner.id : loser.id;
    for (const table of ['scheduled_services', 'invoices']) {
       
      const row = await database(table).where({ customer_id: flippingSideId }).first('id');
      if (row) {
        return {
          code: 'billing_mode_history_conflict',
          message: 'merging legacy and special billing modes with live billing history — reconcile billing first',
        };
      }
    }
  }
  // Multi-property account groups: retiring a loser whose account still
  // has OTHER live member profiles would strand them — the portal's
  // property switcher lists rows by the login's account_id, so the
  // siblings become invisible after the merge. Reconcile accounts first.
  if (loser.account_id && loser.account_id !== winner.account_id) {
    const sibling = await database('customers')
      .where({ account_id: loser.account_id, active: true })
      .whereNull('deleted_at')
      .whereNotIn('id', [loser.id, winner.id])
      .first('id');
    if (sibling) {
      return {
        code: 'multi_property_account_conflict',
        message: 'the duplicate belongs to a multi-property account with other live members — reconcile accounts first',
      };
    }
  }
  // ADMIN-BUG-R15: the generic FK sweep has no per-table business check, so
  // it used to repoint the loser's live recurring parent (and its future
  // children) onto the winner wholesale even when the winner already has a
  // live series of the same family AT THE SAME PROPERTY — the winner ends up
  // with two live "Monthly Pest Control"-style series that both dispatch and
  // (on per-visit billing) both bill. Refuse here, under the same rule the
  // booking path already applies (findActiveRecurringSeries + a 409 unless
  // the operator explicitly chooses a surviving series) — shared with the
  // IB preview via this same function, so an operator never sees a
  // confirmation card for a merge the executor would refuse anyway.
  //
  // Run unconditionally — NOT gated on the customers' account-level
  // addresses matching. Different (or missing) primary addresses do not
  // prove different service properties: a multi-property winner can already
  // have a series at the loser's saved secondary property (this is exactly
  // what /link-as-property merges), and duplicateSeriesMergeConflict itself
  // decides same-property by each colliding series' OWN resolved location
  // (property_id, else stamped service_address_*, else that row's owning
  // customer's primary address as fallback) — never the account-level
  // compat status.
  const seriesConflict = await duplicateSeriesMergeConflict(database, winner, loser);
  if (seriesConflict) {
    return {
      code: 'duplicate_series_conflict',
      message: `both customers have a live recurring series of the same family (${seriesConflict.family}) at the same property — cancel or reassign one series before merging, or the merge would leave two live series`,
    };
  }
  return null;
}

// The effective address for a findActiveRecurringSeries match, resolved as
// ONE whole record from exactly one source — never mixing fields from two
// sources (e.g. a stamped line1 with the OWNER's line2 would silently
// inherit the owner's home apartment number onto an unrelated, unitless
// secondary property): (1) the match's OWN property_id's row in
// customer_properties, when resolvable — two DIFFERENT customers can each
// own a customer_properties row for the SAME real-world address under
// different UUIDs, so property_id equality/inequality alone proves nothing
// across customers; resolving to the row's own address is what actually
// decides sameness; (2) else the match's own stamped service_address_*
// fields, taken together; (3) else the OWNING customer's primary address,
// taken together (legacy/unstamped rows implicitly serve the customer's
// home — the same fallback the schedule board's day view applies via
// COALESCE(scheduled_services.service_address_line1, customers.address_line1)).
function seriesEffectiveAddress(match, ownerCustomer, propertiesById) {
  const resolvedProperty = match.property_id ? propertiesById.get(String(match.property_id)) : null;
  if (resolvedProperty) return resolvedProperty;
  if (match.service_address_line1) {
    return {
      address_line1: match.service_address_line1,
      address_line2: match.service_address_line2,
      city: match.service_address_city,
      zip: match.service_address_zip,
    };
  }
  return {
    address_line1: ownerCustomer.address_line1,
    address_line2: ownerCustomer.address_line2,
    city: ownerCustomer.city,
    zip: ownerCustomer.zip,
  };
}

// Do two findActiveRecurringSeries matches (one per side) serve the SAME
// property? Reuses addressCompat (the SAME street/unit/ZIP/city compatibility
// rule the account-level pre-filter above and the auto-merge address gate
// already apply) over each side's resolved address (see
// seriesEffectiveAddress) — NOT a composite string key: an exact-key compare
// would read a missing optional field (no ZIP stamped on one side, say) as a
// mismatch, when addressCompat's own rule is to compare an optional
// component (unit, ZIP, city) ONLY when BOTH sides provide it, and still
// reject a genuine mismatch (different ZIPs, different units) when they do.
// There is no separate property_id fast path, because a bare id compare
// cannot tell "two different customers' own rows for the same address"
// (should match) apart from "two different addresses" (should not);
// resolving property_id to its row's address (seriesEffectiveAddress) folds
// both correctly into the one comparison.
function seriesSameProperty(matchA, ownerA, matchB, ownerB, propertiesById) {
  const addressA = seriesEffectiveAddress(matchA, ownerA, propertiesById);
  const addressB = seriesEffectiveAddress(matchB, ownerB, propertiesById);
  return ADDRESS_COMPATIBLE.has(addressCompat(addressA, addressB).status);
}

// A genuinely ACTIVE (not lapsed) recurring series of the same identity AT
// THE SAME PROPERTY on both the winner and the loser — the shape a plain
// merge must never produce. Liveness AND identity both reuse
// findActiveRecurringSeries (recurring-appointment-seeder.js) — the SAME
// "ongoing OR an upcoming/rescheduled/in-progress occurrence" rule and the
// SAME service_id-OR-family-label matching the booking-duplicate guard
// applies — rather than a parallel predicate: a fixed-length series that
// already ran its course (no outstanding children, recurring_ongoing=false)
// is lapsed, not a live duplicate, and a catalog rename that changed a
// series' service_type text but kept its service_id must still be caught
// (passing BOTH serviceId and serviceType lets findActiveRecurringSeries'
// id-match path carry a renamed label). Property comparison is by each
// match's OWN resolved location (see seriesSameProperty), not the
// customers' account-level addresses.
// findActiveRecurringSeries' own candidate set excludes every CANCELLED
// parent — but a this_only cancellation of a recurring PARENT stamps
// status='cancelled' while the family it anchors stays live in one of two
// shapes: an ongoing series keeps recurring_ongoing=true by design
// (admin-dispatch.js's single-occurrence cancel: "Single-occurrence cancels
// (scope 'this_only') never enter [the recurring_ongoing clear] branch and
// leave the flag intact"), and a FIXED-LENGTH series (recurring_ongoing=
// false) keeps its outstanding children on the books. Both are invisible
// to the canonical lookup. This returns the UNION of the canonical matches
// and those cancelled-parent shapes — decided by cancelledParentStillLive,
// which mirrors the seeder's own liveness rule (ongoing flag OR an
// outstanding child, same statuses and date bound) — matched on the same
// service-id-or-family rule (duplicateGuardFamilyKey), deduplicated by id.
// Always a union, never a fallback: a winner with a normal series at
// property A and a cancelled-but-live anchor at property B must still
// collide with a loser series at B. And ONLY those shapes: a lapsed
// parent (flag off, nothing outstanding) is a historical series the
// canonical lookup already judged lapsed and must not resurrect as a merge
// conflict. recurringServiceAddress (booking/visit-financial-stamps.js)
// mirrors findActiveRecurringSeries' own address normalization onto the
// extra rows, so seriesSameProperty compares like shapes either way.
async function cancelledParentStillLive(database, row, columns) {
  if (row.recurring_ongoing === true) return true;
  const { etDateString } = require('../utils/datetime-et');
  // Tracker-aware, via the lifecycle guard's shared clause (GitHub Codex
  // #4684 r8 P1): track_state can lead a best-effort status sync in both
  // directions, so a status-only probe missed a tracker-live child and
  // blocked on a tracker-finished one.
  const { whereVisitRowLive } = require('./customer-lifecycle-guard');
  const today = etDateString();
  const upcoming = await database('scheduled_services')
    .where({ recurring_parent_id: row.id, is_recurring: true })
    .where(function liveChild() { whereVisitRowLive(this, today, { trackState: !!columns?.track_state }); })
    .first('id');
  return !!upcoming;
}

// Never plan evidence, cancelled or not: one-time bookings and callbacks
// (the same two exclusions cancellation-resolution/facts.js's
// rowIsCancellationFamilyEvidence starts with).
function parentRowIsPlanShaped(row, isOneTimeBookingSource) {
  if (isOneTimeBookingSource(row.source)) return false;
  if (row.is_callback === true || row.is_callback === 1 || row.is_callback === '1' || row.is_callback === 'true') return false;
  return true;
}

async function liveFamilyMatches(database, customerId, serviceId, serviceType) {
  const { findActiveRecurringSeries, duplicateGuardFamilyKey, scheduledServiceColumns } = require('./recurring-appointment-seeder');
  // Same schema guard the canonical lookup applies before it reads any
  // recurring column: without is_recurring/recurring_parent_id/
  // recurring_ongoing there is no series to find (and no supplemental
  // cancelled-parent probe to run).
  const columns = await scheduledServiceColumns(database);
  if (!columns || !columns.is_recurring || !columns.recurring_parent_id || !columns.recurring_ongoing) return [];
  const active = await findActiveRecurringSeries(database, { customerId, serviceId, serviceType });
  const { isOneTimeBookingSource } = require('./self-booking-plan-sync');
  const { recurringServiceAddress } = require('./booking/visit-financial-stamps');
  // The canonical lookup neither selects nor filters is_callback/source
  // (its own callers never seed callbacks as recurring parents, but a
  // recurring-shaped callback or one-time booking can exist), so its rows
  // get the same plan-shape filter the cancelled-parent additions and the
  // loser identities already pass through (GitHub Codex #4684 r6 P2).
  let matches = Array.isArray(active) ? [...active] : [];
  if (matches.length) {
    const shapeRows = await database('scheduled_services')
      .whereIn('id', matches.map((m) => m.id))
      .select('id', 'is_callback', 'source');
    const shapeById = new Map((Array.isArray(shapeRows) ? shapeRows : []).map((r) => [String(r.id), r]));
    matches = matches.filter((m) => parentRowIsPlanShaped(shapeById.get(String(m.id)) || m, isOneTimeBookingSource));
  }
  const rows = await database('scheduled_services')
    .where({ customer_id: customerId, is_recurring: true, status: 'cancelled' })
    .whereNull('recurring_parent_id')
    .select('*');
  const targetKey = serviceType ? duplicateGuardFamilyKey(serviceType) : null;
  const seen = new Set(matches.map((m) => String(m.id)));
  for (const row of (Array.isArray(rows) ? rows : [])) {
    if (seen.has(String(row.id))) continue;
    if (!parentRowIsPlanShaped(row, isOneTimeBookingSource)) continue;
    const idMatch = serviceId != null && row.service_id != null && String(row.service_id) === String(serviceId);
    const keyMatch = targetKey != null && row.service_type && duplicateGuardFamilyKey(row.service_type) === targetKey;
    if (!idMatch && !keyMatch) continue;
     
    if (!(await cancelledParentStillLive(database, row, columns))) continue;
    seen.add(String(row.id));
    matches.push({ ...row, ...recurringServiceAddress(row) });
  }
  return matches;
}

async function resolveUnstampedMatchProperties(database, matches) {
  const { sourceEstimateForScope } = require('./recurring-appointment-seeder');
  const { parseEstimateAddress } = require('./estimate-property-linkage');
  for (const match of matches) {
    if (match.property_id || match.service_address_line1 || !match.source_estimate_id) continue;
    try {
      const src = await sourceEstimateForScope(database, match.source_estimate_id);
      if (!src) continue;
      if (src.property_id) { match.property_id = src.property_id; continue; }
      // Legacy shape (GitHub Codex #4684 r5 P1): an accepted estimate with
      // a secondary service address but no property link. The seeder's
      // scoped duplicate check recovers this from src.address through the
      // SAME parser (parseEstimateAddress → normalizedEstimateStreet), so
      // the parsed components are stamped onto the match as its service
      // address and seriesEffectiveAddress compares them like any stamped
      // row — the primary-home fallback only remains for an estimate with
      // no usable address at all.
      const parts = src.address ? parseEstimateAddress(src.address) : null;
      if (parts?.address_line1) {
        match.service_address_line1 = parts.address_line1;
        match.service_address_line2 = parts.address_line2 || null;
        match.service_address_city = parts.city || null;
        match.service_address_zip = parts.zip || null;
      }
    } catch { /* keep the primary-address fallback */ }
  }
}

async function duplicateSeriesMergeConflict(database, winner, loser) {
  const { isOneTimeBookingSource } = require('./self-booking-plan-sync');
  // IDENTITY collection only (which service_id/service_type families the
  // loser has ever anchored) — liveness is decided per identity by
  // liveFamilyMatches below, so this is deliberately permissive: fetched
  // WITHOUT a status filter (a cancelled parent's family can still be live
  // — see cancelledParentStillLive), dropping only one-time bookings and
  // callbacks, which are never plan evidence.
  const loserParentRowsRaw = await database('scheduled_services')
    .where({ customer_id: loser.id, is_recurring: true })
    .whereNull('recurring_parent_id')
    .select('*');
  const loserParentRows = (Array.isArray(loserParentRowsRaw) ? loserParentRowsRaw : [])
    .filter((row) => parentRowIsPlanShaped(row, isOneTimeBookingSource));
  if (!loserParentRows.length) return null;
  // Distinct (service_id, service_type) identities — usually one per
  // family, but a loser can carry more than one parent whose service_type
  // TEXT collides while service_id differs, or vice versa after a catalog
  // rename; each identity gets its own liveness/collision check.
  const seen = new Set();
  const identities = [];
  for (const row of loserParentRows) {
    const identityKey = `${row.service_id || ''}::${row.service_type || ''}`;
    if (seen.has(identityKey)) continue;
    seen.add(identityKey);
    identities.push({ serviceId: row.service_id || null, serviceType: row.service_type || null });
  }
  for (const { serviceId, serviceType } of identities) {
    if (serviceId == null && !serviceType) continue;
    const [loserActive, winnerActive] = await Promise.all([
      liveFamilyMatches(database, loser.id, serviceId, serviceType),
      liveFamilyMatches(database, winner.id, serviceId, serviceType),
    ]);
    if (!Array.isArray(loserActive) || !loserActive.length || !Array.isArray(winnerActive) || !winnerActive.length) continue;
    // An UNSTAMPED parent (no property_id, no service_address_*) can still
    // serve its creating estimate's SECONDARY property — the seeder's own
    // scoped duplicate check recovers that from source_estimate_id
    // (sourceEstimateForScope) before it ever falls back to the customer's
    // primary street, and so does this: without it two customers with
    // different homes whose unstamped series both serve the same secondary
    // property read as different premises and merge without a conflict.
    // Only the estimate's authoritative property_id is adopted (a bare
    // free-text estimate address has no unit/ZIP structure addressCompat
    // can compare); rows that resolve to nothing keep the primary fallback.
    await resolveUnstampedMatchProperties(database, [...loserActive, ...winnerActive]);
    const propertyIds = [...new Set(
      [...loserActive, ...winnerActive].map((m) => m.property_id).filter(Boolean).map(String),
    )];
    let propertiesById = new Map();
    if (propertyIds.length) {
      const propertyRows = await database('customer_properties')
        .whereIn('id', propertyIds)
        .select('id', 'address_line1', 'address_line2', 'city', 'zip');
      propertiesById = new Map((propertyRows || []).map((row) => [String(row.id), row]));
    }
    const samePropertyCollision = loserActive.some(
      (lm) => winnerActive.some((wm) => seriesSameProperty(lm, loser, wm, winner, propertiesById)),
    );
    if (samePropertyCollision) {
      return { family: serviceType || `service ${serviceId}` };
    }
  }
  return null;
}

/**
 * Which side's SINGLE-INVOICE checkout sessions a merge invalidates
 * (pay-combined stampedSessionOutcome `invalidatedSingleInvoice`).
 *
 * - loser: always. Its PaymentIntents carry metadata.waves_customer_id for
 *   the record this merge retires, so a later save-card success would
 *   mirror consent/autopay onto the archived customer.
 * - winner: only when the merge transfers the loser's third-party payer
 *   onto a blank-payer winner — the same condition the in-flight defer
 *   below uses. An open self-pay checkout would otherwise let the
 *   homeowner pay a debt that now belongs to the AP payer.
 *
 * Pure, so the preview and the executor decide identically.
 */
function singleInvoiceSessionsInvalidatedByMerge(winner, loser) {
  return { winner: !winner.payer_id && !!loser.payer_id, loser: true };
}

/**
 * The loser notes a merge APPENDS onto the winner. Operator context (CRM +
 * technician notes) must survive the retire, so the append is real — and
 * technician_notes drives technician-facing instructions, which is why the
 * confirmation card has to state it (codex #4348 r7 P2). ONE pure rule for
 * the executor's write and the disclosure, so the fingerprint moves when
 * either side's notes are edited during the pending window. Returns
 * { crm_notes?, technician_notes? } holding the FULL text that will be
 * written.
 */
function predictNoteAppends(winner, loser) {
  const appends = {};
  for (const col of ['crm_notes', 'technician_notes']) {
    const loserVal = String(loser[col] || '').trim();
    if (!loserVal) continue;
    const winnerVal = String(winner[col] || '').trim();
    if (winnerVal.includes(loserVal)) continue;
    appends[col] = winnerVal
      ? `${winnerVal}\n\n[From merged duplicate ${String(loser.id).slice(0, 8)}]: ${loserVal}`
      : loserVal;
  }
  return appends;
}

/**
 * The saved cards a merge DEMOTES: when the winner already has a default
 * card, every loser card arriving with is_default or autopay_enabled is
 * cleared (autopay picks .first() among default+autopay rows, and two
 * defaults after the repoint would charge an arbitrary card). ONE reader
 * for the executor's demotion write and the IB card's disclosure, so the
 * card names the exact payment-method ids and before/after flags and the
 * effects fingerprint (recomputed under the executor's locks) changes when
 * those flags do — a same-count flag flip during the pending window can
 * no longer slip past the pin. Returns
 * { winner_has_default, cards: [{ id, is_default, autopay_enabled }] } —
 * cards ordered by id so the disclosure is stable.
 */
async function predictSavedCardDemotions(database, winnerId, loserId) {
  const winnerDefault = await database('payment_methods')
    .where({ customer_id: winnerId, is_default: true })
    .first('id');
  if (!winnerDefault) return { winner_has_default: false, cards: [] };
  const cards = await database('payment_methods')
    .where({ customer_id: loserId })
    .where((q) => q.where({ is_default: true }).orWhere({ autopay_enabled: true }))
    .orderBy('id')
    .select('id', 'is_default', 'autopay_enabled');
  return {
    winner_has_default: true,
    cards: cards.map((c) => ({ id: c.id, is_default: c.is_default === true, autopay_enabled: c.autopay_enabled === true })),
  };
}

async function deriveSavedCardStripeCustomer(database, winner, loser) {
  const pmStripeIdsFor = async (customerId) => [...new Set((await database('payment_methods')
    .where({ customer_id: customerId })
    .whereNotNull('stripe_customer_id')
    .select('stripe_customer_id')).map((r) => r.stripe_customer_id))];
  const loserPmStripeIds = await pmStripeIdsFor(loser.id);
  const winnerPmStripeIds = await pmStripeIdsFor(winner.id);
  const allPmStripeIds = [...new Set([...winnerPmStripeIds, ...loserPmStripeIds])];
  const effectiveWinnerStripe = winner.stripe_customer_id || loser.stripe_customer_id || null;
  const foreignPmStripe = allPmStripeIds.filter((id) => id !== effectiveWinnerStripe);
  if (!foreignPmStripe.length) return { derivedStripeCustomerId: null, stripeDerivedFrom: null, conflict: false };
  if (!effectiveWinnerStripe && allPmStripeIds.length === 1) {
    const derivedStripeCustomerId = allPmStripeIds[0];
    const winnerHasIt = winnerPmStripeIds.includes(derivedStripeCustomerId);
    const loserHasIt = loserPmStripeIds.includes(derivedStripeCustomerId);
    return { derivedStripeCustomerId, stripeDerivedFrom: winnerHasIt && loserHasIt ? 'both' : (winnerHasIt ? 'winner' : 'loser'), conflict: false };
  }
  return { derivedStripeCustomerId: null, stripeDerivedFrom: null, conflict: true };
}

let fkColumnsCache = null;
async function customerFkColumns(database) {
  if (fkColumnsCache) return fkColumnsCache;
  // Union of (a) DECLARED foreign keys referencing customers(id) — catches
  // FK columns with any name — and (b) every `customer_id` or
  // `*_customer_id` column on a base table, because many customer-owned
  // tables in this repo store the pointer WITHOUT a declared FK
  // (payment_plans, customer_discounts, leads) or under a soft-pointer name
  // (geofence_events.matched_customer_id, route_decisions.created_customer_id,
  // outbox_messages.related_customer_id) and their history would otherwise
  // stay attached to the retired row after a merge.
  const result = await database.raw(`
    SELECT DISTINCT table_name, column_name FROM (
      SELECT tc.table_name, kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name
      JOIN information_schema.constraint_column_usage ccu ON tc.constraint_name = ccu.constraint_name
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public'
        AND ccu.table_name = 'customers' AND ccu.column_name = 'id'
      UNION
      SELECT c.table_name, c.column_name
      FROM information_schema.columns c
      JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.column_name ~ '(^|_)customer_id$' AND c.table_name <> 'customers'
    ) refs
    ORDER BY table_name, column_name`);
  fkColumnsCache = result.rows.filter((r) => !REPOINT_EXCLUDED_TABLES.has(r.table_name));
  return fkColumnsCache;
}

// Contact/identity fields copied onto the winner ONLY where the winner's value
// is empty. Deliberately excludes money/tier fields (waveguard_tier,
// monthly_rate) and property measurements — those are business decisions, not
// contact data.
// contact_role (owner / property_manager / tenant) is a contact fact, not a
// business decision: a loser-only role survives the merge; a winner that
// already carries an explicit role keeps it (NULL reads as owner, so a
// loser's 'owner' never has anything to fill).
const BACKFILL_FIELDS = [
  'first_name', 'last_name', 'email', 'address_line1', 'address_line2',
  'city', 'state', 'zip', 'lead_source', 'lead_source_detail', 'preferred_language',
  'contact_role',
];
const ADDRESS_BACKFILL_FIELDS = new Set(['address_line1', 'address_line2', 'city', 'state', 'zip']);

function isEmptyValue(v) {
  return v === null || v === undefined || String(v).trim() === ''
    || normName(v) === '';
}

// Serializes the merge against the 'recurring-series-create' advisory locks
// the three series creators (estimate-converter, booking.js self-book,
// admin POST /admin/schedule) take via checkActiveSeriesLocked/
// acquireSeriesCreateLocks before they insert a new parent (GitHub Codex
// round-4 P1 #4684). Without this, a creator for the winner's identity can
// pass its own duplicate-series guard while the loser still owns the
// matching series, and insert a second live series right after the merge
// moves the loser's series onto the winner — landing two live parents in
// the same family.
//
// Called by executeMerge AFTER its `customers` row lock (pre-push audit on
// 4c3ff61175, P1) — NOT before it. Every one of the three creators takes
// its OWN customer row lock FIRST and only waits on this advisory lock
// SECOND (admin-schedule.js ~7186/7202, booking.js ~2933, both commented
// "customer → series-advisory order"), so this merge has to match that
// same order: row lock, then advisory lock. Taking the advisory lock
// before the row lock (the original round-4 shape) is a classic ABBA — a
// concurrent creator holding the customer row while this merge held the
// series lock would deadlock, and checkActiveSeriesLocked is fail-open on
// a guard error, so the deadlocked creator's OWN duplicate-series check
// would silently pass and it would seed anyway, defeating the very lock
// meant to stop it. Being called after the row lock also means the
// identity read below runs under that lock: no new parent for either
// customer can commit between the read and the acquisition.
//
// Both customer ids are keyed for EVERY identity either party anchors,
// not just their own: the winner must be locked for every family the
// loser carries, because that is exactly the family the merge is about to
// move onto the winner, and a creator racing the winner's OWN identity
// needs to be blocked too. Any status is read (not just active/live) —
// a cancelled parent's family can still be "live" via cancelledParentStillLive
// (see liveFamilyMatches), so a creator's guard can still match it; the lock
// namespace is about serializing WHICH creators may run, not about deciding
// liveness.
//
// Locks are collected as a deduped, sorted union — the same discipline
// acquireSeriesCreateLocks uses for its own multi-unit pre-pass — so any
// two callers taking a set of these keys in the same total order can never
// hold-and-wait on each other.
async function lockSeriesCreateForMerge(trx, winnerId, loserId) {
  const { seriesCreateLockKeys } = require('./recurring-appointment-seeder');
  const parentRowsRaw = await trx('scheduled_services')
    .whereIn('customer_id', [winnerId, loserId])
    .where({ is_recurring: true })
    .whereNull('recurring_parent_id')
    .select('customer_id', 'service_id', 'service_type');
  const parentRows = Array.isArray(parentRowsRaw) ? parentRowsRaw : [];
  const seenIdentity = new Set();
  const identities = [];
  for (const row of parentRows) {
    const identityKey = `${row.service_id || ''}::${row.service_type || ''}`;
    if (seenIdentity.has(identityKey)) continue;
    seenIdentity.add(identityKey);
    identities.push({ serviceId: row.service_id || null, serviceType: row.service_type || null });
  }
  const keys = [...new Set(
    identities.flatMap(({ serviceId, serviceType }) => {
      if (serviceId == null && !serviceType) return [];
      return [winnerId, loserId].flatMap(
        (customerId) => seriesCreateLockKeys({ customerId, serviceId, serviceType }),
      );
    }),
  )].sort();
  for (const lockKey of keys) {
    await trx.raw(
      'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
      ['recurring-series-create', lockKey],
    );
  }
  return keys;
}

// Same-name merges only: serialize the COMPLETE name group before the
// eligibility re-check accepts a winner (Codex #5858 round 2). LOCK ORDER, for
// every same-name merge: (1) the transaction-scoped advisory lock on the
// canonical name key (hashtext of 'customer-duplicate-name-group:<key>', the
// same hashing as acquirePairAdjudicationLock), then (2) the customer rows of
// the WHOLE name group in ONE id-ordered FOR UPDATE statement (winner and loser
// included), then, further down executeMerge, the series / payment-method locks
// and (3) the pair adjudication lock, then the eligibility re-check on the
// locked rows. The name lock comes first because it is taken by same-name
// merges only: two of them in one group serialize on it before touching any
// row, and the ordered row statement keeps same-name merges from deadlocking
// each other. The pair lock stays AFTER the row locks, exactly where every
// other merge and the dismissal sweeps already have it. A merge of another
// kind (which locks just its two rows) can in theory meet this statement in
// the opposite row order; Postgres then aborts one of them as a deadlock, it
// never hangs.
//
// What this does and does not cover: it blocks renames, deletes and
// deactivations of any group member for the life of the merge, and makes a
// second same-name merge in the group wait and then re-decide on fresh state.
// It does NOT stop a brand-new same-name customer being inserted, or activity
// rows (visits, invoices) landing on a third member, while the merge runs; no
// customer-creation or activity writer takes this lock. The consequence is only
// that the page lists the remaining pair on its next load, and every merge is
// journaled and can be undone.
//
// The unlocked read at the top only derives the key; the key is re-derived from
// the LOCKED rows, and a pair that was renamed while the locks were being
// taken refuses instead of running on a group it did not lock.
async function lockSameNameGroupRows(trx, winnerId, loserId) {
  const stale = () => {
    const err = new Error('executeMerge: the pair is no longer mergeable (not_in_queue) — review a fresh proposal');
    err.previewChanged = true;
    return err;
  };
  const seed = await trx('customers').whereIn('id', [winnerId, loserId]).select('id', 'first_name', 'last_name');
  const seedWinner = seed.find((r) => r.id === winnerId);
  const seedLoser = seed.find((r) => r.id === loserId);
  if (!seedWinner || !seedLoser) return [];
  const key = sameNameKey(seedWinner);
  if (!key || key !== sameNameKey(seedLoser)) throw stale();
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`customer-duplicate-name-group:${key}`]);
  // The SQL read is a superset; only TRUE members (exact JS key, live by the
  // kind's own rule) are locked, plus the pair itself so a pair that stopped
  // being live is still read and refused by the re-check under its own lock.
  const candidates = await sameNameGroupSql(whereSameNameLive(trx('customers as c')), sameNamePart(seedWinner.first_name), sameNamePart(seedWinner.last_name))
    .select('c.id', 'c.first_name', 'c.last_name');
  const members = candidates.filter((r) => sameNameKey(r) === key);
  const ids = [...new Set([winnerId, loserId, ...members.map((r) => r.id)])].sort();
  const rows = await trx('customers').whereIn('id', ids).orderBy('id').forUpdate().select('*', trx.raw('updated_at::text AS version'));
  const lockedWinner = rows.find((r) => r.id === winnerId);
  const lockedLoser = rows.find((r) => r.id === loserId);
  if (lockedWinner && lockedLoser && (sameNameKey(lockedWinner) !== key || sameNameKey(lockedLoser) !== key)) throw stale();
  return rows;
}

/**
 * Merge `loserId` into `winnerId`. Everything runs in one transaction; any
 * conflict aborts the whole merge (the pair stays in the review queue).
 *
 * mode 'auto'   — re-verifies the full green-tier guard inside the txn.
 * mode 'manual' — allows repointing billing history, but still refuses when
 *                 BOTH rows carry a Stripe customer (that must be resolved in
 *                 Stripe first — two payment profiles cannot be repointed).
 */
async function executeMerge({ winnerId, loserId, performedBy, performedById = null, mode = 'manual', evidence = {}, expectedVersions = null, expectedEffectsFingerprint = null, requireQueueEligibility = false, allowAddressConflict = false, pairKind = 'phone' }) {
  if (!winnerId || !loserId || winnerId === loserId) {
    throw new Error('executeMerge: winnerId and loserId must be distinct');
  }
  // Same-address pairs (no shared phone) are review-only and manual-only:
  // never the auto sweep, and never without the locked queue re-check below
  // (which is what proves the pair is still a live same-address candidate).
  if (pairKind === SAME_ADDRESS_KIND && (mode === 'auto' || !requireQueueEligibility)) {
    throw new Error('executeMerge: a same-address pair is review-only — it needs a manual merge with the queue re-check');
  }
  // Same for a same-name pair (no shared phone, usually no shared address).
  if (pairKind === SAME_NAME_KIND && (mode === 'auto' || !requireQueueEligibility)) {
    throw new Error('executeMerge: a same-name pair is review-only — it needs a manual merge with the queue re-check');
  }
  // Locked winner snapshot + lock-held timestamp, hoisted for the
  // post-commit contact audit event.
  let winnerBeforeMerge = null;
  let mergeLockedAt = null;
  // Customer-level overdue reminders (customer-dunning/merge.js): every OPEN
  // schedule on either side is read BEFORE the transaction (its row version
  // and the current step's delivery evidence, a ledger read that must not run
  // under the merge's locks) and anything a release would refuse aborts the
  // merge here, for both customers, before anything moved. The releases
  // themselves run INSIDE the transaction below, so a merge that refuses later
  // rolls them back too. The next run promotes the merged customer as one.
  const DunningMerge = require('./customer-dunning/merge');
  const dunningNow = new Date();
  const dunningPrepared = await DunningMerge.prepareMergeRelease([winnerId, loserId], { now: dunningNow });
  let dunningEpisodeRenumbers = [];
  let dunningReleased = [];
  const result = await db.transaction(async (trx) => {
    // FIRST, before every other lock: both customers' dunning keys
    // (EXCLUSIVE, sorted) — every engine path takes that key first in a
    // fresh transaction, so waiting on it here holds nothing. Under them a
    // schedule that opened since the read above refuses the merge. Nothing is
    // written yet: the releases run below, after the merge's own locks.
    const dunningPlan = await DunningMerge.lockInMergeTransaction(trx, { winnerId, loserId, prepared: dunningPrepared });
    // The collections case lock for BOTH parties, before anything moves
    // (PR C / codex gh-r7): the repoint below rewrites collection_cases FKs
    // while the dial surfaces promote/rotate under this same customer lock —
    // without it, either ordering can land an approved case beside the
    // winner's live one (two pipelines) or beside a held dispute. Two locks,
    // deterministic order (sorted ids) to avoid lock inversion.
    for (const custId of [winnerId, loserId].map(String).sort()) {
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['collections_case', custId],
      );
    }
    // The property-preferences advisory lock for BOTH parties, before the FK
    // sweep or the singleton pref merge touches either customer's
    // property_preferences row (codex #3565 gh-r37): a portal irrigation
    // autosave takes this advisory lock first and then updates the row —
    // if the merge updated the row first and only took the lock later (the
    // sprinkler-settings move stamp), the two waited on each other in a
    // deadlock. Same sorted-id order as the case locks.
    for (const custId of [winnerId, loserId].map(String).sort()) {
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['property-preferences', custId],
      );
    }
    // The invoice-issued-closeout gate lock, BEFORE the customer row lock
    // (GitHub r7 P2 #4127): that closeout takes the invoice row lock FIRST
    // and the customer row lock LAST (required there to match the
    // void/reversal paths' invoice → customer order), while this merge
    // takes the customer row lock FIRST and its FK sweep below repoints
    // that same invoice's customer_id — two different row-lock orders on
    // the same two rows, an ABBA hazard no single order can fix. The
    // closeout takes this identical lock (same namespace, the visit's
    // customer id) before it touches the invoice row, so whichever
    // transaction gets here first runs to completion before the other
    // takes any row lock.
    for (const custId of [winnerId, loserId].map(String).sort()) {
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['invoice-issued-closeout', custId],
      );
    }
    // Combined-session locks BEFORE any customer row locks, UNCONDITIONALLY
    // (codex #3427 r16/r18 P1): the payer-activation release helper later
    // waits on pay.combined.customer, and a payer-presence peek here is a
    // stale read — a payer edit committing between the peek and the row
    // locks would leave the merge releasing sessions while holding rows
    // /setup's separate-connection payer resolution reads, an inversion
    // PostgreSQL can't see. Two advisory locks per merge is cheap;
    // sorted ids for deterministic order.
    await require('./pay-combined').lockCombinedCustomers(trx, [winnerId, loserId].map(String).sort());
    // Same-family advisory lock BEFORE customer row locks (same order as
    // multi-home-family.js#linkInTransaction / unlinkInTransaction), serializing
    // family membership changes against merge repoint/collision cleanup.
    await require('./multi-home-family').lockFamilyChanges(trx);
    // A collection call mid-flight defers the merge (codex gh-r10): the
    // dial claim also takes these case locks, so this check is
    // authoritative — a 'dialing' case means a live call is using policy
    // and phone snapshots evaluated pre-merge, and repointing under it
    // would strand its callbacks and ledger writes. Merges are retryable;
    // dialing windows last minutes.
    let dialingCase = null;
    try {
      dialingCase = await trx('collection_cases')
        .whereIn('customer_id', [winnerId, loserId])
        .where({ current_state: 'dialing' })
        .first('id');
    } catch { dialingCase = null; } // pre-collections envs: no table, no defer
    if (dialingCase) {
      throw new Error('executeMerge: deferred — a collection call is in flight for one of these customers; retry after it completes');
    }
    // updated_at::text rides with the lock: the full-precision version an
    // approved snapshot (expectedVersions) is validated against below.
    // A same-name pair locks its WHOLE name group first (see
    // lockSameNameGroupRows for the order and its limits); every other kind
    // locks just the two rows, exactly as before.
    const locked = pairKind === SAME_NAME_KIND
      ? await lockSameNameGroupRows(trx, winnerId, loserId)
      : await trx('customers').whereIn('id', [winnerId, loserId]).forUpdate().select('*', trx.raw('updated_at::text AS version'));
    const winner = locked.find((r) => r.id === winnerId);
    const loser = locked.find((r) => r.id === loserId);
    winnerBeforeMerge = winner;
    mergeLockedAt = new Date();
    if (!winner || !loser) throw new Error('executeMerge: customer not found');
    if (winner.deleted_at || loser.deleted_at) throw new Error('executeMerge: refusing to merge a deleted customer');
    // Serialize profile transfers with any in-flight Stripe email sync (after
    // customers FOR UPDATE — row lock first, advisory lock second, sorted by id).
    await require('./stripe-email-sync').lockStripeEmailSync(trx, [winnerId, loserId]);
    // The recurring-series-create advisory locks, AFTER the customer row
    // lock above (pre-push audit on 4c3ff61175, P1): the three series
    // creators (admin-schedule.js, booking.js, estimate-converter) all take
    // their OWN customer row lock FIRST and only wait on this advisory lock
    // SECOND — taking it in the opposite order here (advisory lock first,
    // row lock second) is a classic ABBA: a concurrent creator holding the
    // customer row while this merge held the series lock would deadlock,
    // and checkActiveSeriesLocked's guard is fail-open on a guard error, so
    // the deadlocked creator's OWN duplicate check would silently pass and
    // it would seed anyway — the exact race this lock exists to close.
    // Reading the identities to lock (both parties' recurring parents) HERE,
    // under the row lock just taken, also closes the read/acquire gap: no
    // NEW parent for either customer can commit between the identity read
    // and the lock acquisition, because both customers are already locked.
    // See lockSeriesCreateForMerge for the merge-vs-creator race this
    // closes (a creator for the winner's identity could otherwise pass its
    // own guard while the loser still owned the matching series, then
    // insert right after this merge moved the loser's series onto the
    // winner).
    await lockSeriesCreateForMerge(trx, winnerId, loserId);
    // Both sides' saved cards, locked for the life of this transaction
    // (pre-push audit P1). payment_methods is read three times here — the
    // Stripe-profile derivation inside the fingerprint recheck, the same
    // derivation again for the actual backfill, and the demotion set — and
    // an unlocked row could change between them, so the profile the card
    // disclosed and the profile the winner adopts could disagree. Locked in
    // one id-ordered statement, like the promoter rows.
    await trx('payment_methods').whereIn('customer_id', [winnerId, loserId]).orderBy('id').forUpdate().select('id');
    // An approved snapshot (the Intelligence Bar's confirmation card) is
    // validated HERE, under the row locks, not in a caller-side preflight:
    // updated_at::text is the same full-precision version the card pinned,
    // so any change to either customer between approval and this lock
    // refuses the merge with previewChanged for a fresh card.
    if (expectedVersions) {
      const drifted = ['winner', 'loser'].filter((side) => expectedVersions[side] != null
        && (side === 'winner' ? winner : loser).version !== expectedVersions[side]);
      if (drifted.length) {
        const err = new Error(`executeMerge: the ${drifted.join(' and ')} customer changed since this merge was approved — review a fresh proposal`);
        err.previewChanged = true;
        throw err;
      }
    }
    // Confirmed-card merges (the Intelligence Bar): the final duplicate-queue
    // eligibility decision runs INSIDE this transaction, after the row locks
    // and under the pair's adjudication lock — the same lock the dismissal
    // writers take — so a "not a duplicate" verdict or a queue regrouping
    // landing between the card and this point refuses the merge instead of
    // racing past it.
    // `allowAddressConflict` is the ONE admitted exception, mirrored from the
    // admin route's own gate: /link-as-property exists precisely to merge an
    // address_conflict pair (the loser's street survives as a property row),
    // so that caller passes it through and this locked re-check honours it;
    // every other refusal code still refuses (pre-push Claude P1: without
    // this the route let the pair in and the executor refused it 100%).
    if (requireQueueEligibility) {
      await acquirePairAdjudicationLock(trx, winnerId, loserId);
      // Codex round 1 P1: an 'auto' merge must re-check the undo-merge
      // suppression under this SAME lock a concurrent revertMerge takes —
      // without it, a sweep candidate snapshotted just before an operator's
      // undo would still read 'eligible' here and re-merge the pair the
      // undo just restored. A manual merge (mode !== 'auto') never respects
      // it — that path exists precisely so a human can re-merge a pair from
      // the still-reviewable queue after an undo.
      // The auto sweep's recheck is PAIR-SCOPED (Codex round 3 P2): it reads
      // this pair's dismissal row and re-derives the tier from the two rows
      // already locked above plus the loser's own blocker probes — never a
      // full findDuplicateGroups rebuild (every active customer + every
      // blocker table for every duplicate member) per candidate while the
      // row locks are held.
      const eligibility = mode === 'auto'
        ? await lockedPairAutoEligibility(trx, winner, loser)
        : await duplicatePairEligibility(winnerId, loserId, trx, { kind: pairKind });
      if (!eligibility.eligible && !(allowAddressConflict && eligibility.code === 'address_conflict')) {
        const err = new Error(`executeMerge: the pair is no longer mergeable (${eligibility.code}) — review a fresh proposal`);
        err.previewChanged = true;
        throw err;
      }
    }
    // The approved card's effect fingerprint (describeMergeEffects over the
    // rows at card time) recomputed HERE over the locked rows: a child row
    // added or removed, a balance, a backfill, a fold that differs from what
    // the operator saw refuses with previewChanged, nothing committed.
    let approvedEffects = null;
    if (expectedEffectsFingerprint) {
      const effects = await describeMergeEffects(trx, winner, loser);
      approvedEffects = effects.financial_effects;
      if (effects.fingerprint !== expectedEffectsFingerprint) {
        const err = new Error('executeMerge: the rows that would move changed since this merge was approved — review a fresh proposal');
        err.previewChanged = true;
        throw err;
      }
    }
    // Deterministic row-level refusals (inactive winner, two Stripe
    // profiles, two payers, two billing modes / fees) — ONE rule, shared
    // with the IB preview so an operator never receives a confirmation
    // card for a merge this executor would unconditionally refuse.
    const rowConflict = rowLevelMergeConflict(winner, loser);
    if (rowConflict) throw new Error(`executeMerge: ${rowConflict.message}`);
    // Saved cards live on a specific STRIPE customer: charge paths attach
    // PaymentIntents to ensureStripeCustomer(winner), so a moved method
    // attached elsewhere would strand and autopay/card-on-file charges fail.
    // Validate before the sweep moves them; when neither customer row names
    // a Stripe profile but the saved cards agree on one, derive it (same
    // spirit as the loser-only-profile transfer below).
    const { derivedStripeCustomerId, stripeDerivedFrom, conflict: savedCardConflict } = await deriveSavedCardStripeCustomer(trx, winner, loser);
    if (savedCardConflict) {
      throw new Error("executeMerge: saved cards belong to a different Stripe profile than the surviving customer's — resolve in Stripe first");
    }
    const loserHadAutopay = await hadAutopayHistory(trx, loserId);
    // (Payer / billing-mode / per-application-fee refusals: rowLevelMergeConflict above.)
    // Deterministic refusals that need a query (legacy/special billing
    // modes with live billing history, a loser whose multi-property account
    // still has other live members) — ONE rule, re-read here under the row
    // locks and run unlocked by the IB preview so the operator never
    // approves a card this executor would refuse.
    const dbConflict = await dbLevelMergeConflict(trx, winner, loser);
    if (dbConflict) {
      const err = new Error(`executeMerge: ${dbConflict.message}`);
      err.mergeConflictCode = dbConflict.code;
      throw err;
    }
    // Same-account primary handoff (shared notification/channel prefs
    // resolve via (account_id, is_primary_profile=true)) is decided by
    // promoteWinnerAsPrimaryRule inside predictWinnerBackfills below.
    // The queue was computed OUTSIDE this transaction — re-verify under the
    // row lock that the pair still shares a phone (intake flows and admin
    // edits can change either side between detection and the merge click).
    const winnerPhone = phone10(winner.phone);
    if (pairKind === SAME_ADDRESS_KIND || pairKind === SAME_NAME_KIND) {
      // The locked queue re-check above re-derived the pair from these same
      // rows: same premise, still no shared phone. A phone that has become
      // shared since belongs to the phone queue — refuse here too.
      // Only a pair the PHONE queue lists (both rows qualify) is refused here;
      // a shared-phone pair with a not-active row is this queue's own.
      if (winnerPhone && winnerPhone === phone10(loser.phone) && qualifiesForPhoneQueue(winner) && qualifiesForPhoneQueue(loser)) {
        throw new Error('executeMerge: rows now share a phone — refresh the queue');
      }
    } else if (!winnerPhone || winnerPhone !== phone10(loser.phone)) {
      throw new Error('executeMerge: rows no longer share a phone — refresh the queue');
    }
    // The route's red-tier check also ran outside this transaction. Re-apply
    // the detection red rule on the LOCKED rows in every mode: an edit that
    // lands between the queue recheck and this lock must not merge a pair
    // that now reads as two different people (different last names at a
    // positively different address).
    const addr = addressCompat(winner, loser);
    // A same-name pair is judged by the same-name key's own normalization (the
    // eligibility re-check above already did); every other kind is unchanged.
    const [nameW, nameL] = pairKind === SAME_NAME_KIND
      ? [canonicalNameRow(winner), canonicalNameRow(loser)]
      : [winner, loser];
    const lastNamesDiffer = normName(nameW.last_name) && normName(nameL.last_name)
      && normName(nameW.last_name) !== normName(nameL.last_name);
    if (lastNamesDiffer && ADDRESS_CONFLICTS.has(addr.status)) {
      throw new Error('executeMerge: pair now reads as two different people — refresh the queue');
    }
    if (mode === 'auto') {
      const blockers = await loserAutoBlockers(trx, loser);
      if (blockers.length) throw new Error(`executeMerge(auto): loser is not a shell (${blockers.join(', ')})`);
      const emailSkip = unverifiedIntakeEmailSkip(winner, loser);
      if (emailSkip) {
        const err = new Error(`executeMerge(auto): ${emailSkip}`);
        err.skipReason = emailSkip;
        throw err;
      }
      if (!namesCompatible(winner, loser)) throw new Error('executeMerge(auto): names conflict');
      if (!ADDRESS_COMPATIBLE.has(addr.status)) throw new Error(`executeMerge(auto): address ${addr.status}`);
    }

    // Anchor the survivor's own account address before customer_properties is
    // swept. Otherwise an addressed winner with no property row inherits the
    // loser's primary flag, making the loser's service address the surviving
    // account primary. Same-premises rows keep the established inheritance
    // path: their missing components may enrich the winner below, and creating
    // a pre-enrichment primary here would leave that mirror stale. Run the
    // canonical lazy creator on this transaction, under the customer locks
    // above. A legacy winner can already have this exact account address saved
    // as an active secondary; promote that row first so the address-key unique
    // does not reject a duplicate insert and its identity/metadata survive.
    // Then require an ACTIVE primary: a 23505 from an unrelated property unique
    // or an inactive legacy primary must not be mistaken for success.
    if (!isEmptyValue(winner.address_line1) && addr.status !== 'match') {
      const { addressKey, ensurePrimaryProperty } = require('./customer-properties');
      const winnerProperties = await trx('customer_properties')
        .where({ customer_id: winnerId, active: true })
        .select('id', 'is_primary', 'address_line1', 'address_line2', 'city', 'zip');
      let winnerPrimary = winnerProperties.find((row) => row.is_primary === true) || null;
      if (!winnerPrimary) {
        const winnerAddressKey = addressKey(winner);
        const savedAccountRow = winnerProperties.find((row) => addressKey(row) === winnerAddressKey);
        if (savedAccountRow) {
          await trx('customer_properties').where({ id: savedAccountRow.id })
            .update({ is_primary: true, updated_at: trx.fn.now() });
        }
        await ensurePrimaryProperty(winner, { conn: trx });
        winnerPrimary = await trx('customer_properties')
          .where({ customer_id: winnerId, is_primary: true, active: true })
          .first('id');
      }
      if (!winnerPrimary) {
        throw new Error('executeMerge: could not preserve the surviving customer account address as its primary property');
      }
    }

    // Customer-level overdue reminders, released ON THIS TRANSACTION after
    // every prerequisite lock and refusal above and before the first repoint:
    // the member invoice rows are locked (id order) before any member
    // sequence, the engine's order, so an invoice edit (invoice row, then its
    // sequence) cannot deadlock with this merge. Each open schedule closes
    // against the version read before the transaction (a write since refuses
    // the merge), and the loser's episodes are renumbered above the winner's
    // so the FK sweep's repoint keeps UNIQUE (customer_id, episode) — Codex
    // #5503 r2 P1. A refusal anywhere later rolls these releases back too.
    const dunning = await DunningMerge.releaseInMergeTransaction(trx, dunningPlan, { now: dunningNow });
    dunningEpisodeRenumbers = dunning.renumbers;
    dunningReleased = dunning.released;

    const repointed = {};
    // Row-precise record of every PLAIN repoint for the journal's
    // repointed_ids column — what the revert endpoint replays. Values are
    // arrays of moved row ids, or { count } when ids could not be captured
    // (no plain `id` PK, over REPOINT_ID_CAP, or a mid-merge insert made the
    // list unreliable). Collision-handled tables (prefs folds, dropped
    // derived rows, conversation merges) are deliberately NOT recorded —
    // those moves are not plain repoints and are not auto-revertible, so the
    // journal lists WHICH handlers ran (collision_handlers) and the revert
    // endpoint refuses any merge where one did.
    const repointedIds = {};
    // Do the two records describe DIFFERENT homes? One premise test (the address fan-out's), decided once,
    // before the sweep: the preferences fill (new-sod record) and the move stamp below both read it. Only two
    // REAL addresses are evidence of different homes: an addressless shell inherits the loser's address in the
    // backfill below.
    const mergeFanout = require('./customer-address-fanout');
    const mergeDifferentHomes = !!(mergeFanout.addressMatchKey(winner?.address_line1)
      && mergeFanout.addressMatchKey(loser?.address_line1) && mergeFanout.homesDiffer(winner, loser));
    // Does the loser's new-sod record describe the home the winner has AFTER the merge? Only on positive
    // evidence: both records carry the same real address, or the winner is an addressless shell that
    // inherits the loser's real address in the backfill below. An addressless loser, or two shells, is
    // unknown: the record is not copied and not carried (a hold for another property is worse than none).
    const winnerAddressed = !!mergeFanout.addressMatchKey(winner?.address_line1);
    const loserAddressed = !!mergeFanout.addressMatchKey(loser?.address_line1);
    const sodFollowsMerge = loserAddressed && (!winnerAddressed || !mergeFanout.homesDiffer(winner, loser));
    // The sprinkler timer's premise (timerPremiseOf): the kept customer's own timer stays only while the merge leaves
    // their home unchanged (a backfilled unit or a first address is a move for it, as for an address edit). The
    // loser's timer never comes over: settleMovedPrefTimer clears it on a row that moves whole, a fold drops it.
    const timerPremise = timerPremiseOf(winner, loser);
    // Both customers' timers, with their owners, before the sweep folds two preference rows (journaled below).
    const foldedPrefTimers = await snapshotFoldedPrefTimers(trx, winnerId, loserId);
    // The loser's moved preferences row whose new-sod record the merge cleared ({ row_id, before }), for the undo.
    let movedPrefNewSod = null;
    const collisionHandlers = [];
    // email_messages ids whose irrigation weekly trigger identity was
    // rewritten loser→winner (row ids, or { count } over the cap — the undo
    // refuses count-only, like any other non-restorable record).
    let irrigationTriggerIds = [];

    // BEFORE the sweep: an unstamped visit renders its address via
    // COALESCE(scheduled_services.service_address_line1, customers.
    // address_line1) on the schedule board — after the repoint that fallback
    // becomes the WINNER's address and can dispatch a tech to the wrong
    // property. Stamp the loser's unstamped visits with the loser's own
    // address while it is still theirs. (Auto mode never gets here with
    // visits — scheduled_services is a shell blocker.)
    if (loser.address_line1) {
      const stamped = await trx('scheduled_services')
        .where({ customer_id: loserId })
        .whereNull('service_address_line1')
        .update({
          service_address_line1: loser.address_line1,
          service_address_line2: loser.address_line2 || null,
          service_address_city: loser.city || null,
          service_address_state: loser.state || null,
          service_address_zip: loser.zip || null,
        });
      if (stamped) repointed['scheduled_services.service_address_stamp'] = stamped;
    }
    // BEFORE the sweep: if the winner already has a default card, the
    // loser's cards must arrive DEMOTED — autopay picks .first() among
    // is_default+autopay_enabled rows, and two defaults after the repoint
    // would charge an arbitrary card. (Reachable when both rows share a
    // Stripe profile or the loser's stripe_customer_id is stale/null.)
    // The demotion set is the shared reader's (predictSavedCardDemotions),
    // the same rule the IB card disclosed and the fingerprint pinned.
    const savedCardDemotions = await predictSavedCardDemotions(trx, winnerId, loserId);
    // Capture each loser card's ORIGINAL default/autopay flags for the
    // journal: the demotion below clears them, and an undo must restore the
    // loser's cards exactly as they were (billing continuity — autopay picks
    // the default card).
    const loserCards = await trx('payment_methods')
      .where({ customer_id: loserId }).select('id', 'is_default', 'autopay_enabled');
    // The winner's OWN pre-merge cards, journaled so the undo's
    // new-card-on-transferred-profile guard can tell them apart from cards
    // saved AFTER the merge: in the derived-profile case the derivation
    // aggregates BOTH sides' cards, so a pre-merge winner card legitimately
    // sits on the transferred profile — the undo returns the winner to
    // exactly its pre-merge state (cards on that profile, row naming none),
    // which is restoration-exact, not a strand. Pre-upgrade journals lack
    // the key and keep the conservative refusal.
    const winnerPremergePmIds = (await trx('payment_methods')
      .where({ customer_id: winnerId }).select('id')).map((r) => r.id);
    // The winner's pre-merge BILLING row ids (r23), same exemption pattern:
    // the undo's transferred-profile activity gate cannot trust timestamps
    // — created_at defaults to transaction-START now(), so a payment whose
    // transaction began before this merge, blocked on our customer row
    // lock, and committed after carries a PRE-merge stamp. Captured here
    // while THIS transaction holds the winner row FOR UPDATE, the id set
    // is exact: any row not in it (and not journaled) committed after the
    // merge, whatever its timestamps say. Over the cap → null, and the
    // undo fails closed for that table.
    const winnerPremergeBillingIds = {};
    for (const billingTable of ['invoices', 'payments']) {
      const idRows = await trx(billingTable)
        .where({ customer_id: winnerId }).select('id').limit(REPOINT_ID_CAP + 1);
      winnerPremergeBillingIds[billingTable] = idRows.length > REPOINT_ID_CAP
        ? null
        : idRows.map((r) => r.id);
    }
    const paymentMethodFlags = {};
    for (const card of loserCards) {
      paymentMethodFlags[card.id] = {
        is_default: card.is_default === true,
        autopay_enabled: card.autopay_enabled === true,
      };
    }

    // BEFORE the sweep: resolve each side's stamped payment sessions under
    // the pay.combined lock and check them against the approved pin here.
    // The sweep below repoints the loser's invoices onto the winner, after
    // which the loser reads as having NO sessions and the winner reads the
    // union of both — so a post-sweep release would silently skip every
    // loser session (the r13/r14 P1 hazard back again) and refuse the
    // winner's pin for a set that never actually changed (codex #4348 r8
    // P1). Only the read moves here; the Stripe cancellations still run at
    // the fence below, after the sweep.
    const PayCombinedFence = require('./pay-combined');
    const pinnedSessionIds = (side) => (approvedEffects ? approvedEffects.combined_payment_sessions[side].map((sess) => sess.payment_intent_id) : null);
    const stampedSessionRows = {
      winner: await PayCombinedFence.lockAndPinStampedSessionsForCustomer(trx, winnerId, { expectedPaymentIntentIds: pinnedSessionIds('winner') }),
      loser: await PayCombinedFence.lockAndPinStampedSessionsForCustomer(trx, loser.id, { expectedPaymentIntentIds: pinnedSessionIds('loser') }),
    };

    // BEFORE the sweep: remember the loser's referral enrollment — after the
    // sweep both promoter rows sit on the winner and can no longer be told
    // apart by customer_id. (referral_promoters has no unique on customer_id,
    // so the sweep succeeds and silently leaves two rows.)
    const loserPromoter = await trx('referral_promoters')
      .where({ customer_id: loserId }).first('id');

    // BEFORE the sweep, immediately before the write: demote the loser's
    // default/autopay cards so they ARRIVE demoted — the winner's own
    // pre-merge default stays the ONE default/autopay card. This must run
    // while the cards still carry the LOSER's customer_id: the sweep below
    // repoints payment_methods onto the winner, after which the shared
    // reader finds no loser cards at all — a pinned merge then refused every
    // legitimate demotion as drift and an unpinned (admin queue) merge
    // silently skipped it, leaving two default/autopay cards (pre-push
    // Codex P0). RE-DERIVED here, not applied from the early snapshot
    // (pre-push audit P1): the FOR UPDATE above stops an existing card's
    // flags moving, but a card INSERTED for the loser mid-merge has no row
    // to lock — a stale id list would leave it default. A set that differs
    // from the one the card disclosed is drift: refuse (nothing external
    // has happened yet — the Stripe fence is further down).
    const demotionsNow = await predictSavedCardDemotions(trx, winnerId, loserId);
    if (expectedEffectsFingerprint
      && JSON.stringify(demotionsNow) !== JSON.stringify(savedCardDemotions)) {
      const err = new Error('executeMerge: the saved cards this merge would change moved since it was approved — review a fresh proposal');
      err.previewChanged = true;
      throw err;
    }
    if (demotionsNow.winner_has_default && demotionsNow.cards.length) {
      const demoted = await trx('payment_methods')
        .whereIn('id', demotionsNow.cards.map((c) => c.id))
        .update({ is_default: false, autopay_enabled: false, updated_at: trx.fn.now() });
      if (demoted) repointed['payment_methods.demoted_defaults'] = demoted;
    }

    // Repoint every FK. Each table gets its own savepoint (knex nested
    // transaction) so a unique-collision on a droppable singleton can be
    // handled without poisoning the outer transaction.
    // A payer-linked winner absorbing a self-pay loser makes the loser's debt
    // payer-owned: a self-pay combined-visit invoice of the loser whose send
    // claim already committed (its provider handoff pending) defers the merge.
    // Judged here, under the customer locks and BEFORE the FK sweep repoints
    // those invoices to the winner (the send fence keys on customer_id).
    if (winner.payer_id && !loser.payer_id
        && await require('./visit-completion-packets').packetInvoiceSendInFlight({ customerId: loser.id }, trx, {
          // The loser's records resolve through the winner's payer after the merge.
          pending: { customerMove: { fromCustomerId: loser.id, toCustomerId: winnerId, toPayerId: winner.payer_id || null } },
        })) {
      throw new Error('A combined-visit invoice for the merged-away record is being sent and this merge would change its billing owner — retry after it settles');
    }
    // The loser's visit-linked invoices move under the winner and resolve through the winner's default
    // payer (the loser's, when the winner has none: the fill-if-empty backfill). One that would move to a
    // payer while its send or charge is in flight defers the merge, judged before the sweep and before any
    // Stripe cancellation, whichever payers the two records carry (an active winner absorbing a loser
    // whose own payer is inactive moves them too).
    if (await require('./visit-linked-invoice-withdrawal').linkedInvoiceChargeInFlight(trx, { customerId: loser.id }, {
      pending: { customerMove: { fromCustomerId: loser.id, toCustomerId: winnerId, toPayerId: winner.payer_id || loser.payer_id || null } },
    })) {
      throw new Error('A combined-visit invoice for the merged-away record is being sent and this merge would change its billing owner — retry after it settles');
    }
    // Remember who owns each side's visit-linked invoices BEFORE the sweep moves the loser's under the
    // winner, so the withdrawal after the Bill-To lands acts on the invoices whose owner moved.
    const LinkedOwners = require('./visit-linked-invoice-withdrawal');
    // It also takes both sides' visit and payer rows FOR SHARE now, before the sweep writes invoice rows:
    // the withdrawal after the sweep reads them, and must not wait on a payer row while holding invoices.
    await LinkedOwners.recordOwnerPlan(trx, { customerId: loser.id }, null, { lock: true });
    await LinkedOwners.recordOwnerPlan(trx, { customerId: winnerId }, null, { lock: true });
    // Open email-change verification codes belong solely to the retired profile —
    // void them before the sweep (table is in REPOINT_EXCLUDED_TABLES).
    await voidOpenEmailChangeRequestsBeforeSweep(trx, loser.id, winner.id);
    // Lock any live moves and expire pending standalone Auto Pay links before the sweep.
    await prepareCustomerMovesAndCardRequestsBeforeSweep(trx, loser.id);
    // The loser's open pin suggestion (and its bell) is retired, not moved: it names the retired profile.
    await retirePinSuggestionsBeforeSweep(trx, loser.id);
    const homeTies = await require('./home-people').endTiesBeforeMerge(trx, winnerId, loserId);
    for (const { table_name: table, column_name: column } of await customerFkColumns(trx)) {
      // Capture the moving row keys BEFORE the update, in an own savepoint:
      // a table without a plain `id` PK (and no REPOINT_PK_COLUMNS entry)
      // must not poison the outer transaction — it just journals count-only
      // and stays non-revertible.
      const pkColumn = REPOINT_PK_COLUMNS[table] || 'id';
      let rowIds = null;
      try {
        await trx.transaction(async (sp) => {
          // Bounded prefetch (r35): the journal stores {count} beyond the
          // cap anyway — materializing every id first let a 10k+-row FK
          // table allocate an unbounded list inside the merge transaction.
          let q = sp(table).where(column, loserId);
          if (table === 'appointment_card_requests') q = q.whereNot('kind', 'customer');
          rowIds = (await q.select(pkColumn).limit(REPOINT_ID_CAP + 1)).map((r) => r[pkColumn]);
        });
      } catch {
        rowIds = null;
      }
      try {
        await trx.transaction(async (sp) => {
          let uq = sp(table).where(column, loserId);
          if (table === 'appointment_card_requests') uq = uq.whereNot('kind', 'customer');
          const count = await uq.update({ [column]: winnerId });
          if (count) {
            repointed[`${table}.${column}`] = count;
            // Record ids only when the update provably covered exactly them
            // (READ COMMITTED: a row committed between the id select and the
            // update makes the list unreliable — fall back to count-only).
            repointedIds[`${table}.${column}`] = (rowIds && rowIds.length === count && count <= REPOINT_ID_CAP)
              ? rowIds
              : { count };
          }
        });
      } catch (e) {
        const uniqueViolation = e && e.code === '23505';
        const handler = UNIQUE_COLLISION_HANDLERS[table];
        if (uniqueViolation && handler) {
          // copyNewSod is the executor's own premise test (the one the move stamp uses), so the
          // preference fill and the stamp can never disagree about whether the home moved.
          repointed[`${table}.${column}`] = await handler(trx, table, column, winnerId, loserId, { copyNewSod: sodFollowsMerge, timerPremise, performedById });
          // The handler moved/merged/deleted rows that are NOT in
          // repointedIds — this merge can no longer be replayed backwards.
          if (!collisionHandlers.includes(table)) collisionHandlers.push(table);
        } else {
          throw new Error(`executeMerge: repoint failed on ${table}.${column}: ${e.message}`);
        }
      }
    }
    // If a moved live customer_moves row points at a from_property_id that was
    // deactivated during customer_properties collision folding, re-anchor it to
    // the winner's active primary property so Apply move / pausePlan never fail
    // with from_unknown.
    await reconcileMergedMoveFromProperty(trx, winnerId, repointed);
    // Customers cannot turn payment receipts off (owner ruling 2026-09-26).
    // When the sweep moved a duplicate's prefs row whole (no collision, so
    // mergeSingletonPrefRow never ran), clear a legacy opt-out it carried.
    if (typeof repointed['notification_prefs.customer_id'] === 'number') {
      await trx('notification_prefs').where({ customer_id: winnerId, payment_receipt: false })
        .update({ payment_receipt: true });
    }
    // An operator's customer link on a call (call_log.metadata.
    // customer_link_override — admin relink) embeds the customer id in
    // jsonb, so the FK repoint above never sees it; the next processing
    // pass honours the override over everything and would hand the call
    // back to the retired loser (Codex #3736 r5 P1). Rewrite it to the
    // winner in the same transaction, journaled by call id so the undo
    // moves it back. Repoint failures abort the merge like an FK's would.
    let overrideCallIds = [];
    // Stamped INTO the rewritten override and journaled, so the undo can
    // tell THIS merge's rewrite from an operator relink to the same winner
    // made afterwards (Codex #3764 r1 P2): the relink endpoint writes a
    // fresh override object without the stamp, and the undo rewrites only
    // overrides whose NEWEST stamp is this one. Stamps are a stack
    // (merge_stamps), not a scalar (Codex #3764 r2 P2): for A→B then B→C,
    // undoing B→C pops its stamp and leaves A→B's in place for its own undo.
    const overrideMergeStamp = new Date().toISOString();
    try {
      await trx.transaction(async (sp) => {
        const ids = (await sp('call_log')
          .whereRaw("metadata -> 'customer_link_override' ->> 'customer_id' = ?", [String(loserId)])
          .select('id').limit(REPOINT_ID_CAP + 1)).map((r) => r.id);
        if (!ids.length) return;
        const count = await sp('call_log')
          .whereRaw("metadata -> 'customer_link_override' ->> 'customer_id' = ?", [String(loserId)])
          .update({
            metadata: sp.raw(
              "jsonb_set(jsonb_set(metadata, '{customer_link_override,customer_id}', ?::jsonb, false), '{customer_link_override,merge_stamps}', COALESCE(metadata -> 'customer_link_override' -> 'merge_stamps', '[]'::jsonb) || ?::jsonb, true)",
              [JSON.stringify(String(winnerId)), JSON.stringify([overrideMergeStamp])],
            ),
            updated_at: sp.fn.now(),
          });
        if (count) {
          repointed['call_log.customer_link_override'] = count;
          overrideCallIds = (ids.length === count && count <= REPOINT_ID_CAP) ? ids : { count };
        }
      });
    } catch (e) {
      throw new Error(`executeMerge: customer_link_override repoint failed: ${e.message}`);
    }
    // Reconcile collection cases after the repoint (PR C / codex gh-r7):
    // the merge can land two live cases under the winner. Under the case
    // locks taken above this read is authoritative. dialing/held rows are
    // NEVER touched (a claimed call, a dispute hold); surplus 'approved'
    // rows revert to 'proposed' — all of them when a dialing/held row
    // exists, otherwise all but the newest approval. Savepoint-confined so
    // a pre-collections environment cannot poison the merge.
    try {
      await trx.transaction(async (sp) => {
        const liveCases = await sp('collection_cases')
          .where({ customer_id: winnerId })
          .whereIn('current_state', ['approved', 'dialing', 'held'])
          // EXACTLY the preview's order (previewCollectionCaseReconciliation):
          // surplusApprovedCollectionCases keeps the FIRST approval and
          // reverts the rest, so on an approved_at tie an order that differs
          // from the card's would revoke the approval the card promised to
          // keep — with a matching fingerprint, since the same set is
          // disclosed either way. The unique id breaks the tie on both sides.
          .orderBy('approved_at', 'desc')
          .orderBy('id')
          .select('id', 'current_state', 'case_version');
        for (const c of surplusApprovedCollectionCases(liveCases)) {
          await sp('collection_cases')
            .where({ id: c.id, current_state: 'approved', case_version: c.case_version })
            .update({
              current_state: 'proposed',
              approved_by: null,
              approved_at: null,
              approval_expires_at: null,
              hold_reason: 'merge_reconciled',
              updated_at: sp.fn.now(),
            });
        }
      });
    } catch (reconcileErr) {
      // Only an ABSENT table is tolerable (codex gh-r12): the savepoint
      // exists for pre-collections environments, not to let a timeout or
      // query error commit a merge that leaves two live approvals under
      // the winner — the supervised endpoint's already-approved branch
      // skips the sibling check, so both could dial. Anything but
      // undefined_table fails the merge atomically.
      if (reconcileErr && reconcileErr.code === '42P01') {
        logger.warn(`[customer-dedupe] collection-case reconcile skipped (no collection_cases table): ${reconcileErr.message}`);
      } else {
        throw reconcileErr;
      }
    }
    // The loser's plan-rate components die with the loser (codex #3245 r8
    // — excluded from the FK sweep above): the merge never copies
    // customers.monthly_rate, so importing the loser's attribution would
    // desync the winner's ledger from their scalar. The FULL rows are
    // journaled first (local codex P0) so the merge UNDO can rebuild them
    // — an undone multi-plan customer with a positive scalar and an empty
    // ledger would hand their next gate-on re-quote the whole-scalar
    // replace. Savepoint-confined: a missing table (pre-migration env)
    // must not poison the merge.
    let loserPlanRateRows = [];
    try {
      await trx.transaction(async (sp) => {
        if (await sp.schema.hasTable('customer_plan_rates')) {
          loserPlanRateRows = await sp('customer_plan_rates')
            .where({ customer_id: loserId })
            .select('family_key', 'monthly_rate', 'source', 'source_estimate_id');
          const dropped = await sp('customer_plan_rates').where({ customer_id: loserId }).del();
          if (dropped) repointed['customer_plan_rates.dropped_with_loser'] = dropped;
        }
      });
    } catch (planRateErr) {
      loserPlanRateRows = [];
      logger.warn(`[customer-dedupe] loser plan-rate cleanup failed (merge continues): ${planRateErr.message}`);
    }

    // Polymorphic customer pointers (recipient_type/recipient_id) — see
    // POLYMORPHIC_CUSTOMER_POINTERS. Same fail-closed contract as the FK
    // sweep: any failure aborts the merge.
    for (const { table, typeColumn, idColumn } of POLYMORPHIC_CUSTOMER_POINTERS) {
      let rowIds = null;
      try {
        await trx.transaction(async (sp) => {
          // Bounded like the FK prefetch (r36): over-cap stores {count}.
          rowIds = (await sp(table)
            .where({ [typeColumn]: 'customer', [idColumn]: loserId })
            .select('id')
            .limit(REPOINT_ID_CAP + 1)).map((r) => r.id);
        });
      } catch {
        rowIds = null;
      }
      try {
        await trx.transaction(async (sp) => {
          const count = await sp(table)
            .where({ [typeColumn]: 'customer', [idColumn]: loserId })
            .update({ [idColumn]: winnerId });
          if (count) {
            repointed[`${table}.${idColumn}`] = count;
            repointedIds[`${table}.${idColumn}`] = (rowIds && rowIds.length === count && count <= REPOINT_ID_CAP)
              ? rowIds
              : { count };
          }
        });
      } catch (e) {
        throw new Error(`executeMerge: repoint failed on ${table}.${idColumn}: ${e.message}`);
      }
    }
    // The weekly watering-plan delivery record is keyed by a customer/week
    // trigger id (`irrigation.weekly:<customerId>:<weekEnding>`) that the
    // recipient repoint above does not touch. Left on the loser id, the
    // winner's next sweep sees neither a sent snapshot (a delivered-but-
    // unstamped plan has sent_at null) nor the delivery record, replaces the
    // moved decision and sends a second plan — rewrite the identity to the
    // winner (codex #3565 gh-r16). Fail-closed like the pointer sweeps.
    try {
      await trx.transaction(async (sp) => {
        const loserPrefix = `irrigation.weekly:${loserId}:`;
        const rows = await sp('email_messages')
          .where('trigger_event_id', 'like', `${loserPrefix}%`)
          .select('id', 'trigger_event_id');
        for (const r of rows) {
          await sp('email_messages').where({ id: r.id })
            .update({ trigger_event_id: `irrigation.weekly:${winnerId}:${String(r.trigger_event_id).slice(loserPrefix.length)}` });
        }
        if (rows.length) repointed['email_messages.trigger_event_id'] = rows.length;
        irrigationTriggerIds = rows.length > REPOINT_ID_CAP ? { count: rows.length } : rows.map((r) => r.id);
      });
    } catch (e) {
      throw new Error(`executeMerge: irrigation delivery identity rewrite failed: ${e.message}`);
    }
    // Duplicate profiles can be the customer's OLD and NEW homes: the
    // surviving property_preferences row (merged, filled, or repointed by
    // mergeSingletonPrefRow) may carry sprinkler settings saved for the
    // other address. When the two homes differ, mark the survivor moved —
    // the weekly plan withholds the sizing fields until each is re-saved for
    // the kept address (codex #3565 gh-r22). Same premise test as the
    // address fan-out's move guard. Left in place by an undo (conservative:
    // it only ever withholds).
    const fanout = require('./customer-address-fanout');
    // Only two REAL addresses are evidence of different homes: an addressless
    // shell inherits the loser's address in the backfill below, so those
    // settings belong to the surviving home (codex gh-r25).
    if (mergeDifferentHomes) {
      try {
        await trx.transaction(async (sp) => {
          // The STAMP never clears the new-sod record on a merge (it has no before-image: an undo leaves the
          // stamp in place). The winner's own record stands (its home did not move) and the loser's is
          // never copied by the field fill (mergeSingletonPrefRow). A loser row that moved whole is
          // cleared after this block, journaled with a before-image.
          const n = await fanout.markSprinklerSettingsMoved(winnerId, sp, { clearNewSod: false });
          if (n) repointed['property_preferences.irrigation_home_changed_at'] = n;
        });
      } catch (e) {
        throw new Error(`executeMerge: sprinkler-settings move stamp failed: ${e.message}`);
      }
    }
    // The winner had NO preferences row, so the FK sweep moved the loser's whole row (a plain,
    // row-level-journaled repoint). Unless the record is known to describe the winner's home after the
    // merge (sodFollowsMerge), clear it on the moved row and journal the original values so an undo (which
    // moves the row back) restores them losslessly. Two rows colliding go through the field fill, which
    // copies the record only under the same premise (and whose merges are never auto-undone).
    if (!sodFollowsMerge && typeof repointed['property_preferences.customer_id'] === 'number') {
      try {
        await trx.transaction(async (sod) => {
          const moved = await sod('property_preferences').where({ customer_id: winnerId }).forUpdate().first('id', ...NEW_SOD_COLUMNS);
          if (moved) {
            // Journaled even when the record is empty: the undo guard reads this entry, so a record
            // staff enter on the moved row AFTER the merge is still refused rather than handed back.
            movedPrefNewSod = { row_id: moved.id, before: newSodBeforeImage(moved) };
            if (NEW_SOD_COLUMNS.some((c) => moved[c] != null)) {
              await sod('property_preferences').where({ id: moved.id }).update(clearedNewSodColumns());
              repointed['property_preferences.new_sod_cleared'] = 1;
            }
          }
        });
      } catch (sodErr) {
        // Before the new-sod migration there is nothing to clear (42703); anything else aborts the merge.
        if (!(sodErr && sodErr.code === '42703')) throw new Error(`executeMerge: new-sod record clear failed: ${sodErr.message}`);
      }
    }
    const movedPrefTimer = await settleMovedPrefTimer(trx, winnerId, repointed);
    const keptPrefTimer = await settleKeptPrefTimer(trx, winner, repointed, timerPremise);
    // Referral surfaces load ONE promoter per customer (`.first()` in
    // referral-engine/referrals-v2) — if both sides were enrolled, the sweep
    // left two rows on the winner and the second row's rewards would vanish
    // from the portal. Fold the loser's enrollment into the winner's
    // ORIGINAL row (its referral code/link is the one in the wild): repoint
    // referrals + invites, add the balance/counter columns, drop the
    // duplicate row.
    if (loserPromoter) {
      const winnerPromoter = await trx('referral_promoters')
        .where({ customer_id: winnerId }).whereNot({ id: loserPromoter.id }).first();
      if (winnerPromoter) {
        await trx('referrals').where({ promoter_id: loserPromoter.id })
          .update({ promoter_id: winnerPromoter.id });
        await trx('referral_invites').where({ promoter_id: loserPromoter.id })
          .update({ promoter_id: winnerPromoter.id });
        // Click history and payout rows key on promoter_id too — payout
        // approval looks the promoter back up, so orphaning them would strand
        // pending payouts and understate promoter stats.
        await trx('referral_clicks').where({ promoter_id: loserPromoter.id })
          .update({ promoter_id: winnerPromoter.id });
        await trx('referral_payouts').where({ promoter_id: loserPromoter.id })
          .update({ promoter_id: winnerPromoter.id });
        const loserRow = await trx('referral_promoters').where({ id: loserPromoter.id }).first();
        // Legacy counters AND the live v2 balances (available/pending) the
        // referral portal displays and payout approval checks.
        // click_balance_cents was DROPPED by 20260401000100_referral_unification
        // — only live columns here (a stale column in the UPDATE below would
        // abort the whole merge).
        const sums = {};
        for (const col of REFERRAL_FOLD_COUNTERS) {
          const add = Number(loserRow?.[col] || 0);
          if (add) sums[col] = Number(winnerPromoter[col] || 0) + add;
        }
        if (Object.keys(sums).length) {
          await trx('referral_promoters').where({ id: winnerPromoter.id })
            .update({ ...sums, updated_at: trx.fn.now() });
        }
        // Flatten alias chains: older aliases pointing at the promoter now
        // being retired follow it to the survivor, so the /r/:code resolver
        // stays single-hop.
        await trx('referral_promoters')
          .where({ merged_into_promoter_id: loserPromoter.id })
          .update({ merged_into_promoter_id: winnerPromoter.id });
        // The loser row becomes a RETIRED ALIAS instead of deleting: its
        // /r/:code links are already in the wild (SMS/email invites), and
        // the public resolver attributes clicks/rewards only via a promoter
        // row. customer_id nulls (the portal loads one promoter per customer
        // via .first()), balances zero (they folded above), and
        // merged_into_promoter_id points the resolver at the winner so
        // in-flight invites keep earning credit there.
        // Balances AND lifetime counters zero on the alias — they folded
        // into the winner, and analytics/top-promoter queries read
        // referral_promoters without always excluding status='merged', so a
        // populated alias would double-count every click/referral/reward.
        await trx('referral_promoters').where({ id: loserPromoter.id }).update({
          customer_id: null,
          status: 'merged',
          merged_into_promoter_id: winnerPromoter.id,
          referral_balance_cents: 0,
          available_balance_cents: 0,
          pending_earnings_cents: 0,
          total_earned_cents: 0,
          total_paid_out_cents: 0,
          total_clicks: 0,
          total_referrals_sent: 0,
          total_referrals_converted: 0,
          updated_at: trx.fn.now(),
        });
        repointed['referral_promoters.consolidated'] = `folded promoter ${loserPromoter.id} into ${winnerPromoter.id} (loser kept as code alias)`;
        // This consolidation folded balances/counters and retired the loser
        // promoter as a customer-less alias — moves repointed_ids has no
        // per-row record of, exactly like a unique-collision fold. Register
        // it so revertMerge 409s and GET /merges shows revertible:false.
        // (A loser-only enrollment repoints plainly in the FK sweep above
        // and stays revertible.)
        if (!collisionHandlers.includes('referral_promoters')) collisionHandlers.push('referral_promoters');
      }
    }

    // Operator context (CRM + technician notes) must survive the retire:
    // APPEND the loser's notes onto the winner — both sides can hold real
    // context, fill-if-empty would drop one, and the merge journal is not an
    // operator surface.
    // ONE reader with the card's disclosure (predictNoteAppends), so the
    // fingerprint covers the text that actually lands on the winner.
    const noteAppends = predictNoteAppends(winner, loser);
    // Journal the winner's PRIOR notes alongside the applied concatenation
    // ({ before, applied }, same shape as winner_autopay_before) so the undo
    // can put the winner's own notes back when still the merge-written text
    // — the loser's snapshot restores ITS originals, but without this the
    // folded copy stayed on the winner silently. Pre-upgrade journals lack
    // the key and keep today's behavior (folded text stays).
    let winnerNoteAppends = null;
    if (Object.keys(noteAppends).length) {
      winnerNoteAppends = { before: {}, applied: noteAppends };
      for (const col of Object.keys(noteAppends)) {
        winnerNoteAppends.before[col] = winner[col] === undefined ? null : winner[col];
      }
      await trx('customers').where({ id: winnerId })
        .update({ ...noteAppends, updated_at: trx.fn.now() });
      repointed['customers.notes_appended'] = Object.keys(noteAppends).join(', ');
    }

    // Autopay consent is most-restrictive, like notification_prefs: an
    // explicit opt-out or live pause on EITHER row survives the merge;
    // re-enabling is an operator action on the surviving row.
    const autopayRestrictions = inheritedAutopayRestrictions(winner, loser, Date.now(), { loserHadAutopay });
    // Journal the winner's ORIGINAL customer-level autopay fields for
    // exactly the columns this block overwrites (applied directly, not via
    // winner_backfills), so an undo can put the winner's own autopay state
    // back when it is still the merge-written value. Pre-upgrade journals
    // lack this key and keep today's behavior: the winner stays
    // most-restrictive after an undo (never a silent re-enable).
    let winnerAutopayBefore = null;
    if (Object.keys(autopayRestrictions).length) {
      winnerAutopayBefore = { before: {}, applied: autopayRestrictions };
      for (const col of Object.keys(autopayRestrictions)) {
        winnerAutopayBefore.before[col] = winner[col] === undefined ? null : winner[col];
      }
      await trx('customers').where({ id: winnerId })
        .update({ ...autopayRestrictions, updated_at: trx.fn.now() });
      repointed['customers.autopay_restrictions'] = Object.keys(autopayRestrictions).join(', ');
    }

    // customers.account_credits caches the ledger sum (customer-credit.js
    // invariant: cache and ledger written in the same transaction, customer
    // row locked — both hold here, the rows are forUpdate-locked above). The
    // sweep moved the loser's ledger rows to the winner, so the cached
    // balance moves with them; the retire below zeroes the loser's cache so
    // cache == ledger-sum stays true on BOTH rows.
    const loserCredits = Math.round(Number(loser.account_credits || 0) * 100) / 100;
    if (loserCredits) {
      await trx('customers').where({ id: winnerId }).increment('account_credits', loserCredits);
      repointed['customers.account_credits'] = `moved ${loserCredits} cached credit to winner`;
    }

    // Winner values the merge deliberately OVERWROTE (as opposed to
    // fill-if-empty backfills) — journaled under
    // repointed_ids.winner_prior_values so the undo can RESTORE them, not
    // merely null them out. Covers the self-referral clear here, the
    // address-tuple replacement, and the consent-stamp clear below.
    // Pre-upgrade journals lack the key and keep the old behavior
    // (overwritten values stay lost; restore by hand from the audit trail).
    const winnerPriorValues = {};

    // Repointing referred_by can produce a self-referral if the loser had
    // referred the winner; a customer can't be their own referrer.
    const selfReferralCleared = await trx('customers')
      .where({ id: winnerId, referred_by_customer_id: winnerId })
      .update({ referred_by_customer_id: null });
    // Journal that deliberate clear: the FK sweep already moved the pointer
    // loser→winner, so the undo's reverse repoint finds no row still
    // matching referred_by_customer_id = winnerId and reads it as drift —
    // without this record the winner's original "referred by the loser"
    // link would stay permanently null. Only when the winner's PRE-MERGE
    // value was the loser (a pre-existing self-reference restores to
    // nothing, not to the loser).
    if (selfReferralCleared && winner.referred_by_customer_id === loserId) {
      winnerPriorValues.referred_by_customer_id = loserId;
    }

    // Retire the loser's contact identity BEFORE backfilling the winner, so a
    // shared email can move over without tripping any uniqueness. Phone is
    // NOT NULL, so it gets an unmatchable sentinel; the journal snapshot keeps
    // the real values.
    await trx('customers').where({ id: loserId }).update({
      phone: `${MERGE_RETIRED_PHONE_PREFIX}${String(loserId).slice(0, 8)}`,
      email: null,
      stripe_customer_id: null,
      payer_id: null,
      billing_mode: null,
      is_primary_profile: false,
      account_credits: 0,
      active: false,
      deleted_at: trx.fn.now(),
      updated_at: trx.fn.now(),
    });

    const predictedBackfills = predictWinnerBackfills(winner, loser, { derivedStripeCustomerId });
    const backfills = predictedBackfills.backfills;
    Object.assign(winnerPriorValues, predictedBackfills.winnerPriorValues);
    // Combined-session fence, UNCONDITIONAL (codex #3427 r13/r14 P1,
    // widened r24 P1): the payer case is the sharpest hazard (every
    // invoice starts resolving to the effective winner payer), but a
    // SELF-PAY merge is unsafe too — the loser's prepared combined PI
    // carries the loser's waves_customer_id, and after the retire the
    // post-settlement mirror would persist consent/autopay against the
    // archived record (or churn Stripe profiles). Release BOTH sides'
    // unconfirmed sessions; a loser-side session with money actually IN
    // FLIGHT defers the merge entirely (merges are retryable, ACH windows
    // are days — settling first keeps the settlement identity coherent).
    // An unreleasable session aborts the merge; the admin retries.
    {
      const PayCombined = require('./pay-combined');
      // The rows are the PRE-SWEEP snapshot taken above, already checked
      // against the confirmed card's pin under the pay.combined lock (that
      // lock is an xact lock, so it is still held here).
      // Single-invoice checkouts are NOT combined sessions, so the release
      // leaves them alone by default — except the ones this merge
      // invalidates (the loser's, whose PI metadata names the record being
      // retired; and the winner's when the merge transfers a payer). Same
      // rule the card disclosed.
      const invalidatedSingle = singleInvoiceSessionsInvalidatedByMerge(winner, loser);
      // The card pinned each intent's OUTCOME, not just its id: a checkout
      // confirmed directly with Stripe since the locked check would flip
      // cancel → in_flight, and the in-flight guards below only defer on a
      // loser session or a payer-changing winner one — so an ordinary merge
      // could commit having promised a cancellation it never performed
      // (codex #4348 r10 P1). Re-asserted at the release boundary.
      const pinnedOutcomes = (side) => (approvedEffects
        ? Object.fromEntries(approvedEffects.combined_payment_sessions[side]
          .filter((sess) => sess.outcome)
          .map((sess) => [String(sess.payment_intent_id), sess.outcome]))
        : null);
      // PLAN both sides first, CANCEL nothing yet (codex #4348 r11 P1). A
      // Stripe cancellation is an external effect this transaction cannot
      // roll back: cancelling the winner's checkout and only then finding
      // the loser has money in flight would abort the merge having already
      // killed a live payment link, leaving the invoice pointing at a
      // cancelled checkout. Every defer decision is made before the first
      // write, and the same holds within one side's list.
      const winnerPlan = await PayCombined.planStampedSessionRelease(trx, stampedSessionRows.winner, { invalidatedSingleInvoice: invalidatedSingle.winner, expectedOutcomes: pinnedOutcomes('winner') });
      const loserPlan = await PayCombined.planStampedSessionRelease(trx, stampedSessionRows.loser, { invalidatedSingleInvoice: invalidatedSingle.loser, expectedOutcomes: pinnedOutcomes('loser') });
      if (loserPlan.inFlight > 0) {
        throw new Error('A combined payment on the merged-away record is still in flight — retry the merge after it settles');
      }
      // A payer-CHANGING merge defers on WINNER-side in-flight money too
      // (codex r33 P1): a blank-payer winner absorbing the loser's payer
      // would change the billing owner of a debit the homeowner already
      // authorized — settlement never re-resolves ownership.
      if (winnerPlan.inFlight > 0 && !winner.payer_id && loser.payer_id) {
        throw new Error('A combined payment for the surviving record is still in flight and this merge would change its billing owner — retry after it settles');
      }
      // The SEND fence belongs with the other defers, ahead of the Stripe
      // writes (Codex #4311 r40 P1): a cancel is an external effect this
      // transaction cannot roll back, so a merge that is about to be refused
      // for an in-flight combined-visit send must not already have cancelled
      // the customer's checkout session. The post-sweep fence below still
      // covers the repointed loser invoices; this one covers the winner's own
      // before anything is cancelled.
      if (backfills.payer_id && !winner.payer_id
        && await require('./visit-completion-packets').packetInvoiceSendInFlight({ customerId: winnerId }, trx, {
          // The winner's default payer is about to be backfilled from the loser's.
          pending: { customerPatch: { customerId: winnerId, payer_id: backfills.payer_id } },
        })) {
        throw new Error('A combined-visit invoice for the surviving record is being sent and this merge would change its billing owner — retry after it settles');
      }
      // Past every defer: now the Stripe writes.
      await PayCombined.applyStampedSessionRelease(trx, winnerPlan);
      await PayCombined.applyStampedSessionRelease(trx, loserPlan);
    }
    // A payer-changing merge is the same live-ownership writer the customer
    // and job Bill-To routes are: a self-pay combined-visit invoice whose
    // send claim already committed (its provider handoff pending) must not
    // have its debt handed to AP underneath it. After the FK sweep the
    // winner's ownership covers the repointed loser invoices too, so this
    // one query fences both records for the loser-payer direction (the
    // winner-payer direction was fenced before the sweep).
    if (backfills.payer_id && await require('./visit-completion-packets').packetInvoiceSendInFlight({ customerId: winnerId }, trx, {
          // The winner's default payer is about to be backfilled from the loser's.
          pending: { customerPatch: { customerId: winnerId, payer_id: backfills.payer_id } },
        })) {
      throw new Error('A combined-visit invoice for the surviving record is being sent and this merge would change its billing owner — retry after it settles');
    }
    if (Object.keys(backfills).length) {
      await trx('customers').where({ id: winnerId }).update({ ...backfills, updated_at: trx.fn.now() });
    }
    // The contact choices rows the sweep brought over are reconciled with the
    // slots the winner actually ends up with (codex #6363 r25 P2) — a dropped
    // row is one the undo cannot replay, the same posture as a fold.
    if (await pruneDiscardedContactPrefs(trx, winnerId, { ...winner, ...backfills })
      && !collisionHandlers.includes('service_contact_notification_prefs')) {
      collisionHandlers.push('service_contact_notification_prefs');
    }
    // The backfill above is a live Bill-To transition like any other: a
    // payerless winner that just inherited the loser's payer now owns the
    // repointed self-pay packet invoices, including ones the homeowner
    // already holds a link for. The fence above only refuses a send in
    // flight; a `sent`/`viewed`/`overdue` invoice needs the withdrawal, so
    // the same ownership-adding path every other Bill-To writer runs takes
    // the winner here, after the payer is applied and the sweep has
    // repointed the loser's invoices onto it.
    // Direction-independent (codex r25 P1): the withdrawal is owed whenever
    // the SURVIVING record is payer-owned, not only when the loser supplied
    // the payer. A payer-linked winner absorbing a self-pay loser writes no
    // backfill at all, yet the sweep just repointed the loser's
    // `sent`/`viewed`/`overdue` packet invoices onto that payer-owned winner
    // — gating on `backfills.payer_id` left exactly that direction
    // collectible through the homeowner's existing link. Two self-pay records
    // merging still run nothing — Bill-To did not move, and a per-job payer on
    // a repointed service was already withdrawn by the writer that assigned it.
    // Both directions are fenced against a send in flight (the loser-side check
    // before the sweep, the winner-side one just above).
    // A stamp the loser's invoices carried over (payer_billed:<payer>) is re-judged against the SURVIVOR's live owner
    // first, as every Bill-To edit does (Codex #6472 P2): re-pointed to the payer that owns it now, or released when
    // none does. The undo re-judges both records again after it splits them.
    await require('./visit-completion-packets').reconcileWithdrawnPacketInvoices(trx, { customerId: winnerId });
    if (backfills.payer_id || winner.payer_id) {
      // Only invoices REPOINTED FROM THE LOSER can carry undo-relevant
      // reversals (local audit on r42): journaling the winner's own ledger
      // rows would have the undo hand them to the loser while the invoices
      // stayed with the winner. A count-only sweep record cannot name them,
      // so nothing is journaled and the table is marked non-replayable.
      const sweptInvoiceIds = repointedIds['invoices.customer_id'];
      const inheritedInvoiceIds = new Set(Array.isArray(sweptInvoiceIds) ? sweptInvoiceIds.map(String) : []);
      // …and only the reversal rows this withdrawal creates: a snapshot taken
      // before it runs is what makes the diff precise.
      const ledgerBefore = inheritedInvoiceIds.size
        ? new Set((await trx('customer_credit_ledger').where({ customer_id: winnerId })
          .whereIn('invoice_id', [...inheritedInvoiceIds]).pluck('id')).map(String))
        : new Set();
      const withdrawnInvoiceIds = await require('./visit-completion-packets')
        .withdrawPacketInvoicesForOwner(trx, { customerId: winnerId });
      // The withdrawal RETURNS the homeowner's applied credit, and it runs
      // AFTER the FK sweep — so the ledger rows it writes belong to the
      // winner and are not in the sweep's id record (Codex #4311 r42 P1). An
      // undo would then return the invoice to the loser while the returned
      // credit stayed with the winner. Journal them with the rest so the undo
      // repoints them too.
      const inheritedWithdrawn = withdrawnInvoiceIds.filter((id) => inheritedInvoiceIds.has(String(id)));
      if (inheritedWithdrawn.length) {
        const reversalIds = (await trx('customer_credit_ledger')
          .where({ customer_id: winnerId })
          .whereIn('invoice_id', inheritedWithdrawn)
          .pluck('id')).map(String).filter((id) => !ledgerBefore.has(id));
        if (reversalIds.length) {
          const key = 'customer_credit_ledger.customer_id';
          const existing = repointedIds[key];
          if (Array.isArray(existing)) {
            repointedIds[key] = [...new Set([...existing, ...reversalIds])];
          } else if (!existing) {
            repointedIds[key] = reversalIds;
          } else {
            // The sweep already fell back to count-only for this table, so an
            // id-precise undo is not available for it either way; keep the
            // existing record and mark the table as not replayable backwards,
            // the same signal a unique-collision handler raises.
            if (!collisionHandlers.includes('customer_credit_ledger')) collisionHandlers.push('customer_credit_ledger');
          }
        }
      } else if (withdrawnInvoiceIds.length && !Array.isArray(sweptInvoiceIds) && sweptInvoiceIds) {
        // Invoices were repointed but the sweep recorded only a count, so a
        // reversal among them cannot be named for the undo.
        if (!collisionHandlers.includes('customer_credit_ledger')) collisionHandlers.push('customer_credit_ledger');
      }
    }

    const [journal] = await trx('customer_merge_journal').insert({
      winner_customer_id: winnerId,
      loser_customer_id: loserId,
      // LOCK-SERIALIZED ordering stamp (r21): created_at's default now()
      // is the TRANSACTION START time — two merges on one winner can
      // acquire the winner row in the opposite order of their starts, and
      // trx-start timestamps would then invert the LIFO sequence the undo
      // enforces. clock_timestamp() is the statement time, taken while
      // THIS transaction holds the winner row FOR UPDATE, so it is
      // monotonic across the row-lock serialization the merges already
      // share — the same column the LIFO probe and the /merges mirror
      // compare.
      created_at: trx.raw('clock_timestamp()'),
      loser_snapshot: JSON.stringify(loser),
      repointed: JSON.stringify(repointed),
      // Row-precise repoint record + the transferred Stripe id — everything
      // revertMerge needs. Additive column (nullable); the pre-existing
      // repointed COUNTS map keeps its exact shape for old readers.
      repointed_ids: JSON.stringify({
        version: 1,
        tables: repointedIds,
        // call_log rows whose operator link (metadata.customer_link_override)
        // was rewritten loser→winner; the undo rewrites them back.
        customer_link_override_call_ids: overrideCallIds,
        customer_link_override_merged_at: overrideMergeStamp,
        // Deleted loser plan-rate components, restored verbatim on undo
        // (local codex P0 on #3245). No PII — family keys and amounts only.
        plan_rate_rows: loserPlanRateRows,
        stripe_transferred_id: backfills.stripe_customer_id || null,
        // Source of the transferred id: null (nothing transferred),
        // 'loser' (the loser's row named it — the classic transfer), or
        // 'loser'/'winner'/'both' when it was DERIVED from saved cards
        // (whose cards identified it). Drives the undo's restore-vs-stay
        // decision; see the derivation capture above.
        stripe_derived_from: backfills.stripe_customer_id
          ? (derivedStripeCustomerId ? stripeDerivedFrom : 'loser')
          : null,
        // ORIGINAL per-card default/autopay flags for every loser payment
        // method (the demotion above may have cleared them on the moved
        // rows) — the revert restores them, and REFUSES journals that moved
        // payment_methods rows without this record.
        payment_method_flags: paymentMethodFlags,
        // The winner's own pre-merge card ids — exempt from the undo's
        // new-card-on-transferred-profile refusal (see the capture above).
        winner_premerge_pm_ids: winnerPremergePmIds,
        // The winner's pre-merge invoice/payment ids — the undo's
        // transferred-profile activity gate matches NEW rows by id-set
        // difference, never by transaction timestamps (r23). null = over
        // cap (undo fails closed); absent key = pre-upgrade journal (undo
        // falls back to the timestamp heuristic it used before).
        winner_premerge_billing_ids: winnerPremergeBillingIds,
        // The winner's pre-fold notes + the applied concatenations
        // ({ before, applied }) — the undo restores the winner's own notes
        // while still the merge-written text; null when nothing was folded.
        winner_note_appends: winnerNoteAppends,
        // Tables whose unique-collision handler ran: those rows were
        // folded/merged/dropped, not plainly repointed, so the merge is not
        // auto-revertible (the revert endpoint 409s when any are listed).
        collision_handlers: collisionHandlers,
        // email_messages rows whose irrigation weekly delivery identity
        // (trigger_event_id) the merge rewrote to the winner — the undo
        // rewrites exactly these back so the restored loser's customer-week
        // record follows the returned rows (hook P1 on 47b0a3146).
        irrigation_trigger_ids: irrigationTriggerIds,
        // The new-sod record the merge cleared from the loser's preferences row that moved whole to a
        // winner with none ({ row_id, before: { column: value } }); the undo puts it back while the row is
        // returned and the columns are still the merge-written nulls. null = nothing was cleared.
        moved_pref_new_sod: movedPrefNewSod,
        // The sprinkler timer on file of a preferences row that moved whole (settleMovedPrefTimer):
        // { row_id, before } (always cleared: the loser's timer never changes hands), or null when no row moved whole.
        moved_pref_timer: movedPrefTimer,
        // The kept customer's own timer the merge cleared because only they had a preferences row and the
        // backfill changed their home (settleKeptPrefTimer): { row_id, before, home }, or null.
        kept_customer_timer: keptPrefTimer,
        // Both sprinkler timers as they were before two preference rows folded (snapshotFoldedPrefTimers):
        // { kept_customer, merged_away }, or null. A fold is never auto-undone; a restore by hand reads this.
        folded_pref_timers: foldedPrefTimers,
        // The winner's ORIGINAL customer-level autopay fields for the exact
        // columns the most-restrictive block overwrote ({ before, applied }),
        // or null when the merge left the winner's autopay alone.
        winner_autopay_before: winnerAutopayBefore,
        // Winner values the merge deliberately NULLED (consent stamps) —
        // the prior values, keyed by column, for the undo to restore.
        winner_prior_values: winnerPriorValues,
        // Same-address merges: where the merged-away person's phone went
        // ({ status, slot, phone_key }) — the undo refuses a partial restore
        // that would lift that phone's text hold (see revertMerge).
        loser_phone_carry: predictedBackfills.phoneCarry.status === 'not_applicable' ? undefined : predictedBackfills.phoneCarry,
        // Loser customer_dunning_schedules episodes renumbered above the
        // winner's ([{ id, from, to }]; absent when none were). Audit only:
        // the undo moves those rows back by id and keeps the new numbers.
        dunning_episode_renumbers: dunningEpisodeRenumbers.length ? dunningEpisodeRenumbers : undefined,
        home_ties: homeTies, // what home-people.js puts back at the undo
      }),
      winner_backfills: JSON.stringify(backfills),
      tier: mode === 'auto' ? 'green' : 'manual',
      evidence: JSON.stringify(evidence),
      performed_by: performedBy || 'unknown',
    }).returning('id');

    logger.info(`[customer-dedupe] merged ${loserId} -> ${winnerId} (${mode}, journal ${journal?.id || journal})`);
    // loserSnapshot lets callers act on the retired row post-commit (e.g. the
    // link-as-property route preserves the loser's address on the winner).
    return { journalId: journal?.id || journal, repointed, backfills, loserSnapshot: loser, phoneCarry: predictedBackfills.phoneCarry };
  });
  // Released combined reminder schedules: the log line and any past-final
  // office alert, post-commit (never on the merge's transaction; never throws).
  await DunningMerge.afterMergeCommit(dunningReleased, { winnerId });
  // 360 timeline events for loser contacts appended onto the winner —
  // post-commit, best-effort, awaited (the recorder never throws; a failed
  // event only warns and never fails the merge). No-op when the backfills
  // touched no contact slot.
  if (winnerBeforeMerge) {
    await require('./service-contact-events').recordServiceContactChanges({
      customerId: winnerId,
      before: winnerBeforeMerge,
      after: { ...winnerBeforeMerge, ...result.backfills },
      source: 'dedupe',
      adminUserId: performedById,
      occurredAt: mergeLockedAt,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Auto-merge sweep (cron entry point — caller owns the feature gate)
// ---------------------------------------------------------------------------

// onlyPair (test-only in practice today): narrows the sweep to a single
// (winnerId, loserId) candidate — every group/candidate outside it is
// skipped entirely, with no change to eligibility logic or safety checks.
// Lets a test exercise the real sweep against a real database without
// touching every other live duplicate pair the target database happens to
// hold (Codex round 1 P2 test-hygiene finding).
async function runAutoMergeSweep({ performedBy = 'auto:dedupe-cron', onlyPair = null } = {}) {
  let groups;
  try {
    // respectUndoMergeSuppression: the ONLY reader that must treat an
    // undo-merge dismissal as hiding the pair — see UNDO_MERGE_DISMISSAL_REASON.
    groups = await findDuplicateGroups(db, { failClosedOnDismissals: true, respectUndoMergeSuppression: true });
  } catch (e) {
    logger.warn(`[customer-dedupe] auto-merge sweep aborted — dismissals unreadable, refusing to merge blind: ${e.message}`);
    return { merged: [], skipped: [], aborted: 'dismissals_unreadable' };
  }
  const results = { merged: [], skipped: [] };
  for (const group of groups) {
    if (onlyPair && String(group.winner.id) !== String(onlyPair.winnerId)) continue;
    for (const candidate of group.candidates) {
      if (onlyPair && String(candidate.loser.id) !== String(onlyPair.loserId)) continue;
      if (candidate.tier !== 'green') {
        // Say why a pair stays for review (owner 2026-10-31: the sweep merged
        // 3 pairs in 3 months and logged nothing about the rest, so a pair
        // stuck yellow on a packed street line looked like a working merge).
        // Ids, tier, reasons and both rows' intake sources only, never names:
        // enough to see a stuck pair and which intake path made the extra row.
        // A non-green pair always has reasons; a missing source prints null.
        logger.info(`[customer-dedupe] auto-merge left ${candidate.loser.id} -> ${group.winner.id} for review: tier=${candidate.tier} reasons=${candidate.reasons.join(',')} sources=${group.winner.lead_source}/${candidate.loser.lead_source}`);
        results.skipped.push({ loserId: candidate.loser.id, winnerId: group.winner.id, tier: candidate.tier, reasons: candidate.reasons });
        continue;
      }
      try {
        await executeMerge({
          winnerId: group.winner.id,
          loserId: candidate.loser.id,
          performedBy,
          mode: 'auto',
          evidence: candidate.evidence,
          // Codex round 1 P1: re-check eligibility (incl. the undo-merge
          // suppression, via mode:'auto') under the pair adjudication lock
          // right before committing — the snapshot this loop iterates over
          // was read before the loop started and can be stale by the time
          // any given candidate's turn comes up.
          requireQueueEligibility: true,
        });
        const name = [group.winner.first_name, group.winner.last_name].filter(Boolean).join(' ') || 'Unknown';
        results.merged.push({ winnerId: group.winner.id, loserId: candidate.loser.id, winnerName: name });
      } catch (e) {
        // A failed green merge means the row changed under us — leave it for
        // the next sweep / the review queue rather than retrying in-loop.
        // Intentional skip (unverified_intake_email, etc.), not a failure.
        // Ids only in the log; the pair stays on the Duplicates page.
        if (e.skipReason) {
          logger.info(`[customer-dedupe] auto-merge ${candidate.loser.id} -> ${group.winner.id} left for the office: ${e.skipReason}`);
          results.skipped.push({ loserId: candidate.loser.id, winnerId: group.winner.id, tier: 'green', reasons: [e.skipReason] });
          continue;
        }
        logger.warn(`[customer-dedupe] auto-merge ${candidate.loser.id} -> ${group.winner.id} failed: ${e.message}`);
        results.skipped.push({ loserId: candidate.loser.id, tier: 'green', reasons: [`merge_failed: ${e.message}`] });
      }
    }
  }

  // ONE digest bell per sweep (never per merge — green work is quiet, the
  // digest is the audit surface). Names capped so the body stays scannable.
  if (results.merged.length) {
    try {
      const names = results.merged.slice(0, 5).map((m) => m.winnerName).join(', ');
      const more = results.merged.length > 5 ? ` and ${results.merged.length - 5} more` : '';
      const n = results.merged.length;
      // fyi with fyiRow: the row is written exactly as before (the bell policy and the owner's category
      // setting still decide whether it rings), so converting it changes no ring.
      await require('./admin-alert-compose').raiseAdminAlert('customer', {
        area: 'Customers',
        action: `${n} duplicate customer${n === 1 ? '' : 's'} merged on their own`,
        why: 'Same phone and identity with no billing on the duplicates; most merges can be undone from Recent merges.',
        severity: 'fyi',
        // The SPA registers /admin/customers and opens Customer 360
        // via ?customerId= — a /admin/customers/<uuid> path 404s.
        link: n === 1
          ? `/admin/customers?customerId=${results.merged[0].winnerId}`
          : '/admin/customers',
        subject: { type: 'check', id: 'customer-dedupe-auto-merge' },
        doneWhen: 'already_done',
        who: 'person',
      }, {
        fyiRow: true,
        detail: `Merged into: ${names}${more}. Full snapshots in the merge journal; an undo refuses once state has moved on.`,
        metadata: { merged: results.merged.map(({ winnerId, loserId }) => ({ winnerId, loserId })) },
      });
    } catch (notifyErr) {
      logger.warn(`[customer-dedupe] merge digest notify failed (non-blocking): ${notifyErr.message}`);
    }
  }
  return results;
}


// One short reason count for the sweep's log line ("address_conflict:3,
// name_conflict:1"): the first token of every skipped pair's reasons
// ("merge_failed: <message>" counts as merge_failed). Pure.
function summarizeSweepSkips(skipped = []) {
  const counts = new Map();
  for (const entry of skipped || []) {
    for (const reason of entry?.reasons || []) {
      const key = String(reason).split(':')[0].trim() || 'unknown';
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return [...counts.entries()].map(([key, n]) => `${key}:${n}`).join(',');
}

// ---------------------------------------------------------------------------
// Red-pair auto-dismiss sweep (cron entry point — caller owns the gate)
// ---------------------------------------------------------------------------
//
// Red tier is the detector's own "two different people sharing a phone"
// verdict (different last names AND a positively different address) — those
// pairs can never be merged from the queue, so left alone they park in the
// owner's review list forever. This sweep records the same "not a duplicate"
// dismissal an operator would click, attributed 'auto:red-tier'. Dismissal
// semantics are untouched (display reads them fail-open at :299, the
// auto-merge sweep fail-closed): a dismissal only hides the pair from the
// QUEUE — identity-conflict demotion is structural (cluster count) and keeps
// green shells demoted, and a dismissed pair can never be auto-merged even
// if the rows later drift toward matching. Reversal = delete the row.
async function runRedPairAutoDismissSweep({ performedBy = 'auto:red-tier' } = {}) {
  let groups;
  try {
    // Fail-closed like the auto-merge sweep: the upsert itself is idempotent,
    // but an unreadable dismissals table means adjudication state we cannot
    // see — an autonomous writer does not act blind to it.
    groups = await findDuplicateGroups(db, { failClosedOnDismissals: true });
  } catch (e) {
    logger.warn(`[customer-dedupe] red-pair auto-dismiss aborted — dismissals unreadable: ${e.message}`);
    return { dismissed: [], aborted: 'dismissals_unreadable' };
  }
  const results = { dismissed: [], skippedStale: 0, alreadyDismissed: 0 };
  for (const group of groups) {
    for (const candidate of group.candidates) {
      if (candidate.tier !== 'red') continue;
      const [a, b] = pairKey(group.winner.id, candidate.loser.id);
      try {
        const outcome = await db.transaction(async (trx) => {
          // The red verdict came from a findDuplicateGroups read that
          // finished BEFORE this write — an admin edit in between (name
          // fix, address correction, retire) can turn the pair non-red, and
          // a PERMANENT dismissal must never land on it. Re-read both rows
          // under lock and re-apply the detection red rule at write time:
          // still-live rows sharing the phone, with different last names AND
          // a positively different address.
          const rows = await trx('customers').whereIn('id', [a, b]).forUpdate().select('*');
          const rowA = rows.find((r) => r.id === a);
          const rowB = rows.find((r) => r.id === b);
          const stillRed = Boolean(rowA && rowB
            && !rowA.deleted_at && !rowB.deleted_at
            && rowA.active !== false && rowB.active !== false
            && phone10(rowA.phone) && phone10(rowA.phone) === phone10(rowB.phone)
            && normName(rowA.last_name) && normName(rowB.last_name)
            && normName(rowA.last_name) !== normName(rowB.last_name)
            && ADDRESS_CONFLICTS.has(addressCompat(rowA, rowB).status));
          if (!stillRed) return 'no_longer_red';
          await acquirePairAdjudicationLock(trx, a, b);
          const redReason = `auto-dismissed: red tier (${candidate.reasons.join(', ')})`.slice(0, 500);
          // Under the pair lock, the existing verdict decides the write
          // (Codex round 3 P2): revertMerge's undo sentinel is deliberately
          // visible to this sweep's read, so an undone pair that is red gets
          // selected every day — an ignored conflict would leave the
          // sentinel in place and still report 'dismissed', a repeated
          // false digest. Replace the sentinel with the real red verdict
          // (the pair leaves the queue, as any red pair does); a real
          // dismissal that raced in since the snapshot is already handled.
          const existing = await trx('customer_duplicate_dismissals')
            .where({ customer_id_a: a, customer_id_b: b })
            .select('reason');
          if (existing.length && existing.every((row) => row.reason === UNDO_MERGE_DISMISSAL_REASON)) {
            await trx('customer_duplicate_dismissals')
              .where({ customer_id_a: a, customer_id_b: b, reason: UNDO_MERGE_DISMISSAL_REASON })
              .update({ reason: redReason, created_by: performedBy });
            return 'dismissed';
          }
          if (existing.length) return 'already_dismissed';
          // Idempotent by the ordered-pair unique constraint — a re-run or a
          // race with a manual dismissal is an ignored conflict, never an
          // error.
          await trx('customer_duplicate_dismissals')
            .insert({
              customer_id_a: a,
              customer_id_b: b,
              reason: redReason,
              created_by: performedBy,
            })
            .onConflict(['customer_id_a', 'customer_id_b'])
            .ignore();
          return 'dismissed';
        });
        if (outcome === 'dismissed') {
          results.dismissed.push({ winnerId: group.winner.id, loserId: candidate.loser.id });
        } else if (outcome === 'already_dismissed') {
          // A verdict landed between the snapshot and the lock — nothing to
          // write, nothing to report.
          results.alreadyDismissed += 1;
        } else {
          // Counted in the digest metadata; the pair simply stays queued for
          // the next sweep to re-classify.
          results.skippedStale += 1;
        }
      } catch (e) {
        // One bad pair must not stop the sweep; the pair simply stays queued.
        logger.warn(`[customer-dedupe] red-pair auto-dismiss failed for ${a}/${b}: ${e.message}`);
      }
    }
  }

  // ONE digest bell per sweep, mirroring the merge digest above.
  if (results.dismissed.length) {
    try {
      const n = results.dismissed.length;
      // fyi with fyiRow, like the merge digest above: converting it changes no ring.
      await require('./admin-alert-compose').raiseAdminAlert('customer', {
        area: 'Customers',
        action: `${n} duplicate pair${n === 1 ? '' : 's'} marked as two people`,
        why: 'Different last names at a different address on a shared phone, so these pairs can never be merged.',
        severity: 'fyi',
        link: '/admin/customers/duplicates',
        subject: { type: 'check', id: 'customer-dedupe-red-dismiss' },
        doneWhen: 'already_done',
        who: 'person',
      }, {
        fyiRow: true,
        detail: 'Removed from the duplicate review queue; to re-surface one, delete its customer_duplicate_dismissals row.',
        metadata: { dismissed: results.dismissed, skippedStale: results.skippedStale },
      });
    } catch (notifyErr) {
      logger.warn(`[customer-dedupe] red-dismiss digest notify failed (non-blocking): ${notifyErr.message}`);
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Merge undo (journal-backed revert — owner-initiated, no gate)
// ---------------------------------------------------------------------------

// Refuse-vs-skip policy for the revert's per-row ownership checks: money
// OWNERSHIP must never be partially reverted — if ANY recorded row in a
// financially-relevant table (invoices, payments, the credit ledger, saved
// payment methods) no longer points at the winner (or was journaled
// count-only), the whole revert refuses and the split is a hand job from the
// journal snapshot. These tables are also verified under SELECT ... FOR
// UPDATE and their reverse-repoints must move EXACTLY the planned row count
// (any shortfall rolls the whole transaction back) — a plain READ COMMITTED
// select-then-update could otherwise verify rows that move on before the
// update lands. Everything else (call logs, notifications, leads, derived
// snapshot rows, ...) is history/derived data where a row that moved on is
// skipped and reported — a partial revert there is strictly better than
// refusing the whole undo.
const REVERT_FINANCIAL_TABLES = new Set([
  'invoices', 'payments', 'customer_credit_ledger', 'payment_methods',
  // The rest of the service's own billing blockers (AUTO_BLOCKER_TABLES):
  // deposits and card holds move real held money, prepay terms drive the
  // annual biller, and an assigned discount changes what invoices charge —
  // all repoint with plain uuid `id` PKs + customer_id, so they verify
  // under FOR UPDATE and refuse on drift exactly like invoices/payments.
  'estimate_deposits', 'estimate_card_holds', 'annual_prepay_terms', 'customer_discounts',
  // A payment plan is the homeowner-scoped arrangement that pauses an
  // invoice's collection path (admin-invoices.js) — an unverifiable or
  // moved-on plan must refuse, never skip, or a winner-owned plan keeps
  // governing the restored loser's invoice. Plain uuid `id` PK +
  // customer_id (20260530000001), so the standard machinery applies.
  'payment_plans',
  // A dunning follow-up sequence drives its invoice's collection path and
  // is UPDATED IN PLACE by the follow-up worker (status/step/anchor
  // advances) — so a journaled sequence must verify under FOR UPDATE,
  // refuse post-merge touches and count-only journals, and reverse-repoint
  // exactly (r17 pre-push P1): without the lock, a worker mid-send could
  // move the sequence between verification and repoint. Plain uuid `id`
  // PK + customer_id + invoice_id, timestamps(true, true)
  // (20260414000032). UNJOURNALED sequences on a journaled invoice are the
  // separate finalization gap covered by the invoice-child probe below.
  'invoice_followup_sequences',
  // Money Stripe ACTUALLY COLLECTED when the ordinary payment insert
  // failed (20260429000005) — the reconciliation record for a real charge,
  // carrying customer_id + invoice_id. Splitting it from its invoice (or
  // skipping an unverifiable row) leaves a settled charge attributed to a
  // different customer than the invoice it paid (r23). Plain uuid `id` PK
  // + customer_id, timestamps(true, true) — standard machinery applies.
  'stripe_orphan_charges',
]);

// Comms-CONSENT tables where a MISSING row semantically means "allowed":
// recipient_optin has a composite PK (customer_id, phone_key) and no id
// column, so its repoints always journal count-only — and a skipped
// restoration there doesn't merely lose history, it WIDENS consent
// (recipient-optin.js: no row = grandfathered/allowed, so a pending or
// declined contact would start receiving texts after the split). Count-only
// journal records for these tables REFUSE the undo exactly like the
// financial set. Add future composite-PK consent tables here.
// service_contact_notification_prefs (contact login, GATE_CONTACT_LOGIN) is the
// same shape: PK (customer_id, phone_key), and a missing row means "whatever
// the account sends" — a contact's declined purpose would resume after a
// split that skipped the row (codex #6363 r12 P1).
const CONSENT_CRITICAL_TABLES = new Set(['recipient_optin', 'service_contact_notification_prefs']);
const CONSENT_TABLE_NOUNS = {
  recipient_optin: 'recipient opt-in record(s)',
  service_contact_notification_prefs: "on-location contact notification choice(s)",
};

// Non-financial tables whose JOURNALED rows are still activity-checked,
// because completing/accepting/signing one MINTS winner-owned children the
// undo would otherwise leave behind: a completed visit stamps an invoice
// for svc.customer_id (admin-dispatch), an accepted estimate mints a card
// hold, a deposit, and a booked visit, and a signed/cancelled contract
// writes customer_contract_events audit rows (contracts-public.js). In all
// three the state change is an UPDATE to the journaled row, so its
// updated_at is the signal (each verified to carry updated_at in
// TABLE_TIMESTAMP_COLUMNS). Terminal-status transitions matter here
// precisely BECAUSE the identity-surface probes exclude terminal rows.
const ACTIVITY_CHECKED_TABLES = new Set(['scheduled_services', 'estimates', 'customer_contracts',
  // r28: lead conversion stamps updated_at and mints a visit — a journaled
  // lead converted since the merge must refuse, not silently repoint back.
  'leads',
  // r41: executing a health-alert action stamps the alert's updated_at and
  // mints kept-owner side effects (interactions, retention credits, a comp
  // visit) — a journaled alert acted on since the merge must refuse.
  'customer_health_alerts',
  // A home note only the archived customer had moves with the plain sweep; staff who then rewrite it for the kept
  // customer stamp updated_at, and the undo must not carry that edited text back to the restored profile.
  'home_notes',
  // Who is who at a home: a role changed for the kept customer since the merge must not go back to the restored one.
  'home_people',
  // Moving rows can accumulate post-merge service requests, estimates, or to_property_id on winner.
  'customer_moves']);
// Tables whose moved-back rows an undo stamps as changed, so a writer holding an old read fails. A tie to a home has no such
// reader (its writers lock both customers first), so it keeps its own time and an older merge can still be undone.
const STAMPED_BY_UNDO = new Set([...ACTIVITY_CHECKED_TABLES].filter((table) => table !== 'home_people'));

// The undo's email-clear guard probes every surface that delivers to a
// denormalized copy of the customer email. This table MIRRORS the canonical
// registry in server/services/customer-email-fanout.js (:108-244 — leads,
// open estimates incl. 'sending', active automation enrollments, queued
// template runs, pending automation intent markers, referral promoters, billing prefs, open contracts, pending
// booking follow-ups, newsletter subscribers). That module exports functions
// and a disclosure string, not a machine-readable surface list, so the
// mirror is BY HAND: extend BOTH in the same commit (same rule as its own
// EMAIL_FANOUT_DISCLOSURE). Each entry: winner-link column (linkValue maps
// the id — template runs store recipient_id as text), the email column, and
// the "still delivers" predicate, matched to the fan-out's own filters.
const EMAIL_BOUND_SURFACES = [
  {
    table: 'leads',
    emailColumn: 'email',
    linkColumn: 'customer_id',
    active: (q) => q.whereNull('deleted_at')
      .where((w) => w.whereNull('status').orWhereNotIn('status', ['won', 'lost', 'disqualified', 'duplicate', 'unresponsive', 'handled'])),
    label: 'open lead(s)',
    carriesName: true,
  },
  {
    table: 'estimates',
    emailColumn: 'customer_email',
    linkColumn: 'customer_id',
    active: (q) => q.whereIn('status', ['draft', 'scheduled', 'sending', 'sent', 'viewed', 'send_failed'])
      .whereNull('archived_at'),
    label: 'open estimate(s)',
    carriesName: true,
  },
  {
    table: 'automation_enrollments',
    emailColumn: 'email',
    linkColumn: 'customer_id',
    active: (q) => q.where({ status: 'active' }),
    label: 'active automation enrollment(s)',
    carriesName: true,
  },
  {
    table: 'email_template_automation_runs',
    emailColumn: 'recipient_email',
    linkColumn: 'recipient_id',
    linkValue: (id) => String(id),
    // Lead-attributed runs (r21): the executor preserves a lead UUID in
    // recipient_id, but a linked lead's run still delivers the CUSTOMER's
    // sequence — the probe must follow leads.customer_id, or a queued
    // winner-linked lead run to the inherited email is invisible here.
    linkWhere: (q, winnerId, conn) => {
      q.where('recipient_id', String(winnerId))
        .orWhereIn('recipient_id', conn('leads').select(conn.raw('id::text')).where({ customer_id: winnerId }));
    },
    // 'running' included (r25): a worker claims the run as 'running' and
    // then SENDS to the stored recipient_email — a claimed-but-unsent row
    // is still a live delivery the undo must wait out.
    active: (q) => q.whereIn('status', ['queued', 'scheduled', 'retry_scheduled', 'running']),
    label: 'queued template send(s)',
    carriesName: true,
  },
  {
    // Pending email-template-automation INTENT markers (#5154, codex P1
    // round 7) — the step BEFORE a queued run: a 'pending' marker replays
    // through the executor later and delivers to the payload's own
    // customer_email snapshot (the executor looks a live address up only
    // when the payload has none). customer-email-fanout.js retargets these
    // (same commit rule as every other surface here), so an undo clearing
    // the merged-in email must see them exactly like queued runs. Linkage
    // and address live in the jsonb payload (payload.customer_id /
    // payload.customer_email, the fan-out's own predicates); the payload
    // carries no name. Only 'pending' delivers again — processed and
    // unrecoverable markers are history.
    table: 'email_template_automation_intents',
    emailColumn: "payload->>'customer_email'",
    linkWhere: (q, winnerId) => {
      q.whereRaw("payload->>'customer_id' = ?", [String(winnerId)]);
    },
    active: (q) => q.where('status', 'pending'),
    label: 'pending automation intent(s)',
    carriesName: false,
  },
  {
    // first_touch_holds.held_email is a LIVE delivery target (r23 — the
    // merged #3084 lane): pending/releasing rows later release the
    // new_lead drip and newsletter DOI to that stored address, and the
    // correction fanout retargets this table. An unreleased hold at the
    // merged-in email must block the undo's email clear exactly like a
    // queued send. 'blocked' is the DNC terminal and 'released' rows are
    // history — neither delivers again.
    table: 'first_touch_holds',
    emailColumn: 'held_email',
    linkColumn: 'customer_id',
    active: (q) => q.whereIn('status', ['pending', 'releasing']),
    label: 'held first-touch send(s)',
    carriesName: false,
  },
  {
    table: 'referral_promoters',
    emailColumn: 'customer_email',
    linkColumn: 'customer_id',
    active: (q) => q,
    label: 'referral promoter row(s)',
    carriesName: true,
  },
  {
    table: 'notification_prefs',
    emailColumn: 'billing_email',
    linkColumn: 'customer_id',
    active: (q) => q,
    label: 'billing email preference(s)',
    carriesName: false,
  },
  {
    table: 'customer_contracts',
    emailColumn: 'recipient_email',
    linkColumn: 'customer_id',
    active: (q) => q.whereNotIn('status', ['signed', 'cancelled', 'voided']),
    label: 'open contract(s)',
    carriesName: true,
  },
  {
    table: 'booking_intents',
    emailColumn: 'email',
    linkColumn: 'customer_id',
    active: (q) => q.whereRaw('followup_email_sent IS NOT TRUE')
      .whereRaw('suppressed IS NOT TRUE')
      .whereNull('converted_at'),
    label: 'pending booking follow-up(s)',
    carriesName: true,
  },
  {
    table: 'newsletter_subscribers',
    emailColumn: 'email',
    linkColumn: 'customer_id',
    // PENDING counts too (fanout-canonical — customer-email-fanout.js
    // moves pending rows and re-sends their DOI confirmation): a pending
    // subscriber's emailed confirmation link is a live bearer token, so
    // clearing the email out from under it strands a signup mid-opt-in.
    // Unsubscribed rows have no future deliveries and stay out.
    active: (q) => q.whereIn('status', ['active', 'pending']),
    label: 'active/pending newsletter subscription(s)',
    carriesName: true,
  },
];

// Winner backfills the generic clearing loop must NOT touch: the Stripe id
// has its own provably-still-there guard, and is_primary_profile is a
// boolean demotion, not a null-out.
const REVERT_BACKFILL_CLEAR_EXCLUDED = new Set(['stripe_customer_id', 'is_primary_profile']);

// "Unchanged since the merge" comparison for backfilled winner fields. DB
// reads can restringify numerics ('65.00' vs 65), so numeric-looking values
// compare numerically.
function backfillValueUnchanged(current, recorded) {
  if (current === recorded) return true;
  if (current === null || current === undefined || recorded === null || recorded === undefined) return false;
  // A jsonb column (service_preferences, #5467) compares by content with keys
  // sorted — String() of two objects is always '[object Object]'.
  const plainObject = (v) => typeof v === 'object' && !(v instanceof Date);
  if (plainObject(current) || plainObject(recorded)) {
    const canon = (v) => JSON.stringify(typeof v === 'string' ? JSON.parse(v) : v, (k, val) => (
      val && typeof val === 'object' && !Array.isArray(val)
        ? Object.fromEntries(Object.keys(val).sort().map((key) => [key, val[key]]))
        : val));
    try { return canon(current) === canon(recorded); } catch { return false; }
  }
  if (String(current) === String(recorded)) return true;
  const a = Number(current);
  const b = Number(recorded);
  return String(current).trim() !== '' && String(recorded).trim() !== ''
    && Number.isFinite(a) && Number.isFinite(b) && a === b;
}

function parseJsonb(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

// ---------------------------------------------------------------------------
// UNDO CONTRACT (r8): the undo reverts ONLY UNTOUCHED merges. When any
// probed surface shows activity on either customer since the merge, the
// undo REFUSES (409, zero writes) instead of reasoning about how to unwind
// it — restoration finesse is reserved for state the journal recorded.
// "Activity" on a probed surface means:
//   - a row OUTSIDE the journaled repoint set — regardless of created_at
//     when the surface's rows can be UPDATED in place by soft-pointer
//     writers (an old booking intent re-captured post-merge keeps its old
//     created_at), or scoped to created/updated-since-merge for surfaces
//     where old rows legitimately pre-exist (the winner's own invoices);
//   - a JOURNALED row whose updated_at moved past the merge (the merge
//     itself never touches updated_at on plain repoints, and same-
//     transaction stamps share the merge's transaction timestamp, so
//     strictly-greater means someone touched it afterwards).
// ---------------------------------------------------------------------------
// Which timestamp columns each probed table ACTUALLY has — verified column
// by column against each table's migration. Selecting a column a table does
// not have raises undefined_column even when no rows match, and the probe
// catches convert that into a 409, so a wrong entry here silently makes a
// whole class of merges non-revertible (exactly the r9 regression:
// customer_credit_ledger has only created_at, so an unconditional
// updated_at select 409'd EVERY invoice-bearing merge).
//
// SEMANTICS when a column is absent:
//   no updated_at  — in-place updates are undetectable on that table, so
//                    presence-outside-the-journal is the only activity
//                    signal there (the default mode already does this).
//   no created_at  — age is unknowable, so sinceOnly cannot exempt
//                    pre-merge rows; countActivityRows falls back to
//                    counting presence (fail closed, never fail open).
//
// ANY table added to a probe list MUST get an entry here (verified against
// its migration, not assumed) — the fallback is deliberately minimal.
const TABLE_TIMESTAMP_COLUMNS = {
  // knex timestamps(true, true) or an explicit created/updated pair.
  invoices: ['created_at', 'updated_at'],
  payments: ['created_at', 'updated_at'],
  payment_methods: ['created_at', 'updated_at'],
  payment_plans: ['created_at', 'updated_at'],
  annual_prepay_terms: ['created_at', 'updated_at'],
  estimate_deposits: ['created_at', 'updated_at'],
  estimate_card_holds: ['created_at', 'updated_at'],
  scheduled_services: ['created_at', 'updated_at'],
  leads: ['created_at', 'updated_at'],
  estimates: ['created_at', 'updated_at'],
  automation_enrollments: ['created_at', 'updated_at'],
  email_template_automation_runs: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260928220000.
  email_template_automation_intents: ['created_at', 'updated_at'],
  notification_prefs: ['created_at', 'updated_at'],
  customer_contracts: ['created_at', 'updated_at'],
  booking_intents: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260414000032.
  invoice_followup_sequences: ['created_at', 'updated_at'],
  newsletter_subscribers: ['created_at', 'updated_at'],
  customer_properties: ['created_at', 'updated_at'],
  // explicit pair (20261127134200): the staff note's last edit stamp.
  home_notes: ['created_at', 'updated_at'],
  home_people: ['created_at', 'updated_at'],
  // created_at ONLY (20260617120000, 20260401000107, 20260424000014,
  // 20260511000002) — append-only ledgers/authorizations/audit rows; no
  // in-place update to detect.
  customer_credit_ledger: ['created_at'],
  customer_discounts: ['created_at'],
  payment_method_consents: ['created_at'],
  customer_contract_events: ['created_at'],
  // updated_at ONLY (20260401000054 — its creation stamp is enrolled_at).
  referral_promoters: ['updated_at'],
  // timestamps(true, true) — 20260723000004.
  recipient_optin: ['created_at', 'updated_at'],
  // explicit created_at/updated_at (20261020120000) — a contact's own choices.
  service_contact_notification_prefs: ['created_at', 'updated_at'],
  // explicit created_at/updated_at (20260730000030) — the first-touch hold
  // ledger; its updated_at doubles as the release-claim fence stamp.
  first_touch_holds: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260429000005; money-reconciliation records.
  stripe_orphan_charges: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260515000003.
  invoice_attachments: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260401000078.
  appointment_reminders: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260705010060.
  termite_bonds: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260716000001; /secure/:token bearer state.
  appointment_card_requests: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260530000021; public-token outline state.
  service_outline_packets: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260423000008; public report tokens.
  projects: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260520000002; report-rating scores.
  pest_pressure_scores: ['created_at', 'updated_at'],
  // created_at ONLY for review_requests (r34): the ORIGINAL migration
  // (20260401000068) created the table without updated_at and the later
  // compatibility branch (20260401000083) adds business columns only — a
  // prod DB on the legacy shape would 42703 on an updated_at select.
  review_requests: ['created_at'],
  // timestamps(true, true) — 20260401000004.
  satisfaction_responses: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260714000042; liveness = resolved_at NULL.
  stripe_invoice_charge_attempts: ['created_at', 'updated_at'],
  // explicit pair — 20260626000021; timestamps(true,true) — 20260516000001/2, 20260401000048.
  review_sequences: ['created_at', 'updated_at'],
  service_report_deliveries: ['created_at', 'updated_at'],
  service_report_events: ['created_at', 'updated_at'],
  self_booked_appointments: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260401000009.
  document_share_links: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260601000006.
  review_incentive_payouts: ['created_at', 'updated_at'],
  // timestamps(true, true) — 20260711000010 / 20260623000001.
  customer_cards: ['created_at', 'updated_at'],
  lawn_water_intake_snapshots: ['created_at', 'updated_at'],
  // explicit created_at/updated_at — 20260612000001; timestamps(true, true)
  // — 20260613000031 / 20260401000093.
  estimate_actuals: ['created_at', 'updated_at'],
  google_ads_conversion_uploads: ['created_at', 'updated_at'],
  customer_health_alerts: ['created_at', 'updated_at'],
  // created_at ONLY — 20260401000020 (the compliance-enhanced migration
  // adds DACS fields, never updated_at).
  property_application_history: ['created_at'],
  // explicit pair — 20260624000100.
  tree_shrub_assessments: ['created_at', 'updated_at'],
  // created_at ONLY — 20260401000073.
  job_costs: ['created_at'],
  // timestamps(true, true) — 20260401000069; explicit pair — 20260401000072.
  expenses: ['created_at', 'updated_at'],
  lawn_assessments: ['created_at', 'updated_at'],
  // 20261102120000: explicit created_at/updated_at.
  customer_moves: ['created_at', 'updated_at'],
  // 20261124170000: created_at only (no updated_at).
  visit_text_recipients: ['created_at'],
  // 20261105030000: explicit created_at/updated_at.
  multi_home_discount_applications: ['created_at', 'updated_at'],
  // 20260930010000: timestamps(true, true).
  customer_dunning_schedules: ['created_at', 'updated_at'],
};

function activityColumnsFor(table) {
  return TABLE_TIMESTAMP_COLUMNS[table] || [];
}

function countActivityRows(rows, {
  keyColumn = 'id', journaledIds, mergeAt, sinceOnly = false, table = null,
}) {
  // sinceOnly needs created_at to exempt pre-merge rows; without it every
  // matching row counts (fail closed).
  if (sinceOnly && table && !activityColumnsFor(table).includes('created_at')) {
    sinceOnly = false;
  }
  return countActivityRowsInner(rows, { keyColumn, journaledIds, mergeAt, sinceOnly });
}

function countActivityRowsInner(rows, { keyColumn = 'id', journaledIds, mergeAt, sinceOnly = false }) {
  const after = (v) => Boolean(mergeAt && v && new Date(v).getTime() > new Date(mergeAt).getTime());
  let n = 0;
  for (const row of rows) {
    if (journaledIds.has(row[keyColumn])) {
      if (after(row.updated_at)) n += 1;
    } else if (!sinceOnly || after(row.created_at) || after(row.updated_at)) {
      n += 1;
    }
  }
  return n;
}

// "Still the merge-written value" comparison for directly-applied winner
// fields (autopay). Timestamps round-trip through the journal's JSON as ISO
// strings while knex reads them back as Date objects — when both sides parse
// as instants, compare the instants.
function mergeWrittenValueUnchanged(current, applied) {
  if (backfillValueUnchanged(current, applied)) return true;
  if (current === null || current === undefined || applied === null || applied === undefined) return false;
  const ta = current instanceof Date ? current.getTime() : Date.parse(current);
  const tb = applied instanceof Date ? applied.getTime() : Date.parse(applied);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta === tb;
}

/**
 * Record the customer_properties row the link-as-property flow created AFTER
 * the merge transaction committed, so the revert can remove it (the address
 * belongs to the restored loser again). One atomic jsonb_set — either the
 * journal knows about the property or the write fails whole; propertyId null
 * records "link flow completed, nothing created" (deduped / no address).
 * The revert REFUSES link-as-property merges whose journal lacks this key,
 * so a failed call here leaves the merge non-revertible, never half-recorded.
 */
async function recordLinkedProperty({ journalId, propertyId = null }) {
  await db('customer_merge_journal')
    .where({ id: journalId })
    .update({
      repointed_ids: db.raw(
        `jsonb_set(coalesce(repointed_ids, '{}'::jsonb), '{linked_property_id}',
           coalesce(to_jsonb(?::text), 'null'::jsonb))`,
        [propertyId],
      ),
    });
}

/**
 * Revert a journaled merge: un-retire the loser from its snapshot, repoint
 * the recorded row ids back, move a transferred Stripe id back ONLY when it
 * provably still sits on the winner, stamp undone_at/undone_by, one admin
 * bell. Repoints OWNERSHIP records only — never touches Stripe itself and
 * never creates or modifies charges. Refusals throw with statusCode 409 and
 * a human-readable reason.
 */
async function verifyPostMergeDunningSafety(trx, { winnerId, loserId, mergeAt, journaledIdsFor, refuse }) {
  try {
    const openSchedules = await trx('customer_dunning_schedules')
      .whereIn('customer_id', [winnerId, loserId])
      .whereIn('status', ['active', 'held', 'paused', 'autopay_hold'])
      .select(['id', ...activityColumnsFor('customer_dunning_schedules')]);
    const activeDunning = countActivityRows(openSchedules, {
      journaledIds: journaledIdsFor('customer_dunning_schedules'), mergeAt, sinceOnly: true, table: 'customer_dunning_schedules',
    });
    if (activeDunning) {
      refuse('An overdue reminder schedule was opened or updated after this merge — release it before undoing this merge');
    }
  } catch (e) {
    if (e && e.statusCode === 409) throw e;
    if (e && e.code !== '42P01') refuse(`Cannot verify customer_dunning_schedules (${e.message}) — refusing to revert`);
  }
}

async function hasPostMergeFamilyDiscountApplication(trx, winnerId, mergeAt) {
  try {
    const row = await trx('multi_home_discount_applications')
      .where((q) => q.where('source_customer_id', winnerId).orWhere('target_customer_id', winnerId))
      .where((q) => q.where('created_at', '>', mergeAt).orWhere('updated_at', '>', mergeAt).orWhere('applied_at', '>', mergeAt))
      .first('id');
    return !!row;
  } catch (e) {
    if (e && e.code === '42P01') return false;
    throw e;
  }
}

async function verifyPostMergeFamilySafety(trx, { winnerId, loserId, mergeAt, recorded, refuse }) {
  const movedFamilyIds = recorded?.tables?.['multi_home_family_members.customer_id'];
  if (!Array.isArray(movedFamilyIds) || !movedFamilyIds.length) return;
  try {
    const winnerMember = await trx('multi_home_family_members')
      .where({ customer_id: winnerId })
      .first('id', 'family_id', 'linked_at');
    if (!winnerMember) {
      refuse('Same-family membership was removed after this merge — reconcile family links by hand before undoing');
    }
    const postMergeLink = await trx('multi_home_family_members')
      .where({ family_id: winnerMember.family_id })
      .where('linked_at', '>', mergeAt)
      .first('id');
    if (postMergeLink) {
      refuse('Same-family membership changed after this merge — unlink or reconcile family members by hand before undoing');
    }
    const postMergeAudit = await trx('audit_log')
      .whereIn('action', ['multi_home_family_link', 'multi_home_family_unlink', 'multi_home_family.unlinked'])
      .where('created_at', '>', mergeAt)
      .where((q) => q.whereIn('resource_id', [winnerId, loserId])
        .orWhereRaw("metadata->>'familyId' = ?", [String(winnerMember.family_id)]))
      .first('id');
    if (postMergeAudit) {
      refuse('Same-family membership changed (link or unlink) after this merge — reconcile family members by hand before undoing');
    }
    if (await hasPostMergeFamilyDiscountApplication(trx, winnerId, mergeAt)) {
      refuse('A Multi-Home Discount application ran using this family membership after the merge — reconcile discounted series by hand before undoing');
    }
  } catch (e) {
    if (e && e.statusCode === 409) throw e;
    if (e && e.code !== '42P01') refuse(`Cannot verify multi_home_family_members (${e.message}) — refusing to revert`);
  }
}

async function verifyPostMergeMovesSafety(trx, { journaledIdsFor, refuse }) {
  const movedMoveIds = [...journaledIdsFor('customer_moves')];
  if (!movedMoveIds.length) return;
  try {
    const moveRows = await trx('customer_moves')
      .whereIn('id', movedMoveIds)
      .select('id', 'service_request_id', 'estimate_id', 'to_property_id');
    const jReqs = journaledIdsFor('service_requests');
    const jEsts = journaledIdsFor('estimates');
    const jProps = journaledIdsFor('customer_properties');
    for (const m of moveRows || []) {
      const unjournaled = (m.service_request_id && !jReqs.has(m.service_request_id))
        || (m.estimate_id && !jEsts.has(m.estimate_id))
        || (m.to_property_id && !jProps.has(m.to_property_id));
      if (unjournaled) {
        refuse('A moving record moved by this merge has linked requests, estimates, or properties outside the journal — reconcile by hand');
      }
    }
  } catch (e) {
    if (e && e.statusCode === 409) throw e;
    if (e && e.code !== '42P01') refuse(`Cannot verify customer_moves children (${e.message}) — refusing to revert`);
  }
}

async function verifyPostMergeFamilyAndDunningSafety(trx, ctx) {
  await verifyPostMergeDunningSafety(trx, ctx);
  await verifyPostMergeFamilySafety(trx, ctx);
  await verifyPostMergeMovesSafety(trx, ctx);
}

async function revertMerge({ journalId, performedBy, performedById }) {
  const refuse = (reason) => {
    const err = new Error(reason);
    err.statusCode = 409;
    throw err;
  };
  // Locked winner snapshot + applied patch, hoisted for the post-commit
  // contact audit event (backfilled loser contacts leaving the winner).
  let winnerBeforeUndo = null;
  let winnerPatchApplied = null;
  let undoLockedAt = null;
  const result = await db.transaction(async (trx) => {
    const journal = await trx('customer_merge_journal').where({ id: journalId }).forUpdate().first();
    if (!journal) refuse('Merge journal entry not found');
    if (journal.undone_at) refuse('This merge has already been undone');
    const snapshot = parseJsonb(journal.loser_snapshot);
    if (!snapshot || !snapshot.id) refuse('Journal has no loser snapshot — cannot revert');
    const recorded = parseJsonb(journal.repointed_ids);
    if (!recorded || !recorded.tables) {
      refuse('This merge predates row-level undo records and cannot be auto-reverted — restore by hand from the journal snapshot');
    }
    // A unique-collision handler folded/merged/dropped rows the journal has
    // no per-row record of — replaying the recorded repoints would restore
    // only part of the loser's data. Not auto-revertible.
    if (Array.isArray(recorded.collision_handlers) && recorded.collision_handlers.length) {
      refuse(`This merge folded colliding rows (${recorded.collision_handlers.join(', ')}) that cannot be split back apart automatically — restore by hand from the journal snapshot`);
    }
    // Irrigation weekly delivery identities rewritten without row-level
    // records cannot be restored exactly — refuse, never leave the winner's
    // customer-week record on rows the undo returns to the loser.
    const irrigationTriggerIds = recorded.irrigation_trigger_ids;
    if (irrigationTriggerIds && !Array.isArray(irrigationTriggerIds)) {
      refuse('irrigation weekly delivery identities were rewritten without row-level records — restore by hand from the journal');
    }
    // Link-as-property merges create the winner-owned property row AFTER the
    // merge transaction commits; if the journal never learned its id, an
    // undo would leave the restored loser's address duplicated on the
    // winner. Fail closed.
    const evidence = parseJsonb(journal.evidence) || {};
    if (evidence.via === 'admin_link_as_property' && !('linked_property_id' in recorded)) {
      refuse('The property row this merge created was never recorded in the journal — revert by hand');
    }
    // Shared by every activity probe below: the merge's timestamp and the
    // journaled key set for a given table (union of that table's recorded
    // per-row lists; count-only records contribute nothing — their tables
    // refuse or skip through their own paths).
    const mergeAt = journal.created_at || null;
    const journaledIdsFor = (table) => {
      const set = new Set();
      for (const [key, ids] of Object.entries(recorded.tables)) {
        if (key.startsWith(`${table}.`) && Array.isArray(ids)) {
          for (const id of ids) set.add(id);
        }
      }
      return set;
    };
    // ONE identity-surface probe for both the email and the name guards:
    // winner-linked rows on each surface (optionally narrowed to a specific
    // email), counted through the activity gate. Deliberately NO created_at
    // cut (untouched-merges contract): soft-pointer writers UPDATE old rows
    // in place — capture-intent re-captures an existing booking intent with
    // post-merge contact data while its created_at stays pre-merge — so any
    // matching row outside the journal is activity regardless of age, and a
    // JOURNALED row whose updated_at moved past the merge is too. Selects
    // only the timestamp columns each table actually has.
    const probeIdentitySurfaces = async ({ surfaces, emailLower, what }) => {
      const blockers = [];
      for (const probe of surfaces) {
        let rows = [];
        try {
          let query = trx(probe.table);
          // linkWhere (r21): a probe whose linkage is more than one
          // equality (the lead-attributed template runs) builds its own
          // grouped predicate; everything else keeps the plain equality.
          query = probe.linkWhere
            ? query.where(function linked() { probe.linkWhere(this, winnerId, trx); })
            : query.where(probe.linkColumn, probe.linkValue ? probe.linkValue(winnerId) : winnerId);
          query = query.select(['id', ...activityColumnsFor(probe.table)]);
          if (emailLower) query = query.whereRaw(`lower(${probe.emailColumn}) = ?`, [emailLower]);
          query = probe.active(query);
          rows = await query;
        } catch (e) {
          if (e && e.statusCode === 409) throw e;
          refuse(`Cannot verify ${probe.table} for ${what} (${e.message}) — refusing to revert`);
        }
        const found = countActivityRows(rows, {
          journaledIds: journaledIdsFor(probe.table), mergeAt, table: probe.table,
        });
        if (found) blockers.push(`${found} ${probe.label}`);
      }
      return blockers;
    };
    // payment_methods rows moved without their original default/autopay
    // flags journaled: restoring ownership but not the flags could leave
    // autopay charging the wrong card. Fail closed (billing continuity).
    const pmTableKeys = Object.keys(recorded.tables).filter((k) => k.startsWith('payment_methods.'));
    const pmFlags = recorded.payment_method_flags || null;
    for (const key of pmTableKeys) {
      const ids = recorded.tables[key];
      if (!Array.isArray(ids)) continue; // count-only — refused below as financial
      if (ids.length && (!pmFlags || ids.some((id) => !pmFlags[id]))) {
        refuse('Payment methods were moved without their default/autopay flags journaled — revert by hand (billing continuity)');
      }
    }
    const winnerId = journal.winner_customer_id;
    const loserId = journal.loser_customer_id;
    // Both customers' dunning keys (EXCLUSIVE, sorted), before the case
    // locks as in the forward merge: no promotion, claim or release of a
    // customer-level overdue reminder schedule runs while the journaled
    // invoices and sequences move back (customer-dunning/merge.js).
    await require('./customer-dunning/merge').lockForMergeUndo(trx, { winnerId, loserId });
    // The collections case lock for BOTH parties, same as the forward
    // merge (codex gh-r11): the undo repoints collection_cases back to the
    // restored customer while the dial surfaces promote/claim under this
    // lock — without it, the undo can move a case out from under a claim
    // in flight. Same deterministic sorted order as executeMerge; case
    // locks precede the comms lock in both directions, so the order
    // cannot invert.
    for (const custId of [winnerId, loserId].map(String).sort()) {
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['collections_case', custId],
      );
    }
    // A collection call mid-flight defers the undo (codex gh-r11), for the
    // same reason it defers the forward merge: a 'dialing' case is running
    // on policy, ledger, and call_log data for the pre-undo owner.
    let dialingCase = null;
    try {
      dialingCase = await trx('collection_cases')
        .whereIn('customer_id', [winnerId, loserId])
        .where({ current_state: 'dialing' })
        .first('id');
    } catch { dialingCase = null; } // pre-collections envs: no table, no defer
    if (dialingCase) {
      refuse('A collection call is in flight for one of these customers — retry the revert after it completes');
    }
    // COMPLETED collections activity since the merge blocks the undo too
    // (codex gh-r14): a call that already ran left its call_log and
    // contact-ledger rows on the post-merge winner — repointing the case
    // back would strand that history on the wrong customer, and the
    // restored customer's empty ledger would let the auto sweep re-dial
    // inside the 7-day spacing window. Fail closed; this undo is by hand.
    let collectionsActivity = null;
    try {
      collectionsActivity = await trx('collections_contact_ledger')
        .whereIn('customer_id', [winnerId, loserId])
        .where('occurred_at', '>', journal.created_at)
        .first('id');
      if (!collectionsActivity) {
        collectionsActivity = await trx('call_log')
          .where({ source: 'collections_voice' })
          .whereIn('customer_id', [winnerId, loserId])
          .where('created_at', '>', journal.created_at)
          .first('id');
      }
    } catch { collectionsActivity = null; } // pre-collections envs: no tables, no blocker
    if (collectionsActivity) {
      refuse('Collections contact happened after this merge (a call or ledger entry) — the case, call log, and ledger history must be separated by hand before this merge can be undone');
    }
    // FIRST lock after the journal row, BEFORE the customers rows (lock
    // order contract in utils/customer-comms-lock.js): every appointment
    // creator and the template-run executor take `customer-comms:<id>`
    // before touching the customer's row, so this undo's absence probes
    // (service contacts, identity surfaces, email queue) cannot miss a
    // concurrent uncommitted INSERT — the READ COMMITTED phantom that
    // parked this lane (r19 #4). Creators never lock the journal row, so
    // the journal → comms → customers order cannot cycle. The later
    // email/name-guard acquisitions of this same key are reentrant no-ops.
    // Same-family advisory lock BEFORE customer-comms lock (matches
    // multi-home-discount-apply.js worker lock order: family -> comms -> rows)
    // and post-merge dunning/family/move safety guards (P1-F2, P1-D1, P2-D1).
    await require('./multi-home-family').lockFamilyChanges(trx);
    await lockCustomerComms(trx, winnerId);
    await verifyPostMergeFamilyAndDunningSafety(trx, { winnerId, loserId, mergeAt, recorded, journaledIdsFor, refuse });
    // The invoice-issued-closeout gate lock, sorted, BEFORE the customer
    // rows (GitHub r7 P2 #4127) — the same reason as executeMerge: this undo
    // locks the customers first and later the journaled invoices FOR
    // UPDATE, while the closeout locks invoice → customer; the shared gate
    // serializes the two before either takes a row lock.
    for (const custId of [winnerId, loserId].map(String).sort()) {
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['invoice-issued-closeout', custId],
      );
    }
    const locked = await trx('customers').whereIn('id', [winnerId, loserId]).forUpdate().select('*');
    const winner = locked.find((r) => r.id === winnerId);
    const loserRow = locked.find((r) => r.id === loserId);
    // The undo's reconciliation reads each customer's visit and payer rows; take them (FOR SHARE) now,
    // after the customer rows and before any invoice row is written back.
    await require('./visit-linked-invoice-withdrawal').recordOwnerPlan(trx, { customerId: winnerId }, null, { lock: true });
    await require('./visit-linked-invoice-withdrawal').recordOwnerPlan(trx, { customerId: loserId }, null, { lock: true });
    if (!winner) refuse('The kept customer no longer exists');
    if (winner.deleted_at || winner.active === false) {
      refuse('The kept customer is inactive or deleted — reactivate it before undoing the merge');
    }
    // LIFO ordering (r20): undoing an OLDER merge while a newer non-undone
    // merge shares the winner would clear/restore fields the newer merge's
    // journal recorded against post-older-merge state (its winner_prior_*
    // entries and backfill baselines were captured on top of this merge's
    // writes) — the two undos would not compose. Newest-first only. Probed
    // AFTER the customers FOR UPDATE: a concurrent merge onto this winner
    // holds those row locks too, so it is either committed (visible here)
    // or blocked until this undo finishes.
    const newerActive = await trx('customer_merge_journal')
      .where({ winner_customer_id: winnerId })
      .whereNull('undone_at')
      .where('created_at', '>', journal.created_at)
      .whereNot({ id: journalId })
      .orderBy('created_at', 'desc')
      .first('id', 'created_at');
    if (newerActive) {
      refuse('A newer merge onto the kept customer has not been undone — undo merges newest-first (undo that one, then retry this one)');
    }
    if (!loserRow) refuse('The merged-away customer row was purged — cannot restore it');
    if (!loserRow.deleted_at) refuse('The merged-away customer is already live — nothing to undo');

    // Stripe drift + moved saved cards is a REFUSAL, not a skip: when the
    // journal records a transferred Stripe id that no longer sits on the
    // winner, the id cannot move back — but the recorded payment_methods
    // rows WOULD still repoint, leaving the restored customer holding saved
    // cards that reference a Stripe profile its row doesn't have. A
    // financially-relevant restoration that can't be exact refuses whole
    // (409, zero writes). Without moved cards the id is merely reported as
    // not restored (skip) below.
    const transferredStripe = recorded.stripe_transferred_id || null;
    const pmRowsRecorded = pmTableKeys.some((key) => {
      const ids = recorded.tables[key];
      return Array.isArray(ids) ? ids.length > 0 : true;
    });
    if (transferredStripe && winner.stripe_customer_id !== transferredStripe && pmRowsRecorded) {
      refuse("The kept customer's Stripe profile has changed since the merge, and saved payment methods were moved — repointing the cards back would leave them referencing a Stripe profile the restored customer no longer has; revert by hand");
    }
    // The mirror-image failure: the transferred Stripe id DID stay on the
    // winner, but the winner saved NEW payment methods after the merge —
    // rows not in the journaled repointed set, attached (per their
    // stripe_customer_id linkage) to the profile the undo would hand back
    // to the loser. Moving the id back would leave those winner-owned cards
    // referencing a Stripe customer the winner's row no longer has, and
    // autopay/card-on-file charges would strand. Financially-relevant
    // restoration can't be exact → refuse whole (409, zero writes). A
    // non-journaled card with a NULL stripe_customer_id is ambiguous
    // linkage — fail closed the same way. Nothing here touches Stripe
    // itself; the fix is to move/detach the new card in Stripe first.
    if (transferredStripe && winner.stripe_customer_id === transferredStripe) {
      const journaledPmIds = new Set();
      for (const key of pmTableKeys) {
        const ids = recorded.tables[key];
        if (Array.isArray(ids)) for (const id of ids) journaledPmIds.add(id);
      }
      // The winner's OWN pre-merge cards are exempt: in the derived-profile
      // case they legitimately sat on the transferred profile before the
      // merge, and the undo returns the winner to exactly that pre-merge
      // state — not a strand. Pre-upgrade journals lack the key (empty set)
      // and keep the conservative refusal.
      const winnerPremergePmIds = new Set(
        Array.isArray(recorded.winner_premerge_pm_ids) ? recorded.winner_premerge_pm_ids : [],
      );
      const winnerCards = await trx('payment_methods')
        .where({ customer_id: winnerId })
        .select('id', 'stripe_customer_id');
      const postMergeCards = winnerCards.filter((card) => !journaledPmIds.has(card.id)
        && !winnerPremergePmIds.has(card.id)
        && (!card.stripe_customer_id || card.stripe_customer_id === transferredStripe));
      if (postMergeCards.length) {
        refuse(`The kept customer saved ${postMergeCards.length} new payment method(s) on the transferred Stripe profile after the merge — moving the profile back to the restored customer would strand them; detach or move the new card(s) in Stripe first, then revert`);
      }
      // A transferred profile can also be CHARGED without any card ever
      // being saved (an invoice created and paid on it), so the card guard
      // above sees nothing while the profile accumulates the KEPT
      // customer's transaction history — handing it back to the restored
      // customer would hand over that history. invoices/payments carry no
      // stripe_customer_id column (only stripe_payment_intent_id —
      // 20260401000101), so the profile cannot be joined to directly;
      // the sound proxy is winner-owned billing ACTIVITY since the merge
      // while a transferred profile is in play. The winner's own pre-merge
      // billing is exempt (sinceOnly) and journaled rows are the loser's,
      // moving back with the undo.
      // NEW rows are identified by ID-SET DIFFERENCE against the journal's
      // winner_premerge_billing_ids snapshot when present (r23): created_at
      // defaults to transaction-START now(), so a payment whose transaction
      // began before the merge, blocked on the merge's customer row lock,
      // and committed after carries a PRE-merge timestamp the sinceOnly
      // heuristic would wrongly exempt. The snapshot was captured under the
      // merge's winner row lock, so it is exact. A null table entry means
      // the snapshot was over cap — fail closed. Pre-upgrade journals lack
      // the key entirely and keep the timestamp heuristic.
      const premergeBilling = recorded.winner_premerge_billing_ids || null;
      let winnerInvoiceIdsForAttempts = [];
      for (const table of ['invoices', 'payments']) {
        let rows = [];
        try {
          rows = await trx(table)
            .where({ customer_id: winnerId })
            .select(['id', ...activityColumnsFor(table)]);
        } catch (e) {
          refuse(`Cannot verify ${table} against the transferred Stripe profile (${e.message}) — refusing to revert`);
        }
        if (table === 'invoices') winnerInvoiceIdsForAttempts = rows.map((r) => r.id);
        let charged;
        if (premergeBilling && Object.prototype.hasOwnProperty.call(premergeBilling, table)) {
          if (premergeBilling[table] === null) {
            refuse(`The kept customer's ${table} were too numerous to snapshot at merge time — the transferred Stripe profile's activity cannot be verified; reconcile in Stripe and revert by hand`);
          }
          const premergeSet = new Set(premergeBilling[table]);
          const journaled = journaledIdsFor(table);
          // Two blocker classes (r25): NEW rows by exact id-set difference,
          // AND snapshotted pre-merge rows MUTATED since the merge
          // (updated_at — a pre-existing invoice can have the transferred
          // profile attached to its PaymentIntent post-merge without any
          // new row existing yet). The update check keeps the timestamp
          // heuristic's known trx-start residual; the id set closes the
          // insert case exactly.
          const mutatedAfter = (v) => Boolean(mergeAt && v && new Date(v).getTime() > new Date(mergeAt).getTime());
          charged = rows.filter((r) => !journaled.has(r.id)
            && (!premergeSet.has(r.id) || mutatedAfter(r.updated_at))).length;
        } else {
          charged = countActivityRows(rows, {
            journaledIds: journaledIdsFor(table), mergeAt, sinceOnly: true, table,
          });
        }
        if (charged) {
          refuse(`${charged} ${table} row(s) were created on the kept customer since the merge while it held the transferred Stripe profile — moving the profile back would hand its transaction history to the restored customer; reconcile in Stripe first, then revert`);
        }
      }
      // In-flight saved-card charges (r27): claimInvoiceSavedCardCharge
      // commits a durable claim WITHOUT touching the invoice row, and the
      // charge path has already captured stripeCustomerId — returning the
      // profile while a claim is unresolved would land the kept customer's
      // charge on the restored customer's Stripe profile. The partial
      // index's own definition of live: resolved_at IS NULL and status
      // claimed/ambiguous.
      if (winnerInvoiceIdsForAttempts.length) {
        let unresolvedAttempts = 0;
        try {
          const attemptRow = await trx('stripe_invoice_charge_attempts')
            .whereIn('invoice_id', winnerInvoiceIdsForAttempts)
            .whereNull('resolved_at')
            .whereIn('status', ['claimed', 'ambiguous'])
            .count('id as n')
            .first();
          unresolvedAttempts = Number(attemptRow?.n || 0);
        } catch (e) {
          refuse(`Cannot verify in-flight saved-card charge attempts (${e.message}) — refusing to revert`);
        }
        if (unresolvedAttempts) {
          refuse(`${unresolvedAttempts} saved-card charge attempt(s) on the kept customer's invoices are still unresolved — a charge is mid-flight on the transferred Stripe profile; let it settle, then revert`);
        }
      }
    }

    // Verification pass BEFORE any write: every recorded row must still point
    // at the winner, or it is state that moved on since the merge.
    const skipped = [];
    const plans = [];
    for (const [key, ids] of Object.entries(recorded.tables)) {
      const dot = key.indexOf('.');
      const table = key.slice(0, dot);
      const column = key.slice(dot + 1);
      if (!table || !column) continue;
      if (!Array.isArray(ids)) {
        // Count-only record (no plain id PK / over cap / mid-merge race).
        if (REVERT_FINANCIAL_TABLES.has(table)) {
          refuse(`${table} rows were repointed without row-level records — revert by hand from the journal`);
        }
        // Consent tables refuse too: skipping a recipient_optin restoration
        // doesn't lose history, it WIDENS consent — the table's semantics
        // treat a missing row as "allowed", so a pending/declined contact
        // left on the winner would start receiving texts after the split.
        if (CONSENT_CRITICAL_TABLES.has(table)) {
          refuse(`${table} rows (comms consent — a missing row means "allowed to text") were repointed without row-level records and cannot be exactly restored — revert by hand from the journal`);
        }
        skipped.push({ key, reason: 'no_row_ids_recorded' });
        continue;
      }
      if (!ids.length) continue;
      // Non-`id` PKs (REPOINT_PK_COLUMNS) verify and repoint by their real
      // key column — the journal recorded those keys at merge time.
      const pkColumn = REPOINT_PK_COLUMNS[table] || 'id';
      const isFinancial = REVERT_FINANCIAL_TABLES.has(table);
      let stillOnWinner = [];
      try {
        // Financial rows verify under FOR UPDATE so nothing can move them
        // between this check and the reverse repoint below; the repoint's
        // affected-count check is the belt to this suspender. They also
        // read updated_at: a journaled financial row TOUCHED since the
        // merge is activity, and moving it back would unwind state the
        // touch depends on (untouched-merges contract).
        //
        // ACTIVITY_CHECKED_TABLES rows take the SAME lock (r16): their
        // terminal transitions MINT children — an estimate accept holds a
        // card, may take a deposit, and books a visit (estimate-public.js
        // accept transaction), a completed visit stamps an invoice
        // (admin-dispatch), a signed/cancelled contract appends event rows
        // (contracts-public.js). Without the lock, a transition could
        // COMMIT between this probe and the reverse repoint below: the
        // updated_at check and the minted-children probes further down all
        // read clean, then the repoint strands the freshly minted
        // winner-owned children. LOCK ORDERING: none of those writers take
        // an explicit FOR UPDATE on the row first — but their state change
        // is an UPDATE to this same row, and an UPDATE takes the identical
        // row lock, so the two serialize either way: the transition either
        // commits FIRST (its updated_at bump / minted children trip the
        // probes below and the undo refuses) or it BLOCKS here until this
        // undo commits and then re-evaluates its own WHERE guards against
        // the repointed row (estimate acceptance additionally 409s on its
        // updated_at compare-and-swap). Neither side can deadlock: the
        // writers hold no lock this transaction ever requests before their
        // row UPDATE.
        let verifyQuery = trx(table).whereIn(pkColumn, ids).where(column, winnerId);
        // Activity-checked tables read their REAL timestamp columns only
        // (TABLE_TIMESTAMP_COLUMNS) — selecting one a table lacks would
        // 409 the whole undo.
        const activityChecked = isFinancial || ACTIVITY_CHECKED_TABLES.has(table);
        if (activityChecked) verifyQuery = verifyQuery.forUpdate();
        const verified = await verifyQuery.select(
          activityChecked ? [pkColumn, ...activityColumnsFor(table)] : [pkColumn],
        );
        if (activityChecked) {
          const touched = countActivityRows(verified, {
            keyColumn: pkColumn, journaledIds: new Set(ids), mergeAt, table,
          });
          if (touched) {
            refuse(`${touched} ${table} row(s) recorded by this merge were updated after it — the undo reverts only untouched merges; reconcile them by hand`);
          }
        }
        stillOnWinner = verified.map((r) => r[pkColumn]);
      } catch (e) {
        if (e && e.statusCode === 409) throw e;
        if (isFinancial) {
          refuse(`Cannot verify ${table} ownership (${e.message}) — refusing to revert`);
        }
        skipped.push({ key, reason: `verify_failed: ${e.message}`, count: ids.length });
        continue;
      }
      const moved = ids.length - stillOnWinner.length;
      if (moved > 0) {
        if (REVERT_FINANCIAL_TABLES.has(table)) {
          refuse(`${moved} ${table} row(s) no longer belong to the kept customer — state has moved on; revert by hand`);
        }
        skipped.push({ key, reason: 'rows_changed_since_merge', count: moved });
      }
      if (stillOnWinner.length) plans.push({ key, table, column, pkColumn, ids: stillOnWinner });
    }

    // Child financial rows acquired by a journaled INVOICE since the merge:
    // a payment recorded against an invoice this undo moves back stays
    // winner-owned (payments repoint by customer_id, and an unjournaled one
    // is not in the plans), so the invoice would land on the restored
    // customer while the money that settled it sits on the kept one. Probed
    // HERE, in the pre-write pass, so no repoint ordering can defeat it.
    // Linkage per table (verified against the schema):
    //   payments — NO invoice_id column; invoices are referenced through
    //     metadata jsonb (invoice_id / dispute_invoice_id /
    //     waves_invoice_id), exactly as invoice.js resolves applied money.
    //   customer_credit_ledger — real invoice_id column.
    //   payment_plans — real invoice_id column (20260530000001). Plan
    //     creation locks the invoice but does NOT update it, so neither
    //     the invoice-drift check nor payment_plans' own
    //     REVERT_FINANCIAL_TABLES membership sees a plan created for a
    //     journaled invoice after the merge (an unjournaled plan is not in
    //     the plans set at all) — yet that plan governs the invoice's
    //     collection path wherever the invoice lands.
    //
    // SERIALIZATION vs concurrent settlement (no extra lock needed): the
    // verification pass above already took FOR UPDATE on every journaled
    // invoice, and stripe-webhook.js's succeeded-PI handler locks the same
    // invoice row FOR UPDATE before touching it. So either it commits
    // first and this probe sees its payment (refusing), or it blocks here
    // and — because it reads the invoice's owner from that POST-lock row,
    // never its pre-lock copy — inserts the payment against whoever owns
    // the invoice after this undo commits. Settlement is never blocked
    // into failure by a lock we introduce.
    // (annual_prepay_terms also keys on invoices; its journaled rows are
    // covered by the drift refusal above, and an unjournaled term cannot be
    // created against a merged-in invoice outside the prepay purchase flow,
    // which writes billing artifacts the activity gates catch. payment_plans
    // looked covered the same way in r9 — it was NOT: plan creation touches
    // nothing the gates watch, hence its probe below.)
    const journaledInvoiceIds = [...journaledIdsFor('invoices')];
    if (journaledInvoiceIds.length) {
      const invoiceChildProbes = [
        {
          table: 'payments',
          query: (q) => q.whereRaw(
            "(metadata::jsonb ->> 'invoice_id' = ANY(?) OR metadata::jsonb ->> 'dispute_invoice_id' = ANY(?) OR metadata::jsonb ->> 'waves_invoice_id' = ANY(?))",
            [journaledInvoiceIds, journaledInvoiceIds, journaledInvoiceIds],
          ),
          label: 'payment(s)',
        },
        {
          table: 'customer_credit_ledger',
          query: (q) => q.whereIn('invoice_id', journaledInvoiceIds),
          label: 'credit-ledger entr(ies)',
        },
        {
          table: 'payment_plans',
          query: (q) => q.whereIn('invoice_id', journaledInvoiceIds),
          label: 'payment plan(s)',
        },
        // Dunning follow-up sequences (r17): invoice finalization calls
        // scheduleForInvoice(invoiceId) even when its guarded invoice
        // UPDATE didn't win (invoice.js — the call sits OUTSIDE the
        // `if (updated)` block), so a post-merge sequence can appear for a
        // journaled invoice while the invoice row itself never moves — no
        // updated_at drift, nothing the other gates watch. The sequence
        // pauses/drives the invoice's collection path, so moving the
        // invoice back while a winner-side sequence keeps dunning it splits
        // collection state across customers. Linkage verified against
        // 20260414000032: invoice_id uuid FK (unique — one sequence per
        // invoice), timestamps(true, true).
        {
          table: 'invoice_followup_sequences',
          query: (q) => q.whereIn('invoice_id', journaledInvoiceIds),
          label: 'dunning follow-up sequence(s)',
          consequence: 'undoing would separate the invoice from the follow-up sequence dunning it',
        },
        // Orphan charges (r23): stripe-webhook records money Stripe
        // successfully collected when the ordinary payment ledger insert
        // failed — a post-merge row keyed to a journaled invoice is a REAL
        // charge's only reconciliation record, and moving the invoice back
        // without it strands the charge on the wrong customer.
        {
          table: 'stripe_orphan_charges',
          query: (q) => q.whereIn('invoice_id', journaledInvoiceIds),
          label: 'Stripe orphan charge record(s)',
          consequence: 'undoing would separate a settled Stripe charge from the invoice it paid',
        },
        // In-flight saved-card charges on journaled invoices (r35):
        // chargeInvoiceWithSavedCard commits its claim row BEFORE calling
        // Stripe and then proceeds on pre-undo snapshots — moving the
        // invoice back mid-attempt mis-attributes the charge/payment/
        // orphan writes or strands a blocking claim on the restored
        // customer's invoice. Unresolved claims only (the partial index's
        // liveness rule); settled attempts are history.
        {
          table: 'stripe_invoice_charge_attempts',
          query: (q) => q.whereIn('invoice_id', journaledInvoiceIds)
            .whereNull('resolved_at')
            .whereIn('status', ['claimed', 'ambiguous']),
          label: 'unresolved saved-card charge attempt(s)',
          consequence: 'undoing mid-charge would attribute the settling payment to the wrong customer',
        },
        // Attachments (r25 P2): an upload after the merge does not touch
        // the invoice row, so no other gate sees it — moving the invoice
        // back would leave a winner-owned attachment on the restored
        // loser's invoice.
        {
          table: 'invoice_attachments',
          query: (q) => q.whereIn('invoice_id', journaledInvoiceIds),
          label: 'invoice attachment(s)',
          consequence: 'undoing would separate uploaded attachments from the invoice they document',
        },
        // Annual-prepay terms (r26): a term carries prepay_invoice_id +
        // customer_id and drives the annual biller — a winner-owned term
        // minted against a journaled invoice after the merge would keep
        // billing the winner for the restored loser's invoice.
        {
          table: 'annual_prepay_terms',
          query: (q) => q.whereIn('prepay_invoice_id', journaledInvoiceIds),
          label: 'annual prepay term(s)',
          consequence: 'undoing would separate the prepay term from the invoice that funded it',
        },
      ];
      for (const probe of invoiceChildProbes) {
        let rows = [];
        try {
          rows = await probe.query(trx(probe.table))
            .select(['id', ...activityColumnsFor(probe.table)]);
        } catch (e) {
          refuse(`Cannot verify ${probe.table} against the invoices this merge moved (${e.message}) — refusing to revert`);
        }
        const activity = countActivityRows(rows, {
          journaledIds: journaledIdsFor(probe.table), mergeAt, table: probe.table,
        });
        if (activity) {
          refuse(`${activity} ${probe.label} recorded against this merge's invoices are outside its journal — ${probe.consequence || 'undoing would separate the invoice from the money that settled it'}; reconcile by hand`);
        }
      }
    }

    // Billing MINTED by a journaled visit since the merge: a completed
    // scheduled_services row stamps an invoice for svc.customer_id
    // (admin-dispatch), so moving the visit back would leave the invoice it
    // minted on the kept customer. invoices.scheduled_service_id is a real
    // column (20260420000002) — no metadata indirection here, unlike the
    // payments case above. Any unjournaled invoice keyed to a journaled
    // visit refuses. (Its own payments ride that invoice, so refusing on
    // the invoice covers them.)
    const journaledVisitIdsAll = [...journaledIdsFor('scheduled_services')];
    if (journaledVisitIdsAll.length) {
      let mintedRows = [];
      try {
        mintedRows = await trx('invoices')
          .whereIn('scheduled_service_id', journaledVisitIdsAll)
          .select(['id', ...activityColumnsFor('invoices')]);
      } catch (e) {
        refuse(`Cannot verify invoices minted by this merge's visits (${e.message}) — refusing to revert`);
      }
      const minted = countActivityRows(mintedRows, {
        journaledIds: journaledIdsFor('invoices'), mergeAt, table: 'invoices',
      });
      if (minted) {
        refuse(`${minted} invoice(s) billed from this merge's appointments are outside its journal — moving the visits back would separate them from the billing they minted; reconcile by hand`);
      }
      // Reminder rows (r26): appointment_reminders carries BOTH
      // scheduled_service_id and customer_id, and the self-heal sweep can
      // mint one for a journaled visit after the merge without touching
      // the visit — moving the visit back while the reminder stays on the
      // winner would text the restored customer's appointment details to
      // the kept one.
      let reminderRows = [];
      try {
        reminderRows = await trx('appointment_reminders')
          .whereIn('scheduled_service_id', journaledVisitIdsAll)
          .select(['id', 'customer_id', ...activityColumnsFor('appointment_reminders')]);
      } catch (e) {
        refuse(`Cannot verify appointment reminders for this merge's visits (${e.message}) — refusing to revert`);
      }
      const strandedReminders = countActivityRows(reminderRows, {
        journaledIds: journaledIdsFor('appointment_reminders'), mergeAt, table: 'appointment_reminders',
      });
      if (strandedReminders) {
        refuse(`${strandedReminders} appointment reminder(s) for this merge's visits are outside its journal — moving the visits back would leave their reminders pointing at the kept customer; reconcile by hand`);
      }
      // Termite bonds (r27): the lifecycle sweep materializes a bond row
      // from a completed bond visit LATER, without touching the visit — an
      // unjournaled winner-owned bond on a journaled visit would keep the
      // renewal sweep billing the kept customer for the restored
      // customer's bond.
      let bondRows = [];
      try {
        bondRows = await trx('termite_bonds')
          .whereIn('scheduled_service_id', journaledVisitIdsAll)
          .select(['id', ...activityColumnsFor('termite_bonds')]);
      } catch (e) {
        refuse(`Cannot verify termite bonds for this merge's visits (${e.message}) — refusing to revert`);
      }
      const strandedBonds = countActivityRows(bondRows, {
        journaledIds: journaledIdsFor('termite_bonds'), mergeAt, table: 'termite_bonds',
      });
      if (strandedBonds) {
        refuse(`${strandedBonds} termite bond(s) for this merge's visits are outside its journal — moving the visits back would leave the bond on the kept customer; reconcile by hand`);
      }
      // Secure-card requests (r28 P0): /secure/:token resolves name,
      // payer, saved cards, and the eventual enrollment through the
      // REQUEST's customer_id — a request minted (or a journaled pending
      // one COMPLETED, which stamps updated_at) since the merge is an
      // already-issued payment-adjacent bearer link. Moving the visit
      // back while the request stays (or moved with stale payment state)
      // leaves that link operating on a different account from its
      // appointment. The standard activity shape covers both cases:
      // unjournaled rows on presence, journaled rows on updated_at.
      let cardRequestRows = [];
      try {
        cardRequestRows = await trx('appointment_card_requests')
          .whereIn('scheduled_service_id', journaledVisitIdsAll)
          .select(['id', ...activityColumnsFor('appointment_card_requests')]);
      } catch (e) {
        refuse(`Cannot verify secure-card requests for this merge's visits (${e.message}) — refusing to revert`);
      }
      const strandedCardRequests = countActivityRows(cardRequestRows, {
        journaledIds: journaledIdsFor('appointment_card_requests'), mergeAt, table: 'appointment_card_requests',
      });
      if (strandedCardRequests) {
        refuse(`${strandedCardRequests} secure-card request(s) for this merge's visits were created or completed since the merge — the /secure link's payment state would split from its appointment; resolve the card request first, then revert`);
      }
      // Follow-up visits (r28): a follow-up minted on the winner whose
      // followup_source_service_id points at a JOURNALED visit splits from
      // its source when the source moves back.
      let followupRows = [];
      try {
        followupRows = await trx('scheduled_services')
          .whereIn('followup_source_service_id', journaledVisitIdsAll)
          .select(['id', ...activityColumnsFor('scheduled_services')]);
      } catch (e) {
        refuse(`Cannot verify follow-up visits for this merge's appointments (${e.message}) — refusing to revert`);
      }
      const strandedFollowups = countActivityRows(followupRows, {
        journaledIds: journaledIdsFor('scheduled_services'), mergeAt, table: 'scheduled_services',
      });
      if (strandedFollowups) {
        refuse(`${strandedFollowups} follow-up visit(s) reference this merge's appointments as their source — moving the source visits back would split the follow-ups from them; reconcile by hand`);
      }
      // Pest Pressure scores for journaled SERVICE RECORDS (r32): a
      // public report rating can mint a pest_pressure_scores row carrying
      // the winner's customer_id for a service record this journal moved —
      // the undo would return the record while the score stays in the
      // kept customer's history.
      // Payouts also link through review_request_id (r39): a journaled
      // review request matched to a Google review post-merge earns a
      // payout that never touches the request row.
      {
        const journaledReviewRequestIds = [...journaledIdsFor('review_requests')];
        if (journaledReviewRequestIds.length) {
          let payoutRows = [];
          try {
            payoutRows = await trx('review_incentive_payouts')
              .whereIn('review_request_id', journaledReviewRequestIds)
              .select(['id', ...activityColumnsFor('review_incentive_payouts')]);
          } catch (e) {
            refuse(`Cannot verify review-incentive payouts for this merge's review requests (${e.message}) — refusing to revert`);
          }
          const strandedPayouts = countActivityRows(payoutRows, {
            journaledIds: journaledIdsFor('review_incentive_payouts'), mergeAt, table: 'review_incentive_payouts',
          });
          if (strandedPayouts) {
            refuse(`${strandedPayouts} review-incentive payout(s) for this merge's review requests are outside its journal — the earned payout would stay attributed to the kept customer; reconcile by hand`);
          }
        }
      }
      // Projects (r31): a WDO/prep/project report created for a journaled
      // visit stores its own customer_id and sends the public report from
      // it, never touching the visit — moving the visit back would leave
      // the report and its public token on the kept customer.
      let projectRows = [];
      try {
        projectRows = await trx('projects')
          .whereIn('scheduled_service_id', journaledVisitIdsAll)
          .select(['id', ...activityColumnsFor('projects')]);
      } catch (e) {
        refuse(`Cannot verify projects for this merge's visits (${e.message}) — refusing to revert`);
      }
      const strandedProjects = countActivityRows(projectRows, {
        journaledIds: journaledIdsFor('projects'), mergeAt, table: 'projects',
      });
      if (strandedProjects) {
        refuse(`${strandedProjects} project/report record(s) for this merge's visits are outside its journal — the public report would stay on the kept customer; reconcile by hand`);
      }
      // r44: cost/receipt ledgers and lawn assessments key by VISIT too —
      // calculateJobCost can insert with scheduled_service_id while
      // service_record_id stays null (legacy/ambiguous record matches),
      // admin-job-expenses attaches receipts by scheduled_service_id, and
      // a confirmed lawn assessment links service_id before completion
      // ever stamps a record id. None of them touch the visit.
      const visitChildProbes = [
        { table: 'job_costs', column: 'scheduled_service_id', label: 'job cost ledger row(s)' },
        { table: 'expenses', column: 'scheduled_service_id', label: 'job expense/receipt row(s)' },
        { table: 'lawn_assessments', column: 'service_id', label: 'lawn assessment(s)' },
        { table: 'visit_text_recipients', column: 'scheduled_service_id', label: 'visit text recipient(s)', sinceOnly: true },
      ];
      for (const probe of visitChildProbes) {
        let rows = [];
        try {
          rows = await trx(probe.table)
            .whereIn(probe.column, journaledVisitIdsAll)
            .select(['id', ...activityColumnsFor(probe.table)]);
        } catch (e) {
          refuse(`Cannot verify ${probe.table} for this merge's visits (${e.message}) — refusing to revert`);
        }
        const stranded = countActivityRows(rows, {
          journaledIds: journaledIdsFor(probe.table), mergeAt, sinceOnly: !!probe.sinceOnly, table: probe.table,
        });
        if (stranded) {
          refuse(`${stranded} ${probe.label} for this merge's visits are outside its journal — moving the visits back would leave them attributed to the kept customer; reconcile by hand`);
        }
      }
    }

    // ALL service-record children (r32/r33/r34): scores, review-request
    // tokens, and NPS responses each carry customer_id + service_record_id
    // and can be minted post-merge without touching the record. Keyed on
    // journaled SERVICE RECORDS directly — independent of journaled visits
    // (r34: legacy/report-only records carry a NULL scheduled_service_id,
    // and a merge can move records without moving visits).
    {
      const journaledServiceRecordIds = [...journaledIdsFor('service_records')];
      if (journaledServiceRecordIds.length) {
        const serviceRecordChildProbes = [
          { table: 'pest_pressure_scores', label: 'Pest Pressure score(s)' },
          { table: 'review_requests', label: 'review request(s)' },
          { table: 'satisfaction_responses', label: 'satisfaction/NPS response(s)' },
          // r35: /from-service mints an invoice stamped with
          // service_record_id from the record's customer, never touching
          // the record — an unjournaled invoice on a journaled record
          // would keep its pay token on the kept customer.
          { table: 'invoices', label: 'invoice(s) billed from the record' },
          // r36: review cadences + v1 report delivery/audit rows also
          // carry customer_id + service_record_id and advance without
          // touching the record.
          { table: 'review_sequences', label: 'review cadence(s)' },
          { table: 'service_report_deliveries', label: 'service-report delivery record(s)' },
          { table: 'service_report_events', label: 'service-report audit event(s)' },
          // r38: projects can link a record directly (no visit), and
          // document share links render only while customer_id +
          // service_record_id both still match the record.
          { table: 'projects', label: 'project(s) linked to the record' },
          { table: 'document_share_links', label: 'document share link(s)' },
          // r39: a post-merge Google-review match mints a tech payout
          // carrying the kept customer_id + the journaled record id.
          { table: 'review_incentive_payouts', label: 'review incentive payout(s)' },
          // r40: completion can mint the first digital card, and a lawn
          // report view self-heals a water snapshot — both stamp
          // customer_id + service_record_id without touching the record.
          { table: 'customer_cards', label: 'digital card(s)' },
          { table: 'lawn_water_intake_snapshots', label: 'lawn water snapshot(s)' },
          // r41: the estimate-actuals and Google data-manager sweeps upsert
          // calibration/upload rows carrying customer_id + service_record_id
          // without touching the record — the completed-job uploader joins
          // customer identifiers through ea.customer_id, so a stranded row
          // attributes the restored customer's job to the kept customer.
          { table: 'estimate_actuals', label: 'estimate actuals row(s)' },
          { table: 'google_ads_conversion_uploads', label: 'ads conversion upload(s)' },
          // r42: the legacy post-service compliance hook / backfill inserts
          // FDACS application-limit ledger rows with the record's current
          // customer_id — stranding them mis-attributes regulatory history.
          { table: 'property_application_history', label: 'compliance ledger row(s)' },
          // r43: the completion/report path persists a V2 Tree & Shrub
          // assessment (report loading requires it to match the record's
          // current customer), and calculateJobCost inserts a cost/revenue
          // ledger row — both stamp customer_id + service_record_id
          // without touching the record.
          { table: 'tree_shrub_assessments', label: 'tree & shrub assessment(s)' },
          { table: 'job_costs', label: 'job cost ledger row(s)' },
          // r44: completion links service_record_id onto a confirmed lawn
          // assessment without touching the record — report loading
          // requires its customer_id to match the record's.
          { table: 'lawn_assessments', label: 'lawn assessment(s)' },
        ];
        for (const probe of serviceRecordChildProbes) {
          let childRows = [];
          try {
            childRows = await trx(probe.table)
              .whereIn('service_record_id', journaledServiceRecordIds)
              .select(['id', ...activityColumnsFor(probe.table)]);
          } catch (e) {
            refuse(`Cannot verify ${probe.table} for this merge's service records (${e.message}) — refusing to revert`);
          }
          const stranded = countActivityRows(childRows, {
            journaledIds: journaledIdsFor(probe.table), mergeAt, table: probe.table,
          });
          if (stranded) {
            refuse(`${stranded} ${probe.label} for this merge's service records are outside its journal — the restored customer's report/review history would split; reconcile by hand`);
          }
        }
      }
    }

    // Children MINTED by a journaled ESTIMATE accepted since the merge:
    // acceptance holds a card, may take a deposit, and books a visit — all
    // owned by whoever the estimate pointed at (the winner). Moving the
    // estimate back while they stay put splits the acceptance apart, and no
    // email/name/billing backfill needs clearing for that to happen, so the
    // specialized guards never fire. Linkage columns verified against the
    // migrations: estimate_card_holds.estimate_id (20260624000010),
    // estimate_deposits.estimate_id (20260612000002),
    // scheduled_services.source_estimate_id (20260423000001).
    const journaledEstimateIds = [...journaledIdsFor('estimates')];
    if (journaledEstimateIds.length) {
      const estimateChildProbes = [
        { table: 'estimate_card_holds', column: 'estimate_id', label: 'card hold(s)' },
        { table: 'estimate_deposits', column: 'estimate_id', label: 'deposit(s)' },
        { table: 'scheduled_services', column: 'source_estimate_id', label: 'booked appointment(s)' },
        // r36: availability.confirmBooking writes the public booking row
        // with estimate_id while its dispatch row carries NO
        // source_estimate_id stamp — the row above never sees it.
        { table: 'self_booked_appointments', column: 'estimate_id', label: 'self-booked appointment(s)' },
        // r30: a service-outline packet copies estimate_id AND the
        // estimate's then-current customer_id, mints a public token, and
        // never updates the estimate — moving the estimate back would
        // record the public outline under the wrong customer.
        { table: 'service_outline_packets', column: 'estimate_id', label: 'service outline packet(s)' },
        { table: 'multi_home_discount_applications', column: 'source_estimate_id', label: 'multi-home discount application(s)' },
      ];
      for (const probe of estimateChildProbes) {
        let rows = [];
        try {
          rows = await trx(probe.table)
            .whereIn(probe.column, journaledEstimateIds)
            .select(['id', ...activityColumnsFor(probe.table)]);
        } catch (e) {
          refuse(`Cannot verify ${probe.table} against the estimates this merge moved (${e.message}) — refusing to revert`);
        }
        const activity = countActivityRows(rows, {
          journaledIds: journaledIdsFor(probe.table), mergeAt, table: probe.table,
        });
        if (activity) {
          refuse(`${activity} ${probe.label} created from this merge's estimates are outside its journal — moving the estimates back would separate them from what accepting them created; reconcile by hand`);
        }
      }
    }

    // Audit rows written by a journaled CONTRACT signed/cancelled since the
    // merge: contracts-public.js appends customer_contract_events on those
    // transitions, and the events carry the WINNER's customer_id. Belt to
    // the activity check above (both are cheap): the updated_at check
    // catches the contract row's own transition, this catches the appended
    // audit trail even if a future path writes events without touching the
    // contract. Linkage verified: customer_contract_events.contract_id
    // (20260511000002; created_at only — append-only audit rows).
    const journaledContractIds = [...journaledIdsFor('customer_contracts')];
    if (journaledContractIds.length) {
      let contractEventRows = [];
      try {
        contractEventRows = await trx('customer_contract_events')
          .whereIn('contract_id', journaledContractIds)
          .select(['id', ...activityColumnsFor('customer_contract_events')]);
      } catch (e) {
        refuse(`Cannot verify customer_contract_events against the contracts this merge moved (${e.message}) — refusing to revert`);
      }
      const contractActivity = countActivityRows(contractEventRows, {
        journaledIds: journaledIdsFor('customer_contract_events'), mergeAt, table: 'customer_contract_events',
      });
      if (contractActivity) {
        refuse(`${contractActivity} contract event(s) recorded against this merge's contracts are outside its journal — the contract was acted on since the merge; reconcile by hand`);
      }
    }

    // NEW comms-consent rows created since the merge: the count-only guard
    // above only inspects what the ORIGINAL journal recorded, so an opt-in
    // the WINNER created afterwards (for a service contact inherited from
    // the loser) is invisible to it. That row stays on the winner through
    // the undo, and recipient-optin.js treats the restored loser's MISSING
    // row as grandfathered/allowed — appointment SMS to that contact would
    // resume without its confirmation. Probe BOTH customers for rows
    // created or updated since the merge (the winner's own pre-merge rows
    // are legitimately its own and stay put) and refuse.
    // The same probe covers every composite-PK consent table
    // (CONSENT_CRITICAL_TABLES): an on-location contact's choices row
    // (service_contact_notification_prefs) skipped by the split would
    // resume a purpose the contact declined (codex #6363 r12 P1).
    for (const table of CONSENT_CRITICAL_TABLES) {
      let consentRows = [];
      try {
        consentRows = await trx(table)
          .whereIn('customer_id', [winnerId, loserId])
          .select(['customer_id', ...activityColumnsFor(table)]);
      } catch (e) {
        refuse(`Cannot verify ${table} (comms consent) since the merge (${e.message}) — refusing to revert`);
      }
      // Composite PK (customer_id, phone_key) — no id column, so these can
      // never be journaled per-row; time is the only usable signal.
      const fresh = countActivityRows(consentRows, {
        keyColumn: 'customer_id', journaledIds: new Set(), mergeAt, sinceOnly: true, table,
      });
      if (fresh) {
        refuse(`${fresh} ${CONSENT_TABLE_NOUNS[table]} were created or updated since the merge — splitting the accounts would leave the restored customer with no consent row, which reads as "allowed to text"; reconcile consent by hand`);
      }
    }

    // Payment-method consents are IMMUTABLE authorizations bound to
    // (customer, method) — hasConsentFor requires both to match, so a
    // consent captured for the WINNER on a card this undo returns to the
    // loser authorizes nothing after the split, and a consent row we did
    // not journal is post-merge activity. Any unjournaled consent tied to
    // a returned card REFUSES the undo (untouched-merges contract).
    const pmReturnIds = plans.filter((p) => p.table === 'payment_methods').flatMap((p) => p.ids);
    if (pmReturnIds.length) {
      let consentRows = [];
      try {
        consentRows = await trx('payment_method_consents')
          .whereIn('payment_method_id', pmReturnIds)
          .select(['id', ...activityColumnsFor('payment_method_consents')]);
      } catch (e) {
        refuse(`Cannot verify payment_method_consents for the returned card(s) (${e.message}) — refusing to revert`);
      }
      const consentActivity = countActivityRows(consentRows, {
        journaledIds: journaledIdsFor('payment_method_consents'), mergeAt, table: 'payment_method_consents',
      });
      if (consentActivity) {
        refuse(`${consentActivity} payment-method consent record(s) tied to the returned card(s) are outside this merge's journal — post-merge authorizations cannot be split back; revert by hand`);
      }
      // OPEN contracts against a returning card (r30 P0): an AutoPay
      // authorization issued to the winner against the loser's transferred
      // card is a LIVE bearer signing link — moving the card back before
      // it is signed leaves the contract on the winner, and the eventual
      // signature stores a loser-owned method in the winner's autopay
      // while the method update matches zero rows. Signed contracts are
      // covered by the consent probe above; open ones must refuse here.
      // Journaled contracts move back WITH the card (r32): a loser's own
      // pre-merge sent/draft AutoPay contract is in the undo plans and
      // stays consistent — only an UNJOURNALED open contract (or a
      // journaled one updated since the merge) is the split the gate
      // exists for. Standard activity shape.
      let openCardContractRows = [];
      try {
        openCardContractRows = await trx('customer_contracts')
          .whereIn('payment_method_id', pmReturnIds)
          .whereIn('status', ['draft', 'sent', 'viewed'])
          .select(['id', ...activityColumnsFor('customer_contracts')]);
      } catch (e) {
        refuse(`Cannot verify open contracts against the returned card(s) (${e.message}) — refusing to revert`);
      }
      const openCardContracts = countActivityRows(openCardContractRows, {
        journaledIds: journaledIdsFor('customer_contracts'), mergeAt, table: 'customer_contracts',
      });
      if (openCardContracts) {
        refuse(`${openCardContracts} open AutoPay contract(s) reference the card(s) this undo returns — the issued signing link would change account ownership underneath the signer; cancel or complete the contract first, then revert`);
      }
    }

    // The merge cleared the new-sod record on the loser's preferences row it moved whole to a winner that had
    // none. If staff have entered a NEW record on that row since, an undo would repoint the row to the loser
    // carrying the winner's record (a different home). The same refusal as colliding rows: a clear reason,
    // zero writes, restore by hand.
    // The sprinkler timer on file is guarded the same way (a customer can set it from the app), on the rows
    // this undo returns: the merge left none there, so a timer there now is not the restored customer's.
    // movedPrefRecordsOf lists both records; the merges list mirrors this guard (movedPrefUndoRefusals).
    const returnedPrefIds = new Set(plans.filter((plan) => plan.table === 'property_preferences').flatMap((plan) => plan.ids));
    const movedPrefRecordsToRestore = await guardMovedPrefRecords(trx, movedPrefRecordsOf(recorded, returnedPrefIds), refuse);

    const repointedBack = {};
    for (const plan of plans) {
      const repointPayload = { [plan.column]: loserId };
      // FRESHNESS-INVALIDATING repoint (r17): the FOR UPDATE taken in the
      // verification pass serializes a concurrent terminal transition, but
      // serialization alone is not enough for writers that resume AFTER
      // this undo commits holding a PRE-undo read. The estimate accept
      // flow's compare-and-swap (estimate-public.js — ms-truncated
      // updated_at equality, and the bond-switch CAS beside it) only fails
      // if updated_at MOVED — and a bare customer_id repoint never moves
      // it, so a blocked acceptance would resume, pass its freshness check
      // against the repointed row, and mint children for the customer it
      // read before the undo. Bumping updated_at on every reverse-repointed
      // ACTIVITY_CHECKED_TABLES row (estimates, and uniformly visits +
      // contracts — their writers guard by status today, but any future
      // updated_at freshness check must fail the same way) makes every
      // stale CAS 0-row → the writer's existing 409/reload recovery.
      // Financial tables are deliberately NOT bumped: their post-lock
      // writers re-read state from the locked row (the settlement-
      // ownership pattern), their exactness contract is count+lock based,
      // and a bump would make the GET /merges invoice-activity mirror read
      // this undo itself as activity on other journals sharing the row.
      // No re-entry hazard: this journal is stamped undone_at below (a
      // second revert refuses, and the /merges mirrors skip undone rows);
      // a LATER undo of a DIFFERENT journal that recorded the same row
      // reads the bump as post-merge activity and refuses — fail-closed,
      // exactly the untouched-merges contract (an interleaved undo IS
      // activity).
      if (STAMPED_BY_UNDO.has(plan.table)) repointPayload.updated_at = trx.fn.now();
      const count = await trx(plan.table)
        .whereIn(plan.pkColumn, plan.ids)
        .where(plan.column, winnerId)
        .update(repointPayload);
      // The update must cover EXACTLY the verified rows. On a financial
      // table any shortfall aborts (throw → transaction rollback → zero
      // writes); elsewhere it is reported like any other moved-on row.
      if (count !== plan.ids.length) {
        if (REVERT_FINANCIAL_TABLES.has(plan.table)) {
          refuse(`${plan.table} changed while reverting (${count}/${plan.ids.length} rows moved back) — nothing was changed; retry`);
        }
        skipped.push({ key: plan.key, reason: 'rows_changed_during_revert', count: plan.ids.length - count });
      }
      if (count) repointedBack[plan.key] = count;
    }

    // The merge cleared the new-sod record on the loser's preferences row it moved to a winner that had
    // none (the record described the loser's home). The row just moved back with the others; restore
    // the journaled record, only where the row is the loser's again and every column is still the
    // merge-written null (a record entered since was refused above, before any write).
    // The sprinkler timer the merge cleared from that row goes back under the same two conditions. An all-null
    // before-image (the moved row had no record), or a row that still holds it, has nothing to put back.
    await restoreMovedPrefRecords(trx, movedPrefRecordsToRestore, loserId, skipped);

    // Operator call links the merge rewrote to the winner go back to the
    // loser — only where the override's NEWEST merge stamp is THIS merge's
    // (a relink made since the merge, even one to the same winner, wrote a
    // fresh override without it: an operator decision, and it stays; an
    // earlier merge's stamp stays underneath for its own undo). A count-
    // only record cannot be replayed and is reported, like any FK table; a
    // record without the stamp cannot be told apart from later relinks and
    // refuses the same way.
    const overrideCallIds = recorded.customer_link_override_call_ids;
    const overrideMergeStamp = recorded.customer_link_override_merged_at || null;
    if (Array.isArray(overrideCallIds) && overrideCallIds.length) {
      if (!overrideMergeStamp) refuse('operator call links were rewritten without row-level records — revert by hand from the journal');
      const count = await trx('call_log')
        .whereIn('id', overrideCallIds)
        .whereRaw("metadata -> 'customer_link_override' ->> 'customer_id' = ?", [String(winnerId)])
        .whereRaw("metadata -> 'customer_link_override' -> 'merge_stamps' ->> -1 = ?", [String(overrideMergeStamp)])
        .update({
          metadata: trx.raw(
            "jsonb_set(jsonb_set(metadata, '{customer_link_override,customer_id}', ?::jsonb, false), '{customer_link_override,merge_stamps}', (metadata -> 'customer_link_override' -> 'merge_stamps') - -1, true)",
            [JSON.stringify(String(loserId))],
          ),
          updated_at: trx.fn.now(),
        });
      if (count) repointedBack['call_log.customer_link_override'] = count;
      if (count !== overrideCallIds.length) {
        skipped.push({ key: 'call_log.customer_link_override', reason: 'rows_changed_during_revert', count: overrideCallIds.length - count });
      }
    } else if (overrideCallIds && typeof overrideCallIds === 'object' && overrideCallIds.count) {
      refuse('operator call links were rewritten without row-level records — revert by hand from the journal');
    }

    // Restore each moved-back payment method's ORIGINAL default/autopay
    // flags (the merge demoted them when the winner already had a default).
    // Presence of a flag record for every moved id was verified above.
    for (const plan of plans) {
      if (plan.table !== 'payment_methods') continue;
      for (const id of plan.ids) {
        const flags = pmFlags[id];
        await trx('payment_methods').where({ id, customer_id: loserId }).update({
          is_default: flags.is_default === true,
          autopay_enabled: flags.autopay_enabled === true,
          updated_at: trx.fn.now(),
        });
      }
    }

    // Restore the irrigation weekly delivery identities the merge rewrote
    // (email_messages.trigger_event_id winner→loser) for exactly the
    // journaled rows — the plain recipient repoint above returned the rows,
    // this returns their customer-week key; a row no longer carrying the
    // winner identity has moved on since the merge and is reported.
    if (Array.isArray(irrigationTriggerIds) && irrigationTriggerIds.length) {
      const winnerPrefix = `irrigation.weekly:${winnerId}:`;
      const rows = await trx('email_messages')
        .whereIn('id', irrigationTriggerIds)
        .where('trigger_event_id', 'like', `${winnerPrefix}%`)
        .select('id', 'trigger_event_id');
      for (const r of rows) {
        await trx('email_messages').where({ id: r.id })
          .update({ trigger_event_id: `irrigation.weekly:${loserId}:${String(r.trigger_event_id).slice(winnerPrefix.length)}` });
      }
      if (rows.length !== irrigationTriggerIds.length) {
        skipped.push({ key: 'email_messages.trigger_event_id', reason: 'rows_changed_since_merge', count: irrigationTriggerIds.length - rows.length });
      }
      if (rows.length) repointedBack['email_messages.trigger_event_id'] = rows.length;
    }

    // The property row link-as-property created from the loser's address
    // belongs to the restored loser again — take it off the winner. HOW
    // matters: scheduled_services.property_id references customer_properties
    // ON DELETE SET NULL (20260709000001), so deleting a row that
    // appointments point at would silently strip their property link — it
    // never errors, so an FK-failure fallback can never catch it. Check for
    // referencing visits FIRST: referenced rows TRANSFER to the restored
    // loser (the address is theirs and the appointments keep their link);
    // only an unreferenced row deletes. A savepoint still guards the delete
    // against RESTRICT references from other tables acquired since the
    // merge — those degrade to the same transfer.
    if (recorded.linked_property_id) {
      const propWhere = { id: recorded.linked_property_id, customer_id: winnerId };
      const transferToLoser = async () => trx('customer_properties')
        .where(propWhere)
        .update({ customer_id: loserId, updated_at: trx.fn.now() });
      // LOCK ORDER — property row FIRST (FOR UPDATE), THEN its referencing
      // visits. A booking insert must take a KEY SHARE lock on the parent
      // property row for its FK, which conflicts with our FOR UPDATE: a
      // concurrent booking therefore either commits BEFORE our lock (and
      // the probe below sees its visit) or blocks until this transaction
      // ends (and then errors on the FK if we deleted the row) — it can
      // never slip between probe and delete to be silently property-
      // stripped by the SET NULL FK. The visits lock is the belt: a probed
      // visit's customer_id can't change under the classification below.
      const lockedProperty = await trx('customer_properties')
        .where(propWhere)
        .forUpdate()
        .first('id');
      const referencingVisits = lockedProperty
        ? await trx('scheduled_services')
          .where({ property_id: recorded.linked_property_id })
          .forUpdate()
          .select('id', 'customer_id')
        : [];
      // The transfer must leave EVERY referencing visit belonging to the
      // RESTORED customer. The journaled visits (the loser's own) were
      // moved back above and read loser-owned here; anything else — a
      // winner visit booked after the merge, or a journaled visit the
      // skip path left on the winner or a THIRD customer — would end up
      // referencing a property on someone else's account. Moving visits
      // between customers has billing/comms side effects we must not
      // automate — REFUSE (409; the throw rolls the transaction back to
      // zero writes). Rebook or reassign the appointment first, then
      // revert. (Untouched-merges contract.)
      // The lawn actuals ledger freezes each visit's property (#4113) with a
      // SET NULL FK the transfer decision below would otherwise bypass: a
      // ledger row still pointing at this property counts like a referencing
      // visit, so the property transfers instead of being deleted and the
      // frozen reference survives (Codex #4113 P2).
      // Fail closed: a probe that errors is NOT proof the ledger holds no
      // reference. The error propagates and the undo aborts (the throw rolls
      // the transaction back to zero writes) rather than deleting a property
      // whose SET NULL FK would erase a frozen ledger reference (Codex #4113).
      const ledgerRows = lockedProperty
        ? await ledgerReferenceRead(trx, (k) => k('lawn_protocol_service_completions')
          .where({ property_id: recorded.linked_property_id }).select('id').limit(1))
        : [];
      const ledgerReference = Array.isArray(ledgerRows) ? ledgerRows.some((row) => row?.id) : Boolean(ledgerRows?.id);
      const strandedVisits = referencingVisits.filter((v) => v.customer_id !== loserId);
      if (strandedVisits.length) {
        refuse(`${strandedVisits.length} appointment(s) referencing the linked property would not belong to the restored customer after the undo — moving visits between customers has billing/comms side effects; rebook or reassign them first, then revert`);
      }
      let removed = 0;
      let transferred = 0;
      if (!lockedProperty) {
        // Row already gone or re-owned — nothing to act on (and nothing was
        // locked); report it like any moved-on state.
      } else if (referencingVisits.length || ledgerReference) {
        transferred = await transferToLoser();
        if (transferred) {
          repointedBack['customer_properties.linked_property_transferred'] = transferred;
        }
      } else {
        try {
          await trx.transaction(async (sp) => {
            removed = await sp('customer_properties').where(propWhere).del();
          });
          if (removed) repointedBack['customer_properties.linked_property_removed'] = removed;
        } catch (e) {
          transferred = await transferToLoser();
          if (transferred) {
            repointedBack['customer_properties.linked_property_transferred'] = transferred;
            skipped.push({ key: 'customer_properties.linked_property', reason: `transferred_not_deleted: ${e.message}` });
          }
        }
      }
      if (!removed && !transferred) {
        skipped.push({ key: 'customer_properties.linked_property', reason: 'row_missing_or_moved' });
      }
    }
    // EVERY journaled property row gets the same reference guard (r28):
    // the generic plans loop above reverse-repointed the loser's own
    // customer_properties rows, but a post-merge winner appointment can
    // reference one of them (property pickers list the merged account's
    // properties) — after the repoint that visit's property_id points at
    // the restored loser's property. Same posture as the linked-property
    // block: the plans' UPDATE holds the property row locks through this
    // transaction (a concurrent booking's FK KEY SHARE blocks), so probe
    // the referencing visits FOR UPDATE and refuse unless every reference
    // will belong to the loser after the undo.
    {
      const journaledPropertyIds = [...journaledIdsFor('customer_properties')]
        .filter((id) => id !== recorded.linked_property_id);
      if (journaledPropertyIds.length) {
        let propertyReferencingVisits = [];
        try {
          propertyReferencingVisits = await trx('scheduled_services')
            .whereIn('property_id', journaledPropertyIds)
            .forUpdate()
            .select('id', 'customer_id');
        } catch (e) {
          refuse(`Cannot verify appointments referencing this merge's properties (${e.message}) — refusing to revert`);
        }
        const strandedPropertyVisits = propertyReferencingVisits.filter((v) => v.customer_id !== loserId);
        if (strandedPropertyVisits.length) {
          refuse(`${strandedPropertyVisits.length} appointment(s) reference properties this undo returns to the restored customer but would stay on another account — moving visits between customers has billing/comms side effects; rebook or reassign them first, then revert`);
        }
      }
    }

    // Winner-side undo: the transferred Stripe id (only when it provably
    // still sits on the winner), a primary-profile demotion, the moved
    // cached credits, and EVERY recorded winner backfill (billing AND
    // contact — payer_id, billing_mode, per_application_fee, name/address
    // copies, consent stamps, ...) that is UNCHANGED on the winner since the
    // merge. A backfill an admin has since edited stays put and is reported.
    const backfills = parseJsonb(journal.winner_backfills) || {};
    const winnerPatch = {};
    let stripeMovedBack = false;
    if (transferredStripe) {
      if (winner.stripe_customer_id !== transferredStripe) {
        skipped.push({ key: 'customers.stripe_customer_id', reason: 'winner_stripe_changed_since_merge' });
      } else {
        // WHICH side supplied the transferred id decides where it goes
        // back (repointed_ids.stripe_derived_from, journaled at merge
        // time): null/'loser' — the loser's row named it, or its cards
        // alone identified it → moves back to the loser as before.
        // 'winner'/'both' — the KEPT customer's own cards identified the
        // profile (the derivation aggregates both sides' cards), so it
        // stays with the winner; if the undo is also returning cards, they
        // would ride a profile the restored customer doesn't own → REFUSE
        // ('both' is treated as winner-involved conservatively — the id
        // cannot follow both sides). Pre-upgrade journals lack the key:
        // with returned cards the attribution is unknowable → REFUSE
        // (conservative); without cards, the classic move-back stands.
        const derivedFrom = Object.prototype.hasOwnProperty.call(recorded, 'stripe_derived_from')
          ? recorded.stripe_derived_from
          : undefined;
        const pmRowsReturned = pmTableKeys.some((k) => {
          const ids = recorded.tables[k];
          return Array.isArray(ids) && ids.length > 0;
        });
        if (derivedFrom === undefined && pmRowsReturned) {
          refuse('This merge predates Stripe-derivation records and moved payment methods — which side the transferred profile belongs to cannot be attributed; revert by hand');
        } else if (derivedFrom === 'winner' || derivedFrom === 'both') {
          if (pmRowsReturned) {
            refuse("The transferred Stripe profile was identified from the kept customer's own saved cards — the returned cards would ride a profile the restored customer doesn't own; resolve in Stripe first, then revert");
          }
          skipped.push({ key: 'customers.stripe_customer_id', reason: 'stripe_profile_winner_derived' });
        } else {
          winnerPatch.stripe_customer_id = null;
          stripeMovedBack = true;
        }
      }
    }
    if (backfills.is_primary_profile === true && winner.is_primary_profile === true) {
      winnerPatch.is_primary_profile = false;
    }
    // Winner fields the merge deliberately OVERWROTE (address-tuple
    // replacement, consent-stamp clear): winner_prior_values holds the
    // pre-merge values, so those fields RESTORE below instead of merely
    // vacating to null here. Pre-upgrade journals lack the key and keep the
    // old behavior (clear-to-null / stay-cleared).
    const priorValues = recorded.winner_prior_values || {};
    // accepted_terms_version (GH Codex #3574 r4/r5, pre-push P1): the merge
    // may have folded the loser's version onto the winner (backfill +
    // journaled prior). The generic clear/restore below runs as usual; the
    // FINAL word is derived at the end of this transaction from the
    // acceptance rows that remain winner-owned once the journaled rows are
    // back on the loser — commit-safe (no timestamps), so an acceptance the
    // winner made since the merge is never erased.
    const acceptanceStampTouched = Object.prototype.hasOwnProperty.call(backfills, 'accepted_terms_version')
      || Object.prototype.hasOwnProperty.call(priorValues, 'accepted_terms_version');
    // The ADDRESS is an atomic tuple (r27): the forward merge backfills it
    // whole, and clearing its unchanged members while preserving one an
    // operator edited (a corrected ZIP) would strand a partial mixed
    // address — a ZIP with no street — that scheduling/dispatch then
    // resolves against. If ANY member changed since the merge, the WHOLE
    // tuple stays (every member skips as changed-since-merge).
    // ATOMIC FIELD GROUPS (r27/r28/r29): the address tuple and each
    // service-contact slot are copied whole by the forward merge, so they
    // revert whole — clearing/restoring unchanged members around an
    // operator's edit strands a mixed address or an orphan contact
    // fragment. EVERY merge-touched member participates: null-applied
    // members (the replacement wrote NULL, recorded in backfills) and
    // prior-values members both count, with baseline = what the merge
    // left the field as (the applied backfill, else empty).
    const ADDRESS_TUPLE_FIELDS = ['address_line1', 'address_line2', 'city', 'state', 'zip'];
    // allMembers (r30): the contact copy fills only fully-EMPTY slots and
    // records only non-empty members — an untouched slot member was
    // therefore empty at merge time, so a NOW-populated one (an operator
    // added the missing email) is a change even though no record names it.
    // The address deliberately stays touched-only: its fill-if-empty
    // per-field backfills mean an untouched address member can be a
    // legitimately pre-existing winner value, not evidence of an edit.
    const ATOMIC_FIELD_GROUPS = [
      { fields: ADDRESS_TUPLE_FIELDS, allMembers: false },
      { fields: ['service_contact_name', 'service_contact_phone', 'service_contact_email', 'service_contact_role'], allMembers: true },
      { fields: ['service_contact2_name', 'service_contact2_phone', 'service_contact2_email', 'service_contact2_role'], allMembers: true },
      { fields: ['service_contact3_name', 'service_contact3_phone', 'service_contact3_email', 'service_contact3_role'], allMembers: true },
    ];
    const memberChangedSinceMerge = (f) => {
      const appliedVal = Object.prototype.hasOwnProperty.call(backfills, f) ? backfills[f] : null;
      return (appliedVal === null || appliedVal === undefined)
        ? !(winner[f] === null || winner[f] === undefined || String(winner[f]).trim() === '')
        : !backfillValueUnchanged(winner[f], appliedVal);
    };
    const frozenGroupFields = new Set();
    for (const group of ATOMIC_FIELD_GROUPS) {
      const touched = group.fields.filter((f) =>
        Object.prototype.hasOwnProperty.call(backfills, f)
        || Object.prototype.hasOwnProperty.call(priorValues, f));
      if (!touched.length) continue;
      if ((group.allMembers ? group.fields : touched).some(memberChangedSinceMerge)) {
        for (const f of group.fields) frozenGroupFields.add(f);
      }
    }
    // A merged-away person's phone this merge carried into a contact slot is
    // held out of texting by the winner's service_preferences / consent-stamp
    // state. If the number is STILL on the kept customer in a contact that
    // changed since the merge (edited name/role, or copied to another slot),
    // the undo would keep that contact (frozen above) yet still restore the
    // winner's old stamp and preferences blob — lifting the hold from a phone
    // that stays on the customer: refuse that partial restore (409, zero
    // writes). If the number is gone (slot emptied, or now another number)
    // there is nothing to protect: the undo proceeds and leaves that slot
    // alone, and the number's now-orphaned hold entry is dropped below.
    const phoneCarry = recorded.loser_phone_carry;
    const carryActive = !!(phoneCarry && phoneCarry.status === 'carried' && phoneCarry.phone_key
      && phoneCarry.slot >= 1 && phoneCarry.slot <= 3);
    const carriedSlotFrozen = carryActive
      && ATOMIC_FIELD_GROUPS[phoneCarry.slot].fields.some((f) => frozenGroupFields.has(f));
    const carriedNumberOnWinner = (onlySlot) => carryActive && [1, 2, 3].some((n) =>
      (onlySlot === undefined || n === onlySlot)
      && phone10(winner[ATOMIC_FIELD_GROUPS[n].fields[1]]) === phoneCarry.phone_key);
    if (revertWouldLiftSlotRestrictions({
      phoneCarry, carryActive, carriedSlotFrozen, carriedNumberOnWinner,
      backfills, priorValues, winner, frozenGroupFields, atomicGroups: ATOMIC_FIELD_GROUPS,
    })) {
      refuse("The merged-in phone number is still saved on the kept customer (as its own phone, in a contact that was edited since the merge, or in another contact slot), and undoing now would lift its text hold. Remove that number from the kept customer, then revert");
    }
    for (const [field, value] of Object.entries(backfills)) {
      if (REVERT_BACKFILL_CLEAR_EXCLUDED.has(field)) continue;
      // Restored (not just vacated) by the prior-values pass below.
      if (Object.prototype.hasOwnProperty.call(priorValues, field)) continue;
      // Null backfills (e.g. the consent-stamp clear) copied nothing onto
      // the winner — there is nothing to vacate.
      if (value === null || value === undefined) continue;
      if (frozenGroupFields.has(field)) {
        skipped.push({ key: `customers.${field}`, reason: 'winner_value_changed_since_merge' });
        continue;
      }
      // mergeWrittenValueUnchanged also matches a timestamp column read back as a
      // Date against the journal's ISO string (last_seen_at).
      if (mergeWrittenValueUnchanged(winner[field], value)) {
        winnerPatch[field] = null;
      } else {
        skipped.push({ key: `customers.${field}`, reason: 'winner_value_changed_since_merge' });
      }
    }
    // Email-bound artifacts created AFTER the merge: the merge backfilled
    // the loser's email onto the winner, and comms/billing surfaces created
    // since then deliver to it. The probe set is EMAIL_BOUND_SURFACES — the
    // hand-mirror of customer-email-fanout.js's canonical registry (see the
    // constant's comment). Clearing the email out from under any of them
    // orphans its delivery target, and re-pointing or rotating them has
    // comms side effects we must not automate — REFUSE (409, zero writes).
    // Journaled rows are pre-merge (they move back with the undo) and the
    // created_at cut excludes them too. Only runs when the undo would
    // actually clear the email; a since-edited winner email skips the clear
    // and needs no probe. An unreadable probe table refuses too — an
    // artifact we can't check is an artifact we can't clear from under.
    if (backfills.email && winnerPatch.email === null
      && Object.prototype.hasOwnProperty.call(winnerPatch, 'email')) {
      // Serialize against concurrent email-queue inserts BEFORE probing:
      // the template-run executor writes email_template_automation_runs
      // keyed by recipient_id — a STRING customer id with no FK — so none
      // of the row locks above can fence its insert path; a run queued
      // between probe and commit would deliver to the email this undo is
      // clearing. Both sides take the same per-customer advisory lock.
      // Key derivation + lock order live in utils/customer-comms-lock.js.
      await lockCustomerComms(trx, winnerId); // reentrant — taken at trx start; kept for local reading
      const emailLower = String(backfills.email).trim().toLowerCase();
      const emailBlockers = await probeIdentitySurfaces({
        surfaces: EMAIL_BOUND_SURFACES,
        emailLower,
        what: 'artifacts bound to the merged-in email',
      });
      if (emailBlockers.length) {
        refuse(`The kept customer has ${emailBlockers.join(', ')} that still deliver to the merged-in email outside this merge's journal — the undo reverts only untouched merges; resolve or re-address them first, then revert`);
      }
    }
    // Inherited NAME backfills clear under the same contract: denormalized
    // artifacts render the name from their OWN stored copy (queued template
    // runs render greetings from their payload — customer-contact-fanout is
    // the canonical registry of name-bearing surfaces), so a winner-owned
    // row outside the journal can be carrying the inherited name. The email
    // guard above never fires here (the winner kept its own email), so the
    // name-carrying surfaces get their own pass — no email filter: any
    // unjournaled or since-updated row on those surfaces is activity.
    const clearingInheritedName = ['first_name', 'last_name']
      .some((f) => Object.prototype.hasOwnProperty.call(winnerPatch, f) && winnerPatch[f] === null);
    if (clearingInheritedName) {
      await lockCustomerComms(trx, winnerId); // reentrant — taken at trx start; kept for local reading
      const nameBlockers = await probeIdentitySurfaces({
        surfaces: EMAIL_BOUND_SURFACES.filter((s) => s.carriesName),
        emailLower: null,
        what: 'artifacts carrying the merged-in name',
      });
      if (nameBlockers.length) {
        refuse(`The kept customer has ${nameBlockers.join(', ')} outside this merge's journal that can be addressed to the merged-in name — the undo reverts only untouched merges; resolve them first, then revert`);
      }
    }
    // Inherited billing identity (billing_mode / per_application_fee /
    // payer_id) clears only on an UNTOUCHED merge: completion billing and
    // the monthly cron read these LIVE off the customer row, so winner
    // billing artifacts created or updated since the merge outside the
    // journal were priced/routed under the inherited values — clearing
    // them out from under that history is not an exact restoration →
    // REFUSE. The winner's own pre-merge artifacts are exempt (sinceOnly):
    // they existed under the winner's original identity.
    // Clears AND prior-value RESTORES both count (r28): restoring the
    // winner's pre-merge payer/mode/fee changes how post-merge visits
    // created under the inherited values will bill at completion — the
    // same orphaning as a clear-to-null.
    const clearingBillingIdentity = ['billing_mode', 'per_application_fee', 'payer_id']
      .some((f) => Object.prototype.hasOwnProperty.call(winnerPatch, f));
    if (clearingBillingIdentity) {
      for (const table of ['scheduled_services', 'invoices']) {
        let rows = [];
        try {
          rows = await trx(table)
            .where({ customer_id: winnerId })
            .select(['id', ...activityColumnsFor(table)]);
        } catch (e) {
          refuse(`Cannot verify ${table} for billing activity since the merge (${e.message}) — refusing to revert`);
        }
        const activity = countActivityRows(rows, {
          journaledIds: journaledIdsFor(table), mergeAt, sinceOnly: true, table,
        });
        if (activity) {
          refuse(`${activity} ${table} row(s) were created or updated since the merge while the kept customer carried the merged-in billing identity — clearing it now would orphan how they were billed; reconcile billing first, then revert`);
        }
      }
    }
    // Winner customer-level autopay state the merge overwrote directly (the
    // most-restrictive carry): restore the winner's ORIGINAL values, but
    // only where the current value is still the merge-written one — an
    // admin's later autopay change stays put and is reported. Pre-upgrade
    // journals lack winner_autopay_before (no way to detect an
    // autopay-affected merge retroactively) and keep today's behavior: the
    // winner simply stays most-restrictive, never a silent re-enable.
    const autopayBefore = recorded.winner_autopay_before || null;
    if (autopayBefore && autopayBefore.applied && autopayBefore.before) {
      for (const [col, appliedVal] of Object.entries(autopayBefore.applied)) {
        if (mergeWrittenValueUnchanged(winner[col], appliedVal)) {
          winnerPatch[col] = Object.prototype.hasOwnProperty.call(autopayBefore.before, col)
            ? autopayBefore.before[col]
            : null;
        } else {
          skipped.push({ key: `customers.${col}`, reason: 'winner_value_changed_since_merge' });
        }
      }
    }
    // The merge folded the loser's crm/technician notes into the winner;
    // the loser's originals restore from its snapshot, and the winner's own
    // pre-fold notes restore here while the current value is still the
    // merge-written concatenation — an operator who edited the notes since
    // keeps their edit, REPORTED as skipped (never silent). Pre-upgrade
    // journals lack winner_note_appends: the folded text stays.
    const noteAppendsRecorded = recorded.winner_note_appends || null;
    if (noteAppendsRecorded && noteAppendsRecorded.applied && noteAppendsRecorded.before) {
      for (const [col, appliedVal] of Object.entries(noteAppendsRecorded.applied)) {
        if (mergeWrittenValueUnchanged(winner[col], appliedVal)) {
          winnerPatch[col] = Object.prototype.hasOwnProperty.call(noteAppendsRecorded.before, col)
            ? noteAppendsRecorded.before[col]
            : null;
        } else {
          skipped.push({ key: `customers.${col}`, reason: 'winner_value_changed_since_merge' });
        }
      }
    }
    // Winner fields the merge deliberately OVERWROTE: restore each journaled
    // prior value while the winner's current value is still the
    // merge-written one — winner_backfills records what the merge wrote
    // (null for the consent-stamp clear, the loser's value for the
    // address-tuple replacement). A field an admin edited since stays put
    // and is reported.
    for (const [field, prior] of Object.entries(priorValues)) {
      if (prior === null || prior === undefined) continue;
      // Group atomicity (r28/r29): a changed member freezes its WHOLE
      // group — restores included, or the unchanged members would revert
      // around the operator's edit and recreate the mixed fragment.
      if (frozenGroupFields.has(field)) {
        skipped.push({ key: `customers.${field}`, reason: 'winner_value_changed_since_merge' });
        continue;
      }
      const current = winner[field];
      const appliedVal = Object.prototype.hasOwnProperty.call(backfills, field) ? backfills[field] : null;
      const stillMergeWritten = (appliedVal === null || appliedVal === undefined)
        ? (current === null || current === undefined || String(current).trim() === '')
        : mergeWrittenValueUnchanged(current, appliedVal);
      if (stillMergeWritten) {
        winnerPatch[field] = prior;
      } else {
        skipped.push({ key: `customers.${field}`, reason: 'winner_value_changed_since_merge' });
      }
    }
    // Carried number gone from the kept customer (slot emptied or reused for a
    // different number): drop its hold entry so it does not linger pointing at
    // nothing — unless the restore above already rewrote the blob wholesale.
    if (carriedSlotFrozen && !carriedNumberOnWinner()
      && !Object.prototype.hasOwnProperty.call(winnerPatch, 'service_preferences')) {
      let currentPrefs = winner.service_preferences;
      if (typeof currentPrefs === 'string') {
        try { currentPrefs = JSON.parse(currentPrefs); } catch { currentPrefs = null; }
      }
      const heldKeys = currentPrefs && Array.isArray(currentPrefs.unconsented_slot_phone_keys) ? currentPrefs.unconsented_slot_phone_keys : [];
      if (heldKeys.includes(phoneCarry.phone_key)) {
        winnerPatch.service_preferences = { ...currentPrefs, unconsented_slot_phone_keys: heldKeys.filter((k) => k !== phoneCarry.phone_key) };
      }
    }
    // Inherited ADDRESS clears/restores guard their unstamped visits (r16):
    // a visit booked on the winner since the merge (e.g. the public /book
    // flow) carries NO service_address_* stamp of its own — dispatch and
    // the schedule board render it via COALESCE(scheduled_services.
    // service_address_line1, customers.address_line1). The merge-side sweep
    // stamps only the LOSER's pre-merge visits, so a since-merge winner
    // visit relies on the customer row live — vacating the inherited
    // address (or restoring the winner's pre-merge tuple) out from under it
    // re-renders the visit at a different property and can dispatch the
    // tech to the wrong door. Probe winner-owned visits with a NULL stamp
    // for since-merge activity and REFUSE (activity-gate posture — same
    // contract as the billing-identity clear above: the undo reverts only
    // untouched merges, and stamping addresses onto visits mid-undo would
    // be a write the journal never records). Journaled visits are exempt
    // twice over: the merge stamped the loser's unstamped visits BEFORE
    // repointing them, and they move back to the loser here anyway.
    const clearingInheritedAddress = ['address_line1', 'address_line2', 'city', 'state', 'zip']
      .some((f) => Object.prototype.hasOwnProperty.call(winnerPatch, f));
    const keptTimerToRestore = await guardKeptPrefTimerOnUndo(trx, winner, winnerPatch, recorded.kept_customer_timer, { refuse, skipped });
    await restoreMovedPrefRecords(trx, keptTimerToRestore, winnerId, skipped);
    if (clearingInheritedAddress) {
      let unstampedRows = [];
      try {
        unstampedRows = await trx('scheduled_services')
          .where({ customer_id: winnerId })
          .whereNull('service_address_line1')
          .select(['id', ...activityColumnsFor('scheduled_services')]);
      } catch (e) {
        refuse(`Cannot verify scheduled_services for unstamped service addresses (${e.message}) — refusing to revert`);
      }
      const orphanedVisits = countActivityRows(unstampedRows, {
        journaledIds: journaledIdsFor('scheduled_services'), mergeAt, sinceOnly: true, table: 'scheduled_services',
      });
      if (orphanedVisits) {
        refuse(`${orphanedVisits} appointment(s) booked on the kept customer since the merge render their service address from the customer row (no per-visit address stamp) — changing that address now would re-route them to a different property; stamp or correct their service addresses first, then revert`);
      }
    }
    // Inherited SERVICE-CONTACT clears guard post-merge appointments (r17):
    // appointment/service-report comms resolve their recipients LIVE from
    // the customer row at send time (customer-contact.js
    // getAppointmentContacts reads the service_contact* slots gated by the
    // service_contacts_consent_* stamp — scheduled_services rows snapshot
    // NO contact fields), so a visit booked on the winner since the merge
    // relies on the inherited slots for who gets its reminders and reports
    // (recent completions still fan service-report emails, so no status
    // filter). Vacating the slots — or changing the consent stamp that
    // gates the same fanout — out from under those visits silently
    // re-routes their comms to the primary only. Same posture as the
    // address guard above: probe winner-owned visits for since-merge
    // activity (journaled visits are the loser's — already repointed back
    // and out of this winner-scoped read) and REFUSE rather than mutate
    // comms routing mid-undo. The startsWith predicate deliberately covers
    // the consent columns too: a consent restore only ever rides an undo
    // that simultaneously vacates loser slots, and failing closed on it is
    // the activity-gate contract.
    const clearingInheritedServiceContacts = Object.keys(winnerPatch)
      .some((f) => f.startsWith('service_contact'));
    if (clearingInheritedServiceContacts) {
      let contactVisitRows = [];
      try {
        contactVisitRows = await trx('scheduled_services')
          .where({ customer_id: winnerId })
          .select(['id', ...activityColumnsFor('scheduled_services')]);
      } catch (e) {
        refuse(`Cannot verify scheduled_services for appointments relying on the merged-in service contacts (${e.message}) — refusing to revert`);
      }
      const contactOrphans = countActivityRows(contactVisitRows, {
        journaledIds: journaledIdsFor('scheduled_services'), mergeAt, sinceOnly: true, table: 'scheduled_services',
      });
      if (contactOrphans) {
        refuse(`${contactOrphans} appointment(s) booked on the kept customer since the merge resolve their reminder/report contacts live from the customer row — clearing the merged-in service contacts now would silently re-route those comms; confirm or re-enter the contacts first, then revert`);
      }
    }
    // Cached credit balance: when recorded ledger rows moved back above,
    // RECOMPUTE both caches from the ledgers post-move so cache == ledger
    // holds on BOTH sides (customer-credit.js invariant) — and refuse when
    // the winner's spending since the merge has consumed the loser's credit
    // (its ledger would sum negative after giving the rows back). Without
    // moved ledger rows, fall back to moving the snapshot amount only while
    // the winner still holds it.
    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const ledgerMovedBack = plans.some((p) => p.table === 'customer_credit_ledger');
    let creditsMovedBack = 0;
    let loserCreditsAfter = 0;
    if (ledgerMovedBack) {
      const ledgerSum = async (customerId) => {
        const row = await trx('customer_credit_ledger')
          .where({ customer_id: customerId }).sum('delta as total').first();
        return round2(row && row.total);
      };
      const winnerLedgerSum = await ledgerSum(winnerId);
      loserCreditsAfter = await ledgerSum(loserId);
      if (winnerLedgerSum < 0) {
        refuse("The kept customer's spending has consumed the merged-in credit — undoing would leave a negative balance; reconcile credits by hand");
      }
      if (loserCreditsAfter < 0) {
        refuse("The restored customer's credit ledger would go negative — reconcile credits by hand");
      }
      winnerPatch.account_credits = winnerLedgerSum;
      creditsMovedBack = loserCreditsAfter;
      // Post-merge winner rows snapshot balance_after computed while the
      // loser's rows were folded in (r20) — with those rows moved back,
      // the snapshots disagree with the authoritative running sum and C360
      // history would contradict the cache this undo just recomputed.
      // Data-model call: balance_after is a DERIVED column (cache==ledger
      // is this lane's invariant), so recompute the winner's running sum
      // in this transaction rather than leaving stale artifacts. Touches
      // only rows whose snapshot actually drifted; customer_credit_ledger
      // has no updated_at, so this cannot pollute activity signals.
      await trx.raw(
        `UPDATE customer_credit_ledger AS l
            SET balance_after = c.running
           FROM (
             SELECT id, SUM(delta) OVER (ORDER BY created_at, id) AS running
               FROM customer_credit_ledger
              WHERE customer_id = ?
           ) AS c
          WHERE l.id = c.id
            AND l.customer_id = ?
            AND l.balance_after IS DISTINCT FROM c.running`,
        [winnerId, winnerId],
      );
    } else {
      const movedCredits = round2(snapshot.account_credits);
      if (movedCredits > 0) {
        if (Number(winner.account_credits || 0) >= movedCredits) {
          creditsMovedBack = movedCredits;
          loserCreditsAfter = movedCredits;
        } else {
          // Cache-only (legacy) balance the merge moved, and the kept
          // customer has since spent below it. Reporting a skip here
          // completed the undo while REVIVING THE CUSTOMER WITHOUT ITS
          // CREDIT and leaving the remainder on the winner — money split
          // across two accounts. Money is all-or-nothing (same contract as
          // the ledger path's negative-balance refusal): REFUSE (409, zero
          // writes) before anything is restored.
          refuse("The kept customer's balance has fallen below the credit this merge moved — undoing would restore the customer without it and strand the remainder; reconcile credits by hand");
        }
      }
    }
    if (Object.keys(winnerPatch).length) {
      await trx('customers').where({ id: winnerId }).update({ ...winnerPatch, updated_at: trx.fn.now() });
      winnerBeforeUndo = winner;
      winnerPatchApplied = winnerPatch;
      undoLockedAt = new Date();
    }
    if (!ledgerMovedBack && creditsMovedBack) {
      await trx('customers').where({ id: winnerId }).decrement('account_credits', creditsMovedBack);
    }

    // Un-retire the loser from the snapshot: exactly what the retire cleared.
    // Anything the merge merely folded (notes appends, pref merges, dropped
    // derived rows) is out of scope — the snapshot keeps the originals.
    // `active`/`deleted_at` restore the SNAPSHOT values, not literals (r20):
    // a loser an admin deliberately deactivated before the merge must come
    // back deactivated — hardcoding active:true resurrected it.
    const restore = {
      active: snapshot.active !== false,
      deleted_at: snapshot.deleted_at || null,
      phone: snapshot.phone,
      email: snapshot.email || null,
      payer_id: snapshot.payer_id || null,
      billing_mode: snapshot.billing_mode || null,
      is_primary_profile: snapshot.is_primary_profile === true,
      account_credits: loserCreditsAfter,
      updated_at: trx.fn.now(),
    };
    // Restore the RECORDED transferred id, not the snapshot's: in the
    // derived-Stripe case (neither customer row named a profile, the
    // loser's saved cards identified one) the snapshot holds null while the
    // repointed cards live on the derived profile — the restored loser must
    // own it or its cards reference a Stripe customer its row doesn't
    // have. In the loser-only-profile case the two values are identical.
    // Guarded as elsewhere: stripeMovedBack is only true when the id
    // provably still sat on the winner (drift and post-merge-cards
    // refusals above).
    if (stripeMovedBack) {
      restore.stripe_customer_id = transferredStripe;
    } else if (!transferredStripe && snapshot.stripe_customer_id) {
      // SHARED-profile case: both rows named the SAME Stripe customer
      // pre-merge (a differing pair is refused at merge time), so nothing
      // was transferred (stripe_transferred_id null) and the retire cleared
      // the loser's copy. Restoring the snapshot's own id is safe — the
      // winner keeps the shared profile, and without it the loser's
      // returned cards would reference a Stripe customer its row doesn't
      // have. The drift-skip case (transferredStripe set but not moved
      // back) deliberately still restores NO id.
      restore.stripe_customer_id = snapshot.stripe_customer_id;
    }
    // EXPLICIT claim check — NOT an exception guard. customers.email has NO
    // unique constraint: 20260417000010 ("allow_duplicate_customer_emails")
    // dropped customers_email_unique and 20260504000008 dropped it again
    // and put a NON-unique index in its place, so the restore below can
    // never raise 23505 and an exception-based guard silently passes. If
    // another LIVE customer now holds this address, restoring it would
    // leave every repointed sendable (estimates, contracts, queued runs)
    // targeting a mailbox that belongs to someone else — identity is never
    // partially restored, so REFUSE (409, zero writes). The winner is
    // excluded: it holds the address only because this merge backfilled
    // it, and the winner-side patch above vacates it in this same
    // transaction.
    if (restore.email) {
      const emailKeyNorm = String(restore.email).trim().toLowerCase();
      // SERIALIZE the claim: customers.email has no unique constraint, so
      // nothing stops a third customer from taking the address between the
      // check below and this transaction's commit. Both sides take a
      // deterministic advisory xact lock on the NORMALIZED address.
      // KEY DERIVATION (must stay byte-identical in every file that writes
      // customers.email — extend ALL in the same commit):
      //   pg_advisory_xact_lock(hashtextextended(
      //     'customer-email:' || lower(trim(<email>)), 0))
      // Transaction-scoped, so it releases on commit/rollback. Locked
      // writers: the Customer 360 edit (routes/admin-customers.js) and the
      // Intelligence Bar's update_customer tool
      // (services/intelligence-bar/tools.js) — the operator-driven paths
      // that can realistically assign an address while an undo runs — plus
      // (r16) the AUTOMATED backfill writers that fill an EXISTING
      // customer's empty email from intake data, all through
      // customer-email-fanout.js applyCustomerUpdatesWithEmailClaimGuard:
      // the lead webhook (routes/lead-webhook.js), the public quote flow
      // (routes/public-quote.js), and the call pipeline's two contact
      // backfills (services/call-recording-processor.js). Those sites are
      // proceed-with-fresh-read: they re-check the claim under the lock and
      // DROP only the email fill when it is claimed — they are never
      // blocked into failing the intake write.
      // DELIBERATELY NOT locked: customer CREATION paths (signup, intake,
      // booking) — locking every insert that carries an email is out of
      // proportion to the risk, and a brand-new signup claiming exactly the
      // restored address in that window is vanishingly rare and self-heals
      // (the undo simply refuses on the next attempt).
      await require('../utils/customer-comms-lock').lockCustomerEmail(trx, emailKeyNorm);
      // Serialization ONLY — no claimant refusal (r29, same product ruling
      // as the operator writers): customers.email is deliberately
      // non-unique (20260417000010 — spouses and shared household/business
      // accounts share addresses), and a loser who ALREADY shared its
      // address before the merge must not become permanently irreversible
      // because the other holder is still active. The lock is what the
      // concurrent writers need (their claim probes run under this key);
      // the share itself is supported state. Surfaced in the result as a
      // notice, never a block.
      try {
        const sharedHolder = await trx('customers')
          .whereRaw('lower(email) = ?', [emailKeyNorm])
          .whereNotIn('id', [loserId, winnerId])
          .where('active', true)
          .whereNull('deleted_at')
          .first('id');
        if (sharedHolder) {
          // The restore still proceeds — this is supported shared state,
          // logged for the audit trail only (a `skipped` entry would
          // misreport the restore as not-done).
          logger.info(`[customer-dedupe] restored customer ${loserId}'s email is shared with live customer ${sharedHolder.id} (supported — 20260417000010)`);
        }
      } catch (e) {
        refuse(`Cannot verify whether the merged-away customer's email is shared (${e.message}) — refusing to revert`);
      }
    }
    try {
      await trx.transaction(async (sp) => {
        await sp('customers').where({ id: loserId }).update(restore);
      });
    } catch (e) {
      // Belt-and-braces only: no unique constraint on customers.email
      // exists today (see above), so this cannot fire — but if one is ever
      // restored, fail the same way the explicit check does rather than
      // half-restoring the identity.
      if (!(e && e.code === '23505')) throw e;
      refuse("The merged-away customer's email address is now used by another live customer — restoring the account with it would leave its communications targeting someone else's mailbox; resolve the address conflict first, then revert");
    }

    // Rebuild the loser's plan-rate components deleted by the merge (local
    // codex P0 on #3245): the restored customer keeps their positive
    // scalar, so an empty ledger would hand their next gate-on re-quote
    // the whole-scalar replace. Journaled rows restore verbatim; a journal
    // predating the capture restores nothing (the accept-time review alert
    // covers those customers). Fail-closed: a restore failure aborts the
    // undo rather than half-restoring billing state.
    const planRateRows = Array.isArray(recorded.plan_rate_rows) ? recorded.plan_rate_rows : [];
    if (planRateRows.length) {
      await trx.transaction(async (sp) => {
        if (!(await sp.schema.hasTable('customer_plan_rates'))) return;
        for (const row of planRateRows) {
          await sp('customer_plan_rates')
            .insert({
              customer_id: loserId,
              family_key: row.family_key,
              monthly_rate: row.monthly_rate,
              source: row.source || 'merge_undo',
              source_estimate_id: row.source_estimate_id || null,
              effective_at: new Date(),
              updated_at: new Date(),
            })
            .onConflict(['customer_id', 'family_key'])
            .merge({ monthly_rate: row.monthly_rate, updated_at: new Date() });
        }
      });
    }

    if (acceptanceStampTouched) {
      let remainingLatest = null;
      try {
        const rows = await trx('estimate_acceptances').where({ customer_id: winnerId }).select('terms_version');
        remainingLatest = rows.map((r) => String(r.terms_version || '')).filter(Boolean).sort().pop() || null;
      } catch (e) {
        // Fail CLOSED: an undo that cannot verify the kept customer's
        // acceptance history could leave a stale stamp behind.
        refuse(`Could not verify the kept customer's acceptance history (${e.message}) — undo refused.`);
      }
      if (remainingLatest) {
        const current = await trx('customers').where({ id: winnerId }).first('accepted_terms_version');
        const cur = current?.accepted_terms_version ? String(current.accepted_terms_version) : '';
        if (remainingLatest > cur) {
          await trx('customers').where({ id: winnerId }).update({ accepted_terms_version: remainingLatest, updated_at: trx.fn.now() });
        }
      }
    }

    // Ownership-REMOVING side of the undo (codex r25 P2): the merge withdrew
    // every packet invoice the inherited payer took over, and an undo that
    // clears or restores `payer_id` hands that debt back to self-pay. Without
    // this the rows keep their `payer_billed:` stamps, billing holds and payer
    // alerts forever — their send and payment rails stay blocked. Run for both
    // records (the loser's invoices moved back to it during the un-repoint
    // above) and only here, after the winner patch AND the loser restore have
    // committed, so the resolver reads the post-undo Bill-To. Reconciliation
    // resolves ownership per packet and releases nothing that still has a live
    // payer, so an undo that leaves the payer in place is a no-op.
    // The LOSER runs unconditionally (audit P1): a payer-linked winner
    // absorbing a self-pay loser withdraws the loser's invoices while writing
    // no backfill at all, so gating on the winner's payer left exactly that
    // direction's restored rows stamped and unpayable. Splitting the loser
    // back out always changes its Bill-To. The WINNER's own invoices are
    // reconciled only when the undo actually moved its payer.
    const Packets = require('./visit-completion-packets');
    await Packets.reconcileWithdrawnPacketInvoices(trx, { customerId: loserId });
    if (Object.prototype.hasOwnProperty.call(winnerPatch, 'payer_id')) {
      await Packets.reconcileWithdrawnPacketInvoices(trx, { customerId: winnerId });
    }

    // ADMIN-BUG-R57: an undone merge is an explicit operator decision to
    // keep these two records separate. Without a dismissal, the next
    // findDuplicateGroups/runAutoMergeSweep tick sees the same live pair
    // sharing a phone with the SAME empty blocker set the shell had before
    // (the undo repointed exactly those rows back), classifies it 'green'
    // again, and re-merges it — silently reversing the undo overnight.
    // Record the dismissal in the SAME transaction as the undo, mirroring
    // runRedPairAutoDismissSweep's own write (:2544-2553): idempotent via
    // the ordered-pair unique constraint, so a re-run or a race with a
    // manual dismissal is an ignored conflict, never an error.
    // Codex round 1 P2: a PLAIN dismissal (any reason) used to hide the pair
    // from findDuplicateGroups' default read too — the review queue, the
    // dashboard alert, the IB tool and the manual-merge eligibility recheck
    // ALL stopped seeing it, with no reopen endpoint. UNDO_MERGE_DISMISSAL_REASON
    // is a sentinel findDuplicateGroups recognizes and, by default, does NOT
    // hide behind — only runAutoMergeSweep opts in (respectUndoMergeSuppression)
    // to treat it as suppressing. The pair stays fully reviewable for a human
    // to re-merge on purpose; it just never auto-merges again.
    const [dismissA, dismissB] = pairKey(winnerId, loserId);
    await acquirePairAdjudicationLock(trx, dismissA, dismissB);
    await trx('customer_duplicate_dismissals')
      .insert({
        customer_id_a: dismissA,
        customer_id_b: dismissB,
        reason: UNDO_MERGE_DISMISSAL_REASON,
        created_by: performedBy || 'unknown',
      })
      .onConflict(['customer_id_a', 'customer_id_b'])
      .ignore();
    await require('./home-people').restoreTiesAfterUndo(trx, [winnerId, loserId], recorded.home_ties);

    await trx('customer_merge_journal').where({ id: journalId }).update({
      undone_at: trx.fn.now(),
      undone_by: performedBy || 'unknown',
    });

    // ID-only in plaintext logs — the full staff identity lives in the
    // journal's undone_by audit column, never the log stream.
    logger.info(`[customer-dedupe] merge ${journalId} reverted: ${loserId} split back out of ${winnerId} by tech ${performedById || 'unknown'}`);
    return {
      journalId,
      winnerId,
      loserId,
      repointedBack,
      skipped,
      stripeMovedBack,
      creditsMovedBack,
      loserName: [snapshot.first_name, snapshot.last_name].filter(Boolean).join(' ') || 'Unknown',
      winnerName: [winner.first_name, winner.last_name].filter(Boolean).join(' ') || 'Unknown',
    };
  });

  // Post-commit on purpose: a failed event must never roll back the revert
  // (the recorder never throws — awaited so the row lands before the undo
  // reports done). No-op when the reverted patch touched no contact slot.
  if (winnerBeforeUndo && winnerPatchApplied) {
    await require('./service-contact-events').recordServiceContactChanges({
      customerId: result.winnerId,
      before: winnerBeforeUndo,
      after: { ...winnerBeforeUndo, ...winnerPatchApplied },
      source: 'dedupe_undo',
      adminUserId: performedById || null,
      occurredAt: undoLockedAt,
    });
  }

  // Post-commit on purpose: a failed bell must never roll back the revert.
  try {
    const back = Object.values(result.repointedBack).reduce((n, c) => n + Number(c || 0), 0);
    const skippedNote = result.skipped.length
      ? ` ${result.skipped.length} item(s) could not be restored automatically (state moved on since the merge).`
      : '';
    const { fitAction } = require('./admin-alert-names');
    const notRestored = result.skipped.length;
    // fyi with fyiRow, like the merge digest: converting it changes no ring.
    await require('./admin-alert-compose').raiseAdminAlert('customer', {
      area: 'Customers',
      action: fitAction('Customers', result.loserName, [
        (n) => `merge undone, ${n} restored`,
        (n) => `${n} restored`,
      ]),
      why: notRestored
        ? `${back} record${back === 1 ? '' : 's'} moved back, and ${notRestored} could not be restored because they changed since the merge.`
        : `${back} record${back === 1 ? '' : 's'} moved back to the restored customer.`,
      severity: 'fyi',
      link: `/admin/customers?customerId=${result.loserId}`,
      subject: { type: 'customer', id: result.loserId },
      doneWhen: 'already_done',
      who: 'person',
    }, {
      fyiRow: true,
      detail: `${result.loserName} was split back out of ${result.winnerName}; ${back} row(s) repointed back.${skippedNote}`,
      metadata: {
        journalId: result.journalId,
        skipped: result.skipped,
        stripeMovedBack: result.stripeMovedBack,
      },
    });
  } catch (notifyErr) {
    logger.warn(`[customer-dedupe] revert notify failed (non-blocking): ${notifyErr.message}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Merge effect reader (shared preview)
// ---------------------------------------------------------------------------

// What executeMerge WOULD do to related rows for (winnerId, loserId), read
// through the same table sets the executor sweeps — the schema-driven FK
// columns (customerFkColumns), the polymorphic recipient pointers
// (POLYMORPHIC_CUSTOMER_POINTERS, rows typed 'customer'), and the referral
// enrollment fold (balances added, promoter-keyed rows repointed). Read-only;
// runs on any knex handle, so a caller holding the executor's row locks (an
// approved-card recheck inside the merge transaction) sees the same answer
// the executor is about to act on. Per-table counts are best-effort: a table
// that fails to count is reported as 'unknown', never a thrown error — one
// bad table must not blank the whole disclosure.
//   moving:   { [table]: n | 'unknown', [table.idColumn]: n | 'unknown', total_rows }
//             (zero counts are dropped)
//   referral: { loser_enrolled, folded_into_winner_promoter, loser_promoter_id,
//               winner_promoter_id, balances_added: { [counter]: n },
//               promoter_rows: { referrals, referral_invites, referral_clicks, referral_payouts } }
async function previewMergeEffects(database, winnerId, loserId) {
  const moving = {};
  let total = 0;
  const countInto = async (key, build) => {
    try {
      const row = await build().count({ n: '*' }).first();
      const n = Number(row?.n || 0);
      if (n > 0) { moving[key] = (Number(moving[key]) || 0) + n; total += n; }
    } catch (err) {
      moving[key] = 'unknown';
      logger.warn(`[customer-dedupe] previewMergeEffects: count failed for ${key}: ${err.message}`);
    }
  };
  let fkColumns = [];
  try {
    fkColumns = await customerFkColumns(database);
  } catch (err) {
    moving.fk_sweep = 'unknown';
    logger.warn(`[customer-dedupe] previewMergeEffects: customerFkColumns failed: ${err.message}`);
  }
  const byTable = new Map();
  for (const { table_name: table, column_name: column } of fkColumns) {
    if (!byTable.has(table)) byTable.set(table, []);
    byTable.get(table).push(column);
  }
  // Sequential per-column, concurrent per-table: two FK columns on one table
  // are rare, but summing them concurrently would race on one accumulator.
  await Promise.all([...byTable].map(async ([table, columns]) => {
    for (const column of columns) {
      await countInto(table, () => {
        let q = database(table).where(column, loserId);
        if (table === 'appointment_card_requests' && typeof q.whereNot === 'function') {
          q = q.whereNot('kind', 'customer');
        }
        return q;
      });
    }
  }));
  await Promise.all(POLYMORPHIC_CUSTOMER_POINTERS.map(({ table, typeColumn, idColumn }) =>
    countInto(`${table}.${idColumn}`, () => database(table).where({ [typeColumn]: 'customer', [idColumn]: loserId }))));
  moving.total_rows = total;
  return { moving, referral: await referralFoldEffects(database, winnerId, loserId) };
}

/**
 * The merge mutations the FK/polymorphic sweep CANNOT see, because the
 * customer id they key on is not a column: the loser's unstamped visits
 * (stamped with the loser's own address before the repoint so the schedule
 * board cannot dispatch to the winner's house), an operator's
 * call_log.metadata.customer_link_override, the irrigation weekly delivery
 * identity embedded in email_messages.trigger_event_id, and the sprinkler
 * "home changed" stamp. Disclosed on the card and pinned in the effects
 * fingerprint (codex #4348 r9 P2) — without this, such a row could be
 * created during the pending window and still be rewritten by an approval
 * that never mentioned it. Keys are the executor's own `repointed` keys.
 * Omitted entirely when nothing of the sort exists.
 */
async function nonFkMergeRewrites(database, winner, loser) {
  const out = {};
  const countInto = async (key, build) => {
    try {
      const row = await build().count({ n: '*' }).first();
      const n = Number(row?.n || 0);
      if (n > 0) out[key] = n;
    } catch (err) {
      out[key] = 'unknown';
      logger.warn(`[customer-dedupe] nonFkMergeRewrites: count failed for ${key}: ${err.message}`);
    }
  };
  // Only when the loser HAS an address — the executor's own condition.
  if (loser.address_line1) {
    await countInto('scheduled_services.service_address_stamp', () => database('scheduled_services')
      .where({ customer_id: loser.id }).whereNull('service_address_line1'));
  }
  await countInto('call_log.customer_link_override', () => database('call_log')
    .whereRaw("metadata -> 'customer_link_override' ->> 'customer_id' = ?", [String(loser.id)]));
  await countInto('email_messages.trigger_event_id', () => database('email_messages')
    .where('trigger_event_id', 'like', `irrigation.weekly:${loser.id}:%`));
  // A pure predicate, not a count: the same premise test the executor runs.
  try {
    const fanout = require('./customer-address-fanout');
    if (fanout.addressMatchKey(winner?.address_line1) && fanout.addressMatchKey(loser?.address_line1)
      && fanout.homesDiffer(winner, loser)) {
      out['property_preferences.irrigation_home_changed_at'] = 'stamped';
    }
  } catch (err) {
    out['property_preferences.irrigation_home_changed_at'] = 'unknown';
    logger.warn(`[customer-dedupe] nonFkMergeRewrites: sprinkler move premise failed: ${err.message}`);
  }
  await predictTimerEffects(database, winner, loser, out);
  return out;
}

// What the merge does to a sprinkler timer, for the approval card. Each key's value is the timer it names, as
// brand/model/app ('-' for an empty field), so the card shows which timer, and the fingerprint (which pins it)
// changes when a timer is entered, removed or edited on either side after the card was prepared: the locked
// recheck then refuses the stale approval. The loser's timer never comes over. Keys, when they apply:
// - sprinkler_timer_cleared: the loser's row moves whole (the kept customer has none) and its timer is cleared (the
//   executor's own key for it, settleMovedPrefTimer, where it counts rows);
// - merged_away_sprinkler_timer_dropped: two rows fold, and the loser's timer goes with its row;
// - kept_customer_sprinkler_timer_cleared: the kept customer's own timer goes because their home changes (a fold,
//   or settleKeptPrefTimer when only they have a row).
async function predictTimerEffects(database, winner, loser, out) {
  const key = (name) => `property_preferences.${name}`;
  const text = (row) => CONTROLLER_TIMER_FIELDS.map((field) => row?.[field] ?? '-').join('/');
  try {
    const rows = await database('property_preferences').whereIn('customer_id', [winner.id, loser.id])
      .select('customer_id', ...CONTROLLER_TIMER_FIELDS);
    const rowOf = (customer) => rows.find((r) => String(r.customer_id) === String(customer.id));
    const winnerRow = rowOf(winner);
    const loserRow = rowOf(loser);
    if (hasControllerTimer(loserRow)) out[key(winnerRow ? 'merged_away_sprinkler_timer_dropped' : 'sprinkler_timer_cleared')] = text(loserRow);
    if (Object.keys(settleKeptControllerTimer(winnerRow, timerPremiseOf(winner, loser))).length) {
      out[key('kept_customer_sprinkler_timer_cleared')] = text(winnerRow);
    }
  } catch (err) {
    out[key('sprinkler_timer_cleared')] = 'unknown';
    logger.warn(`[customer-dedupe] nonFkMergeRewrites: sprinkler timer prediction failed: ${err.message}`);
  }
}

async function referralFoldEffects(database, winnerId, loserId) {
  let loserPromoter = await database('referral_promoters').where({ customer_id: loserId }).first();
  if (!loserPromoter) return { loser_enrolled: false };
  let winnerPromoter = await database('referral_promoters')
    .where({ customer_id: winnerId }).whereNot({ id: loserPromoter.id }).first();
  // Under the executor's transaction (the locked recheck), LOCK both
  // promoter rows and re-read them, so the balances this fingerprint states
  // are the balances the fold will actually add up (codex #4348 r10 P1).
  // Referral writes do not take the customer or pair locks — a unique click
  // increments total_clicks straight off the promoter row
  // (routes/referral-links.js) — so without this a click, reward or payout
  // landing after the locked check folds counters nobody approved, and one
  // landing after the executor's own reread is erased when the loser row is
  // zeroed. pg_advisory locks do not cover rows; FOR UPDATE does, and it is
  // an xact lock, so it is still held through the fold below. Locked in one
  // id-ordered statement: two merges sharing a promoter (A+B and A+C) then
  // queue instead of deadlocking.
  if (database.isTransaction) {
    const ids = [loserPromoter.id, winnerPromoter?.id].filter(Boolean);
    await database('referral_promoters').whereIn('id', ids).orderBy('id').forUpdate().select('id');
    loserPromoter = await database('referral_promoters').where({ id: loserPromoter.id }).first();
    if (!loserPromoter) return { loser_enrolled: false };
    if (winnerPromoter) winnerPromoter = await database('referral_promoters').where({ id: winnerPromoter.id }).first();
  }
  const promoter_rows = {};
  for (const table of ['referrals', 'referral_invites', 'referral_clicks', 'referral_payouts']) {
    const row = await database(table).where({ promoter_id: loserPromoter.id }).count({ n: '*' }).first();
    promoter_rows[table] = Number(row?.n || 0);
  }
  if (!winnerPromoter) {
    // No fold: the loser's enrollment row itself repoints onto the winner in
    // the FK sweep (referral_promoters.customer_id) and keeps its balances.
    return { loser_enrolled: true, folded_into_winner_promoter: false, loser_promoter_id: loserPromoter.id, winner_promoter_id: null, balances_added: {}, promoter_rows };
  }
  const balances_added = {};
  for (const col of REFERRAL_FOLD_COUNTERS) {
    const add = Number(loserPromoter[col] || 0);
    if (add) balances_added[col] = add;
  }
  return { loser_enrolled: true, folded_into_winner_promoter: true, loser_promoter_id: loserPromoter.id, winner_promoter_id: winnerPromoter.id, balances_added, promoter_rows };
}

// One advisory lock per unordered pair, transaction-scoped: taken by the
// dismissal writers (admin route, red-pair auto-dismiss sweep) and by a
// confirmed-card merge's final eligibility recheck, so the two verdicts
// cannot interleave.
async function acquirePairAdjudicationLock(trx, aId, bId) {
  // LOWERCASED before sorting and hashing (codex #4348 r10 P1). The
  // dismissal routes accept case-insensitive UUIDs and Postgres canonicalizes
  // what it stores, so an operator's uppercase "not a duplicate" and the
  // Intelligence Bar's lowercase merge would otherwise hash to two DIFFERENT
  // advisory keys — the two writers would not serialize, and a dismissal
  // committing after the merge's eligibility read would not stop the merge.
  // Case-folding is the whole point: these are the same pair.
  const key = `customer-duplicate-pair:${[String(aId).toLowerCase(), String(bId).toLowerCase()].sort().join(':')}`;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [key]);
}

// The collection-case reconciliation rule, shared by the executor and the
// preview (codex #4348 r5 P1): among the live cases that land under the
// winner (ordered approved_at desc), surplus 'approved' rows revert to
// 'proposed' — all of them when a dialing/held row exists, otherwise all
// but the newest approval. dialing/held rows are never touched.
function surplusApprovedCollectionCases(liveCases) {
  const approved = liveCases.filter((c) => c.current_state === 'approved');
  const hasClaimedOrHeld = liveCases.length > approved.length;
  return hasClaimedOrHeld ? approved : approved.slice(1);
}

// What the executor's post-repoint reconcile WOULD do to collection cases:
// every live (approved/dialing/held) case on either side with its state and
// version, the approvals the merge would revoke, and whether a dialing case
// defers it. Read over any knex handle so the under-lock recheck sees the
// same answer; a case moving proposed→approved (or an approval rotating)
// during the pending window changes the fingerprint and refuses the merge
// instead of silently revoking an approval the operator never saw. An
// absent table (pre-collections environment) reads as `available: false`;
// any other read error fails the preview, as the executor's reconcile does.
async function previewCollectionCaseReconciliation(database, winnerId, loserId) {
  let rows;
  try {
    rows = await database('collection_cases')
      .whereIn('customer_id', [winnerId, loserId])
      .whereIn('current_state', ['approved', 'dialing', 'held'])
      // approved_at decides which approval survives the reconcile, so it
      // leads — but it ties, and this list is fingerprinted, so the unique
      // id breaks the tie (codex #4348 r9 P2).
      .orderBy('approved_at', 'desc')
      .orderBy('id')
      .select('id', 'customer_id', 'current_state', 'case_version');
  } catch (err) {
    if (err && err.code === '42P01') return { available: false, live: [], demoted_to_proposed: [], defers_on_dialing: false };
    throw err;
  }
  const liveCases = (Array.isArray(rows) ? rows : []).map((c) => ({
    id: String(c.id),
    side: String(c.customer_id) === String(winnerId) ? 'winner' : 'loser',
    current_state: c.current_state,
    case_version: c.case_version == null ? null : Number(c.case_version),
  }));
  return {
    available: true,
    live: liveCases.map(({ id, side, current_state, case_version }) => ({ id, side, state: current_state, case_version })),
    demoted_to_proposed: surplusApprovedCollectionCases(liveCases).map((c) => c.id),
    defers_on_dialing: liveCases.some((c) => c.current_state === 'dialing'),
  };
}

// Deterministic JSON: object keys sorted at every depth, arrays left in
// their (meaning-bearing, source-pinned) order. Used for the effects
// fingerprint the executor re-derives under its locks and compares exactly.
function stableStringify(value) {
  // A Date has no own enumerable keys, so the object branch below used to
  // serialize EVERY timestamp as `{}` (codex #4348 r14 P1). Handled here as
  // well as in normalizeDisclosedTimestamps so a Date introduced by a future
  // reader can never silently collapse out of the fingerprint again.
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

// Postgres returns every timestamp column as a Date object. A Date has no
// own enumerable keys, so it serialized as `{}` in the fingerprint AND the
// authorization contract's object renderer treated it as empty — the loser's
// service_contacts_consent_at transferred onto the winner without appearing
// on the card and without being pinned (codex #4348 r14 P1). This is true of
// EVERY timestamp the effect set discloses, not just the consent stamp, so it
// is normalized once over the whole set rather than at each reader: the card
// renders the ISO string the operator approves, and that same string is what
// the executor's locked recheck compares. Non-plain objects other than Date
// are left exactly as they are rather than rebuilt into index maps.
function normalizeDisclosedTimestamps(value) {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalizeDisclosedTimestamps);
  if (value && typeof value === 'object' && (value.constructor === Object || value.constructor === undefined)) {
    const out = {};
    for (const k of Object.keys(value)) out[k] = normalizeDisclosedTimestamps(value[k]);
    return out;
  }
  return value;
}

// EVERYTHING a merge of (winner, loser) would do beyond the row retire,
// stated as the IB confirmation card discloses it, plus one stable
// fingerprint of it all (key-sorted JSON). Read over any knex handle: the
// preview reads it unlocked at card time, executeMerge recomputes it over
// the locked rows and refuses on any difference (expectedEffectsFingerprint).
// `winner` / `loser` are full customer rows (select *).
// The loser-row state the merge DELIBERATELY never copies onto the winner
// (BACKFILL_FIELDS excludes money/tier/stage; password_hash is never moved):
// a positive monthly_rate, a membership tier, a live pipeline stage, a
// portal login. Retiring the loser drops each of these silently — after the
// merge every moved visit bills at the WINNER's rate — so the card states
// both sides' values and pins them (codex #4348 r14 P1). null when the
// loser carries nothing the winner would not keep anyway.
function predictLoserStateDiscarded(winner, loser) {
  const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  const tier = (row) => row.waveguard_tier ?? row.tier ?? null;
  const out = {};
  const loserRate = num(loser.monthly_rate);
  if (loserRate > 0 && loserRate !== num(winner.monthly_rate)) {
    out.monthly_rate = { loser: loserRate, winner: num(winner.monthly_rate) };
  }
  if (tier(loser) && tier(loser) !== tier(winner)) {
    out.membership_tier = { loser: tier(loser), winner: tier(winner) };
  }
  if (loser.pipeline_stage && REAL_CUSTOMER_STAGES.has(loser.pipeline_stage) && loser.pipeline_stage !== winner.pipeline_stage) {
    out.pipeline_stage = { loser: loser.pipeline_stage, winner: winner.pipeline_stage || null };
  }
  if (loser.password_hash) out.portal_login = { loser: true, winner: !!winner.password_hash };
  return Object.keys(out).length ? out : null;
}

// The unique-key collisions the sweep will hit that the CURRENT rows make
// predictable — each one runs its UNIQUE_COLLISION_HANDLERS entry, which
// merges or deletes rows the journal cannot replay backwards, so the queue
// undo refuses the merge (codex #4348 r14 P2). Read from the same rows the
// executor sweeps: singleton pref rows on both sides, tags both records
// carry, conversation threads on the same (channel, endpoint). Sorted so
// the fingerprint is stable; a table that does not exist yet (42P01) is
// simply not predicted.
async function predictFamilyCollisionFold(database, winnerId, loserId, details) {
  let pairRows = [];
  try {
    pairRows = await database('multi_home_family_members')
      .whereIn('customer_id', [winnerId, loserId])
      .select('customer_id', 'family_id');
  } catch (e) {
    if (e && e.code === '42P01') return;
    throw e;
  }
  const list = Array.isArray(pairRows) ? pairRows : [];
  const winRow = list.find((r) => String(r.customer_id) === String(winnerId));
  const loseRow = list.find((r) => String(r.customer_id) === String(loserId));
  if (!winRow || !loseRow) return;
  let loserFamilyRows = [];
  try {
    loserFamilyRows = await database('multi_home_family_members')
      .where({ family_id: loseRow.family_id })
      .select('customer_id');
  } catch (e) {
    if (!(e && e.code === '42P01')) throw e;
  }
  const remainingAfterLoserDrop = (Array.isArray(loserFamilyRows) ? loserFamilyRows : [])
    .map((r) => String(r.customer_id))
    .filter((id) => id !== String(loserId))
    .sort();
  const dissolvedMembers = remainingAfterLoserDrop.length === 1
    ? [String(loserId), ...remainingAfterLoserDrop].sort()
    : [String(loserId)];
  details.multi_home_family_members = {
    summary: remainingAfterLoserDrop.length === 1
      ? 'removing the archived record dissolves a 2-profile Same-Family group, ending Multi-Home eligibility for both listed members'
      : 'both records are in a Same-Family group: the archived record\'s link is removed while the surviving record\'s link is kept',
    affectedMembers: dissolvedMembers,
    sameFamily: String(winRow.family_id) === String(loseRow.family_id),
  };
}

async function predictExtraTableCollisionFolds(database, read, winnerId, loserId, details) {
  await AutomationMerge.predictAutomationFolds(read, winnerId, loserId, details);
  const rawMoveRows = await read('customer_moves', ['customer_id', 'status']);
  const moveRows = (Array.isArray(rawMoveRows) ? rawMoveRows : [])
    .filter((r) => r.status === 'open' || r.status === 'submitted');
  const liveMoveOwners = new Set(moveRows.map((r) => String(r.customer_id)));
  if (liveMoveOwners.has(String(winnerId)) && liveMoveOwners.has(String(loserId))) {
    details.customer_moves = 'both records have an open move: the surviving record\'s move stays open and the archived record\'s move is closed';
  }
  const rawApptCardRows = await read('appointment_card_requests', ['customer_id', 'kind', 'status']);
  const pendingApptCardOwners = new Set(
    (Array.isArray(rawApptCardRows) ? rawApptCardRows : [])
      .filter((r) => r.kind === 'customer' && r.status === 'pending')
      .map((r) => String(r.customer_id)),
  );
  if (pendingApptCardOwners.has(String(loserId))) {
    details.appointment_card_requests = pendingApptCardOwners.has(String(winnerId))
      ? 'both records have a pending standalone Auto Pay setup link: the archived record\'s link is expired in place'
      : 'archived record has a pending standalone Auto Pay setup link: it is expired in place rather than transferred';
  }
  const rawFollowupRows = await read('click_followup_actions', ['customer_id', 'status']);
  const openFollowupOwners = new Set(
    (Array.isArray(rawFollowupRows) ? rawFollowupRows : [])
      .filter((r) => r.status === 'pending' || r.status === 'drafted')
      .map((r) => String(r.customer_id)),
  );
  if (openFollowupOwners.has(String(winnerId)) && openFollowupOwners.has(String(loserId))) {
    details.click_followup_actions = 'both records have an open follow-up action: the archived record\'s duplicate action is dismissed and any pending draft rejected';
  }
  const ids = [winnerId, loserId];
  const promoSpecs = [
    ['estimate_promo_codes', 'redeemed_customer_id'],
    ['invoice_promo_codes', 'customer_id'],
  ];
  for (const [promoTable, ownerCol] of promoSpecs) {
    let promoRows = [];
    try {
      promoRows = await database(promoTable)
        .whereIn(ownerCol, ids)
        .where({ status: 'redeemed' })
        .whereNotNull('discount_id')
        .select(ownerCol, 'discount_id');
    } catch (e) {
      if (!(e && e.code === '42P01')) throw e;
    }
    const promoList = Array.isArray(promoRows) ? promoRows : [];
    const winDiscounts = new Set(promoList.filter((r) => String(r[ownerCol]) === String(winnerId)).map((r) => String(r.discount_id)));
    const sharedDiscounts = [...new Set(promoList
      .filter((r) => String(r[ownerCol]) === String(loserId) && winDiscounts.has(String(r.discount_id)))
      .map((r) => String(r.discount_id)))].sort();
    if (sharedDiscounts.length) details[promoTable] = { shared_redeemed_discounts: sharedDiscounts };
  }
  const rawReviewRows = await read('review_sequences', ['id', 'customer_id', 'status']);
  const activeReviewRows = (Array.isArray(rawReviewRows) ? rawReviewRows : [])
    .filter((r) => r.status === 'active');
  const winSeqIds = activeReviewRows.filter((r) => String(r.customer_id) === String(winnerId)).map((r) => String(r.id)).sort();
  const loseSeqIds = activeReviewRows.filter((r) => String(r.customer_id) === String(loserId)).map((r) => String(r.id)).sort();
  if (winSeqIds.length && loseSeqIds.length) {
    details.review_sequences = {
      summary: 'both records have an active review drip: the archived record\'s sequence is stopped',
      surviving_sequence_ids: winSeqIds,
      archived_sequence_ids: loseSeqIds,
    };
  }
}

async function predictPropertyAndThreadFolds(read, winner, loser, details) {
  const winnerId = winner.id;
  const loserId = loser.id;
  const propertyRows = await read('customer_properties', ['customer_id', 'is_primary', 'active']);
  const winnerHasPrimary = propertyRows.some((row) => String(row.customer_id) === String(winnerId) && row.is_primary === true);
  const winnerHasActivePrimary = propertyRows.some((row) => String(row.customer_id) === String(winnerId) && row.is_primary === true && row.active === true);
  const winnerWillEstablishPrimary = !winnerHasPrimary
    && !isEmptyValue(winner.address_line1)
    && addressCompat(winner, loser).status !== 'match';
  const loserHasPrimary = propertyRows.some((row) => String(row.customer_id) === String(loserId) && row.is_primary === true);
  if (loserHasPrimary && (winnerHasActivePrimary || winnerWillEstablishPrimary)) {
    details.customer_properties = 'the archived record\'s primary property will be demoted because the surviving account keeps its own primary address';
  }
  const tagRows = await read('customer_tags', ['customer_id', 'tag']);
  const winnerTags = new Set(tagRows.filter((r) => String(r.customer_id) === String(winnerId)).map((r) => r.tag));
  const sharedTags = [...new Set(tagRows.filter((r) => String(r.customer_id) === String(loserId) && winnerTags.has(r.tag)).map((r) => r.tag))].sort();
  if (sharedTags.length) details.customer_tags = { shared: sharedTags };
  const alertRows = (await read('customer_health_alerts', ['customer_id', 'alert_type', 'status']))
    .filter((r) => HEALTH_ALERT_OPEN_STATUSES.includes(r.status) && HEALTH_ALERT_UNIQUE_RULE_TYPES.includes(r.alert_type));
  const winnerAlerts = new Set(alertRows.filter((r) => String(r.customer_id) === String(winnerId)).map((r) => r.alert_type));
  const sharedAlerts = [...new Set(alertRows.filter((r) => String(r.customer_id) === String(loserId) && winnerAlerts.has(r.alert_type)).map((r) => r.alert_type))].sort();
  if (sharedAlerts.length) details.customer_health_alerts = { shared_open_alerts: sharedAlerts };
  const convRows = await read('conversations', ['customer_id', 'channel', 'our_endpoint_id']);
  const key = (r) => `${r.channel}\u0000${r.our_endpoint_id}`;
  const validConv = (r) => r.channel != null && r.our_endpoint_id != null;
  const winnerThreads = new Set(convRows.filter((r) => String(r.customer_id) === String(winnerId) && validConv(r)).map(key));
  const sharedThreads = [...new Set(convRows.filter((r) => String(r.customer_id) === String(loserId) && validConv(r) && winnerThreads.has(key(r))).map((r) => `${r.channel}:${r.our_endpoint_id}`))].sort();
  if (sharedThreads.length) details.conversations = { shared_threads: sharedThreads };
}

async function predictCollisionFolds(database, winner, loser) {
  const winnerId = winner.id;
  const loserId = loser.id;
  const ids = [winnerId, loserId];
  const details = {};
  const read = async (table, columns) => {
    try {
      return await database(table).whereIn('customer_id', ids).select(...columns);
    } catch (e) {
      if (e && e.code === '42P01') return [];
      throw e;
    }
  };
  const bothRowsText = {
    notification_prefs: 'both records have a row: the fields merge into the surviving row and the archived record\'s row is dropped',
    property_preferences: 'both records have a row: the fields merge into the surviving row and the archived record\'s row is dropped',
    home_notes: 'both records have an About this home note: the two notes are joined into one on the surviving record',
  };
  for (const [table, text] of Object.entries(bothRowsText)) {
    const rows = await read(table, ['customer_id']);
    const owners = new Set((Array.isArray(rows) ? rows : []).map((r) => String(r.customer_id)));
    if (owners.has(String(winnerId)) && owners.has(String(loserId))) details[table] = text;
  }
  await predictFamilyCollisionFold(database, winnerId, loserId, details);
  await predictPropertyAndThreadFolds(read, winner, loser, details);
  await predictExtraTableCollisionFolds(database, read, winnerId, loserId, details);
  return { tables: Object.keys(details).sort(), details };
}

async function describeMergeEffects(database, winner, loser) {
  const { moving, referral } = await previewMergeEffects(database, winner.id, loser.id);
  // Non-FK rewrites (jsonb-embedded ids, trigger-id identities, address
  // stamps) alongside the swept counts — same object, so they ride in the
  // fingerprint the executor recomputes under its locks.
  const nonFk = await nonFkMergeRewrites(database, winner, loser);
  if (Object.keys(nonFk).length) moving.non_fk_rewrites = nonFk;
  const credits = Math.round(Number(loser.account_credits || 0) * 100) / 100;
  const adoptsBillingMode = !winner.billing_mode && !!loser.billing_mode;
  const adoptsFee = adoptsBillingMode && (winner.per_application_fee == null || winner.per_application_fee === '')
    && loser.per_application_fee != null && loser.per_application_fee !== '';
  let loserPlanRates = 0;
  try {
    const row = await database('customer_plan_rates').where({ customer_id: loser.id }).count({ n: '*' }).first();
    loserPlanRates = Number(row?.n || 0);
  } catch {
    loserPlanRates = 'unknown';
  }
  // The executor's own saved-card derivation (what the winner will actually
  // adopt) feeds the backfill prediction; a profile conflict the executor
  // would refuse is stated so the preview refuses too.
  const savedCards = await deriveSavedCardStripeCustomer(database, winner, loser);
  const { backfills } = predictWinnerBackfills(winner, loser, { derivedStripeCustomerId: savedCards.derivedStripeCustomerId });
  // The loser cards the executor will strip of default/autopay (its own
  // reader) — ids and before-flags on the card, pinned by the fingerprint.
  const saved_card_demotions = await predictSavedCardDemotions(database, winner.id, loser.id);
  // Stamped combined payment sessions on either side: the merge releases
  // (cancels in Stripe) every unconfirmed one and DEFERS on loser-side
  // money in flight — disclosed as the PaymentIntents involved and pinned;
  // the release re-reads them under its own lock (expectedPaymentIntentIds).
  const PayCombined = require('./pay-combined');
  const invalidatedSingle = singleInvoiceSessionsInvalidatedByMerge(winner, loser);
  const combined_payment_sessions = {
    winner: await PayCombined.listUnconfirmedCombinedSessionsForCustomer(database, winner.id, { invalidatedSingleInvoice: invalidatedSingle.winner }),
    loser: await PayCombined.listUnconfirmedCombinedSessionsForCustomer(database, loser.id, { invalidatedSingleInvoice: invalidatedSingle.loser }),
  };
  // Collection cases landing under the winner: the executor's reconcile
  // can revoke surplus approvals — stated and pinned (state + version).
  const collection_cases = await previewCollectionCaseReconciliation(database, winner.id, loser.id);
  const collisionFolds = await predictCollisionFolds(database, winner, loser);
  const predictedCollisionHandlers = [...(referral?.folded_into_winner_promoter ? ['referral_promoters'] : []), ...collisionFolds.tables];
  const financial_effects = {
    account_credits_moved_to_winner: credits,
    billing_mode_adopted_from_loser: adoptsBillingMode ? loser.billing_mode : null,
    per_application_fee_adopted_from_loser: adoptsFee ? Number(loser.per_application_fee) : null,
    loser_plan_rate_rows_deleted: loserPlanRates,
    referral_fold: referral,
    autopay_restrictions_inherited: inheritedAutopayRestrictions(winner, loser, Date.now(), { loserHadAutopay: await hadAutopayHistory(database, loser.id) }),
    // Fill-if-empty identity/address/contact/billing values the winner takes
    // from the loser (predictWinnerBackfills — the executor's own rule).
    winner_backfills: backfills,
    stripe_profile_from_saved_cards: savedCards.derivedStripeCustomerId
      ? { stripe_customer_id: savedCards.derivedStripeCustomerId, from: savedCards.stripeDerivedFrom } : null,
    saved_card_profile_conflict: savedCards.conflict,
    saved_card_demotions,
    // The loser notes appended onto the winner — technician_notes changes
    // technician-facing instructions, so the full resulting text is
    // disclosed and pinned rather than left to the journal.
    note_appends: predictNoteAppends(winner, loser),
    combined_payment_sessions,
    collection_cases,
    // The loser state the merge never copies (rate, tier, live stage,
    // portal login) — both sides' values, pinned.
    loser_state_discarded: predictLoserStateDiscarded(winner, loser),
    predicted_collision_handlers: predictedCollisionHandlers,
    predicted_collision_folds: collisionFolds.details,
    // Predicted from what can be read ahead (the referral fold and every
    // unique-key collision the current rows make deterministic — singleton
    // prefs, shared tags, shared conversation threads); a collision that
    // only appears from rows inserted after the card is still discovered by
    // the sweep itself, journaled as collision_handlers, and makes the
    // queue undo refuse — stated, never promised away.
    revertible_from_queue: predictedCollisionHandlers.length ? false : 'unless the sweep has to fold colliding rows (journaled; the undo then refuses)',
  };
  // Key-sorted at EVERY depth, not just the two top-level objects (codex
  // #4348 r9 P2). executeMerge compares this string exactly against the
  // approved card's, so any ordering the reads do not pin would refuse a
  // merge nothing had changed. Array ORDER is still meaning-bearing and is
  // pinned at the source instead: stamped sessions sort by
  // (payment_intent_id, invoice_id) and live collection cases by
  // (approved_at desc, id) — both unique — so equal reads serialize equal.
  // ISO-normalized BEFORE the fingerprint and before the card sees them, so
  // the operator approves the same string the locked recheck compares.
  const disclosedMoving = normalizeDisclosedTimestamps(moving);
  const disclosedEffects = normalizeDisclosedTimestamps(financial_effects);
  const fingerprint = stableStringify({ moving: disclosedMoving, financial_effects: disclosedEffects });
  return { moving: disclosedMoving, financial_effects: disclosedEffects, fingerprint };
}

module.exports = {
  findDuplicateGroups,
  // Review-only second group kind (GATE_DUPLICATES_SAME_ADDRESS). Not read by
  // runAutoMergeSweep — the cron's candidate query cannot see it.
  findSameAddressGroups,
  SAME_ADDRESS_KIND,
  // Review-only third group kind (GATE_DUPLICATES_SAME_NAME). Not read by
  // runAutoMergeSweep either.
  findSameNameGroups,
  SAME_NAME_KIND,
  duplicatePairEligibility,
  duplicateWinnerFor,
  // The "not a shell" blocker list and the tables previewMergeEffects never
  // counts — customer-empty-loser.js (the delete_duplicate_customer
  // emptiness scan) reads the same lists.
  loserAutoBlockers,
  // Public quote wizard: 2..10 phone matches that are one person at one address
  // resolve to the sweep's winner row, else null.
  resolveSamePersonCluster,
  // The person and street rules the nightly lead repeat sweep
  // (lead-repeat-sweep.js) reuses, so a lead and a customer are
  // "one person" by the same test.
  namesCompatible,
  normName,
  normalizeStreetKey,
  REPOINT_EXCLUDED_TABLES,
  executeMerge,
  lockSeriesCreateForMerge,
  runAutoMergeSweep,
  runRedPairAutoDismissSweep,
  revertMerge,
  movedPrefUndoRefusals,
  recordLinkedProperty,
  // The shared effect reader — callers that disclose "what would move" (the
  // IB merge preview and its under-lock recheck) read the SAME FK,
  // polymorphic-pointer, and referral-fold sets the executor acts on — never
  // a hand-picked subset that could omit a table or a fold.
  previewMergeEffects,
  describeMergeEffects,
  dbLevelMergeConflict,
  singleInvoiceSessionsInvalidatedByMerge,
  predictNoteAppends,
  previewCollectionCaseReconciliation,
  surplusApprovedCollectionCases,
  predictWinnerBackfills,
  isUnverifiedIntakeShell,
  unverifiedIntakeEmailSkip,
  deriveSavedCardStripeCustomer,
  predictSavedCardDemotions,
  predictLoserStateDiscarded,
  predictCollisionFolds,
  nonFkMergeRewrites,
  rowLevelMergeConflict,
  inheritedAutopayRestrictions,
  acquirePairAdjudicationLock,
  REFERRAL_FOLD_COUNTERS,
  // Refuse-policy sets, exported so GET /merges' revertible mirror can never
  // drift from the revert endpoint's own count-only refusals.
  REVERT_FINANCIAL_TABLES,
  CONSENT_CRITICAL_TABLES,
  // Activity predicate + per-table timestamp columns, exported so the
  // route's BATCHED activity mirrors (journaled-invoice touch, invoice
  // payment-children) count rows with the exact semantics revertMerge's own
  // probes use — journaled rows count when updated after the merge,
  // unjournaled rows count on presence.
  countActivityRows,
  activityColumnsFor,
  // The sentinel revertMerge stamps and only runAutoMergeSweep's
  // respectUndoMergeSuppression reads — exported so tests assert against
  // the real constant rather than a hardcoded copy of the string.
  UNDO_MERGE_DISMISSAL_REASON,
  // exported for tests
  _test: {
    buildSameAddressGroups,
    SAME_ADDRESS_REASON,
    SAME_ADDRESS_PHONE_MISSING_REASON,
    SAME_ADDRESS_PHONE_SHARED_REASON,
    buildSameNameGroups,
    sameNameKey,
    sameNamePart,
    sameNamePartSql,
    classifySameNamePair,
    SAME_NAME_REASON,
    SAME_NAME_PHONE_MISSING_REASON,
    SAME_NAME_PHONE_SHARED_REASON,
    qualifiesForPhoneQueue,
    backfillValueUnchanged,
    classifyPair,
    lockedPairAutoEligibility,
    EMAIL_BOUND_SURFACES,
    REPOINT_PK_COLUMNS,
    countActivityRows,
    phone10,
    normalizeStreetKey,
    namesCompatible,
    addressCompat,
    pickWinner,
    isEmptyValue,
    mergeSingletonPrefRow,
    repointRowwiseDropCollisions,
    mergeHomeNotes,
    repointWeekPlansKeepAvailable,
    foldContactNotificationPrefs,
    pruneDiscardedContactPrefs,
    repointFlagsReleaseCollisions,
    repointHealthAlertsDismissCollisions,
    repointMultiHomeFamilyMembers,
    repointCustomerMoves,
    repointPromoCodesNullCollisions,
    voidOpenEmailChangeRequestsBeforeSweep,
    retirePinSuggestionsBeforeSweep,
    prepareCustomerMovesAndCardRequestsBeforeSweep,
    predictCollisionFolds,
    reconcileMergedMoveFromProperty,
    verifyPostMergeFamilyAndDunningSafety,
    mergeConversationRows,
    UNIQUE_COLLISION_HANDLERS,
    stableStringify,
    normalizeDisclosedTimestamps,
    revertWouldLiftSlotRestrictions,
    carrySlotPreferenceArrays,
    resetFkCache: () => { fkColumnsCache = null; },
  },
};
// The sweep's reason count, read by the scheduler's log line. Own line: a shared export block conflicts between PRs.
module.exports.summarizeSweepSkips = summarizeSweepSkips;
