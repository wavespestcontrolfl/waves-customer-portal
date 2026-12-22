const db = require('../models/db');
const { normalizePhone } = require('../utils/phone');
const { samePremiseDisplay, parseDisplayAddress } = require('./lead-address-unverified');
const { normalizeUnitLine, unitLineValueKey } = require('../utils/address-normalizer');
const { DRAFT_ELIGIBLE_SQL, DRAFT_UNUSED_SQL } = require('./estimate-draft-retire');

const OPEN_ESTIMATE_STATUSES = ['draft', 'scheduled', 'sent', 'viewed'];
const AUTOMATED_ESTIMATE_LOCK_NAMESPACE = 'estimate_automation_duplicate';
// Separate namespace so a customer UUID can never collide with a phone key.
const AUTOMATED_ESTIMATE_CUSTOMER_LOCK_NAMESPACE = 'estimate_automation_duplicate_customer';

function phoneLookupValues(phone) {
  const raw = phone == null ? '' : String(phone).trim();
  const normalized = normalizePhone(raw);
  const digits = String(normalized || raw).replace(/\D/g, '');
  if (digits.length < 10) {
    return { raw, normalized: normalized || null, last10: null };
  }
  return {
    raw,
    normalized: normalized || null,
    last10: digits.slice(-10),
  };
}

// All of a phone's open estimates, newest first. Callers doing
// property-level duplicate decisions need every open row (each with its
// address), not just the newest — a phone can hold open estimates for
// several properties at once.
async function listOpenEstimatesByPhone(phone, options = {}) {
  const database = options.database || db;
  const statuses = Array.isArray(options.statuses) && options.statuses.length
    ? options.statuses
    : OPEN_ESTIMATE_STATUSES;
  const values = phoneLookupValues(phone);
  if (!values.last10) return [];

  const query = database('estimates')
    .select('id', 'status', 'source', 'address', 'created_at')
    .whereRaw(
      "right(regexp_replace(coalesce(customer_phone, ''), '[^0-9]', '', 'g'), 10) = ?",
      [values.last10]
    )
    .whereIn('status', statuses)
    // An archived row keeps its status but the courtship already closed —
    // it must not block a genuinely new automated estimate.
    .whereNull('archived_at')
    .orderBy('created_at', 'desc');

  if (options.excludeEstimateId) {
    query.whereNot('id', options.excludeEstimateId);
  }
  // A clarify re-run's own attempt: the rows the SAME reply held (one
  // token per reply) are the drafts being corrected, not concurrent
  // duplicates — they stay held for the operator and must not block the
  // replacement (codex r13 P2 on #3804; the same-call probe already
  // excludes them).
  if (options.excludeRepriceAttempt) {
    query.whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'reprice_attempt', '') <> ?", [String(options.excludeRepriceAttempt)]);
  }

  return query;
}

// Open estimates carried by a CUSTOMER IDENTITY, newest first. The phone
// lookup above cannot see these: an estimate is stored with ONE
// customer_phone, so a draft a coordinator created for customer B is filed
// under the coordinator's number and is invisible to every other number
// that reaches the same customer (B's own line, a second service contact).
// Identity is the only key all of them share.
async function listOpenEstimatesByCustomerId(customerId, options = {}) {
  const database = options.database || db;
  const statuses = Array.isArray(options.statuses) && options.statuses.length
    ? options.statuses
    : OPEN_ESTIMATE_STATUSES;
  const id = customerId == null ? '' : String(customerId).trim();
  if (!id) return [];

  const query = database('estimates')
    .select('id', 'status', 'source', 'address', 'created_at')
    .where('customer_id', id)
    .whereIn('status', statuses)
    .whereNull('archived_at')
    .orderBy('created_at', 'desc');

  if (options.excludeEstimateId) {
    query.whereNot('id', options.excludeEstimateId);
  }
  // A clarify re-run's own attempt: the rows the SAME reply held (one
  // token per reply) are the drafts being corrected, not concurrent
  // duplicates — they stay held for the operator and must not block the
  // replacement (codex r13 P2 on #3804; the same-call probe already
  // excludes them).
  if (options.excludeRepriceAttempt) {
    query.whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'reprice_attempt', '') <> ?", [String(options.excludeRepriceAttempt)]);
  }

  return query;
}

