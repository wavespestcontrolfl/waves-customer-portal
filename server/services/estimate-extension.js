/**
 * Estimate extension — shared core for pushing an estimate's expires_at
 * forward and telling the customer via the `estimate_extended` SMS template.
 *
 * Two callers:
 *   - POST /api/admin/estimates/:id/extend (admin-estimates.js) — Adam
 *     extends by any 1–180 days, optional silent mode.
 *   - POST /api/estimates/:token/extension-request (estimate-public.js) —
 *     the public expired-screen button: each tap on an expired estimate
 *     reopens it for 7 days (`onlyIfExpired`).
 *
 * Extracted from the admin route so the public auto-grant can't drift from
 * the reviewed admin behavior (expiry anchoring, status revival, expiring-
 * nudge re-arm, consent-aware SMS). Behavior is 1:1 with the pre-extraction
 * admin route, including the deliberate quirk that the extension persists
 * even when the SMS template turns out missing/inactive (the admin route
 * surfaces that as a 422 AFTER the expiry write, and always has).
 */

const { estimateSellsRetiredLawnWork } = require('./pricing-engine/retired-sale-catalog');
const db = require('../models/db');
const { endOfETDayAfterDays } = require('../utils/datetime-et');
const { estimateGreetingFirstName } = require('../utils/greeting-first-name');
const logger = require('./logger');
const { shortenOrPassthrough } = require('./short-url');
const { leadIdForEstimate } = require('./estimate-lead-linkage');
const { REPRICE_PENDING_ABSENT_SQL, ADDRESS_UNVERIFIED_ABSENT_SQL, DELIVERY_CLAIM_NOT_LIVE_SQL } = require('../utils/estimate-claim-sql');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { estimateOptedOutOfEngagement } = require('./estimate-comms-eligibility');
const {
  isStaffLossRow, isStaffDispositionCode, STAFF_LOSS_CLEARED_UPDATES, STAFF_LOSS_ROW_SQL,
  isSystemBookedRow, SYSTEM_BOOKED_CLEARED_UPDATES, SYSTEM_BOOKED_ROW_SQL,
} = require('./estimate-disposition');
// Router module doubling as the template helper — same import the
// estimate-follow-up service uses.
const smsTemplatesRouter = require('../routes/admin-sms-templates');

// Every PUBLISHED status the public eligibility predicate
// (isEstimateExtensionRequestEligible) can admit, plus the admin trio. A
// date-expired send_failed row with sent_at (some channel delivered) and a
// stuck date-expired 'sending' row are both real customer-held links — the
// service must be able to extend anything the UI offers the button for, or
// the POST deterministically 500s on an eligible row.
const EXTENDABLE_STATUSES = ['sent', 'viewed', 'expired', 'send_failed', 'sending'];

function validationError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

// Anchor the extension on the LATER of "now" and the current expiry —
// extending an already-expired estimate by 7d means 7d from today, not 7d
// after the expiry that already passed. Active estimates get their current
// expiry pushed out by the requested days unless `anchorFromNow` is set
// (used by Second-Look retry delivery to refresh a partially elapsed window
// back to a full 14 days from now without stacking 14d onto remaining days).
function computeExtensionExpiry(estimate = {}, days, now = new Date(), { anchorFromNow = false } = {}) {
  const clock = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  if (anchorFromNow) return endOfETDayAfterDays(clock, days);
  const currentExpiry = estimate.expires_at ? new Date(estimate.expires_at) : clock;
  const anchor = currentExpiry > clock ? currentExpiry : clock;
  return endOfETDayAfterDays(anchor, days);
}

// Estimates whose status itself blocks the customer view need reviving on
// extension: 'expired' (the sweep's flip) and 'send_failed' (404s in
// isEstimateCustomerViewable regardless of expiry) reset to viewed/sent per
// the customer's history. A DATE-EXPIRED 'sending' row with publication
// evidence is a STUCK send claim, not an in-flight send (claims live
// seconds-to-minutes; expiry windows are days) — it must revive too, because
// extending it in place would bump updated_at (delaying
// recoverStaleScheduledEstimateClaims) and that recovery later flips the row
// to send_failed/scheduled, killing the just-extended link (codex P2,
// 2026-07-11). A 'sending' row without sent_at/viewed_at stays untouched —
// the send/recovery machinery owns it. sent/viewed stay untouched.
function extensionStatusUpdate(estimate = {}, now = new Date()) {
  const revived = () => (estimate.viewed_at ? 'viewed' : 'sent');
  if (['expired', 'send_failed'].includes(estimate.status)) return revived();
  if (estimate.status === 'sending'
    && estimate.expires_at && new Date(estimate.expires_at) < now
    && (estimate.sent_at || estimate.viewed_at)) return revived();
  return null;
}

/**
 * Push expires_at forward and (unless silent) text the customer the
 * refreshed link via the `estimate_extended` template.
 *
 * @param {object} opts
 * @param {object} opts.estimate  full estimates row
 * @param {number} opts.days      integer 1–180
 * @param {boolean} [opts.silent] skip the customer SMS
 * @param {string} opts.entryPoint  sendCustomerMessage entry point label
 * @param {string} opts.workflow    template-audit workflow label
 * @param {object} [opts.smsMetadata] extra metadata for the outbound message
 * @param {boolean} [opts.onlyIfExpired] refuse (409 ESTIMATE_NOT_EXPIRED) a row
 *   that is no longer expired once locked — the public reopen's atomic claim
 * @returns {{ newExpiry: Date, status: string, smsResult: object }}
 *   smsResult: { sent, reason } — reason 'silent' | 'no_phone' |
 *   'template_missing' | provider/consent block reasons from
 *   sendCustomerMessage.
 * @throws validation errors carrying statusCode 400 (bad days / status /
 *   archived) and concurrency conflicts carrying statusCode 409 (the row
 *   changed between read and guarded write) so route callers can pass them
 *   straight through.
 */
// A plan restart quote always sells at a current price: the Restart button
// re-prices it (isEstimateExtensionRequestEligible), so another home's
// extension never brings its old price back.
const PLAN_RESTART_ABSENT_SQL = "COALESCE(source, '') <> 'plan_restart'";

