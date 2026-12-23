'use strict';
/**
 * Lawn photo progression (the slider's photos), same-light baseline selection, 2400px display
 * key preference, gated Method A light-matched URL resolution, and Visit-1
 * front reference lookup for field capture (owner 2026-12-03).
 */
const { lightsCompatible } = require('./lawn-lighting');
const shotList = require('./lawn-photo-shots');
const { formatETTime } = require('../utils/datetime-et');

const LIGHT_LABELS = Object.freeze({
  full_sun: 'Full sun',
  mixed_sun_shade: 'Sun & shadows',
  overcast: 'Overcast',
  open_shade: 'Shade',
  low_light: 'Low light',
});
const KNOWN_PAIR_LIGHTS = new Set(['full_sun', 'mixed_sun_shade', 'overcast', 'open_shade']);
const lightLabelOf = (light) => LIGHT_LABELS[light] || null;

function formatPhotoTimeEt(takenAt) {
  if (!takenAt) return null;
  const d = takenAt instanceof Date ? takenAt : new Date(takenAt);
  if (!Number.isFinite(d.getTime())) return null;
  try { return formatETTime(d); } catch { return null; }
}

function preferredPhotoS3Key(photo) {
  const displayKey = photo?.display_s3_key;
  if (displayKey && !String(displayKey).startsWith('pending/')) return displayKey;
  const key = photo?.s3_key;
  return key && !String(key).startsWith('pending/') ? key : null;
}

function lightMatchedPhotoS3Key(photo, lightMatchLive = false) {
  if (!lightMatchLive) return null;
  const key = photo?.light_matched_s3_key;
  return key && !String(key).startsWith('pending/') ? key : null;
}

function pickBaselineFrontPhoto(photos = []) {
  const list = Array.isArray(photos) ? photos : [];
  const front = list.find((p) => String(p?.zone || '').trim().toLowerCase() === 'front' && preferredPhotoS3Key(p));
  return front || list.find((p) => !shotList.isDetailShot(p?.zone) && preferredPhotoS3Key(p)) || null;
}

/** Which earlier photo opens on the left: the earliest one taken in light like this visit's, else the earliest. */
function chooseDefaultBeforeIndex(frames) {
  if (!Array.isArray(frames) || frames.length < 3) return 0;
  const latest = frames[frames.length - 1];
  if (!KNOWN_PAIR_LIGHTS.has(latest?.light)) return 0;
  const matchIdx = frames.slice(0, -1).findIndex((f) => lightsCompatible(f.light, latest.light));
  return matchIdx >= 0 ? matchIdx : 0;
}

function toYmd(val) {
  if (!val) return null;
  return (val instanceof Date ? val.toISOString() : String(val)).slice(0, 10) || null;
}

// "Oct 28", with the year when it is not the newest photo's year.
const frameLabel = (date, latestDate) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {
  month: 'short', day: 'numeric', ...(date.slice(0, 4) === latestDate.slice(0, 4) ? {} : { year: 'numeric' }), timeZone: 'UTC',
});

async function signFrame({ photo, date, light }, { signUrl, lightMatchLive, latestDate }) {
  const key = preferredPhotoS3Key(photo);
  const originalUrl = key ? await signUrl(key) : null;
  if (!originalUrl) return null;
  const lmKey = lightMatchedPhotoS3Key(photo, lightMatchLive);
  const lightMatchedUrl = lmKey ? await signUrl(lmKey) : null;
  return {
    label: frameLabel(date, latestDate),
    date,
    timeEt: formatPhotoTimeEt(photo.taken_at),
    light: light || 'unknown',
    lightLabel: lightLabelOf(light),
    url: originalUrl,
    originalUrl,
    ...(lightMatchedUrl ? { lightMatchedUrl } : {}),
  };
}

