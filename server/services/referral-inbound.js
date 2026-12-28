/**
 * Inbound referral confirm (owner 2026-10-26
 * "YES GO").
 *
 * The program pays $25 to each side after a referred customer's first recurring
 * service (referral-engine creditReferralOnFirstService), but only a referral
 * row starts that path, and nothing makes one for a friend who comes in on
 * their own: the referral link only leaves ?ref=CODE on the customer's landing
 * page URL, and a caller's "Jane sent me" only becomes the customer's
 * lead_source_detail ("Referred by Jane", call-recording-processor). The
 * office's "Add referral" (submitReferral) refuses anyone who already has a
 * customer row, and every intake path makes one at first contact.
 *
 * This module lists those customers once they are on a WaveGuard plan (so
 * every card can pay) and lets the office confirm the referrer or mark the
 * customer "not a referral". Listing, confirming and dismissing send nothing:
 *  - confirm makes the referral row with the referrer the office chose and
 *    runs the existing conversion (convertReferral stages the reward until the
 *    first recurring service). That step keeps its own messages: the
 *    milestone text at 3, 5 and 10 conversions, and the reward text and email
 *    only when require_service_completion is off (it is on);
 *  - when a performed recurring visit is already on record, the existing
 *    first-service credit runs at once, so both $25 credits post now;
 *    otherwise the completion flow credits at the next performed recurring
 *    visit, as today. Either way the referrer gets one thank-you email at the
 *    next 9:00 AM ET and no text (referral-engine sendDueReferralRewardEmails,
 *    owner 2026-10-29).
 */
