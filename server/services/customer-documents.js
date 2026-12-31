// Admin customer document uploads + separate dark-gated manual email delivery
// (owner ruling 2026-12-15 "EMAIL TOO", Fable 5.2 advised).
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const PhotoService = require('./photos');
const sendgrid = require('./sendgrid-mail');
const featureGates = require('../config/feature-gates');
const { renderCodeEmail } = require('./email-template-library');
const { publicPortalUrl } = require('../utils/portal-url');
const { etDateString } = require('../utils/datetime-et');
const { validDateOnly, dateOnlyAtNoonUtc } = require('../utils/date-only');
const { withCustomerCommsLock, lockCustomerEmail } = require('../utils/customer-comms-lock');
const { recordAuditEvent } = require('./audit-log');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const {
  CUSTOMER_DOCUMENT_EMAIL, documentEmailSuppression, alertBlockedDocumentEmail, suppressionReason,
} = require('./document-email-suppression');
const { recordUploadedFileEmail } = require('./document-email-ledger');
const { customerCopyViolations } = require('./service-report/technician-report-copy');

const MAX_FILE_BYTES = 7 * 1024 * 1024;
const SEND_TIMEOUT_MS = 30_000;
const SIGNED_URL_SECONDS = 300;
const UPLOAD_KEY_PREFIX = 'documents/uploads/';
const SUPPORTED_FILE_MESSAGE = 'Supported files are PDF, JPG, and PNG, up to 7 MB.';
const ALLOWED_UPLOAD_TYPES = Object.freeze([
  'service_agreement', 'insurance_cert', 'pesticide_record', 'annual_summary', 'proposal', 'other',
]);
const DOCUMENT_TYPE_LABELS = Object.freeze({
  service_agreement: 'Agreement / Termite Bond', insurance_cert: 'Certificate of Insurance',
  pesticide_record: 'Compliance / Pesticide Record', annual_summary: 'Annual Summary',
  proposal: 'Proposal', other: 'Other Paperwork', wdo_inspection: 'WDO Inspection',
  service_report: 'Service Report', invoice: 'Invoice',
});
const EXTENSIONS_BY_MIME = Object.freeze({
  'application/pdf': ['pdf'], 'image/jpeg': ['jpg', 'jpeg'], 'image/png': ['png'],
});

const docError = (message, status = 400) => Object.assign(new Error(message), { status, statusCode: status, isOperational: true });
const toIso = (v) => (v instanceof Date ? v.toISOString() : (v || null));
const orNull = (v) => v || null;
const stripLineBreaks = (v) => String(v || '').replace(/[\r\n]+/g, ' ').trim();

function sanitizeFileName(raw, validatedExt = 'pdf') {
  const safeExt = String(validatedExt || 'pdf').toLowerCase().replace(/[^a-z0-9]/g, '') || 'pdf';
  const leaf = String(raw || '').split(/[/\\]/).pop() || '';
  const withoutExt = leaf.replace(/\.[^.]+$/, '');
  const base = withoutExt.replace(/[^A-Za-z0-9._-]/g, '_').replace(/_+/g, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 100);
  return `${base || 'document'}.${safeExt}`;
}

const safeDocumentFileName = (documentType, rawName, validatedExt = 'pdf') => {
  const safeExt = String(validatedExt || 'pdf').toLowerCase().replace(/[^a-z0-9]/g, '') || 'pdf';
  return documentType === 'pesticide_record' ? `pesticide_record.${safeExt}` : sanitizeFileName(rawName, safeExt);
};
const fileExtFromName = (name) => (String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || 'pdf';

function detectedMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}

