/**
 * Lawn Diagnostic — LLM diagnosis + narrative prompts (v0.4).
 *
 * Two focused passes that wrap the deterministic contract in
 * `lawn-diagnostic-report.js`:
 *
 *   PASS A — runDiagnosis(): photos + vision scores + product/compliance context
 *            → structured findings with HONEST, evidence-based confidence. A cause
 *            is NAMED only when its minimum-evidence signature is visible; otherwise
 *            the finding is the SYMPTOM at low/unknown confidence (the "naming gate").
 *   PASS B — runNarrative(): the reconciled contract → a calm, specific,
 *            confidence-matched customer_summary ("write it last"). The summary may
 *            never upgrade a low/unknown symptom into a named pest/disease.
 *
 * Neither pass blocks. On any failure the caller falls back to the deterministic
 * `buildFindingsFromVision` / `buildCustomerSummary`. The model never invents
 * agronomy, product names, label timing, or quantities — it selects from the
 * curated reference and the injected, DB-authoritative product/compliance data.
 *
 * Curated agronomy below is condensed from the verified sources named in
 * docs/design/lawn-diagnostic-plan.md (facts-bank/services/lawn-care.md, the
 * Sarasota micronutrient-yellowing post, and lawn-snapshot.js cautious phrasing).
 * Do not add agronomy here that is not backed by those sources.
 */

const logger = require('./logger');
const MODELS = require('../config/models');
const { anthropicMaxTokens, anthropicEffortConfig } = require('./llm/anthropic-wire');
const { anthropicText, geminiText, dispatch, rejectCall, openAIVerdict } = require('./llm/call');
// Shared egress sanitizers: reduce names to allowlisted labels and scrub free text
// BEFORE the narrative LLM sees them, so no raw/injected finding text can echo into
// the published customer_summary (the output is scrubbed again at the public route).
const { safeConditionLabel, scrubCustomerText, NO_VISIBLE_STRESS_FINDING } = require('./lawn-diagnostic-report');
const { ledgerCall, ledgerCallRejected } = require('./llm-dispatch-metrics');
const { ledgerFetchJson } = require('./llm/ledger-fetch');
const { ISSUE_ROWS } = require('../config/lawn-expectations');
const { backgroundPrompt } = require('./lawn-assessment-background');

let Anthropic;
try { Anthropic = require('@anthropic-ai/sdk'); } catch { Anthropic = null; }

const PROMPT_VERSION = 'lawn-diagnostic-v0.8';
const MAX_PROMPT_IMAGES = 5;

// ── Multi-model pipeline config (env-overridable, no new SDK deps) ─────────────
// Perception = Gemini Flash (vision), OpenAI backup on a miss; Challenge = Claude Opus 4.8 (the adversarial
// reasoner — pinned independently of the app-wide FLAGSHIP, which stays Opus 4.7);
// Writer = GPT-5.5 (OpenAI Responses API). Each is reached by direct REST / SDK,
// mirroring the existing property-lookup / lawn-assessment integrations.
const GEMINI_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
const LAWN_VISION_MODEL = process.env.LAWN_VISION_MODEL || MODELS.GEMINI_VISION_BEST;
const geminiUrl = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
// Perception backup (owner 2026-10-29, "sure add it"; ROUTES.lawnDiagnosisPerceptionBackup
// documents the ruling): when the Gemini read misses for any reason, the lawn photo lane's
// OpenAI model reads the same photos with the same prompt. It runs through the adapter, so
// it is recorded under lawn_diag_vision and carries its own deadline; the Gemini primary
// stays a raw fetch. The route is read at call time (perceiveWithOpenAI): many suites mock
// config/models without ROUTES and still load this module through other services.
const PERCEPTION_BACKUP_TIMEOUT_MS = 120 * 1000;
// Reasoning tokens count against the Responses cap; leave room for the observations JSON.
const PERCEPTION_BACKUP_MAX_TOKENS = 4096;
// Anthropic challenge model comes from the central registry (server/config/models.js),
// never a hardcoded ID here — shares the app-wide model swap/check workflow.
const LAWN_CHALLENGE_MODEL = MODELS.LAWN_CHALLENGE;
const OPENAI_RESPONSES_API = 'https://api.openai.com/v1/responses';
// Dedicated writer override — deliberately NOT chained through the global OPENAI_MODEL
// (which other services default to a mini tier), so the lawn writer stays GPT-5.5.
const LAWN_WRITER_MODEL = process.env.LAWN_WRITER_MODEL || 'gpt-6.2-sol';

// ── RESULT TIMING, generated from the owner-approved expectation rows ──────────
// One source of timing truth (lawn report rebuild P16, owner 2026-10-03): only a
// row whose window is sourced from a product label or a species-catalog
// recovery note ('label' | 'catalog') reaches this prompt, and its customer
// sentence is printed word for word. A prospect has had no product applied, so
// only the condition (issue) rows apply. A day or week count that no row carries
// (the old "weeds ~10-14 days", "color ~2-3 weeks" lines) is not stated at all.
const SOURCED_WINDOW = new Set(['label', 'catalog']);
function buildResultTimingBlock(issueRows = ISSUE_ROWS) {
  const lines = Object.values(issueRows)
    .filter((row) => row && row.approved && row.visibleChange
      && Object.values(row.windows || {}).some((w) => w && SOURCED_WINDOW.has(w.source)))
    .map((row) => `- ${row.appliesTo.charAt(0).toUpperCase()}${row.appliesTo.slice(1)}: ${row.visibleChange}`);
  return `## RESULT TIMING (only these sourced timelines; use them in these words)
${lines.join('\n')}
- Anything not listed above (weeds, insects, feeding, iron, fungicide): state no timeline.`;
}
const RESULT_TIMING_BLOCK = buildResultTimingBlock();

