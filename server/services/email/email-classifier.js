const db = require('../../models/db');
const logger = require('../logger');
const MODELS = require('../../config/models');
const { dispatchWithFallback } = require('../llm/call');

// Mirrors the category vocabulary in the classification prompt below. Used
// to sanitize LOG lines: category/confidence are model output and must never
// be echoed off-vocabulary (PII could ride in either field).
const EMAIL_CATEGORIES = [
  'lead_inquiry', 'customer_request', 'complaint', 'vendor_invoice',
  'vendor_communication', 'scheduling', 'review_notification', 'regulatory',
  'marketing_newsletter', 'internal', 'spam', 'other',
];

function parseClaudeJson(text) {
  try {
    const cleaned = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    return JSON.parse(cleaned);
  } catch {
    // No raw excerpt: the model output is derived from a customer email and
    // can carry their name/address/contact details (AGENTS.md PII-in-logs).
    logger.warn(`[email-classifier] Failed to parse Claude JSON (${String(text || '').length} chars)`);
    return null;
  }
}

/**
 * Pure classification: vendor-context lookup + Claude call + parse. NO DB
 * writes, NO auto-actions — safe to call on a fixture email that has no
 * `emails` row (the weekly incident-regression eval replays historical
 * incident emails through this). Returns the parsed classification, null on
 * unparseable model output, and THROWS on API errors so callers can tell
 * "model unavailable" apart from "model answered garbage".
 */
async function classifyEmailContent(email) {
  // Get known vendor domains for context (sorted deterministically so the cached system prompt never churns)
  const vendors = await db('vendor_email_domains').select('domain', 'vendor_name');
  const sortedVendors = [...(vendors || [])].sort((a, b) => (
    String(a.domain || '').localeCompare(String(b.domain || ''))
    || String(a.vendor_name || '').localeCompare(String(b.vendor_name || ''))
  ));
  const vendorList = sortedVendors.map((v) => `${v.domain} (${v.vendor_name})`).join(', ');
  const senderDomain = email.from_address?.split('@')[1] || '';

  const bodyPreview = (email.body_text || email.snippet || '').substring(0, 2000);

  const response = await dispatchWithFallback(MODELS.TEXT_POLICIES.emailClassify, {
    laneId: 'email_classify',
    maxTokens: 512,
    jsonMode: true,
    // Prod email_classify arrival spacing (Nov 27–Dec 2, n=1,016): 981 calls within 1h
    // vs 829 within 5m (~88% net static-prefix cost cut vs uncached; owner approved 2026-12-02).
    cacheTtl: '1h',
    system: `You are an email classifier for Waves Pest Control, a family-owned pest control and lawn care company in Southwest Florida.

Classify this email into exactly ONE category and extract relevant entities.

KNOWN VENDOR DOMAINS: ${vendorList || 'none configured'}

Categories:
- lead_inquiry: Someone asking about pest control, lawn care, mosquito, termite, or other services. They want a quote, estimate, or to schedule service. Includes local homeowner service-request alerts (such as Nextdoor alerts that a neighbor needs a pest control pro).
- customer_request: An existing customer asking about their account, scheduling, billing, rescheduling, or service questions.
- complaint: A customer expressing dissatisfaction, frustration, or reporting a problem with service (including a missed appointment or no-show — even when replying to an appointment confirmation).
- vendor_invoice: An invoice, statement, receipt, or billing document for money Waves owes or paid to a known vendor/supplier (never incoming payouts or deposits).
- vendor_communication: Non-invoice email from a vendor or payment processor (sales rep correspondence, product updates, order confirmations, Stripe payout/settlement notices). Promotional tips or optimization newsletters from ad platforms (e.g., Google Ads tips) belong in marketing_newsletter.
- scheduling: Email specifically about appointment scheduling, confirmations, or calendar-related.
- review_notification: Google review alert, Yelp notification, or any review platform email.
- regulatory: FDACS, EPA, DEP, or any government/regulatory body communication.
- marketing_newsletter: Marketing emails, newsletters, promotional offers, or optimization tips FROM other companies/platforms (not customer inquiries about our services).
- internal: Email from team members, internal communications.
- spam: Clearly unsolicited cold commercial pitches, phishing, irrelevant solicitations, SEO/web-design/app-dev agency pitches, link-building/guest-post-buying pitches, cold business-loan offers, or "business opportunity" spam. NEVER classify replies to threads Waves started, account/directory verifications or live-listing confirmations, press/magazine interview follow-ups, or grant notices as spam.
- other: Automated developer/system notifications (e.g., GitHub PR/CI/bot alerts), account setups, login/verification codes or links, password emails, business directory claim/approval/live-listing/profile-update confirmations, press/magazine interview follow-ups, grant notices, or anything that doesn't fit any category above.

Respond ONLY in JSON, no markdown:
{
  "category": "one of the categories above",
  "confidence": 0.0-1.0,
  "is_urgent": true/false,
  "summary": "one sentence summary of what this email is about",
  "extracted": {
    "person_name": "if identifiable",
    "phone": "if mentioned",
    "email": "sender email",
    "address": "if a property address is mentioned",
    "service_interest": "pest control, lawn care, mosquito, termite, etc. if relevant",
    "invoice_number": "if this is an invoice",
    "invoice_amount": "dollar amount if this is an invoice",
    "invoice_date": "date if this is an invoice, as YYYY-MM-DD",
    "payment_status": "if this is an invoice or receipt: paid (money went OUT of the business: this email confirms the business was charged or paid a vendor), received (money came IN: a payout, refund or customer payment), failed (a payment failed or was declined), due (a bill or renewal not yet paid), or none",
    "urgency_reason": "why this is urgent, if applicable"
  }
}`,
    text: `FROM: ${email.from_name || ''} <${email.from_address}>
SUBJECT: ${email.subject || '(no subject)'}
SENDER DOMAIN: ${senderDomain}
BODY (first 2000 chars):
${bodyPreview}`,
  });
  if (!response.ok) throw new Error(`classification providers unavailable: ${response.reason}`);
  const result = response.json || parseClaudeJson(response.text);
  if (!result) {
    logger.warn(`[email-classifier] Unparseable response for email ${email.id}`);
    return null;
  }
  return result;
}