// The grouped siblings an extension REVIVES (the sibling update below):
// same group, unarchived, unlocked, sent / viewed / expired / send_failed
// with delivery evidence. Judged BEFORE any mutation (uncapped codex P0 r20:
// the visible-sibling verdict alone let an expired fallback sibling come
// back to life), and re-asserted in SQL on the revive itself.
function revivableSiblingsQuery(database, estimate) {
  return database('estimates')
    .where({ estimate_group_id: estimate.estimate_group_id })
    .whereNot({ id: estimate.id })
    .whereNull('archived_at')
    .whereNull('price_locked_at')
    .whereIn('status', ['sent', 'viewed', 'expired', 'send_failed'])
    // Only siblings the revive below can actually bring back: expired /
    // send_failed rows need delivery evidence (sent_at or viewed_at), and a
    // never-sent expiry (disposition expired_unsent) stays expired by the
    // revive's own CASE — so it is not judged here either (GH codex P2 r25).
    .where((b) => b.whereNotIn('status', ['send_failed', 'expired']).orWhereNotNull('sent_at').orWhereNotNull('viewed_at'))
    .whereRaw("COALESCE(disposition, '') <> 'expired_unsent'")
    // A linkage-invalidated sibling can never render even if revived (the
    // public reader rejects it first) — it is neither judged here nor
    // revived below (GH codex P2 r26).
    .whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'linkage_invalidated_at', '') = ''")
    .whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'invalidation_pending_at', '') = ''")
    // A plan offer's quote ends on its own date and is never revived (the sibling update below).
    .whereRaw(require('./plan-offer-estimate').PLAN_OFFER_ABSENT_SQL);
}

// The ONE question the public extension-request (generic 404, before the
// claim) and extendEstimate (409) both ask while the gate is on: may this
// row, the siblings its link shows, AND the siblings the extension would
// revive be put back in front of the customer? Fails closed on a read error.
async function extensionDeliverableUnderGate(database, estimate) {
  const { gatedSendAuthorityPredicateApplies, estimateDeliverableUnderGate, rowPassesGatedSendAuthority, rowClearOfLegacyAutofillHold } = require('./pricing-authority-gate');
  // Gate off: read-free, the row's own legacy autofill hold only (#4941).
  if (!gatedSendAuthorityPredicateApplies()) return rowClearOfLegacyAutofillHold(estimate);
  if (!(await estimateDeliverableUnderGate(database, estimate))) return false;
  if (!estimate?.estimate_group_id) return true;
  let revivable;
  try {
    revivable = await revivableSiblingsQuery(database, estimate).select('id', 'status', 'price_locked_at', 'pricing_authority', 'estimate_data');
  } catch {
    return false;
  }
  return (Array.isArray(revivable) ? revivable : []).every((sibling) => rowPassesGatedSendAuthority(sibling));
}

// A group is one quoted offer: never extend its ordinary rows while leaving
// a fixed-date property behind. The public offer and POST use this same
// preflight before claiming a grant; a failed sibling read also blocks it.
//
// This judges the group's TERMS, not what the extension would revive, so it
// reads every live sibling — an in-flight 'sending' row whose claim is
// committed and awaiting the provider, a scheduled or draft one, and the
// published/expired ones — rather than revivableSiblingsQuery's subset.
// Otherwise an ordinary sibling could be extended (and the customer told)
// while a fixed bid mid-send publishes with a different deadline (GH codex
// P1 on #4309).
const FIXED_SIBLING_STATUSES = ['draft', 'scheduled', 'sending', 'send_failed', 'sent', 'viewed', 'expired'];
async function fixedBidBlocksExtension(database, estimate) {
  const { hasFixedBidValidity, FIXED_BID_VALIDITY_ABSENT_SQL } = require('./proposal-bid');
  if (hasFixedBidValidity(estimate)) return true;
  if (!estimate?.estimate_group_id) return false;
  try {
    const siblings = await database('estimates')
      .where({ estimate_group_id: estimate.estimate_group_id })
      .whereNot({ id: estimate.id })
      .whereNull('archived_at')
      .whereIn('status', FIXED_SIBLING_STATUSES)
      .whereRaw(`NOT (${FIXED_BID_VALIDITY_ABSENT_SQL})`)
      .select('estimate_data');
    return siblings.some(hasFixedBidValidity);
  } catch { return true; }
}

