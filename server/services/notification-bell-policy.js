/**
 * Admin bell policy — GATE_ADMIN_BELL_POLICY (default OFF, byte-identical
 * behavior when off).
 *
 * When ON, the shared admin bell rings ONLY for the lanes the owner actually
 * acts on: a customer reaching out on any channel (new lead, text, email,
 * voicemail, missed call, reschedule note), accepted estimates (site-tagged
 * bell:true) and failed customer payments (owner ruling 2026-09-11).
 * Everything else is silenced at the NotificationService.create chokepoint
 * (no row inserted), with a per-category owner override so any silenced
 * category can be re-enabled from Settings → Notifications.
 *
 * Decision order (first match wins):
 *   1. Explicit site-level tag: options.bell === true / false
 *   1b. A declared customer contact or promise
 *      (`declared.contact` / `declared.promise`) rings
 *   2. triggerKey allowlist (registry-routed events that must ring, and
 *      bill_payment_error)
 *   3. triggerKey denylist — beats the category allowlist (payment FYIs and
 *      the alert firehose share categories with events that must ring)
 *   4. Owner category override: notification_preferences rows with
 *      trigger_key = 'category:<category>' (any active admin's row counts —
 *      the bell is global, matching bellWritten semantics; true wins over
 *      false when admins disagree, same as the per-trigger bell loop)
 *   5. category allowlist (covers the 79 direct notifyAdmin call sites)
 *   6. default: denied
 */
const db = require('../models/db');
const logger = require('./logger');
const { isEnabled } = require('../config/feature-gates');

const TRIGGER_BELL_ALLOWLIST = new Set([
  // The quiet list (admin-alert-levels.js LIST_TRIGGERS): written already read, pushed only to who picks Ring.
  'new_job_application',
  'completion_sms_failed',
  'service_report_delivery_failed',
  'service_report_pdf_failed',
  'service_report_token_mint_failed',
  'job_interview_booked',
  'job_applicant_reply',
  'credential_expiring_soon',
  'newsletter_autopilot_draft',
  'newsletter_proof_blocked',
  // Owner ruling 2026-08-28: bell, push banner and app badge are for
  // CUSTOMER COMMUNICATION only — a customer reaching us by any channel.
  // Everything else (money failures, billing proposals, applications,
  // internal/system) is silent by default and owner-overridable.
  'new_lead',                       // a prospect reaching out (form, call, chat, calculator)
  'sms_reply',                      // a customer texted
  'customer_email_received',        // a customer emailed
  'estimate_accepted',              // a customer accepted an estimate online (owner 2026-12-24: it rings)
  'one_tap_purchase_completed',     // a customer bought from their account in one tap (owner 2026-12-24: it rings)
  'estimate_email_accepted',        // a customer accepted an open estimate by email (replaces customer_email_received)
  'customer_voicemail_callback',    // a customer left a voicemail
  'customer_missed_call',           // a customer called, nobody answered, no voicemail
  'relay_unbooked_call',            // a caller spoke with Sandy and the call ended with nothing booked or captured
  // Sweep #7303 B1: the two pages Sandy owes the owner. They rode the
  // denylisted internal_admin_alert redirect, which silenced them.
  'relay_hot_lead',                 // a caller told Sandy about an emergency; the page she promises the caller
  'relay_reservice_filed',          // a customer asked Sandy for a re-service; the ticket's phone page
  'portal_ask',                     // a customer asked inside the app (chat hand-off, service request, estimate request); the phone page, pushOnly
  // Owner 2026-11-03, "ok add", choice C: "At 8 AM, one banner tells you how many items wait for you, and it opens your
  // alert list". The morning summary is the one non-customer phone banner the owner asked for. It is pushOnly, so it
  // never writes a bell row, but the policy still gates the push once per event.
  'waiting_summary',
  // Owner 2026-11-04, "banner": the owner's evening open-visit nudge arrives as a phone banner instead of a text. pushOnly
  // like the morning banner, so no bell row, but the policy still gates the push once per event.
  'open_visits_nudge',
  // Owner 2026-11-19 (plan page "Lead to Customer Plan", phase 1): the 9 AM "Call today" estimate banner, pushOnly like the
  // morning summary: no bell row, the policy still gates the push once per event.
  'estimate_call_today',
  'appointment_reschedule_intent',  // a customer texted a reschedule / away note
  'reservice_self_booked',          // a customer booked a free re-service and described the problem (owner 2026-10-05)
  // Owner ruling 2026-09-11: a declined card / returned ACH is the one money
  // failure that must ring regardless of the payment category override —
  // before this it reached the owner only via the billing follow-up
  // proposal days later (7 rang before 08-08, 0 after). Still 'payment'
  // category, so payment_succeeded stays denylisted and every other payment
  // bell stays behind the category toggle.
  'payment_failed',
  // Owner ruling 2026-11-27: Twilio SMS/voice send failures must ring by
  // default even while the generic 'system' category stays silent by default.
  // Per-user bell/push/sound preferences on twilio_failure still apply.
  'twilio_failure',
  // Owner ruling 2026-12-01 ("build all", Control Tower) + updated 2026-12-15
  // ("ok go", Noise Factory Shutdown): immediate regulatory/tax email alerts
  // keep ringing by default (ownerOnly: true). Business card spend alerts and
  // daily card summaries (card_spend_alert, card_spend_daily_digest) follow
  // the default-off 'billing' category (all swipes stay in Accounting; owner
  // can re-enable on the notification settings page).
  'regulatory_email_alert',
  // Owner 2026-12-24 (alert audit): a paid deposit that was not credited waits for a person to reconcile it.
  'estimate_deposit_reconcile_needed',
]);