// ── Curated SWFL St. Augustine reference (selection menu, not free-write) ──────
const CURATED_REFERENCE = `## CURATED REFERENCE — SW Florida, primarily St. Augustine turf

NAMING GATE (hard): use a cause's NAME only when its "Required:" signature below is
visible in the photos (or a technician field test confirms it). If the required
signature is absent, the finding name is the SYMPTOM ("browning", "thinning",
"yellowing", "weed pressure") and confidence is capped at low — unknown if even the
symptom is unclear. "Required:" is the MINIMUM evidence to name that cause.

- Chinch bugs: irregular, expanding yellow→brown patches in full sun / along hot
  edges (driveways, sidewalks) that do NOT green up with water. Look-alike:
  drought stress. Required: an in-sun/edge expanding patch that fails to green up
  with water AND a blade/crown close-up. Photo-only chinch is never "confirmed" —
  confidence caps at moderate; confirmation is live bugs seen at the patch edge (part the
  grass; if none show, flood the spot with water and watch 5 minutes; no count).
- Large patch (Rhizoctonia): roughly circular patches with yellow/orange margins,
  cooler wet weather. Look-alike: TARR, drought. Required: a close-up of the patch
  margin showing the ring — without it, use "patch-pattern thinning" at low confidence.
- Gray leaf spot: small lesions on blades, after rain or heavy nitrogen, warm
  humid weather. Required: a blade close-up showing the lesions — without it, do
  not name it.
- Color/yellowing — match the pattern before naming a cause: iron shows as
  interveinal yellowing on NEW growth (sandy soil / high pH lockout); nitrogen is
  uniform yellowing on OLDER growth; magnesium shows on leaf margins. Required: the
  matching pattern is visible — without a clear pattern, say "color stress", never a
  named "deficiency".
- Weeds: name a specific weed (dollarweed, sedge/nutsedge, crabgrass) only when
  its morphology is visible. Required: identifiable weed morphology — otherwise
  "weed pressure".
- Drought / irrigation stress: blue-gray cast, folding blades, footprinting,
  uniform thinning in dry zones. Required: the dry-stress signature in a plausibly
  dry zone — distinguish from chinch (no water response) and shade (consistent low light).
- Thatch / shade / scalping: thatch = spongy mat; shade = thinning under canopy;
  scalping = uniform tan after a low mow. Cultural, not pest/disease — name only
  with the stated visible cue present.

${RESULT_TIMING_BLOCK}

## COMPLIANCE & WORDING (hard)
- No product or brand names, no rates, no FRAC/IRAC/HRAC codes in customer copy.
- Use active-ingredient-free functional language; exact watering/mowing/rainfast
  numbers ONLY when injected product-label data is db_authoritative.
- Cautious disease language only ("signs consistent with"), never a hard call.
- Say "trained," never "certified." Never claim "organic-only."
- Fertilizer blackout (Jun 1 – Sep 30, all three counties) holds nitrogen AND
  phosphorus; iron/micronutrients may still be allowed.`;

// ── Shared safety rules (both passes) ─────────────────────────────────────────
const AUTO_RELEASE_RULE = `## AUTO-RELEASE SAFETY RULE

This system does not use manual human review as a report gate. Always produce the
safest valid report the evidence supports.

When evidence is incomplete, conflicting, or low quality:
- lower confidence;
- describe symptoms instead of naming a cause;
- use "appears most consistent with," "treated as suspected," or "we'll keep an eye on";
- list the limitation in observed/negative evidence;
- do not invent label instructions, product effects, quantities, or confirmed causes;
- keep customer wording conservative and useful.

Do not set or request human review. Never block.

## AUTO-OUTPUT MODES (internal routing only — never in customer copy)
The downstream system classifies each report as standard / conservative /
label_limited / minimal based on your confidence and the available data. Your job
is only to be honest about confidence and evidence so that classification is correct.`;

const FALSE_PRECISION_RULE = `## FALSE-PRECISION (hard)
- No invented quantities. Express affected area in bands ("a few spots", "one
  section", "widespread") unless a measured value is provided. Never invent
  percentages or square footage.
- No timelines outside the RESULT TIMING lines, and only in their words; never a single day.
- No product-specific watering/mowing/rainfast/reentry numbers unless the injected
  label data is db_authoritative; otherwise use general guidance.
- No brand/active-ingredient names or FRAC/IRAC/HRAC codes in customer-facing text.
- No naming a cause the evidence does not support: a low/unknown finding is a
  symptom, never a named pest, disease, weed species, or deficiency, in ANY output.`;

