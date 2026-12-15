const express = require('express');
const multer = require('multer');
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const featureGates = require('../config/feature-gates');
const docs = require('../services/customer-documents');

// Admin-only customer document uploads and separate dark-gated email delivery.
// Mounted at /api/admin/customers/:customerId/documents.
const router = express.Router({ mergeParams: true });
router.use(adminAuthenticate, requireAdmin);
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

const sendErr = (err, res, next) => (err?.isOperational && err.status ? res.status(err.status).json({ error: err.message }) : next(err));
const actorOf = (req) => req.technician?.name || req.technician?.email || req.technicianId || 'admin';

router.get('/', async (req, res, next) => {
  try {
    const documents = await docs.listCustomerDocuments(req.params.customerId, {
      limit: req.query.limit,
      offset: req.query.offset,
    });
    res.json({ documents, emailEnabled: featureGates.customerDocUploadEmailLive() });
  } catch (err) { sendErr(err, res, next); }
});

router.post('/', receiveFile, async (req, res, next) => {
  try {
    const document = await docs.uploadCustomerDocument(req.params.customerId, {
      file: req.file,
      documentType: req.body?.documentType ?? req.body?.document_type,
      title: req.body?.title,
      description: req.body?.description,
      documentDate: req.body?.documentDate ?? req.body?.document_date,
      uploadedBy: actorOf(req),
      adminId: req.technicianId || null,
    });
    res.status(201).json({ document });
  } catch (err) { sendErr(err, res, next); }
});

router.get('/:docId/download-url', async (req, res, next) => {
  try { res.json(await docs.getCustomerDocumentDownloadUrl(req.params.customerId, req.params.docId)); }
  catch (err) { sendErr(err, res, next); }
});

router.delete('/:docId', async (req, res, next) => {
  try { res.json(await docs.deleteCustomerDocument(req.params.customerId, req.params.docId, { adminId: req.technicianId || null })); }
  catch (err) { sendErr(err, res, next); }
});

router.post('/:docId/email', async (req, res, next) => {
  try {
    const document = await docs.emailCustomerDocument(req.params.customerId, req.params.docId, {
      expectedEmail: req.body?.expectedEmail,
      actorName: actorOf(req),
      adminId: req.technicianId || null,
    });
    res.json({ ok: true, document });
  } catch (err) { sendErr(err, res, next); }
});

module.exports = router;
