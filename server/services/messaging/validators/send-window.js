/**
 * check_send_window — blocks automated customer/lead SMS outside the
 * 8:00 AM–8:00 PM ET send window (owner ruling 2026-08-07; see
 * ../send-window.js for the incident and boundary rationale).
 *
 * Exemptions, deliberately narrow:
 *   - Gate off (GATE_SMS_SEND_WINDOW unset) — dark until Adam flips it.
 *   - Non-SMS channels and internal/admin audiences.
 *   - input `conversationalContext: true` — an immediate answer to a
 *     message the customer just sent us; deferring an instant reply to
 *     8 AM is worse than answering at 9:30 PM. This is EXPLICIT
 *     inbound-reply provenance, set per call site — purpose
 *     'conversational' alone is deliberately NOT exempt, because cold
 *     automated sends (the lead-webhook form auto-reply, the lead-response
 *     agent) reuse that policy for its consent/trust shape while being
 *     exactly the machine-initiated night texts the window fences. It
 *     also serves sends whose purpose must stay
 *     stricter than the conversational policy (the reschedule-reply
 *     confirmation keeps purpose 'appointment' for its trust floor).
 *     Only inbound-reply handlers may set it; an automation/cron passing
 *     it defeats the window and is a review-blocking bug.
 *   - resolved identity trust 'admin_operator' — an operator clicking send
 *     (manual SMS, estimate sends, IB drafts) chose the moment on purpose;
 *     the owner works nights and the moratorium is for machine-initiated
 *     sends, not his own.
 *   - customer-action entry points (CUSTOMER_ACTION_ENTRY_POINTS) — sends
 *     that answer an action the customer just took themselves (self-serve
 *     estimate extension, estimate/quote request, estimate acceptance,
 *     portal service request, deposit receipts, the lead-response agent's
 *     reply, referral invites). Owner rulings 2026-08-29: a customer
 *     acting at night chose the moment, and our communication back must
 *     not be held to 8 AM. This supersedes the 2026-08-07 fencing of the
 *     lead-webhook form auto-reply and the lead-response agent. Purely
 *     schedule-driven outreach (crons, reminders, follow-up sequences,
 *     recovery/retry lanes, autopay collection notices) stays fenced —
 *     see the set's comment.
 *   - input `customerInitiated: true` — explicit customer-provenance for
 *     SHARED entry points serving both customer-initiated and
 *     machine-initiated sends (the Stripe webhook's payment-lifecycle
 *     notices; invoice payment receipts; the estimate accept's pay-link
 *     text; an online self-booking's confirmation; the welcome text a
 *     fresh online accept queued — owner 2026-11-02). Same trust model as
 *     operatorInitiated / the allowlists: only a handler that verified
 *     the upstream action was the customer's may set it.
 *
 * Blocked results carry { retryable, deferred, nextAllowedAt } so callers
 * that already understand deferral (review requests, card-request nudges)
 * reschedule themselves to the window open instead of dropping the send.
 */

const { isEnabled } = require('../../../config/feature-gates');
const { resolveTrustLevel } = require('./identity');
const { isWithinSendWindowET, nextSendWindowOpenET } = require('../send-window');
const { phoneIdentityKey } = require('../../../utils/phone');

// Narrow any-hour exemption for tech walk-up estimates (owner 2026-12-20):
// applies ONLY to the FIRST estimate send, within 2 hours of on-device customer
// consent, to the exact normalized consented phone, never when typed by tech,
// and never for follow-ups or other entry points. Opt-out / STOP checks still run.
const WALKUP_CONSENT_EXEMPTION_WINDOW_MS = 2 * 60 * 60 * 1000;

function hasValidWalkupConsentExemption(input, now) {
  if (input.channel !== 'sms' || input.entryPoint !== 'tech_walkup_estimate_send') return false;
  const ex = input.walkupConsentExemption;
  if (!ex || typeof ex !== 'object' || ex.firstSendOnly !== true || ex.typedByTech === true) return false;
  const consentMs = Date.parse(ex.consentAt);
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  if (!Number.isFinite(consentMs) || !Number.isFinite(nowMs)) return false;
  if (nowMs < consentMs || nowMs - consentMs > WALKUP_CONSENT_EXEMPTION_WINDOW_MS) return false;
  const toKey = phoneIdentityKey(input.to);
  const consentedKey = phoneIdentityKey(ex.consentedPhone);
  return Boolean(toKey && consentedKey && toKey === consentedKey);
}