function validateUploadFile(file) {
  if (!file?.buffer?.length) throw docError('Choose a PDF, JPG, or PNG file to upload.');
  if (file.buffer.length > MAX_FILE_BYTES) throw docError('The file is larger than 7 MB.', 413);
  const ext = (String(file.originalname || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1];
  const rawMime = String(file?.mimetype || '').split(';')[0].trim().toLowerCase();
  const declared = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  if (!EXTENSIONS_BY_MIME[declared] || !EXTENSIONS_BY_MIME[declared].includes(ext)) throw docError(SUPPORTED_FILE_MESSAGE);
  if (detectedMime(file.buffer) !== declared) throw docError(`The file content does not match its type. ${SUPPORTED_FILE_MESSAGE}`);
  return { mimeType: declared, extension: ext };
}

function validateDocumentType(rawType) {
  const type = String(rawType || '').trim();
  if (type === 'wdo_inspection') throw docError('WDO inspection reports belong in Reports so payment holds stay enforced.');
  if (!ALLOWED_UPLOAD_TYPES.includes(type)) throw docError('Choose a supported document category.');
  return type;
}

function assertCompliantDocumentCopy(documentType, title, description = null) {
  // Free-text pesticide/treatment metadata screens through customerCopyViolations
  // before store and customer render (AGENTS.md); state forms and signed agreements stay exempt.
  if (documentType !== 'pesticide_record') return;
  if (customerCopyViolations(title).length || (description && customerCopyViolations(description).length)) {
    throw docError('Pesticide record titles and descriptions cannot contain banned safety claims, guarantees, or access codes.');
  }
}

function parseDocumentDateIso(rawDate) {
  const trimmed = String(rawDate || '').trim();
  if (!trimmed) return new Date().toISOString();
  if (!validDateOnly(trimmed)) throw docError('Enter a valid document date (YYYY-MM-DD).');
  if (trimmed < '2000-01-01' || trimmed > etDateString()) throw docError('The document date cannot be in the future.');
  return dateOnlyAtNoonUtc(trimmed).toISOString();
}

const isManualUploadRow = (row) => Boolean(row && typeof row.s3_key === 'string' && row.s3_key.startsWith(UPLOAD_KEY_PREFIX));
const resolveSendState = (row) => row.email_send_state || (row.emailed_at ? 'sent' : null);
const toNumberOrNull = (v) => (v == null ? null : Number(v));

function serializeCustomerDocument(row) {
  if (!row) return null;
  const hasFile = Boolean(typeof row.s3_key === 'string' && row.s3_key.trim());
  const sendState = resolveSendState(row);
  const canManage = ALLOWED_UPLOAD_TYPES.includes(row.document_type) && !sendState;
  return {
    id: row.id, customerId: row.customer_id, documentType: row.document_type,
    documentTypeLabel: DOCUMENT_TYPE_LABELS[row.document_type] || row.document_type,
    title: row.title, description: orNull(row.description), fileName: row.file_name,
    fileSizeBytes: toNumberOrNull(row.file_size_bytes), uploadedBy: orNull(row.uploaded_by),
    createdAt: toIso(row.created_at), updatedAt: toIso(row.updated_at), hasFile,
    emailSendState: sendState, emailedAt: toIso(row.emailed_at),
    emailedTo: orNull(row.emailed_to), emailedBy: orNull(row.emailed_by),
    canEmail: canManage && hasFile, canDelete: canManage && isManualUploadRow(row),
  };
}

async function listCustomerDocuments(customerId, { limit = 100, offset = 0, types = null } = {}, conn = db) {
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 200);
  const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
  const files = conn('customer_documents').where({ customer_id: customerId });
  if (types) files.whereIn('document_type', types);
  const rows = await files
    .orderBy('updated_at', 'desc').orderBy('created_at', 'desc').orderBy('id', 'desc')
    .limit(safeLimit).offset(safeOffset);
  return rows.map(serializeCustomerDocument);
}

