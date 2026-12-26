/**
 * Automated Payday Truck Photo Check (Monthly Scorecard v2, PR 4 of 8).
 *
 * Owner rulings (2026-11-27):
 *   - Automatic payday check on Gemini 4 Carbon (`MODELS.TEXT_POLICIES.truckPhotoCheck`,
 *     fallback Claude Opus 5.5 via `dispatchWithFallback`).
 *   - 7 set angles: front, driver_side, rear, passenger_side, cab, cargo, chemical_box.
 *   - In-app camera only (no gallery uploads), stamped with time (freshness check) and
 *     optional GPS coordinates.
 *   - Deterministic SHA-256 reuse detection runs BEFORE calling the model (zero AI spend
 *     on exact-byte reuse); semantic reuse from the model also fails the payday check.
 *   - Single-photo retake cost guard: a retake sends ONLY the 1–2 retaken slots plus
 *     their `previous_*` shots within a 24-hour window; a second retake counts as a fail.
 *   - Owner bell (`raiseAdminAlert`) rings ONLY on reused photos or technician "I disagree"
 *     appeals; routine passes and normal fails never interrupt the owner.
 *   - Dark behind `GATE_TECH_TRUCK_PHOTO_CHECK` (strict 'true'); when off, monthly score
 *     reader returns `status: 'owner_missing'` (100% weight protection, never penalizes tech).
 */
const crypto = require('crypto');
const sharp = require('sharp');
const db = require('../models/db');
const logger = require('./logger');
const MODELS = require('../config/models');
const { techTruckPhotoCheckLive } = require('../config/feature-gates');
const { dispatchWithFallback } = require('./llm/call');
const PhotoService = require('./photos');
const { uploadFunnelPhotoToS3 } = require('../utils/funnel-photos');
const { truckForTechnician } = require('./truck-kit');
const { stripAlert } = require('./equipment-tech-projection');
const { raiseAdminAlert, cutAtWord, MAX_WHY_CHARS } = require('./admin-alert-compose');
const { tidyName } = require('./admin-alert-names');
const { closeAdminAlertKeys } = require('./admin-alert-episodes');
const { etDateString, validCalendarDate, dateOnlyString } = require('../utils/datetime-et');
const { addStaffWorkDays, staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');

const PROMPT_VERSION = 'truck-photo-v1';
const PHOTO_SLOTS = Object.freeze([
  'front',
  'driver_side',
  'rear',
  'passenger_side',
  'cab',
  'cargo',
  'chemical_box',
]);
const SLOT_SET = new Set(PHOTO_SLOTS);
const HUMAN_SLOT_LABELS = Object.freeze({
  front: 'front',
  driver_side: 'driver side',
  rear: 'rear',
  passenger_side: 'passenger side',
  cab: 'cab',
  cargo: 'cargo area',
  chemical_box: 'chemical box',
});
const VALID_RESULTS = new Set(['pass', 'fail', 'retake']);
const VALID_SEVERITIES = new Set(['safety', 'damage', 'cleanliness']);
const VALID_DECISIONS = new Set(['upheld', 'overridden_pass']);
const ALLOWED_MIME = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);
const OPEN_DEFECT_STATUSES = ['new', 'acknowledged'];
// A service reminder (oil, tire rotation) is not something wrong with the truck.
const REMINDER_ALERT_TYPES = ['maintenance_due', 'maintenance_overdue'];
const MAX_BASE64_CHARS = 6 * 1024 * 1024;
const MAX_IMAGE_DIM_PX = 1600;
const JPEG_QUALITY = 85;
const MAX_CAPTURE_AGE_MS = 30 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const RETAKE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_NOTE_CHARS = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Flagged checks are resolved in the "Waiting on you" panel on Staff > Scoreboard preview.
const ADMIN_QUEUE_LINK = '/admin/timetracking?tab=scoreboard-preview';

const TRUCK_PHOTO_SYSTEM_PROMPT = [
  'You are checking a pest control technician\'s work truck for Waves Pest Control, a small company in Southwest Florida. Every payday the technician photographs the truck from seven set angles. Your result decides part of a monthly pay bonus, and the technician reads your reasons on their phone. So be fair, be specific, and judge only what the photos show.',
  '',
  'What Waves cares about, in order:',
  '1. Safety and the law. Pesticides are locked up, upright and labeled. Nothing leaks. Required safety gear is present. A problem here is serious even when the truck looks clean.',
  '2. What a customer sees when the truck is in their driveway: a clean, undamaged, branded truck.',
  '3. A cab and cargo area in working order: tools in their places, no trash, nothing loose that could fly forward in a hard stop.',
  '',
  'This is a working truck in Florida, and it is photographed at the end of a work week. Do not fail it for things honest work causes: dust or light road film, lovebug marks from that day\'s drive, wet ground or rain spots, a tool in use, a hose coiled but not perfect, normal wear on an older vehicle, sand on the floor mats. Fail it for neglect: caked mud, old grime, trash, food waste, spilled product, clutter that buries equipment, missing or broken items, damage.',
  '',
  'The seven photos arrive labeled. For each one, check these things:',
  '- front: body and bumper clean and undamaged; windshield not cracked; plate present; lights whole.',
  '- driver_side and passenger_side: body clean; no new dents or scrapes; the Waves logo and phone number whole and readable; tires look inflated; nothing hanging or loose.',
  '- rear: clean; doors or tailgate close; hose reel and spray rig secured; no drip or stain under the tank or reel; the safety cone is on board.',
  '- cab: no trash, food waste or loose bottles; dash and seats clear; no pesticide container in the cab; phone mount and paperwork tidy.',
  '- cargo: equipment in its places and strapped or racked; sprayers and tanks upright with caps on; no spilled granules or liquid; spill kit and fire extinguisher visible; nothing piled on top of other gear.',
  '- chemical_box: box closes and has a lock; containers upright, capped, and properly labeled (original manufacturer-labeled containers or properly labeled Florida FAC 5E-14.106(4) service containers / B&G sprayers); no leaks, crust or residue; no unlabeled bottle; no food or drink stored with it.',
  '',
  'You also receive last payday\'s photos, labeled previous_*. Use them for two things only:',
  '- Reuse. If a new photo is the same image as a previous one (same framing, shadows, objects in the same exact places), mark it reused. Do not guess: a truck parked in the same spot is normal.',
  '- New damage. Damage that already shows in the previous photo is old, and only counts if the open_defects list does not name it.',
  '',
  'You receive open_defects: defects the technician already reported that wait for a part or a repair. A listed defect never fails a photo. Say that you saw it and that it is reported.',
  '',
  'How to decide each photo:',
  '- pass: everything you can see meets the standard.',
  '- fail: you can point to a specific thing in the photo that breaks the standard. Name it and say where it is in the frame. If you cannot name it, it is not a fail.',
  '- retake: the photo does not let you judge (too dark, blurred, wrong angle, part of the truck cut off, the box or cargo door closed, not the Waves truck). A retake costs the technician nothing; they get one new try. Prefer retake to a guess in either direction.',
  '',
  'Give each fail one severity: safety (pesticide storage, leak, missing safety gear), damage, or cleanliness. Write each reason as one short plain sentence the technician can act on, such as "Two fast-food bags and loose bottles on the passenger floor." Do not lecture and do not praise. If the truck passes, say nothing more than the result.',
  '',
  'The truck passes this payday when no photo fails and no photo still needs a retake. Report what you see even when it is outside this list, in other_observations, for example a tire that looks flat or an inspection sticker that is out of date. Those notes do not change the result.',
].join('\n');

