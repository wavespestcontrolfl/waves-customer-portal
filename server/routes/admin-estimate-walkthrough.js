'use strict';

/**
 * Admin CRUD & explicit publish routes for estimate walkthrough photos
 * (GATE_ESTIMATE_PHOTO_WALKTHROUGH, dark by default).
 *
 *   GET    /api/admin/estimates/:id/walkthrough-photos
 *   POST   /api/admin/estimates/:id/walkthrough-photos             multipart: photo (single file <= 10 MB)
 *   PUT    /api/admin/estimates/:id/walkthrough-photos/order
 *   POST   /api/admin/estimates/:id/walkthrough-photos/publish     publish reviewed photos on sent/viewed estimate (no SMS/email)
 *   PATCH  /api/admin/estimates/:id/walkthrough-photos/:photoId
 *   DELETE /api/admin/estimates/:id/walkthrough-photos/:photoId
 *
 * Admin only; auth and dark gate both run BEFORE multer buffers any upload.
 */

const express = require('express');
const multer = require('multer');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const {
  MAX_UPLOAD_BYTES, walkthroughPhotosEnabled, listWalkthroughPhotos, uploadWalkthroughPhoto,
  updateWalkthroughPhoto, reorderWalkthroughPhotos, deleteWalkthroughPhoto, publishWalkthroughPhotos,
} = require('../services/estimate-walkthrough-photos');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });
const gateOn = (req, res, next) => (walkthroughPhotosEnabled() ? next() : res.status(404).json({ enabled: false, error: 'Not enabled' }));
const adminOnly = [adminAuthenticate, requireAdmin, gateOn];

function readSinglePhoto(req, res, next) {
  upload.single('photo')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Photo exceeds the 10 MB limit.' });
    return res.status(400).json({ error: 'The photo upload could not be read.' });
  });
}

function handleError(err, res, next, context) {
  if (err?.isOperational) return res.status(err.statusCode || 400).json({ error: err.message });
  logger.error(`[admin-estimate-walkthrough] ${context} failed: ${err.message}`);
  return next(err);
}

router.get('/:id/walkthrough-photos', ...adminOnly, async (req, res, next) => {
  try {
    return res.json(await listWalkthroughPhotos(req.params.id));
  } catch (err) {
    return handleError(err, res, next, 'list');
  }
});

router.post('/:id/walkthrough-photos', ...adminOnly, readSinglePhoto, async (req, res, next) => {
  try {
    if (!req.file?.buffer) {
      return res.status(400).json({ error: 'Select a photo to upload.' });
    }
    const photo = await uploadWalkthroughPhoto({
      estimateId: req.params.id,
      buffer: req.file.buffer,
      serviceKey: req.body?.serviceKey,
      title: req.body?.title,
      finding: req.body?.finding,
      protocolNote: req.body?.protocolNote,
      actorId: req.technicianId || null,
    });
    return res.status(201).json({ photo });
  } catch (err) {
    return handleError(err, res, next, 'upload');
  }
});

router.put('/:id/walkthrough-photos/order', ...adminOnly, async (req, res, next) => {
  try {
    const result = await reorderWalkthroughPhotos({
      estimateId: req.params.id,
      photoIds: req.body?.photoIds,
    });
    return res.json(result);
  } catch (err) {
    return handleError(err, res, next, 'reorder');
  }
});

router.post('/:id/walkthrough-photos/publish', ...adminOnly, async (req, res, next) => {
  try {
    const result = await publishWalkthroughPhotos(req.params.id);
    return res.json(result);
  } catch (err) {
    return handleError(err, res, next, 'publish');
  }
});

router.patch('/:id/walkthrough-photos/:photoId', ...adminOnly, async (req, res, next) => {
  try {
    const photo = await updateWalkthroughPhoto({
      estimateId: req.params.id,
      photoId: req.params.photoId,
      patch: req.body || {},
    });
    return res.json({ photo });
  } catch (err) {
    return handleError(err, res, next, 'update');
  }
});

router.delete('/:id/walkthrough-photos/:photoId', ...adminOnly, async (req, res, next) => {
  try {
    const result = await deleteWalkthroughPhoto({
      estimateId: req.params.id,
      photoId: req.params.photoId,
    });
    return res.json(result);
  } catch (err) {
    return handleError(err, res, next, 'delete');
  }
});

module.exports = router;
