/**
 * AI photo analysis for typed completions (owner spec 2026-06-12): the tech
 * attaches completion photos, taps Analyze, and the vision model returns a
 * customer-facing photo summary + per-photo captions for the report's Field
 * Photos section. AI is never in the critical path — analysis is an optional
 * draft-time assist, the tech reviews/edits before submit, and the validated
 * text persists in the immutable typedReportSnapshot / service_photos rows.
 *
 * This module is the testable core: prompt construction and response
 * parsing/validation. The Anthropic call itself lives in the route.
 */

const { findBannedCustomerCopy } = require('./activity-indicators');
const { customerCopyViolations } = require('./technician-report-copy');

const MAX_PHOTO_ANALYSIS_PHOTOS = 10;
const MAX_PHOTO_SUMMARY_CHARS = 600;
const MAX_PHOTO_CAPTION_CHARS = 200;
const STAGED_PHOTO_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildPhotoAnalysisPrompt({ schema, values = {}, photoCount = 0, serviceType = '', contextLines = [] }) {
  // Typed completions ground the prompt in the findings form; basic
  // completions pass free-form context lines (notes/observations) instead.
  const fieldLines = [
    // internal fields are tech-facing data (compliance entries, pricing
    // calibration) — they must not steer customer-facing captions.
    ...(schema?.fields || [])
      .filter((field) => !field.internal)
      .map((field) => {
        const value = values?.[field.key];
        if (value == null || String(value).trim() === '') return null;
        return `${field.label}: ${String(value).trim()}`;
      })
      .filter(Boolean),
    ...(Array.isArray(contextLines) ? contextLines.filter(Boolean) : []),
  ];
  return `You are reviewing ${photoCount} field photo${photoCount === 1 ? '' : 's'} a pest-control technician attached to today's service visit, in the order shown.

Write customer-facing copy for the service report's photo section as STRICT JSON (no markdown, no code fences):
{"photoSummary": "...", "captions": ["...", ...]}

Rules:
- "photoSummary": 1-3 sentences describing what the photos collectively document for the customer. Maximum ${MAX_PHOTO_SUMMARY_CHARS} characters.
- "captions": exactly ${photoCount} entries, one per photo in order. Each a short plain-language label of what THAT photo shows, maximum ${MAX_PHOTO_CAPTION_CHARS} characters. No numbering ("Photo 1:") — just the description.
- Observation-scoped wording only: describe what is visible. Never claim a problem is fixed, eliminated, or that the home is pest-proof/rodent-proof. Never diagnose beyond visible evidence — "consistent with" or "appears to show" is the strongest allowed framing.
- NEVER use these words/phrases: "clear", "cleared", "gone", "eliminated", "no infestation", "guaranteed", "resolved".
- Never mention chemical product names, application rates, prices, or EPA details.
- If a photo is too unclear to describe, caption it with what context suggests (e.g. "Service area photo").

Service type: ${serviceType || schema?.label || 'service visit'}
Technician findings (context only — caption what the PHOTOS show):
${fieldLines.length ? fieldLines.join('\n') : '[none recorded]'}

Return only the JSON object.`;
}

/**
 * Parse + validate the model's response. Returns
 * { ok, photoSummary, captions, violations, error }.
 */
function parsePhotoAnalysisResponse(text, { photoCount = 0 } = {}) {
  const raw = String(text || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Fall back to the first {...} block in the text.
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return { ok: false, error: 'unparseable' };
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      return { ok: false, error: 'unparseable' };
    }
  }
  // Strict shapes only: String() coercion would turn {"photoSummary":
  // {"text": "..."}} into "[object Object]" on a customer report.
  if (typeof parsed?.photoSummary !== 'string') {
    return { ok: false, error: 'invalid_shape' };
  }
  const rawCaptions = Array.isArray(parsed?.captions) ? parsed.captions : [];
  if (rawCaptions.some((c) => c != null && typeof c !== 'string')) {
    return { ok: false, error: 'invalid_shape' };
  }
  const photoSummary = parsed.photoSummary.trim().slice(0, MAX_PHOTO_SUMMARY_CHARS);
  const captions = rawCaptions
    .slice(0, photoCount)
    .map((c) => (c || '').trim().slice(0, MAX_PHOTO_CAPTION_CHARS));
  if (!photoSummary) return { ok: false, error: 'empty_summary' };
  while (captions.length < photoCount) captions.push('');
  const violations = [...new Set([
    ...findBannedCustomerCopy(photoSummary),
    ...customerCopyViolations(photoSummary),
    ...captions.flatMap((c) => [...findBannedCustomerCopy(c), ...customerCopyViolations(c)]),
  ])];
  if (violations.length) {
    return { ok: false, error: 'banned_copy', violations, photoSummary, captions };
  }
  return { ok: true, photoSummary, captions, violations: [] };
}

