const express = require('express');
const multer = require('multer');
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const CheckDeposits = require('../services/check-deposits');

const router = express.Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: CheckDeposits.MAX_CHECK_PHOTO_BYTES } });

function parseInvoiceIds(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try { const p = JSON.parse(raw); return Array.isArray(p) ? p : [raw]; } catch { return raw.split(',').map((s) => s.trim()).filter(Boolean); }
}

function parseAmountCents(body) {
  const hasCents = body.amountCents != null && body.amountCents !== '';
  const hasAmt = body.amount != null && body.amount !== '';
  if (hasCents === hasAmt) return NaN;
  const raw = hasCents ? body.amountCents : body.amount;
  if (typeof raw !== 'number' && typeof raw !== 'string') return NaN;
  const str = typeof raw === 'string' ? raw.trim() : String(raw);
  if (hasCents) return /^\d+$/.test(str) ? Number(str) : NaN;
  return /^\d+(\.\d{1,2})?$/.test(str) ? Math.round(Number(str) * 100) : NaN;
}

function parseCheckBody(body = {}) {
  const dup = body.allowDuplicateCheck ?? body.allow_duplicate_check;
  return {
    invoiceIds: parseInvoiceIds(body.invoiceIds ?? body.invoice_ids),
    amountCents: parseAmountCents(body),
    checkNumber: body.checkNumber ?? body.check_number ?? null,
    receivedDate: body.receivedDate ?? body.received_date ?? null,
    note: body.note ?? null,
    orphanId: body.orphanId ?? body.orphan_id ?? null,
    customerId: body.customerId ?? body.customer_id ?? null,
    allowDuplicateCheck: dup === true || dup === 'true',
  };
}

function handlePhotoUpload(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  return photoUpload.single('photo')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'Check photo must be 10 MB or smaller' });
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') return res.status(400).json({ error: 'Upload one front check photo in the photo field' });
    return next(err);
  });
}

router.use(adminAuthenticate, requireAdmin);

router.get('/', async (req, res, next) => {
  try { res.json(await CheckDeposits.listCheckDeposits({ limit: req.query.limit })); } catch (err) { next(err); }
});

router.post('/', handlePhotoUpload, async (req, res, next) => {
  try {
    const recordedBy = req.technician?.name || req.technician?.email || req.technicianId || 'admin';
    const check = await CheckDeposits.recordCheckDeposit({ ...parseCheckBody(req.body), photoFile: req.file || null, recordedBy, recordedByTechId: req.technicianId || null });
    res.status(201).json({ ok: true, check });
  } catch (err) {
    if ([400, 404, 409].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

router.get('/:checkDepositId/photo-url', async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.checkDepositId)) return res.status(400).json({ error: 'Invalid check deposit id' });
    const row = await db('check_deposits').where({ id: req.params.checkDepositId }).first('id', 'photo_s3_key');
    if (!row) return res.status(404).json({ error: 'Check deposit not found' });
    res.json({ url: await CheckDeposits.signedCheckPhotoUrl(row), expiresInSeconds: CheckDeposits.CHECK_PHOTO_URL_TTL_SECONDS });
  } catch (err) {
    if ([400, 404].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

router.post('/orphans/:orphanId/dismiss', async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.orphanId)) return res.status(400).json({ error: 'Invalid check deposit review id' });
    res.json(await CheckDeposits.dismissOrphanDeposit(req.params.orphanId, { shownCheckIds: req.body?.checkDepositIds, techId: req.technicianId || null }));
  } catch (err) {
    if (err.statusCode === 404) return res.status(404).json({ error: err.message });
    next(err);
  }
});

router.post('/orphans/:orphanId/match', async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.orphanId)) return res.status(400).json({ error: 'Invalid check deposit review id' });
    res.json(await CheckDeposits.matchOrphanDeposit(req.params.orphanId, { checkDepositIds: req.body?.checkDepositIds, techId: req.technicianId || null }));
  } catch (err) {
    if ([400, 404, 409].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

module.exports = router;