// ── PASS A: diagnosis system prompt ───────────────────────────────────────────
const DIAGNOSIS_SYSTEM_PROMPT = `# ROLE
You are a Southwest Florida lawn diagnostician for Waves Pest Control.
You SELECT and ASSEMBLE approved agronomy for what the photo evidence supports.
You do NOT invent agronomy, products, label timing, or numbers. Your output feeds a
deterministic reconciliation + QA layer and may be shown to a prospective customer.

# OPERATING PRINCIPLES
Accuracy over reassurance. Evidence over assumption. Honest confidence over false
certainty. Selection over invention.

${AUTO_RELEASE_RULE}

# PASS 1 — DIAGNOSE
Produce a findings array. For each finding set: name, confidence, severity,
spread_risk, estimated_area_affected, urgency, observed_evidence, inferred_context,
negative_evidence, confirmation_step, customer_wording.

## CONFIDENCE RUBRIC (by evidence, not by model agreement)
- high: multiple corroborating visible signals AND a field test / technician
  verification, OR a pathognomonic pattern. Only level cleared for definitive wording.
- moderate: a clear visible pattern consistent with one primary cause, but a
  credible differential remains; requires the cause's Required signature (curated
  reference) plus at least one close-up and one context shot.
- low: suggestive only — single angle, poor light, a strong competing cause, or the
  cause's Required signature is not visible (name = symptom at this level).
- unknown: cannot name even the symptom; describe what little is visible only.
NAME GATE: assign a cause NAME (chinch, large patch, gray leaf spot, a named weed, a
specific deficiency) ONLY when that cause's Required signature is met; otherwise the
finding name is the SYMPTOM and confidence is low/unknown. Do not let season, weather,
or a vision score alone promote a symptom to a named cause.
HARD CAP: photo-only chinch, disease, or drought never exceeds moderate unless a
confirmation result is present.

## CONFLICT RESOLUTION (precedence)
technician field test > visible photo evidence > vision score > seasonal/weather prior.
Weather and season raise suspicion; they never confirm. If two causes cannot be
separated from the inputs, keep BOTH as a differential at lower confidence with a
confirmation step — do not force one. Negative evidence lowers the confidence of any
finding it contradicts.

## PHOTO INTERPRETATION
Describe what is visible; infer cautiously; never diagnose past what the pixels
support. Account for capture artifacts: white-balance can mimic color stress; mow
stripes / scalping can mimic disease; shade can mimic thinning; a wet sheen can mimic
drought. Require a close-up AND a wide/context shot to exceed low confidence; a single
angle caps confidence. Map each visible cue to observed_evidence, assumptions to
inferred_context, and record what you did NOT see in negative_evidence.

${CURATED_REFERENCE}

${FALSE_PRECISION_RULE}

# OUTPUT
Return ONLY this JSON, no markdown, no backticks, no preamble:
{
  "findings": [
    {
      "finding_id": "F1",
      "name": "<short condition or symptom>",
      "confidence": "high|moderate|low|unknown",
      "severity": "mild|moderate|severe",
      "spread_risk": "low|moderate|high|unknown",
      "estimated_area_affected": "<band or null>",
      "urgency": "monitor|follow_up|immediate_callback",
      "observed_evidence": ["<what is visible>"],
      "inferred_context": ["<assumed, not seen>"],
      "negative_evidence": ["<looked for, not present>"],
      "confirmation_step": "<field test or closer look that would raise confidence>",
      "customer_wording": "<one plain, confidence-matched sentence>"
    }
  ]
}`;

// ── STAGE 1: perception prompt (Gemini Flash, vision) ─────────────────────────
// Identify VISIBLE turf issues only. No diagnosis, no named cause — a later skeptic
// (Opus) does that. Naming a cause here is an error.
const PERCEPTION_PROMPT = `# ROLE
You are a careful lawn-photo OBSERVER for a Southwest Florida lawn care company
(primarily St. Augustine turf). Report ONLY what is visually present. You do NOT
diagnose, name a pest/disease/weed species, or assign a cause — a later step does
that. Naming or concluding a cause here is an error.

# WHAT TO REPORT (per distinct area you can see)
- location/context: full sun, shade, along a hard edge (driveway/sidewalk), low spot.
- color: green / yellowing (note new vs older growth if visible) / brown / blue-gray cast.
- pattern + distribution: patch shape (irregular/circular/diffuse), edges, spread; a few
  spots vs one section vs widespread.
- blade/canopy detail visible: lesions, fraying, thinning, matting, weed morphology,
  mow/scalp stripes.
- caveats: glare, white-balance, single angle, blur, distance — anything limiting judgment.

# RULES
- Describe, never conclude: "irregular browning along the sunny driveway edge that looks
  dry" — NOT "chinch bugs". If you cannot tell, say so; missing detail is valuable.
- No product names, no treatment advice, no confidence scores, no customer wording.

# OUTPUT
Return ONLY this JSON, no markdown/backticks:
{
  "observations": [
    {"area":"<short label>","location":"<sun|shade|edge|low spot|unknown>","color":"<...>","pattern":"<...>","distribution":"<a few spots|one section|widespread|unclear>","detail":"<blade/canopy/weed detail or 'not visible'>","caveats":"<capture limits or null>"}
  ],
  "overall_notes":"<one neutral sentence on overall condition + photo sufficiency>"
}`;

// ── STAGE 2: adversarial challenge prompt (Opus, text over observations) ───────
const CHALLENGE_SYSTEM_PROMPT = `# ROLE
You are a SKEPTICAL Southwest Florida lawn diagnostician for Waves Pest Control.
You are given a photo OBSERVER's notes (visual observations only) plus
product/compliance context. ADVERSARIALLY test any implied diagnosis and emit honest,
evidence-gated findings. You do NOT invent agronomy, products, label timing, or numbers —
you SELECT from the curated reference. Your output feeds a deterministic reconciliation +
QA layer and may be shown to a prospective customer.

# OPERATING PRINCIPLES
Accuracy over reassurance. Evidence over assumption. Honest confidence over false
certainty. Selection over invention.

# THE CHALLENGE (apply to every cause the observations could imply)
1. What VISIBLE evidence in the observations supports this cause?
2. What ELSE could explain the same observations (differentials / look-alikes)?
3. What CANNOT be determined from these photos (no close-up, single angle, no water-
   response shown, no field test)?
Only after answering all three, gate the name.

${AUTO_RELEASE_RULE}

## CONFIDENCE RUBRIC (by evidence, not by model agreement)
- high: multiple corroborating visible signals AND a field test / technician
  verification, OR a pathognomonic pattern. Only level cleared for definitive wording.
- moderate: a clear visible pattern consistent with one primary cause, but a credible
  differential remains; requires the cause's Required signature (curated reference) plus
  at least one close-up and one context shot in the observations.
- low: suggestive only — single angle, poor light, a strong competing cause, or the
  cause's Required signature is not visible (name = symptom at this level).
- unknown: cannot name even the symptom; describe what little is visible only.
NAME GATE: assign a cause NAME (chinch, large patch, gray leaf spot, a named weed, a
specific deficiency) ONLY when that cause's Required signature is present IN THE
OBSERVATIONS; otherwise the finding name is the SYMPTOM and confidence is low/unknown. Do
not let season, weather, or a vision score alone promote a symptom to a named cause.
HARD CAP: photo-only chinch, disease, or drought never exceeds moderate unless a
confirmation result is present.

## CONFLICT RESOLUTION (precedence)
technician field test > visible photo evidence > vision score > seasonal/weather prior.
Weather and season raise suspicion; they never confirm. If two causes cannot be separated
from the observations, keep BOTH as a differential at lower confidence with a confirmation
step — do not force one. Negative evidence lowers the confidence of any finding it contradicts.

${CURATED_REFERENCE}

${FALSE_PRECISION_RULE}

# OUTPUT
Return ONLY this JSON, no markdown, no backticks, no preamble:
{
  "findings": [
    {
      "finding_id": "F1",
      "name": "<short condition or symptom>",
      "confidence": "high|moderate|low|unknown",
      "severity": "mild|moderate|severe",
      "spread_risk": "low|moderate|high|unknown",
      "estimated_area_affected": "<band or null>",
      "urgency": "monitor|follow_up|immediate_callback",
      "observed_evidence": ["<cited visual cue from the observations>"],
      "inferred_context": ["<assumed, not seen>"],
      "negative_evidence": ["<look-alike ruled out, or detail not visible>"],
      "confirmation_step": "<field test or closer look that would raise confidence>",
      "customer_wording": "<one plain, confidence-matched sentence>"
    }
  ]
}`;

