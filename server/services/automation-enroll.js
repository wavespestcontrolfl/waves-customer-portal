/**
 * Shared event → Automations-tab sequence enrollment helper.
 *
 * Used by the non-booking event wirings (google review thank-you, autopay
 * failure, renewal window, referral invite). Applies the bed-bug-lane
 * guards (#2635/#2638) that make an enrollment safe to fire from an event:
 *
 *   • sendability FIRST — template enabled AND the FIRST enabled step has
 *     real content (the runner starts at step 0 and skips empty bodies, so
 *     an enrolled-but-empty sequence would silently send nothing);
 *   • dedupe — 'ever': delivered-or-deliverable rows suppress (active /
 *     completed / cancelled / failed-that-sent), a failed row that never
 *     sent anything may retry; or a numeric day window: any enrollment row
 *     within N days suppresses (recurring events like renewals and repeat
 *     autopay failures re-enroll next cycle via enrollCustomer's
 *     reactivation);
 *   • primary customer email — these are account-level emails (billing,
 *     reviews, referrals), unlike prep's service-contact routing.
 *
 * No advisory lock: every current caller is a single-flight cron or a
 * serialized request path, and enrollCustomer's active-enrollment no-op
 * covers the residual overlap. Never throws — callers fire from crons and
 * webhooks that must not break on an enrollment hiccup.
 */

const db = require('../models/db');
const logger = require('./logger');
const { WAVES_LOCATIONS } = require('../config/locations');

// Template enabled + first enabled step has content. Mirrors the
// appointment tagger's isTreatmentSequenceSendable. Fails CLOSED.
async function isSequenceSendable(templateKey) {
  try {
    const template = await db('automation_templates').where({ key: templateKey }).first();
    if (!template || !template.enabled) return false;
    const firstStep = await db('automation_steps')
      .where({ template_key: templateKey, enabled: true })
      .orderBy('step_order', 'asc')
      .first();
    return !!(firstStep && (String(firstStep.html_body || '').trim() || String(firstStep.text_body || '').trim()));
  } catch (err) {
    logger.warn(`[automation-enroll] sendable-check failed for ${templateKey}: ${err.message}`);
    return false;
  }
}

async function enrollSequenceFromEvent({
  templateKey,
  customerId,
  dedupe = 'ever',
  // Extra template keys whose prior enrollments ALSO suppress this one —
  // for sibling sequences that must fire at most once as a family (the four
  // per-location review thank-yous: a customer who reviewed two GBP listings
  // still gets one thank-you).
  dedupeAcross = null,
  // 'primary' (customers.email) or 'billing' (notification_prefs.billing_email
  // via getBillingContact, falling back to primary) — payment sequences must
  // reach the same billing contact the transactional emails they replace did.
  recipient = 'primary',
  // When true, an active email suppression matching the template's stream
  // returns { reason: 'suppressed' } instead of enrolling — for callers that
  // REPLACE a transactional email and must fall back to it rather than let the
  // runner cancel the enrollment silently (dunning must always deliver).
  checkSuppression = false,
  // When false, a prior failed-never-sent enrollment returns
  // { reason: 'failed_prior' } instead of re-enrolling — for callers with a
  // transactional fallback: the sequence already proved undeliverable for
  // this customer, so reactivating it and counting 'enrolled' as coverage
  // would suppress the fallback while delivery stays broken. Callers WITHOUT
  // a fallback (review thank-you) keep the default retry-by-reactivation.
  retryFailedUnsent = true,
  // Passed to enrollCustomer as is (the review thank-you's town).
  context,
  source = 'event',
} = {}) {
  try {
    if (!templateKey || !customerId) return { enrolled: false, reason: 'bad_args' };

    if (!(await isSequenceSendable(templateKey))) return { enrolled: false, reason: 'not_sendable' };

    const dedupeKeys = [...new Set([templateKey, ...(dedupeAcross || [])])];
    const priorQuery = db('automation_enrollments')
      .whereIn('template_key', dedupeKeys)
      .where({ customer_id: customerId })
      // BOTH modes: only rows that DELIVERED something (last_sent_at set) or
      // still will (status='active') count as coverage. Enumerated the other
      // way this kept leaking: failed-unsent (SendGrid rejected before any
      // email left) and cancelled-unsent (suppression recorded between the
      // precheck and the runner tick) both mean the customer got nothing, and
      // the billing sites treat 'deduped' as email coverage.
      .where(function priorDeliveredOrActive() {
        this.where('status', 'active').orWhereNotNull('last_sent_at');
      });
    if (dedupe !== 'ever') {
      priorQuery.where('enrolled_at', '>', new Date(Date.now() - Number(dedupe) * 24 * 3600 * 1000));
    }
    if (await priorQuery.first('id')) return { enrolled: false, reason: 'deduped' };

    if (!retryFailedUnsent) {
      // Deliberately UNWINDOWED: a failed-never-sent row proves the sequence
      // undeliverable for this customer until something actually sends, no
      // matter how old — reactivating it later and counting 'enrolled' as
      // coverage would silence the transactional fallback again.
      const failedQuery = db('automation_enrollments')
        .whereIn('template_key', dedupeKeys)
        .where({ customer_id: customerId, status: 'failed' })
        .whereNull('last_sent_at');
      if (await failedQuery.first('id')) return { enrolled: false, reason: 'failed_prior' };
    }

    const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first();
    if (!customer) return { enrolled: false, reason: 'no_customer' };

    let email = String(customer.email || '').trim();
    let firstName = customer.first_name || null;
    let lastName = customer.last_name || null;
    if (recipient === 'billing') {
      try {
        const { getInvoiceEmailRecipients } = require('./customer-contact');
        const prefs = await db('notification_prefs').where({ customer_id: customerId }).first().catch(() => null);
        const [billing] = getInvoiceEmailRecipients(customer, prefs || {});
        if (billing?.email) {
          email = String(billing.email).trim();
          const parts = String(billing.name || '').trim().split(/\s+/).filter(Boolean);
          if (parts.length) {
            firstName = parts[0];
            lastName = parts.slice(1).join(' ') || null;
          }
        }
      } catch (err) {
        logger.warn(`[automation-enroll] billing-recipient resolve failed for customer ${customerId}: ${err.message} — using primary email`);
      }
    }
    if (!email || !email.includes('@')) return { enrolled: false, reason: 'no_email' };

    const AutomationRunner = require('./automation-runner');

    if (checkSuppression) {
      try {
        const template = await db('automation_templates').where({ key: templateKey }).first();
        const suppression = await AutomationRunner.activeAutomationSuppressionFor(template, email);
        if (suppression) return { enrolled: false, reason: 'suppressed' };
      } catch (err) {
        // Fail toward 'suppressed' so the caller's transactional fallback
        // (which has its own delivery rules) carries the message.
        logger.warn(`[automation-enroll] suppression check failed for ${templateKey}/${customerId}: ${err.message}`);
        return { enrolled: false, reason: 'suppressed' };
      }
    }

    const result = await AutomationRunner.enrollCustomer({
      templateKey,
      customer: {
        id: customer.id,
        email,
        first_name: firstName,
        last_name: lastName,
      },
      context,
    });
    if (result?.enrolled) {
      logger.info(`[automation-enroll] ${source}: enrolled customer ${customerId} in ${templateKey}`);
      return { enrolled: true, reason: 'enrolled' };
    }
    return { enrolled: false, reason: result?.reason || 'not_enrolled' };
  } catch (err) {
    logger.error(`[automation-enroll] ${source}: ${templateKey} enroll failed for customer ${customerId}: ${err.message}`);
    // The original error rides along so a caller can classify it (the GBP
    // sync's breaker needs the SQLSTATE / KnexTimeoutError, not the marker).
    return { enrolled: false, reason: 'error', error: err };
  }
}