async function findDuplicateEstimateByPhone(phone, options = {}) {
  const rows = await listOpenEstimatesByPhone(phone, options);
  return rows[0] || null;
}

function automatedDuplicateBlock(existingEstimate) {
  if (!existingEstimate) return null;
  return {
    blocked: true,
    reason: 'duplicate_phone',
    existingEstimateId: existingEstimate.id,
    existingStatus: existingEstimate.status || null,
    existingSource: existingEstimate.source || null,
    message: 'Automation skipped this estimate because another estimate already exists for this phone number. Create the new estimate manually in Waves admin if it is still needed.',
  };
}

async function blockIfAutomatedEstimateDuplicate(phone, options = {}) {
  const existingEstimate = await findDuplicateEstimateByPhone(phone, options);
  return automatedDuplicateBlock(existingEstimate);
}

// A lock target in its canonical shape: `{ phones, customerIds }`. A bare
// array/string is read as phones so single-phone callers stay unchanged.
// ONE normalizer, used by every entry point, so the two cannot drift.
function normalizeLockTarget(target) {
  if (target == null) return { phones: [], customerIds: [] };
  if (Array.isArray(target) || typeof target === 'string') {
    return { phones: [].concat(target), customerIds: [] };
  }
  return { phones: target.phones || [], customerIds: target.customerIds || [] };
}

// Already-resolved keys (what automatedEstimateLockKeys returns) handed back
// in. Recognizing them makes re-resolution IDEMPOTENT: without it, passing a
// resolved list to a function expecting a TARGET would read the objects as
// phones, resolve to nothing, and silently take no locks at all.
function isResolvedLockKeyList(target) {
  return Array.isArray(target) && target.length > 0
    && target.every((k) => k && typeof k === 'object'
      && typeof k.namespace === 'string' && typeof k.key === 'string');
}

// Every advisory lock the duplicate guard can take, in ONE canonical order:
// by namespace, then by key. A caller locking phones + an identity and a
// caller locking a single phone therefore take any SHARED key in the same
// relative order — that ordering IS the deadlock guard. Every acquisition in
// the codebase goes through this function (single-phone callers included,
// via withAutomatedEstimatePhoneLock below).
//
// The order comes from the (namespace, key) PAIR, never from a joined
// string. A joined string needs a separator character, and a separator is
// both an assumption about what may appear inside a key and — as this file
// learned the hard way — an invitation to write a raw control byte into
// source. There is no separator here to get wrong.
function automatedEstimateLockKeys(target) {
  if (isResolvedLockKeyList(target)) return target;
  const spec = normalizeLockTarget(target);
  const byNamespace = new Map();
  const add = (namespace, key) => {
    if (!key) return;
    if (!byNamespace.has(namespace)) byNamespace.set(namespace, new Set());
    byNamespace.get(namespace).add(key);
  };
  for (const phone of spec.phones) add(AUTOMATED_ESTIMATE_LOCK_NAMESPACE, phoneLookupValues(phone).last10);
  for (const id of spec.customerIds) {
    add(AUTOMATED_ESTIMATE_CUSTOMER_LOCK_NAMESPACE, String(id == null ? '' : id).trim());
  }
  const keys = [];
  for (const [namespace, set] of byNamespace) {
    for (const key of set) keys.push({ namespace, key });
  }
  const cmp = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
  keys.sort((a, b) => cmp(a.namespace, b.namespace) || cmp(a.key, b.key));
  return keys;
}

