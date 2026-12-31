/**
 * Messaging policy — types, enums, and per-(audience, purpose) policy profiles.
 *
 * Loaded by send-customer-message.js. Validators consume the resolved policy
 * to decide whether to allow a send, what to enforce, and what to log.
 *
 * Design note: this module is pure data + helpers — no DB access, no I/O.
 * Validator modules (validators/*.js) are where DB lookups happen.
 *
 * @typedef {'customer' | 'lead' | 'internal' | 'tech' | 'admin'} MessageAudience
 *
 * @typedef {'sms' | 'email' | 'portal_chat' | 'website_chat'} MessageChannel
 *
 * @typedef {(
 *   'conversational'      |   // inbound-reply / chat continuation
 *   'appointment'         |   // 24h reminder, en-route, reschedule
 *   'appointment_reminder_72h' |
 *   'appointment_reminder_24h' |
 *   'appointment_confirmation' | // booked/scheduled confirmation
 *   'appointment_cancellation' |
 *   'tech_en_route'      |
 *   'tech_arrived'       |
 *   'service_completion' |
 *   'lawn_watering_instruction' | // separate watering text after a lawn visit (GATE_LAWN_WATERING_SMS)
 *   'billing'             |   // overdue, statement, dunning
 *   'payment_receipt'     |   // paid receipt / payment confirmation
 *   'payment_failure'     |   // failed charge / retry / bank-verification action required
 *   'autopay'             |   // autopay pre-charge / card state notices
 *   'payment_link'        |   // tap-to-pay link
 *   'payer_payment_link'  |   // the pay link texted to a third-party Bill-To payer's AP phone (GATE_PAYER_INVOICE_SMS)
 *   'payer_visit_notice'  |   // a booked visit, told once to the third-party payer's AP phone (GATE_PAYER_VISIT_NOTICE)
 *   'card_request'        |   // secure-appointment card-on-file capture link
 *   'document_request'    |   // e-sign document request / reminder
 *   'estimate_followup'   |   // estimate sent / viewed / nudge
 *   'review_request'      |   // post-service review ask
 *   'referral'            |   // referral enrollment/reward/invite
 *   'retention'           |   // win-back, churn-save, check-in
 *   'marketing'           |   // promo, deal, seasonal pitch
 *   'internal_briefing'   |   // BI SMS to operator/owner
 *   'support_resolution'  |   // resolving an open complaint/ticket
 *   'application_received' |  // recruiting: submit confirmation (audience 'applicant')
 *   'interview_invite'     |  // recruiting: self-scheduling link
 *   'interview_confirmation' | // recruiting: booked/rebooked confirmation
 *   'offer_sent'              | // recruiting: job offer link (owner-pressed Send, GATE_JOB_OFFERS)
 *   'offer_reminder'          | // recruiting: the one reminder of an open job offer (GATE_JOB_OFFER_REMINDER)
 *   'applicant_reply'         // recruiting: owner-authored reply to an applicant
 * )} MessagePurpose
 *
 * @typedef {(
 *   'anonymous'                  |
 *   'phone_provided_unverified'  |
 *   'phone_matches_customer'     |
 *   'service_contact_authorized' |
 *   'authenticated_portal'       |
 *   'estimate_token_verified'    |
 *   'admin_operator'
 * )} IdentityTrustLevel
 *
 * @typedef {Object} ConsentBasis
 * @property {'opted_in' | 'transactional_allowed' | 'unknown' | 'opted_out'} status
 * @property {string} [source]      - e.g. 'lead_form_2026-04-29', 'admin_manual'
 * @property {string} [campaign]    - e.g. 'A2P_CAMPAIGN_SID_xxx'
 * @property {string} [capturedAt]  - ISO-8601
 *
 * @typedef {Object} SendCustomerMessageInput
 * @property {string}              to               - E.164 or any format normalize_recipient accepts
 * @property {string}              body             - message body (final, post-prompt)
 * @property {MessageChannel}      channel
 * @property {MessageAudience}     audience
 * @property {MessagePurpose}      purpose
 * @property {string}              [customerId]
 * @property {string}              [leadId]
 * @property {string}              [invoiceId]
 * @property {string}              [estimateId]
 * @property {string}              [appointmentId]
 * @property {string}              [entryPoint]
 * @property {IdentityTrustLevel}  [identityTrustLevel]
 * @property {ConsentBasis}        [consentBasis]
 * @property {Object}              [metadata]
 */

