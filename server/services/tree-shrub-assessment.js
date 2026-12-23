/**
 * Tree & Shrub Health Assessment Service
 *
 * Gemini-first vision analysis that scores landscape-plant health from the
 * visit's tree/shrub photos, mirroring lawn-visit-assessment.js. Owner ruling
 * 2026-12-18 ("go neon"): runs through the shared guarded dispatchWithFallback
 * chain on TEXT_POLICIES.treeShrubAssessment — Gemini 4 Neon primary (30s hard
 * deadline -> Gemini 3.8 Flash fast retry) -> GPT-6.2 Sol cross-provider
 * backup — matching Lawn and all non-lawn service report photo analysis.
 * Produces the five customer-facing diagnosis categories as 0-100 "health"
 * scores (higher = healthier / fewer problem signals), persists a
 * tree_shrub_assessments row, and exposes the report loader
 * (buildTreeShrubAssessmentReportData) that shapes a stored assessment into
 * the payload buildTreeShrubReportV2 consumes.
 *
 * GUARDRAIL: the vision models rate the SEVERITY of visible signals (none → severe);
 * we never ask them to "confirm" a pest or disease. Severity → health score is a
 * deterministic ramp, and the report copy says "signals", never "infestation"/"diseased"
 * unless a tech confirms it (tech_confirmed_pest / tech_confirmed_disease).
 */

const crypto = require('crypto');
const Ajv = require('ajv');
const db = require('../models/db');
const logger = require('./logger');
const MODELS = require('../config/models');
const { dispatchWithFallback } = require('./llm/call');
const { fastFlashRetryOptions } = require('./lawn-visit-assessment');
const {
  TECH_FINDING_LABELS, PALM_CROWN_PROMPT_RULE, techFindingsCopyLive, normalizeTechFindings, editText,
  hideFrozenFindingsInScores, loadFrozenTechFindingsByRecord,
} = require('./service-report/tree-shrub-tech-findings');
const tsLighting = require('./tree-shrub-lighting');
const { withoutScoreText, ratesAnything } = require('./service-report/report-without-scores');
const { customerCopyViolations } = require('./service-report/technician-report-copy');
const {
  validMonth: validWatchMonth, normalizeWatchSignals, watchListPromptBlock,
} = require('../config/tree-shrub-watch-list');

// Order-independent content hash of a set of photo data URLs (each hashed, then
// hashed together) so the review signature can be bound to the EXACT photos scored —
// swapping photos at the same count then changes the hash and fails verification.
function treeShrubPhotosHash(dataList = []) {
  const h = crypto.createHash('sha256');
  for (const d of (Array.isArray(dataList) ? dataList : [])) {
    h.update(crypto.createHash('sha256').update(String(d == null ? '' : d)).digest('hex'));
  }
  return h.digest('hex');
}

// HMAC binding the preview's score VALUES (fixed field order — order-independent of
// JSON) + scoredCount + serviceId + a hash of the exact photos scored + the
// observation text, so the completion handler can prove the reviewed scores AND copy
// it's about to persist actually came from THIS server's /assess-preview for THESE
// photos. A tampered/stale client can't forge it → the handler re-scores instead.
function treeShrubReviewSignature(scores = {}, scoredCount, serviceId, photosHash, observations) {
  const obsHash = crypto.createHash('sha256').update(String(observations == null ? '' : observations)).digest('hex');
  const canon = ['foliageFullness', 'leafColorVigor', 'pestActivity', 'diseaseLeafSpot', 'waterHeatStress', 'overallScore']
    .map((k) => (scores && scores[k] != null ? scores[k] : '')).join(',')
    + `|${scoredCount == null ? '' : scoredCount}|${serviceId || ''}|${photosHash || ''}|${obsHash}`;
  return crypto.createHmac('sha256', process.env.JWT_SECRET || 'tree-shrub-review-key').update(canon).digest('hex');
}

const TREE_SHRUB_REVIEW_SCORE_KEYS = [
  'foliageFullness',
  'leafColorVigor',
  'pestActivity',
  'diseaseLeafSpot',
  'waterHeatStress',
  'overallScore',
];
const keysetOf = (keys) => [...keys].sort().join('|');
const TREE_SHRUB_REVIEW_SCORE_KEYSET = keysetOf(TREE_SHRUB_REVIEW_SCORE_KEYS);
const SIGN_KEYS = TREE_SHRUB_REVIEW_SCORE_KEYS.filter((key) => key !== 'overallScore');

// What the signed preview said about each sign. `scores` is a preview taken before the visit read
// stopped rating plants (an open tab, or a saved visit packet that replays): its numbers are checked
// as they were signed, then read as words.
const reviewedRead = (review) => review?.signs || review?.scores || null;
function reviewedReadProblem(review) {
  const read = reviewedRead(review);
  if (Object.prototype.toString.call(read) !== '[object Object]') return 'signs_invalid';
  const words = Boolean(review.signs);
  if (keysetOf(Object.keys(read)) !== (words ? keysetOf(SIGN_KEYS) : TREE_SHRUB_REVIEW_SCORE_KEYSET)) return 'sign_keys_invalid';
  const valid = words
    ? (value) => Object.hasOwn(SEVERITY_INDEX, value)
    : (value) => Number.isFinite(value) && value >= 0 && value <= 100;
  return Object.values(read).every(valid) ? null : 'sign_values_invalid';
}

const TREE_SHRUB_REVIEW_DECISION_KEYS = {
  foliage_fullness: 'foliageFullness',
  leaf_color_vigor: 'leafColorVigor',
  pest_activity: 'pestActivity',
  disease_leaf_spot: 'diseaseLeafSpot',
  water_heat_mechanical_stress: 'waterHeatStress',
};
const validateReviewDecisions = new Ajv().compile({
  type: 'array', maxItems: 5,
  items: {
    type: 'object', required: ['key', 'action'],
    properties: {
      key: { enum: Object.keys(TREE_SHRUB_REVIEW_DECISION_KEYS) },
      action: { enum: ['monitor', 'confirmed', 'hidden', 'edit'] },
    },
  },
});

// Validate the signed preview contract used by Generate. The HMAC proves only
// that these photo-model signs and observations came from this server's
// preview for this service and photo-set hash. It never converts a visual
// signal into a technician-confirmed pest, disease, deficiency, or diagnosis.
function validateTreeShrubReviewForReport(review, { serviceId } = {}) {
  const invalid = (reason) => ({ ok: false, reason });
  if (Object.prototype.toString.call(review) !== '[object Object]') return invalid('review_shape');
  if (review.confirmed !== true) return invalid('review_not_confirmed');
  if (!serviceId) return invalid('service_id_missing');

  const scoredCount = review.scoredCount;
  const photoCount = review.photoCount;
  if (scoredCount !== photoCount || ![1, 2, 3, 4, 5].includes(photoCount)) return invalid('photo_count_mismatch');
  if (!/^[a-f0-9]{64}$/.test(String(review.photosHash))) return invalid('photos_hash_invalid');
  if (!/^[a-f0-9]{64}$/.test(String(review.signature))) return invalid('signature_invalid');
  if (typeof review.observations !== 'string') return invalid('observations_invalid');

  const problem = reviewedReadProblem(review);
  if (problem) return invalid(problem);

  const decisions = review.decisions;
  if (!validateReviewDecisions(decisions)
    || new Set(decisions.map((decision) => decision.key)).size !== decisions.length) {
    return invalid('decisions_invalid');
  }

  const expected = treeShrubReviewSignature(
    reviewedRead(review),
    scoredCount,
    serviceId,
    review.photosHash,
    review.observations,
  );
  if (review.signature !== expected) return invalid('signature_mismatch');

  const hiddenSigns = new Set(decisions
    .filter((decision) => decision.action === 'hidden')
    .map((decision) => TREE_SHRUB_REVIEW_DECISION_KEYS[decision.key]));
  const signs = signWords(reviewedRead(review));
  for (const key of hiddenSigns) delete signs[key];

  const grounding = {
    source: 'reviewed_photo_signals',
    signs,
    scoredCount,
    photoCount,
    photosHash: review.photosHash,
    // Any hidden signal can make the aggregate prose contradict the
    // technician's review, so drop it whole.
    observations: hiddenSigns.size ? '' : review.observations.trim(),
    hasHidden: hiddenSigns.size > 0,
  };
  if (techFindingsCopyLive()) {
    // GATE_TS_TECH_FINDINGS_COPY: the writer also hears the technician's own
    // confirmed / edited findings. An edited category's photo-read sign and the
    // aggregate prose (written from the read the edit replaces) stay out.
    // Normalized: an edit with nothing printable left reads as a hide, so its
    // sign goes like any hide's.
    const techFindings = normalizeTechFindings(decisions);
    const replaced = techFindings.filter((f) => f.action === 'hidden' || editText(f));
    for (const f of replaced) delete grounding.signs[TREE_SHRUB_REVIEW_DECISION_KEYS[f.key]];
    if (replaced.length) {
      grounding.hasHidden = grounding.hasHidden || techFindings.some((f) => f.action === 'hidden');
      grounding.observations = '';
    }
    grounding.techFindings = techFindings;
  }
  return { ok: true, grounding };
}

