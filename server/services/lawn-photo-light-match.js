'use strict';
/**
 * Lawn photo ~4K original archiving, 2400px display derivation, EXIF sanitization,
 * and Method A (dry concrete/stucco neutral-anchor) light matching.
 * Method A derives linear-RGB white balance and strictly clamped exposure gains
 * ONLY from neutral dry hardscape (never turf) and abstains when <2.2% anchor exists.
 */
const { v4: uuidv4 } = require('uuid');
const sharp = require('sharp');
const shotList = require('./lawn-photo-shots');
const logger = require('./logger');
const { parseETDateTime } = require('../utils/datetime-et');
const { convertHeicToJpeg } = require('./heic-to-jpeg');

const METHOD_A_VERSION = 'method_a_v2';
const DISPLAY_MAX_EDGE = 2400;
const DISPLAY_JPEG_QUALITY = 90;
const ANALYSIS_MAX_EDGE = 1200;
const DEFAULT_TARGET_LIN_LUM = 0.48;
const EXPLICIT_TZ_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const NAIVE_DT_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis']);

const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const s = i / 255;
  SRGB_TO_LIN[i] = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

const clamp = (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v));

function linToSrgbByte(v) {
  const c = clamp(v, 0, 1);
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return clamp(Math.round(s * 255), 0, 255);
}

function softHighlight(v, knee = 0.86) {
  if (v <= knee) return v;
  const excess = v - knee;
  const room = 1 - knee;
  return knee + room * (excess / (excess + room));
}

function rgbToLab(r8, g8, b8) {
  const r = SRGB_TO_LIN[r8], g = SRGB_TO_LIN[g8], b = SRGB_TO_LIN[b8];
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b;
  const z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x), fy = f(y), fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function quantile(arr, q) {
  if (!arr.length) return 0;
  const sorted = Float32Array.from(arr).sort();
  return sorted[clamp(Math.floor(q * (sorted.length - 1)), 0, sorted.length - 1)];
}

const isOverviewLightMatchZone = (zone) => !shotList.isDetailShot(zone);

function detectImageMimeFromMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (buffer.toString('ascii', 4, 8) === 'ftyp' && HEIC_BRANDS.has(buffer.toString('ascii', 8, 12).toLowerCase())) {
    return { mime: 'image/heic', ext: 'heic' };
  }
  return null;
}

function boundedNumber(val, min, max, round = false) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return round ? Math.round(n) : +n.toFixed(6);
}

function cleanAscii(val, maxLen = 64) {
  if (typeof val !== 'string') return null;
  return val.replace(/[^\x20-\x7e]/g, '').trim().slice(0, maxLen) || null;
}