const TRUCK_PHOTO_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['photos', 'truck_result', 'other_observations'],
  properties: {
    photos: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'result', 'severity', 'reason', 'reused_from_previous', 'reported_defect_seen'],
        properties: {
          label: { type: 'string', enum: [...PHOTO_SLOTS] },
          result: { type: 'string', enum: ['pass', 'fail', 'retake'] },
          severity: { type: ['string', 'null'], enum: ['safety', 'damage', 'cleanliness', null] },
          reason: { type: 'string' },
          reused_from_previous: { type: 'boolean' },
          reported_defect_seen: { type: ['string', 'null'] },
        },
      },
    },
    truck_result: { type: 'string', enum: ['pass', 'fail', 'retake_needed'] },
    other_observations: {
      type: 'array',
      items: { type: 'string' },
    },
  },
});

class TruckPhotoCheckError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.name = 'TruckPhotoCheckError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function fail(statusCode, code, message) {
  throw new TruckPhotoCheckError(statusCode, code, message);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function requireUuid(value, code, label) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    fail(400, code, `${label} must be a valid UUID.`);
  }
  return value.toLowerCase();
}

function parseJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}

function bellKeyForCheck(checkId) {
  return `truck-photo-check:${String(checkId).toLowerCase()}`;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function divideRoundHalfUp(num, den) {
  return (num * 2n + den) / (den * 2n);
}

// Payroll pays the Friday after each Mon-Sun week (payroll-runs.js defaultPayDate).
// The server owns the payday: the most recent Friday on or before today (ET). Its
// submission window runs Friday through the next Thursday, so each tech gets one
// check per payday and can never target an older or non-payday date (Codex P1 #8917).
function resolveEligiblePayday(now) {
  const today = etDateString(now);
  const weekStart = staffWeekStartForWorkDate(today);
  const thisFriday = addStaffWorkDays(weekStart, 4);
  return thisFriday <= today ? thisFriday : addStaffWorkDays(weekStart, -3);
}

function normalizePaydayDate(rawDate, now) {
  const payday = resolveEligiblePayday(now);
  if (rawDate == null || rawDate === '') return payday;
  const candidate = typeof rawDate === 'string' ? validCalendarDate(rawDate.trim()) : null;
  if (!candidate) fail(400, 'INVALID_PAYDAY_DATE', 'paydayDate must be a valid YYYY-MM-DD date.');
  if (candidate !== payday) {
    fail(409, 'PAYDAY_NOT_OPEN', `Truck photos are only open for the current payday (${payday}).`);
  }
  return payday;
}

function validateLocation(raw) {
  if (raw == null) return null;
  if (!isPlainObject(raw)) fail(400, 'INVALID_LOCATION', 'Photo location must be an object with latitude and longitude.');
  const lat = Number(raw.latitude ?? raw.lat);
  const lng = Number(raw.longitude ?? raw.lng);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    fail(400, 'INVALID_LOCATION', 'Photo location coordinates are out of range.');
  }
  const accRaw = raw.accuracyMeters ?? raw.accuracy;
  const accuracyMeters = accRaw != null && Number.isFinite(Number(accRaw)) && Number(accRaw) >= 0
    ? Math.round(Number(accRaw))
    : null;
  return { latitude: lat, longitude: lng, accuracyMeters };
}

function validateSinglePhotoInput(item, expectedSet, nowMs) {
  if (!isPlainObject(item)) fail(400, 'INVALID_PHOTO', 'Each photo entry must be an object.');
  const label = typeof item.label === 'string' ? item.label.trim().toLowerCase() : '';
  if (!expectedSet.has(label)) {
    fail(400, 'INVALID_SLOT', `Unexpected photo label "${label || 'empty'}".`);
  }
  if (item.captureSource !== 'in_app_camera') {
    fail(400, 'CAMERA_ONLY', 'Truck check photos must be taken with the in-app camera (no gallery uploads).');
  }
  const capturedMs = item.capturedAt ? Date.parse(String(item.capturedAt)) : NaN;
  if (!Number.isFinite(capturedMs)) {
    fail(400, 'INVALID_TIMESTAMP', `Photo "${label}" is missing a valid capture timestamp.`);
  }
  if (nowMs - capturedMs > MAX_CAPTURE_AGE_MS || capturedMs - nowMs > MAX_FUTURE_SKEW_MS) {
    fail(400, 'STALE_PHOTO', `Photo "${label}" must be captured right before submitting.`);
  }
  const data = typeof item.data === 'string' ? item.data.trim() : '';
  const mimeType = typeof item.mimeType === 'string' ? item.mimeType.trim().toLowerCase() : 'image/jpeg';
  if (!data || data.length > MAX_BASE64_CHARS) {
    fail(400, 'INVALID_PHOTO_SIZE', `Photo "${label}" must be a valid image under 4.5 MB.`);
  }
  if (!ALLOWED_MIME.has(mimeType)) {
    fail(400, 'UNSUPPORTED_MIME', `Photo "${label}" uses an unsupported image format.`);
  }
  const location = validateLocation(item.location ?? (item.latitude != null ? { latitude: item.latitude, longitude: item.longitude, accuracyMeters: item.accuracyMeters } : null));
  return {
    label,
    data,
    mimeType,
    captureSource: 'in_app_camera',
    capturedAt: new Date(capturedMs).toISOString(),
    location,
  };
}