// Take the advisory locks on an EXISTING transaction (callers that already
// opened one — e.g. a call-scoped lock taken first — reuse this so the
// ordering rule still holds). Sequential by design: the order is the point.
async function acquireAutomatedEstimateLocks(trx, target) {
  const keys = automatedEstimateLockKeys(target);
  for (const { namespace, key } of keys) {
    await trx.raw(
      'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
      [namespace, key]
    );
  }
  return keys;
}

// Serialize a duplicate decision across EVERY key it will read — each
// dedupe phone AND, when the draft is written against a linked customer,
// that customer's identity. A caller that reads key A while holding only
// key B is not serialized at all: a concurrent run under A's lock sees no
// open estimate either, and both insert (there is no uniqueness constraint
// to catch it). Two service contacts of the same customer share NO phone,
// so identity is the only key that serializes them.
async function withAutomatedEstimateDedupeLocks(target, callback, options = {}) {
  const database = options.database || db;
  const spec = normalizeLockTarget(target);
  // Second-arg contract (unchanged): the PRIMARY phone's lookup values.
  const values = phoneLookupValues(spec.phones[0]);
  const keys = automatedEstimateLockKeys(spec);
  if (!keys.length) return callback(database, values);

  return database.transaction(async (trx) => {
    // Re-resolved from the SAME spec inside the transaction — never from
    // the resolved key list, so there is exactly one ordering code path.
    await acquireAutomatedEstimateLocks(trx, spec);
    return callback(trx, values);
  });
}

async function withAutomatedEstimatePhoneLocks(phones, callback, options = {}) {
  return withAutomatedEstimateDedupeLocks({ phones: [].concat(phones || []) }, callback, options);
}

async function withAutomatedEstimatePhoneLock(phone, callback, options = {}) {
  return withAutomatedEstimatePhoneLocks([phone], callback, options);
}

/**
 * Supersede support for a clarify-reply re-draft — two steps that bracket
 * the duplicate check so the original is NEVER lost:
 *   1. lockSupersededDraftInTx — SELECT … FOR UPDATE the unsent 'draft'
 *      (not archived, not sent); returns the row or null. The caller
 *      excludes it from the open-estimate listing by id.
 *   2. archiveSupersededDraftInTx — after the replacement row is inserted
 *      (same transaction), archive it with the superseded stamp. If the
 *      duplicate check blocks or the insert never happens, nothing is
 *      archived and the transaction leaves the original standing.
 * A sent/scheduled/terminal row never qualifies (the send flow or the
 * customer owns it). Marker + estimator_engine stamp mirror the
 * linkage-invalidation precedent (estimator-engine/index.js).
 */
async function lockSupersededDraftInTx(trx, { estimateId, attempt = null }) {
  if (!trx || !estimateId) return null;
  // 'scheduled' = an unsent draft with a due time; superseding it must
  // also cancel that schedule (archive below returns it to an inert draft).
  // 'send_failed' = a refused/failed delivery attempt (the reprice guard
  // itself parks a row there) — still unsent, still ours to replace.
  const stale = await trx('estimates')
    .select('id', 'status', 'estimate_data')
    .where({ id: estimateId })
    .whereIn('status', ['draft', 'scheduled', 'send_failed'])
    .whereNull('sent_at')
    .whereNull('archived_at')
    // The re-price attempt that stamped this row must still own it: an
    // operator revision deletes the token, invalidating any in-flight
    // re-draft so it can never archive a corrected draft.
    .modify((q) => { if (attempt) q.whereRaw("estimate_data->'estimatorEngine'->>'reprice_attempt' = ?", [String(attempt)]); })
    .forUpdate()
    .first();
  return stale || null;
}

