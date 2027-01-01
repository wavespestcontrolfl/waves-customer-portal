'use strict';

// Category stamped on an estimate follow-up email that carries the monthly average
// (estimate-follow-up.js applyMonthlyAverage). The stored copy of such an email goes stale
// when the estimate's price changes, so neither stored-copy rail may re-send it:
// transactional-email-provider-retry.js (scheduling, claim and retry) and
// email-bounce-recovery.js (corrected-address replay) skip rows that carry it. The
// follow-up sender releases its stage claim on a provider rejection instead, and the
// next sweep re-runs the touch with fresh copy.
const ESTIMATE_FOLLOWUP_AVERAGE_CATEGORY = 'estimate_followup_monthly_average';

// Category stamped on EVERY estimate follow-up email (estimate-follow-up.js sendDualChannel,
// the stage cron and the engagement engine). Whether the nudge may still go out is judged by
// the sender at its own provider boundary (followupMayStillSend: estimate still open, deadline
// not passed, customer not mid-checkout). A stored copy re-sent later would skip that proof, so
// neither stored-copy rail re-sends it: a blocked or bounced follow-up settles as not sent, and
// the next stage comes anyway.
const ESTIMATE_FOLLOWUP_CATEGORY = 'estimate_followup';

// Category stamped on a reschedule or cancellation email (GATE_MOVE_NOTICE_EMAIL,
// appointment-email.js). Its copy is true only while the visit stays as it says
// (still at the quoted slot, or still cancelled under the same notice), which the
// sender proves at its own dispatch boundary. A stored copy re-sent later would
// skip that proof, so neither stored-copy rail re-sends it: a blocked or bounced
// one settles as not sent, and the visit's later reminders carry the current details.
const MOVE_NOTICE_CATEGORY = 'appointment_move_notice';

// Category stamped on an email sent with a CC (email-template-library.js sendTemplate `cc`,
// the invoice Send's copy to a second address). The stored-copy rails replay to one address,
// so a replay would quietly drop the copy: neither rail re-sends it.
const CARBON_COPY_CATEGORY = 'email_cc';

// Category stamped on the "Your Multi-Home Discount is on" email (GATE_MULTI_HOME_DISCOUNT_EMAIL,
// multi-home-discount-email.js). Its copy is true only while both Multi-Home gates are on, the
// family's targets are still discounted, the payer routing and the email preference still hold,
// which the job proves at its own send. A stored copy re-sent later would skip that proof (and
// unsetting the gate would not stop it), so neither stored-copy rail re-sends it: the job tries
// a failed send again itself, after fresh checks, at most once a day.
const MULTI_HOME_DISCOUNT_CATEGORY = 'multi_home_discount_on';

// Category stamped on the "add a card" reminder (GATE_CARD_ON_FILE_REMINDER, payment-lifecycle-email.js
// sendCardOnFileReminder). Its copy is true only while the customer still has no usable payment method, still has a
// visit or an open invoice, and is not suppressed, which the sweep proves at its own send. A stored copy re-sent
// later would skip that proof, so neither stored-copy rail re-sends it: a blocked or bounced one settles as not
// sent, and the next daily pass decides again inside its 7-day grace window.
const CARD_ON_FILE_REMINDER_CATEGORY = 'card_on_file_reminder';
const IRRIGATION_WEEKLY_CONTACT_CATEGORY = 'irrigation_weekly_contact';
const ESTIMATE_MULTIHOUR_HOLD_CATEGORY = 'estimate_accepted_multihour_hold';
// Email review requests are turned off (owner 2026-12-21): never replay a
// stored queued or bounced review_request copy via retry or bounce recovery.
const REVIEW_REQUEST_CATEGORY = 'review_request';
// Document emails (document-email-ledger.js). Their rows hold no body, because the request email carries a live
// signing link: staff send the document again from the contract, which makes a new link.
const DOCUMENT_REQUEST_CATEGORY = 'document_request';
const DOCUMENT_SIGNED_COPY_CATEGORY = 'document_signed_copy';

// "Email payer" (GATE_PAYER_VISIT_NOTICE, payer-visit-notice.js). True only while the visit stands as it says and still bills
// to that payer, which the sender proves at its own provider boundary. One that did not go out rings a bell instead.
const PAYER_VISIT_NOTICE_CATEGORY = 'payer_visit_notice';

// The payment plan email (payment-lifecycle-email.js stamps its event as a category). True only while the plan is active, the invoice
// is owed and the address is the billing one, which the sender proves as it leaves.
const PAYMENT_PLAN_CONFIRMED_CATEGORY = 'payment_plan_confirmed';

// Every category whose stored copy is never re-sent, with the reason a stopped
// provider retry records.
const NO_STORED_COPY_REPLAY = new Map([
  [ESTIMATE_FOLLOWUP_AVERAGE_CATEGORY, 'Not re-sent from stored copy (monthly average may be stale).'],
  [ESTIMATE_FOLLOWUP_CATEGORY, 'Not re-sent from stored copy (the estimate may have been accepted, expired or extended since).'],
  [MOVE_NOTICE_CATEGORY, 'Not re-sent from stored copy (the visit may have changed since).'],
  [CARBON_COPY_CATEGORY, 'Not re-sent from stored copy (it was copied to a second address).'],
  [MULTI_HOME_DISCOUNT_CATEGORY, 'Not re-sent from stored copy (the family discount is checked again before any re-send).'],
  [CARD_ON_FILE_REMINDER_CATEGORY, 'Not re-sent from stored copy (the customer may have added a card or lost the visit since).'],
  [IRRIGATION_WEEKLY_CONTACT_CATEGORY, 'Not re-sent from stored copy (contact opt-in and slot authorization are checked by the irrigation sweep).'],
  [ESTIMATE_MULTIHOUR_HOLD_CATEGORY, 'Not re-sent from stored copy (the multi-hour job may already be scheduled or confirmation preferences changed).'],
  [REVIEW_REQUEST_CATEGORY, 'Not re-sent from stored copy (email review requests are turned off).'],
  [PAYER_VISIT_NOTICE_CATEGORY, 'Not re-sent from stored copy (the visit or who pays for it may have changed since).'],
  [PAYMENT_PLAN_CONFIRMED_CATEGORY, 'Not re-sent from stored copy (the plan, who owes it or the billing address may have changed since).'],
  [DOCUMENT_REQUEST_CATEGORY, 'Not re-sent from stored copy (send the document again from the contract).'],
  [DOCUMENT_SIGNED_COPY_CATEGORY, 'Not re-sent from stored copy (its signed PDF is not stored with it).'],
]);

// The stop reason for a message's categories (an array), or null when its stored copy may be re-sent.
function staleStoredCopyReason(categories) {
  const hit = categories.find((category) => NO_STORED_COPY_REPLAY.has(category));
  return hit ? NO_STORED_COPY_REPLAY.get(hit) : null;
}

module.exports = {
  ESTIMATE_FOLLOWUP_AVERAGE_CATEGORY, ESTIMATE_FOLLOWUP_CATEGORY, MOVE_NOTICE_CATEGORY, CARBON_COPY_CATEGORY, MULTI_HOME_DISCOUNT_CATEGORY, CARD_ON_FILE_REMINDER_CATEGORY, IRRIGATION_WEEKLY_CONTACT_CATEGORY, ESTIMATE_MULTIHOUR_HOLD_CATEGORY, REVIEW_REQUEST_CATEGORY,
  PAYER_VISIT_NOTICE_CATEGORY,
  NO_STORED_COPY_REPLAY, staleStoredCopyReason,
};