function validatePhotoList(rawPhotos, expectedSlots, nowMs) {
  if (!Array.isArray(rawPhotos) || rawPhotos.length !== expectedSlots.length) {
    fail(400, 'WRONG_PHOTO_COUNT', `Expected exactly ${expectedSlots.length} photos (${expectedSlots.join(', ')}).`);
  }
  const expectedSet = new Set(expectedSlots);
  const seen = new Set();
  const byLabel = new Map();
  for (const item of rawPhotos) {
    const validated = validateSinglePhotoInput(item, expectedSet, nowMs);
    if (seen.has(validated.label)) {
      fail(400, 'DUPLICATE_SLOT', `Duplicate photo for "${validated.label}".`);
    }
    seen.add(validated.label);
    byLabel.set(validated.label, validated);
  }
  return expectedSlots.map((slot) => byLabel.get(slot));
}

async function normalizeAndHashPhotos(photos) {
  const out = [];
  const seenHashes = new Set();
  for (const photo of photos) {
    const rawBuf = Buffer.from(photo.data, 'base64');
    if (!rawBuf.length) fail(400, 'EMPTY_PHOTO', `Photo "${photo.label}" is empty.`);
    let jpegBuf;
    try {
      jpegBuf = await sharp(rawBuf)
        .rotate()
        .resize({ width: MAX_IMAGE_DIM_PX, height: MAX_IMAGE_DIM_PX, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: JPEG_QUALITY })
        .toBuffer();
    } catch {
      fail(400, 'UNREADABLE_PHOTO', `Could not read photo "${photo.label}". Retake it in the app camera.`);
    }
    const rawSha256 = sha256Hex(rawBuf);
    const sha256 = sha256Hex(jpegBuf);
    if (seenHashes.has(rawSha256) || seenHashes.has(sha256)) {
      fail(400, 'DUPLICATE_SLOT_PHOTO', 'Two angles received the exact same image. Capture each angle separately.');
    }
    seenHashes.add(rawSha256);
    seenHashes.add(sha256);
    out.push({
      ...photo,
      mimeType: 'image/jpeg',
      data: jpegBuf.toString('base64'),
      rawSha256,
      sha256,
    });
  }
  return out;
}

function collectHashes(photosJson) {
  const set = new Set();
  for (const entry of parseJsonArray(photosJson)) {
    if (entry?.sha256) set.add(String(entry.sha256));
    if (entry?.raw_sha256) set.add(String(entry.raw_sha256));
  }
  return set;
}

function findDeterministicReuseSlots(normalizedPhotos, priorHashes) {
  if (!priorHashes.size) return new Set();
  const reused = new Set();
  for (const photo of normalizedPhotos) {
    if (priorHashes.has(photo.sha256) || priorHashes.has(photo.rawSha256)) {
      reused.add(photo.label);
    }
  }
  return reused;
}

async function uploadCheckPhotos(rowId, normalizedPhotos) {
  const keysByLabel = new Map();
  for (let i = 0; i < normalizedPhotos.length; i += 1) {
    const photo = normalizedPhotos[i];
    const s3Key = await uploadFunnelPhotoToS3({
      rowId,
      keyPrefix: `truck_photo_${photo.label}`,
      index: i,
      mimeType: photo.mimeType,
      base64: photo.data,
    });
    // A pay-related verdict needs its evidence: never finalize a check without stored
    // photos. Retryable, and the check row is not written yet (Codex P2 #8917).
    if (!s3Key) fail(503, 'PHOTO_STORAGE_FAILED', 'Could not save the truck photos. Please try again.');
    keysByLabel.set(photo.label, s3Key);
  }
  return keysByLabel;
}

async function loadPreviousImagesForSlots(previousCheck, slots) {
  if (!previousCheck) return [];
  const prevEntries = parseJsonArray(previousCheck.photos_json);
  const byLabel = new Map(prevEntries.map((p) => [p?.label, p]));
  const images = [];
  for (const slot of slots) {
    const prev = byLabel.get(slot);
    if (!prev?.s3_key) continue;
    try {
      const loaded = await PhotoService.getPhotoBase64(prev.s3_key);
      if (loaded?.data) {
        images.push({ label: `previous_${slot}`, data: loaded.data, mimeType: loaded.mimeType || 'image/jpeg' });
      }
    } catch (err) {
      logger.warn(`[truck-photo-check] previous photo ${slot} skipped (${err?.code || err?.name || 'read_failed'})`);
    }
  }
  return images;
}

function techFirstName(name) {
  const clean = String(name || '').trim();
  return clean ? clean.split(/\s+/)[0] : 'Technician';
}

async function resolveTechAndVehicle(technicianId, conn) {
  const tech = await conn('technicians')
    .where('id', technicianId)
    .first('id', 'name', 'active');
  if (!tech) fail(404, 'TECHNICIAN_NOT_FOUND', 'Technician not found.');
  let vehicle;
  try {
    vehicle = await truckForTechnician(technicianId, conn);
  } catch (err) {
    if (err?.code === 'ambiguous_truck') {
      fail(409, 'AMBIGUOUS_VEHICLE', err.message);
    }
    throw err;
  }
  if (!vehicle) {
    fail(400, 'NO_VEHICLE_ASSIGNED', 'No truck is assigned to your account. Ask the office to assign your truck.');
  }
  return { tech, vehicle };
}

async function loadOpenVehicleDefects(vehicleId, conn) {
  const rows = await conn('maintenance_alerts as a')
    .join('equipment as e', 'a.equipment_id', 'e.id')
    .whereIn('a.status', OPEN_DEFECT_STATUSES)
    .whereNotIn('a.alert_type', REMINDER_ALERT_TYPES)
    .andWhere(function whereVehicleOrKit() {
      this.where('a.equipment_id', vehicleId).orWhere('e.assigned_vehicle_id', vehicleId);
    })
    .orderBy('a.created_at', 'asc')
    .select('a.title', 'a.description', 'e.name as equipment_name');
  return rows.map((r) => {
    const title = String(r.title || r.equipment_name || '').trim();
    // The technician reads the model's answer: the alert text goes in without its cost.
    const desc = String(stripAlert(r).description || '').trim();
    return desc && !title.includes(desc) ? `${title} (${desc.slice(0, 120)})` : title;
  }).filter(Boolean);
}

function buildUserMessage({ tech, vehicle, paydayDate, openDefects, retakeSlots = null }) {
  const firstName = techFirstName(tech.name);
  const vehicleLabel = [vehicle.name, vehicle.asset_tag].filter(Boolean).join(' ').trim() || 'Work Truck';
  const defectLine = openDefects.length ? openDefects.join('; ') : 'none';
  const lines = [
    `Technician: ${firstName}. Truck: ${vehicleLabel}. Payday: ${paydayDate}.`,
    `open_defects: ${defectLine}`,
  ];
  if (retakeSlots && retakeSlots.length) {
    lines.push(`Retake check for these angles only: ${retakeSlots.join(', ')}. Judge only the supplied angles.`);
  }
  return lines.join('\n');
}

