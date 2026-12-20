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
 */

const smsTemplates = require('../routes/admin-sms-templates');
const { sendCustomerMessage, classifyDeliveryCertainty } = require('./messaging/send-customer-message');
const logger = require('./logger');

const TEMPLATE_KEY = 'assessment_report_link';
// An operator entry point (messaging/validators/send-window.js): a person in
// the office chose to send THIS text NOW.
const ENTRY_POINT = 'admin_assessment_report_send';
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

/**
 * @param {object} opts
 * @param {'lawn'|'pest'} opts.type
 * @param {string} opts.assessmentId
 * @param {string} opts.to            E.164 mobile number (validated by the route)
 * @param {string|null} opts.firstName
 * @param {string} opts.reportUrl     absolute tokenized report URL
 * @param {string|null} opts.recipientType 'lead' | 'customer' | null — whose number it is
 * @param {string|null} opts.recipientId
 * @param {Date|string|null} opts.capturedAt when the contact was taken (the assessment's created_at)
 * @returns {{ok: boolean, blocked?: boolean, uncertain?: boolean, code?: string, error?: string}}
 */
async function sendAssessmentReportText({ type, assessmentId, to, firstName, reportUrl, recipientType, recipientId, capturedAt }) {
  const body = await smsTemplates.getTemplate(
    TEMPLATE_KEY,
    { first_name: firstName, assessment_label: ASSESSMENT_LABELS[type] || 'assessment report', report_url: reportUrl },
    { workflow: ENTRY_POINT, entity_type: 'photo_assessment', entity_id: assessmentId },
    // One exact body, and the link IS the text: a body edited to drop
    // {report_url} sends nothing rather than a message with nothing to open.
    { noVariants: true, requiredVars: smsTemplates.REQUIRED_TEMPLATE_PLACEHOLDERS[TEMPLATE_KEY] },
  );
  if (!body) {
    return { ok: false, blocked: true, code: 'TEMPLATE_OFF', error: 'The assessment report text is turned off or its template is missing.' };
  }

  const customerId = recipientType === 'customer' ? recipientId : undefined;
  try {
    return textOutcome(await sendCustomerMessage({
      to,
      body,
      channel: 'sms',
      audience: customerId ? 'customer' : 'lead',
      purpose: 'estimate_followup',
      customerId,
      leadId: recipientType === 'lead' ? recipientId : undefined,
      identityTrustLevel: customerId ? 'phone_matches_customer' : 'phone_provided_unverified',
      consentBasis: customerId ? undefined : {
        status: 'transactional_allowed',
        source: ENTRY_POINT,
        capturedAt: capturedAt ? new Date(capturedAt).toISOString() : new Date().toISOString(),
      },
      entryPoint: ENTRY_POINT,
      // The provider's per-template kill switch reads this as the message type.
      metadata: { original_message_type: TEMPLATE_KEY, assessment_type: type, assessment_id: assessmentId },
    }));
  } catch (err) {
    // Code only: a provider error can echo the recipient's number. The throw
    // carries what the provider had already answered, so a text that left
    // before the bookkeeping failed still reads as sent.
    logger.warn(`[assessment-report-text] send threw for ${type} ${assessmentId}: ${err.code || err.name || 'error'}`);
    return textOutcome(err.providerOutcome);
  }
}

module.exports = { sendAssessmentReportText, TEMPLATE_KEY, ENTRY_POINT };
