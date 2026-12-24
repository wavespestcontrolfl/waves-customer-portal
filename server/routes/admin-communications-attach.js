/**
 * Outbound SMS/MMS attachment upload.
 *
 * Splits off admin-communications.js so the file stays focused. Flow:
 *   1. Admin UI picks images → POSTs multipart to /attach
 *   2. Handler uploads each to S3 under `sms-attachments/<ts>-<file>`
 *   3. Returns a presigned GET URL for each; the composer stashes them and
 *      passes them back to POST /admin/communications/sms as `mediaUrls`
 *   4. TwilioService.sendSMS forwards to Twilio, which fetches the media
 *      before delivery.
 *
 * Presigned URLs expire in 24h — Twilio fetches within seconds of the API
 * call, so that window is plenty. S3 was chosen because the receipt-upload
 * pipeline (admin-job-expenses.js) already wires it and Twilio MMS requires
 * a publicly fetchable URL anyway (Railway volume would need a new proxy).
 *
 * Size cap: 5MB per file, max 10 files per message — Twilio MMS allows up to
 * 10 mediaUrls per message. Twilio also caps a message at 5MB total across all
 * media (not per file); that aggregate budget is enforced at send time in the
 * /sms route (and pre-flighted client-side in the composer).
 *
 * Mimetype allowlist is images only for v1 — PDFs deliver inconsistently
 * across carriers, audio notes have higher friction than value.
 */
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const config = require('../config');
const { createAttachmentToken } = require('../services/sms-media');

// Technicians text photos too (owner 2026-12-23). An upload reaches no one: each send route decides who may be texted.
router.use(adminAuthenticate, requireTechOrAdmin);

const MAX_PER_MESSAGE = 10;
const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5MB per Twilio MMS
const ALLOWED_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
]);
const PREFIX = 'sms-attachments/';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_PER_MESSAGE },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIMES.has(file.mimetype)) {
      cb(new Error(`Unsupported file type: ${file.mimetype}`));
      return;
    }
    cb(null, true);
  },
});

const s3 = new S3Client({
  region: config.s3?.region,
  credentials: config.s3?.accessKeyId
    ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey }
    : undefined,
});

const uploadAttachments = upload.array('attachments', MAX_PER_MESSAGE);

function runUpload(req, res) {
  return new Promise((resolve, reject) => {
    uploadAttachments(req, res, (err) => (err ? reject(err) : resolve()));
  });
}

router.post('/attach', async (req, res, next) => {
  try {
    await runUpload(req, res);
    if (!config.s3?.bucket) return res.status(500).json({ error: 'S3 not configured' });
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No files provided' });
    }

    const results = [];
    for (const file of req.files) {
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      const key = `${PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`;
      await s3.send(new PutObjectCommand({
        Bucket: config.s3.bucket,
        Key: key,
        Body: file.buffer,
        ContentType: file.mimetype,
      }));
      const url = await getSignedUrl(
        s3,
        new GetObjectCommand({ Bucket: config.s3.bucket, Key: key }),
        { expiresIn: 24 * 60 * 60 }, // 24h — Twilio fetches within seconds
      );
      results.push({
        url,
        key,
        fileName: file.originalname,
        size: file.size,
        mimeType: file.mimetype,
        attachmentToken: createAttachmentToken({ key, size: file.size, mimeType: file.mimetype }),
      });
    }

    logger.info(`[sms-attach] Uploaded ${results.length} file(s), total ${req.files.reduce((s, f) => s + f.size, 0)} bytes`);
    res.json({ attachments: results });
  } catch (err) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `File exceeds ${MAX_FILE_BYTES / 1024 / 1024}MB limit` });
    }
    if (err.code === 'LIMIT_FILE_COUNT') {
      return res.status(413).json({ error: `Too many files (max ${MAX_PER_MESSAGE})` });
    }
    if (err.message?.startsWith('Unsupported file type')) {
      return res.status(415).json({ error: err.message });
    }
    next(err);
  }
});

module.exports = router;