// Owner 2026-10-29, "small" E1: a customer's invoice payment that failed at checkout,
// bank or card, rings beside payment_failed under the same 09-11 ruling.
const GATED_TRIGGER_BELL_ALLOWLIST = new Set(['bill_payment_error']);


const TRIGGER_BELL_DENYLIST = new Set([
  'payment_succeeded',
  'payment_refunded',
  'dashboard_alert',
  'internal_admin_alert',
  // Owner ruling 2026-09-11: the repeat-caller lane is retired from the
  // bell. Denylisted (not merely dropped from the allowlist) because the
  // trigger carries the allowlisted missed_call category — the category
  // would ring it anyway, and the underlying missed calls already ring
  // one bell each via customer_missed_call.
  'repeat_caller',
]);


const CATEGORY_BELL_ALLOWLIST = new Set([
  'new_lead',
  'inbound_sms',
  'inbound_email',
  'voicemail_callback',
  'missed_call',
  'review_praise_card',
]);


// Fixed list of silenced-by-default categories the owner may re-enable via
// the 'category:<cat>' pseudo-keys in notification_preferences. Also the
// list the groups on the settings page cover (alert-settings-catalog.js). Longest entry ('category:social_compliance_rejected',
// 35 chars) fits trigger_key varchar(50).
// INVARIANT: every admin category the portal emits that is NOT on
// CATEGORY_BELL_ALLOWLIST must appear here — a suppressible category the
// owner cannot re-enable is a dead letterbox. When adding a new admin
// notification category, add it to one of the two lists and
// to a group in alert-settings-catalog.js (alert-settings-catalog.test.js).
// Overridable categories that ring by DEFAULT (no saved override): direct
// customer communication the owner can still silence. The settings page
// reports these as enabled when no row exists, so a round-trip save never
// silently creates an "off" override (GH codex r3 P1 on #3706).
// customer_landline_from_call (PR #4341): a call-created customer's on-
// file number resolved as a landline — actionable ops data-quality work,
// not a customer reaching out on a channel, so it belongs here rather than
// the TRIGGER_BELL_ALLOWLIST (owner-ruling-scoped to customer comms) —
// same reasoning as estimate_change_request.
// visit_prep_photos (customer-visit-photos scope doc §9 decision 2, PR 3b):
// one quiet office feed item per NEW visit-prep submission. Same treatment
// as the two above — rings/admits by default (there is nothing else that
// would ever surface it) while staying owner-silenceable, never the
// TRIGGER_BELL_ALLOWLIST (that list is scoped to a customer reaching out on
// a communication channel, and this notifyAdmin call is direct, outside the
// trigger registry, so it never pushes).
// typed_decisions: the daily AI-test list from the dark typed-decisions shadow
// lane (GATE_TYPED_DECISIONS). Since owner 2026-11-02 it is an FYI that
// admin-alert-routing.js sends to Claude's queue, which this policy never
// decides; it stays listed so the owner can still silence it if routing
// ever stops sending it there.
// llm_cost: the daily "check AI spend" item (services/llm-cost.js), raised only
// when a lane's estimated spend spikes. The dark GATE_LLM_COST_TRACKING is the
// switch; once it is on, the item must reach the owner, who can still silence
// the category here.
// review_low_rating: a new 1-4 star Google review (services/review-low-rating-alert.js,
// owner CW-D4 2026-10-02). Same treatment.
// truck_kit: one bell per truck when a technician's truck check finds a tool
// missing or damaged (services/truck-kit.js), and one when a vehicle's check
// engine light comes on (services/check-engine-alert.js, owner 2026-12-26).
// Both must reach the office, who can still silence them.
// payroll: a Mercury paycheck that failed, was rejected, was returned or is stuck (services/payroll-mercury-alerts.js,
// owner plan A 2026-10-30). The dark GATE_PAYROLL_MERCURY_STATUS is the switch; once on, the item must reach the owner,
// who can still silence the category here.
// access_codes: the one standing row for the access codes waiting on
// Schedule → Gates (services/access-code-found-bell.js, owner ruling
// 2026-10-24). Same treatment.
// estimate_stuck: a customer stuck booking from an estimate, back on an expired one, or still deciding with a reason
// (services/estimate-stuck-alert.js,
// owner 2026-11-05 "1, 2 and 3"). No gate: it must reach the office, who can still silence the category here.
// truck_photo_check (owner 2026-11-27, Scorecard PR 4, services/tech-truck-photo-check.js):
// rings only on a reused payday truck photo or a technician "I disagree" appeal. Dark
// behind GATE_TECH_TRUCK_PHOTO_CHECK; once on, it must reach the owner, who can still
// silence the category here.
// schedule_conflict (owner ruling 2026-11-27): dispatch slot clashes and
// recurring scheduling conflicts ring by default while staying owner-silenceable
// on the notification settings page.
// email_digest, email_rescue_review (owner 2026-12-23): the only word on mail the spam agent held or blocked, and on a
// known sender left in Gmail's Spam folder.
// dispute (owner 2026-12-24): a chargeback carries an evidence deadline and rang nothing under the policy.
const DEFAULT_ON_CATEGORIES = new Set(['email_digest', 'email_rescue_review', 'estimate_change_request', 'customer_landline_from_call', 'visit_prep_photos', 'typed_decisions', 'llm_cost', 'review_low_rating', 'truck_kit', 'access_codes', 'payroll', 'estimate_stuck', 'schedule_conflict', 'truck_photo_check', 'dispute']);

