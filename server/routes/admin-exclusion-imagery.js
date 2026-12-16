'use strict';

// Staff Exclusion Studio imagery & entry-point photo upload routes ($0, zero Vision AI calls).
//   POST /api/admin/exclusion-imagery       -> georeferenced 4-county/USGS aerial + non-billable starter wall outline + $0 Street View/Look Around links
//   POST /api/admin/exclusion-imagery/photo -> uploads one compressed JPEG proof photo to S3 under service-photos/exclusion-studio/<estimateId>/<uuid>.jpg
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const db = require('../models/db');
const config = require('../config');
const logger = require('../services/logger');
const { clampCropMeters, countyKey, fetchGeoreferencedAerial, buildReferenceLinks } = require('../services/roof-imagery-geometry');
const { fetchStarterFootprint } = require('../services/exclusion-starter-footprint');

const router = express.Router();
router.use(adminAuthenticate, requireAdmin);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isCoord = (v, limit) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= limit;
const upload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: 10 * 1024 * 1024 } });
const s3 = new S3Client({
  region: config.s3?.region,
  credentials: config.s3?.accessKeyId ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey } : undefined,
});

router.post('/', async (req, res, next) => {
  try {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    if (!isCoord(b.lat, 90) || !isCoord(b.lng, 180)) {
      return res.status(400).json({ error: 'lat and lng are required finite coordinates' });
    }
    const cropMeters = clampCropMeters(b.crop_meters);
    const county = b.county ? String(b.county) : '';
    const referenceLinks = buildReferenceLinks(b.lat, b.lng);
    const aerial = await fetchGeoreferencedAerial(b.lat, b.lng, county, { cropMeters, requestMeta: true, allowFallback: true });
    if (!aerial) {
      return res.json({ status: 'white_canvas', image_url: null, imagery_meta: null, starter_footprint: null, reference_links: referenceLinks });
    }
    const starterFootprint = b.include_footprint !== false ? await fetchStarterFootprint(b.lat, b.lng, county, aerial.frame) : null;
    logger.info(`[admin-exclusion-imagery] status=ok county=${countyKey(county) || 'other'} source=${aerial.source} footprint=${Boolean(starterFootprint)}`);
    return res.json({
      status: 'ok',
      image_url: aerial.imageUrl,
      imagery_meta: { source: aerial.source, year: aerial.year, label: aerial.label, resolutionM: aerial.resolutionM, fallbackUsed: aerial.fallbackUsed, frame: aerial.frame },
      starter_footprint: starterFootprint,
      reference_links: referenceLinks,
    });
  } catch (err) {
    logger.error(`[admin-exclusion-imagery] failed: ${err.message}`);
    return next(err);
  }
});

router.post('/photo', (req, res, next) => {
  upload.single('photo')(req, res, (err) => {
    if (!err) return next();
    return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Photo must be 10 MB or smaller' : 'Upload one image in the photo field' });
  });
}, async (req, res, next) => {
  try {
    const estimateId = String(req.body?.estimateId || '').trim().toLowerCase();
    if (!UUID_RE.test(estimateId)) return res.status(400).json({ error: 'Valid estimateId is required' });
    if (!req.file?.buffer?.length) return res.status(400).json({ error: 'Photo file is required' });
    if (!config.s3?.bucket) return res.status(503).json({ error: 'Photo storage is not configured' });
    const estimate = await db('estimates').where({ id: estimateId }).first('id');
    if (!estimate) return res.status(404).json({ error: 'Estimate not found' });
    const jpeg = await sharp(req.file.buffer, { limitInputPixels: 25_000_000 }).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
    const photoId = crypto.randomUUID();
    const photoKey = `service-photos/exclusion-studio/${estimateId}/${photoId}.jpg`;
    await s3.send(new PutObjectCommand({ Bucket: config.s3.bucket, Key: photoKey, Body: jpeg, ContentType: 'image/jpeg' }));
    const photoUrl = await getSignedUrl(s3, new GetObjectCommand({ Bucket: config.s3.bucket, Key: photoKey }), { expiresIn: 15 * 60 });
    return res.json({ photoKey, photoUrl });
  } catch (err) {
    logger.warn(`[admin-exclusion-imagery] photo upload failed: ${err.message}`);
    return res.status(400).json({ error: 'Could not process photo image' });
  }
});

module.exports = router;
