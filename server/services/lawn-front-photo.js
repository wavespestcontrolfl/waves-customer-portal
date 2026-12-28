'use strict';

/**
 * The front yard photo of a regular lawn visit that is finished by voice (owner "Yes" 2026-12-28, GATE_IB_COMPLETE_LAWN). The
 * first photo from his glasses is the front yard: its read starts when it arrives, so the findings are there when he finishes.
 * The read is the lawn assessment route's own handler in its pre-spray mode: one model call, no referee. It is paid, so a
 * visit gets one, and another only when the first gave nothing. Photos and findings never go to the log.
 */
const { createHash } = require('crypto');
const sharp = require('sharp');
const db = require('../models/db');
const logger = require('./logger');
const { ibCompleteLawnLive } = require('../config/feature-gates');

const LONGEST_SIDE = 1600; // as the lawn sheet sends its photos
const READ_TAKES = '2 minutes';
const FROM_GLASSES = /^glasses[-.]/;
const reading = new Set();
// The assessment's photo carries the bytes it was read from in its name, so the same photo sent again is known.
const nameOf = (buffer) => `glasses-front-${createHash('sha256').update(buffer).digest('hex')}.jpg`;

const latest = (visitId) => db('lawn_assessments').where({ service_id: visitId }).orderBy('created_at', 'desc').first('id', 'confirmed_by_tech');
const runs = () => require('./lawn-visit-runs');

async function wantsRead(visitId) {
  const visit = await require('./lawn-fast-complete').resolveLawnFastEligibility(visitId, db);
  if (!visit.ok || visit.reason || visit.visitType !== 'recurring') return null;
  const before = await latest(visitId);
  const read = before && (before.confirmed_by_tech || (await runs().loadRun(before.id, db))?.status === 'complete');
  return read ? null : visit.svc;
}

// The assessment keeps its own copy and the report shows it, so the waiting copy would be the same photo twice.
async function dropWaitingCopy(assessmentId, { visitId, photoId, actor, buffer }) {
  const kept = await db('lawn_assessment_photos').where({ assessment_id: assessmentId }).whereNot('s3_key', 'like', 'pending/%').first('id');
  if (!kept) return;
  await db('lawn_assessment_photos').where({ id: kept.id }).update({ filename: nameOf(buffer) });
  await require('./service-photos').deleteStagedServicePhoto({ scheduledServiceId: visitId, photoId, actor });
}

async function read({ visitId, photoId, actor, buffer }) {
  const visit = await wantsRead(visitId);
  if (!visit) return;
  const jpeg = await sharp(buffer).rotate().resize(LONGEST_SIDE, LONGEST_SIDE, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  const assess = require('../routes/admin-lawn-assessment').stack.find((layer) => layer.route?.path === '/assess').route.stack.at(-1).handle;
  const { status, body } = await require('./glasses-commands').answerOf(assess, {
    ...actor,
    body: { customerId: visit.customer_id, serviceId: visitId, preSpray: true, photos: [{ data: jpeg.toString('base64'), mimeType: 'image/jpeg', zone: 'front' }] },
  });
  if (status >= 400) throw Object.assign(new Error('the photo was not read'), { code: `status_${status}` });
  if (body.assessment?.id) await dropWaitingCopy(body.assessment.id, { visitId, photoId, actor, buffer });
}

async function readOnce(photo) {
  if (reading.has(photo.visitId)) return;
  reading.add(photo.visitId);
  try {
    await read(photo);
  } catch (err) {
    logger.warn(`[lawn-front-photo] not read (${err.code || err.name || 'error'})`);
  } finally {
    reading.delete(photo.visitId);
  }
}

const alreadyRead = (photo) => db('lawn_assessment_photos as p').join('lawn_assessments as a', 'a.id', 'p.assessment_id')
  .where({ 'a.service_id': photo.scheduledServiceId, 'p.filename': nameOf(photo.buffer) }).first('p.id', 'p.s3_key', 'p.created_at');

/** Saves a photo on its visit. One from the glasses, on an open regular lawn visit, is then read; nobody waits for that. */
async function uploadVisitPhoto(photo) {
  const fromGlasses = FROM_GLASSES.test(photo.originalName);
  const kept = fromGlasses && await alreadyRead(photo);
  if (kept) return { staged: true, photo: { ...kept, photo_type: 'progress', caption: null, sort_order: 0 } };
  const saved = await require('./service-photos').uploadServicePhotoForVisit(photo);
  if (saved.staged && fromGlasses && ibCompleteLawnLive()) {
    void readOnce({ visitId: photo.scheduledServiceId, photoId: saved.photo.id, actor: photo.actor, buffer: photo.buffer });
  }
  return saved;
}

async function stillReading(visitId) {
  return !!await db('scheduled_service_photo_staging').where({ scheduled_service_id: visitId })
    .where('created_at', '>', db.raw(`now() - interval '${READ_TAKES}'`)).first('id');
}

/** What the photo of this visit shows: { id, seen: [names] }, or { asks } while there is nothing to tell. No `seen` = confirmed on the sheet without a read. */
async function photoOf(visitId, { id, confirmed }) {
  const run = id ? await runs().loadRun(id, db) : null;
  if (!confirmed && run?.status !== 'complete') {
    return { asks: await stillReading(visitId) ? 'to wait a minute, the front yard photo is still being checked' : 'for a photo of the front yard, then to say it again a minute later' };
  }
  if (run?.status !== 'complete') return { id };
  const { NO_STRESS_LABEL } = require('./lawn-visit-result');
  const found = [...(run.reviewed_findings || run.findings || []), ...(run.added_details || [])].filter((finding) => finding.keep !== false);
  return { id, seen: [...new Set(found.map((finding) => finding.label || finding.name))].filter((name) => name && name !== NO_STRESS_LABEL) };
}

/** His yes to what the photo shows, as Confirm photos on the lawn sheet saves it. Once: a confirmed photo stays as it is. Other visits have none. */
async function confirmPhoto(assessmentId, technicianId) {
  if (!assessmentId) return;
  // Confirmed on the sheet: nothing is left to confirm, and an older one has no run at all.
  if ((await db('lawn_assessments').where({ id: assessmentId }).first('confirmed_by_tech'))?.confirmed_by_tech) return;
  const run = await runs().loadRun(assessmentId, db);
  const { alreadyConfirmed } = await runs().confirmRun({
    assessmentId,
    technicianId,
    review: { reviewedFindings: (run?.findings || []).map((finding) => ({ finding_id: finding.finding_id, keep: true })), addedDetails: [] },
    propertyHistoryEnabled: require('../config/feature-gates').gateEnvValue('GATE_LAWN_PROPERTY_HISTORY'),
  }, db);
  if (alreadyConfirmed) return;
  // The rest of a confirmation (weather, advice) as the route starts it; its own recovery run picks up what fails here.
  void require('./lawn-visit-delivery').deliverConfirmedAssessment({ assessmentId })
    .catch((err) => logger.warn(`[lawn-front-photo] delivery waits for recovery (${err.code || err.name || 'error'})`));
}

module.exports = { uploadVisitPhoto, photoOf, confirmPhoto };