const OVERRIDABLE_CATEGORIES = [
  // Owner ruling 2026-08-28: customer communication only. These no longer
  // ring by default (accepted estimates still ring via their explicit
  // bell:true site tag — a customer accepting is a customer acting).
  'payment',
  'billing',
  'dispute',
  // Applicants are not customers: own category (was new_lead) so the owner
  // can re-enable it without re-enabling job-application bells for staff
  // via the customer new_lead lane (hook P1).
  'job_application',
  'estimate_converted',
  'estimate_measurement_review',
  'estimate_hot_view',
  'estimate_change_request',
  'estimate_stuck',
  'customer_landline_from_call',
  'visit_prep_photos',
  'alert',
  'system',
  'service',
  'lead',
  'estimate',
  'agents',
  'newsletter',
  'content',
  'knowledge',
  'review',
  'credential',
  'stale_visit_sweep',
  'wdo_report_attention',
  'schedule',
  'schedule_conflict',
  'email_digest',
  'token_alert',
  'tax',
  'payout',
  'call_pipeline_drift',
  'social_compliance_rejected',
  'customer',
  'eval_regression',
  'service-prefs',
  'email_alert',
  'email_rescue',
  'email_rescue_review',
  'typed_decisions',
  'llm_cost',
  'review_low_rating',
  'truck_kit',
  'truck_photo_check',
  'access_codes',
  'payroll',
  'inventory',
];
const OVERRIDABLE_CATEGORY_SET = new Set(OVERRIDABLE_CATEGORIES);

function isBellPolicyEnabled() {
  return isEnabled('adminBellPolicy');
}

// ~60s cache so the policy check doesn't add a query per notification.
// On query failure the STALE map (or an empty one) is used — the static
// lists still apply, notifications never break on a flaky prefs read.
const OVERRIDE_CACHE_MS = 60 * 1000;
let overrideCache = { at: 0, map: null };