function parseEstimateDataSafe(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function toMoneyCents(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function firstDefinedValue(values) {
  for (const v of values) {
    if (v !== null && v !== undefined && v !== '') return v;
  }
  return 0;
}

function objectOrEmpty(value) {
  return value && typeof value === 'object' ? value : {};
}

function priceSnapshotOf(row = {}) {
  const data = parseEstimateDataSafe(row.estimate_data);
  const holder = data.result && typeof data.result === 'object' ? data.result : data;
  const oneTime = objectOrEmpty(holder.oneTime);
  const totals = objectOrEmpty(holder.totals);
  const recurring = objectOrEmpty(holder.recurring);
  const engineRes = objectOrEmpty(data.engineResult);
  return {
    annualTotal: toMoneyCents(row.annual_total),
    monthlyTotal: toMoneyCents(row.monthly_total),
    onetimeTotal: toMoneyCents(row.onetime_total),
    totalPrice: toMoneyCents(firstDefinedValue([
      row.total_price, totals.totalPrice, totals.total, holder.totalPrice, engineRes.totalPrice,
    ])),
    initialPrice: toMoneyCents(firstDefinedValue([
      row.initial_price, totals.initialPrice, holder.initialPrice, engineRes.initialPrice,
    ])),
    recurringPrice: toMoneyCents(firstDefinedValue([
      row.recurring_price, recurring.grandTotal, recurring.monthlyTotal, totals.recurringPrice, engineRes.recurringPrice,
    ])),
    membershipFee: toMoneyCents(firstDefinedValue([oneTime.membershipFee, data.setupFee, engineRes.setupFee])),
    oneTimeNestedTotal: toMoneyCents(oneTime.total),
    year1Total: toMoneyCents(totals.year1),
    firstVisitTotal: toMoneyCents(firstDefinedValue([
      totals.firstVisitTotal, holder.firstVisitTotal, data.firstVisitTotal, engineRes.firstVisitTotal,
    ])),
    waiveSetupFee: data?.operatorPriceAdjustment?.waiveSetupFee === true
      || Boolean(holder?.returningSetupFeeWaiver || data?.returningSetupFeeWaiver)
      || data?.setupFeeQuote?.waived === 'returning_customer',
  };
}

function didExtensionIncreasePrice(beforeRow, afterRow) {
  const before = priceSnapshotOf(beforeRow);
  const after = priceSnapshotOf(afterRow);
  const fields = [
    'annualTotal', 'monthlyTotal', 'onetimeTotal', 'totalPrice', 'initialPrice',
    'recurringPrice', 'membershipFee', 'oneTimeNestedTotal', 'year1Total', 'firstVisitTotal',
  ];
  if (fields.some((key) => after[key] > before[key])) return true;
  return Boolean(before.waiveSetupFee && !after.waiveSetupFee);
}

function priceIncreaseError() {
  const err = new Error('Extension would increase the approved quote price.');
  err.statusCode = 409;
  err.code = 'PRICE_INCREASED_ON_EXTEND';
  return err;
}

function staffLossError() {
  const err = new Error('Estimate has a staff-recorded loss or terminal disposition.');
  err.statusCode = 409;
  err.code = 'ESTIMATE_STAFF_LOSS';
  return err;
}

function hasStaffLossOnAnchor(anchor) {
  if (!anchor) return false;
  const source = String(anchor.disposition_source || '').trim().toLowerCase();
  const disp = String(anchor.disposition || '').trim().toLowerCase();
  if (source === 'staff' || isStaffLossRow(anchor) || isStaffDispositionCode(disp)) return true;
  if (disp === 'declined_by_customer' || disp === 'converted_other_path' || disp === 'expired_unsent') return true;
  if (String(anchor.decline_reason || '').trim()) return true;
  return Boolean(String(anchor.competitor_name || '').trim() || anchor.competitor_price != null);
}

function applyAnchorDispositionGuard(anchor, revivedStatus, updates, refuseStaffLoss) {
  if (refuseStaffLoss && hasStaffLossOnAnchor(anchor)) throw staffLossError();
  if (revivedStatus && isStaffLossRow(anchor)) Object.assign(updates, STAFF_LOSS_CLEARED_UPDATES);
  if (revivedStatus && isSystemBookedRow(anchor)) Object.assign(updates, SYSTEM_BOOKED_CLEARED_UPDATES);
}

// The customer's own reopen (`onlyIfExpired`): only a row still expired under
// its lock may be reopened, so of two taps at once the second stops before any
// write or message. extension_auto_granted_at records when a customer last
// reopened it (the page's "expiration date was extended" line reads it).
// The call behind the quote is judged as the open row this makes it (some
// verdicts spare an expired row): never text a link the page would refuse.
async function claimExpiredAnchor(trx, anchor, updates, onlyIfExpired) {
  if (!onlyIfExpired) return;
  const { callSideBlockedUnderLock, sendClaimLive } = require('../utils/estimate-claim-sql');
  if (await callSideBlockedUnderLock(trx, { ...anchor, status: 'sent' })) {
    const err = new Error('Estimate is blocked by its call.');
    err.statusCode = 409;
    err.code = 'OFF_CUSTOMER_SURFACE';
    throw err;
  }
  const timeRanOut = anchor.status === 'expired' || (anchor.expires_at && new Date(anchor.expires_at) < new Date());
  if (!timeRanOut || anchor.archived_at || sendClaimLive(anchor) || !EXTENDABLE_STATUSES.includes(anchor.status)) {
    const err = new Error('Estimate is no longer an expired one.');
    err.statusCode = 409;
    err.code = 'ESTIMATE_NOT_EXPIRED';
    throw err;
  }
  updates.extension_auto_granted_at = db.fn.now();
}

// B-41: extending an estimate past a returning customer's gap window (e.g. > 121 days)
// must not carry forward a stale returning-customer setup-fee waiver. Re-evaluates and
// strips stale waivers on the locked anchor (and any locked grouped siblings) inside the tx.
async function stripAnchorReturningWaiverInTx(trx, { estimate, anchor, updates, strippedIds, refusePriceIncrease }) {
  const { refreshReturningWaiverOnExtend, holdsReturningSetupWaiver } = require('./returning-setup-fee-waiver');
  let hydrated = anchor;
  const parsedAnchorData = hydrated ? parseEstimateDataSafe(hydrated.estimate_data) : null;
  if (hydrated && holdsReturningSetupWaiver(parsedAnchorData) && hydrated.customer_id === undefined) {
    hydrated = {
      ...hydrated,
      ...(await trx('estimates').where({ id: estimate.id })
        .first('customer_id', 'address', 'property_id', 'onetime_total', 'monthly_total', 'annual_total')),
    };
  }
  const anchorRow = {
    ...estimate,
    ...hydrated,
    id: estimate.id,
  };
  if (refusePriceIncrease && didExtensionIncreasePrice(estimate, anchorRow)) {
    throw priceIncreaseError();
  }
  const anchorRes = await refreshReturningWaiverOnExtend(trx, anchorRow);
  if (anchorRes.stripped && anchorRes.patch) {
    if (refusePriceIncrease) throw priceIncreaseError();
    Object.assign(updates, anchorRes.patch);
    strippedIds.push(estimate.id);
  }
  if (refusePriceIncrease && didExtensionIncreasePrice(estimate, { ...anchorRow, ...updates })) {
    throw priceIncreaseError();
  }
}

async function rearmEngagementExpiring(estimateId, preserveExpiringSent) {
  if (preserveExpiringSent) return;
  try {
    // Count any uncounted sends BEFORE deleting their rows (codex 2736
    // r11): a sent-but-unbumped expiring email leaves counted_at NULL as
    // the heal marker — deleting it first would erase the only evidence
    // and quietly loosen the inbox cap/spacing for an email the customer
    // really received. Repair failure skips the deletes too (same catch):
    // never destroy evidence that hasn't been counted. Lazy require avoids
    // loading the follow-up module graph on every extension.
    const { repairFollowupCounters } = require('./estimate-follow-up')._private;
    // olderThanMinutes (codex 2736 r14): this runs OUTSIDE the follow-up
    // advisory lock, so a seconds-old uncounted row can be a live
    // processor's pre-send claim (which the deadline-moved abort will
    // release) — counting it would leave a phantom touch. Ten minutes is
    // far beyond any in-flight send; genuinely lost bumps are older.
    await repairFollowupCounters(estimateId, { olderThanMinutes: 10 });
    const EXPIRING_RULE_KEYS = ['expiring_engaged', 'expiring_never_viewed'];
    await db('estimate_followup_jobs')
      .where({ estimate_id: estimateId })
      .whereIn('rule_key', EXPIRING_RULE_KEYS)
      .del();
    // Only COUNTED rows are deleted (codex 2736 r15): the age-thresholded
    // repair above deliberately leaves sub-10-min uncounted rows (possible
    // in-flight claims), and deleting one would erase the only marker that
    // can later heal the counters for a real send. A surviving row is
    // either an in-flight claim (the deadline-moved abort releases it) or
    // a fresh lost bump — the cron-side heal counts it later, and its
    // group-guard suppression of the re-arm errs toward fewer emails.
    await db('estimate_followup_sends')
      .where({ estimate_id: estimateId })
      .whereIn('rule_key', EXPIRING_RULE_KEYS)
      .whereNotNull('counted_at')
      .del();
  } catch (e) {
    logger.warn(`[estimate-extension] engine expiring re-arm failed (non-fatal): ${e.message}`);
  }
}

async function stripExtendedSiblingReturningWaiversInTx(trx, { estimate, lockedGroup, updatedSiblingRows, strippedIds }) {
  if (Array.isArray(updatedSiblingRows) && updatedSiblingRows.length === 0) return;
  if (typeof updatedSiblingRows === 'number' && !(updatedSiblingRows > 0)) return;
  const updatedIds = Array.isArray(updatedSiblingRows)
    ? new Set(updatedSiblingRows.map((row) => (row && typeof row === 'object' ? row.id : row)).filter(Boolean))
    : null;
  const { refreshReturningWaiverOnExtend } = require('./returning-setup-fee-waiver');
  const siblings = Array.isArray(lockedGroup)
    ? lockedGroup.filter((row) => row && row.id !== estimate.id && !row.archived_at && !row.price_locked_at
      && (!updatedIds || updatedIds.has(row.id)))
    : [];
  for (const sib of siblings) {
    const sibRes = await refreshReturningWaiverOnExtend(trx, sib);
    if (sibRes.stripped && sibRes.patch) {
      await trx('estimates').where({ id: sib.id }).update({ ...sibRes.patch, updated_at: db.fn.now() });
      strippedIds.push(sib.id);
    }
  }
}

// Engine-authoritative pricing gate (#3750, GH codex P1 r14 / uncapped
// P0 r17 + r20): an extension revives the token — the price becomes
// viewable and acceptable again and its refreshed link is redelivered —
// and a grouped one revives siblings too, so a delivered row the engine
// never verified, or a group whose link would show (or whose revive would
// resurrect) such a sibling, is refused here, in the shared service, for
// the public and admin callers alike. The operator re-saves it through
// the engine first. Customer-safe copy: the admin route returns it
// verbatim. Judged on the caller's row first and again on the locked one: a
// save can change the price's standing while the extension waits for its lock.
async function assertExtensionDeliverable(database, estimate) {
  if (estimateSellsRetiredLawnWork(estimate.estimate_data, estimate)) {
    const err = new Error('This quote prices top dressing or dethatching, which Waves does not do. Write a new quote instead.');
    err.statusCode = 409;
    err.code = 'RETIRED_LAWN_WORK';
    throw err;
  }
  if (await extensionDeliverableUnderGate(database, estimate)) return;
  const err = new Error('This estimate can\'t be extended online right now — please call the office and we\'ll refresh it for you.');
  err.statusCode = 409;
  err.code = 'PRICING_AUTHORITY_NOT_SERVER';
  throw err;
}

function clearPricingCachesForIds(ids) {
  if (!ids.length) return;
  const { clearEstimatePricingCache } = require('./estimate-pricing-cache');
  for (const id of ids) clearEstimatePricingCache(id);
}

function lockedAnchorColumns(refuseStaffLoss, refusePriceIncrease) {
  const cols = [
    'status', 'expires_at', 'updated_at', 'archived_at', 'price_locked_at', 'pricing_authority',
    'estimate_data', 'disposition', 'disposition_source',
  ];
  if (refuseStaffLoss || refusePriceIncrease) {
    cols.push(
      'decline_reason', 'competitor_name', 'competitor_price',
      'onetime_total', 'monthly_total', 'annual_total',
    );
  }
  return cols;
}

async function extendEstimate({
  estimate,
  days,
  silent = false,
  entryPoint,
  workflow,
  smsMetadata = {},
  preserveExpiringSent,
  refusePriceIncrease,
  refuseStaffLoss,
  anchorFromNow, onlyIfExpired, now, beforeWrite,
}) {
  if (!estimate || !estimate.id) throw validationError('Estimate not found');
  if (await fixedBidBlocksExtension(db, estimate)) {
    const err = validationError('This bid or a grouped property has a fixed validity date. Contact the office to revise the proposal.');
    err.code = 'FIXED_BID_VALIDITY';
    throw err;
  }
  await assertExtensionDeliverable(db, estimate);

  // estimate_data.noEngagementAutomation — the durable zero-comms opt-out
  // stamped by publish-without-delivery mints (report click-to-estimate).
  // The ONE shared rule (estimate-comms-eligibility.js) the engagement
  // engine, legacy follow-up cron, auto-renew and the email_template
  // automation executor also read. The extension ITSELF is
  // allowed — the token holder asked for more time — but the SMS/email
  // announcing it is exactly the automated outreach the marker forbids
  // (in-hook audit on #3391 round 9: the public extension-request flow
  // called this non-silently, so an expired mint's token holder could
  // trigger an automatic text+email). Forced here so EVERY caller —
  // public route, admin, future ones — inherits the guard.
  // An unparseable blob keeps the caller's choice (the shared rule reads it
  // as not opted out).
  if (estimateOptedOutOfEngagement(estimate)) silent = true;

  const parsedDays = Number.parseInt(days, 10);
  if (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > 180) {
    throw validationError('days must be an integer between 1 and 180.');
  }
  if (!EXTENDABLE_STATUSES.includes(estimate.status)) {
    throw validationError(`Only sent / viewed / expired estimates can be extended. Current status: ${estimate.status}.`);
  }
  // A LIVE 'sending' claim belongs to an in-flight send: its finalization
  // writes status + the real expires_at when it completes, so extending now
  // would either be overwritten or steal the claim mid-send. Only a STALE
  // claim — one whose expiry window already lapsed — is extendable (that row
  // is definitionally a crashed send: claims live seconds, windows days).
  // This also keeps the admin route's old behavior of refusing mid-send rows.
  if (estimate.status === 'sending') {
    if (!(estimate.expires_at && new Date(estimate.expires_at) < new Date())) {
      throw validationError('Estimate is mid-send — wait for the send to finish before extending.');
    }
    // A stale send that never reached the customer (no sent_at/viewed_at)
    // has no link to extend, and extensionStatusUpdate would leave it
    // 'sending' — pushing expires_at forward on a row the stale-send
    // recovery will later flip to send_failed, killing the refreshed link.
    // The right tool for that row is a re-send.
    if (!estimate.sent_at && !estimate.viewed_at) {
      throw validationError('This send crashed before reaching the customer — re-send the estimate instead of extending.');
    }
  }
  if (estimate.archived_at) {
    throw validationError('Estimate is archived. Unarchive first.');
  }
  // A never-delivered row has no customer link to extend (same reasoning as
  // the crashed-send guard above), and reviving it to 'sent' would erase
  // the expired_unsent classification that keeps internal drafts out of
  // the loss rates (GH codex P2 — the V2 "Reopen + extend" action reaches
  // here unconditionally).
  if (estimate.status === 'expired' && !estimate.sent_at && !estimate.viewed_at) {
    throw validationError('This estimate was never sent to the customer — send it instead of extending.');
  }

  const newExpiry = computeExtensionExpiry(estimate, parsedDays, now, { anchorFromNow: Boolean(anchorFromNow) });

  // Re-arm the expiring nudge for the new deadline. Other stage flags
  // (unviewed / viewed / final) stay as-is — those are tied to send / view
  // timestamps that haven't moved.
  const updates = {
    expires_at: newExpiry,
    followup_expiring_sent: Boolean(preserveExpiringSent),
    updated_at: db.fn.now(),
  };
  const revivedStatus = extensionStatusUpdate(estimate, now);
  if (revivedStatus) updates.status = revivedStatus;
  // A revived row is a LIVE courtship again — clear the expiry sweep's loss
  // classification, or the next expiry/decline would COALESCE-preserve a
  // stale expired_unviewed on a row the customer has since opened (codex
  // pre-push P1). Only the sweep's own codes: nothing else can sit on an
  // extendable row (declined isn't extendable; archived rows 400 above).
  if (revivedStatus && ['expired_unviewed', 'expired_viewed'].includes(estimate.disposition)) {
    updates.disposition = null;
    updates.disposition_source = null;
    updates.disposition_at = null;
    updates.disposition_note = null;
  }

  // Guarded write — the caller's row is a snapshot, so predicate on the
  // state this extension was computed FROM, not just the id. This stops a
  // stale snapshot from (a) shortening a concurrent longer extension (the
  // expires_at < newExpiry guard: never move an expiry backwards), (b)
  // resurrecting a row a concurrent accept/decline/archive just made
  // terminal (status + archived_at guards), or (c) reporting success over a
  // concurrent sweep flip (status guard). Zero rows → 409, callers say so.
  const strippedReturningIds = [];
  await db.transaction(async (trx) => {
    await beforeWrite?.(trx);
    let anchor; let lockedGroup = null;
    if (estimate.estimate_group_id) {
      // Proposal saves and grouped sends take this lock before row locks.
      // Hold it through both writes so a new fixed hold cannot split the offer.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['estimate-group-send', String(estimate.estimate_group_id)]);
      lockedGroup = await trx('estimates').where({ estimate_group_id: estimate.estimate_group_id })
        .orderBy('id').forUpdate().select(
          'id', 'status', 'expires_at', 'updated_at', 'archived_at', 'price_locked_at', 'pricing_authority', 'customer_id', 'address', 'property_id',
          'onetime_total', 'monthly_total', 'annual_total', 'estimate_data',
          'disposition', 'disposition_source', 'decline_reason', 'competitor_name', 'competitor_price',
        );
      anchor = lockedGroup.find((row) => row.id === estimate.id);
    } else {
      // A generic proposal save can add a fixed hold after public preflight.
      // Judge the locked row before the write so refusal keeps its public
      // FIXED_BID_VALIDITY / generic-404 classification.
      anchor = await trx('estimates').where({ id: estimate.id }).whereNull('estimate_group_id')
        .forUpdate().first(...lockedAnchorColumns(refuseStaffLoss, refusePriceIncrease));
    }
    if (!anchor) {
      const err = new Error('Estimate changed groups while extending — retry.');
      err.statusCode = 409;
      throw err;
    }
    // …and a staff loss reason (the Pick reason on an expired offer) goes
    // too, with the competitor fields and the legacy decline_reason label that path wrote beside it.
    // Judged on the LOCKED row, never the caller's snapshot (codex pre-push P1): a reason saved
    // after the snapshot was read is cleared as well, and one saved after this lock waits for it and
    // then finds the row live (its write is guarded on status = 'expired') and answers 409.
    // Callers that must honor staff-recorded losses (refuseStaffLoss: true) abort 409 before writing.
    applyAnchorDispositionGuard(anchor, revivedStatus, updates, refuseStaffLoss);
    // The county-roll address block (and every other off-surface marker)
    // is judged on the LOCKED anchor and reasserted on the write: a flag
    // stamped after the public eligibility read must not revive the row
    // and text a link that 404s (codex #4667 r22 P1).
    if (require('../utils/estimate-claim-sql').estimateOffCustomerSurface({ estimate_data: anchor.estimate_data })) {
      const err = new Error('Estimate changed while extending — retry.');
      err.statusCode = 409;
      // A recognizable code so the public token route answers its generic
      // 404 (the row is off-surface for this bearer), never a 500 that
      // tells the token apart from an unknown one (codex #4667 r30 P0).
      err.code = 'OFF_CUSTOMER_SURFACE';
      throw err;
    }
    if (await fixedBidBlocksExtension(trx, { ...estimate, estimate_data: anchor.estimate_data })) {
      const err = validationError('This bid or a grouped property has a fixed validity date. Contact the office to revise the proposal.');
      err.code = 'FIXED_BID_VALIDITY';
      throw err;
    }
    await assertExtensionDeliverable(trx, { ...estimate, ...anchor });
    await claimExpiredAnchor(trx, anchor, updates, onlyIfExpired);
    await stripAnchorReturningWaiverInTx(trx, {
      estimate, anchor, updates, strippedIds: strippedReturningIds, refusePriceIncrease,
    });
    await require('./member-free-wasp-usage').assertMemberFreeWaspAllowanceForExtensionInTrx(trx, { estimate, anchor, lockedGroup, updates, now });
    const updated = await trx('estimates')
      .where({ id: estimate.id, status: estimate.status, estimate_group_id: estimate.estimate_group_id || null })
      .whereRaw(require('./proposal-bid').FIXED_BID_VALIDITY_ABSENT_SQL)
      .whereNull('archived_at')
      .where((b) => b.whereNull('expires_at').orWhere('expires_at', '<', newExpiry))
      // Never revive a row under a clarify re-price hold (codex r7 P0 on
      // #3804): the renderer refuses it, so the extension's SMS would carry
      // a dead link — and the public auto-grant's eligibility read could
      // have preceded the hold. Zero rows → the same 409 as any other
      // concurrent change.
      .whereRaw(REPRICE_PENDING_ABSENT_SQL)
      .whereRaw(ADDRESS_UNVERIFIED_ABSENT_SQL)
      .update(updates);
    if (!updated) {
      const err = new Error('Estimate changed while extending — retry.');
      err.statusCode = 409;
      throw err;
    }

    // Multi-property group: the ONE link renders every sibling, and the public
    // viewability filter drops expired rows per-estimate — extending only this
    // row would revive one property and hide the rest (codex #3244 r3). Extend
    // every live sibling to the same deadline, reviving expired/send_failed
    // ones with the viewed-aware status; accepted/declined/archived siblings
    // keep their terminal state. Atomic and SILENT — only the extended
    // estimate drives customer comms (one thread per group).
    if (estimate.estimate_group_id) {
      const updatedSiblingRows = await trx('estimates')
        // Never a sibling that prices lawn work Waves does not do (owner 2026-12-26), read from the locked rows.
        .where({ estimate_group_id: estimate.estimate_group_id }).whereNotIn('id', lockedGroup.filter((row) => estimateSellsRetiredLawnWork(row.estimate_data, row)).map((row) => row.id))
        .whereNot({ id: estimate.id })
        .whereNull('archived_at')
        .whereNull('price_locked_at')
        .whereIn('status', ['sent', 'viewed', 'expired', 'send_failed'])
        // A send_failed sibling with NO delivery evidence was never
        // published — often deliberately, after its pricing snapshot
        // refused to freeze. Reviving it would expose a live-repricing
        // token the publication path rejected (codex #3244 r8). Evidence =
        // sent_at OR viewed_at (codex #3248 r1) — the same pair the public
        // extension-eligibility predicate treats as proof the link reached
        // the customer.
        .where((b) => b.whereNot('status', 'send_failed').orWhereNotNull('sent_at').orWhereNotNull('viewed_at'))
        .where((b) => b.whereNull('expires_at').orWhere('expires_at', '<', newExpiry))
        // Never revive a linkage-invalidated sibling (GH codex P2 r26): it
        // cannot render, so a revived status would only mislead the sweep.
        .whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'linkage_invalidated_at', '') = ''")
        .whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'invalidation_pending_at', '') = ''")
        // …nor a HELD sibling (clarify re-price): it cannot render either.
        .whereRaw(REPRICE_PENDING_ABSENT_SQL)
        // A sibling under the county-roll address block stays as it is —
        // the group renderer drops it as off-surface (codex r23 P2).
        .whereRaw(ADDRESS_UNVERIFIED_ABSENT_SQL)
        .whereRaw(require('./proposal-bid').FIXED_BID_VALIDITY_ABSENT_SQL)
        .whereRaw(PLAN_RESTART_ABSENT_SQL)
        // A plan offer's quote (plan-offer-estimate.js; owner 2026-11-19) is good until its own end date,
        // with the setup fee waived. Its own link cannot ask for an extension
        // (isEstimateExtensionRequestEligible), and a grouped sibling's extension, from the customer or from
        // staff, must not bring it back with the waiver past that date. It keeps its expiry and its status.
        .whereRaw(require('./plan-offer-estimate').PLAN_OFFER_ABSENT_SQL)
        // Atomic belt to the pre-mutation verdict (uncapped codex P0 r20):
        // while the gate is on a sibling that fails the authority predicate
        // is never revived, whatever raced between the verdict and here.
        .modify((q) => {
          const { gatedSendAuthorityPredicateApplies, GATED_SEND_AUTHORITY_SQL } = require('./pricing-authority-gate');
          if (gatedSendAuthorityPredicateApplies()) q.whereRaw(GATED_SEND_AUTHORITY_SQL);
        })
        .update({
          expires_at: newExpiry,
          // Siblings' expiry reminders stay BURNED — only the extended
          // estimate (the group's comms owner) re-arms its own nudge; a
          // per-sibling re-arm would send one expiry reminder per property
          // (codex #3244 r5).
          followup_expiring_sent: true,
          // Its date moves too: the sibling's own page says so on the next visit.
          extension_auto_granted_at: db.fn.now(),
          // A NEVER-SENT sibling stays expired with its expired_unsent
          // classification — reviving it would mint a phantom courtship
          // (GH codex P2, same rule as the anchor's never-sent guard).
          status: db.raw("CASE WHEN status IN ('expired','send_failed') AND COALESCE(disposition, '') <> 'expired_unsent' THEN (CASE WHEN viewed_at IS NOT NULL THEN 'viewed' ELSE 'sent' END) ELSE status END"),
          // Mirror of the anchor row's revival clear (codex pre-push P1):
          // a revived sibling sheds the sweep's expiry classification.
          // A staff loss reason on a revived (expired) sibling goes the same way, with its competitor
          // fields and legacy label. Every SET expression reads the pre-update row.
          disposition: db.raw(`CASE WHEN status = 'expired' AND (disposition IN ('expired_unviewed','expired_viewed') OR ${STAFF_LOSS_ROW_SQL} OR ${SYSTEM_BOOKED_ROW_SQL}) THEN NULL ELSE disposition END`),
          disposition_source: db.raw(`CASE WHEN status = 'expired' AND (disposition IN ('expired_unviewed','expired_viewed') OR ${STAFF_LOSS_ROW_SQL} OR ${SYSTEM_BOOKED_ROW_SQL}) THEN NULL ELSE disposition_source END`),
          disposition_at: db.raw(`CASE WHEN status = 'expired' AND (disposition IN ('expired_unviewed','expired_viewed') OR ${STAFF_LOSS_ROW_SQL} OR ${SYSTEM_BOOKED_ROW_SQL}) THEN NULL ELSE disposition_at END`),
          disposition_note: db.raw(`CASE WHEN status = 'expired' AND (disposition IN ('expired_unviewed','expired_viewed') OR ${STAFF_LOSS_ROW_SQL} OR ${SYSTEM_BOOKED_ROW_SQL}) THEN NULL ELSE disposition_note END`),
          competitor_name: db.raw(`CASE WHEN status = 'expired' AND ${STAFF_LOSS_ROW_SQL} THEN NULL ELSE competitor_name END`),
          competitor_price: db.raw(`CASE WHEN status = 'expired' AND ${STAFF_LOSS_ROW_SQL} THEN NULL ELSE competitor_price END`),
          decline_reason: db.raw(`CASE WHEN status = 'expired' AND ${STAFF_LOSS_ROW_SQL} THEN NULL ELSE decline_reason END`),
          updated_at: db.fn.now(),
        }, ['id']);
      await stripExtendedSiblingReturningWaiversInTx(trx, {
        estimate, lockedGroup, updatedSiblingRows, strippedIds: strippedReturningIds,
      });
    }
  });
  clearPricingCachesForIds(strippedReturningIds);

  // Re-arm the ENGAGEMENT ENGINE's expiring lifecycle for the new deadline
  // unless the caller preserves followup_expiring_sent (e.g. Second-Look reopen).
  await rearmEngagementExpiring(estimate.id, preserveExpiringSent);

  // Customer notification — Waves voice. Skipped if no phone or the caller
  // asked for silence; consent/opt-out/gate enforcement lives inside
  // sendCustomerMessage.
  //
  // POST-WRITE INVARIANT: nothing after the guarded UPDATE above may throw
  // out of this function. The extension is already persisted, and callers
  // treat a service throw as "nothing happened" (codex P2, 2026-07-11).
  // Plumbing failures (URL shortener, lead lookup, provider)
  // degrade to an unsent-SMS result instead; the admin notification/response
  // carry the reason.
  // The notification legs run under the DELIVERY CLAIM (codex #4667 r41
  // P1): the extension committed above, and a county-roll hold landing
  // between it and the provider calls would archive or hide the quote
  // while the text and email still carry its link. The withdrawal refuses
  // to commit while a claim is fresh, so the claim is taken in a short
  // locked transaction that re-judges the row's surface first; no claim
  // (off-surface since the write, or another send's claim live) → no
  // notification, reported as such. Token-fenced release after both legs
  // (the anchor's shared release also completes a deferred invalidation).
  // Same post-write invariant: never throws.
  const deliveryClaimToken = require('crypto').randomUUID();
  let claimHeld = false;
  if (!silent) {
    try {
      claimHeld = await db.transaction(async (trx) => {
        // Group advisory lock BEFORE the anchor row lock (pre-push audit P1
        // after r42): concurrent extensions on two members of one group
        // would otherwise each hold their anchor and wait on the other's
        // sibling stamp; the grouped send's claim takes the same lock.
        if (estimate.estimate_group_id) {
          await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['estimate-group-send', String(estimate.estimate_group_id)]);
        }
        const row = await trx('estimates')
          .where({ id: estimate.id }).whereNull('archived_at')
          .whereRaw(ADDRESS_UNVERIFIED_ABSENT_SQL)
          .whereRaw(REPRICE_PENDING_ABSENT_SQL)
          .whereRaw(DELIVERY_CLAIM_NOT_LIVE_SQL)
          .forUpdate()
          .first('id');
        if (!row) return false;
        // No link-visible sibling may be off-surface (codex #4667 r43 P1):
        // the sibling revive above skips a blocked sibling, so the group
        // link the text and email carry would render without that
        // property — the notification is withheld instead (the extension
        // itself stands; staff see the hold on the estimate).
        // The visible sibling set is LOCKED (anchor first, then siblings in
        // id order — the grouped send claims in the same order) before its
        // verdicts are judged, so a withdrawal cannot flag a sibling between
        // this check and the claim stamp below (pre-push audit P1 after
        // r43): its per-row write waits on the lock and then meets the
        // fresh claim.
        let visibleSiblingIds = [];
        if (estimate.estimate_group_id) {
          const siblings = await trx('estimates')
            .where({ estimate_group_id: estimate.estimate_group_id })
            .whereNot({ id: estimate.id })
            .whereNull('archived_at')
            // …'sending' too — the renderer's link-visible scope includes it (codex r51 P1).
            .whereIn('status', ['sending', 'sent', 'viewed', 'expired'])
            // …published ones only — the renderer's rule, as the admin send
            // selector applies it (pre-push audit P1 after r45): a
            // never-delivered expired_unsent sibling is not on the link.
            .whereRaw("(status <> 'expired' OR ((sent_at IS NOT NULL OR viewed_at IS NOT NULL) AND COALESCE(disposition, '') <> 'expired_unsent'))")
            .orderBy('id')
            .forUpdate()
            .select('id', 'estimate_data');
          const { estimateOffCustomerSurface } = require('../utils/estimate-claim-sql');
          if (siblings.some((sib) => estimateOffCustomerSurface({ estimate_data: sib.estimate_data }))) return false;
          visibleSiblingIds = siblings.map((sib) => sib.id);
        }
        await beforeWrite?.(trx, { sending: true });
        const claimedAt = new Date().toISOString();
        const CLAIM_STAMP_SQL = "jsonb_set(COALESCE(estimate_data, '{}'::jsonb), '{estimatorEngine}', COALESCE(estimate_data->'estimatorEngine', '{}'::jsonb) || jsonb_build_object('delivering_at', ?::text, 'delivering_token', ?::text), true)";
        await trx('estimates').where({ id: estimate.id }).update({
          estimate_data: trx.raw(CLAIM_STAMP_SQL, [claimedAt, deliveryClaimToken]),
          updated_at: trx.fn.now(),
        });
        // …and every other LINK-VISIBLE group member (codex #4667 r42 P1):
        // the extended token renders the group's published siblings, so a
        // county hold landing on one of them before the provider call would
        // make it vanish from the link the text and email carry. Same
        // token; released with the anchor. A sibling under another send's
        // fresh claim keeps that one.
        if (visibleSiblingIds.length) {
          const stamped = await trx('estimates')
            .whereIn('id', visibleSiblingIds)
            .whereRaw(DELIVERY_CLAIM_NOT_LIVE_SQL)
            .update({
              estimate_data: trx.raw(CLAIM_STAMP_SQL, [claimedAt, deliveryClaimToken]),
              updated_at: trx.fn.now(),
            });
          // EVERY visible sibling must carry this token (codex r44 P1): a
          // sibling under another send's live claim is skipped by the
          // predicate, and once that owner releases it a lookup could
          // quarantine it before the provider call — so the notification
          // is withheld rather than sent for an incomplete link.
          // …by ROLLING BACK this claim transaction (pre-push audit P1
          // after r44): a plain false would commit the anchor's and the
          // other siblings' stamps as orphaned claims that block edits and
          // make withdrawals answer 503 for the claim's TTL.
          if (Number(stamped) !== visibleSiblingIds.length) {
            throw Object.assign(new Error('sibling delivery claim unavailable'), { code: 'SIBLING_CLAIM_UNAVAILABLE' });
          }
        }
        return true;
      });
    } catch (err) {
      // The throw above (and any db error) rolled the whole claim back —
      // nothing is left stamped, so no release is owed.
      logger.warn(`[estimate-extension] delivery claim not taken for estimate ${estimate.id} — notifications withheld: ${err.code || err.name || 'db_error'}`);
      claimHeld = false;
    }
  }
  let smsResult = { sent: false, reason: 'silent' };
  if (!silent && !claimHeld) {
    smsResult = { sent: false, reason: 'off_surface_before_notification' };
  } else if (!silent) {
    try {
      if (!estimate.customer_phone) {
        smsResult = { sent: false, reason: 'no_phone' };
      } else {
        const firstName = await estimateGreetingFirstName(db, estimate);
        const longUrl = `https://portal.wavespestcontrol.com/estimate/${estimate.token}`;
        const viewUrl = await shortenOrPassthrough(longUrl, {
          kind: 'estimate', entityType: 'estimates', entityId: estimate.id, customerId: estimate.customer_id,
          leadId: await leadIdForEstimate(estimate),
          channel: 'sms', purpose: 'estimate_extended',
        });
        const newExpiryLabel = newExpiry.toLocaleDateString('en-US', {
          month: 'long', day: 'numeric', timeZone: 'America/New_York',
        });
        const body = await smsTemplatesRouter.getTemplate(
          'estimate_extended',
          { first_name: firstName, estimate_url: viewUrl, new_expiry: newExpiryLabel, days_added: String(parsedDays) },
          { workflow, entity_type: 'estimate', entity_id: estimate.id },
        ).catch((err) => {
          logger.warn(`[estimate-extension] SMS template estimate_extended lookup failed: ${err.message}`);
          return null;
        });
        if (!body) {
          smsResult = { sent: false, reason: 'template_missing' };
        } else if (require('./estimate-contact-gaps').typedPhoneBlocksPreAcceptSms(estimate)) {
          // A phone the customer typed on the accept card gets no automated text before acceptance.
          smsResult = { sent: false, reason: 'typed_phone_pre_accept' };
        } else {
          smsResult = await sendCustomerMessage({
            to: estimate.customer_phone,
            body,
            channel: 'sms',
            audience: estimate.customer_id ? 'customer' : 'lead',
            purpose: 'estimate_followup',
            customerId: estimate.customer_id || undefined,
            estimateId: estimate.id,
            identityTrustLevel: estimate.customer_id ? 'phone_matches_customer' : 'phone_provided_unverified',
            consentBasis: estimate.customer_id ? undefined : {
              status: 'transactional_allowed',
              source: entryPoint,
              capturedAt: estimate.created_at || new Date().toISOString(),
            },
            entryPoint,
            metadata: { days_added: parsedDays, ...smsMetadata },
          });
          // GATE_TWILIO_SMS off yields a "successful" gate-blocked outcome
          // (sent:true, providerMessageId:'gate-blocked') so automations
          // upstream don't retry — but here `sent` feeds customer-facing
          // "we texted you" copy and the admin alert, so a suppressed send
          // must read as unsent.
          if (smsResult?.sent && smsResult.providerMessageId === 'gate-blocked') {
            smsResult = { ...smsResult, sent: false, reason: 'sms_gate_off' };
          }
          // No quiet-hours branch: both extension entry points are exempt
          // from the send window (admin = operator click, public =
          // customer-action confirmation, owner ruling 2026-08-29), so
          // QUIET_HOURS_HOLD cannot surface here.
        }
      }
    } catch (err) {
      logger.error(`[estimate-extension] post-write SMS step failed for estimate ${estimate.id}: ${err.message}`);
      smsResult = { sent: false, reason: 'sms_error' };
    }
  }

  // Email leg (owner ask 2026-07-11: extension confirmations go by text AND
  // email). Same POST-WRITE INVARIANT as the SMS above — never throws; the
  // library's own suppression/dedupe surface as blocked/deduped and a missing
  // template throws internally, all degrading to an unsent result here. The
  // idempotency key is scoped per grant (id + new expiry) so a later, further
  // extension emails again while accidental double-fires of THIS grant don't.
  let emailResult = { sent: false, reason: 'silent' };
  if (!silent && !claimHeld) {
    emailResult = { sent: false, reason: 'off_surface_before_notification' };
  } else if (!silent) {
    try {
      if (!estimate.customer_email) {
        emailResult = { sent: false, reason: 'no_email' };
      } else {
        const EmailTemplateLibrary = require('./email-template-library');
        const firstName = await estimateGreetingFirstName(db, estimate);
        const newExpiryLabel = newExpiry.toLocaleDateString('en-US', {
          month: 'long', day: 'numeric', timeZone: 'America/New_York',
        });
        // The PDF copy rides along (empty = as before).
        const pdfCopy = await require('./estimate-email-pdf').openEstimateEmailPdf({
          estimateId: estimate.id, templateKey: 'estimate.extended', validThrough: newExpiry, recipient: estimate.customer_email,
        });
        const result = await EmailTemplateLibrary.sendTemplate({
          templateKey: 'estimate.extended',
          to: estimate.customer_email,
          payload: {
            first_name: firstName,
            estimate_url: `https://portal.wavespestcontrol.com/estimate/${estimate.token}`,
            new_expiry: newExpiryLabel,
            ...pdfCopy.payload,
          },
          ...(pdfCopy.attachments.length ? { attachments: pdfCopy.attachments } : {}),
          ...(pdfCopy.withProviderHandoff ? { withProviderHandoff: pdfCopy.withProviderHandoff } : {}),
          recipientType: estimate.customer_id ? 'customer' : 'lead',
          recipientId: estimate.customer_id || null,
          triggerEventId: `estimate_extended:${estimate.id}:${newExpiry.toISOString()}`,
          idempotencyKey: `estimate_extended:${estimate.id}:${newExpiry.toISOString()}`,
          estimateId: estimate.id,
          categories: ['estimate_extended'],
          // Provider rejection bodies can echo the recipient address — keep
          // them out of the provider log (mirrors estimate-follow-up.js).
          suppressProviderErrorLog: true,
        });
        if (result?.sent) {
          emailResult = { sent: true };
          await pdfCopy.recordDelivered?.(result);
        } else if (result?.deduped) {
          emailResult = { sent: false, reason: 'deduped' };
        } else {
          emailResult = { sent: false, reason: result?.reason || 'blocked' };
        }
      }
    } catch (err) {
      logger.error(`[estimate-extension] post-write email step failed for estimate ${estimate.id}: ${require('./email-template-library').redactEmailAddresses(err.message)}`);
      emailResult = { sent: false, reason: 'email_error' };
    }
  }

  logger.info(`[estimate-extension] Extended estimate ${estimate.id} by ${parsedDays}d to ${newExpiry.toISOString()} via ${entryPoint} (sms=${smsResult.sent ? 'sent' : smsResult.reason || 'skipped'}, email=${emailResult.sent ? 'sent' : emailResult.reason || 'skipped'})`);
  if (claimHeld) {
    try {
      const adminEstimates = require('../routes/admin-estimates');
      await adminEstimates.clearEstimateDeliveryClaim(estimate.id, deliveryClaimToken);
      await adminEstimates.clearGroupSiblingDeliveryClaims(estimate, deliveryClaimToken);
    } catch (err) {
      logger.warn(`[estimate-extension] delivery claim release failed for estimate ${estimate.id} (ages out by TTL): ${err.code || err.name || 'db_error'}`);
    }
  }
  return { newExpiry, status: revivedStatus || estimate.status, smsResult, emailResult };
}

function isExtendEligibleRow(estimate = {}) {
  return !estimate.archived_at
    && !require('./proposal-bid').hasFixedBidValidity(estimate)
    && ['sent', 'viewed', 'expired'].includes(estimate.status)
    && (estimate.status !== 'expired' || Boolean(estimate.sent_at || estimate.viewed_at));
}

module.exports = {
  isExtendEligibleRow,
  fixedBidBlocksExtension,
  extensionDeliverableUnderGate,
  extendEstimate,
  computeExtensionExpiry,
  extensionStatusUpdate,
  EXTENDABLE_STATUSES,
  stripExtendedSiblingReturningWaiversInTx,
  didExtensionIncreasePrice,
  priceSnapshotOf,
};