async function archiveSupersededDraftInTx(trx, stale, { reason } = {}) {
  if (!trx || !stale?.id) return false;
  let data = {};
  try {
    data = typeof stale.estimate_data === 'string' ? JSON.parse(stale.estimate_data) : (stale.estimate_data || {});
  } catch { data = {}; }
  if (!data || typeof data !== 'object') data = {};
  data.estimatorEngine = {
    ...(data.estimatorEngine || {}),
    superseded_at: new Date().toISOString(),
    superseded_reason: reason || 'superseded',
  };
  const changed = await trx('estimates')
    .where({ id: stale.id })
    .whereIn('status', ['draft', 'scheduled', 'send_failed'])
    .whereNull('sent_at')
    .whereNull('archived_at')
    .update({
      archived_at: new Date(),
      // A scheduled row returns to an inert draft with no due time — the
      // cron must never deliver the superseded price (same transition as
      // linkage invalidation, estimator-engine/index.js).
      status: 'draft',
      scheduled_at: null,
      estimate_data: JSON.stringify(data),
      updated_at: new Date(),
    });
  return changed > 0;
}

/**
 * Untouched web-form shells (owner 2026-11-21, "build";
 * GATE_WIZARD_SUPERSEDES_FORM_DRAFT, read by routes/public-quote.js).
 *
 * The web form (source 'lead_webhook') leaves a draft estimate with no price
 * when draft automation cannot price the request. Nobody works that row, yet
 * it is an OPEN estimate for the phone, so it blocked the quote wizard's own
 * estimate, and with no wizard estimate the person gets no booking link.
 *
 * onlyUntouchedWebFormShellsOpen answers one question for the wizard: is
 * every open estimate of this phone an untouched shell of this run's own
 * contact, for this run's own property? When yes, the wizard writes its own
 * estimate as for a new visitor. This module reads only. The shell is not
 * written, archived or locked: the caller is a public route, and a typed
 * phone, email and address must never change a record that is already there.
 * The shell stays in the office's list, as it does today.
 *
 * A row is an untouched shell when ALL of these hold:
 *   - the web form made it, and it is still an unarchived 'draft';
 *   - nothing wrote it since it was made (updated_at = created_at, the same
 *     test lead-draft-measurements.js uses). A staff edit, a later automation
 *     write and an unarchive all move updated_at;
 *   - it has no price (monthly, one-time and annual are all empty or 0), the
 *     same test lead-intake.js uses to find a shell it may fill;
 *   - nobody sent or viewed it, auto-send did not claim it, and no lead
 *     points at it, a soft-deleted lead too: the #6394 rule
 *     (retireSupersededLeadWebhookDrafts, admin-estimate-persistence.js);
 *   - it passes the draft-retire sweep's own "nothing depends on this draft"
 *     rule (DRAFT_ELIGIBLE_SQL, estimate-draft-retire.js): older than 30
 *     minutes, so the web form's background work on it is done (that work
 *     can price and send the row), and no live lead, booking handoff, staged
 *     clarify text, group, price lock, scheduled send, send in flight or
 *     hold marker;
 *   - no office Sold-by action and no logged follow-up: staff work that does
 *     not move updated_at;
 *   - no clarify ask for the phone is open or was sent in the last 7 days
 *     without an answer: the answer can still price and send the row;
 *   - it belongs to the wizard run's own contact: the customer row the run
 *     resolved for itself (findExistingCustomerByContact) and the same
 *     email. Two people can share a phone and a home;
 *   - it is for the wizard run's own property: one phone can ask for quotes
 *     on two homes. Same door by the shared premise matcher
 *     (samePremiseDisplay) with street, city and ZIP on both sides, plus the
 *     same house number as typed and the same unit. That is the draft-retire
 *     sweep's street test too. While this rule's gate is on, the shared
 *     street key reads one of six name words inside the street name short
 *     or in full as one street ("Sample Pt Dr", "Sample Point Dr": the web
 *     form and the wizard write it so; lead-address-unverified.js
 *     streetKeyNoUnit). The fold is in that key, not here, so the
 *     county-roll address hold reads the same street as this rule. A missing
 *     or incomplete address, or a street with no house number, fails closed:
 *     the draft is not a shell.
 *
 * Not a condition, on purpose: the SMS intake state of the customer
 * (customers.lead_intake_status). A lead who never answers keeps
 * 'awaiting_service' for good (134 of 173 such drafts on 2026-11-22), so the
 * rule would then help almost nobody. A late answer does what it does today:
 * lead-intake.js writes the service on the shell and alerts the owner. The
 * estimator does not draft from it while an estimate is open for the phone.
 *
 * Any other open estimate of the phone still blocks: a draft with a price, a
 * touched draft, a draft of another contact or for another property, an
 * office or estimator estimate, a sent estimate, an estimate that is being
 * sent or whose send failed.
 *
 * Contact and property are a "same request" test for dropping the block.
 * They are not proof of identity (the wizard has none) and they are not
 * kept on the wizard's draft: after the run, a same-phone wizard run
 * refreshes that draft like every wizard draft (routes/public-quote.js,
 * owner-hit 2026-06-12).
 *
 * GATE_QUOTE_TOOL_TEXT_SINCE (owner 2026-12-21) adds one more kind of shell,
 * for a form draft made after that time (freshFormShell): the form and the
 * wizard minutes apart. The 30 minutes, "never written" and "no lead" are then
 * replaced by proof that only the form's own automation was there. The caller
 * locks those rows, and the form's later pricing and auto-send stand down once
 * the wizard quote exists (writeFormDraft, newerWizardQuote).
 *
 * No lock beyond the caller's phone lock (the web form creates its shell
 * under the same lock). A shell that changes after the read costs nothing
 * here: nothing is taken from it. An office estimate saved for the phone
 * after the read is not seen, as for every new wizard visitor today: office
 * writes do not take the phone lock.
 */