const REGULATORY_SKIP_PENDING_ACTIONS = new Set([
  'regulatory_alerted',
  'regulatory_alert_suppressed',
  'regulatory_alert_stale_skipped',
]);

function shouldStageRegulatoryPending(validated, email, emailActions) {
  if (validated.category !== 'regulatory') return false;
  if (emailActions.isStaleRegulatoryEmail(email)) return false;
  const action = email.auto_action || '';
  if (action === 'regulatory_digest_only') return validated.is_urgent === true;
  return !/^spam_/.test(action) && !REGULATORY_SKIP_PENDING_ACTIONS.has(action);
}

function mergePreservedDigestMeta(rawExtracted, validated) {
  let prev = null;
  if (rawExtracted && typeof rawExtracted === 'object') {
    prev = rawExtracted;
  } else if (typeof rawExtracted === 'string' && rawExtracted.trim()) {
    try { prev = JSON.parse(rawExtracted); } catch { prev = null; }
  }
  if (!prev || typeof prev !== 'object') return validated;
  return {
    ...validated,
    ...(prev.regulatory_digest_routed_at ? { regulatory_digest_routed_at: prev.regulatory_digest_routed_at } : {}),
    ...(prev.regulatory_digest_reason ? { regulatory_digest_reason: prev.regulatory_digest_reason } : {}),
  };
}

async function classifyEmail(email) {
  try {
    const result = await classifyEmailContent(email);
    if (!result) return null;

    // Validate model output BEFORE persisting or running auto-actions so an
    // off-vocabulary category or malformed confidence (including booleans like
    // true where Number(true)===1) never lands in DB or drives auto-actions.
    const validCategory = typeof result.category === 'string' && EMAIL_CATEGORIES.includes(result.category);
    const validConfidence = typeof result.confidence === 'number'
      && Number.isFinite(result.confidence)
      && result.confidence >= 0
      && result.confidence <= 1;
    if (!validCategory || !validConfidence) {
      logger.warn(`[email-classifier] ${email.id}: rejected ${validCategory ? result.category : 'invalid_category'} (${validConfidence ? result.confidence : 'invalid_confidence'})`);
      return null;
    }
    const validated = {
      ...result,
      category: result.category,
      confidence: result.confidence,
    };

    // Update email record. For fresh regulatory mail, durably stage
    // auto_action='regulatory_alert_pending' in the same write so a transient
    // notification failure (or crash before executeAutoAction runs) is picked
    // up by syncEmails's sweepPendingRegulatoryAlerts instead of losing the alert.
    const emailActions = require('./email-actions');
    const stageRegulatoryPending = shouldStageRegulatoryPending(validated, email, emailActions);
    const storedExtracted = JSON.stringify(mergePreservedDigestMeta(email.extracted_data, validated));
    await db('emails').where({ id: email.id }).update({
      classification: validated.category,
      classification_confidence: validated.confidence,
      extracted_data: storedExtracted,
      ...(stageRegulatoryPending ? { auto_action: 'regulatory_alert_pending' } : {}),
      updated_at: new Date(),
    });

    // Execute auto-actions
    const actionEmail = {
      ...email,
      extracted_data: storedExtracted,
      ...(stageRegulatoryPending ? { auto_action: 'regulatory_alert_pending' } : {}),
    };
    await emailActions.executeAutoAction(actionEmail, validated);

    logger.info(`[email-classifier] ${email.id}: ${validated.category} (${validated.confidence})`);
    return validated;
  } catch (err) {
    logger.error(`[email-classifier] Failed for ${email.id}: ${err.message}`);
    return null;
  }
}

module.exports = { classifyEmail, classifyEmailContent, parseClaudeJson, EMAIL_CATEGORIES };