function validatePhotoInputCount(photos, photoIds) {
  const hasPhotos = Array.isArray(photos) && photos.length > 0;
  const hasIds = Array.isArray(photoIds) && photoIds.length > 0;
  if (!hasPhotos && !hasIds) {
    return { status: 400, error: 'photos or photoIds array is required', code: 'photos_required' };
  }
  const photoCount = hasPhotos ? photos.length : photoIds.length;
  if (photoCount > MAX_PHOTO_ANALYSIS_PHOTOS) {
    return { status: 400, error: `At most ${MAX_PHOTO_ANALYSIS_PHOTOS} photos can be analyzed`, code: 'too_many_photos' };
  }
  if (!hasPhotos && photoIds.some((id) => typeof id !== 'string' || !STAGED_PHOTO_ID_RE.test(id.trim()))) {
    return { status: 400, error: 'photoIds must be valid UUID strings', code: 'invalid_photo_ids' };
  }
  return { photoCount };
}

function validatePhotoAnalysisRequest({ photos, photoIds, findingsType, photoProfile, context, isTypedFindingsType, findingsSchemaForType, accessCodeRe }) {
  const countCheck = validatePhotoInputCount(photos, photoIds);
  if (countCheck.error) return countCheck;
  if (findingsType) {
    if (!isTypedFindingsType(findingsType)) {
      return { status: 400, error: `Unknown findings type: ${findingsType}` };
    }
    if (photoProfile?.findingsType !== findingsType) {
      return { status: 409, error: 'This service does not use that findings form.', code: 'findings_type_mismatch' };
    }
    return { schema: findingsSchemaForType(findingsType), contextLines: [], photoCount: countCheck.photoCount };
  }
  // Photo-first analysis (owner 2026-12-16): typed services may analyze photos
  // before structuredFindings are filled so captions run from visible photo
  // evidence alone (blind to booking notes).
  const schema = photoProfile?.findingsType && isTypedFindingsType(photoProfile.findingsType)
    ? findingsSchemaForType(photoProfile.findingsType)
    : null;
  const rawObs = Array.isArray(context?.observations) ? context.observations : [];
  const observations = rawObs
    .map((o) => String(o).trim())
    .filter((o) => o && (!accessCodeRe || !accessCodeRe.test(o)))
    .slice(0, 10);
  const contextLines = observations.length ? [`Observations: ${observations.join('; ').slice(0, 600)}`] : [];
  return { schema, contextLines, photoCount: countCheck.photoCount };
}

const MAX_STAGED_PHOTO_READ_BYTES = 15 * 1024 * 1024;

async function shrinkPhotoIfNeeded(buffer, contentType, maxBytes) {
  if (!maxBytes || buffer.length <= maxBytes) return { buffer, contentType };
  const sharp = require('sharp');
  const resized = await sharp(buffer)
    .rotate()
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer();
  return { buffer: resized, contentType: 'image/jpeg' };
}

async function resolvePhotoAnalysisImages({ photos, photoIds, scheduledServiceId, db, PhotoService, decodeDataUrlPhoto, maxBytes }) {
  if (Array.isArray(photos) && photos.length > 0) {
    return {
      images: photos.map((photo) => {
        const decoded = decodeDataUrlPhoto(photo?.data, { maxBytes });
        return { data: decoded.buffer.toString('base64'), mimeType: decoded.mimeType };
      }),
      responseMeta: {},
    };
  }
  const cleanIds = photoIds.map((id) => String(id).trim());
  if (new Set(cleanIds).size !== cleanIds.length) {
    return { error: 'Duplicate photoIds are not allowed', status: 400, code: 'duplicate_photo_ids' };
  }
  const rows = await db('scheduled_service_photo_staging')
    .where({ scheduled_service_id: scheduledServiceId })
    .whereIn('id', cleanIds)
    .select('id', 's3_key');
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  if (cleanIds.some((id) => !byId.has(id))) {
    return { error: 'One or more staged photos were not found for this visit', status: 404, code: 'photo_not_found' };
  }
  const images = [];
  for (const id of cleanIds) {
    const raw = await PhotoService.getPhotoBuffer(byId.get(id).s3_key, { maxBytes: MAX_STAGED_PHOTO_READ_BYTES });
    const ready = await shrinkPhotoIfNeeded(raw.buffer, raw.contentType, maxBytes);
    images.push({ data: ready.buffer.toString('base64'), mimeType: ready.contentType });
  }
  return { images, responseMeta: { photoIds: cleanIds } };
}

module.exports = {
  MAX_PHOTO_ANALYSIS_PHOTOS,
  MAX_PHOTO_SUMMARY_CHARS,
  MAX_PHOTO_CAPTION_CHARS,
  buildPhotoAnalysisPrompt,
  parsePhotoAnalysisResponse,
  validatePhotoAnalysisRequest,
  resolvePhotoAnalysisImages,
};
