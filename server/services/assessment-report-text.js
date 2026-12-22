/**
 * Photo-assessment report text (lawn assessment + pest identification).
 *
 * ONE caller: the manual "Send report" button in /admin/lawn-assessments
 * (routes/admin-photo-assessments.js), which refuses a text request while
 * GATE_ASSESSMENT_ESTIMATE_PAGE is off. Never wired to a cron, webhook, or
 * funnel event — the owner sends all customer comms, and this send IS the
 * owner's click.
 *
 * The text goes out through send-customer-message.js on the estimate text's
 * policy (purpose estimate_followup), so the STOP list, sms_enabled and
 * consent decide it exactly as they decide an estimate text. It is a
 * delivered document, not a reply: like the estimate and project report
 * texts it never goes through the manual reply wrapper. Kill switch =
 * pausing the assessment_report_link sms_templates row.
 *
 * One assessment is texted to one number at most once a minute, across
 * processes (sms_send_claims): a double click, two people on one sheet or a
 * retried request reach the provider once.
 */

const crypto = require('crypto');
const db = require('../models/db');
const smsTemplates = require('../routes/admin-sms-templates');
const { sendCustomerMessage, classifyDeliveryCertainty } = require('./messaging/send-customer-message');
const { safePublicFirstName } = require('../utils/public-report-egress');
const { phoneMatchDigits } = require('../utils/phone');
const logger = require('./logger');

const TEMPLATE_KEY = 'assessment_report_link';
// An operator entry point (messaging/validators/send-window.js): a person in
// the office chose to send THIS text NOW.
const ENTRY_POINT = 'admin_assessment_report_send';
// The consent source for a number staff typed into the Send report dialog:
// given to them at the send, not captured with the assessment.
const STAFF_ENTERED_SOURCE = `${ENTRY_POINT}_staff_entered`;
const CLAIM_PREFIX = 'assessment_report_text:';
const JUST_SENT = 'A text of this report to this number was started in the last minute. Check the conversation before sending it again.';
const ASSESSMENT_LABELS = { lawn: 'lawn assessment', pest: 'pest identification report' };
const OPTED_OUT = 'This number has opted out of texts.';
const REFUSALS = { SMS_OPTED_OUT: OPTED_OUT, SUPPRESSED_OPT_OUT: OPTED_OUT };

// What one send attempt means for staff. `result` is sendCustomerMessage's
// result, or a thrown error's providerOutcome. Only a real provider message
// counts as sent: a paused template or a closed send gate reports sent:true
// with a sentinel id and nothing left.
function textOutcome(result) {
  const { isRealProviderSend } = require('./sms-auto-send');
  if (isRealProviderSend(result)) return { ok: true };
  if (classifyDeliveryCertainty(result) === 'unknown') {
    return { ok: false, uncertain: true, code: 'UNCERTAIN', error: 'The text may have gone out. Check the conversation before sending it again.' };
  }
  const code = result.code || 'NOT_SENT';
  return { ok: false, blocked: result.blocked === true, code, error: REFUSALS[code] || result.reason || 'The text was not sent.' };
}

// This call's claim on one assessment and number: its own token when it holds
// the claim, null when another send (sent, sending or unsure) took it inside the last minute.
async function claimSend(claimKey) {
  const token = crypto.randomBytes(8).toString('hex');
  const claim = await db.raw(
    `INSERT INTO sms_send_claims (claim_key, outcome) VALUES (?, ?)
     ON CONFLICT (claim_key) DO UPDATE SET created_at = NOW(), outcome = EXCLUDED.outcome
     WHERE sms_send_claims.created_at < NOW() - interval '1 minute'
     RETURNING id`,
    [claimKey, token],
  );
  return (claim?.rows || []).length > 0 ? token : null;
}

