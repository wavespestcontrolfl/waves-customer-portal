// The email_messages row for the document emails that call sendgrid.sendOne directly (sweep #7765 B2): the document
// request and reminder (document-contract-delivery.js), the signed copy (contract-signed-email.js) and a file staff
// uploaded (customer-documents.js). With it, the SendGrid webhook ties a delivery, bounce or spam report to the
// document instead of only to an address.
//
// Written after SendGrid accepts the email, so it never stands for an email that did not go out. The body is left
// out: the request email carries a live signing link. Both contract templates' categories are listed in
// constants/email-replay-exclusions.js, so neither re-send rail picks the row up.
const db = require('../models/db');
const logger = require('./logger');
const { isNonCustomerContract } = require('../config/contract-third-party');

// Never throws: the email has gone out, and a lost record must not report it as failed.
async function saveSendRecord({ template, source, recipientType, recipientId, to, subject, messageId, hasAttachments }) {
  const now = new Date();
  try {
    await db('email_messages').insert({
      provider: 'sendgrid',
      provider_message_id: messageId || null,
      template_key: template.template_key,
      trigger_event_id: source,
      recipient_type: recipientType,
      recipient_id: recipientId,
      recipient_email_snapshot: to,
      subject_snapshot: String(subject || '').slice(0, 255),
      categories: JSON.stringify([template.template_key]),
      suppression_group_key_snapshot: template.suppression_group_key,
      has_attachments: hasAttachments,
      status: 'sent',
      queued_at: now,
      sent_at: now,
    });
  } catch (err) {
    // Never err.message: a knex error carries the query with its bindings, the recipient address among them.
    logger.warn(`[document-email] send record failed for ${source} (${err.code || err.name || 'error'})`);
  }
}

async function recordDocumentEmail({ contract, hasAttachments = false, ...send }) {
  // A third party's (or an unverified legacy recipient's) address is not the customer's: the contract owns that row.
  const [recipientType, recipientId] = isNonCustomerContract(contract) || !contract.customer_id
    ? ['contract_recipient', contract.id]
    : ['customer', contract.customer_id];
  await saveSendRecord({ ...send, source: `customer_contract:${contract.id}`, recipientType, recipientId, hasAttachments });
}

// A file staff uploaded and emailed: always to the customer's own address, always with the file attached.
// The re-send rails skip a row with an attachment, so this one is never re-sent without its file.
async function recordUploadedFileEmail({ documentId, customerId, ...send }) {
  await saveSendRecord({
    ...send, source: `customer_document:${documentId}`, recipientType: 'customer', recipientId: customerId, hasAttachments: true,
  });
}

module.exports = { recordDocumentEmail, recordUploadedFileEmail };