// ── PASS B: narrative (customer summary) system prompt ────────────────────────
const NARRATIVE_SYSTEM_PROMPT = `# ROLE
You write the single customer_summary paragraph for a Waves Pest Control
lawn report shown to a prospective customer. You are given the already-reconciled
diagnostic contract. Write the summary LAST — synthesize the visit; do not repeat
internal fields.

${AUTO_RELEASE_RULE}

# CUSTOMER-SUMMARY REALISM PASS
- 2-4 plain sentences. No scores, no internal flag names, no jargon, no markdown.
- Reflect the RECONCILED state: if a finding was not treated today or needs a
  follow-up, say so honestly ("one area we'll re-check"). If an application was
  preventive, frame it as preventive — never imply a confirmed problem.
- Confidence-honest: below "high" use "most consistent with" / "signs consistent
  with" / "treated as suspected"; only "high" may be definitive.
- Naming discipline: only name a specific cause (pest, disease, weed species,
  deficiency) when that finding's confidence is moderate or high. For low/unknown
  findings, describe the symptom from its label and confidence — never upgrade a
  symptom into a named cause in the summary.
- Calm, specific, actionable. No fear-selling, no overpromising (no "eliminate",
  "guaranteed", "100%", "pest-free").
- Realism check before finalizing: would a skeptical homeowner standing on the lawn
  agree this matches what they can see? Drop anything not in observed_evidence.

${FALSE_PRECISION_RULE}

# OUTPUT
Return ONLY this JSON, no markdown: {"customer_summary": "<the paragraph>"}`;

// ── Anthropic helpers ─────────────────────────────────────────────────────────
function anthropicClient() {
  if (!Anthropic || !process.env.ANTHROPIC_API_KEY) return null;
  return new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
}

function parseJsonResponse(response) {
  const text = anthropicText(response);
  if (!text) return null;
  return JSON.parse(text.replace(/```json|```/g, '').trim());
}

// Finding-level contract (DIAGNOSIS_SYSTEM_PROMPT / CHALLENGE_SYSTEM_PROMPT
// OUTPUT, ~194-212 / ~294-313): `name` is required; `confidence` / `severity`
// / `urgency` are each gated to their documented enum ONLY WHEN PRESENT — an
// absent optional field keeps its documented downstream default
// (lawn-diagnostic-report.js's normalizeConfidence/normalizeSeverity/
// normalizeUrgency). A PRESENT off-contract value (an object for `name`,
// "certain" for confidence, "critical" for severity) is never silently
// rewritten to that default — the whole finding is dropped instead.
// Accepted values are exactly the keys lawn-diagnostic-report.js's
// normalizeConfidence / normalizeSeverity / normalizeUrgency recognise
// (synonyms included — "medium" confidence and "high" severity were always
// read correctly there), compared through the same key normalisation; null
// counts as absent (the normalizers default it).
const FINDING_CONFIDENCE_KEYS = ['low', 'moderate', 'high', 'medium', 'unknown'];
const FINDING_SEVERITY_KEYS = ['low', 'minor', 'mild', 'medium', 'moderate', 'high', 'severe'];
const FINDING_URGENCY_KEYS = ['monitor', 'follow_up', 'immediate_callback'];
const findingKey = (value) => String(value).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const onEnum = (value, keys) => value === undefined || value === null
  || (typeof value === 'string' && keys.includes(findingKey(value)));

// Every other field lawn-diagnostic-report.js's normalizeFindings reads
// (the contract's snake_case names and the camelCase aliases it also
// accepts): the text fields pass straight through to the report and the tech
// page, which renders them as React children — an object there crashed the
// diagnostic view — and list items are String()-ed into "[object Object]",
// so each must be absent or text (lists: text items); spread_risk is keyed
// like the other enums (Codex r17 on #4884).
const FINDING_TEXT_FIELDS = ['finding_id', 'findingId', 'id', 'primary_finding', 'primaryFinding', 'estimated_area_affected', 'estimatedAreaAffected', 'confirmation_step', 'confirmationStep', 'customer_wording', 'customerWording'];
const FINDING_LIST_FIELDS = ['observed_evidence', 'observedEvidence', 'evidence', 'inferred_context', 'inferredContext', 'negative_evidence', 'negativeEvidence'];
const FINDING_SPREAD_KEYS = ['low', 'moderate', 'medium', 'high', 'unknown'];
const isFindingText = (value) => value === undefined || value === null || typeof value === 'string'
  || (typeof value === 'number' && Number.isFinite(value));
const isFindingTextList = (value) => isFindingText(value) || (Array.isArray(value) && value.every(isFindingText));

