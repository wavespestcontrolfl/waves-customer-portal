'use strict';

/**
 * Admin CRUD & explicit publish routes for estimate walkthrough photos
 * (GATE_ESTIMATE_PHOTO_WALKTHROUGH, dark by default).
 *
 *   GET    /api/admin/estimates/:id/walkthrough-photos
 *   POST   /api/admin/estimates/:id/walkthrough-photos             multipart: photo (single file <= 10 MB)
 *   PUT    /api/admin/estimates/:id/walkthrough-photos/order
 *   POST   /api/admin/estimates/:id/walkthrough-photos/publish     publish reviewed photos on sent/viewed estimate (no SMS/email)
 *   POST   /api/admin/estimates/:id/walkthrough-photos/analyze     dark-gated Gemini vision caption drafts (GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI)
 *   PATCH  /api/admin/estimates/:id/walkthrough-photos/:photoId
 *   DELETE /api/admin/estimates/:id/walkthrough-photos/:photoId
 *
 * Admin only; auth and dark gate both run BEFORE multer buffers any upload.
 */

const express = require('express');
const multer = require('multer');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const walkthroughService = require('../services/estimate-walkthrough-photos');
const { draftWalkthroughPhotoCaptions } = require('../services/estimate-walkthrough-ai');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: walkthroughService.MAX_UPLOAD_BYTES, files: 1 } });
const gateOn = (req, res, next) => (walkthroughService.walkthroughPhotosEnabled() ? next() : res.status(404).json({ enabled: false, error: 'Not enabled' }));
const aiGateOn = (req, res, next) => (walkthroughService.walkthroughAiEnabled() ? next() : res.status(404).json({ enabled: false, error: 'Not enabled' }));
const adminOnly = [adminAuthenticate, requireAdmin, gateOn];

function readSinglePhoto(req, res, next) {
  upload.single('photo')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Photo exceeds the 10 MB limit.' });
    return res.status(400).json({ error: 'The photo upload could not be read.' });
  });
}

function handleError(err, req, res, context) {
  if (err?.isOperational) return res.status(err.statusCode || 400).json({ error: err.message });
  logger.error(`[admin-estimate-walkthrough] ${context} failed estimate=${req.params?.id || 'n/a'} code=${err?.code || 'error'}`);
  return res.status(500).json({ error: 'Could not complete walkthrough photo request.' });
}

router.get('/:id/walkthrough-photos', ...adminOnly, async (req, res) => {
  try {
    return res.json(await walkthroughService.listWalkthroughPhotos(req.params.id));
  } catch (err) {
    return handleError(err, req, res, 'list');
  }
});

async function captureOriginBeforeUpload(req, res, next) {
  try {
    req.walkthroughUploadOrigin = await walkthroughService.captureUploadOrigin(req.params.id);
    return next();
  } catch (err) {
    return handleError(err, req, res, 'upload-origin');
  }
}

router.post('/:id/walkthrough-photos', ...adminOnly, captureOriginBeforeUpload, readSinglePhoto, async (req, res) => {
  try {
    if (!req.file?.buffer) {
      return res.status(400).json({ error: 'Select a photo to upload.' });
    }
    const body = req.body || {};
    const expectedOrigin = {
      customerId: body.expectedCustomerId,
      customerChanges: body.expectedCustomerChanges,
      address: body.expectedAddress,
    };
    const photo = await walkthroughService.uploadWalkthroughPhoto({
      estimateId: req.params.id,
      buffer: req.file.buffer,
      serviceKey: body.serviceKey,
      title: body.title,
      finding: body.finding,
      protocolNote: body.protocolNote,
      actorId: req.technicianId || null,
      preCapturedOrigin: req.walkthroughUploadOrigin,
      expectedOrigin,
    });
    return res.status(201).json({ photo });
  } catch (err) {
    return handleError(err, req, res, 'upload');
  }
});

router.put('/:id/walkthrough-photos/order', ...adminOnly, async (req, res) => {
  try {
    const result = await walkthroughService.reorderWalkthroughPhotos({
      estimateId: req.params.id,
      photoIds: req.body?.photoIds,
    });
    return res.json(result);
  } catch (err) {
    return handleError(err, req, res, 'reorder');
  }
});

router.post('/:id/walkthrough-photos/publish', ...adminOnly, async (req, res) => {
  try {
    const result = await walkthroughService.publishWalkthroughPhotos(req.params.id);
    if (!result || result.status === 'skipped' || result.status === 'disabled') {
      return res.status(503).json({ error: 'Could not publish walkthrough photos right now. Please try again.' });
    }
    return res.json(result);
  } catch (err) {
    return handleError(err, req, res, 'publish');
  }
});

router.post('/:id/walkthrough-photos/analyze', ...adminOnly, aiGateOn, async (req, res) => {
  try {
    const result = await draftWalkthroughPhotoCaptions({
      estimateId: req.params.id,
      photoIds: req.body?.photoIds,
      actorId: req.technicianId || null,
    });
    return res.json(result);
  } catch (err) {
    return handleError(err, req, res, 'analyze');
  }
});

router.patch('/:id/walkthrough-photos/:photoId', ...adminOnly, async (req, res) => {
  try {
    const photo = await walkthroughService.updateWalkthroughPhoto({
      estimateId: req.params.id,
      photoId: req.params.photoId,
      patch: req.body || {},
    });
    return res.json({ photo });
  } catch (err) {
    return handleError(err, req, res, 'update');
  }
});

router.delete('/:id/walkthrough-photos/:photoId', ...adminOnly, async (req, res) => {
  try {
    const result = await walkthroughService.deleteWalkthroughPhoto({
      estimateId: req.params.id,
      photoId: req.params.photoId,
    });
    return res.json(result);
  } catch (err) {
    return handleError(err, req, res, 'delete');
  }
});

module.exports = router;