function isValidCalendarClock(y, mo, d, h, mi, s) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return false;
  const check = new Date(Date.UTC(y, mo - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d;
}

function sanitizeTakenAt(rawVal) {
  if (typeof rawVal !== 'string') return null;
  const trimmed = rawVal.trim();
  if (!trimmed) return null;
  const tzMatch = EXPLICIT_TZ_RE.exec(trimmed);
  const naiveMatch = tzMatch ? null : NAIVE_DT_RE.exec(trimmed);
  const m = tzMatch || naiveMatch;
  if (!m) return null;
  if (!isValidCalendarClock(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0))) return null;
  const ms = tzMatch
    ? Date.parse(trimmed)
    : parseETDateTime(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}`).getTime();
  if (!Number.isFinite(ms)) return null;
  return ms >= Date.UTC(2015, 0, 1) && ms <= Date.now() + 86400000 ? new Date(ms).toISOString() : null;
}

const EXIF_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeCaptureExif(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const takenAt = sanitizeTakenAt(raw.takenAt);
  if (takenAt) out.takenAt = takenAt;
  const numericFields = [
    ['exposureTime', 0.00001, 60, false], ['fNumber', 0.7, 64, false], ['iso', 10, 204800, true],
    ['exposureBias', -10, 10, false], ['focalLength', 1, 2000, false], ['orientation', 1, 8, true],
    ['digitalZoom', 0.5, 20, false], ['focalLength35mm', 10, 500, true],
  ];
  for (const [key, lo, hi, round] of numericFields) {
    const num = boundedNumber(raw[key], lo, hi, round);
    if (num != null) out[key] = num;
  }
  const make = cleanAscii(raw.make);
  const model = cleanAscii(raw.model);
  if (make) out.make = make;
  if (model) out.model = model;
  if (typeof raw.troubleAreaId === 'string' && EXIF_UUID_RE.test(raw.troubleAreaId.trim())) {
    out.troubleAreaId = raw.troubleAreaId.trim().toLowerCase();
  }
  if (!Object.keys(out).length) return null;
  out.source = raw.source === 'jpeg_exif' ? 'jpeg_exif' : 'client_exif';
  return out;
}

function resolveTakenAt(captureExif, fallback = new Date()) {
  if (!captureExif?.takenAt) return fallback;
  const d = new Date(captureExif.takenAt);
  return Number.isFinite(d.getTime()) ? d : fallback;
}

const pixelLum = (data, i) => 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];

function isCandidateAnchorPixel(data, width, x, y, step, yNorm) {
  const idx = (y * width + x) * 3;
  const r8 = data[idx], g8 = data[idx + 1], b8 = data[idx + 2];
  if (r8 > 246 || g8 > 246 || b8 > 246) return null;
  if (r8 < 65 && g8 < 65 && b8 < 65) return null;
  if (g8 > r8 * 1.015 && g8 > b8 * 1.02) return null;

  const [L, a, b] = rgbToLab(r8, g8, b8);
  // Neutral dry concrete/stucco envelope: rejects green turf (a < -3.5), tan/straw
  // dormant turf or soil (a > 6 or b > 18 or chroma > 18), and saturated objects.
  if (L < 44 || L > 93 || a < -3.5 || a > 6 || b < -16 || b > 18 || Math.hypot(a, b) > 18) return null;
  if (yNorm < 0.28 && (b < -2 || L > 80)) return null;

  const grad = Math.abs(pixelLum(data, (y * width + (x + step)) * 3) - pixelLum(data, (y * width + (x - step)) * 3))
    + Math.abs(pixelLum(data, ((y + step) * width + x) * 3) - pixelLum(data, ((y - step) * width + x) * 3));
  if (grad > 28) return null;

  return { linR: SRGB_TO_LIN[r8], linG: SRGB_TO_LIN[g8], linB: SRGB_TO_LIN[b8], L, a, b, yNorm };
}

function medianTurfLightness(data, width, height, step) {
  const turfL = [];
  const stride = step * 2;
  for (let y = Math.floor(height * 0.25); y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      const i = (y * width + x) * 3;
      if (data[i + 1] > data[i] * 1.03 && data[i + 1] > data[i + 2] * 1.08) {
        turfL.push(rgbToLab(data[i], data[i + 1], data[i + 2])[0]);
      }
    }
  }
  return turfL.length ? quantile(turfL, 0.5) : 50;
}

function analyzeHardscapeAnchor({ data, width, height }) {
  const step = Math.max(2, Math.round(Math.min(width, height) / 220));
  const candidates = [];
  let uniqueHits = 0;
  let totalSampled = 0;

  for (let y = step; y < height - step; y += step) {
    const yNorm = y / height;
    for (let x = step; x < width - step; x += step) {
      totalSampled++;
      const hit = isCandidateAnchorPixel(data, width, x, y, step, yNorm);
      if (!hit) continue;
      uniqueHits++;
      candidates.push(hit);
      if (yNorm >= 0.35) candidates.push(hit);
    }
  }

  const coveragePct = (uniqueHits / Math.max(1, totalSampled)) * 100;
  if (uniqueHits < 40 || coveragePct < 2.2) {
    return { ok: false, reason: 'no_dry_anchor', coveragePct: +coveragePct.toFixed(2) };
  }

  const Ls = candidates.map((c) => c.L);
  const p15 = quantile(Ls, 0.15);
  const p85 = quantile(Ls, 0.85);
  const splitSpan = p85 - p15;
  const medTurfL = medianTurfLightness(data, width, height, step);
  const splitDetected = splitSpan > 22;

  let pool = candidates;
  if (splitDetected) {
    const splitMid = (p15 + p85) / 2;
    const filtered = medTurfL < 47 ? candidates.filter((c) => c.L < splitMid) : candidates.filter((c) => c.L >= splitMid);
    if (filtered.length >= 25) pool = filtered;
  }

  const medR = quantile(pool.map((c) => c.linR), 0.5);
  const medG = quantile(pool.map((c) => c.linG), 0.5);
  const medB = quantile(pool.map((c) => c.linB), 0.5);
  const medL = quantile(pool.map((c) => c.L), 0.5);
  const wetGuard = medL < 48 && medTurfL > 48;

  return {
    ok: true,
    reason: wetGuard ? 'wet_concrete_clamped' : (splitDetected ? 'split_light_mode_matched' : 'clean_anchor'),
    coveragePct: +coveragePct.toFixed(2),
    splitDetected,
    splitSpan: +splitSpan.toFixed(1),
    wetGuard,
    medLin: [medR, medG, medB],
    medLab: [+medL.toFixed(1), +quantile(pool.map((c) => c.a), 0.5).toFixed(1), +quantile(pool.map((c) => c.b), 0.5).toFixed(1)],
    medTurfL: +medTurfL.toFixed(1),
  };
}

function computeMethodAGains(anchor, targetLinLum = DEFAULT_TARGET_LIN_LUM) {
  const [aR, aG, aB] = anchor.medLin;
  const anchorY = 0.2126 * aR + 0.7152 * aG + 0.0722 * aB;
  // Owner 2026-12-04 ("clamp tint first"): keep exposure leveling (0.80..1.24x) full-strength
  // while capping per-channel white-balance spread so warm concrete or split light never shifts
  // grass, sky, or sidewalks noticeably cool/blue or fake-green.
  const rawKR = clamp((1.01 * anchorY) / Math.max(0.02, aR), 0.92, 1.08);
  const rawKG = clamp((1.00 * anchorY) / Math.max(0.02, aG), 0.96, 1.04);
  const rawKB = clamp((0.97 * anchorY) / Math.max(0.02, aB), 0.92, 1.08);
  const wbNorm = 0.2126 * rawKR + 0.7152 * rawKG + 0.0722 * rawKB;
  const kR = 1 + 0.45 * ((rawKR / wbNorm) - 1);
  const kG = 1 + 0.45 * ((rawKG / wbNorm) - 1);
  const kB = 1 + 0.45 * ((rawKB / wbNorm) - 1);
  const expGain = (!anchor.wetGuard && targetLinLum > 0)
    ? clamp(1 + 0.70 * ((targetLinLum / Math.max(0.04, anchorY)) - 1), 0.80, 1.24)
    : 1.0;
  return { gR: kR * expGain, gG: kG * expGain, gB: kB * expGain, expGain };
}

function buildChannelLut(gain) {
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) lut[i] = linToSrgbByte(softHighlight(SRGB_TO_LIN[i] * gain));
  return lut;
}

function applyGainLuts(rgbBuffer, gR, gG, gB) {
  const lutR = buildChannelLut(gR), lutG = buildChannelLut(gG), lutB = buildChannelLut(gB);
  const out = Buffer.allocUnsafe(rgbBuffer.length);
  for (let i = 0; i < rgbBuffer.length; i += 3) {
    out[i] = lutR[rgbBuffer[i]];
    out[i + 1] = lutG[rgbBuffer[i + 1]];
    out[i + 2] = lutB[rgbBuffer[i + 2]];
  }
  return out;
}

async function buildDisplayBuffer(inputBuffer) {
  const meta = await sharp(inputBuffer).metadata();
  const { data, info } = await sharp(inputBuffer)
    .rotate()
    .resize(DISPLAY_MAX_EDGE, DISPLAY_MAX_EDGE, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: DISPLAY_JPEG_QUALITY, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
  return {
    buffer: data,
    sourceWidth: meta.width || info.width,
    sourceHeight: meta.height || info.height,
    displayWidth: info.width,
    displayHeight: info.height,
  };
}

async function applyMethodAToBuffer(inputBuffer, { targetLinLum = DEFAULT_TARGET_LIN_LUM } = {}) {
  const analysisImg = await sharp(inputBuffer)
    .rotate()
    .resize(ANALYSIS_MAX_EDGE, ANALYSIS_MAX_EDGE, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const anchor = analyzeHardscapeAnchor({ data: analysisImg.data, width: analysisImg.info.width, height: analysisImg.info.height });
  if (!anchor.ok) {
    return {
      applied: false,
      buffer: null,
      meta: { version: METHOD_A_VERSION, method: 'method_a_concrete_anchor', applied: false, reason: anchor.reason, coveragePct: anchor.coveragePct, processedAt: new Date().toISOString() },
    };
  }

  const { gR, gG, gB, expGain } = computeMethodAGains(anchor, targetLinLum);
  const fullImg = await sharp(inputBuffer)
    .rotate()
    .resize(DISPLAY_MAX_EDGE, DISPLAY_MAX_EDGE, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const jpeg = await sharp(applyGainLuts(fullImg.data, gR, gG, gB), { raw: { width: fullImg.info.width, height: fullImg.info.height, channels: 3 } })
    .jpeg({ quality: DISPLAY_JPEG_QUALITY, mozjpeg: true })
    .toBuffer();

  return {
    applied: true,
    buffer: jpeg,
    meta: {
      version: METHOD_A_VERSION, method: 'method_a_concrete_anchor', applied: true, reason: anchor.reason,
      coveragePct: anchor.coveragePct, splitDetected: anchor.splitDetected, splitSpan: anchor.splitSpan,
      wetGuard: anchor.wetGuard, gains: [+gR.toFixed(3), +gG.toFixed(3), +gB.toFixed(3)], expGain: +expGain.toFixed(3),
      medLab: anchor.medLab, medTurfL: anchor.medTurfL, outputWidth: fullImg.info.width, outputHeight: fullImg.info.height,
      processedAt: new Date().toISOString(),
    },
  };
}

async function lightMatchAssessPhoto({ photoRow, buffer, photoService, db }) {
  if (!photoRow?.id || !Buffer.isBuffer(buffer) || !isOverviewLightMatchZone(photoRow.zone)) return null;
  const result = await applyMethodAToBuffer(buffer);
  let lightMatchedKey = null;
  if (result.applied && result.buffer) {
    lightMatchedKey = `lawn-light-matched/${photoRow.assessment_id}/${photoRow.id}_assess.jpg`;
    await photoService.putPhotoBuffer(lightMatchedKey, result.buffer, 'image/jpeg', {
      assessmentId: String(photoRow.assessment_id), photoId: String(photoRow.id), method: METHOD_A_VERSION, source: 'assess',
    });
  }
  const updated = await db('lawn_assessment_photos')
    .where({ id: photoRow.id })
    .whereNull('display_s3_key')
    .update({ light_matched_s3_key: lightMatchedKey, light_match_meta: JSON.stringify(result.meta) });
  if (lightMatchedKey && updated === 0 && typeof photoService.deletePhoto === 'function') {
    try { await photoService.deletePhoto(lightMatchedKey); } catch { /* best-effort orphan cleanup */ }
    return { applied: false, superseded: true, lightMatchedKey: null, meta: result.meta };
  }
  return { applied: result.applied, lightMatchedKey, meta: result.meta };
}

async function deriveDisplayAndLightMatch({ photoRow, buffer, prebuiltDisplay = null, photoService }) {
  const display = prebuiltDisplay || await buildDisplayBuffer(buffer);
  const displayKey = `lawn-display/${photoRow.assessment_id}/${photoRow.id}.jpg`;
  await photoService.putPhotoBuffer(displayKey, display.buffer, 'image/jpeg', {
    assessmentId: String(photoRow.assessment_id), photoId: String(photoRow.id), variant: 'display_2400',
  });

  const dims = { sourceWidth: display.sourceWidth, sourceHeight: display.sourceHeight, displayWidth: display.displayWidth, displayHeight: display.displayHeight };
  const updates = { display_s3_key: displayKey, light_matched_s3_key: null };
  let lightMeta;

  if (isOverviewLightMatchZone(photoRow.zone)) {
    const matched = await applyMethodAToBuffer(display.buffer);
    lightMeta = { ...matched.meta, ...dims };
    if (matched.applied && matched.buffer) {
      const matchedKey = `lawn-light-matched/${photoRow.assessment_id}/${photoRow.id}_display.jpg`;
      await photoService.putPhotoBuffer(matchedKey, matched.buffer, 'image/jpeg', {
        assessmentId: String(photoRow.assessment_id), photoId: String(photoRow.id), method: METHOD_A_VERSION, source: 'display',
      });
      updates.light_matched_s3_key = matchedKey;
    }
  } else {
    lightMeta = { version: METHOD_A_VERSION, method: 'method_a_concrete_anchor', applied: false, reason: 'detail_shot_skipped', ...dims, processedAt: new Date().toISOString() };
  }
  updates.light_match_meta = JSON.stringify(lightMeta);
  return { updates, lightMeta, display };
}

async function runDisplayDerivation({ photoRow, buffer, prebuiltDisplay = null, photoService, db }) {
  try {
    const priorQuery = typeof db === 'function' ? db('lawn_assessment_photos').where({ id: photoRow.id }) : null;
    const prior = typeof priorQuery?.first === 'function'
      ? await priorQuery.first('light_matched_s3_key').catch(() => null)
      : null;
    const { updates } = await deriveDisplayAndLightMatch({ photoRow, buffer, prebuiltDisplay, photoService });
    await db('lawn_assessment_photos').where({ id: photoRow.id }).update(updates);
    const supersededKey = prior?.light_matched_s3_key;
    if (supersededKey && supersededKey !== updates.light_matched_s3_key && supersededKey.endsWith('_assess.jpg')
      && typeof photoService.deletePhoto === 'function') {
      try { await photoService.deletePhoto(supersededKey); } catch { /* best-effort superseded cleanup */ }
    }
    return { displayDerived: !!updates.display_s3_key, lightMatched: !!updates.light_matched_s3_key };
  } catch (err) {
    logger.warn(`[lawn-photo-light-match] Display/light-match skipped for ${photoRow.id} (original archived): ${err.message}`);
    return { displayDerived: false, lightMatched: false };
  }
}

async function decodeSourceToDisplay(buffer, ext) {
  let source = buffer;
  if (ext === 'heic') {
    try {
      source = await convertHeicToJpeg(buffer);
    } catch (err) {
      if (err?.code === 'HEIC_CAPACITY') throw Object.assign(new Error(err.message), { status: 503 });
      throw Object.assign(new Error('Invalid or truncated HEIC image'), { status: 400 });
    }
  }
  try {
    return await buildDisplayBuffer(source);
  } catch {
    throw Object.assign(new Error('Invalid or truncated photo image'), { status: 400 });
  }
}

async function resumeUnfinishedDisplay({ photoRow, photoService, db }) {
  if (typeof photoService.getPhotoBuffer !== 'function') {
    return { ok: true, alreadyArchived: true, originalKey: photoRow.original_s3_key, displayDerived: false, lightMatched: false };
  }
  try {
    const stored = await photoService.getPhotoBuffer(photoRow.original_s3_key);
    const detected = detectImageMimeFromMagicBytes(stored.buffer);
    const prebuiltDisplay = await decodeSourceToDisplay(stored.buffer, detected?.ext);
    const derived = await runDisplayDerivation({ photoRow, buffer: stored.buffer, prebuiltDisplay, photoService, db });
    return { ok: true, alreadyArchived: true, resumed: true, originalKey: photoRow.original_s3_key, ...derived };
  } catch (err) {
    logger.warn(`[lawn-photo-light-match] Resume read failed for ${photoRow.id}: ${err.message}`);
    return { ok: true, alreadyArchived: true, originalKey: photoRow.original_s3_key, displayDerived: false, lightMatched: false };
  }
}

async function claimOriginalKey({ photoRow, originalKey, db, assertAuthorized }) {
  const runClaim = async (conn) => {
    if (typeof assertAuthorized === 'function') {
      const ok = await assertAuthorized(conn);
      if (!ok) throw Object.assign(new Error('Photo not found'), { status: 404 });
    }
    return conn('lawn_assessment_photos')
      .where({ id: photoRow.id })
      .whereNull('original_s3_key')
      .update({ original_s3_key: originalKey })
      .returning('id');
  };
  return typeof db.transaction === 'function' ? db.transaction(runClaim) : runClaim(db);
}

async function cleanupUncommittedOriginal({ photoRow, originalKey, err, photoService, db }) {
  if (typeof photoService.deletePhoto !== 'function') return;
  if (err?.status === 404) {
    try { await photoService.deletePhoto(originalKey); } catch { /* best-effort orphan cleanup */ }
    return;
  }
  // On non-404 DB errors (e.g. lost commit ack), verify the row did NOT commit
  // this key before deleting; defer cleanup if the DB cannot confirm.
  const persisted = await db('lawn_assessment_photos').where({ id: photoRow.id }).first('original_s3_key').catch(() => null);
  if (persisted && persisted.original_s3_key !== originalKey) {
    try { await photoService.deletePhoto(originalKey); } catch { /* best-effort orphan cleanup */ }
  }
}

async function processUploadedOriginal({ photoRow, buffer, detected, photoService, db, assertAuthorized = null }) {
  if (photoRow.original_s3_key) {
    if (photoRow.display_s3_key) {
      return { ok: true, alreadyArchived: true, originalKey: photoRow.original_s3_key, displayDerived: true };
    }
    return resumeUnfinishedDisplay({ photoRow, photoService, db });
  }

  // Validate full image decode (JPEG/PNG/WebP/HEIC) before claiming original_s3_key
  // so truncated or corrupt uploads cannot permanently poison the write-once archive slot.
  const prebuiltDisplay = await decodeSourceToDisplay(buffer, detected?.ext);

  const originalKey = `lawn-originals/${photoRow.assessment_id}/${photoRow.id}_${uuidv4().slice(0, 8)}.${detected.ext}`;
  await photoService.putPhotoBuffer(originalKey, buffer, detected.mime, {
    assessmentId: String(photoRow.assessment_id), photoId: String(photoRow.id), variant: 'original',
  });

  let claimed;
  try {
    claimed = await claimOriginalKey({ photoRow, originalKey, db, assertAuthorized });
  } catch (err) {
    await cleanupUncommittedOriginal({ photoRow, originalKey, err, photoService, db });
    throw err;
  }

  if (!Array.isArray(claimed) || !claimed.length) {
    try { await photoService.deletePhoto(originalKey); } catch { /* best-effort orphan cleanup */ }
    return { ok: true, alreadyArchived: true };
  }

  const derived = await runDisplayDerivation({ photoRow, buffer, prebuiltDisplay, photoService, db });
  return { ok: true, alreadyArchived: false, originalKey, ...derived };
}

module.exports = {
  METHOD_A_VERSION, DISPLAY_MAX_EDGE, DISPLAY_JPEG_QUALITY, DEFAULT_TARGET_LIN_LUM,
  isOverviewLightMatchZone, detectImageMimeFromMagicBytes, sanitizeCaptureExif, resolveTakenAt,
  analyzeHardscapeAnchor, computeMethodAGains, applyMethodAToBuffer, buildDisplayBuffer,
  lightMatchAssessPhoto, processUploadedOriginal,
};