// Operator-clicked send surfaces (admin-authenticated routes where a human
// chose to send THIS message NOW). Most admin flows pass customer-level
// identity trust, so trust alone can't identify them — this allowlist is
// the authenticated origin signal. Deliberately ABSENT:
//   - admin_recurring_appointment_created — a side-effect of a booking
//     save, not a send click; night schedule edits blasting texts is the
//     incident this window exists to stop.
//   - every cron/webhook/automation entry point — those are the fence's
//     subjects. New operator surfaces must opt in here (fail closed).
//   - scheduled_sms_cron — the queue carries BOTH operator-composed rows
//     (dispatched at the exact minute the operator picked) and automated
//     requeues (deferred voicemail text-backs, quiet-hours-held prep
//     texts, deposit receipts). A blanket exemption would let an automated
//     row that recovers late — e.g. a stalled queue draining after
//     8:00 PM — text at night. The executor instead passes
//     operatorInitiated for rows with persisted operator provenance
//     (admin attribution / human-authored flag stamped at enqueue);
//     automated rows stay fenced and re-defer via their retryable
//     QUIET_HOURS_HOLD branch.
const OPERATOR_ENTRY_POINTS = new Set([
  // The office's Send report on a photo assessment (services/assessment-report-text.js, GATE_ASSESSMENT_ESTIMATE_PAGE):
  // an admin's click on one report, the same standing as an estimate send.
  'admin_assessment_report_send',
  'admin_communications_manual_sms',
  'admin_customer_intel_retention_approve',
  'admin_dashboard_ops_inbox_reply',
  'admin_draft_approve',
  'admin_draft_revise',
  'admin_estimate_extend',
  'admin_estimate_follow_up',
  'admin_estimate_send',
  'admin_estimate_send_booking_link',
  'admin_lawn_service_outline_send',
  'admin_leads_send_sms',
  // The office's Send on an answer in the customer's portal (routes/admin-portal-inbox.js -> portal-messages.js
  // staffReply): the answer's text with GATE_PORTAL_ANSWER_TEXT on (owner 2026-11-05: a night answer sends at
  // once). Only the press texts: the notice sweep that finishes a stopped notice sends the email, never a text.
  'admin_portal_answer',
  'admin_prep_guide_send',
  'admin_pricing_strategy_upsell',
  'admin_project_report_send',
  'admin_project_report_with_invoice',
  'admin_referral_enrollment',
  'ai_assistant_admin_reply',
  'ai_assistant_send_sms_tool',
  'intelligence_bar_comms_send_sms',
  'intelligence_bar_email_sms_reply',
  // The tech portal's "Text from my line" — a technician tapping Send to
  // the customer of a visit on their own route (routes/tech-line.js).
  'tech_line_text',
]);