const db = require('../models/db');
const logger = require('./logger');
const engine = require('./referral-engine');
const { isEnabled } = require('../config/feature-gates');
const { MEMBERSHIP_TIER_SQL } = require('./billing-lane');
const { INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { isPromoterPhoneCollision } = require('./referral-errors');
const { toE164, isLikelyE164, phoneMatchDigits, phoneIdentityKey } = require('../utils/phone');

// A completed visit whose closeout performed no service (complete-scheduled-service.js
// referralVisitPerformed; the same list paf-prepay-release.js reads back).
const NOT_PERFORMED_OUTCOMES = ['inspection_only', 'customer_declined', 'incomplete'];
const LIST_LIMIT = 50;
const SUGGESTION_LIMIT = 5;
// Same shape the /r/:code route accepts (routes/referral-links.js CODE_RE).
const CODE_RE = /^[A-Za-z0-9_-]{4,32}$/;
const SPOKEN_NAME_RE = /^Referred by\s+(.+)$/i;
const UNNAMED_RE = /^Referral \(unnamed\)/i;

function inboundError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function normalizePhone(phone) {
  const normalized = toE164(phone);
  return isLikelyE164(normalized) ? normalized : null;
}

function fullName(c) {
  return [c.first_name, c.last_name].map((s) => String(s || '').trim()).filter(Boolean).join(' ');
}

// On a WaveGuard plan in any billing lane: the recurring-plans audience
// (mrr-breakdown computeRecurringPlans), active, with the rate narrowing the
// membership audience. Unqualified columns: every query here reads customers alone.
const ON_PLAN_SQL = `(active IS TRUE AND monthly_rate > 0 AND ${MEMBERSHIP_TIER_SQL})`;

// The ref code on the landing page URL the website forwarded at intake.
function codeFromLanding(url) {
  try {
    const code = new URL(String(url || '').trim()).searchParams.get('ref');
    return code && CODE_RE.test(code) ? code : null;
  } catch {
    return null;
  }
}

// What the customer row says about a referral, or null when it says nothing.
// A code the customer typed on their estimate wins over everything: they
// named the referrer themselves. A link code wins over a spoken name: the
// code names the referrer.
function evidenceFor(customer) {
  const typed = String(customer.entered_referral_code || '');
  if (CODE_RE.test(typed)) return { source: 'code', code: typed, spokenName: null };
  const code = codeFromLanding(customer.landing_page_url);
  if (code) return { source: 'link', code, spokenName: null };
  const detail = String(customer.lead_source_detail || '').trim();
  const named = detail.match(SPOKEN_NAME_RE);
  if (named) return { source: 'call', code: null, spokenName: named[1].trim().slice(0, 100) };
  if (UNNAMED_RE.test(detail)) return { source: 'call', code: null, spokenName: null };
  return null;
}

// Two customer rows are one household when they are the same row or share an
// account, a phone or an email (submitReferral's self-referral rule checks
// phone and email too). A household never refers itself.
function sameHousehold(a, b) {
  if (!a || !b) return false;
  if (a.id === b.id) return true;
  if (a.account_id && a.account_id === b.account_id) return true;
  const email = String(a.email || '').trim().toLowerCase();
  if (email && email === String(b.email || '').trim().toLowerCase()) return true;
  const pa = phoneMatchDigits(normalizePhone(a.phone) || '');
  const pb = new Set(phoneMatchDigits(normalizePhone(b.phone) || ''));
  return pa.some((d) => pb.has(d));
}

function digitsInSql(column, variants) {
  return [`regexp_replace(COALESCE(${column}, ''), '[^0-9]', '', 'g') IN (${variants.map(() => '?').join(',')})`, variants];
}

const CUSTOMER_COLUMNS = [
  'id', 'first_name', 'last_name', 'phone', 'email', 'account_id', 'city', 'active',
  'monthly_rate', 'waveguard_tier', 'landing_page_url', 'lead_source_detail', 'created_at',
];
// The referral code this customer typed on an estimate of theirs
// (estimate_referral_codes, services/estimate-referral-code.js), newest first.
// `owner` is the customers reference the subquery correlates on: the table
// name, or the list's alias. A constant, never request input.
const ENTERED_CODE_FROM = 'FROM estimate_referral_codes r JOIN estimates e ON e.id = r.estimate_id';
const enteredCodeSql = (owner) => `(SELECT r.code ${ENTERED_CODE_FROM} WHERE e.customer_id = ${owner}.id
  ORDER BY r.created_at DESC LIMIT 1) AS entered_referral_code`;
const customerSelect = (conn) => [
  ...CUSTOMER_COLUMNS, conn.raw(`${ON_PLAN_SQL} AS on_plan`), conn.raw(enteredCodeSql('customers')),
];

// The customer a referral code belongs to: the active promoter that owns it
// (a merged-away promoter's code follows merged_into_promoter_id, as the /r/
// route does), else the customer whose own referral_code it is (the Refer
// tab's share link). null when nobody holds it.
async function customerForCode(code, conn = db) {
  let promoter = await conn('referral_promoters').where({ referral_code: code, status: 'active' }).first('customer_id');
  if (!promoter) {
    const alias = await conn('referral_promoters')
      .where({ referral_code: code, status: 'merged' })
      .whereNotNull('merged_into_promoter_id')
      .first('merged_into_promoter_id');
    if (alias) {
      promoter = await conn('referral_promoters')
        .where({ id: alias.merged_into_promoter_id, status: 'active' })
        .first('customer_id');
    }
  }
  const query = conn('customers').whereNull('deleted_at');
  if (promoter?.customer_id) return query.where({ id: promoter.customer_id }).first(customerSelect(conn));
  if (promoter) return null;
  return query.where({ referral_code: code }).first(customerSelect(conn));
}

// Likely referrers for a spoken name. Two or more words: the same last name,
// exact first + last first. One word: that first or last name. Never the
// referred customer's own household.
async function customersForSpokenName(spokenName, referee, conn = db) {
  const words = String(spokenName || '')
    .toLowerCase()
    .replace(/[^\p{L}\s'-]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
  if (!words.length) return [];
  const first = words[0];
  const last = words[words.length - 1];
  const rows = await conn('customers')
    .whereNull('deleted_at')
    .whereNot('id', referee.id)
    .where(function matchName() {
      if (words.length >= 2) this.whereRaw('LOWER(last_name) = ?', [last]);
      else this.whereRaw('LOWER(first_name) = ?', [first]).orWhereRaw('LOWER(last_name) = ?', [first]);
    })
    .orderByRaw('(LOWER(first_name) = ?) DESC', [first])
    .orderByRaw(`${ON_PLAN_SQL} DESC NULLS LAST`)
    .orderBy('created_at', 'asc')
    .limit(SUGGESTION_LIMIT * 2)
    .select(customerSelect(conn));
  return rows
    .filter((m) => !sameHousehold(m, referee))
    .slice(0, SUGGESTION_LIMIT)
    .map((m) => ({ match: m, exact: words.length >= 2 && String(m.first_name || '').toLowerCase() === first }));
}

// Recurring visits that earn the reward, read from the visit's current closeout record: completed
// and performed, and not a quiet backfill, except an issued-invoice closeout (its invoice proves
// the service). The completion flow's own rule before it calls creditReferralOnFirstService, which
// checks only that the visit recurs.
function performedRecurringVisits(conn) {
  return conn('scheduled_services as ss')
    .where('ss.status', 'completed')
    .where(function recurring() { this.where('ss.is_recurring', true).orWhereNotNull('ss.recurring_pattern'); })
    .whereRaw(`EXISTS (
      SELECT 1 FROM service_records r
      WHERE r.id = (
        SELECT r2.id FROM service_records r2
        WHERE r2.scheduled_service_id = ss.id
        ORDER BY r2.created_at DESC, r2.id DESC LIMIT 1
      )
        AND r.status = 'completed'
        AND COALESCE(r.structured_notes ->> 'visitOutcome', '') <> ALL(?::text[])
        AND (COALESCE(r.structured_notes ->> 'backfill', '') <> 'true'
          OR (r.structured_notes -> 'issuedInvoiceCloseout') IS NOT NULL)
    )`, [NOT_PERFORMED_OUTCOMES]);
}

// The rule staff read on a card, a preview only: a read that fails leaves it unknown (null; the prompts then say
// credits follow the program settings) so one failed read never rejects the list or stops the bell sweep. The posting
// transaction stays strict (referral-engine liveSettingsOrThrow).
async function previewTerms(conn, memberId) {
  try {
    // In a savepoint (a nested transaction): a SQL error in the preview rolls back to it and leaves the caller's
    // transaction usable, so the bell row still writes.
    return await conn.transaction((sp) => engine.step2TermsFor(sp, memberId));
  } catch (err) {
    logger.warn(`[referral-inbound] rule preview unavailable: ${err.code || err.message}`);
    return null;
  }
}

// The likely referrers for one referee's evidence, as the Queue shows them, and
// whether the link code belongs to the referee's own household.
async function suggestionsFor(conn, customer, evidence) {
  if (evidence.code) {
    const owner = await customerForCode(evidence.code, conn);
    if (owner && sameHousehold(owner, customer)) return { suggestions: [], selfReferral: true };
    return { suggestions: owner ? [suggestionView(owner, { exact: true, viaCode: true })] : [], selfReferral: false };
  }
  if (!evidence.spokenName) return { suggestions: [], selfReferral: false };
  const matches = await customersForSpokenName(evidence.spokenName, customer, conn);
  return { suggestions: matches.map(({ match, exact }) => suggestionView(match, { exact, viaCode: false })), selfReferral: false };
}

// The one referrer the new-referral bell may offer (referral-inbound-bell.js),
// or null: the owner of the link code, or the one customer whose first and last
// name match the name the caller gave. None for a household's own code, a code
// nobody holds, or a name that matches nobody or several people.
function sureReferrerOf({ suggestions = [], selfReferral = false } = {}) {
  if (selfReferral) return null;
  const sure = suggestions.filter((s) => s.viaCode || s.exact);
  return sure.length === 1 ? sure[0] : null;
}

function suggestionView(c, extra = {}) {
  return {
    customerId: c.id,
    name: fullName(c),
    city: c.city || null,
    phone: c.phone || null,
    onPlan: c.on_plan === true,
    ...extra,
  };
}

/**
 * Plan customers with referral evidence and no referral row or office answer
 * yet, newest first. Each item carries the evidence and the likely referrers.
 * `customerId`: that one customer's card only (the new-referral bell reads a
 * card again before it rings or runs a button), [] when it is not waiting.
 */
async function listInboundReferrals(conn = db, { customerId = null } = {}) {
  const rows = await conn('customers as c')
    .modify((qb) => { if (customerId) qb.where('c.id', customerId); })
    .whereNull('c.deleted_at')
    .whereRaw(ON_PLAN_SQL)
    .where(function evidence() {
      this.whereRaw(`EXISTS (SELECT 1 ${ENTERED_CODE_FROM} WHERE e.customer_id = c.id)`)
        .orWhereILike('c.landing_page_url', '%ref=%')
        .orWhereILike('c.lead_source_detail', 'Referred by %')
        .orWhereILike('c.lead_source_detail', 'Referral (unnamed)%');
    })
    .whereNotExists(conn('referral_inbound_reviews as v').whereRaw('v.customer_id = c.id').select(conn.raw('1')))
    .modify((qb) => {
      if (INTERNAL_TEST_CUSTOMERS.length) {
        qb.whereNotIn(conn.raw("LOWER(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))"), INTERNAL_TEST_CUSTOMERS);
      }
    })
    .orderBy('c.created_at', 'desc')
    .select([...CUSTOMER_COLUMNS.map((col) => `c.${col}`), conn.raw(enteredCodeSql('c'))]);

  const candidates = rows
    .map((c) => ({ customer: c, evidence: evidenceFor(c), digits: phoneMatchDigits(normalizePhone(c.phone) || '') }))
    // A referral pays by the referee's phone (creditReferralOnFirstService).
    .filter((x) => x.evidence && x.digits.length);
  if (!candidates.length) return [];

  // Drop anyone a referral row already names, by phone digits (the engine's
  // own match key), whatever that row's status.
  const [sql, bindings] = digitsInSql('referee_phone', [...new Set(candidates.flatMap((x) => x.digits))]);
  const referred = new Set((await conn('referrals').whereRaw(sql, bindings)
    .select(conn.raw("regexp_replace(COALESCE(referee_phone, ''), '[^0-9]', '', 'g') AS digits")))
    .map((r) => r.digits));
  const open = candidates
    .filter((x) => !x.digits.some((d) => referred.has(d)))
    .slice(0, LIST_LIMIT);
  if (!open.length) return [];

  const served = new Set((await performedRecurringVisits(conn)
    .whereIn('ss.customer_id', open.map((x) => x.customer.id))
    .distinct('ss.customer_id'))
    .map((r) => r.customer_id));

  const items = [];
  const step2On = isEnabled('referralStep2');
  for (const { customer, evidence } of open) {
    const { suggestions, selfReferral } = await suggestionsFor(conn, customer, evidence);
    // GATE_REFERRAL_STEP2: the effective rule and the likely referrer's standing, for the Queue and the bell prompts.
    const terms = step2On ? await previewTerms(conn, sureReferrerOf({ suggestions, selfReferral })?.customerId || null) : undefined;
    items.push({
      customerId: customer.id,
      name: fullName(customer),
      phone: customer.phone,
      city: customer.city || null,
      createdAt: customer.created_at,
      plan: { tier: customer.waveguard_tier, monthlyRate: Number(customer.monthly_rate) },
      creditsNow: served.has(customer.id),
      evidence,
      selfReferral,
      suggestions,
      ...(terms !== undefined ? { terms } : {}),
    });
  }
  return items;
}

// The referred customer, checked: listed evidence, a plan, and a phone the
// credit can match (creditReferralOnFirstService finds the referral by phone).
async function eligibleReferee(conn, customerId, { lock = false } = {}) {
  let query = conn('customers').where({ id: customerId }).whereNull('deleted_at');
  if (lock) query = query.forUpdate();
  const referee = await query.first(customerSelect(conn));
  if (!referee) throw inboundError(404, 'NOT_FOUND', 'Customer not found');
  const evidence = evidenceFor(referee);
  if (!evidence) throw inboundError(409, 'NO_REFERRAL_EVIDENCE', 'This customer did not come in through a referral link or name a referrer');
  if (referee.on_plan !== true) throw inboundError(409, 'NOT_ON_PLAN', 'This customer is not on a WaveGuard plan');
  const phone = normalizePhone(referee.phone);
  const variants = phoneMatchDigits(phone || '');
  if (!variants.length) throw inboundError(409, 'NO_PHONE', 'This customer has no valid phone number, so the referral cannot pay');
  return { referee, evidence, phone, variants };
}

async function checkedReferrer(conn, referrerCustomerId, referee) {
  const referrer = await conn('customers').where({ id: referrerCustomerId }).whereNull('deleted_at').first(CUSTOMER_COLUMNS);
  if (!referrer) throw inboundError(404, 'REFERRER_NOT_FOUND', 'Referrer not found');
  if (sameHousehold(referrer, referee)) throw inboundError(400, 'SELF_REFERRAL', 'A customer cannot refer their own household');
  return referrer;
}

// An answered card's bell row (referral-inbound-bell.js) closes with the answer,
// whether it came from the Queue, the bell or a script. After the commit, and
// never a reason to fail the answer itself: the sweep closes it next if this
// fails.
async function closeBell(customerId, outcome) {
  try {
    await require('./referral-inbound-bell').closeReferralInboundBell(customerId, outcome);
  } catch (err) {
    logger.warn(`[referral-inbound] bell row not closed for ${outcome} answer: ${err.code || err.message}`);
  }
}

/**
 * The office confirms `referrerCustomerId` as the person who referred
 * `customerId`. Makes the referral row, converts it, and posts both credits
 * now (quietly) when a performed recurring visit is on record.
 * `deferredOnly` (the new-referral bell's Confirm, referral-inbound-bell.js):
 * the confirm may neither send nor pay anything now. Under the referee lock it
 * refuses a referrer that is no longer the card's one sure referrer and a
 * customer with a performed plan visit, then converts inside the same
 * transaction (the conversion refuses an at-once reward or a milestone under
 * the promoter lock), so any refusal saves nothing.
 */
async function confirmInboundReferral({ customerId, referrerCustomerId, reviewedBy = null, deferredOnly = false }) {
  // Unlocked first pass: refuse early, before the referrer is enrolled.
  const { referee } = await eligibleReferee(db, customerId);
  const referrer = await checkedReferrer(db, referrerCustomerId, referee);

  // Enroll (or resolve the household promoter of) the referrer. Idempotent,
  // sends nothing; a confirm refused below leaves only a normal enrollment.
  let promoter;
  try {
    ({ promoter } = await engine.resolvePromoter(referrer.id));
  } catch (err) {
    // Another account's promoter holds the referrer's phone: staff must link
    // it first (routes/referrals-v2.js answers the same case with 409).
    if (isPromoterPhoneCollision(err)) {
      throw inboundError(409, 'REFERRER_PHONE_IN_USE', "The referrer's phone belongs to another account's referral enrollment");
    }
    throw err;
  }
  const settings = await engine.getSettings();

  const { referral, current } = await db.transaction(async (trx) => {
    // One answer per customer: the row lock serializes a double tap and a
    // confirm racing a dismissal. Everything is checked again on the locked
    // row: a phone, plan or household change that committed while this
    // waited decides, never the first pass.
    const locked = await eligibleReferee(trx, customerId, { lock: true });
    await checkedReferrer(trx, referrerCustomerId, locked.referee);
    // An account's other properties share the phone but lock other rows: the
    // phone itself serializes the "no referral for this phone" check and the
    // insert, so two profiles can never both convert (and count toward a
    // milestone) for one friend.
    await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`referral-inbound-phone:${phoneIdentityKey(locked.phone)}`]);
    if (await trx('referral_inbound_reviews').where({ customer_id: customerId }).first('id')) {
      throw inboundError(409, 'ALREADY_REVIEWED', 'This customer was already confirmed or dismissed');
    }
    const [sql, bindings] = digitsInSql('referee_phone', locked.variants);
    if (await trx('referrals').whereRaw(sql, bindings).first('id')) {
      throw inboundError(409, 'ALREADY_REFERRED', 'A referral already names this customer');
    }
    if (deferredOnly) {
      // The referrer must still be the card's one sure referrer, judged on the locked row: evidence edited while
      // this waited never confirms the old one.
      if (sureReferrerOf(await suggestionsFor(trx, locked.referee, locked.evidence))?.customerId !== referrerCustomerId) {
        throw inboundError(409, 'REFERRER_CHANGED', 'The likely referrer changed. Pick the referrer in Referrals → Queue.');
      }
      // A plan visit already on record would post both credits at once, so the Queue answers it.
      if (await performedRecurringVisits(trx).where('ss.customer_id', customerId).first('ss.id')) {
        throw inboundError(409, 'FIRST_VISIT_DONE', "This customer's first plan visit is done, so the credits would post now. Confirm the referrer in Referrals → Queue.");
      }
    }
    const [row] = await trx('referrals').insert({
      referrer_customer_id: promoter.customer_id,
      referee_name: (fullName(locked.referee) || 'Friend').slice(0, 100),
      referee_phone: locked.phone,
      referee_email: locked.referee.email ? String(locked.referee.email).trim().slice(0, 150) : null,
      referral_code: promoter.referral_code,
      status: 'pending',
      source: `inbound_${locked.evidence.source}`,
      promoter_id: promoter.id,
      referrer_reward_amount: settings.referrer_reward_cents / 100,
      referrer_reward_status: 'pending',
    }).returning('*');
    await trx('referral_promoters').where({ id: promoter.id })
      .increment({ total_referrals_sent: 1 })
      .update({ last_referral_at: new Date(), updated_at: new Date() });
    await trx('referral_inbound_reviews').insert({
      customer_id: customerId,
      outcome: 'confirmed',
      referral_id: row.id,
      reviewed_by: reviewedBy,
    });
    // deferredOnly converts on this transaction: a refusal there (rewards paid at once, a milestone due) undoes
    // the referral and the answer, so nothing is saved.
    if (deferredOnly) {
      await engine.convertReferral(row.id, {
        customerId, tier: locked.referee.waveguard_tier, monthlyValue: Number(locked.referee.monthly_rate) || null, trx, deferredOnly: true,
      });
    }
    return { referral: row, current: locked };
  });
  await closeBell(customerId, 'confirmed');

  // Post-commit, the existing steps. Each is idempotent and re-checks its own
  // guards under a row lock, so a failure here leaves a pending referral the
  // queue's Convert button can finish. deferredOnly converted in the
  // transaction; its credit step below can find only a plan visit that
  // completed while the confirm ran (that visit's own credit found no referral
  // yet), so the visit's credit is not lost.
  // `step2`: GATE_REFERRAL_STEP2 is on, so the amounts vary and the Queue words them from `credited`.
  const result = { referralId: referral.id, converted: deferredOnly, creditsNow: false, credited: null, error: null, ...(isEnabled('referralStep2') ? { step2: true } : {}) };
  if (!deferredOnly) {
    try {
      const conversion = await engine.convertReferral(referral.id, {
        customerId,
        tier: current.referee.waveguard_tier,
        monthlyValue: Number(current.referee.monthly_rate) || null,
      });
      result.converted = !conversion.alreadyConverted;
    } catch (err) {
      logger.warn(`[referral-inbound] convert failed for referral ${referral.id}: ${err.code || err.message}`);
      result.error = 'convert_failed';
      return result;
    }
  }

  const firstVisit = await performedRecurringVisits(db)
    .where('ss.customer_id', customerId)
    .orderBy('ss.scheduled_date', 'asc')
    .orderBy('ss.id', 'asc')
    .first('ss.id');
  result.creditsNow = Boolean(firstVisit);
  // GATE_REFERRAL_STEP2 defers every conversion to the first paid service (referral-engine convertReferral).
  if (firstVisit && (settings.require_service_completion || isEnabled('referralStep2'))) {
    try {
      const credit = await engine.creditReferralOnFirstService({ customerId, serviceId: firstVisit.id });
      result.credited = credit
        ? { referrerDollars: credit.referrerDollars, refereeDollars: credit.refereeDollars, ...(credit.referrerReason ? { referrerReason: credit.referrerReason } : {}) }
        : null;
    } catch (err) {
      logger.warn(`[referral-inbound] credit failed for referral ${referral.id}: ${err.code || err.message}`);
      result.error = 'credit_failed';
    }
  }
  logger.info(`[referral-inbound] referral ${referral.id} confirmed (${current.evidence.source}); converted=${result.converted} credited=${Boolean(result.credited)}`);
  return result;
}

// The office says this customer was not referred (or the referrer cannot be
// found). The customer leaves the list for good.
async function dismissInboundReferral({ customerId, reviewedBy = null }) {
  const result = await db.transaction(async (trx) => {
    const referee = await trx('customers').where({ id: customerId }).whereNull('deleted_at').forUpdate().first('id');
    if (!referee) throw inboundError(404, 'NOT_FOUND', 'Customer not found');
    if (await trx('referral_inbound_reviews').where({ customer_id: customerId }).first('id')) {
      throw inboundError(409, 'ALREADY_REVIEWED', 'This customer was already confirmed or dismissed');
    }
    await trx('referral_inbound_reviews').insert({ customer_id: customerId, outcome: 'dismissed', reviewed_by: reviewedBy });
    return { customerId, dismissed: true };
  });
  await closeBell(customerId, 'dismissed');
  return result;
}

module.exports = {
  CODE_RE,
  ON_PLAN_SQL,
  customerForCode,
  sameHousehold,
  previewTerms,
  listInboundReferrals,
  sureReferrerOf,
  confirmInboundReferral,
  dismissInboundReferral,
};