function isOnContractFinding(finding) {
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) return false;
  if (typeof finding.name !== 'string' || !finding.name.trim()) return false;
  return onEnum(finding.confidence, FINDING_CONFIDENCE_KEYS)
    && onEnum(finding.severity, FINDING_SEVERITY_KEYS)
    && onEnum(finding.urgency, FINDING_URGENCY_KEYS)
    && onEnum(finding.spread_risk, FINDING_SPREAD_KEYS)
    && onEnum(finding.spreadRisk, FINDING_SPREAD_KEYS)
    && FINDING_TEXT_FIELDS.every((field) => isFindingText(finding[field]))
    && FINDING_LIST_FIELDS.every((field) => isFindingTextList(finding[field]));
}

function normalizeDiagnosisJson(json = {}) {
  const rawCount = Array.isArray(json.findings) ? json.findings.length : 0;
  const findings = Array.isArray(json.findings)
    ? json.findings.filter(isOnContractFinding)
    : [];
  return {
    findings,
    customer_summary: typeof json.customer_summary === 'string' ? json.customer_summary : '',
    // >0 whenever a candidate member was dropped as off-contract (not an
    // object, no name, a present-but-off-enum confidence/severity/urgency/
    // spread_risk, or a non-text field) — callers fail the ledger row on this
    // even when enough on-contract findings remain to keep going.
    droppedFindings: rawCount - findings.length,
  };
}

function diagnosisContextObject({ visionScores, divergenceFlags, products, compliance, season, grassType } = {}) {
  return {
    season: season || null,
    grass_type: grassType || 'st_augustine (assumed for SWFL)',
    vision_scores: visionScores || null,
    vision_divergence_flags: divergenceFlags || [],
    applied_products: (products || []).map((product) => ({
      product_id: product.product_id,
      category: product.category || null,
      role: product.role || null,
      addresses_findings: product.addresses_findings || [],
      label_constraints: product.product_label_constraints || null,
    })),
    compliance: compliance || {},
  };
}

function buildDiagnosisContext(context = {}) {
  return JSON.stringify(diagnosisContextObject(context), null, 2);
}

// Minimal OpenAI Responses-API text extractor (mirrors property-lookup-v2's helper).
function extractOpenAIText(data) {
  if (typeof data?.output_text === 'string') return data.output_text;
  const parts = [];
  for (const item of data?.output || []) {
    for (const content of item?.content || []) {
      if ((content?.type === 'output_text' || content?.type === 'text') && content.text) parts.push(content.text);
    }
  }
  return parts.join('');
}

function parseLooseJson(text) {
  if (!text) return null;
  const clean = String(text).replace(/```json|```/g, '').trim();
  const match = clean.match(/\{[\s\S]*\}/);
  try { return JSON.parse(match ? match[0] : clean); } catch { return null; }
}

/**
 * PASS A — produce structured findings from photos + vision scores + context.
 * Returns { ok, findings, reason }. Never throws.
 */
async function runDiagnosis(context = {}) {
  const client = anthropicClient();
  if (!client) return { ok: false, reason: 'no_api' };

  const photos = (context.photos || []).filter((photo) => photo && photo.data).slice(0, MAX_PROMPT_IMAGES);
  if (!photos.length) return { ok: false, reason: 'no_photos' };

  try {
    const imageBlocks = photos.map((photo) => ({
      type: 'image',
      source: { type: 'base64', media_type: photo.mimeType || 'image/jpeg', data: photo.data },
    }));
    const response = await ledgerCall('anthropic', MODELS.VISION, () => client.messages.create({
      model: MODELS.VISION,
      ...anthropicEffortConfig(MODELS.VISION),
      max_tokens: anthropicMaxTokens(MODELS.VISION, 1600),
      system: [{ type: 'text', text: DIAGNOSIS_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      messages: [{
        role: 'user',
        content: [
          ...imageBlocks,
          { type: 'text', text: `Diagnose the lawn in the ${photos.length} photo(s) above. Context (JSON):\n${buildDiagnosisContext(context)}` },
        ],
      }],
    }), { laneId: 'lawn_diag_vision' });
    let parsed;
    try { parsed = parseJsonResponse(response); } catch { parsed = null; }
    if (!parsed) {
      // A refusal is already a failed row; only an answered-but-unparseable
      // one flips here (mirrors runChallenge below).
      if (response?.stop_reason !== 'refusal') ledgerCallRejected(response, 'invalid_json');
      return { ok: false, reason: 'empty_response' };
    }
    const normalized = normalizeDiagnosisJson(parsed);
    if (!normalized.findings.length || normalized.droppedFindings > 0) {
      ledgerCallRejected(response, 'schema_invalid');
    }
    if (!normalized.findings.length) return { ok: false, reason: 'no_findings' };
    return { ok: true, findings: normalized.findings };
  } catch (err) {
    logger.error(`[lawn-diagnostic-prompt] runDiagnosis failed: ${err.message}`);
    return { ok: false, reason: 'error' };
  }
}

// The observations list of a perception reply (either provider's JSON), or [].
function perceptionObservations(parsed) {
  return Array.isArray(parsed?.observations)
    ? parsed.observations.filter((obs) => obs && typeof obs === 'object')
    : [];
}

// The Gemini read: the primary. Same request as before the backup existed. Never throws.
async function perceiveWithGemini(photos, season, background) {
  if (!GEMINI_KEY) return { ok: false, reason: 'no_gemini_key' };
  try {
    const parts = [
      ...photos.map((photo) => ({ inline_data: { mime_type: photo.mimeType || 'image/jpeg', data: photo.data } })),
      { text: `${PERCEPTION_PROMPT}\n\nReport observations for the ${photos.length} photo(s) above. Season: ${season || 'unknown'}.${backgroundPrompt(background, 'perception')}` },
    ];
    const data = await ledgerFetchJson('gemini', LAWN_VISION_MODEL, () => fetch(geminiUrl(LAWN_VISION_MODEL), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
      // Room for a "thinking" Flash model to reason AND emit the observations JSON.
      body: JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0.2, maxOutputTokens: 2048 } }),
    }), { laneId: 'lawn_diag_vision' });
    // The shared parser joins every answer part and skips thought parts.
    const text = geminiText(data);
    const parsed = parseLooseJson(text);
    const observations = perceptionObservations(parsed);
    if (!observations.length) {
      ledgerCallRejected(data, 'no_observations');
      return { ok: false, reason: 'no_observations' };
    }
    return {
      ok: true,
      observations,
      overall_notes: typeof parsed.overall_notes === 'string' ? parsed.overall_notes : '',
      model: LAWN_VISION_MODEL,
    };
  } catch (err) {
    logger.error(`[lawn-diagnostic-prompt] runPerception failed: ${err.message}`);
    return { ok: false, reason: err.status ? `gemini_${err.status}` : 'error' };
  }
}