/**
 * The slider's photos, oldest first, this visit's last. `visits` = [{ date, photo, light }] with one same-spot photo
 * per visit (lawn: Front, tree and shrub: Front beds) and this visit last. No score is read: a visit counts because
 * its photo was confirmed. This visit without a photo = no slider; no earlier visit = one photo (the starting point).
 */
async function buildProgressionFrames({ visits = [], signUrl, lightMatchLive = false }) {
  const current = visits[visits.length - 1];
  const latestDate = toYmd(current?.date);
  if (!current?.photo || !latestDate) return [];
  const byDate = new Map();
  for (const visit of visits.slice(0, -1)) {
    const date = toYmd(visit.date);
    if (visit.photo && date && date < latestDate) byDate.set(date, { ...visit, date });
  }
  const priors = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const signed = await Promise.all([...priors, { ...current, date: latestDate }].map((visit) => signFrame(visit, { signUrl, lightMatchLive, latestDate })));
  if (!signed[signed.length - 1]) return [];
  const frames = signed.filter(Boolean);
  const defaultIndex = chooseDefaultBeforeIndex(frames);
  return frames.map((frame, idx) => ({ ...frame, isDefaultBaseline: frames.length > 1 && idx === defaultIndex }));
}

async function findBaselineRowForVisit(scheduledService, currentAssessmentId, { knex, propertyHistoryEnabled, customerId, visitDate }) {
  if (propertyHistoryEnabled) {
    const { baseline } = await require('./lawn-assessment-history')
      .historyBeforeVisit({ customerId, scheduledService, throughVisitDate: visitDate }, knex);
    return baseline || null;
  }
  const rows = await knex('lawn_assessments as la')
    .leftJoin('scheduled_services as ss', 'la.service_id', 'ss.id')
    .select('la.id', 'la.service_id', 'la.service_date', 'la.created_at', 'ss.scheduled_date as appointment_date')
    .where('la.customer_id', customerId)
    .where('la.confirmed_by_tech', true)
    .orderBy('la.service_date', 'asc')
    .orderBy('la.created_at', 'asc');
  return rows.find((r) => {
    if (currentAssessmentId && String(r.id) === String(currentAssessmentId)) return false;
    if (r.service_id && String(r.service_id) === String(scheduledService.id)) return false;
    const ymd = toYmd(r.service_id ? r.appointment_date : r.service_date);
    return ymd && ymd < visitDate;
  }) || null;
}

async function loadBaselineFrontPhotoForVisit(scheduledService, currentAssessmentId, { knex, photoService, propertyHistoryEnabled }) {
  const customerId = scheduledService?.customer_id;
  const visitDate = toYmd(scheduledService?.scheduled_date);
  if (!customerId || !visitDate || !photoService) return null;

  const baselineRow = await findBaselineRowForVisit(scheduledService, currentAssessmentId, { knex, propertyHistoryEnabled, customerId, visitDate });
  if (!baselineRow?.id) return null;

  const photos = await knex('lawn_assessment_photos')
    .where({ assessment_id: baselineRow.id, customer_visible: true })
    .orderBy('is_best_photo', 'desc')
    .orderBy('quality_score', 'desc')
    .orderBy('photo_order', 'asc');
  const key = preferredPhotoS3Key(pickBaselineFrontPhoto(photos));
  if (!key) return null;

  const url = await photoService.getViewUrl(key, photoService.CUSTOMER_DWELL_TTL_SECONDS);
  const date = toYmd(baselineRow.visit_date || baselineRow.appointment_date || baselineRow.service_date);
  return url ? { url, date } : null;
}

const LAST_VISIT_PHOTO_ZONE_LABELS = Object.freeze({
  front: 'Front',
  close_up: 'Close-up',
  canopy: 'Close-up',
  blade_crown: 'Close-up',
  trouble: 'Problem spot',
  back: 'Back',
  side: 'Side',
});
const LAST_VISIT_MAX_PHOTOS = 4;
const COMPARISON_MAX_PHOTOS = 2;
const COMPARISON_LOAD_TIMEOUT_MS = 4000;
const COMPARISON_ZONE_RANK = Object.freeze({
  front: 0,
  close_up: 1,
  canopy: 1,
  blade_crown: 1,
  trouble: 2,
  back: 3,
  side: 4,
});