// Presigner for S3-backed photos (same view-URL helper the lawn report uses).
let PhotoService = null;
try { PhotoService = require('./photos'); } catch { PhotoService = null; }

const VISION_READ_TIMEOUT_MS = 75 * 1000;
const VISION_MAX_OUTPUT_TOKENS = 2048; // thinking/reasoning spend counts against this ceiling

// Severity word → 0-100 "health" display (higher = healthier). Same ramp as the
// lawn scorer's FUNGUS_DISPLAY so the two reports agree on how a signal reads.
const SEVERITY_DISPLAY = { none: 95, minor: 75, moderate: 50, severe: 20 };
const SEVERITY_INDEX = { none: 0, minor: 1, moderate: 2, severe: 3 };
const SEVERITY_REVERSE = ['none', 'minor', 'moderate', 'severe'];

// The two leaf signs reach the report's "watch" copy ("minor thinning") at minor; its "needs attention" copy
// ("noticeable bare stems") starts at moderate.
const LEAF_DISPLAY = { ...SEVERITY_DISPLAY, minor: 62 };
const LEAF_SIGN_KEYS = new Set(['foliageFullness', 'leafColorVigor']);

// A visit's signs in words. A number is an older signed preview's reading: it becomes the word whose report
// band it was reviewed in.
function signWord(value, key) {
  if (Object.hasOwn(SEVERITY_INDEX, value)) return value;
  const n = tsScoreValue(value);
  if (n == null) return null;
  const floors = LEAF_SIGN_KEYS.has(key) ? [70, 55, 35] : [85, 70, 35];
  return SEVERITY_REVERSE[floors.findIndex((floor) => n >= floor)] || 'severe';
}
const signWords = (read) => Object.fromEntries(SIGN_KEYS.map((key) => [key, signWord(read?.[key], key)]));
// The report's copy tables are banded, so a word stands in at its band. In memory only: never
// stored, sent or shown.
const signBands = (signs) => Object.fromEntries(SIGN_KEYS.map((key) => [key, (LEAF_SIGN_KEYS.has(key) ? LEAF_DISPLAY : SEVERITY_DISPLAY)[signs?.[key]] ?? null]));

// Shortest observation paragraph accepted as a real read. The prompt asks for
// 2-3 homeowner sentences; 20 characters is below any real sentence and above
// placeholder replies ("n/a", "none", "ok", "see photo").
const OBSERVATIONS_MIN_LENGTH = 20;

// THE declared shape of one vision provider's JSON reply — the single source
// for the prompt's "Return this exact JSON structure" block (VISION_JSON_SHAPE),
// the field lists every merge below iterates (NUMERIC_SCORE_FIELDS /
// SEVERITY_SCORE_FIELDS), and validation — both the per-provider gate that
// decides the Claude fallback (isValidTreeShrubScores) and the admin lane's
// completeness gate (isCompleteVisionResult). A field added here is prompted
// for, merged, and validated with no other edit.
const VISION_RESULT_SCHEMA = {
  foliage_fullness: { kind: 'score', min: 0, max: 100 },
  leaf_color_vigor: { kind: 'score', min: 0, max: 100 },
  pest_signals: { kind: 'severity', values: SEVERITY_REVERSE },
  disease_signals: { kind: 'severity', values: SEVERITY_REVERSE },
  water_heat_stress: { kind: 'severity', values: SEVERITY_REVERSE },
  pruning_mechanical: { kind: 'severity', values: SEVERITY_REVERSE },
  observations: { kind: 'text', minLength: OBSERVATIONS_MIN_LENGTH },
};

// A visit's read names what is visible and rates nothing (owner 2026-12-22: no score of any kind).
// Photo ID and the staff photo assessment keep the read above.
const { foliage_fullness: _fullness, leaf_color_vigor: _vigor, ...SHARED_RESULT_FIELDS } = VISION_RESULT_SCHEMA;
const VISIT_RESULT_SCHEMA = {
  thin_foliage: { kind: 'severity', values: SEVERITY_REVERSE },
  off_color_foliage: { kind: 'severity', values: SEVERITY_REVERSE },
  ...SHARED_RESULT_FIELDS,
};

const schemaFieldsOfKind = (kind) => Object.keys(VISION_RESULT_SCHEMA)
  .filter((field) => VISION_RESULT_SCHEMA[field].kind === kind);
const NUMERIC_SCORE_FIELDS = schemaFieldsOfKind('score');
const SEVERITY_SCORE_FIELDS = schemaFieldsOfKind('severity');
const LEAF_SIGN_FIELDS = ['thin_foliage', 'off_color_foliage'];

// Per-kind rendering of a schema field in the prompt's JSON block, and the
// per-kind validator for a provider's value. Every kind in the schema has one
// of each (pinned by tests), so neither the prompt nor the validator can
// drift from the schema.
const SCHEMA_PROMPT_SHAPES = {
  score: (spec) => `<number ${spec.min}-${spec.max}>`,
  severity: (spec) => `<${spec.values.map((word) => `"${word}"`).join(' | ')}>`,
  text: () => '"<one concise paragraph>"',
};
const SCHEMA_VALIDATORS = {
  // A real number in range — not num()'s coercion (false → 0) and not
  // clampScore's rescue of 250 / -5. NaN/Infinity fail the range. Quoted
  // numbers ("82") are formatting noise normalizeTreeShrubScores converts
  // BEFORE a provider reply is validated; an unconverted string fails.
  score: (value, spec) => typeof value === 'number' && value >= spec.min && value <= spec.max,
  // An exact severity word (case/whitespace-insensitive, as normalizeSeverity
  // reads it) — never the "none" default an unknown word falls back to.
  severity: (value, spec) => typeof value === 'string' && spec.values.includes(value.trim().toLowerCase()),
  // Real prose: whitespace-only or placeholder-short text is not a read.
  text: (value, spec) => typeof value === 'string' && value.trim().length >= spec.minLength,
};

const jsonShape = (schema) => `{\n${Object.entries(schema)
  .map(([field, spec]) => `  "${field}": ${SCHEMA_PROMPT_SHAPES[spec.kind](spec)}`)
  .join(',\n')}\n}`;

