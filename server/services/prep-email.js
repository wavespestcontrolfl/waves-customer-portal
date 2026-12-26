// The one prep email for bed bugs, cockroaches and fleas (owner 2026-12-26): the
// short checklist kept in the Automations tab, with a button to the visit's full
// guide page. The automation runner, the Communications send and the project send
// all use it. The prep.* library templates stay as the text of the /prep page.

const db = require('../models/db');
const logger = require('./logger');
const { ctaButton } = require('./email-template');
const { portalUrl } = require('../utils/portal-url');
const { etDateString } = require('../utils/datetime-et');

const PREP_TEMPLATE_BY_SEQUENCE_KEY = Object.freeze({
  bed_bug: 'prep.bed_bug',
  cockroach: 'prep.cockroach',
  flea: 'prep.flea',
});
const BUTTON_LABEL = 'Open the full guide';
const PREP_BUTTON_RE = /\{\{\s*prep_button\s*\}\}\n*/g;

// Fills the {{prep_button}} line; without a guide page the line goes away.
function fillPrepButton(text, prepUrl, html) {
  const line = html ? `<div style="margin:24px 0;">${ctaButton(prepUrl, BUTTON_LABEL)}</div>\n\n` : `${BUTTON_LABEL}: ${prepUrl}\n\n`;
  return text.replace(PREP_BUTTON_RE, () => (prepUrl ? line : ''));
}

// The guide page of the customer's next visit for this sequence, or null. The page 404s for an expired token and for a guide with
// no active version (routes/prep-public.js), so neither gets a link.
async function sequencePrepUrl(enrollment) {
  const prepKey = PREP_TEMPLATE_BY_SEQUENCE_KEY[enrollment.template_key];
  if (!prepKey || !enrollment.customer_id) return null;
  try {
    const visit = await db('scheduled_services')
      .where({ customer_id: enrollment.customer_id, prep_template_key: prepKey })
      .whereNotNull('prep_token')
      .whereNotIn('status', ['cancelled', 'completed', 'rescheduled', 'skipped', 'no_show'])
      .where('scheduled_date', '>=', etDateString())
      .where((q) => q.whereNull('prep_expires_at').orWhere('prep_expires_at', '>=', new Date()))
      .whereExists(db('email_templates').where({ template_key: prepKey }).whereNotNull('active_version_id'))
      .orderBy('scheduled_date', 'asc')
      .first('prep_token');
    return visit ? portalUrl(`/prep/${visit.prep_token}`) : null;
  } catch (err) {
    logger.warn(`[prep-email] guide link lookup failed for customer ${enrollment.customer_id}: ${err.message}`);
    return null;
  }
}

// { subject, html, text } for a staff send of a prep.* template to `customer`
// ({ first_name, last_name, email, prep_url }), or null when
// that guide has no short email or the office turned its automation off: the
// library template goes out as before.
async function shortPrepEmail(templateKey, customer) {
  try {
    return await renderShortPrep(templateKey, customer);
  } catch (err) {
    logger.warn(`[prep-email] short email unavailable for ${templateKey}: ${err.message}`);
    return null;
  }
}

async function renderShortPrep(templateKey, customer) {
  const sequence = Object.keys(PREP_TEMPLATE_BY_SEQUENCE_KEY).find((key) => PREP_TEMPLATE_BY_SEQUENCE_KEY[key] === templateKey);
  if (!sequence) return null;
  const template = await db('automation_templates').where({ key: sequence, enabled: true }).first();
  const step = template && await db('automation_steps').where({ template_key: sequence, enabled: true }).orderBy('step_order', 'asc').first();
  if (!step?.subject || !step.html_body || !step.text_body) return null;
  const { renderAutomationStepContent, substitute } = require('./automation-runner');
  const { html, text } = renderAutomationStepContent({
    template, htmlBody: step.html_body, textBody: step.text_body, previewText: step.preview_text, customer,
  });
  return { subject: substitute(step.subject, customer), html, text };
}

module.exports = { PREP_TEMPLATE_BY_SEQUENCE_KEY, fillPrepButton, sequencePrepUrl, shortPrepEmail };