function pickComparisonPriorPhotos(rows = [], max = COMPARISON_MAX_PHOTOS) {
  return [...(Array.isArray(rows) ? rows : [])]
    .sort((a, b) => {
      const ra = COMPARISON_ZONE_RANK[String(a?.zone || '').trim().toLowerCase()] ?? 9;
      const rb = COMPARISON_ZONE_RANK[String(b?.zone || '').trim().toLowerCase()] ?? 9;
      if (ra !== rb) return ra - rb;
      return (Number(a?.photo_order) || 0) - (Number(b?.photo_order) || 0);
    })
    .slice(0, max);
}

async function fetchPriorPhotoBase64WithTimeout(photoService, key, timeoutMs) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([photoService.getPhotoBase64(key), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function loadOneComparisonImage(photo, { photoService, lightMatchLive, timeoutMs, date }) {
  const lmKey = lightMatchedPhotoS3Key(photo, lightMatchLive);
  const key = lmKey || preferredPhotoS3Key(photo);
  if (!key) return null;
  const img = await fetchPriorPhotoBase64WithTimeout(photoService, key, timeoutMs);
  if (!img?.data) return null;
  const zone = String(photo.zone || '').trim().toLowerCase() || null;
  return {
    zone,
    label: (zone && LAST_VISIT_PHOTO_ZONE_LABELS[zone]) || 'Lawn photo',
    date,
    lightMatched: Boolean(lmKey),
    data: img.data,
    mimeType: String(img.mimeType || photo.mime_type || 'image/jpeg').toLowerCase(),
  };
}

async function loadLastVisitComparisonImagesForVisit(scheduledService, opts) {
  const { knex, photoService, propertyHistoryEnabled, lightMatchLive, timeoutMs, onError } = opts || {};
  const customerId = scheduledService?.customer_id;
  const visitDate = toYmd(scheduledService?.scheduled_date);
  if (!customerId || !visitDate || typeof photoService?.getPhotoBase64 !== 'function') return [];
  try {
    const prevRow = await findPreviousRowForVisit(scheduledService, null, { knex, propertyHistoryEnabled: Boolean(propertyHistoryEnabled), customerId, visitDate });
    if (!prevRow?.id) return [];
    const rows = await knex('lawn_assessment_photos')
      .where({ assessment_id: prevRow.id, customer_visible: true })
      .orderBy('photo_order', 'asc')
      .limit(6);
    const chosen = pickComparisonPriorPhotos(rows, COMPARISON_MAX_PHOTOS);
    if (!chosen.length) return [];
    const date = toYmd(prevRow.visit_date || effectiveVisitYmd(prevRow));
    const loaded = await Promise.all(chosen.map((photo) => loadOneComparisonImage(photo, {
      photoService, lightMatchLive: Boolean(lightMatchLive), timeoutMs: timeoutMs || COMPARISON_LOAD_TIMEOUT_MS, date,
    })));
    return loaded.filter(Boolean);
  } catch (err) {
    if (typeof onError === 'function') onError(err);
    return [];
  }
}

function effectiveVisitYmd(row) {
  return toYmd(row?.service_id ? row.appointment_date : row?.service_date);
}

async function findPreviousRowForVisit(scheduledService, currentAssessmentId, { knex, propertyHistoryEnabled, customerId, visitDate }) {
  if (propertyHistoryEnabled) {
    const { previous } = await require('./lawn-assessment-history')
      .historyBeforeVisit({ customerId, scheduledService, throughVisitDate: visitDate }, knex);
    return previous || null;
  }
  const rows = await knex('lawn_assessments as la')
    .leftJoin('scheduled_services as ss', 'la.service_id', 'ss.id')
    .select('la.id', 'la.service_id', 'la.service_date', 'la.created_at', 'ss.scheduled_date as appointment_date')
    .where('la.customer_id', customerId)
    .where('la.confirmed_by_tech', true);
  return (rows || [])
    .filter((r) => {
      if (currentAssessmentId && String(r.id) === String(currentAssessmentId)) return false;
      if (r.service_id && String(r.service_id) === String(scheduledService.id)) return false;
      const ymd = effectiveVisitYmd(r);
      return Boolean(ymd && ymd < visitDate);
    })
    .sort((a, b) => effectiveVisitYmd(b).localeCompare(effectiveVisitYmd(a))
      || (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0))[0] || null;
}

async function loadLastVisitPhotosForVisit(scheduledService, currentAssessmentId, { knex, photoService, propertyHistoryEnabled, lightMatchLive = false }) {
  const customerId = scheduledService?.customer_id;
  const visitDate = toYmd(scheduledService?.scheduled_date);
  if (!customerId || !visitDate || !photoService) return [];
  const prevRow = await findPreviousRowForVisit(scheduledService, currentAssessmentId, { knex, propertyHistoryEnabled, customerId, visitDate });
  if (!prevRow?.id) return [];
  const rows = await knex('lawn_assessment_photos')
    .where({ assessment_id: prevRow.id, customer_visible: true })
    .orderBy('photo_order', 'asc')
    .limit(LAST_VISIT_MAX_PHOTOS);
  const date = toYmd(prevRow.visit_date || effectiveVisitYmd(prevRow));
  const signed = await Promise.all((rows || []).map(async (photo) => {
    const key = lightMatchedPhotoS3Key(photo, lightMatchLive) || preferredPhotoS3Key(photo);
    if (!key) return null;
    const url = await photoService.getViewUrl(key, photoService.CUSTOMER_DWELL_TTL_SECONDS);
    if (!url) return null;
    const zone = String(photo.zone || '').trim().toLowerCase() || null;
    return { id: String(photo.id || key), url, zone, label: (zone && LAST_VISIT_PHOTO_ZONE_LABELS[zone]) || 'Lawn photo', date };
  }));
  return signed.filter(Boolean);
}

async function loadLastVisitPhotosField(scheduledService, currentAssessmentId, { knex, photoService, propertyHistoryEnabled, lightMatchLive = false, onError }) {
  if (!scheduledService || !photoService) return {};
  try {
    const lastVisitPhotos = await loadLastVisitPhotosForVisit(
      scheduledService, currentAssessmentId || null, { knex, photoService, propertyHistoryEnabled, lightMatchLive },
    );
    return lastVisitPhotos.length ? { lastVisitPhotos } : {};
  } catch (err) {
    if (typeof onError === 'function') onError(err);
    return {};
  }
}

async function loadBaselineFrontPhotoField(scheduledService, currentAssessmentId, { knex, photoService, propertyHistoryEnabled, onError }) {
  if (!scheduledService || !photoService) return {};
  try {
    const baselineFrontPhoto = await loadBaselineFrontPhotoForVisit(
      scheduledService, currentAssessmentId || null, { knex, photoService, propertyHistoryEnabled },
    );
    return baselineFrontPhoto ? { baselineFrontPhoto } : {};
  } catch (err) {
    if (typeof onError === 'function') onError(err);
    return {};
  }
}

module.exports = {
  LIGHT_LABELS, lightLabelOf, formatPhotoTimeEt, preferredPhotoS3Key, lightMatchedPhotoS3Key,
  pickBaselineFrontPhoto, chooseDefaultBeforeIndex, buildProgressionFrames,
  loadBaselineFrontPhotoForVisit, loadBaselineFrontPhotoField, loadLastVisitPhotosForVisit, loadLastVisitPhotosField,
  pickComparisonPriorPhotos, loadLastVisitComparisonImagesForVisit,
};