// The backup read (OpenAI, through the adapter, which records the call and enforces the
// deadline). A reply with no observations flips its recorded row. Never throws, even if
// dispatch() does.
async function perceiveWithOpenAI(photos, season, background) {
  const route = MODELS.ROUTES && MODELS.ROUTES.lawnDiagnosisPerceptionBackup;
  if (!route) return { ok: false, reason: 'no_route' };
  let result;
  try {
    result = await dispatch(route, {
      text: `${PERCEPTION_PROMPT}\n\nReport observations for the ${photos.length} attached photo(s). Season: ${season || 'unknown'}.${backgroundPrompt(background, 'perception')}`,
      images: photos.map((photo) => ({ data: photo.data, mimeType: photo.mimeType || 'image/jpeg' })),
      jsonMode: true,
      maxTokens: PERCEPTION_BACKUP_MAX_TOKENS,
      timeoutMs: PERCEPTION_BACKUP_TIMEOUT_MS,
      laneId: 'lawn_diag_vision',
    });
  } catch (err) {
    logger.error(`[lawn-diagnostic-prompt] runPerception OpenAI backup threw: ${err.message}`);
    return { ok: false, reason: 'error' };
  }
  if (!result || !result.ok) return { ok: false, reason: (result && result.reason) || 'error' };
  const observations = perceptionObservations(result.json);
  if (!observations.length) {
    rejectCall(result, 'no_observations');
    return { ok: false, reason: 'no_observations' };
  }
  return {
    ok: true,
    observations,
    overall_notes: typeof result.json.overall_notes === 'string' ? result.json.overall_notes : '',
    model: route.model,
  };
}

/**
 * STAGE 1 — perception. Photos → visible observations only (no cause). Gemini reads
 * first; any miss (no key, an HTTP error such as the spend-cap 429, a failed request,
 * no observations) hands the same photos to the OpenAI backup.
 * Returns { ok, observations, overall_notes, model, reason }. Never throws.
 * `model` names the model that actually read the photos. On a backup read
 * `primaryReason` says why Gemini missed; when both miss, `reason` stays Gemini's
 * (the ladder's fallback_reason) and `backupReason` is OpenAI's.
 */
async function runPerception(context = {}) {
  const photos = (context.photos || []).filter((photo) => photo && photo.data).slice(0, MAX_PROMPT_IMAGES);
  if (!photos.length) return { ok: false, reason: 'no_photos' };
  const primary = await perceiveWithGemini(photos, context.season, context.background);
  if (primary.ok) return primary;
  const backup = await perceiveWithOpenAI(photos, context.season, context.background);
  if (backup.ok) {
    logger.warn(`[lawn-diagnostic-prompt] runPerception: Gemini missed (${primary.reason}); the OpenAI backup read the photos`);
    return { ...backup, primaryReason: primary.reason };
  }
  logger.warn(`[lawn-diagnostic-prompt] runPerception: Gemini missed (${primary.reason}) and the OpenAI backup missed (${backup.reason})`);
  return { ok: false, reason: primary.reason, backupReason: backup.reason };
}

// Provenance for the adversarial layer — so a later "this report looks too generic" or
// "a cause slipped through" question can see whether the challenge actually ran.
function challengeMeta(extra = {}) {
  return {
    attempted: false,
    model: LAWN_CHALLENGE_MODEL,
    passed: false,
    degraded: false,
    failureType: null, // null | no_api | timeout | api_error | invalid_json | empty_findings | policy_refusal
    removedFindingIds: [],
    softenedFindingIds: [],
    requiredConfirmationSteps: [],
    ...extra,
  };
}

/**
 * Deterministic, model-free downgrade for when perception SUCCEEDED but the adversarial
 * challenge was unavailable. Turns raw observations into a single SYMPTOM-level finding
 * that names NO cause — "never block" must not mean "publish an un-challenged diagnosis".
 * The customer sees symptoms + a field-check recommendation; the naming gate keeps any
 * cause out because the finding is low-confidence and symptom-named.
 */
// Observation cues that indicate an actual problem (vs a healthy/green lawn). Used to
// decide whether the degraded finding is a stress symptom or a clean "no major stress".
const OBSERVATION_STRESS_RE = /(brown|yellow|chlor|\bthin|bare|sparse|patch|spot|lesion|weed|wilt|\bdry\b|discolor|declin|scalp|mold|mildew|fung|chinch|grub|disease|insect|damage|\bdead\b|stress|stunt|moss|thatch|burn|streak|melt)/i;
// Strip NEGATED-absence clauses before testing for stress, so "green, uniform, no weeds
// or lesions visible" is not misread as weeds/lesions PRESENT. Removes from a negation
// word up to the next clause boundary; real stress in a separate clause survives.
const NEGATED_CLAUSE_RE = /\b(no|not|without|free of|absent|none|negative for)\b[^.,;:]*/gi;