// ── Review thank-you ─────────────────────────────────────────────
// One shared entry point for EVERY path that attributes a Google review to a
// customer — the hourly GBP feed sync, the Places fallback sync, and the
// office's manual match flow (review-incentives). Gate + 4-5-star bar +
// location mapping live here so no attribution path can drift.

// One sequence for every location; the email names the location's town (owner
// 2026-12-26). The four per-town sequences it replaced still count as a
// thank-you already sent.
const REVIEW_THANKYOU_KEY = 'review_thank_you';
const FORMER_REVIEW_THANKYOU_KEYS = Object.freeze([
  'review_thank_you_lwr', 'review_thank_you_parrish', 'review_thank_you_sarasota', 'review_thank_you_venice',
]);

// "We saw your Google review" reads wrong weeks later: a review matched to its
// customer long after it posted (a late name match, a manual match from the
// Reviews queue, a backlog cleanup) gets no thank-you (owner 2026-10-31).
const REVIEW_THANKYOU_MAX_AGE_DAYS = 14;

async function enrollReviewThankYou({ customerId, locationId, starRating, reviewCreatedAt, source = 'google_review' } = {}) {
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('reviewThankYouEnroll')) return { enrolled: false, reason: 'gate_off' };
  const location = WAVES_LOCATIONS.find((l) => l.id === locationId);
  if (!location) return { enrolled: false, reason: 'no_template' };
  // 4-5 stars only: an automated "thank you for your review" on a 1-3 star
  // review reads as tone-deaf.
  if (Number(starRating || 0) < 4) return { enrolled: false, reason: 'low_rating' };
  // No review date, no thank-you: the age rule cannot be checked.
  const postedAt = reviewCreatedAt ? new Date(reviewCreatedAt).getTime() : NaN;
  if (!Number.isFinite(postedAt)) return { enrolled: false, reason: 'review_date_unknown' };
  if (Date.now() - postedAt > REVIEW_THANKYOU_MAX_AGE_DAYS * 24 * 60 * 60 * 1000) {
    return { enrolled: false, reason: 'review_too_old' };
  }
  return enrollSequenceFromEvent({
    templateKey: REVIEW_THANKYOU_KEY,
    customerId,
    dedupe: 'ever',
    // One thank-you per customer across ALL locations.
    dedupeAcross: FORMER_REVIEW_THANKYOU_KEYS,
    context: { town: location.name },
    source,
  });
}

module.exports = {
  enrollSequenceFromEvent,
  isSequenceSendable,
  enrollReviewThankYou,
  REVIEW_THANKYOU_KEY,
};
