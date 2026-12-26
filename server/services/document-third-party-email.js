'use strict';

const { renderCodeEmail } = require('./email-template-library');
const { BUSINESS_PHONE, documentRequiresSignature } = require('./contracts');
const {
  frozenCustomerName,
  frozenPropertyAddress,
  thirdPartyRoleLabel,
  firstNameFromFull,
} = require('../config/contract-third-party');

function clean(value) {
  return String(value || '').trim();
}

function buildThirdPartyEmailPayload({ contract, customer, signingUrl, action, customerName, dateLabel }) {
  const reminder = action === 'reminder';
  const needsSignature = documentRequiresSignature(contract);
  const title = clean(contract.title) || 'Waves document';
  const recipientFirst = firstNameFromFull(contract.recipient_name);
  const roleLabel = thirdPartyRoleLabel(contract.recipient_role);
  const propertyHint = frozenPropertyAddress(contract, customer);
  const accountLabel = frozenCustomerName(contract, customer, customerName(customer));
  const subject = reminder ? `Reminder: ${title} from Waves Pest Control` : `${title} from Waves Pest Control`;
  const heading = `${reminder ? 'Reminder: document' : 'Document'} ready to ${needsSignature ? 'sign' : 'view'}`;
  const actionLine = needsSignature
    ? `Please review and sign as the authorized representative (${roleLabel}).`
    : 'Please review this document for the property.';
  const email = renderCodeEmail({
    preheader: `${title} from Waves Pest Control.`,
    blocks: [
      { type: 'heading', content: heading },
      { type: 'paragraph', content: 'Hi {{first_name}}, Waves Pest Control has prepared {{document_title}} for {{property}}. {{action_line}}' },
      { type: 'details', rows: [{ label: 'Account', value: '{{account}}' }, { label: 'Link expires', value: '{{expires_on}}' }] },
      { type: 'cta', label: needsSignature ? 'Review and sign' : 'View document', url_variable: 'signing_url' },
      { type: 'small_note', content: `If you were not expecting this request or are not authorized to sign, please contact us before proceeding. Questions? Reply to this email or call ${BUSINESS_PHONE}.` },
    ],
    payload: {
      first_name: recipientFirst, document_title: title, property: propertyHint, action_line: actionLine, account: accountLabel,
      expires_on: dateLabel(contract.share_token_expires_at) || '', signing_url: signingUrl,
    },
  });
  // The staff approval card shows this text before the link, and so its expiry date, exists.
  const text = email.text.replace(/^Link expires: .*\n+/m, '');
  return { subject, heading, html: email.html, text };
}

module.exports = { buildThirdPartyEmailPayload };