// The shared sender matches a customer by the exact stored phone, and older
// rows hold a formatted one. A number with no customer link is checked here
// in every stored format: a customer with texts off is not texted as a stranger.
async function holderTurnedTextsOff(to) {
  const holders = await db('customers')
    .whereIn(db.raw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g')"), phoneMatchDigits(to))
    .select('id');
  if (!holders.length) return false;
  return Boolean(await db('notification_prefs').whereIn('customer_id', holders.map((holder) => holder.id)).where({ sms_enabled: false }).first('customer_id'));
}

// Who the text is addressed as. A customer answers through their own
// preferences row. Anyone else is texted on the transactional basis of the
// number's capture: with the assessment, or from staff at the send.
function recipientIdentity({ recipientType, recipientId, capturedAt, enteredAtSend }) {
  if (recipientType === 'customer') {
    return { audience: 'customer', customerId: recipientId, identityTrustLevel: 'phone_matches_customer' };
  }
  return {
    audience: 'lead',
    leadId: recipientType === 'lead' ? recipientId : undefined,
    identityTrustLevel: 'phone_provided_unverified',
    consentBasis: {
      status: 'transactional_allowed',
      source: enteredAtSend ? STAFF_ENTERED_SOURCE : ENTRY_POINT,
      capturedAt: new Date((!enteredAtSend && capturedAt) || Date.now()).toISOString(),
    },
  };
}

// to: an E.164 number the route validated. recipientType/recipientId: whose
// number it is ('lead', 'customer' or neither). capturedAt: when the contact
// was taken (the assessment's created_at). enteredAtSend: staff typed the
// number in the dialog. Returns { ok } or { ok: false, blocked?, uncertain?, code, error }.
async function sendAssessmentReportText({ type, assessmentId, to, firstName, reportUrl, ...recipient }) {
  const body = await smsTemplates.getTemplate(
    TEMPLATE_KEY,
    // A stored name is free text (a public form or staff typed it): only a
    // plain first name reaches the customer.
    { first_name: safePublicFirstName(firstName), assessment_label: ASSESSMENT_LABELS[type] || 'assessment report', report_url: reportUrl },
    { workflow: ENTRY_POINT, entity_type: 'photo_assessment', entity_id: assessmentId },
    // One exact body, and the link IS the text: a body edited to drop
    // {report_url} sends nothing rather than a message with nothing to open.
    { noVariants: true, requiredVars: smsTemplates.REQUIRED_TEMPLATE_PLACEHOLDERS[TEMPLATE_KEY] },
  );
  const refused = (code, error) => ({ ok: false, blocked: true, code, error });
  if (!body) return refused('TEMPLATE_OFF', 'The assessment report text is turned off or its template is missing.');
  // A keep-list text (docs/sms-stop-line-policy.md): a body that lost the line is not sent.
  if (!smsTemplates.hasStopLine(body)) return refused('TEMPLATE_OFF', 'The assessment report text must keep "Reply STOP to opt out." Add the line back to its template.');
  if (recipient.recipientType !== 'customer' && await holderTurnedTextsOff(to)) return refused('SMS_OPTED_OUT', OPTED_OUT);

  const claimKey = `${CLAIM_PREFIX}${type}:${assessmentId}:${to}`;
  const claim = await claimSend(claimKey);
  if (!claim) return { ok: false, uncertain: true, code: 'JUST_SENT', error: JUST_SENT };

  let outcome;
  try {
    outcome = textOutcome(await sendCustomerMessage({
      to,
      body,
      channel: 'sms',
      purpose: 'estimate_followup',
      ...recipientIdentity(recipient),
      entryPoint: ENTRY_POINT,
      // The provider's per-template kill switch reads this as the message type.
      metadata: { original_message_type: TEMPLATE_KEY, assessment_type: type, assessment_id: assessmentId },
    }));
  } catch (err) {
    // Code only: a provider error can echo the recipient's number. The throw
    // carries what the provider had already answered, so a text that left
    // before the bookkeeping failed still reads as sent.
    logger.warn(`[assessment-report-text] send threw for ${type} ${assessmentId}: ${err.code || err.name || 'error'}`);
    outcome = textOutcome(err.providerOutcome);
  }
  // A text that did not go gives its own claim back, so staff can fix the
  // cause and send again at once. A sent or an uncertain one keeps it for the
  // minute, and a slow failure never frees the claim a later send took.
  if (!outcome.ok && !outcome.uncertain) {
    await db('sms_send_claims').where({ claim_key: claimKey, outcome: claim }).del()
      .catch((err) => logger.warn(`[assessment-report-text] claim release failed for ${type} ${assessmentId}: ${err.code || err.name || 'error'}`));
  }
  return outcome;
}

module.exports = { sendAssessmentReportText, holderTurnedTextsOff, TEMPLATE_KEY, ENTRY_POINT };