const buildVisionPrompt = ({ fields, leafTells, rule, schema }) => `You are a tree & shrub (landscape ornamental) plant-health assessment tool for a professional lawn & pest company in Southwest Florida. Analyze the provided photo of shrubs, hedges, palms, trees, or landscape beds and return ONLY a JSON object with the ${fields} below. Base your analysis strictly on what is visible.

You flag SIGNALS, never a confirmed diagnosis. Report pest-pressure and disease-like SIGNALS — never assert an "infestation" or a confirmed "disease".

BE SPECIFIC, NOT GENERIC. When the visual pattern points to a recognizable cause, NAME it using "consistent with" language: name the likely pest group (scale, mealybugs, whiteflies, spider mites, thrips, caterpillars, palm aphids), the likely disease (fungal leaf spot such as Pestalotiopsis or Bipolaris, Graphiola false smut, sooty mold, powdery mildew, anthracnose), or the likely SPECIFIC nutrient deficiency by its species-typical pattern:
- Potassium deficiency (the most common SWFL palm deficiency): OLDER fronds yellowing with translucent yellow-orange speckling and necrotic leaflet tips; the palm pulls potassium from old fronds to feed new growth.
- Magnesium deficiency on palms: broad yellow band along the edges of OLDER fronds with a green center.
- Manganese deficiency on palms/cycads: frizzled, weak, or yellowing NEW growth.
- Iron deficiency: interveinal yellowing on NEW growth, common in alkaline soil.
Note when one issue likely feeds another (nutritional stress opening the door to fungal leaf spot, honeydew from sap-feeders growing sooty mold).
Diagnosis-only palm problems are NEVER named (owner 2026-10-03): a shelf-like conk at the base of a trunk, a collapsed or dead spear leaf, or a palm declining as a whole is described only by what is visible, with a note that it needs an in-person diagnosis. Do not name any trunk-rot, wilt or phytoplasma disease.

DO NOT FLAG NORMAL PLANT ANATOMY. Many palms carry a natural reddish-brown woolly fuzz (tomentum) on the crownshaft, emerging spear, and leaf bases — dense, uniform, velvety fuzz there is normal anatomy, not scale or pests. Only report scale-like bumps that are hard, shell-like, sticky, or irregularly scattered on leaf and twig surfaces. When unsure, describe it as "worth a touch-check" rather than a pest signal.

"A nutrient-related pattern" or "some pest activity" is too vague to act on — say WHICH one the pattern is consistent with, while keeping it a signal, not a confirmed diagnosis.

Agronomic tells to weigh:
${leafTells}
- Pest-pressure SIGNALS: chewed leaves, stippling, webbing, scale-like bumps, sooty mold, whitefly-like residue, or distorted growth.
- Disease / leaf-spot SIGNALS: leaf spots, blight-like patterns, mildew-like residue, blackened foliage, spotting clusters, or disease-like discoloration.
- Water / heat / mechanical stress: wilt, crispy leaf margins, leaf drop, sun scorch, over-pruning, hedge scalping, broken branches, storm/mechanical damage, or standing water / wet-bed clues.

Write "observations" as ONE concise, plain-English paragraph for a homeowner — 2-3 sentences, no contradictions, no lists.${rule}

Return this exact JSON structure and nothing else — no markdown, no backticks, no preamble:
${jsonShape(schema)}`;
const VISION_PROMPT = buildVisionPrompt({
  fields: 'scores',
  leafTells: `- Foliage fullness: dense, full canopy with even coverage scores high; thin/sparse areas, bare stems, hedge gaps, or dieback score low.
- Leaf color & vigor: vibrant, even color and healthy new growth score high; yellowing, browning, bronzing, pale new growth, dull/uneven color, or leaf scorch score low.`,
  rule: '',
  schema: VISION_RESULT_SCHEMA,
});
const VISIT_PROMPT = buildVisionPrompt({
  fields: 'fields',
  leafTells: `- Thin foliage: thin or sparse areas, bare stems, hedge gaps, or dieback. "none" when the canopy is full and even.
- Off-color foliage: yellowing, browning, bronzing, pale new growth, dull or uneven color, or leaf scorch. "none" when the color is even and healthy.`,
  rule: ' Never rate the plants: no number, percent, grade or overall verdict.',
  schema: VISIT_RESULT_SCHEMA,
});

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
const clampScore = (v) => (v == null ? null : Math.max(0, Math.min(100, Math.round(v))));

// Null/undefined/'' → null, never 0 (the Number(null) === 0 trap). Integer DB
// columns can legitimately hold 0, so only blank-ish values become null.
function tsScoreValue(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeSeverity(v) {
  const s = String(v || '').trim().toLowerCase();
  return SEVERITY_INDEX[s] != null ? s : 'none';
}

// ── Schema validation (mirrors lawn-assessment.js's isValidVisionScores) ────────
// Codex P1 (2026-09-24, #4730): a syntactically valid but incomplete/malformed
// response (e.g. `{}`, or a score outside 0-100) is still a truthy object —
// without this check it reads as a real result, skips the Claude fallback, and
// lets a missing field become a false "zero health" finding. Validates the
// VISION_PROMPT contract, i.e. VISION_RESULT_SCHEMA (which renders it).

// Models sometimes quote numbers ("82") or capitalize enums ("None"). Coerce
// those in place first so the validator rejects only genuinely missing or
// out-of-range fields, not formatting noise. Field lists come from
// VISION_RESULT_SCHEMA.
function normalizeTreeShrubScores(parsed) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  for (const field of NUMERIC_SCORE_FIELDS) {
    const v = parsed[field];
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) parsed[field] = Number(v);
  }
  for (const field of [...SEVERITY_SCORE_FIELDS, ...LEAF_SIGN_FIELDS]) {
    if (typeof parsed[field] === 'string') parsed[field] = parsed[field].trim().toLowerCase();
  }
  // GATE_TS_LIGHTING: the light answer becomes a closed word (a missing or invalid
  // one is `unknown`) and is never part of the validity check. Gate off: untouched.
  if (tsLighting.lightingLive()) tsLighting.normalizeLightFields(parsed);
  return parsed;
}

// One provider reply against VISION_RESULT_SCHEMA — the same per-kind
// SCHEMA_VALIDATORS walk isCompleteVisionResult uses, so the provider gate
// (which decides the Claude fallback) and the admin lane's completeness gate
// can never disagree about what a valid reply is. Every schema field must be
// present and valid, including a real observations paragraph.
function isValidTreeShrubScores(parsed, schema = VISION_RESULT_SCHEMA) {
  if (!parsed || typeof parsed !== 'object') return false;
  return Object.entries(schema)
    .every(([field, spec]) => SCHEMA_VALIDATORS[spec.kind](parsed[field], spec));
}

// Raw model scores → the five customer-facing 0-100 health categories.
function toCategoryScores(raw = {}) {
  const pest = normalizeSeverity(raw.pest_signals);
  const disease = normalizeSeverity(raw.disease_signals);
  const water = normalizeSeverity(raw.water_heat_stress);
  const pruning = normalizeSeverity(raw.pruning_mechanical);
  return {
    foliageFullness: clampScore(num(raw.foliage_fullness)),
    leafColorVigor: clampScore(num(raw.leaf_color_vigor)),
    pestActivity: SEVERITY_DISPLAY[pest],
    diseaseLeafSpot: SEVERITY_DISPLAY[disease],
    // Worst (lowest-health) of water/heat vs pruning/mechanical so one severe
    // stressor isn't diluted by a clean one.
    waterHeatStress: Math.min(SEVERITY_DISPLAY[water], SEVERITY_DISPLAY[pruning]),
  };
}

// The merged read of a visit's photos → its signs in words.
function visitSigns(raw = {}) {
  const worse = [raw.water_heat_stress, raw.pruning_mechanical].map(normalizeSeverity)
    .sort((a, b) => SEVERITY_INDEX[b] - SEVERITY_INDEX[a])[0];
  return {
    foliageFullness: normalizeSeverity(raw.thin_foliage),
    leafColorVigor: normalizeSeverity(raw.off_color_foliage),
    pestActivity: normalizeSeverity(raw.pest_signals),
    diseaseLeafSpot: normalizeSeverity(raw.disease_signals),
    waterHeatStress: worse,
  };
}

// Weighted overall — foliage + color carry the "is it thriving" read; the three
// signal categories pull it down when present. Average of available categories.
function calculateOverall(scores = {}) {
  const vals = ['foliageFullness', 'leafColorVigor', 'pestActivity', 'diseaseLeafSpot', 'waterHeatStress']
    .map((k) => num(scores[k])).filter((v) => v != null);
  if (!vals.length) return null;
  return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
}

// ── Vision API calls (mirror lawn-assessment.js) ────────────────────────────────