async function uploadCustomerDocument(customerId, { file, documentType, title, description, documentDate, uploadedBy, adminId } = {}) {
  const validType = validateDocumentType(documentType);
  const cleanTitle = stripLineBreaks(title);
  if (!cleanTitle || cleanTitle.length > 200) throw docError('Enter a document title (up to 200 characters).');
  const cleanDesc = String(description || '').trim().slice(0, 500) || null;
  assertCompliantDocumentCopy(validType, cleanTitle, cleanDesc);
  const createdAt = parseDocumentDateIso(documentDate);
  const { mimeType, extension } = validateUploadFile(file);

  const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first('id');
  if (!customer) throw docError('Customer not found.', 404);

  const safeName = safeDocumentFileName(validType, file.originalname, extension);
  const s3Key = `${UPLOAD_KEY_PREFIX}${customerId}/${crypto.randomUUID()}.${extension}`;
  await PhotoService.putPhotoBuffer(s3Key, file.buffer, mimeType, { customer_id: String(customerId), document_type: validType });

  let inserted;
  try {
    // Recheck the live customer under FOR SHARE inside the insert transaction
    // so a concurrent merge retiring this customer cannot strand the new row.
    inserted = await db.transaction(async (trx) => {
      const liveCustomer = await trx('customers').where({ id: customerId }).whereNull('deleted_at').forShare().first('id');
      if (!liveCustomer) throw docError('Customer not found.', 404);
      const [row] = await trx('customer_documents').insert({
        customer_id: customerId, document_type: validType, title: cleanTitle, description: cleanDesc,
        s3_key: s3Key, file_name: safeName, file_size_bytes: file.buffer.length, uploaded_by: 'admin',
        linked_service_record_id: null, expiration_date: null, is_shared_with_third_party: false,
        created_at: createdAt, updated_at: new Date().toISOString(),
      }).returning('*');
      return row;
    });
  } catch (err) {
    // Only delete the S3 object when rollback is confirmed (operational refusal or row absent);
    // preserve S3 on ambiguous commit failures so a committed row never loses its file.
    const confirmedAbsent = err?.isOperational
      || !(await db('customer_documents').where({ s3_key: s3Key }).first('id').catch(() => ({ ambiguous: true })));
    if (confirmedAbsent) {
      await PhotoService.deletePhoto(s3Key).catch((e) => logger.warn(`[customer-documents] S3 cleanup failed (${e.code || e.name})`));
    }
    throw err;
  }

  await recordAuditEvent({
    actor_type: 'admin', actor_id: adminId || null, action: 'customer_document.uploaded',
    resource_type: 'customer_documents', resource_id: inserted.id,
    metadata: { customerId, documentType: validType, fileSizeBytes: file.buffer.length, uploadedBy: String(uploadedBy || 'admin').slice(0, 120) },
  }).catch(() => {});
  return serializeCustomerDocument(inserted);
}

async function getCustomerDocumentDownloadUrl(customerId, docId, { rename = (name) => name } = {}) {
  const row = await db('customer_documents').where({ id: docId, customer_id: customerId }).first();
  if (!row || !row.s3_key || !String(row.s3_key).trim()) throw docError('Document not found.', 404);
  const downloadName = safeDocumentFileName(row.document_type, rename(row.file_name), fileExtFromName(row.file_name || row.s3_key));
  return { url: await PhotoService.getDownloadUrl(row.s3_key, downloadName, SIGNED_URL_SECONDS), expiresInSeconds: SIGNED_URL_SECONDS };
}

async function deleteCustomerDocument(customerId, docId, { adminId } = {}) {
  const existing = await db('customer_documents').where({ id: docId, customer_id: customerId }).first();
  if (!existing) throw docError('Document not found.', 404);
  if (!ALLOWED_UPLOAD_TYPES.includes(existing.document_type) || !isManualUploadRow(existing)) {
    throw docError('Only manually uploaded documents can be removed here.', 400);
  }
  if (existing.emailed_at || existing.email_send_state) throw docError('Documents that have been emailed cannot be deleted.', 409);

  const deleted = await db('customer_documents')
    .where({ id: docId, customer_id: customerId }).where('s3_key', 'like', `${UPLOAD_KEY_PREFIX}%`)
    .whereNull('emailed_at').whereNull('email_send_state').del().returning('*');
  if (!deleted.length) throw docError('Document could not be removed.', 409);

  await PhotoService.deletePhoto(deleted[0].s3_key).catch((e) => logger.warn(`[customer-documents] S3 delete failed for ${docId} (${e.code || e.name})`));
  await recordAuditEvent({
    actor_type: 'admin', actor_id: adminId || null, action: 'customer_document.deleted',
    resource_type: 'customer_documents', resource_id: docId, metadata: { customerId, documentType: existing.document_type },
  }).catch(() => {});
  return { ok: true, deletedId: docId };
}

