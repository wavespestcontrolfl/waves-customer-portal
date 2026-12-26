'use strict';

const { wrapEmail, plainText } = require('./email-template');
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

function escapeHtml(value) {
  return clean(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildThirdPartyEmailPayload({ contract, customer, signingUrl, action, customerName, dateLabel }) {
  const reminder = action === 'reminder';
  const needsSignature = documentRequiresSignature(contract);
  const title = clean(contract.title) || 'Waves document';
  const titleHtml = escapeHtml(title);
  const recipientFirst = firstNameFromFull(contract.recipient_name);
  const roleLabel = thirdPartyRoleLabel(contract.recipient_role);
  const propertyHint = frozenPropertyAddress(contract, customer);
  const accountLabel = frozenCustomerName(contract, customer, customerName(customer));
  const subject = reminder ? `Reminder: ${title} from Waves Pest Control` : `${title} from Waves Pest Control`;
  const heading = reminder ? 'Document reminder' : needsSignature ? 'Document ready for signature' : 'Document ready to view';
  const actionLine = needsSignature
    ? `Please review and sign as the authorized representative (${roleLabel}).`
    : 'Please review this document for the property.';
  const intro = `Hi ${escapeHtml(recipientFirst)}, Waves Pest Control has prepared <strong>${titleHtml}</strong> for ${escapeHtml(propertyHint)}. ${escapeHtml(actionLine)}`;
  const lines = [
    ['Document', titleHtml, true],
    ['Recipient', escapeHtml(`${clean(contract.recipient_name) || 'Authorized representative'} (${roleLabel})`)],
    ['Account', escapeHtml(accountLabel)],
    contract.share_token_expires_at ? ['Link expires', escapeHtml(dateLabel(contract.share_token_expires_at))] : null,
  ].filter(Boolean);
  const ctaLabel = needsSignature ? 'Review and sign' : 'View document';
  const safetyNote = 'If you were not expecting this request or are not authorized to sign, please contact us before proceeding.';
  const html = wrapEmail({
    preheader: `${titleHtml} from Waves Pest Control.`,
    heading,
    intro,
    lines,
    ctaHref: signingUrl,
    ctaLabel,
    footerNote: `${escapeHtml(safetyNote)} Questions? Reply to this email or call ${escapeHtml(BUSINESS_PHONE)}.`,
  });
  const text = plainText([
    `Hi ${recipientFirst},`,
    '',
    `Waves Pest Control has prepared ${title} for ${propertyHint}. ${actionLine}`,
    '',
    `${ctaLabel}: ${signingUrl}`,
    '',
    safetyNote,
    `Questions? Reply to this email or call ${BUSINESS_PHONE}.`,
  ]);
  return { subject, heading, html, text };
}

module.exports = { buildThirdPartyEmailPayload };
