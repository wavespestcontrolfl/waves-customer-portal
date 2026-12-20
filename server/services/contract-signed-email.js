// Post-sign "executed copy" email: when a document-library contract is
// signed, email the customer their signed branded PDF as a record. Signing
// consumes the single-use share token, so the customer can no longer
// re-download via the link — this email is their copy.
//
// Scope: document_template contracts only. Autopay authorizations have their
// own confirmation email (PaymentLifecycleEmail.sendAutopayEnabled), so they
// are intentionally skipped here to avoid a duplicate message.
const db = require('../models/db');
const logger = require('./logger');
const sendgrid = require('./sendgrid-mail');
const { wrapEmail, plainText } = require('./email-template');
const { buildContractPDFBuffer } = require('./pdf/contract-pdf');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const {
  frozenCustomerName,
  isThirdPartyContract,
  thirdPartyRoleLabel,
  firstNameFromFull,
} = require('../config/contract-third-party');
const {
  DOCUMENT_SIGNED_COPY_EMAIL,
  documentEmailSuppression,
  alertBlockedDocumentEmail,
  suppressionReason,
} = require('./document-email-suppression');

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function firstName(customer = {}) {
  return String(customer.first_name || '').trim() || 'there';
}

function safeFilename(s) {
  return String(s || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60) || 'waves-agreement';
}

function formatSignedDate(d) {
  if (!d) return '—';
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-US', {
    month: 'long', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    timeZone: 'America/New_York',
  });
}

// Pure-ish builder (only async because it renders the PDF). Returns the
// SendGrid-ready payload so it can be unit-tested without network/db.
async function buildSignedCopyEmail(contract, customer = {}) {
  const title = contract.title || 'Waves Agreement';
  const signedOn = formatSignedDate(contract.signed_at);
  const signedBy = contract.signed_name || customer.first_name || '—';
  const thirdParty = isThirdPartyContract(contract);
  const greetingName = thirdParty ? firstNameFromFull(contract.recipient_name || signedBy) : firstName(customer);
  const roleLabel = thirdParty ? thirdPartyRoleLabel(contract.recipient_role) : null;
  const behalfCustomer = thirdParty ? frozenCustomerName(contract, customer, 'Customer') : null;

  const pdf = await buildContractPDFBuffer(contract, customer, { signed: true });

  const lines = [
    ['Document', escapeHtml(title)],
    ['Signed by', escapeHtml(signedBy)],
    ...(thirdParty ? [['Signed on behalf of', escapeHtml(`${behalfCustomer} (${roleLabel})`)]] : []),
    ['Signed on', escapeHtml(signedOn), true],
  ];

  const html = wrapEmail({
    preheader: `Your signed copy of ${escapeHtml(title)}`,
    heading: 'Your signed copy',
    intro: `Hi ${escapeHtml(greetingName)}, thank you for signing <strong>${escapeHtml(title)}</strong>. A signed copy is attached to this email for your records.`,
    lines,
  });

  const text = plainText([
    `Hi ${greetingName},`,
    '',
    `Thank you for signing ${title}. A signed copy is attached to this email for your records.`,
    '',
    `Document: ${title}`,
    `Signed by: ${signedBy}`,
    ...(thirdParty ? [`Signed on behalf of: ${behalfCustomer} (${roleLabel})`] : []),
    `Signed on: ${signedOn}`,
    '',
    `Questions? Reply to this email or call ${WAVES_SUPPORT_PHONE_DISPLAY}.`,
  ]);

  return {
    subject: `Your signed copy: ${title}`,
    html,
    text,
    attachments: [{
      filename: `${safeFilename(title)}.pdf`,
      content: pdf.toString('base64'),
      type: 'application/pdf',
      disposition: 'attachment',
    }],
  };
}

function resolveSignedCopyRecipient(contract, customer) {
  if (isThirdPartyContract(contract)) return String(contract.recipient_email || '').trim();
  return contract.recipient_email || customer?.email || '';
}

// Fire-and-forget orchestration called from the public sign route after a
// successful signature commit. Never throws into the request path.
async function sendSignedContractCopy(contractId) {
  const contract = await db('customer_contracts as cc')
    .leftJoin('document_templates as dt', 'cc.document_template_id', 'dt.id')
    .select('cc.*', 'dt.requires_signature as document_template_requires_signature')
    .where('cc.id', contractId)
    .first();

  if (!contract || contract.status !== 'signed') return { ok: false, skipped: 'not_signed' };
  if (contract.contract_type !== 'document_template') return { ok: false, skipped: 'not_document_template' };

  const customer = await db('customers')
    .where({ id: contract.customer_id })
    .first('first_name', 'last_name', 'company_name', 'email');

  const to = resolveSignedCopyRecipient(contract, customer);
  if (!to) return { ok: false, skipped: 'no_recipient_email' };
  if (!sendgrid.isConfigured()) return { ok: false, skipped: 'sendgrid_unconfigured' };

  // Sweep #7765 B2: a do_not_email row or a known-dead address (bounce, spam
  // complaint) in the local suppression list stops the signed copy too. A
  // service unsubscribe does not (DOCUMENT_SIGNED_COPY_EMAIL). Nothing is
  // sent when the list cannot be read.
  let suppression;
  try {
    suppression = await documentEmailSuppression(DOCUMENT_SIGNED_COPY_EMAIL, to);
  } catch (err) {
    // Never err.message: a knex error carries the query with its bindings, the recipient address among them.
    logger.warn(`[contract-signed-email] suppression check failed for contract ${contractId} (${err.code || err.name || 'error'})`);
    return { ok: false, error: 'suppression_check_failed' };
  }
  if (suppression) {
    await alertBlockedDocumentEmail(DOCUMENT_SIGNED_COPY_EMAIL, to, suppression);
    logger.info(`[contract-signed-email] signed copy not sent for contract ${contractId}: recipient suppressed (${suppressionReason(suppression)})`);
    return { ok: false, skipped: 'recipient_suppressed' };
  }

  const payload = await buildSignedCopyEmail(contract, customer || {});
  try {
    const result = await sendgrid.sendOne({
      to,
      fromEmail: 'contact@wavespestcontrol.com',
      fromName: 'Waves Pest Control',
      replyTo: 'contact@wavespestcontrol.com',
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
      categories: ['document_signed_copy'],
      // Transactional/required: the customer's record of a contract they just
      // signed. Must NOT be subject to the service ASM suppression group, or a
      // service-unsubscribed signer silently loses their only signed copy (the
      // share token is already burned). asmGroupId 0 → no ASM group block; the
      // local check above still stops a do_not_email or dead address.
      asmGroupId: 0,
      attachments: payload.attachments,
      // A rejection for an invalid/suppressed recipient can echo the email
      // address in the raw SendGrid body. Suppress that log and emit only a
      // sanitized status + contract id below — never the recipient address.
      suppressErrorLog: true,
    });
    return { ok: true, providerMessageId: result?.messageId || null };
  } catch (err) {
    logger.warn(`[contract-signed-email] SendGrid send failed for contract ${contractId} (status ${err.status || 'unknown'})`);
    return { ok: false, error: 'send_failed', status: err.status || null };
  }
}

module.exports = {
  buildSignedCopyEmail,
  sendSignedContractCopy,
};