function buildCustomerDocumentEmail(doc, customer, fileBuffer, mimeType) {
  const firstName = stripLineBreaks(customer?.first_name) || 'there';
  const typeLabel = DOCUMENT_TYPE_LABELS[doc.document_type] || 'Document';
  const rawTitle = stripLineBreaks(doc.title) || 'Your Waves Document';
  const title = (doc.document_type === 'pesticide_record' && customerCopyViolations(rawTitle).length) ? typeLabel : rawTitle;
  const portalUrl = `${publicPortalUrl().replace(/\/+$/, '')}/?tab=documents`;
  const ext = EXTENSIONS_BY_MIME[mimeType]?.[0] || 'pdf';
  const fileName = safeDocumentFileName(doc.document_type, doc.file_name, ext);

  const { html, text } = renderCodeEmail({
    preheader: `${title} from Waves Pest Control`,
    blocks: [
      { type: 'heading', content: 'Your document is ready' },
      { type: 'paragraph', content: 'Hi {{first_name}}, your {{document_title}} is attached. You can also find it in your customer portal.' },
      { type: 'cta', label: 'Open customer portal', url_variable: 'portal_url' },
      { type: 'small_note', content: `Questions? Reply to this email or call ${WAVES_SUPPORT_PHONE_DISPLAY}.` },
    ],
    payload: { first_name: firstName, document_title: title, portal_url: portalUrl },
  });
  return {
    subject: `Your Waves document: ${title}`, html, text,
    attachments: [{ filename: fileName, content: fileBuffer.toString('base64'), type: mimeType, disposition: 'attachment' }],
  };
}

function isDefinitePreSendOrRejectError(err) {
  if (!err) return false;
  if (err.code === 'SENDGRID_NOT_CONFIGURED' || err.annualOfferGuardFailed || err.annualOfferWithheld) return true;
  return sendgrid.isDefiniteRejection(err);
}

function emailConflictMessage(state) {
  if (state === 'sending') return 'This document is already being emailed.';
  if (state === 'uncertain') return 'A previous email attempt could not be confirmed. Check email history before sending again.';
  return 'This document has already been emailed to the customer.';
}

async function loadValidatedEmailTarget(customerId, docId, expectedEmail) {
  const expected = String(expectedEmail || '').trim().toLowerCase();
  if (!expected) throw docError('Confirm the customer email address before sending.');
  const [customer, doc] = await Promise.all([
    db('customers').where({ id: customerId }).whereNull('deleted_at').first('id', 'first_name', 'last_name', 'email'),
    db('customer_documents').where({ id: docId, customer_id: customerId }).first(),
  ]);
  if (!customer) throw docError('Customer not found.', 404);
  if (!doc) throw docError('Document not found.', 404);
  validateDocumentType(doc.document_type);
  assertCompliantDocumentCopy(doc.document_type, doc.title);
  const liveEmail = String(customer.email || '').trim();
  if (!liveEmail) throw docError('This customer does not have an email address on file.', 409);
  if (liveEmail.toLowerCase() !== expected) throw docError('The customer email address changed. Refresh and confirm the updated address before sending.', 409);
  if (doc.emailed_at || doc.email_send_state) throw docError(emailConflictMessage(doc.email_send_state || 'sent'), 409);
  if (!doc.s3_key || !String(doc.s3_key).trim()) throw docError('Document file is not available.', 400);
  if (Number(doc.file_size_bytes || 0) > MAX_FILE_BYTES) throw docError('Document exceeds the 7 MB email attachment limit.', 400);
  return { customer, doc, to: liveEmail };
}

async function checkSuppressionOrThrow(to, docId, database = db) {
  let suppression;
  try { suppression = await documentEmailSuppression(CUSTOMER_DOCUMENT_EMAIL, to, database); } catch (err) {
    logger.warn(`[customer-documents] suppression check failed for doc ${docId} (${err.code || err.name || 'error'})`);
    throw Object.assign(docError('Could not verify email suppression status. Nothing was sent.', 503), { preSendAbort: true });
  }
  if (suppression) {
    await alertBlockedDocumentEmail(CUSTOMER_DOCUMENT_EMAIL, to, suppression);
    throw Object.assign(docError(`Email blocked: this address is suppressed (${suppressionReason(suppression)}).`, 409), { preSendAbort: true });
  }
}