const WEB_FORM_SHELL_SOURCE = 'lead_webhook';
// Same window as estimate-clarify-asks.js RECENT_SENT_WINDOW_MS: a sent ask
// counts as waiting for its answer for 7 days.
const CLARIFY_WAIT_WINDOW_MS = 7 * 86400000;

// The form's own automation stamps its write with the row's own updated_at, in
// one UPDATE. Any later write by anyone moves updated_at, and the two differ. A
// row someone else already wrote gets no stamp, so it stays touched for good.
const ONLY_AUTOMATION_WROTE_SQL = `(updated_at = created_at
    OR estimate_data->'automation'->>'systemWriteAt' = extract(epoch from updated_at)::text)`;
function systemWriteFields(conn, estimateData) {
  const data = JSON.stringify(estimateData);
  return {
    estimate_data: conn.raw(
      `CASE WHEN ${ONLY_AUTOMATION_WROTE_SQL}
        THEN jsonb_set(?::jsonb, '{automation,systemWriteAt}', to_jsonb(extract(epoch from now())::text))
        ELSE ?::jsonb END`,
      [data, data],
    ),
    updated_at: conn.fn.now(),
  };
}

// Any lead, soft-deleted ones too (the #6394 rule): the sweep's own lead check
// skips a soft-deleted lead.
const UNTOUCHED_SHELL_SQL = `(${DRAFT_ELIGIBLE_SQL}
  AND updated_at = created_at
  AND NOT EXISTS (SELECT 1 FROM leads WHERE leads.estimate_id = estimates.id))`;
// The form's own lead must be found and be unworked: still new, unassigned, no
// activity by a person. An empty form draft is not linked to its lead (lead-webhook.js
// linkableLeadEstimateId), so that one is found by customer, made with or after the
// draft. No lead, or one with a missing customer or type, proves nothing: it blocks.
const FRESH_FORM_SHELL_SQL = `(${DRAFT_UNUSED_SQL}
  AND created_at >= ?
  AND ${ONLY_AUTOMATION_WROTE_SQL}
  AND COALESCE((
    SELECT bool_and((l.lead_type = 'form_submission' AND l.status = 'new' AND l.deleted_at IS NULL
        AND l.assigned_to IS NULL AND l.customer_id = estimates.customer_id
        AND NOT EXISTS (SELECT 1 FROM lead_activities a
          WHERE a.lead_id = l.id AND COALESCE(a.performed_by, '') <> 'system')) IS TRUE)
      FROM leads l
     WHERE l.estimate_id = estimates.id
        OR (l.estimate_id IS NULL AND l.lead_type = 'form_submission'
          AND l.customer_id = estimates.customer_id AND l.created_at >= estimates.created_at)
  ), false))`;