// GATE_TS_TECH_FINDINGS_COPY (owner 2026-10-01): photos are ground level, so the
// read may only describe what a whole-palm or oldest-fronds shot shows. Gate off
// = VISION_PROMPT exactly as before.
// The watch list (GATE_TS_WATCH_LIST) is NEVER in this prompt: the main read
// writes the observations that reach customer copy, so it depends only on the
// tech-findings gate. Watch signals come from their own call (readWatchSignals).
function visionPromptText({ visit = false } = {}) {
  // GATE_TS_LIGHTING: the same prompt plus the light ask; gate off = the text below, unchanged.
  const prompt = techFindingsPromptText(visit ? VISIT_PROMPT : VISION_PROMPT);
  return tsLighting.lightingLive() ? tsLighting.withLightPrompt(prompt) : prompt;
}
function techFindingsPromptText(base) {
  if (!techFindingsCopyLive()) return base;
  const rule = `${PALM_CROWN_PROMPT_RULE} In "observations", never call a palm's crown, spear leaf or newest fronds healthy, fine or normal; if only the crown is in view, say it is not clearly visible.`;
  const marker = 'Return this exact JSON structure';
  return base.replace(marker, `${rule}\n\n${marker}`);
}

// GATE_TS_WATCH_LIST read at call time (strict opt-in, dark by default).
function watchListLive() {
  const gates = require('../config/feature-gates');
  return typeof gates.tsWatchListLive === 'function' && gates.tsWatchListLive() === true;
}
// The visit month the watch list applies to: the gate on and a valid 1-12
// month, else null (every watch-list path then stays off).
function activeWatchMonth(month) {
  return watchListLive() ? validWatchMonth(month) : null;
}
function parseValidTreeShrubRead(json, schema) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const copy = { ...json };
  normalizeTreeShrubScores(copy);
  return isValidTreeShrubScores(copy, schema) ? copy : null;
}

// Guarded cross-provider vision chain (owner 2026-12-18 "go neon"):
// Gemini 4 Neon primary (30s hard cap -> Gemini 3.8 Flash retry) -> GPT-6.2 Sol
// cross-provider backup via shared dispatchWithFallback (preserving circuit
// breaker, call ledger, and schema-validation retry semantics).
async function callVisionChain(base64Image, mimeType, { visit = false } = {}) {
  const schema = visit ? VISIT_RESULT_SCHEMA : VISION_RESULT_SCHEMA;
  const policy = MODELS.TEXT_POLICIES.treeShrubAssessment;
  try {
    const outcome = await dispatchWithFallback(policy, {
      text: visionPromptText({ visit }),
      images: [{ data: base64Image, mimeType: mimeType || 'image/jpeg' }],
      jsonMode: true,
      maxTokens: VISION_MAX_OUTPUT_TOKENS,
      temperature: 0.2,
      reasoningEffort: 'medium',
      timeoutMs: VISION_READ_TIMEOUT_MS,
      laneId: 'tree_shrub',
    }, {
      validate: (candidate) => (parseValidTreeShrubRead(candidate.json, schema) ? null : 'schema_invalid:tree_shrub'),
      reserveFallbackBudget: true,
      hardDeadline: true,
      ...fastFlashRetryOptions(policy),
    });
    if (!outcome || !outcome.ok) {
      logger.warn(`[tree-shrub-assessment] vision chain unavailable (${(outcome && outcome.reason) || 'error'})`);
      return { gemini: null, openai: null, claude: null };
    }
    const parsed = parseValidTreeShrubRead(outcome.json, schema);
    if (!parsed) {
      logger.warn('[tree-shrub-assessment] vision chain response failed schema validation');
      return { gemini: null, openai: null, claude: null };
    }
    return {
      gemini: outcome.provider === MODELS.PROVIDER.GEMINI ? parsed : null,
      openai: outcome.provider === MODELS.PROVIDER.OPENAI ? parsed : null,
      claude: outcome.provider === MODELS.PROVIDER.ANTHROPIC ? parsed : null,
    };
  } catch (err) {
    logger.error(`Tree-shrub assessment vision chain failed: ${err.message}`);
    return { gemini: null, openai: null, claude: null };
  }
}

// GATE_TS_WATCH_LIST: the watch-signal read. A SEPARATE, small call with its own
// prompt, so the list can never steer the main read's scores or the
// observations that reach customer copy. It asks for the keys and nothing else
// (no scores, no prose). It rides the shared LLM dispatcher like every other
// photo lane (MODELS.TEXT_POLICIES.treeShrubWatchSignals: Gemini, OpenAI on a
// miss; call ledger and cost rows under lane ts_watch_signals), never a raw
// fetch. Any failure is null ("no read", never a clean []): it can never fail the
// main read, and the sheet must not show an unavailable read as "nothing
// flagged". Known keys on the month's list only.
const WATCH_READ_MAX_OUTPUT_TOKENS = 1024; // a short key list plus Gemini 3.x thinking spend
// The watch read is optional, so it never holds a finished main read for long:
// the chain's legs share this budget (timeoutMs, enforced per leg by the chain's
// own hard deadline) and a second deadline here covers an adapter that ignores both.
const WATCH_READ_MAX_MS = 20 * 1000;
const WATCH_READ_GRACE_MS = 1000;

// The normalized keys when the answer has a watch_signals array whose every
// entry is a string key on this month's list; anything else is null.
function conformingWatchSignals(json, month) {
  if (!json || !Array.isArray(json.watch_signals)) return null;
  const signals = normalizeWatchSignals(json.watch_signals, month);
  const conforming = json.watch_signals.every((entry) => typeof entry === 'string'
    && signals.includes(entry.trim().toLowerCase()));
  return conforming ? signals : null;
}

