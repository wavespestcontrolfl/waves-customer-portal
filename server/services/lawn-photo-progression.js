'use strict';
/**
 * Lawn photo progression, smart same-light baseline selection, 2400px display
 * key preference, gated Method A light-matched URL resolution, and Visit-1
 * front reference lookup for field capture (owner 2026-12-03).
 */
const { pairBeforeAfterPhotos } = require('./lawn-visit-input');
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

const isFrontZone = (p) => String(p?.zone || '').trim().toLowerCase() === 'front';

function selectAnchorPairGroup({ historyRows, photosByAssessment, latestCandidates, currentId, latestDate, dateOf }) {
  const groups = new Map();
  const latestFronts = latestCandidates.filter(isFrontZone);
  let earliestPriorDate = null;
  const recordPair = (row, rowDate, { before, after }) => {
    if (!before || !after) return;
    const key = String(after.id || after.s3_key);
    if (!groups.has(key)) groups.set(key, { after, priors: [] });
    const priors = groups.get(key).priors;
    const idx = priors.findIndex((p) => p.date === rowDate);
    if (idx >= 0) priors[idx] = { row, photo: before, date: rowDate };
    else priors.push({ row, photo: before, date: rowDate });
  };
  for (const row of historyRows) {
    if (!row?.id || String(row.id) === currentId) continue;
    const rowDate = toYmd(dateOf(row));
    if (!rowDate || rowDate >= latestDate) continue;
    if (!earliestPriorDate || rowDate < earliestPriorDate) earliestPriorDate = rowDate;
    const rowPhotos = photosByAssessment.get(String(row.id)) || [];
    const rowFronts = latestFronts.length ? rowPhotos.filter(isFrontZone) : [];
    if (rowFronts.length) recordPair(row, rowDate, pairBeforeAfterPhotos(rowFronts, latestFronts));
    recordPair(row, rowDate, pairBeforeAfterPhotos(rowPhotos, latestCandidates));
  }
  for (const g of groups.values()) {
    g.priors.sort((a, b) => a.date.localeCompare(b.date));
  }
  const ranked = [...groups.values()].sort((a, b) => {
    const aInit = earliestPriorDate && a.priors[0]?.date === earliestPriorDate ? 1 : 0;
    const bInit = earliestPriorDate && b.priors[0]?.date === earliestPriorDate ? 1 : 0;
    const aFront = String(a.after?.zone || '').toLowerCase() === 'front' ? 1 : 0;
    const bFront = String(b.after?.zone || '').toLowerCase() === 'front' ? 1 : 0;
    return (bInit - aInit) || (bFront - aFront) || (b.priors.length - a.priors.length);
  });
  return ranked[0] || null;
}

async function signFramePhoto({ row, photo, date, light, score, signUrl, lightMatchLive }) {
  const primaryKey = preferredPhotoS3Key(photo);
  if (!primaryKey) return null;
  const originalUrl = await signUrl(primaryKey);
  if (!originalUrl) return null;
  const lmKey = lightMatchedPhotoS3Key(photo, lightMatchLive);
  const lightMatchedUrl = lmKey ? await signUrl(lmKey) : null;
  return {
    assessmentId: String(row.id),
    date,
    timeEt: formatPhotoTimeEt(photo.taken_at),
    light: light || 'unknown',
    lightLabel: lightLabelOf(light),
    url: originalUrl,
    originalUrl,
    ...(lightMatchedUrl ? { lightMatchedUrl } : {}),
    score,
  };
}

async function buildProgressionFrames({
  historyRows = [], photosByAssessment = new Map(), lightsByAssessment = new Map(),
  currentAssessment, scoreOf, dateOf, signUrl, lightMatchLive = false,
}) {
  if (!currentAssessment?.id || !Array.isArray(historyRows) || historyRows.length < 2) return null;
  const currentId = String(currentAssessment.id);
  const latestCandidates = photosByAssessment.get(currentId) || [];
  const latestDate = toYmd(dateOf(currentAssessment));
  if (!latestCandidates.length || !latestDate) return null;

  const anchor = selectAnchorPairGroup({ historyRows, photosByAssessment, latestCandidates, currentId, latestDate, dateOf });
  if (!anchor?.priors?.length) return null;

  const signEntry = (row, photo, date) => signFramePhoto({
    row, photo, date, light: lightsByAssessment.get(String(row.id)) || 'unknown', score: scoreOf(row), signUrl, lightMatchLive,
  });
  const signedPriors = (await Promise.all(anchor.priors.map(({ row, photo, date }) => signEntry(row, photo, date)))).filter(Boolean);
  const signedAfter = await signEntry(currentAssessment, anchor.after, latestDate);
  if (!signedPriors.length || !signedAfter) return null;

  const frames = [...signedPriors, signedAfter];
  const defaultBeforeIndex = chooseDefaultBeforeIndex(frames);
  return {
    frames: frames.map((f, idx) => ({ ...f, isDefaultBaseline: idx === defaultBeforeIndex })),
    defaultBeforeIndex,
    smartBaselineMatched: defaultBeforeIndex > 0,
  };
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

function formatReportV2Progression(source, beforeAfter, { monthLabel, num, baselineDate = null }) {
  const rawProgression = Array.isArray(source) ? source : source?.progression;
  const expectedFirst = toYmd(baselineDate ?? source?.beforeAfter?.before?.date);
  const startsAtBaseline = !expectedFirst || toYmd(rawProgression?.[0]?.date) === expectedFirst;
  if (Array.isArray(rawProgression) && rawProgression.length >= 2 && startsAtBaseline) {
    return rawProgression.map((f) => ({
      label: monthLabel(f.date),
      date: f.date || null,
      url: f.url,
      originalUrl: f.originalUrl || f.url,
      ...(f.lightMatchedUrl ? { lightMatchedUrl: f.lightMatchedUrl } : {}),
      ...(f.timeEt ? { timeEt: f.timeEt } : {}),
      ...(f.lightLabel ? { lightLabel: f.lightLabel } : {}),
      ...(f.isDefaultBaseline ? { isDefaultBaseline: true } : {}),
      score: num(f.score),
    }));
  }
  return beforeAfter
    ? [
      { label: beforeAfter.before.label, url: beforeAfter.before.url, score: beforeAfter.before.score },
      { label: beforeAfter.after.label, url: beforeAfter.after.url, score: beforeAfter.after.score },
    ]
    : null;
}

module.exports = {
  LIGHT_LABELS, lightLabelOf, formatPhotoTimeEt, preferredPhotoS3Key, lightMatchedPhotoS3Key,
  pickBaselineFrontPhoto, chooseDefaultBeforeIndex, buildProgressionFrames,
  loadBaselineFrontPhotoForVisit, loadBaselineFrontPhotoField, loadLastVisitPhotosForVisit, loadLastVisitPhotosField,
  pickComparisonPriorPhotos, loadLastVisitComparisonImagesForVisit, formatReportV2Progression,
};