const MESSAGE_AUDIENCES = ['customer', 'lead', 'internal', 'tech', 'admin', 'applicant'];
const MESSAGE_CHANNELS = ['sms', 'email', 'portal_chat', 'website_chat'];
const MESSAGE_PURPOSES = [
  'conversational',
  'appointment',
  'appointment_reminder_72h',
  'appointment_reminder_24h',
  'appointment_confirmation',
  'appointment_cancellation',
  'tech_en_route',
  'tech_arrived',
  'service_completion',
  'lawn_watering_instruction',
  'post_visit_followup',
  'billing',
  'payment_receipt',
  'payment_failure',
  'autopay',
  'payment_link',
  'payer_payment_link',
  'payer_visit_notice',
  'card_request',
  'document_request',
  'estimate_followup',
  'booking_abandonment_followup',
  'missed_call_followup',
  'review_request',
  'referral',
  'retention',
  'marketing',
  'marketing_seasonal',
  'lead_promotional_followup',
  'internal_briefing',
  'support_resolution',
  // Recruiting comms (GATE_RECRUITING_COMMS), audience 'applicant' only.
  'application_received',
  'interview_invite',
  'interview_confirmation',
  // Job offer link (GATE_JOB_OFFERS), owner-pressed Send, audience 'applicant' only.
  'offer_sent',
  // The one reminder of an open job offer (GATE_JOB_OFFER_REMINDER), sent by the reminder pass, audience 'applicant' only.
  'offer_reminder',
  'applicant_reply',
];
const IDENTITY_TRUST_LEVELS = [
  'anonymous',
  'phone_provided_unverified',
  'phone_matches_customer',
  'service_contact_authorized',
  'authenticated_portal',
  'estimate_token_verified',
  'admin_operator',
];

const TRUST_RANK = {
  anonymous: 0,
  phone_provided_unverified: 1,
  phone_matches_customer: 2,
  service_contact_authorized: 2,
  estimate_token_verified: 2,
  authenticated_portal: 3,
  admin_operator: 3,
};

/**
 * Per-(audience, purpose) policy resolver. Centralizes which validators run
 * and what their thresholds are. Adding a new purpose? Add a row here.
 *
 * Field meanings:
 *   - allowEmoji              Controls emoji on non-SMS channels. SMS always
 *                             permits emoji, regardless of audience or purpose.
 *   - allowExactPrice         Legacy/no-op policy field retained for older
 *                             tests/config readers. Exact dollar amounts are
 *                             allowed in SMS; suppression/consent still gate.
 *   - maxSegments             Advisory SMS segment target for UI/audit only.
 *                             The send pipeline does not block on length.
 *   - requireConsent          Which consent shape the validator must see.
 *                               'transactional' — sms_enabled true is enough
 *                               'marketing'     — sms_enabled true AND
 *                                                 a consent capture record
 *                               'none'          — purpose bypasses consent
 *   - prefsColumn             Optional notification_prefs column (or array of
 *                             columns, ALL of which must be non-false) that
 *                             must be true (in addition to sms_enabled) for a
 *                             send to fire.
 *   - channelColumn           Optional notification_prefs column holding the
 *                             customer's delivery-channel choice for this
 *                             purpose (sms | email | both). 'email' suppresses
 *                             the SMS leg — the email version of these notices
 *                             is delivered by its own lane (receipt / billing
 *                             emails to the billing address). Reuses the
 *                             migration-104 channel columns so channel-aware
 *                             senders (estimate-deposits, estimate-card-holds)
 *                             and this gate read the SAME preference.
 *   - channelGate             Optional. 'opt_in' makes the channelColumn gate
 *                             apply only when the caller declares an email leg
 *                             exists (input.hasEmailLeg) — for purposes where
 *                             some sends are SMS-only confirmations with no
 *                             email equivalent.
 *   - minIdentityTrust        Minimum identityTrustLevel required to send.
 *   - requireIds              Field names on the input that must be present.
 *   - requireVerifiedSuppression  Optional. true makes an unreadable phone-suppression row a
 *                             retryable refusal (SMS otherwise fails open on it) and
 *                             re-reads it at the provider handoff.
 *   - requirePayerPhoneMatch  Optional. true makes the recipient number prove
 *                             itself as the invoice's ACTIVE payer AP phone
 *                             (validators/payer-recipient.js).
 *
 * NOTE: review_request is intentionally treated like a normal customer SMS
 * (no eligibility-result gate). Per-customer cooldowns and complaint-state
 * filtering live in the upstream candidate-finder, not in the wrapper.
 */
