'use strict';

/**
 * A photo from the glasses while the iPhone is locked (owner "Yes." 2026-12-28, GATE_GLASSES_PHOTOS). It goes on the visit
 * the way the open page puts it there (client/src/lib/glasses-stop-photos.js): waiting on an open visit, never on a
 * finished one, the same bytes once, no more than the page would put on. The pass holder's own visits only, also for an
 * admin: the lock on the visit's row decides (service-photos.js). Neither the photo nor the visit goes to the log.
 */
const db = require('../models/db');
const { uploadServicePhotoForVisit } = require('./service-photos');

const MAX_VISIT_PHOTOS = 10; // MAX_VISIT_PHOTOS in the page's file
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);

const isJpeg = (photo) => Buffer.isBuffer(photo) && photo.subarray(0, 3).equals(JPEG);

/** { saved: true }, or { refused: <status>, error } for a photo that has to stay on the phone. */
async function save({ tech }, { visitId, takenAt, photo }) {
  const [{ count }] = await db('scheduled_service_photo_staging').where({ scheduled_service_id: visitId }).count('* as count');
  if (Number(count) >= MAX_VISIT_PHOTOS) return { refused: 409, error: 'The visit has no room for another photo' };
  try {
    await uploadServicePhotoForVisit({
      scheduledServiceId: visitId,
      actor: { techRole: 'technician', technicianId: tech.id },
      openVisitOnly: true,
      buffer: photo,
      originalName: 'glasses.jpg',
      mimeType: 'image/jpeg',
      capturedAt: takenAt,
    });
    return { saved: true };
  } catch (err) {
    if (err.isOperational) return { refused: 409, error: err.message };
    throw err;
  }
}

module.exports = { isJpeg, save };