const phoneIs = (query, last10) => query.whereRaw(
  "right(regexp_replace(coalesce(customer_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10],
);

// A wizard quote made for the phone after this form draft.
async function newerWizardQuote(conn, draft) {
  const { last10 } = phoneLookupValues(draft.customer_phone);
  if (!last10 || !require('../config/feature-gates').quoteToolTextSinceDate?.()) return false;
  return Boolean(await phoneIs(conn('estimates'), last10)
    .where({ source: 'quote_wizard' })
    .whereNull('archived_at')
    .where('created_at', '>=', draft.created_at)
    .first('id'));
}

// The form's background pricing of its own draft. It takes the phone lock the
// wizard writes its quote under, then writes only while no wizard quote is
// newer than the draft, so a phone never holds two live quotes.
async function writeFormDraft(estimateId, write, { database = db } = {}) {
  if (!require('../config/feature-gates').quoteToolTextSinceDate?.()) return write(database);
  const draft = await database('estimates').where({ id: estimateId }).first('customer_phone', 'created_at');
  if (!draft) return write(database);
  return withAutomatedEstimatePhoneLock(
    draft.customer_phone,
    async (trx) => ((await newerWizardQuote(trx, draft)) ? { outcome: 'wizard_quoted' } : write(trx)),
    { database },
  );
}

function untouchedWebFormShells(database, last10, { now = new Date(), since = null } = {}) {
  return phoneIs(database('estimates'), last10)
    .where({ source: WEB_FORM_SHELL_SOURCE, status: 'draft' })
    .whereRaw(
      since ? `(${UNTOUCHED_SHELL_SQL} OR ${FRESH_FORM_SHELL_SQL})` : UNTOUCHED_SHELL_SQL,
      since ? [since] : [],
    )
    .whereNull('sent_at')
    .whereNull('viewed_at')
    // Staff work that does not move updated_at: Sold by, a logged follow-up.
    .whereNull('sold_by_set_at')
    .whereRaw('COALESCE(follow_up_count, 0) = 0')
    .whereRaw('COALESCE(monthly_total, 0) = 0')
    .whereRaw('COALESCE(onetime_total, 0) = 0')
    .whereRaw('COALESCE(annual_total, 0) = 0')
    // Both keys lead-estimate-auto-send.js reads, each by itself: an empty
    // one must not hide the other.
    .whereRaw("COALESCE(estimate_data->'automation'->'autoSend'->>'claimedAt', '') = ''")
    .whereRaw("COALESCE(estimate_data->'automation'->'autoSend'->>'claimed_at', '') = ''")
    // By phone, and wider than the sweep's: a text sent in the last 7 days
    // with no answer still holds the draft.
    .whereNotExists(function clarifyAskWaiting() {
      this.select(database.raw('1')).from('message_drafts')
        .where({ intent: 'estimate_clarify', source_ref: `clarify:${last10}` })
        .whereRaw("(flags->>'answered_at') is null")
        .where(function openOrRecentlySent() {
          this.where(function stillOpen() {
            this.whereIn('status', ['pending', 'approved', 'revised']).whereNull('sent_at');
          }).orWhere('sent_at', '>=', new Date(now.getTime() - CLARIFY_WAIT_WINDOW_MS));
        });
    });
}