async function loadAttachmentBuffer(s3Key, docId) {
  let res;
  try { res = await PhotoService.getPhotoBuffer(s3Key, { maxBytes: MAX_FILE_BYTES }); } catch (err) {
    if (err?.code === 'OBJECT_TOO_LARGE') throw docError('Document exceeds the 7 MB email attachment limit.', 400);
    logger.warn(`[customer-documents] S3 read failed for doc ${docId} (${err.name || err.code || 'error'})`);
    throw docError('Document file could not be loaded from storage.', 404);
  }
  const buffer = res?.buffer;
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw docError('Stored document file is empty.', 400);
  if (buffer.length > MAX_FILE_BYTES) throw docError('Document exceeds the 7 MB email attachment limit.', 400);
  const mimeType = detectedMime(buffer);
  if (!mimeType) throw docError('Stored file is not a supported PDF, JPG, or PNG attachment.', 400);
  return { buffer, mimeType };
}

async function claimDocumentEmailSend(conn, customerId, docId) {
  const claimed = await conn('customer_documents')
    .where({ id: docId, customer_id: customerId }).whereNull('email_send_state').whereNull('emailed_at')
    .update({ email_send_state: 'sending', updated_at: conn.fn.now() }).returning('*');
  if (claimed.length) return claimed[0];
  const fresh = await conn('customer_documents').where({ id: docId, customer_id: customerId }).first('email_send_state', 'emailed_at');
  if (!fresh) throw docError('Document not found.', 404);
  throw docError(emailConflictMessage(fresh.email_send_state || 'sent'), 409);
}

async function verifyOwnershipAndRecipientUnderLock(trx, customerId, doc, expectedEmail) {
  // Lock order: customer-comms -> customers FOR SHARE -> customer_documents FOR UPDATE -> customer-email.
  const customer = await trx('customers').where({ id: customerId }).whereNull('deleted_at').forShare().first('id', 'email');
  if (!customer) throw Object.assign(docError('Customer not found.', 404), { preSendAbort: true });
  const liveEmail = String(customer.email || '').trim();
  if (!liveEmail || liveEmail.toLowerCase() !== expectedEmail.toLowerCase()) {
    throw Object.assign(docError('The customer email address changed. Refresh and confirm the updated address before sending.', 409), { preSendAbort: true });
  }
  const liveDoc = await trx('customer_documents').where({ id: doc.id, customer_id: customerId }).forUpdate()
    .first('id', 'customer_id', 'document_type', 's3_key', 'email_send_state', 'emailed_at');
  if (!liveDoc || liveDoc.s3_key !== doc.s3_key || !ALLOWED_UPLOAD_TYPES.includes(liveDoc.document_type)
      || liveDoc.email_send_state !== 'sending' || liveDoc.emailed_at) {
    throw Object.assign(docError('Document changed before sending. Refresh and try again.', 409), { preSendAbort: true });
  }
  await lockCustomerEmail(trx, liveEmail);
  await checkSuppressionOrThrow(liveEmail, doc.id, trx);
}

async function releaseClaimIfPossible(docId, nextState, extraPatch = {}) {
  await db('customer_documents').where({ id: docId, email_send_state: 'sending' })
    .update({ ...extraPatch, email_send_state: nextState, updated_at: db.fn.now() }).catch(() => {});
}

async function persistAcceptedEmail(trx, customerId, docId, to, actorName, messageId) {
  const [updated] = await trx('customer_documents')
    .where({ id: docId, customer_id: customerId, email_send_state: 'sending' }).whereNull('emailed_at')
    .update({
      email_send_state: 'sent', emailed_at: trx.fn.now(), emailed_to: to,
      emailed_by: String(actorName || 'admin').slice(0, 120),
      email_provider_message_id: messageId || null, updated_at: trx.fn.now(),
    }).returning('*');
  if (!updated) throw new Error('accepted_email_row_missing');
  return updated;
}

async function handleDispatchFailure(docId, to, err, { handoffStarted, providerAccepted, acceptedMessageId }) {
  if (!handoffStarted) {
    await releaseClaimIfPossible(docId, null);
    if (err?.preSendAbort) throw err;
    logger.warn(`[customer-documents] pre-handoff failure for doc ${docId} (${err.code || err.name || 'error'})`);
    throw docError('Could not confirm recipient before sending. Nothing was delivered.', 503);
  }
  if (providerAccepted) {
    logger.warn(`[customer-documents] failed to record accepted email for doc ${docId} (${err.code || err.name || 'error'})`);
    await releaseClaimIfPossible(docId, 'uncertain', { emailed_to: to, email_provider_message_id: acceptedMessageId });
    throw docError('Email was accepted by the provider, but recording delivery failed. Check email history before trying again.', 502);
  }
  logger.warn(`[customer-documents] SendGrid send failed for doc ${docId} (status ${err.status || err.code || 'unknown'})`);
  const nextState = isDefinitePreSendOrRejectError(err) ? null : 'uncertain';
  await releaseClaimIfPossible(docId, nextState);
  const msg = nextState === null
    ? 'Email provider rejected the send. Nothing was delivered.'
    : 'Email delivery could not be confirmed. Check email history before trying again.';
  throw docError(msg, 502);
}

