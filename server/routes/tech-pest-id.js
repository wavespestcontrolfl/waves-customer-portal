/**
 * /api/tech/pest-id — Field Tech Hub 1-tap Bug Snap-to-ID (owner 2026-11-28).
 *
 * Behind GATE_TECH_FIELD_PHOTO_ID (dark by default, ~$0.002/photo when flipped).
 * Reuses server/services/pest-identification.js (Gemini-first vision) and never
 * sends customer messages or writes customer records.
 */
const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { techFieldPhotoIdLive } = require('../config/feature-gates');
const { identifyPest, buildPestReportContract } = require('../services/pest-identification');
const logger = require('../services/logger');

router.use(adminAuthenticate, requireTechOrAdmin);

const MAX_PHOTOS = 3;
const MAX_BASE64_CHARS = 8 * 1024 * 1024;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

function normalizePhotos(rawPhotos) {
  if (!Array.isArray(rawPhotos) || !rawPhotos.length) {
    return { error: 'Attach at least 1 photo to identify.' };
  }
  if (rawPhotos.length > MAX_PHOTOS) {
    return { error: `Attach at most ${MAX_PHOTOS} photos per check.` };
  }
  const photos = [];
  for (const item of rawPhotos) {
    const data = typeof item?.data === 'string' ? item.data.trim() : '';
    const mimeType = typeof item?.mimeType === 'string' ? item.mimeType.trim().toLowerCase() : 'image/jpeg';
    if (!data || data.length > MAX_BASE64_CHARS) {
      return { error: 'Each photo must be a valid image under 6 MB.' };
    }
    if (!ALLOWED_MIME.has(mimeType)) {
      return { error: 'Unsupported photo format. Use JPEG, PNG, WebP, or HEIC.' };
    }
    photos.push({ data, mimeType });
  }
  return { photos };
}

// POST /api/tech/pest-id
router.post('/', async (req, res, next) => {
  if (!techFieldPhotoIdLive()) {
    return res.status(404).json({ enabled: false, error: 'Field photo ID is not enabled.' });
  }
  const parsed = normalizePhotos(req.body?.photos);
  if (parsed.error) return res.status(400).json({ error: parsed.error });

  try {
    const result = await identifyPest(parsed.photos);
    if (!result || !result.ok) {
      return res.status(503).json({ error: 'Photo identification is temporarily unavailable. Use the visual key or text Adam.' });
    }
    const contract = buildPestReportContract(result);
    const isTermite = contract.identification?.category === 'termite'
      || /termite/i.test(String(contract.identification?.label || ''));

    return res.json({
      ok: true,
      identification: contract.identification,
      safety: contract.safety,
      urgency: contract.urgency,
      service: contract.service,
      observations: contract.observations,
      distinguishing_features: contract.distinguishing_features,
      alternate_slugs: contract.alternate_slugs,
      fieldGuidance: isTermite
        ? 'Inspection confirms: never quote or promise termite treatment from a photo alone.'
        : 'Confirm on site against Waves protocol card before applying.',
    });
  } catch (err) {
    const code = String((err && (err.code || err.name)) || 'error');
    logger.error(`[tech-pest-id] failed (${code})`);
    const safe = new Error('Field photo identification failed');
    safe.isOperational = true;
    safe.statusCode = 500;
    safe.code = code;
    return next(safe);
  }
});

module.exports = router;