async function loadCategoryOverrides() {
  const now = Date.now();
  if (overrideCache.map && (now - overrideCache.at) < OVERRIDE_CACHE_MS) {
    return overrideCache.map;
  }
  try {
    const rows = await db('notification_preferences')
      .join('technicians', 'technicians.id', 'notification_preferences.admin_user_id')
      .where('technicians.active', true)
      // Category overrides are OWNER controls on the shared bell — only
      // admin-role rows count. A field tech's row (whether written before
      // the PUT-side role gate existed, or via any other path) must never
      // re-open a silenced category globally.
      .where('technicians.role', 'admin')
      .where('notification_preferences.trigger_key', 'like', 'category:%')
      .select('notification_preferences.trigger_key', 'notification_preferences.bell_enabled', 'notification_preferences.level');
    const map = new Map();
    for (const row of rows) {
      // A picked Off hides the group from that person alone (alert-choice-scope.js); the row is still written.
      if (row.level === 'off') continue;
      const cat = String(row.trigger_key).slice('category:'.length);
      // true wins over false across admins (bell is global — one admin
      // opting a category back in rings the shared bell).
      if (row.bell_enabled === true) map.set(cat, true);
      else if (!map.has(cat)) map.set(cat, false);
    }
    overrideCache = { at: now, map };
    return map;
  } catch (err) {
    logger.warn(`[bell-policy] category override query failed: ${err.message}`);
    return overrideCache.map || new Map();
  }
}

// Called by the preferences PUT so a toggle applies immediately instead of
// up to 60s later.
function clearOverrideCache() {
  overrideCache = { at: 0, map: null };
}

/**
 * Should this admin-recipient notification be inserted into the bell?
 * Only meaningful when isBellPolicyEnabled() — callers check the gate first.
 * Never throws.
 */
// Owner 2026-10-29, "small" E1: an alert declared as a customer contact or as a promise we owe a customer (a
// registry rule's `contact`/`promise`, or the same flag in a composed alert's metadata) rings, and so does a
// customer's failed invoice payment beside payment_failed. notification-triggers.js asks the same question, so the
// bell write and the phone push agree.
function ringsAsCustomerAlert({ triggerKey = null, declared = null } = {}) {
  return declared?.contact === true || declared?.promise === true || GATED_TRIGGER_BELL_ALLOWLIST.has(triggerKey);
}

// The answer that no one's group switch changes, or null.
function firmAnswer({ triggerKey, options = {}, declared = null }) {
  if (options.bell === true) return true;
  if (options.bell === false) return false;
  // Step 1b: a customer alert rings whatever the steps below say; a site's explicit `bell: false` above still wins.
  if (ringsAsCustomerAlert({ triggerKey, declared })) return true;
  if (triggerKey && TRIGGER_BELL_ALLOWLIST.has(triggerKey)) return true;
  if (triggerKey && TRIGGER_BELL_DENYLIST.has(triggerKey)) return false;
  return null;
}

function defaultAnswer({ category, options = {} }) {
  // bellDefault: the site says "ring unless the owner said otherwise" — it
  // sits BELOW the category override (unlike bell:true, which the override
  // cannot silence), so an overridable category can default on and still
  // honor a saved "off" (GH codex P2 on #3706).
  if (options.bellDefault === true) return true;
  if (category && DEFAULT_ON_CATEGORIES.has(category)) return true;
  return Boolean(category && CATEGORY_BELL_ALLOWLIST.has(category));
}

/** What this alert does while nobody has picked anything. */
const usuallyAllowed = (alert) => firmAnswer(alert) ?? defaultAnswer(alert);

async function bellAllowed(alert = {}) {
  const firm = firmAnswer(alert);
  if (firm !== null) return firm;
  // An alert type has its own switch on the settings page; the group switch covers the rows without one.
  if (alert.category && !alert.triggerKey) {
    const overrides = await loadCategoryOverrides();
    if (overrides.has(alert.category)) return overrides.get(alert.category) === true;
  }
  return defaultAnswer(alert);
}

module.exports = {
  isBellPolicyEnabled,
  bellAllowed,
  usuallyAllowed,
  ringsAsCustomerAlert,
  clearOverrideCache,
  OVERRIDABLE_CATEGORIES,
  OVERRIDABLE_CATEGORY_SET,
  DEFAULT_ON_CATEGORIES,
  _private: {
    TRIGGER_BELL_ALLOWLIST,
    GATED_TRIGGER_BELL_ALLOWLIST,
    TRIGGER_BELL_DENYLIST,
    CATEGORY_BELL_ALLOWLIST,
    loadCategoryOverrides,
  },
};