// A fraction as a word of its own, in any spelling: "½", "1/2", "¹⁄₂". A
// fraction sign, or a slash between two number signs, and no letter. After
// the house number it is a part of that number. A plain number is not one:
// it can be the street name ("12 7 Mile Rd").
const FRACTION_WORD = /^[^\p{L}]*(?:[\u00BC-\u00BE\u2150-\u215E\u2189]|\p{N}[/\u2044\u2215]\p{N})[^\p{L}]*$/u;

function sameDoor(addressA, addressB) {
  if (!samePremiseDisplay(addressA, addressB, { requireLocality: true })) return false;
  const a = parseDisplayAddress(addressA);
  const b = parseDisplayAddress(addressB);
  // A street with no house number can be many homes: the key must start
  // with a number of its own ("12 sample st", "12b sample st"), not with a
  // numbered street ("49th st"). The street keys are equal here, so one
  // side answers for both.
  if (!/^\d+[a-z]?\s/.test(a.street)) return false;
  // The key drops what is not a letter or a digit, so "12½" and "12 ½"
  // read as "12". The house numbers as typed must be the same too: the
  // first word, and a fraction that follows it as a word of its own. The
  // street name stays with the matcher ("12 49th-St" = "12 49th St", "12 7
  // Mile Rd" = "12 7-Mile Rd").
  const house = (parsed) => {
    const words = String(parsed.streetLine || '').trim().toLowerCase().split(/\s+/);
    let end = 1;
    while (end < words.length && FRACTION_WORD.test(words[end])) end += 1;
    return words.slice(0, end).join(' ');
  };
  if (house(a) !== house(b)) return false;
  const unit = (parsed) => unitLineValueKey(normalizeUnitLine(parsed.unit));
  return unit(a) === unit(b);
}

function sameContact(row, { customerId, email }) {
  const runEmail = String(email || '').trim().toLowerCase();
  if (!customerId || !runEmail) return false;
  return String(row.customer_id || '') === String(customerId)
    && String(row.customer_email || '').trim().toLowerCase() === runEmail;
}

async function onlyUntouchedWebFormShellsOpen(database, { phone, address, customerId, email, now = new Date(), since = null } = {}) {
  const values = phoneLookupValues(phone);
  if (!database || !values.last10) return false;
  // Wider than the duplicate block's own list: an estimate that is being
  // sent right now, or whose send failed, is live work for the phone too.
  const open = await listOpenEstimatesByPhone(phone, {
    database,
    statuses: [...OPEN_ESTIMATE_STATUSES, 'sending', 'send_failed'],
  });
  if (!open.length) return false;
  const shells = await untouchedWebFormShells(database, values.last10, { now, since })
    .whereIn('id', open.map((row) => row.id))
    // Held until the run's own quote commits: nobody edits the draft in between.
    .modify((query) => { if (since) query.forUpdate(); })
    .select('id', 'address', 'customer_id', 'customer_email');
  const shellKeys = new Set((Array.isArray(shells) ? shells : [])
    .filter((row) => sameContact(row, { customerId, email }) && sameDoor(row.address, address))
    .map((row) => String(row.id)));
  return open.every((row) => shellKeys.has(String(row.id)));
}

module.exports = {
  acquireAutomatedEstimateLocks,
  lockSupersededDraftInTx,
  archiveSupersededDraftInTx,
  onlyUntouchedWebFormShellsOpen,
  automatedDuplicateBlock,
  automatedEstimateLockKeys,
  blockIfAutomatedEstimateDuplicate,
  listOpenEstimatesByCustomerId,
  findDuplicateEstimateByPhone,
  listOpenEstimatesByPhone,
  newerWizardQuote,
  systemWriteFields,
  writeFormDraft,
  OPEN_ESTIMATE_STATUSES,
  phoneLookupValues,
  withAutomatedEstimateDedupeLocks,
  withAutomatedEstimatePhoneLock,
  withAutomatedEstimatePhoneLocks,
};