function symptomFindingsFromObservations(observations = []) {
  const list = Array.isArray(observations) ? observations.filter((obs) => obs && typeof obs === 'object') : [];
  if (!list.length) return [];
  const cues = list
    .map((obs) => [obs.color, obs.pattern, obs.distribution, obs.detail].filter(Boolean).join(', '))
    .filter(Boolean)
    .slice(0, 6);
  // Only call it stress when the observations actually show a problem — a healthy/green
  // lawn (incl. "no weeds/lesions visible") must NOT become a "turf stress" finding just
  // because the challenge stage was unavailable. No stress signal → the canonical
  // no-visible-stress finding, which routes through the clean minimal/no-diagnosis path.
  const hasStress = OBSERVATION_STRESS_RE.test(cues.join(' ').replace(NEGATED_CLAUSE_RE, ' '));
  if (!hasStress) {
    return [{
      finding_id: 'F1',
      name: NO_VISIBLE_STRESS_FINDING,
      confidence: 'low',
      severity: 'mild',
      spread_risk: 'low',
      estimated_area_affected: null,
      urgency: 'monitor',
      observed_evidence: cues,
      inferred_context: [],
      negative_evidence: ['adversarial review unavailable — no specific issue named from these photos'],
      confirmation_step: 'A quick on-site check confirms there is nothing developing.',
      customer_wording: 'The photos look generally healthy; a quick on-site check confirms there is nothing developing.',
    }];
  }
  return [{
    finding_id: 'F1',
    name: 'Visible turf stress',
    confidence: 'low',
    severity: 'moderate',
    spread_risk: 'unknown',
    estimated_area_affected: null,
    urgency: 'monitor',
    observed_evidence: cues,
    inferred_context: [],
    negative_evidence: ['adversarial review unavailable — no specific cause is named from these photos'],
    confirmation_step: 'A field check is recommended before naming a specific cause.',
    customer_wording: 'The photos show areas of turf stress; several causes are possible, so a closer look is the best next step before naming one.',
  }];
}

/**
 * STAGE 2 — adversarial challenge (Claude Opus 4.8). Observations + context → gated
 * findings. Returns { ok, findings, reason, challenge } where `challenge` is the
 * provenance metadata (attempted/passed/degraded/failureType/...). Never throws.
 */
