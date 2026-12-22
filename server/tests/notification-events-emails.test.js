// The Automations screen says which emails each automation sends. Each one must
// still be named in the file that sends it, so the screen cannot go stale.
const fs = require('fs');
const path = require('path');
const catalog = require('../config/notification-events');

const SENDERS = {
  'estimate.delivery': 'routes/admin-estimates.js',
  'estimate.proposal_delivery': 'routes/admin-estimates.js',
  'estimate.updated_delivery': 'services/estimate-updated-wording.js',
  'estimate.yard_finding_delivery': 'services/field-finding-publication.js',
  'estimate.unviewed_followup': 'services/estimate-follow-up.js',
  'estimate.viewed_followup': 'services/estimate-follow-up.js',
  'estimate.expiring_notice': 'services/estimate-follow-up.js',
  'estimate.followup_final': 'services/estimate-follow-up.js',
  'invoice.sent': 'services/invoice-email.js',
  'invoice.receipt': 'services/invoice-email.js',
  'payment.failed': 'services/payment-lifecycle-email.js',
  'payment.ach_processing': 'services/payment-lifecycle-email.js',
  'service.report_ready': 'services/service-report/email-delivery.js',
  'service.visit_summary': 'services/visit-completion-summary.js',
  'project.report_ready': 'services/project-email.js',
  'project.report_with_invoice': 'services/project-email.js',
  'appointment.confirmation': 'services/appointment-email.js',
  // Built as `${eventKey}_day` by dayTemplateKey; the key itself is in its fallback warning.
  'appointment.confirmation_day': 'services/appointment-email.js',
  'welcome.new_recurring': 'services/new-recurring-welcome-sms.js',
  'membership.started': 'services/account-membership-email.js',
};
const keys = catalog.flatMap((event) => event.email_template_keys);

test('every automation that emails names its emails, and one that does not names none', () => {
  for (const event of catalog) {
    expect([event.event_key, event.email_template_keys.length > 0]).toEqual([event.event_key, event.channels_expected.includes('email')]);
  }
  expect([...keys].sort()).toEqual(Object.keys(SENDERS).sort());
});

test.each(keys)('%s is still sent by its file', (key) => {
  const source = fs.readFileSync(path.join(__dirname, '..', SENDERS[key]), 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
  expect(source).toMatch(new RegExp(`['"\\s]${key.replace(/\./g, '\\.')}['"\\s]`));
});