async function readWatchSignals(base64Image, mimeType, month) {
  let timer;
  try {
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), WATCH_READ_MAX_MS + WATCH_READ_GRACE_MS);
      if (typeof timer.unref === 'function') timer.unref();
    });
    const outcome = await Promise.race([
      Promise.resolve().then(() => dispatchWithFallback(MODELS.TEXT_POLICIES.treeShrubWatchSignals, {
        text: watchListPromptBlock(month),
        images: [{ data: base64Image, mimeType: mimeType || 'image/jpeg' }],
        jsonMode: true,
        maxTokens: WATCH_READ_MAX_OUTPUT_TOKENS,
        thinkingLevel: 'LOW',
        reasoningEffort: 'low',
        timeoutMs: WATCH_READ_MAX_MS,
        laneId: 'ts_watch_signals',
      }, {
        // A nonconforming answer is a failed leg (its ledger row is flipped by the
        // chain), so the OpenAI stand-in gets its turn.
        validate: (result) => (conformingWatchSignals(result.json, month) ? null : 'schema_invalid:watch_signals'),
        reserveFallbackBudget: true,
        hardDeadline: true,
      })),
      deadline,
    ]);
    if (!outcome || !outcome.ok) {
      logger.warn(`Tree-shrub watch-signal read unavailable (${(outcome && outcome.reason) || 'timeout'})`);
      return null;
    }
    const signals = conformingWatchSignals(outcome.json, month);
    if (!signals) logger.warn('Tree-shrub watch-signal read answered with no usable watch_signals');
    return signals;
  } catch (err) {
    logger.warn(`Tree-shrub watch-signal read failed: ${err.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Merge two raw model results: average the 0-100 fields, average the severity
// indices (rounded), and flag a divergence when the two disagree by 2+ levels.
function averageScores(claude, gemini) {
  const divergenceFlags = [];
  if (!claude && !gemini) return { composite: null, divergenceFlags };
  if (!claude) return { composite: gemini, divergenceFlags };
  if (!gemini) return { composite: claude, divergenceFlags };

  const composite = {};
  for (const f of NUMERIC_SCORE_FIELDS) {
    const c = num(claude[f]); const g = num(gemini[f]);
    if (c != null && g != null) {
      composite[f] = Math.round((c + g) / 2);
      if (Math.abs(c - g) > 20) divergenceFlags.push({ metric: f, claude: c, gemini: g, gap: Math.abs(c - g) });
    } else composite[f] = c ?? g;
  }
  for (const f of SEVERITY_SCORE_FIELDS) {
    // Mirror the numeric fields: a MISSING field (model omitted it) must not be
    // counted as a clean "none" read that averages a real signal down — use the
    // available model's value. An explicit "none" still counts as a real read.
    const cHas = claude[f] != null;
    const gHas = gemini[f] != null;
    const ci = SEVERITY_INDEX[normalizeSeverity(claude[f])];
    const gi = SEVERITY_INDEX[normalizeSeverity(gemini[f])];
    if (cHas && gHas) {
      composite[f] = SEVERITY_REVERSE[Math.round((ci + gi) / 2)];
      if (Math.abs(ci - gi) >= 2) divergenceFlags.push({ metric: f, claude: SEVERITY_REVERSE[ci], gemini: SEVERITY_REVERSE[gi], gap: Math.abs(ci - gi) });
    } else {
      composite[f] = SEVERITY_REVERSE[cHas ? ci : (gHas ? gi : 0)];
    }
  }
  // Gemini's prose wins the observations slot (owner 2026-07-21: on real
  // field photos Gemini produced the named-diagnosis specificity we want —
  // K-deficiency patterns, fungal genera, tomentum-vs-scale calls). Claude
  // stands in when Gemini has no read. Since 2026-09-24 analyzePhoto only
  // ever hands this function ONE result (Gemini, or Claude as its fallback)
  // — the both-present branch above only runs for a direct caller that passes
  // two results itself (e.g. dual-input unit tests); live scoring no longer
  // averages two models.
  composite.observations = (gemini?.observations || claude?.observations || '').trim();
  // GATE_TS_LIGHTING: the light read rides with the same winner as the prose (empty
  // unless a provider answered it, so gate off adds no key).
  Object.assign(composite, tsLighting.lightFieldsFrom(claude, gemini));
  return { composite, divergenceFlags };
}

/**
 * True when an analyzePhoto result satisfies VISION_RESULT_SCHEMA: for EVERY
 * schema field, at least one provider returned it, and every provider that
 * returned it passes that field kind's validator. One generic walk over the
 * schema — no per-field checks. averageScores fills a field both providers
 * omitted with "none" (a clean 95) and falls back to "" observations, so
 * completeness is judged on the raw provider results, not the composite.
 * "Present" matches averageScores (!= null): a blank string IS a reading
 * there, so it is judged (and fails) here, not skipped. Callers that must not
 * persist a silently-defaulted read (the admin assessment lane) gate on this.
 * Since 2026-09-24 analyzePhoto hands back ONE provider's read that already
 * passed isValidTreeShrubScores (the same schema walk), so for live results
 * this is belt-and-braces; it still guards any other result shape.
 */
function isCompleteVisionResult(result) {
  if (!result || !result.composite) return false;
  const readings = [result.claude, result.gemini, result.openai].filter(Boolean);
  return Object.entries(VISION_RESULT_SCHEMA).every(([field, spec]) => {
    const present = readings.map((raw) => raw[field]).filter((value) => value != null);
    return present.length > 0 && present.every((value) => SCHEMA_VALIDATORS[spec.kind](value, spec));
  });
}

/**
 * Analyze one photo through the guarded Tree & Shrub vision chain
 * (TEXT_POLICIES.treeShrubAssessment: Gemini 4 Neon primary -> 30s Gemini 3.8
 * Flash retry -> GPT-6.2 Sol cross-provider backup).
 * GATE_TS_WATCH_LIST: an optional third argument { month } (the visit's month,
 * 1-12, America/New_York) runs the separate watch-signal read in parallel with
 * the main read and adds a `watchSignals` array (known keys on that month's
 * list, list order) to the result. The main read is untouched. Gate off, or no
 * valid month = exactly one call and the result as before.
 * @returns {Promise<{claude, gemini, openai, composite, divergenceFlags, watchSignals?}|null>}
 */
async function analyzePhoto(base64Image, mimeType = 'image/jpeg', options = {}) {
  const watchMonth = activeWatchMonth(options && options.month);
  const mainRead = () => callVisionChain(base64Image, mimeType, { visit: options?.visit === true });
  if (!watchMonth) {
    const { gemini, openai, claude } = await mainRead();
    const fallback = openai || claude;
    if (!fallback && !gemini) return null;
    const { composite, divergenceFlags } = averageScores(fallback, gemini);
    return { claude, gemini, openai, composite, divergenceFlags };
  }
  // readWatchSignals never rejects, so it cannot fail the main read.
  const [{ gemini, openai, claude }, watchSignals] = await Promise.all([
    mainRead(),
    readWatchSignals(base64Image, mimeType, watchMonth),
  ]);
  const fallback = openai || claude;
  if (!fallback && !gemini) return null;
  const { composite, divergenceFlags } = averageScores(fallback, gemini);
  return { claude, gemini, openai, composite, divergenceFlags, watchSignals };
}

// ── Tech-facing findings (exception-based closeout) ─────────────────────────────

const { buildTreeShrubVisualCategories } = require('./service-report/tree-shrub-visual-categories');

// Per-category tech-facing copy for a FLAGGED (watch/attention) signal. Stays in
// "signals" language — the tech confirms before we ever assert a pest/disease.
// Labels live with the frozen tech decisions (one name per finding).
const FINDING_META = {
  pest_activity: { label: TECH_FINDING_LABELS.pest_activity, flagged: 'Possible pest-pressure signals on foliage.' },
  disease_leaf_spot: { label: TECH_FINDING_LABELS.disease_leaf_spot, flagged: 'Possible leaf-spot or disease-like signals.' },
  water_heat_mechanical_stress: { label: TECH_FINDING_LABELS.water_heat_mechanical_stress, flagged: 'Visible water, heat, or pruning stress.' },
  leaf_color_vigor: { label: TECH_FINDING_LABELS.leaf_color_vigor, flagged: 'Some off-color, pale, or yellowing foliage.' },
  foliage_fullness: { label: TECH_FINDING_LABELS.foliage_fullness, flagged: 'Some thin, sparse, or bare areas.' },
};

/**
 * Derive the exception-based closeout findings the tech reviews from the AI scores —
 * one card per flagged (watch/attention) category, plus a one-line AI summary and a
 * suggested customer action. Default per-finding action is 'monitor'; the tech can
 * confirm / hide / edit each. No flags → a clean "no urgent issues" closeout.
 *
 * @param {object} input.scores       { foliageFullness, leafColorVigor, pestActivity, diseaseLeafSpot, waterHeatStress }
 * @param {string} [input.observations]
 * @returns {{ aiSummary, suggestedCustomerAction, findings: Array }}
 */
function buildTreeShrubTechFindings({ scores = {}, observations = '' } = {}) {
  const cats = buildTreeShrubVisualCategories({ scores });
  const findings = cats
    .filter((c) => c.status === 'watch' || c.status === 'needs_attention')
    .map((c) => ({
      key: c.key,
      label: (FINDING_META[c.key] && FINDING_META[c.key].label) || c.label,
      status: c.status === 'needs_attention' ? 'attention' : 'watch',
      detail: (FINDING_META[c.key] && FINDING_META[c.key].flagged) || c.customerExplanation,
      score: c.score,
      defaultAction: 'monitor', // monitor | confirm | hide
    }));
  // codex GH r2 (cloud) P1: a 'tracking' category (the score was never
  // reported by either model — see photo-id.js's treeShrubFieldEverReported)
  // is not a "finding" (it isn't flagged), but it is also not a clean read —
  // "No urgent issues" tells the customer every dimension was checked and
  // came back healthy, which is false for a dimension that was never
  // assessed at all. Say so instead whenever any category is still
  // tracking, even though nothing was flagged.
  const trackingCount = cats.filter((c) => c.status === 'tracking').length;
  const aiSummary = findings.length
    ? `AI flagged ${findings.length} item${findings.length > 1 ? 's' : ''} to review.`
    : trackingCount > 0
      ? "We couldn't get a clear enough read on every area from these photos."
      : 'No urgent visible plant issues found.';
  const suggestedCustomerAction = findings.length
    ? 'Monitor the flagged areas; we’ll recheck on the next visit.'
    : trackingCount > 0
      ? 'Send clearer photos of every area and we can take another look.'
      : 'No action needed';
  return {
    aiSummary, suggestedCustomerAction, findings, trackingCount,
  };
}

/**
 * Customer-facing report for the customer Photo ID API (server/routes/photo-id.js).
 * Reduces a preview/assessment-like `{ scores, observations, aiSummary, plantGroups }`
 * shape (camelCase scores — previewTreeShrubAssessment's own return shape, or
 * formatAssessmentScores(row) + row fields for a stored assessment) to the
 * customer-safe contract: three "signals" (never a confirmed diagnosis — see the
 * module guardrail) plus two health scores and an overall. `plant_groups` stays
 * empty unless the caller supplies plantGroups (a single-shot photo-id submission
 * has no plant inventory).
 */
function buildCustomerTreeShrubReport(assessmentLike = {}) {
  const scores = assessmentLike.scores || {};
  const categories = buildTreeShrubVisualCategories({ scores });
  const byKey = {};
  for (const cat of categories) byKey[cat.key] = cat;

  const SIGNAL_KEYS = ['pest_activity', 'disease_leaf_spot', 'water_heat_mechanical_stress'];
  const signals = SIGNAL_KEYS.filter((key) => byKey[key]).map((key) => ({
    key,
    label: byKey[key].label,
    level: byKey[key].status, // strong | healthy | watch | needs_attention | tracking
  }));

  const plantGroups = Array.isArray(assessmentLike.plantGroups) ? assessmentLike.plantGroups : [];

  return {
    plant_groups: plantGroups.map((g) => ({
      label: (g && (g.label || g.key)) || 'Plant group',
      status: (g && g.status) || 'tracking',
    })),
    scores: {
      foliage_fullness: byKey.foliage_fullness ? byKey.foliage_fullness.score : null,
      leaf_color_vigor: byKey.leaf_color_vigor ? byKey.leaf_color_vigor.score : null,
      overall: scores.overallScore != null ? scores.overallScore : null,
    },
    signals,
    summary: assessmentLike.aiSummary
      || (assessmentLike.observations ? String(assessmentLike.observations).slice(0, 500) : 'No urgent visible plant issues found.'),
  };
}

// ── Reading + persistence (at completion, when no reviewed preview came with it) ────────────────────────────

// Merge several per-photo raw composites into ONE assessment-level raw result.
// Numeric fields (foliage/color) average; signal severities take the WORST across
// photos so a trouble-spot photo can't be hidden by clean overview shots. Keeps the
// first non-empty observations paragraph.
function mergePhotoComposites(composites = []) {
  const list = composites.filter(Boolean);
  if (!list.length) return null;
  const merged = {};
  for (const f of NUMERIC_SCORE_FIELDS) {
    const vals = list.map((c) => num(c[f])).filter((v) => v != null);
    merged[f] = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
  }
  for (const f of SEVERITY_SCORE_FIELDS) {
    const worst = Math.max(...list.map((c) => SEVERITY_INDEX[normalizeSeverity(c[f])]));
    merged[f] = SEVERITY_REVERSE[worst];
  }
  for (const f of LEAF_SIGN_FIELDS.filter((field) => list.some((c) => c[field] != null))) {
    merged[f] = SEVERITY_REVERSE[Math.max(...list.map((c) => SEVERITY_INDEX[normalizeSeverity(c[f])]))];
  }
  // The signs above are the worst of any photo, so a visit's paragraph comes from the photo that shows the most: a
  // clean overview's "full and even" must not sit beside "bare stems". Photo ID keeps the first.
  const shown = (c) => [...SEVERITY_SCORE_FIELDS, ...LEAF_SIGN_FIELDS].reduce((sum, f) => sum + SEVERITY_INDEX[normalizeSeverity(c[f])], 0);
  const told = merged.thin_foliage ? [...list].sort((a, b) => shown(b) - shown(a)) : list;
  merged.observations = (told.map((c) => (c.observations || '').trim()).find(Boolean)) || '';
  // GATE_TS_LIGHTING: `light` (the visit's) and `photo_lights` (each scored photo's,
  // in order). Absent while the gate is off or when no photo carried a read.
  Object.assign(merged, tsLighting.lightFromComposites(list));
  return merged;
}

/**
 * Read a tree_shrub visit's photos and persist a
 * tree_shrub_assessments row (+ per-photo rows). Decoupled from storage: the caller
 * injects `loadImage(photo) → { base64, mimeType }` so this is unit-testable and the
 * S3 fetch lives in the route. The row says what was seen in words; its score columns stay
 * empty (owner 2026-12-22). Best-effort: returns null (never throws) so a read
 * hiccup can never break visit completion.
 *
 * @param {object}   input.service     { id (service_record_id), customer_id, service_id|scheduled_service_id, technician_id, service_date }
 * @param {Array}    input.photos      [{ s3Key|url, caption, zone, takenAt, qualityScore }]
 * @param {function} input.loadImage   async (photo) => { base64, mimeType } | null
 * @param {boolean}  [input.autoConfirm=true]  confirm into the report immediately (copy is signal-safe); pest/disease stay "signals" until tech-confirmed
 * @returns {Promise<{assessmentId, signs}|null>}
 */
// Idempotency guard: a completion can resume after the durable commit (e.g. a later
// SMS/PDF side effect fails), re-running the fire-and-forget scoring block. Without
// this, the retry would insert a SECOND confirmed assessment for the same visit and
// pollute history/trends. Returns the existing assessment id, or null if none yet.
async function findExistingAssessment(service, knex = db) {
  if (!service || !service.id) return null;
  const row = await knex('tree_shrub_assessments')
    .where({ service_record_id: service.id })
    .first('id')
    .catch(() => null);
  return row ? (row.id || row) : null;
}

async function scoreAndStoreTreeShrubAssessment({
  service = {},
  photos = [],
  loadImage,
  analyze = analyzePhoto,
  knex = db,
  autoConfirm = true,
  season = null,
} = {}) {
  try {
    if (!service.customer_id || !Array.isArray(photos) || !photos.length || typeof loadImage !== 'function') {
      return null;
    }
    // Skip BEFORE the paid vision scoring if this visit already has an assessment.
    const existing = await findExistingAssessment(service, knex);
    if (existing) return { assessmentId: existing, alreadyExists: true };

    // Read each photo (parallel); keep the raw composite + its signs.
    const scored = await Promise.all(photos.map(async (photo) => {
      try {
        const img = await loadImage(photo);
        if (!img || !img.base64) return null;
        const result = await analyze(img.base64, img.mimeType || 'image/jpeg', { visit: true });
        if (!result || !result.composite) return null;
        return { photo, raw: result.composite, signs: visitSigns(result.composite) };
      } catch { return null; }
    }));
    const ok = scored.filter(Boolean);
    if (!ok.length) return null; // nothing scored → don't create an empty assessment

    const mergedRaw = mergePhotoComposites(ok.map((s) => s.raw));
    const signs = visitSigns(mergedRaw);

    // Best photo: the one showing the fewest signs, else the first.
    const signLoad = (read) => SIGN_KEYS.reduce((sum, key) => sum + SEVERITY_INDEX[read.signs[key]], 0);
    const best = ok.reduce((a, b) => (signLoad(b) < signLoad(a) ? b : a));

    const now = new Date();
    const [inserted] = await knex('tree_shrub_assessments').insert({
      customer_id: service.customer_id,
      technician_id: service.technician_id || null,
      service_id: service.scheduled_service_id || service.service_id || null,
      service_record_id: service.id || null,
      service_date: service.service_date || now,
      season: season || null,
      photos: JSON.stringify(photos.map((p) => ({ url: p.url || null, s3_key: p.s3Key || p.s3_key || null, caption: p.caption || null }))),
      composite_scores: JSON.stringify(storedRead(signs, [], mergedRaw)),
      observations: printableObservations(mergedRaw.observations),
      ai_summary: printableObservations(mergedRaw.observations),
      confirmed_by_tech: !!autoConfirm,
      confirmed_at: autoConfirm ? now : null,
    }).returning('id');
    const assessmentId = inserted && (inserted.id || inserted);
    if (!assessmentId) return null;

    await Promise.all(ok.map((s, i) => knex('tree_shrub_assessment_photos').insert({
      assessment_id: assessmentId,
      customer_id: service.customer_id,
      s3_key: s.photo.s3Key || s.photo.s3_key || null,
      url: s.photo.url || null,
      caption: s.photo.caption || null,
      zone: s.photo.zone || null,
      photo_order: i,
      observations: printableObservations(s.raw.observations),
      quality_score: s.photo.qualityScore ?? 50,
      is_best_photo: s === best,
      customer_visible: true,
      taken_at: s.photo.takenAt || null,
    }).catch(() => null)));

    return { assessmentId, signs };
  } catch (err) {
    logger.error(`[tree-shrub-assessment] scoreAndStore failed: ${err.message}`);
    return null;
  }
}

// ── Tech-reviewed persistence (CompletionPanel confirm/hide/edit) ───────────────

const REVIEW_CAT_KEY = {
  foliage_fullness: 'foliageFullness',
  leaf_color_vigor: 'leafColorVigor',
  pest_activity: 'pestActivity',
  disease_leaf_spot: 'diseaseLeafSpot',
  water_heat_mechanical_stress: 'waterHeatStress',
};

// Apply the tech's per-finding decisions to the AI scores. The closeout is a
// keep-vs-hide review, NOT a formal pest/disease identification — so "Confirm
// monitor" deliberately does NOT escalate the report to confirmed-diagnosis
// language (guardrail: signals, never confirmed pest/disease). It only keeps the
// finding as a monitored signal; "hide" leaves the category unassessed.
// A rejected signal is not evidence of healthy plants. Every decision and the
// original scores are preserved in composite_scores for audit.
//  - hide    → omit that score and its influenced overall.
//  - confirm → keep monitoring (no report escalation, no confirmed-diagnosis copy).
//  - edit    → captured (detail) for audit; customer copy stays system-generated.
function applyReviewDecisions(scores = {}, decisions = []) {
  const s = { ...scores };
  let hasHidden = false;
  for (const d of Array.isArray(decisions) ? decisions : []) {
    if (!d || !Object.hasOwn(REVIEW_CAT_KEY, d.key)) continue;
    const k = REVIEW_CAT_KEY[d.key];
    if (d.action === 'hidden') {
      s[k] = null;
      hasHidden = true;
    }
  }
  if (hasHidden) s.overallScore = null;
  return { scores: s, hasHidden };
}

// The read's paragraph prints on the report, so it is kept only when it passes the customer copy screen and rates nothing.
const printableObservations = (text) => (customerCopyViolations(text).length || ratesAnything(text || '') ? '' : text || '');

// What a visit's row keeps of its read: the signs in words and the tech's decisions.
// GATE_TS_LIGHTING: `light` carries the visit's light and each photo's (the signed preview's
// verified read, or the merged composite); absent, the stored object is exactly {signs, reviewed}.
function storedRead(signs, decisions, light) {
  return {
    signs,
    reviewed: decisions || [],
    ...(light?.light ? { light: light.light, photo_lights: light.photo_lights } : {}),
  };
}

/**
 * Persist a tree_shrub assessment from a TECH-REVIEWED closeout (the AI already
 * read the photos at the preview step, so this does NOT call vision again). The
 * tech's decisions are kept beside the signs. No score is stored. Best-effort.
 *
 * @param {object} input.service     same shape as scoreAndStoreTreeShrubAssessment
 * @param {object} input.read        the signed preview's read { foliageFullness, ... } (reviewedRead)
 * @param {Array}  input.decisions   [{ key, action:'monitor'|'confirmed'|'hidden', detail }]
 * @param {Array}  input.photos      uploaded photo rows [{ s3_key, url, caption, zone, qualityScore }]
 * @param {string} [input.observations]
 * @returns {Promise<{assessmentId, signs}|null>}
 */
async function storeTreeShrubAssessmentFromReview({
  service = {},
  read = {},
  decisions = [],
  photos = [],
  observations = '',
  knex = db,
  season = null,
  light,
} = {}) {
  try {
    if (!service.customer_id) return null;
    const existing = await findExistingAssessment(service, knex);
    if (existing) return { assessmentId: existing, alreadyExists: true };
    const signs = signWords(read);
    const { hasHidden } = applyReviewDecisions(signs, decisions);
    const now = new Date();

    // If the tech HID any finding, the AI free-text observation was generated from
    // signals that include the hidden one — drop it so the photo summary can't
    // contradict the hide. The deterministic diagnosis/insight copy still carries the report.
    const safeObs = hasHidden ? '' : printableObservations(observations);

    const [inserted] = await knex('tree_shrub_assessments').insert({
      customer_id: service.customer_id,
      technician_id: service.technician_id || null,
      service_id: service.scheduled_service_id || service.service_id || null,
      service_record_id: service.id || null,
      service_date: service.service_date || now,
      season: season || null,
      composite_scores: JSON.stringify(storedRead(signs, decisions, light)),
      observations: safeObs,
      ai_summary: safeObs,
      // Closeout review keeps signal language — never a formal confirmed diagnosis.
      tech_confirmed_pest: false,
      tech_confirmed_disease: false,
      confirmed_by_tech: true,
      confirmed_at: now,
    }).returning('id');
    const assessmentId = inserted && (inserted.id || inserted);
    if (!assessmentId) return null;

    await Promise.all((Array.isArray(photos) ? photos : []).map((p, i) => knex('tree_shrub_assessment_photos').insert({
      assessment_id: assessmentId,
      customer_id: service.customer_id,
      s3_key: p.s3_key || p.s3Key || null,
      url: p.url || null,
      caption: p.caption || null,
      zone: p.zone || null,
      photo_order: i,
      quality_score: p.qualityScore ?? p.quality_score ?? 60,
      is_best_photo: i === 0,
      customer_visible: true,
    }).catch(() => null)));

    return { assessmentId, signs };
  } catch (err) {
    logger.error(`[tree-shrub-assessment] storeFromReview failed: ${err.message}`);
    return null;
  }
}

// The tech's cards for a visit: the shared finding copy, with no number on a card.
function visitTechFindings(signs, observations) {
  const review = buildTreeShrubTechFindings({ scores: signBands(signs), observations });
  return { ...review, findings: review.findings.map(({ score: _band, ...finding }) => finding) };
}

/**
 * Read photos for the closeout PREVIEW (no persistence). Returns the merged
 * signs + the tech-facing findings the closeout UI renders. Decoupled from storage
 * via the injected loadImage; analyze is injectable for tests.
 *
 * @returns {Promise<{ signs, aiSummary, suggestedCustomerAction, findings }|null>}
 */
async function previewTreeShrubAssessment({
  photos = [], loadImage, analyze = analyzePhoto, month = null,
} = {}) {
  if (!Array.isArray(photos) || !photos.length || typeof loadImage !== 'function') return null;
  // GATE_TS_WATCH_LIST: the visit's month. Off or invalid = analyze is called
  // for the main read alone.
  const watchMonth = activeWatchMonth(month);
  const reads = (await Promise.all(photos.map(async (photo) => {
    try {
      const img = await loadImage(photo);
      if (!img || !img.base64) return null;
      const result = await analyze(img.base64, img.mimeType || 'image/jpeg', {
        visit: true, ...(watchMonth ? { month: watchMonth } : {}),
      });
      return result && result.composite ? { composite: result.composite, watchSignals: result.watchSignals } : null;
    } catch { return null; }
  }))).filter(Boolean);
  const composites = reads.map((read) => read.composite);
  if (!composites.length) return null;
  const mergedRaw = mergePhotoComposites(composites);
  const signs = visitSigns(mergedRaw);
  // scoredCount/photoCount let the completion handler detect a preview that skipped a
  // photo (a vision call failed) and fall back to a server re-read of the full set.
  return {
    signs,
    observations: printableObservations(mergedRaw.observations),
    scoredCount: composites.length,
    photoCount: photos.length,
    // GATE_TS_LIGHTING: each scored photo's light read; the route signs it, the
    // client hands it back at Generate. Absent while the gate is off.
    ...(mergedRaw.photo_lights ? { photoLights: mergedRaw.photo_lights } : {}),
    ...visitTechFindings(signs, mergedRaw.observations),
    // GATE_TS_WATCH_LIST: the signals any photo showed, in list order. Carried
    // for the sheet only.
    ...(watchMonth ? {
      watchSignals: normalizeWatchSignals(reads.flatMap((read) => read.watchSignals || []), watchMonth),
      // True only when every scored photo's watch read answered: the sheet
      // says "flagged nothing" on a complete read alone.
      watchSignalsComplete: reads.every((read) => Array.isArray(read.watchSignals)),
    } : {}),
  };
}

// ── Report loader ───────────────────────────────────────────────────────────────

async function photoUrl(photo) {
  // Presign from the S3 key FIRST — a stored photo.url can be a stale
  // presign from write time and 403 later; the stored URL only remains as
  // the fallback for legacy rows that never got a key.
  if (photo.s3_key && PhotoService && !String(photo.s3_key).startsWith('pending/')) {
    try {
      return await PhotoService.getViewUrl(photo.s3_key, PhotoService.CUSTOMER_DWELL_TTL_SECONDS);
    } catch {
      /* fall through to the stored URL */
    }
  }
  return photo.url || null;
}

function formatAssessmentScores(row) {
  if (!row) return null;
  let composite = row.composite_scores;
  if (typeof composite === 'string') {
    try { composite = JSON.parse(composite); } catch { composite = null; }
  }
  // Reapply stored decisions for older assessments whose hidden metrics were
  // saved as healthy scores. This also governs every historical trend point.
  // A visit row written since 2026-12-23 keeps words and no score; its bands stand in, in memory.
  const { scores, hasHidden } = applyReviewDecisions(composite?.signs ? signBands(composite.signs) : {
    foliageFullness: tsScoreValue(row.foliage_fullness),
    leafColorVigor: tsScoreValue(row.leaf_color_vigor),
    pestActivity: tsScoreValue(row.pest_activity),
    diseaseLeafSpot: tsScoreValue(row.disease_leaf_spot),
    waterHeatStress: tsScoreValue(row.water_heat_stress),
    overallScore: tsScoreValue(row.overall_score),
  }, composite?.reviewed);
  return { ...scores, overallScore: hasHidden ? null : scores.overallScore ?? calculateOverall(scores) };
}

// Link an assessment to THIS visit (by service record, then scheduled service).
// No customer-wide fallback — a visit only shows an assessment that is its own.
async function loadLinkedTreeShrubAssessment(service, knex = db, { strict = false } = {}) {
  if (!service?.customer_id) return null;
  // strict: a failed read throws instead of reading as "no assessment" (a cache key
  // must tell "none" from "could not look").
  const soft = (err) => { if (strict) throw err; return null; };
  const base = { customer_id: service.customer_id, confirmed_by_tech: true };
  const byRecord = service.id
    ? await knex('tree_shrub_assessments').where({ ...base, service_record_id: service.id })
      .orderBy('confirmed_at', 'desc').orderBy('created_at', 'desc').first().catch(soft)
    : null;
  if (byRecord) return byRecord;
  const scheduledServiceId = service.scheduled_service_id || service.service_id;
  const byService = scheduledServiceId
    ? await knex('tree_shrub_assessments').where({ ...base, service_id: scheduledServiceId })
      .orderBy('confirmed_at', 'desc').orderBy('created_at', 'desc').first().catch(soft)
    : null;
  return byService || null;
}

/**
 * Build the `treeShrubAssessment` payload buildTreeShrubReportV2 consumes from the
 * visit's stored, tech-confirmed assessment. Returns null when this visit has none.
 */
async function buildTreeShrubAssessmentReportData(service, serviceLine, knex = db) {
  if (serviceLine !== 'tree_shrub') return null;
  const assessment = await loadLinkedTreeShrubAssessment(service, knex);
  if (!assessment) return null;

  const photoRows = await knex('tree_shrub_assessment_photos')
    .where({ assessment_id: assessment.id, customer_visible: true })
    .orderBy('is_best_photo', 'desc').orderBy('quality_score', 'desc').orderBy('photo_order', 'asc')
    .limit(8)
    .catch(() => []);
  const photos = await Promise.all(photoRows.map(async (p) => ({
    url: await photoUrl(p),
    label: p.zone || null,
    zone: p.zone || null,
    caption: p.caption || null,
    isBest: !!p.is_best_photo,
    qualityScore: p.quality_score ?? null,
  })));
  // Photos that EXIST on the assessment but whose URL would not sign are
  // dropped here — an omission the report can never observe downstream
  // (codex P2 #3176 r22). Report the count so the payload's cacheability
  // gate can refuse to cache a silently incomplete PDF.
  const droppedPhotoCount = photos.filter((p) => !p.url).length;
  const visiblePhotos = photos.filter((p) => p.url);

  // GATE_TS_TECH_FINDINGS_COPY: a visit whose preview was rejected and re-scored
  // keeps its hide decisions only in the service record's frozen findings.
  const gateOn = techFindingsCopyLive();
  const frozenByRecord = gateOn ? await loadFrozenTechFindingsByRecord([assessment], knex) : null;
  // The read FAILED (not "no decisions"): the artifact is flagged so no PDF caches it.
  const techFindingsUnavailable = gateOn && frozenByRecord === null;
  const formatted = formatAssessmentScores(assessment);
  const scores = frozenByRecord
    ? hideFrozenFindingsInScores(formatted, frozenByRecord.get(String(assessment.service_record_id)))
    : formatted;

  let plantGroups = [];
  try {
    plantGroups = Array.isArray(assessment.plant_groups)
      ? assessment.plant_groups
      : JSON.parse(assessment.plant_groups || '[]');
  } catch { plantGroups = []; }

  return {
    assessmentId: assessment.id,
    assessmentDate: assessment.service_date,
    scores,
    observations: withoutScoreText(assessment.observations || ''),
    aiSummary: withoutScoreText(assessment.ai_summary) || null,
    photos: visiblePhotos,
    droppedPhotoCount,
    ...(techFindingsUnavailable ? { techFindingsUnavailable: true } : {}),
    plantGroups,
    techConfirmedPest: !!assessment.tech_confirmed_pest,
    techConfirmedDisease: !!assessment.tech_confirmed_disease,
  };
}

module.exports = {
  VISION_PROMPT,
  visionPromptText,
  SEVERITY_DISPLAY,
  VISION_RESULT_SCHEMA,
  SCHEMA_PROMPT_SHAPES,
  SCHEMA_VALIDATORS,
  OBSERVATIONS_MIN_LENGTH,
  NUMERIC_SCORE_FIELDS,
  SEVERITY_SCORE_FIELDS,
  isCompleteVisionResult,
  toCategoryScores,
  calculateOverall,
  reviewedRead,
  visitSigns,
  VISIT_PROMPT,
  VISIT_RESULT_SCHEMA,
  averageScores,
  isValidTreeShrubScores,
  normalizeTreeShrubScores,
  analyzePhoto,
  treeShrubReviewSignature,
  treeShrubPhotosHash,
  validateTreeShrubReviewForReport,
  buildTreeShrubTechFindings,
  mergePhotoComposites,
  buildCustomerTreeShrubReport,
  scoreAndStoreTreeShrubAssessment,
  applyReviewDecisions,
  storeTreeShrubAssessmentFromReview,
  previewTreeShrubAssessment,
  formatAssessmentScores,
  loadLinkedTreeShrubAssessment,
  buildTreeShrubAssessmentReportData,
};