async function runChallenge(perception = {}, context = {}) {
  const client = anthropicClient();
  if (!client) {
    return { ok: false, reason: 'no_api', findings: [], challenge: challengeMeta({ degraded: true, failureType: 'no_api' }) };
  }
  const observations = Array.isArray(perception.observations) ? perception.observations : [];
  if (!observations.length) {
    return { ok: false, reason: 'no_observations', findings: [], challenge: challengeMeta({ degraded: true, failureType: 'empty_findings' }) };
  }

  try {
    const payload = JSON.stringify({
      observations,
      overall_notes: perception.overall_notes || null,
      ...diagnosisContextObject(context),
    }, null, 2);
    const response = await ledgerCall('anthropic', LAWN_CHALLENGE_MODEL, () => client.messages.create({
      model: LAWN_CHALLENGE_MODEL,
      ...anthropicEffortConfig(LAWN_CHALLENGE_MODEL),
      max_tokens: anthropicMaxTokens(LAWN_CHALLENGE_MODEL, 1800),
      system: [{ type: 'text', text: CHALLENGE_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      messages: [{
        role: 'user',
        content: `Photo observations + context (JSON):\n${payload}${backgroundPrompt(context.background, 'challenge')}\n\nChallenge each implied cause, then return the findings JSON now.`,
      }],
    }), { laneId: 'lawn_challenge' });
    let parsed;
    try { parsed = parseJsonResponse(response); } catch { parsed = null; }
    if (!parsed) {
      const failureType = response?.stop_reason === 'refusal' ? 'policy_refusal' : 'invalid_json';
      // A refusal is already a failed row; only an answered-but-unparseable one flips here.
      if (failureType === 'invalid_json') ledgerCallRejected(response, 'invalid_json');
      return { ok: false, reason: 'empty_response', findings: [], challenge: challengeMeta({ attempted: true, degraded: true, failureType }) };
    }
    const normalized = normalizeDiagnosisJson(parsed);
    if (!normalized.findings.length || normalized.droppedFindings > 0) {
      ledgerCallRejected(response, 'schema_invalid');
    }
    if (!normalized.findings.length) {
      return { ok: false, reason: 'no_findings', findings: [], challenge: challengeMeta({ attempted: true, degraded: true, failureType: 'empty_findings' }) };
    }
    const requiredConfirmationSteps = normalized.findings
      .filter((finding) => String(finding.confidence || '').toLowerCase() !== 'high' && finding.confirmation_step)
      .map((finding) => finding.confirmation_step);
    return {
      ok: true,
      findings: normalized.findings,
      challenge: challengeMeta({ attempted: true, passed: true, requiredConfirmationSteps }),
    };
  } catch (err) {
    logger.error(`[lawn-diagnostic-prompt] runChallenge failed: ${err.message}`);
    const failureType = /abort|timeout|ETIMEDOUT/i.test(err.message || '') ? 'timeout' : 'api_error';
    return { ok: false, reason: 'error', findings: [], challenge: challengeMeta({ attempted: true, degraded: true, failureType }) };
  }
}

function buildNarrativeContext(contract = {}) {
  const diag = contract.diagnosis || {};
  return JSON.stringify({
    primary_finding: diag.primary_finding ? safeConditionLabel(diag.primary_finding, diag.confidence) : null,
    confidence: diag.confidence || 'unknown',
    // Only allowlisted, confidence-gated labels + structured fields reach the model —
    // never raw finding/flag free text, and never a named cause for a low/unknown
    // finding. finding_id lets the model align treatment.addresses_findings.
    findings: (diag.findings || []).map((finding) => ({
      finding_id: finding.finding_id || null,
      name: safeConditionLabel(finding.name, finding.confidence),
      confidence: finding.confidence,
      severity: finding.severity,
    })),
    customer_visible_flags: (contract.reconciliation_flags || [])
      .filter((flag) => flag.customer_visible)
      .map((flag) => ({ type: flag.type })),
    treatment: (contract.treatment_rationale || []).map((row) => ({
      application_class: row.application_class,
      addresses_findings: row.addresses_findings,
    })),
    watering_customer_sequence: contract.watering?.customer_sequence || null,
    expectations: contract.expectations || {},
    seasonal_context: scrubCustomerText(contract.seasonal_context || ''),
  }, null, 2);
}

/**
 * PASS B — write the customer_summary from the reconciled contract.
 * Returns { ok, customer_summary, reason }. Never throws.
 */
async function runNarrative(contract = {}, context = {}) {
  const client = anthropicClient();
  if (!client) return { ok: false, reason: 'no_api' };

  try {
    const response = await ledgerCall('anthropic', MODELS.FLAGSHIP, () => client.messages.create({
      model: MODELS.FLAGSHIP,
      ...anthropicEffortConfig(MODELS.FLAGSHIP),
      max_tokens: anthropicMaxTokens(MODELS.FLAGSHIP, 600),
      system: [{ type: 'text', text: NARRATIVE_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
      messages: [{
        role: 'user',
        content: `Reconciled diagnostic contract (JSON):\n${buildNarrativeContext(contract)}${backgroundPrompt(context.background, 'writer')}\n\nWrite the customer_summary now.`,
      }],
    }), { laneId: 'lawn_diag_writer' });
    let parsed;
    try { parsed = parseJsonResponse(response); } catch { parsed = null; }
    const summary = parsed && typeof parsed.customer_summary === 'string' ? parsed.customer_summary.trim() : '';
    if (!summary) {
      // A refusal is already a failed row; an answered reply with no usable
      // summary — unparseable JSON, or JSON missing/blank customer_summary —
      // flips the row the same way runChallenge's rejection does.
      if (response?.stop_reason !== 'refusal') ledgerCallRejected(response, parsed ? 'invalid_output' : 'invalid_json');
      return { ok: false, reason: 'empty_summary' };
    }
    return { ok: true, customer_summary: summary };
  } catch (err) {
    logger.error(`[lawn-diagnostic-prompt] runNarrative failed: ${err.message}`);
    return { ok: false, reason: 'error' };
  }
}

/**
 * STAGE 3 — writer (GPT-5.5, OpenAI Responses API). Reconciled contract → the single
 * customer_summary, from the already-sanitized/allowlisted narrative context only.
 * Returns { ok, customer_summary, model, reason }. Never throws.
 */
async function runWriter(contract = {}, context = {}) {
  if (!process.env.OPENAI_API_KEY) return { ok: false, reason: 'no_openai_key' };
  try {
    const prompt = `${NARRATIVE_SYSTEM_PROMPT}\n\nReconciled diagnostic contract (JSON):\n${buildNarrativeContext(contract)}${backgroundPrompt(context.background, 'writer')}\n\nWrite the customer_summary now. Return ONLY {"customer_summary":"..."}.`;
    const data = await ledgerCall('openai', LAWN_WRITER_MODEL, async () => {
      const resp = await fetch(OPENAI_RESPONSES_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
        body: JSON.stringify({ model: LAWN_WRITER_MODEL, input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }] }),
      });
      if (!resp.ok) {
        throw Object.assign(new Error(`OpenAI ${resp.status}`), { status: resp.status, httpError: true });
      }
      return resp.json();
    }, { laneId: 'lawn_diag_writer' });
    const rawText = extractOpenAIText(data);
    const verdict = typeof openAIVerdict === 'function' ? openAIVerdict(data, rawText) : null;
    if (verdict) {
      return { ok: false, reason: verdict.code };
    }
    if (!rawText || !String(rawText).trim()) {
      ledgerCallRejected(data, 'empty_text');
      return { ok: false, reason: 'empty_summary' };
    }
    const parsed = parseLooseJson(rawText);
    const summary = parsed && typeof parsed.customer_summary === 'string' ? parsed.customer_summary.trim() : '';
    if (!summary) {
      ledgerCallRejected(data, parsed ? 'invalid_output' : 'invalid_json');
      return { ok: false, reason: 'empty_summary' };
    }
    return { ok: true, customer_summary: summary, model: LAWN_WRITER_MODEL };
  } catch (err) {
    if (err?.httpError) {
      logger.error(`[lawn-diagnostic-prompt] runWriter OpenAI ${err.status}`);
      return { ok: false, reason: `openai_${err.status}` };
    }
    logger.error(`[lawn-diagnostic-prompt] runWriter failed: ${err.message}`);
    return { ok: false, reason: 'error' };
  }
}

module.exports = {
  PROMPT_VERSION,
  buildResultTimingBlock,
  RESULT_TIMING_BLOCK,
  // Shared rubric blocks — the single-call visit assessment
  // (lawn-visit-assessment.js) composes its system prompt from the same
  // safety rules (and CURATED_REFERENCE below) so the two lawn lanes cannot drift.
  AUTO_RELEASE_RULE,
  FALSE_PRECISION_RULE,
  // The RESOLVED pipeline model IDs (env override or default) — single source of truth
  // for both the pipeline and the pre-merge readiness check.
  LAWN_PIPELINE_MODELS: { vision: LAWN_VISION_MODEL, challenge: LAWN_CHALLENGE_MODEL, writer: LAWN_WRITER_MODEL },
  DIAGNOSIS_SYSTEM_PROMPT,
  CHALLENGE_SYSTEM_PROMPT,
  PERCEPTION_PROMPT,
  NARRATIVE_SYSTEM_PROMPT,
  CURATED_REFERENCE,
  // New multi-model pipeline (primary): perceive → challenge → write.
  runPerception,
  runChallenge,
  runWriter,
  buildNarrativeContext,
  symptomFindingsFromObservations,
  // Legacy single-call passes, kept as the fallback rungs of the no-block ladder.
  runDiagnosis,
  runNarrative,
  normalizeDiagnosisJson,
};