function validateModelResponse(result, expectedSlots) {
  const json = result?.json;
  if (!isPlainObject(json) || !Array.isArray(json.photos)) return 'missing_photos_array';
  const expectedSet = new Set(expectedSlots);
  const seen = new Set();
  for (const photo of json.photos) {
    if (!isPlainObject(photo) || !expectedSet.has(photo.label)) return 'unexpected_slot_label';
    if (seen.has(photo.label)) return 'duplicate_slot_label';
    if (!VALID_RESULTS.has(photo.result)) return 'invalid_photo_result';
    if (photo.result === 'fail' && !VALID_SEVERITIES.has(photo.severity)) return 'missing_fail_severity';
    if (typeof photo.reused_from_previous !== 'boolean') return 'invalid_reused_flag';
    seen.add(photo.label);
  }
  if (seen.size !== expectedSet.size) return 'missing_expected_slot';
  if (!Array.isArray(json.other_observations)) return 'missing_other_observations';
  return null;
}

function computeTruckResultFromSlots(slotEntries) {
  if (slotEntries.some((s) => s.reused_from_previous || s.result === 'fail')) return 'fail';
  if (slotEntries.some((s) => s.result === 'retake')) return 'retake_needed';
  return 'pass';
}

function buildStoredSlot(photoInput, s3Key, verdict, { isRetake = false } = {}) {
  const reused = Boolean(verdict.reused_from_previous);
  let slotResult = verdict.result;
  let severity = verdict.severity || null;
  let reason = typeof verdict.reason === 'string' ? verdict.reason.trim() : '';

  if (reused) {
    slotResult = 'fail';
    severity = severity && VALID_SEVERITIES.has(severity) ? severity : 'cleanliness';
    if (!reason) reason = 'Photo matches the image from the previous payday.';
  } else if (isRetake && slotResult === 'retake') {
    // Portal rule: a second unreadable photo counts as a fail.
    slotResult = 'fail';
    severity = 'cleanliness';
    if (!reason) reason = 'Retake photo was still too unclear to inspect.';
  } else if (slotResult === 'pass') {
    severity = null;
    reason = '';
  }

  return {
    label: photoInput.label,
    result: slotResult,
    severity: slotResult === 'fail' ? (severity || 'cleanliness') : null,
    reason,
    reused_from_previous: reused,
    reported_defect_seen: verdict.reported_defect_seen ? String(verdict.reported_defect_seen).trim() : null,
    s3_key: s3Key || null,
    sha256: photoInput.sha256,
    raw_sha256: photoInput.rawSha256,
    capture_source: photoInput.captureSource,
    captured_at: photoInput.capturedAt,
    location: photoInput.location,
  };
}