const PURPOSE_POLICY = {
  conversational: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_provided_unverified',
    requireIds: [],
  },
  appointment: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'service_contact_authorized',
    requireIds: ['customerId'],
  },
  appointment_reminder_72h: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: 'service_reminder_72h',
    minIdentityTrust: 'service_contact_authorized',
    requireIds: ['customerId'],
  },
  appointment_reminder_24h: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: 'service_reminder_24h',
    minIdentityTrust: 'service_contact_authorized',
    requireIds: ['customerId'],
  },
  appointment_confirmation: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: 'appointment_confirmation',
    minIdentityTrust: 'service_contact_authorized',
    requireIds: ['customerId'],
  },
  appointment_cancellation: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'service_contact_authorized',
    requireIds: ['customerId'],
  },
  tech_en_route: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: 'tech_en_route',
    minIdentityTrust: 'service_contact_authorized',
    requireIds: ['customerId'],
  },
  tech_arrived: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: 'tech_arrived',
    minIdentityTrust: 'service_contact_authorized',
    requireIds: ['customerId'],
  },
  service_completion: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: 'service_completed',
    minIdentityTrust: 'service_contact_authorized',
    requireIds: ['customerId'],
  },
  // The watering text that follows a lawn completion text (owner 2026-09-30,
  // GATE_LAWN_WATERING_SMS). Same consent class, prefs column, identity trust
  // and ids as service_completion so consent, STOP, suppression and the send
  // window behave exactly like the completion text it follows.
  lawn_watering_instruction: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: 'service_completed',
    minIdentityTrust: 'service_contact_authorized',
    requireIds: ['customerId'],
  },
  // Independent post-visit follow-up text (owner 2026-12-07, GATE_VISIT_FOLLOWUP_COMPOSER):
  // no review link, obeys 8 AM-8 PM send window, opt-out, and on-site service contact consent.
  post_visit_followup: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: 'service_completed',
    minIdentityTrust: 'service_contact_authorized',
    requireIds: ['customerId'],
  },
  billing: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    // NO per-purpose opt-out (owner ruling 2026-08-01): billing notices are
    // account-operational — you get them because you have a balance, like a
    // receipt. The old notification_prefs.billing_reminder column defaulted
    // FALSE and silently muted billing texts for 1,164 of 1,174 customers
    // who never chose anything; it is now IGNORED everywhere (the physical
    // column drop follows in a separate deploy, expand/contract).
    // sms_enabled (STOP) remains the master kill switch, and
    // billing_channel still routes email-preferring customers to email.
    channelColumn: 'billing_channel',
    // 'opt_in' like payment_receipt: an unconditional gate would turn an
    // email-preferring customer's billing reminder into silence for any
    // SMS-only automated sender. Callers with an email fallback opt in via
    // input.hasEmailLeg — the operator Comms billing reminder does (its
    // block is surfaced to the operator, who can email instead); the
    // notification dispatcher's billing lane pre-filters on billing_channel
    // itself before this gate ever runs.
    channelGate: 'opt_in',
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
  },
  payment_receipt: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    // Two opt-outs, both honored: payment_receipt is the long-standing
    // receipt kill switch (migration 104, also honored by the
    // estimate-deposits / estimate-card-holds email legs);
    // payment_confirmation_sms is the portal Billing card's "Payment
    // confirmation texts" toggle, which was stored but never enforced at
    // send time before this. Both default true, so default-on customers
    // are unaffected.
    prefsColumn: ['payment_receipt', 'payment_confirmation_sms'],
    channelColumn: 'payment_receipt_channel',
    // 'opt_in': the email-only channel gate only fires when the caller
    // declares an email leg (input.hasEmailLeg) — the invoice receipt path
    // does; the SMS-only payment confirmations (billing-cron autopay
    // successes, invoice thank-yous, balance payment-received, manual-charge
    // receipts) have no email equivalent, so an email-only preference must
    // not silence them entirely.
    channelGate: 'opt_in',
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
  },
  payment_failure: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
  },
  autopay: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: 'payment_receipt',
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
  },
  payment_link: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId', 'invoiceId'],
  },
  // The invoice pay link texted to a third-party Bill-To payer's AP phone
  // (GATE_PAYER_INVOICE_SMS, owner 2026-11-01). The recipient is NOT the
  // customer, so three things differ from payment_link:
  //  - requirePayerPhoneMatch: the recipient number must equal the ACTIVE
  //    payer's ap_phone for the invoice's payer_id, read from the DB at the
  //    pipeline step and again at the provider boundary (validators/
  //    payer-recipient.js). The customer's own phone never qualifies.
  //  - requireVerifiedSuppression: the phone-keyed STOP list is the ONLY opt-out check for the payer, so it must load (a
  //    lookup error refuses, retryable) and is read again at the provider handoff.
  //  - requireConsent 'none': consent here would read the HOMEOWNER's
  //    notification_prefs (customerId is the invoice's customer, so the text
  //    shows on that timeline), and a homeowner's STOP or toggle says nothing
  //    about the payer's phone. The payer's own STOP is still honored: the
  //    phone-keyed messaging_suppression check and the send window run for
  //    every customer-audience SMS.
  //  - no billing-channel fan-out: the purpose is not in
  //    BILLING_MESSAGE_CATEGORIES or the push policy, so it is a plain SMS and
  //    never copied to the homeowner's app or email.
  payer_payment_link: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'none',
    prefsColumn: null,
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId', 'invoiceId'],
    requirePayerPhoneMatch: true,
    // No notification_prefs backup exists for the payer's phone, so an unreadable suppression row refuses (retryable) and the
    // row is read again at the provider handoff (send-customer-message.js recheckVerifiedSuppression).
    requireVerifiedSuppression: true,
  },
  // A booked visit, told once to the person who pays for it (services/payer-visit-notice.js). payer_payment_link's rules, with
  // the payer proven from the visit instead of an invoice.
  payer_visit_notice: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 3,
    requireConsent: 'none',
    prefsColumn: null,
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
    requireVisitPayerPhoneMatch: true,
    requireVerifiedSuppression: true,
  },
  // Card-on-file capture link for a booked visit (appointment-card-request
  // funnel). No invoice exists yet — nothing is charged from this message —
  // so it is payment_link's pre-service sibling: same trust bar, customer
  // id required, no invoice id. The link is the UNSHORTENED /secure/<token>
  // bearer URL (a 5-char /l/ short code is too weak a credential for a
  // card-capture page); since 2026-08-12 the token is 22-char base64url
  // (~57 schemeless GSM chars), which puts the base invite at 2 segments.
  // The cap stays 3, not 2: the plan-choice variant and reused legacy
  // 64-hex tokens (already-texted links) still legitimately reach 3.
  card_request: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 3,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
  },
  document_request: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
  },
  estimate_followup: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_provided_unverified',
    requireIds: [],
  },
  // Abandoned-booking recovery — same shape as estimate_followup: a prospect who
  // entered their phone into /book and picked a slot is a transactional contact.
  booking_abandonment_followup: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_provided_unverified',
    requireIds: [],
  },
  // Missed-call / voicemail text-back — same shape as booking_abandonment_followup:
  // a prospect who called us and left a message asking about service is a
  // transactional contact; the one automated reply answers their own inquiry.
  missed_call_followup: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_provided_unverified',
    requireIds: [],
  },
  review_request: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: 'review_request',
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
  },
  referral: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_provided_unverified',
    requireIds: [],
  },
  retention: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'marketing',
    prefsColumn: 'seasonal_tips',
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
  },
  // OWNER RULING 08-25: the two marketing toggles are INDEPENDENT
  // permissions — Promotions & Offers SMS requires marketing_offers === true,
  // Seasonal Tips SMS requires seasonal_tips === true, and neither toggle
  // authorizes (or kills) the other category. 'marketing' = promotions;
  // 'marketing_seasonal' = seasonal campaigns/tips/reactivation/guides.
  marketing: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'marketing',
    prefsColumn: 'marketing_offers',
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
  },
  marketing_seasonal: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'marketing',
    prefsColumn: 'seasonal_tips',
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
  },
  // Scheduled promotional follow-up for unquoted phone-only residential leads
  // (GATE_NEW_LEAD_DRIP_EXTENDED). Requires explicit stored promotional opt-in
  // (`notification_prefs.marketing_offers === true` + SMS-capable `marketing_channel`)
  // bound to the destination phone and enforces marketing_offers centrally.
  lead_promotional_followup: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'marketing',
    prefsColumn: 'marketing_offers',
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId', 'leadId'],
  },
  internal_briefing: {
    allowEmoji: true,
    allowExactPrice: true,
    maxSegments: 3,
    requireConsent: 'none',
    prefsColumn: null,
    minIdentityTrust: 'admin_operator',
    requireIds: [],
  },
  support_resolution: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 3,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_matches_customer',
    requireIds: ['customerId'],
  },
  // Recruiting comms (GATE_RECRUITING_COMMS), audience 'applicant' only —
  // same shape as estimate_followup (the nearest lead purpose): a phone
  // provided on a form, transactional-only, no customer/lead id to require.
  // consentBasis is always explicit transactional_allowed from the caller
  // (server/services/recruiting-comms.js), never inferred from a
  // notification_prefs row (applicants have none).
  application_received: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_provided_unverified',
    requireIds: [],
  },
  interview_invite: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_provided_unverified',
    requireIds: [],
  },
  interview_confirmation: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 2,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_provided_unverified',
    requireIds: [],
  },
  // Job offer link (GATE_JOB_OFFERS): the owner presses Send; same shape as interview_invite. The text carries a 64-char
  // bearer link, so a long first name can reach a third segment.
  offer_sent: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 3,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_provided_unverified',
    requireIds: [],
  },
  // The one reminder of an open job offer (GATE_JOB_OFFER_REMINDER): the same link and the same shape as offer_sent.
  offer_reminder: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 3,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_provided_unverified',
    requireIds: [],
  },
  // Owner-authored reply to an applicant (dashboard inbox / composer) —
  // stays on the recruiting rail so shared readers hide it and the reply
  // classifier keeps the thread owner-only.
  applicant_reply: {
    allowEmoji: false,
    allowExactPrice: false,
    maxSegments: 3,
    requireConsent: 'transactional',
    prefsColumn: null,
    minIdentityTrust: 'phone_provided_unverified',
    requireIds: [],
  },
};

