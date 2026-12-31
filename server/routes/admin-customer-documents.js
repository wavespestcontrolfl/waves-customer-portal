const express = require('express');
const multer = require('multer');
const db = require('../models/db');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const featureGates = require('../config/feature-gates');
const docs = require('../services/customer-documents');
const { isTechnicianRequest, ownCustomerOnly } = require('../services/technician-visit-scope');
const { documentsForTechnician, downloadUrl, mayUseFile } = require('../services/customers/tech-customer-documents');
const { lockVisitedHome } = require('../services/customers/tech-customer-home');

// Customer document uploads and separate dark-gated email delivery. A technician reads, opens and emails the files of a customer
// on their route (owner 2026-12-30); uploading and removing stay with the office.
// Mounted at /api/admin/customers/:customerId/documents.
const router = express.Router({ mergeParams: true });
router.use(adminAuthenticate, requireTechOrAdmin);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: docs.MAX_FILE_BYTES, files: 1 } });

router.use(async (req, res, next) => {
  try {
    const { customerId } = req.params;
    if (!UUID_RE.test(customerId)) return res.status(404).json({ error: 'Customer not found' });
    const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first('id');
    return customer ? next() : res.status(404).json({ error: 'Customer not found' });
  } catch (err) {
    return next(err);
  }
});

router.param('docId', (req, res, next, docId) => (
  UUID_RE.test(docId) ? next() : res.status(404).json({ error: 'Document not found' })
));

function receiveFile(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'The file is larger than 7 MB.' });
    if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({ error: 'Upload one file in the "file" field.' });
    }
    return next(err);
  });
}

async function ownFileOnly(req, res, next) {
  try {
    if (!isTechnicianRequest(req) || await mayUseFile(req, req.params.customerId, req.params.docId)) return next();
    return res.status(404).json({ error: 'Document not found' });
  } catch (err) { return next(err); }
}

const sendErr = (err, res, next) => (err?.isOperational && err.status ? res.status(err.status).json({ error: err.message }) : next(err));
const actorOf = (req) => req.technician?.name || req.technician?.email || req.technicianId || 'admin';

router.get('/', ownCustomerOnly, async (req, res, next) => {
  try {
    const page = { limit: req.query.limit, offset: req.query.offset };
    const list = isTechnicianRequest(req)
      ? await documentsForTechnician(req, req.params.customerId, page)
      : { documents: await docs.listCustomerDocuments(req.params.customerId, page) };
    res.json({ ...list, emailEnabled: featureGates.customerDocUploadEmailLive() });
  } catch (err) { sendErr(err, res, next); }
});

router.post('/', requireAdmin, receiveFile, async (req, res, next) => {
  try {
    const document = await docs.uploadCustomerDocument(req.params.customerId, {
      file: req.file, documentType: req.body?.documentType ?? req.body?.document_type,
      title: req.body?.title, description: req.body?.description,
      documentDate: req.body?.documentDate ?? req.body?.document_date,
      uploadedBy: actorOf(req), adminId: req.technicianId || null,
    });
    res.status(201).json({ document });
  } catch (err) { sendErr(err, res, next); }
});

router.get('/:docId/download-url', ownCustomerOnly, ownFileOnly, async (req, res, next) => {
  try { res.json(await downloadUrl(req, req.params.customerId, req.params.docId)); }
  catch (err) { sendErr(err, res, next); }
});

router.delete('/:docId', requireAdmin, async (req, res, next) => {
  try { res.json(await docs.deleteCustomerDocument(req.params.customerId, req.params.docId, { adminId: req.technicianId || null })); }
  catch (err) { sendErr(err, res, next); }
});

router.post('/:docId/email', ownCustomerOnly, ownFileOnly, async (req, res, next) => {
  try {
    const document = await docs.emailCustomerDocument(req.params.customerId, req.params.docId, {
      expectedEmail: req.body?.expectedEmail, actorName: actorOf(req), adminId: req.technicianId || null,
      ...(isTechnicianRequest(req) ? { actorType: 'technician', lockCustomer: (trx) => lockVisitedHome(trx, req, req.params.customerId) } : {}),
    });
    res.json(isTechnicianRequest(req) ? { ok: true } : { ok: true, document });
  } catch (err) { sendErr(err, res, next); }
});

module.exports = router;