function humanSlotList(slots) {
  const names = slots.map((s) => HUMAN_SLOT_LABELS[s] || String(s).replace(/_/g, ' '));
  if (names.length <= 1) return names[0] || 'a truck photo';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

async function notifyOwnerOfFlaggedCheck({ checkId, vehicleId, tech, reasonKind, slots }) {
  const techName = tidyName(tech?.name) || 'A technician';
  const isReuse = reasonKind === 'reused';
  const action = isReuse ? 'review a reused truck check photo' : 'review a truck photo check appeal';
  const rawWhy = isReuse
    ? `${techName} submitted a truck photo matching the previous payday check.`
    : `${techName} disagreed with the truck check fail on ${humanSlotList(slots)}.`;
  try {
    await raiseAdminAlert('truck_photo_check', {
      area: 'Inventory',
      action,
      why: cutAtWord(rawWhy, MAX_WHY_CHARS),
      severity: 'needs-you',
      link: ADMIN_QUEUE_LINK,
      subject: { type: 'equipment', id: String(vehicleId) },
      doneWhen: 'truck_photo_reviewed',
      who: 'person',
    }, {
      dedupeKey: bellKeyForCheck(checkId),
      metadata: { checkId, vehicleId, reasonKind },
    });
  } catch (err) {
    if (process.env.NODE_ENV === 'test') throw err;
    logger.warn(`[truck-photo-check] owner bell failed (${err?.code || err?.name || 'error'})`);
  }
}

async function runVisionCheck({ tech, vehicle, paydayDate, openDefects, normalizedPhotos, previousCheck, retakeSlots = null }) {
  const slots = normalizedPhotos.map((p) => p.label);
  const previousImages = await loadPreviousImagesForSlots(previousCheck, slots);
  const images = [
    ...normalizedPhotos.map((p) => ({ label: p.label, data: p.data, mimeType: p.mimeType })),
    ...previousImages,
  ];
  const text = buildUserMessage({ tech, vehicle, paydayDate, openDefects, retakeSlots });
  const outcome = await dispatchWithFallback(
    MODELS.TEXT_POLICIES.truckPhotoCheck,
    {
      system: TRUCK_PHOTO_SYSTEM_PROMPT,
      text,
      images,
      jsonMode: true,
      jsonSchema: TRUCK_PHOTO_JSON_SCHEMA,
      maxTokens: 2048,
      temperature: 0.1,
      laneId: 'truck_photo_check',
      promptVersion: PROMPT_VERSION,
    },
    { validate: (res) => validateModelResponse(res, slots) },
  );
  if (!outcome?.ok || !outcome.json) {
    logger.warn(`[truck-photo-check] vision unavailable (${outcome?.reason || 'unknown'})`);
    fail(503, 'VISION_UNAVAILABLE', 'Automatic truck photo check is temporarily unavailable. Try again in a minute.');
  }
  return outcome;
}

function effectiveResultForRead(row, now) {
  if (!row) return null;
  if (row.owner_decision === 'overridden_pass') return 'pass';
  if (row.owner_decision === 'upheld') return 'fail';
  if (row.effective_result === 'retake_needed' && row.retake_deadline && new Date(row.retake_deadline).getTime() <= now.getTime()) {
    return 'fail';
  }
  return row.effective_result;
}

function serializeCheckRow(row, now = new Date()) {
  if (!row) return null;
  const photos = parseJsonArray(row.photos_json);
  const eff = effectiveResultForRead(row, now);
  return {
    id: row.id,
    technicianId: row.technician_id,
    vehicleId: row.vehicle_id,
    paydayDate: dateOnlyString(row.payday_date),
    previousCheckId: row.previous_check_id || null,
    truckResult: row.truck_result,
    effectiveResult: eff,
    reusedDetected: Boolean(row.reused_detected),
    retakeUsed: Boolean(row.retake_used),
    retakeDeadline: row.retake_deadline ? new Date(row.retake_deadline).toISOString() : null,
    retakeSlots: eff === 'retake_needed' && !row.retake_used
      ? photos.filter((p) => p.result === 'retake').map((p) => p.label)
      : [],
    photos: photos.map((p) => ({
      label: p.label,
      result: p.result,
      severity: p.severity || null,
      reason: p.reason || '',
      reusedFromPrevious: Boolean(p.reused_from_previous),
      reportedDefectSeen: p.reported_defect_seen || null,
      capturedAt: p.captured_at || null,
    })),
    otherObservations: parseJsonArray(row.other_observations),
    disagreedSlots: parseJsonArray(row.disagreed_slots),
    disagreeNote: row.disagree_note || null,
    disagreedAt: row.disagreed_at ? new Date(row.disagreed_at).toISOString() : null,
    ownerDecision: row.owner_decision || null,
    ownerNote: row.owner_note || null,
    ownerReviewedAt: row.owner_reviewed_at ? new Date(row.owner_reviewed_at).toISOString() : null,
    modelName: row.model_name,
    promptVersion: row.prompt_version,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

async function getTruckPhotoCheckStatus(rawTechnicianId, opts = {}, conn = db) {
  const technicianId = requireUuid(rawTechnicianId, 'INVALID_TECHNICIAN', 'technicianId');
  const now = opts.now instanceof Date ? opts.now : new Date();
  const vehicle = await truckForTechnician(technicianId, conn).catch((err) => {
    if (err?.code === 'ambiguous_truck') return null;
    throw err;
  });
  const rows = await conn('tech_truck_photo_checks')
    .where('technician_id', technicianId)
    .orderBy('payday_date', 'desc')
    .limit(6);
  const latest = rows[0] ? serializeCheckRow(rows[0], now) : null;
  return {
    enabled: true,
    requiredSlots: [...PHOTO_SLOTS],
    vehicle: vehicle ? { id: vehicle.id, name: vehicle.name, assetTag: vehicle.asset_tag || null } : null,
    latestCheck: latest,
    pendingRetake: latest && latest.effectiveResult === 'retake_needed' && !latest.retakeUsed
      ? { checkId: latest.id, paydayDate: latest.paydayDate, deadline: latest.retakeDeadline, slots: latest.retakeSlots }
      : null,
    recentChecks: rows.map((r) => serializeCheckRow(r, now)),
  };
}

const CLAIM_STALE_MS = 10 * 60 * 1000;

// Claim one payday submission or retake BEFORE uploads and the paid vision call, so
// overlapping taps never spend two vision calls for one saved result (Codex r3 P2 #8917).
// A claim older than CLAIM_STALE_MS counts as abandoned and is taken over.
async function claimTruckPhotoWork(claimKey, now, conn) {
  const inserted = await conn('tech_truck_photo_claims')
    .insert({ claim_key: claimKey, claimed_at: now })
    .onConflict('claim_key')
    .ignore()
    .returning('claim_key');
  if (inserted && inserted.length) return;
  const takenOver = await conn('tech_truck_photo_claims')
    .where('claim_key', claimKey)
    .andWhere('claimed_at', '<', new Date(now.getTime() - CLAIM_STALE_MS))
    .update({ claimed_at: now });
  if (!takenOver) fail(409, 'CHECK_IN_PROGRESS', 'Your truck photos are still being checked. Please wait a moment.');
}

// Released on success AND failure so a storage or provider failure can be retried.
async function releaseTruckPhotoWork(claimKey, conn) {
  try {
    await conn('tech_truck_photo_claims').where('claim_key', claimKey).del();
  } catch (err) {
    logger.warn(`[truck-photo-check] claim release skipped (${err?.code || err?.name || 'error'})`);
  }
}

async function withTruckPhotoClaim(claimKey, now, conn, work) {
  await claimTruckPhotoWork(claimKey, now, conn);
  try {
    return await work();
  } finally {
    await releaseTruckPhotoWork(claimKey, conn);
  }
}

async function submitPaydayTruckPhotos(rawTechnicianId, body = {}, opts = {}, conn = db) {
  const technicianId = requireUuid(rawTechnicianId, 'INVALID_TECHNICIAN', 'technicianId');
  const now = opts.now instanceof Date ? opts.now : new Date();
  const paydayDate = normalizePaydayDate(body.paydayDate, now);
  return withTruckPhotoClaim(`submit:${technicianId}:${paydayDate}`, now, conn,
    () => submitPaydayTruckPhotosClaimed(technicianId, paydayDate, body, now, conn));
}

async function submitPaydayTruckPhotosClaimed(technicianId, paydayDate, body, now, conn) {
  const { tech, vehicle } = await resolveTechAndVehicle(technicianId, conn);

  const existing = await conn('tech_truck_photo_checks')
    .where({ technician_id: technicianId, payday_date: paydayDate })
    .first('id', 'effective_result');
  if (existing) {
    fail(409, 'CHECK_ALREADY_EXISTS', 'A truck photo check was already submitted for this payday.');
  }

  const validated = validatePhotoList(body.photos, PHOTO_SLOTS, now.getTime());
  const normalized = await normalizeAndHashPhotos(validated);
  const previousCheck = await conn('tech_truck_photo_checks')
    .where('technician_id', technicianId)
    .andWhere('payday_date', '<', paydayDate)
    .orderBy('payday_date', 'desc')
    .first();

  const deterministicReused = findDeterministicReuseSlots(normalized, collectHashes(previousCheck?.photos_json));
  const checkId = crypto.randomUUID();

  let storedPhotos;
  let otherObservations = [];
  let modelName;

  if (deterministicReused.size > 0) {
    const keysByLabel = await uploadCheckPhotos(checkId, normalized);
    storedPhotos = normalized.map((p) => buildStoredSlot(p, keysByLabel.get(p.label), {
      result: deterministicReused.has(p.label) ? 'fail' : 'retake',
      severity: deterministicReused.has(p.label) ? 'cleanliness' : null,
      reason: deterministicReused.has(p.label)
        ? 'Photo matches an exact image from the previous payday.'
        : 'Not inspected because another angle reused a previous payday photo.',
      reused_from_previous: deterministicReused.has(p.label),
      reported_defect_seen: null,
    }));
    modelName = 'deterministic-hash';
  } else {
    const openDefects = await loadOpenVehicleDefects(vehicle.id, conn);
    // Store photos first so a storage failure never spends a vision call.
    const keysByLabel = await uploadCheckPhotos(checkId, normalized);
    const llm = await runVisionCheck({ tech, vehicle, paydayDate, openDefects, normalizedPhotos: normalized, previousCheck });
    const byLabel = new Map(llm.json.photos.map((p) => [p.label, p]));
    storedPhotos = normalized.map((p) => buildStoredSlot(p, keysByLabel.get(p.label), byLabel.get(p.label)));
    otherObservations = (llm.json.other_observations || []).map((s) => String(s || '').trim()).filter(Boolean);
    modelName = String(llm.servedModel || llm.model || MODELS.GEMINI_TRUCK_PHOTO_CHECK).slice(0, 80);
  }

  const reusedDetected = storedPhotos.some((p) => p.reused_from_previous);
  const truckResult = computeTruckResultFromSlots(storedPhotos);
  const retakeDeadline = truckResult === 'retake_needed' ? new Date(now.getTime() + RETAKE_WINDOW_MS) : null;

  let inserted;
  try {
    [inserted] = await conn('tech_truck_photo_checks').insert({
      id: checkId,
      technician_id: technicianId,
      vehicle_id: vehicle.id,
      payday_date: paydayDate,
      previous_check_id: previousCheck?.id || null,
      truck_result: truckResult,
      effective_result: truckResult,
      reused_detected: reusedDetected,
      retake_used: false,
      retake_deadline: retakeDeadline,
      photos_json: JSON.stringify(storedPhotos),
      other_observations: JSON.stringify(otherObservations),
      disagreed_slots: JSON.stringify([]),
      model_name: modelName,
      prompt_version: PROMPT_VERSION,
      created_at: now,
      updated_at: now,
    }).returning('*');
  } catch (err) {
    if (err?.code === '23505') {
      fail(409, 'CHECK_ALREADY_EXISTS', 'A truck photo check was already submitted for this payday.');
    }
    throw err;
  }

  if (reusedDetected) {
    await notifyOwnerOfFlaggedCheck({
      checkId: inserted.id,
      vehicleId: vehicle.id,
      tech,
      reasonKind: 'reused',
      slots: storedPhotos.filter((p) => p.reused_from_previous).map((p) => p.label),
    });
  }

  return serializeCheckRow(inserted, now);
}

async function loadRetakeEligibleCheck(technicianId, checkId, now, conn) {
  const check = await conn('tech_truck_photo_checks')
    .where({ id: checkId, technician_id: technicianId })
    .first();
  if (!check) fail(404, 'CHECK_NOT_FOUND', 'Truck photo check not found.');
  if (check.retake_used || check.truck_result !== 'retake_needed' || check.effective_result !== 'retake_needed') {
    fail(409, 'RETAKE_NOT_ALLOWED', 'This truck photo check is not awaiting a retake.');
  }
  if (check.retake_deadline && new Date(check.retake_deadline).getTime() <= now.getTime()) {
    await conn('tech_truck_photo_checks')
      .where('id', checkId)
      .update({ effective_result: 'fail', updated_at: now });
    fail(409, 'RETAKE_EXPIRED', 'The 24-hour retake window has closed.');
  }
  return check;
}

function buildReusedRetakeSlots(normalized, keysByLabel, deterministicReused) {
  return new Map(normalized.map((p) => [
    p.label,
    buildStoredSlot(p, keysByLabel.get(p.label), {
      result: 'fail',
      severity: 'cleanliness',
      reason: deterministicReused.has(p.label)
        ? 'Retake photo matches a previously submitted image.'
        : 'Not inspected because another retake angle reused a prior photo.',
      reused_from_previous: deterministicReused.has(p.label),
      reported_defect_seen: null,
    }, { isRetake: true }),
  ]));
}

async function submitTruckPhotoRetake(rawTechnicianId, rawCheckId, body = {}, opts = {}, conn = db) {
  const technicianId = requireUuid(rawTechnicianId, 'INVALID_TECHNICIAN', 'technicianId');
  const checkId = requireUuid(rawCheckId, 'INVALID_CHECK_ID', 'checkId');
  const now = opts.now instanceof Date ? opts.now : new Date();
  return withTruckPhotoClaim(`retake:${checkId}`, now, conn,
    () => submitTruckPhotoRetakeClaimed(technicianId, checkId, body, now, conn));
}

async function submitTruckPhotoRetakeClaimed(technicianId, checkId, body, now, conn) {
  const check = await loadRetakeEligibleCheck(technicianId, checkId, now, conn);

  const existingPhotos = parseJsonArray(check.photos_json);
  const neededSlots = existingPhotos.filter((p) => p.result === 'retake').map((p) => p.label);
  if (!neededSlots.length) fail(409, 'RETAKE_NOT_ALLOWED', 'No photos require a retake.');

  const validated = validatePhotoList(body.photos, neededSlots, now.getTime());
  const normalized = await normalizeAndHashPhotos(validated);
  const { tech, vehicle } = await resolveTechAndVehicle(technicianId, conn);
  // Never judge or merge a retake against a different truck (Codex r3 P2 #8917).
  if (String(vehicle.id) !== String(check.vehicle_id)) {
    fail(409, 'VEHICLE_CHANGED', 'Your truck assignment changed after this check. Ask the office to review it.');
  }

  const previousCheck = check.previous_check_id
    ? await conn('tech_truck_photo_checks').where('id', check.previous_check_id).first()
    : null;
  const priorHashes = collectHashes(previousCheck?.photos_json);
  for (const h of collectHashes(existingPhotos.filter((p) => neededSlots.includes(p.label)))) {
    priorHashes.add(h);
  }
  const deterministicReused = findDeterministicReuseSlots(normalized, priorHashes);

  let retakenByLabel;
  let extraObservations = [];
  let modelName = check.model_name;

  if (deterministicReused.size > 0) {
    const keysByLabel = await uploadCheckPhotos(`${checkId}_retake`, normalized);
    retakenByLabel = buildReusedRetakeSlots(normalized, keysByLabel, deterministicReused);
    modelName = 'deterministic-hash';
  } else {
    const openDefects = await loadOpenVehicleDefects(vehicle.id, conn);
    const keysByLabel = await uploadCheckPhotos(`${checkId}_retake`, normalized);
    const llm = await runVisionCheck({
      tech,
      vehicle,
      paydayDate: dateOnlyString(check.payday_date),
      openDefects,
      normalizedPhotos: normalized,
      previousCheck,
      retakeSlots: neededSlots,
    });
    const verdictByLabel = new Map(llm.json.photos.map((p) => [p.label, p]));
    retakenByLabel = new Map(normalized.map((p) => [
      p.label,
      buildStoredSlot(p, keysByLabel.get(p.label), verdictByLabel.get(p.label), { isRetake: true }),
    ]));
    extraObservations = (llm.json.other_observations || []).map((s) => String(s || '').trim()).filter(Boolean);
    modelName = String(llm.servedModel || llm.model || MODELS.GEMINI_TRUCK_PHOTO_CHECK).slice(0, 80);
  }

  const mergedPhotos = existingPhotos.map((p) => retakenByLabel.get(p.label) || p);
  const reusedDetected = Boolean(check.reused_detected) || mergedPhotos.some((p) => p.reused_from_previous);
  const truckResult = computeTruckResultFromSlots(mergedPhotos);
  const mergedObservations = [...new Set([...parseJsonArray(check.other_observations), ...extraObservations])];

  const [updated] = await conn('tech_truck_photo_checks')
    .where({ id: checkId, technician_id: technicianId, retake_used: false })
    .update({
      truck_result: truckResult,
      effective_result: truckResult,
      reused_detected: reusedDetected,
      retake_used: true,
      retake_deadline: null,
      photos_json: JSON.stringify(mergedPhotos),
      other_observations: JSON.stringify(mergedObservations),
      model_name: modelName,
      updated_at: now,
    })
    .returning('*');
  if (!updated) fail(409, 'RETAKE_NOT_ALLOWED', 'This truck photo check retake was already submitted.');

  if (reusedDetected) {
    await notifyOwnerOfFlaggedCheck({
      checkId: updated.id,
      vehicleId: vehicle.id,
      tech,
      reasonKind: 'reused',
      slots: mergedPhotos.filter((p) => p.reused_from_previous).map((p) => p.label),
    });
  }

  return serializeCheckRow(updated, now);
}

function appealableSlots(check) {
  const expiredRetake = check.effective_result === 'retake_needed';
  return parseJsonArray(check.photos_json)
    .filter((p) => p.result === 'fail' || (expiredRetake && p.result === 'retake'))
    .map((p) => p.label);
}

async function disagreeWithTruckPhotoCheck(rawTechnicianId, rawCheckId, body = {}, opts = {}, conn = db) {
  const technicianId = requireUuid(rawTechnicianId, 'INVALID_TECHNICIAN', 'technicianId');
  const checkId = requireUuid(rawCheckId, 'INVALID_CHECK_ID', 'checkId');
  const now = opts.now instanceof Date ? opts.now : new Date();

  const check = await conn('tech_truck_photo_checks')
    .where({ id: checkId, technician_id: technicianId })
    .first();
  if (!check) fail(404, 'CHECK_NOT_FOUND', 'Truck photo check not found.');
  if (check.owner_reviewed_at) {
    fail(409, 'ALREADY_REVIEWED', 'The owner has already reviewed this truck photo check.');
  }
  const effective = effectiveResultForRead(check, now);
  if (effective !== 'fail') {
    fail(409, 'NOT_FAILED', check.effective_result === 'retake_needed'
      ? 'Submit your retake photo instead of appealing a retake request.'
      : 'You can only disagree with a failed truck photo check.');
  }

  // A missed 24-hour retake scores as a fail, so its retake angles can be appealed too (Codex r3 P2 #8917).
  const failedSlots = appealableSlots(check);
  const requestedSlots = Array.isArray(body.slots) && body.slots.length
    ? [...new Set(body.slots.map((s) => String(s || '').trim().toLowerCase()))]
    : failedSlots;
  if (!requestedSlots.length || requestedSlots.some((s) => !SLOT_SET.has(s) || !failedSlots.includes(s))) {
    fail(400, 'INVALID_DISAGREE_SLOTS', 'Select one or more failed angles to appeal.');
  }
  const note = body.note != null ? String(body.note).trim().slice(0, MAX_NOTE_CHARS) || null : null;

  const [updated] = await conn('tech_truck_photo_checks')
    .where({ id: checkId, technician_id: technicianId })
    .update({
      effective_result: 'fail',
      disagreed_slots: JSON.stringify(requestedSlots),
      disagree_note: note,
      disagreed_at: now,
      updated_at: now,
    })
    .returning('*');

  const tech = await conn('technicians').where('id', technicianId).first('name');
  await notifyOwnerOfFlaggedCheck({
    checkId: updated.id,
    vehicleId: updated.vehicle_id,
    tech,
    reasonKind: 'disagreed',
    slots: requestedSlots,
  });

  return serializeCheckRow(updated, now);
}

async function presignSlotPhotos(photos) {
  const out = [];
  for (const p of photos) {
    let viewUrl = null;
    if (p?.s3_key) {
      try {
        viewUrl = await PhotoService.getViewUrl(p.s3_key, 900);
      } catch {
        viewUrl = null;
      }
    }
    out.push({
      label: p.label,
      result: p.result,
      severity: p.severity || null,
      reason: p.reason || '',
      reusedFromPrevious: Boolean(p.reused_from_previous),
      reportedDefectSeen: p.reported_defect_seen || null,
      capturedAt: p.captured_at || null,
      viewUrl,
    });
  }
  return out;
}

async function listTruckPhotoReviewQueue(conn = db) {
  const rows = await conn('tech_truck_photo_checks as c')
    .join('technicians as t', 'c.technician_id', 't.id')
    .join('equipment as e', 'c.vehicle_id', 'e.id')
    .whereNull('c.owner_reviewed_at')
    .andWhere(function whereFlagged() {
      this.where('c.reused_detected', true).orWhereNotNull('c.disagreed_at');
    })
    .orderBy('c.created_at', 'asc')
    .select(
      'c.*',
      't.name as tech_name',
      'e.name as vehicle_name',
      'e.asset_tag as vehicle_asset_tag',
    );

  const items = [];
  for (const row of rows) {
    const photos = parseJsonArray(row.photos_json);
    const disagreedSet = new Set(parseJsonArray(row.disagreed_slots));
    const flaggedOnly = photos.filter((p) => p.reused_from_previous || disagreedSet.has(p.label));
    const focusPhotos = flaggedOnly.length ? flaggedOnly : photos.filter((p) => p.result === 'fail');
    items.push({
      id: row.id,
      technicianId: row.technician_id,
      technicianName: String(row.tech_name || '').trim(),
      vehicleId: row.vehicle_id,
      vehicleLabel: [row.vehicle_name, row.vehicle_asset_tag].filter(Boolean).join(' ').trim(),
      paydayDate: dateOnlyString(row.payday_date),
      reusedDetected: Boolean(row.reused_detected),
      disagreedSlots: [...disagreedSet],
      disagreeNote: row.disagree_note || null,
      disagreedAt: row.disagreed_at ? new Date(row.disagreed_at).toISOString() : null,
      flaggedPhotos: await presignSlotPhotos(focusPhotos),
      modelName: row.model_name,
      promptVersion: row.prompt_version,
    });
  }
  return items;
}

function parseReviewInput(body, opts) {
  const decision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : '';
  if (!VALID_DECISIONS.has(decision)) {
    fail(400, 'INVALID_DECISION', 'decision must be "upheld" or "overridden_pass".');
  }
  const note = body.note != null ? String(body.note).trim().slice(0, MAX_NOTE_CHARS) || null : null;
  const now = opts.now instanceof Date ? opts.now : new Date();
  const actorId = opts.actorId && UUID_RE.test(String(opts.actorId)) ? String(opts.actorId).toLowerCase() : null;
  return { decision, note, now, actorId };
}

async function resolveTruckPhotoReview(rawCheckId, body = {}, opts = {}, conn = db) {
  const checkId = requireUuid(rawCheckId, 'INVALID_CHECK_ID', 'checkId');
  const { decision, note, now, actorId } = parseReviewInput(body, opts);

  const check = await conn('tech_truck_photo_checks').where('id', checkId).first();
  if (!check) fail(404, 'CHECK_NOT_FOUND', 'Truck photo check not found.');
  if (!check.reused_detected && !check.disagreed_at) {
    fail(409, 'NOT_FLAGGED', 'This truck photo check is not in the review queue.');
  }

  const effectiveResult = decision === 'overridden_pass' ? 'pass' : 'fail';
  const [updated] = await conn('tech_truck_photo_checks')
    .where('id', checkId)
    .update({
      owner_decision: decision,
      owner_note: note,
      owner_reviewed_at: now,
      owner_reviewed_by: actorId,
      effective_result: effectiveResult,
      updated_at: now,
    })
    .returning('*');

  try {
    await closeAdminAlertKeys(conn, [bellKeyForCheck(checkId)], 'truck_photo_reviewed', {
      resolution: decision === 'overridden_pass' ? 'Owner overrode truck photo check to pass.' : 'Owner upheld truck photo check fail.',
    });
  } catch (err) {
    logger.warn(`[truck-photo-check] close bell skipped (${err?.code || err?.name || 'error'})`);
  }

  return serializeCheckRow(updated, now);
}

/**
 * Pure monthly scorer for Scorecard v2 (10% weight).
 * Expects rows from `tech_truck_photo_checks` inside the month window.
 */
function evaluateTruckPhotoChecks(rows, now = new Date()) {
  if (!Array.isArray(rows)) fail(400, 'INVALID_ROWS', 'rows must be an array.');
  let passedChecks = 0;
  let failedChecks = 0;
  let pendingRetakeChecks = 0;
  let reusedChecks = 0;

  for (const row of rows) {
    if (row.reused_detected) reusedChecks += 1;
    const eff = effectiveResultForRead(row, now);
    if (eff === 'pass') passedChecks += 1;
    else if (eff === 'fail') failedChecks += 1;
    else if (eff === 'retake_needed') pendingRetakeChecks += 1;
  }

  const finalized = passedChecks + failedChecks;
  if (!finalized) {
    return {
      status: 'low_volume',
      score: null,
      totalChecks: rows.length,
      passedChecks,
      failedChecks,
      pendingRetakeChecks,
      reusedChecks,
    };
  }

  const hundredths = divideRoundHalfUp(BigInt(passedChecks) * 10000n, BigInt(finalized));
  return {
    status: 'scored',
    score: Number(hundredths) / 100,
    totalChecks: rows.length,
    passedChecks,
    failedChecks,
    pendingRetakeChecks,
    reusedChecks,
  };
}

/**
 * Read-only monthly scorecard reader.
 * Returns `status: 'owner_missing'` while `GATE_TECH_TRUCK_PHOTO_CHECK` is off so the
 * monthly aggregator awards 100% weight protection instead of penalizing technicians.
 */
async function readTruckPhotoMonthlyScore(rawTechnicianId, window, opts = {}, conn = db) {
  const technicianId = requireUuid(rawTechnicianId, 'INVALID_TECHNICIAN', 'technicianId');
  if (!isPlainObject(window)) fail(400, 'INVALID_WINDOW', 'window must be { from, to }.');
  const from = validCalendarDate(window.from instanceof Date ? etDateString(window.from) : window.from);
  const to = validCalendarDate(window.to instanceof Date ? etDateString(window.to) : window.to);
  if (!from || !to || from > to) fail(400, 'INVALID_WINDOW', 'window must be a valid YYYY-MM-DD range.');

  if (!techTruckPhotoCheckLive()) {
    return {
      technicianId,
      window: { from, to },
      status: 'owner_missing',
      score: null,
      totalChecks: 0,
      passedChecks: 0,
      failedChecks: 0,
      pendingRetakeChecks: 0,
      reusedChecks: 0,
    };
  }

  const now = opts.now instanceof Date ? opts.now : new Date();
  const rows = await conn('tech_truck_photo_checks')
    .where('technician_id', technicianId)
    .andWhere('payday_date', '>=', from)
    .andWhere('payday_date', '<=', to)
    .orderBy('payday_date', 'asc');

  return {
    technicianId,
    window: { from, to },
    ...evaluateTruckPhotoChecks(rows, now),
  };
}

module.exports = {
  PROMPT_VERSION,
  PHOTO_SLOTS,
  TRUCK_PHOTO_SYSTEM_PROMPT,
  TRUCK_PHOTO_JSON_SCHEMA,
  TruckPhotoCheckError,
  getTruckPhotoCheckStatus,
  submitPaydayTruckPhotos,
  submitTruckPhotoRetake,
  disagreeWithTruckPhotoCheck,
  listTruckPhotoReviewQueue,
  resolveTruckPhotoReview,
  evaluateTruckPhotoChecks,
  resolveEligiblePayday,
  readTruckPhotoMonthlyScore,
  _private: {
    validatePhotoList,
    normalizeAndHashPhotos,
    findDeterministicReuseSlots,
    computeTruckResultFromSlots,
    buildUserMessage,
    validateModelResponse,
    effectiveResultForRead,
    bellKeyForCheck,
  },
};