/**
 * Resolve the effective policy for a (audience, purpose) pair, applying
 * audience-level overrides on top of the per-purpose row.
 *
 * Audience overrides:
 *   - audience 'customer' or 'lead' force allowEmoji=false for non-SMS
 *     channels regardless of purpose default. SMS permits emoji.
 *   - audience 'internal' allows emoji.
 *   - audience 'admin' should never emoji a customer-facing message; for
 *     sms/email to an admin operator we treat the
 *     admin as audience 'internal' upstream — keep this rule defensive.
 */
function resolvePolicy(audience, purpose) {
  const base = PURPOSE_POLICY[purpose];
  if (!base) {
    throw new Error(`messaging/policy: unknown purpose "${purpose}"`);
  }
  const policy = { ...base };
  if (audience === 'customer' || audience === 'lead' || audience === 'applicant') {
    policy.allowEmoji = false;
  } else if (audience === 'internal') {
    // BI / operator surfaces — keep purpose default.
  } else if (audience === 'admin') {
    // Admin-to-admin staffing notes should never emoji a customer-facing
    // message — only relevant if the route uses 'admin' on a non-internal
    // purpose.
    policy.allowEmoji = base.allowEmoji && purpose === 'internal_briefing';
  }
  return policy;
}

/**
 * Compare two trust levels. Returns true when actual >= required.
 */
function trustAtLeast(actual, required) {
  const a = TRUST_RANK[actual];
  const r = TRUST_RANK[required];
  if (a == null || r == null) return false;
  return a >= r;
}

module.exports = {
  MESSAGE_AUDIENCES,
  MESSAGE_CHANNELS,
  MESSAGE_PURPOSES,
  IDENTITY_TRUST_LEVELS,
  TRUST_RANK,
  PURPOSE_POLICY,
  resolvePolicy,
  trustAtLeast,
};
