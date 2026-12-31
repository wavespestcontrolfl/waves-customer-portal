/**
 * The Documents tab for a technician's own customer (owner 2026-12-30: "the same screens we do, but for their clients"): the
 * agreements the customer was asked to sign and the files the office put in their portal. Neither says which home it is about, so
 * a customer with a home the technician does not visit keeps both with the office. Also left there: Auto Pay authorizations, an
 * agreement someone else signs, and invoices, reports and inspection forms, which have their own pages and payment holds.
 */
const db = require('../../models/db');
const docs = require('../customer-documents');
const { isNonCustomerContract } = require('../../config/contract-third-party');
const { customerCodeRedactor } = require('../customer-code-redactor');
const { lockOwnCustomer } = require('../technician-visit-scope');
const { homesOnRoute } = require('./tech-customer-home');

const FILE_FIELDS = ['id', 'documentType', 'documentTypeLabel', 'title', 'description', 'fileName', 'fileSizeBytes', 'createdAt', 'hasFile',
  'emailSendState', 'emailedAt', 'emailedTo', 'canEmail'];
const FILE_TEXTS = ['title', 'description', 'fileName'];
const AGREEMENT_COLUMNS = {
  id: 'id', contractType: 'contract_type', title: 'title', status: 'status', createdAt: 'created_at', sharedAt: 'shared_at',
  viewedAt: 'viewed_at', signedAt: 'signed_at', cancelledAt: 'cancelled_at', shareTokenExpiresAt: 'share_token_expires_at',
};
const theirs = (file) => docs.ALLOWED_UPLOAD_TYPES.includes(file.documentType);

async function visitsEveryHome(req, customerId, conn = db, options = {}) {
  const homes = await conn('customer_properties').where({ customer_id: customerId, active: true });
  return (await homesOnRoute(req, customerId, homes, conn, options)).length === homes.length;
}
// Both rules asked again inside a send, with the customer and the visits held until it is on its way.
const lockOwnDocuments = async (trx, req, customerId) => await lockOwnCustomer(trx, req, customerId) && visitsEveryHome(req, customerId, trx, { lock: true });

async function documentsForTechnician(req, customerId, page) {
  if (!await visitsEveryHome(req, customerId)) return { documents: [], agreements: [], withOffice: true };
  const [hide, files, contracts] = await Promise.all([
    customerCodeRedactor(db, customerId),
    docs.listCustomerDocuments(customerId, page),
    db('customer_contracts').where({ customer_id: customerId, contract_type: 'document_template' })
      .orderBy('created_at', 'desc').limit(20).select(...Object.values(AGREEMENT_COLUMNS), 'recipient_type'),
  ]);
  return {
    documents: files.filter(theirs).map((file) => Object.fromEntries(FILE_FIELDS.map((field) => [field, FILE_TEXTS.includes(field) ? hide(file[field]) : file[field]]))),
    agreements: contracts.filter((row) => !isNonCustomerContract(row))
      .map((row) => Object.fromEntries(Object.entries(AGREEMENT_COLUMNS).map(([field, column]) => [field, field === 'title' ? hide(row.title) : row[column]]))),
  };
}

// One file by its id: false when it is not on the list above.
async function mayUseFile(req, customerId, docId) {
  const row = await db('customer_documents').where({ id: docId, customer_id: customerId }).first();
  return Boolean(row) && theirs(docs.serializeCustomerDocument(row)) && visitsEveryHome(req, customerId);
}

module.exports = { documentsForTechnician, mayUseFile, lockOwnDocuments };