async function dispatchDocumentEmail(customerId, doc, to, payload, { actorName, lockCustomer }) {
  await claimDocumentEmailSend(db, customerId, doc.id);
  const state = { handoffStarted: false, providerAccepted: false, acceptedMessageId: null };
  try {
    return await withCustomerCommsLock(db, customerId, async (trx) => {
      // A technician's send: the customer is still on their route, held until the email is on its way.
      if (lockCustomer && !await lockCustomer(trx)) throw Object.assign(docError('Customer not found.', 404), { preSendAbort: true });
      await verifyOwnershipAndRecipientUnderLock(trx, customerId, doc, to);
      const sendResult = await sendgrid.sendOne({
        to, fromEmail: 'contact@wavespestcontrol.com', fromName: 'Waves Pest Control', replyTo: 'contact@wavespestcontrol.com',
        subject: payload.subject, html: payload.html, text: payload.text, categories: ['customer_document_uploaded'],
        asmGroupId: sendgrid.serviceGroupId(), attachments: payload.attachments, suppressErrorLog: true,
        database: trx, timeoutMs: SEND_TIMEOUT_MS,
        providerBoundaryCheck: async () => { await verifyOwnershipAndRecipientUnderLock(trx, customerId, doc, to); state.handoffStarted = true; return { ok: true }; },
      });
      state.providerAccepted = true;
      state.acceptedMessageId = sendResult?.messageId || null;
      const updated = await persistAcceptedEmail(trx, customerId, doc.id, to, actorName, state.acceptedMessageId);
      return { sendResult, updated };
    });
  } catch (err) { return await handleDispatchFailure(doc.id, to, err, state); } finally {
    // SendGrid accepted it, even when saving that on the document failed. After the transaction: no lock is held here.
    if (state.providerAccepted) {
      await recordUploadedFileEmail({
        template: CUSTOMER_DOCUMENT_EMAIL, documentId: doc.id, customerId, to, subject: payload.subject, messageId: state.acceptedMessageId,
      });
    }
  }
}

async function emailCustomerDocument(customerId, docId, { expectedEmail, actorName, adminId, actorType = 'admin', lockCustomer = null } = {}) {
  if (!featureGates.customerDocUploadEmailLive()) throw docError('Customer document emails are turned off.', 403);
  const { customer, doc, to } = await loadValidatedEmailTarget(customerId, docId, expectedEmail);
  await checkSuppressionOrThrow(to, docId);
  if (!sendgrid.isConfigured()) throw docError('Email delivery is not configured.', 503);
  const { buffer, mimeType } = await loadAttachmentBuffer(doc.s3_key, docId);

  const payload = buildCustomerDocumentEmail(doc, customer, buffer, mimeType);
  const { sendResult, updated } = await dispatchDocumentEmail(customerId, doc, to, payload, { actorName, lockCustomer });
  await recordAuditEvent({
    actor_type: actorType, actor_id: adminId || null, action: 'customer_document.emailed',
    resource_type: 'customer_documents', resource_id: docId,
    metadata: { customerId, documentType: doc.document_type, providerMessageId: sendResult?.messageId || null },
  }).catch(() => {});
  return serializeCustomerDocument(updated);
}

module.exports = {
  MAX_FILE_BYTES, ALLOWED_UPLOAD_TYPES, DOCUMENT_TYPE_LABELS, UPLOAD_KEY_PREFIX,
  validateUploadFile, validateDocumentType, parseDocumentDateIso, serializeCustomerDocument,
  listCustomerDocuments, uploadCustomerDocument, getCustomerDocumentDownloadUrl,
  deleteCustomerDocument, buildCustomerDocumentEmail, emailCustomerDocument,
};