// Customer-action sends (owner rulings 2026-08-29): each of these entry
// points answers an action the customer took themselves — a form submit,
// a portal click, a tokened-page acceptance or payment — and the send goes
// out immediately, at any hour: the customer chose the moment. That
// includes the responses that ride a customer action indirectly: the
// lead-response agent's reply to a fresh estimate request, deposit
// receipts (deposits are always paid by the customer on the tokened
// estimate page), and the invite a customer sends a friend
// (owner-confirmed 2026-08-29: the friend gets it immediately, not at
// 8 AM). Same fail-closed posture as OPERATOR_ENTRY_POINTS: new
// customer-action surfaces must opt in here. Deliberately ABSENT:
//   - stripe_webhook and invoice_receipt_sms — those entry points serve
//     BOTH the customer's own payments AND machine-initiated off-session
//     charges (autopay debits, completion/balance-sweep card-on-file
//     collections, no-show fees), and a night autopay failure notice or
//     machine-charge receipt is exactly the schedule-driven text the
//     window fences (Codex P1s on PR #3598). Their senders pass the
//     customerInitiated marker below when the payment's provenance is the
//     customer's own action (the receipt queue persists it per job).
//   - every purely schedule-driven entry point — crons, reminders,
//     follow-up sequences, abandon recovery, autopay retries, referral
//     reward/milestone notices — where a machine, not a person, picks
//     the moment. Those are the night-blast incidents this window exists
//     to stop; unfencing them is a new owner ruling, not a PR nit.
const CUSTOMER_ACTION_ENTRY_POINTS = new Set([
  // Owner 2026-12-14 ("do auto text", dark behind GATE_COLD_TEXT_AUTO_REPLY):
  // immediate 1-segment reply to a cold service inquiry text (never deferred).
  'cold_text_auto_reply',
  // Owner 2026-11-02 ("text and bell"): the CALL or TEXT offer to a current or
  // past customer who just sent the quote form goes out at once, at any hour,
  // like the lead text (services/lead-auto-reply.js).
  'current_customer_quote_text',
  'customer_service_request',
  'estimate_accept_annual_prepay',
  'estimate_accept_onetime_booking',
  'estimate_accept_onetime_confirmed',
  'estimate_deposit_receipt',
  'estimate_service_details_send',
  // Owner 2026-10-24: the answer to a lead's own CALL / TEXT reply (which
  // service, what time tomorrow, the booked-time confirmation) goes out at
  // once, at any hour: the lead just texted us (lead-call-text-followup.js).
  'lead_call_text_followup',
  'lead_response_auto_reply',
  'lead_webhook_auto_reply',
  // Owner 2026-11-23: the answer to a text of a new-home postcard ("Text 101 EXAMPLE to ...") goes out at once, at
  // any hour: the person just texted us (mail/home-text-to-book.js).
  'mail_home_text_to_book',
  // Owner ruling 2026-09-28: a caller reaching out to us — a missed call or
  // a voicemail — is a customer action just like a form submit (the same
  // idea as the 2026-08-29 ruling above). Both automated first-touch texts
  // go out immediately, at any hour: missed-call-text-back.js drops its own
  // independent window check entirely (this exemption is what lets it),
  // and voicemail-lead-sms.js's quiet-hours re-queue path (QUIET_HOURS_HOLD)
  // simply never fires for this entry point any more.
  'missed_call_text_back',
  'promotions_upsell_interest',
  'public_estimate_add_service_request',
  'public_estimate_extension_request',
  'public_quote_booking_sms',
  'referral_engine_invite',
  'referrals_legacy_invite',
  'referrals_v2_invite',
  // Owner ruling 2026-09-28 (see missed_call_text_back above) — same
  // customer-action reasoning for the voicemail quote-link text-back.
  'voicemail_lead_sms',
]);

const ET_LABEL = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

function isExemptSendOrigin(input, contactState, now) {
  if (input.conversationalContext === true || input.operatorInitiated === true || input.customerInitiated === true) {
    return true;
  }
  if (hasValidWalkupConsentExemption(input, now)) return true;
  const ep = String(input.entryPoint || '');
  if (OPERATOR_ENTRY_POINTS.has(ep) || CUSTOMER_ACTION_ENTRY_POINTS.has(ep)) return true;
  return resolveTrustLevel(input, contactState) === 'admin_operator';
}

function checkSendWindow(input, policy, contactState, now = new Date()) {
  if (!isEnabled('smsSendWindow')) return { ok: true };
  if (!['sms', 'push'].includes(input.channel)) return { ok: true };
  // Applicants are a customer-facing audience too (recruiting comms) — the
  // 8am–8pm ET guard applies to their automated texts as well.
  if (!['customer', 'lead', 'applicant'].includes(input.audience)) return { ok: true };
  if (input.channel === 'push') {
    const { inCustomerQuietHours, nextCustomerQuietHoursEndET, customerQuietHoursCoverSendWindow } = require('../../notification-dispatcher');
    if (inCustomerQuietHours(contactState?.prefs, now)) {
      const permanent = customerQuietHoursCoverSendWindow(contactState.prefs);
      return { ok: false, code: permanent ? 'CUSTOMER_QUIET_HOURS' : 'QUIET_HOURS_HOLD',
        reason: 'App notifications are paused during your quiet hours',
        retryable: !permanent, deferred: !permanent,
        ...(!permanent ? { nextAllowedAt: nextCustomerQuietHoursEndET(contactState.prefs, now).toISOString() } : {}),
      };
    }
  }
  if (isExemptSendOrigin(input, contactState, now)) return { ok: true };
  if (isWithinSendWindowET(now)) return { ok: true };

  const nextAllowedAt = nextSendWindowOpenET(now);
  return {
    ok: false,
    code: 'QUIET_HOURS_HOLD',
    reason: `Automated SMS is limited to 8:00 AM-8:00 PM ET; next window opens ${ET_LABEL.format(nextAllowedAt)} ET`,
    retryable: true,
    deferred: true,
    nextAllowedAt: nextAllowedAt.toISOString(),
  };
}

module.exports = { checkSendWindow, hasValidWalkupConsentExemption, WALKUP_CONSENT_EXEMPTION_WINDOW_MS };
