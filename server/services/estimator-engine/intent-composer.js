/**
 * Estimator Engine — intent composer (the only LLM step).
 *
 * Reads the full call context and emits a schema-validated "estimate intent":
 * catalog service selections expressed as pricing-engine inputs, verbatim
 * evidence quotes, and constraint flags. It NEVER outputs a price — the
 * schema has no price fields — and it never resolves sqft (source
 * arbitration owns property facts; the composer only flags disputes).
 *
 * Model: `TEXT_POLICIES.intentComposer` (OpenAI primary with Anthropic DEEP
 * fallback via dispatchWithFallback; live `ESTIMATOR_ENGINE_MODEL` override
 * routes to Anthropic or OpenAI with opposite-provider fallback). One
 * schema-repair retry, then the caller falls to the red lane.
 */

const logger = require('../logger');
const MODELS = require('../../config/models');
const { dispatchWithFallback } = require('../llm/call');
const {
  validateIntent,
  ALLOWED_SERVICE_KEYS,
  COMMERCIAL_RISK_TYPE_VALUES,
} = require('./intent-schema');

const MAX_TOKENS = 8192;
const CLIENT_TIMEOUT_MS = 180000;

const SYSTEM_PROMPT = `You are the Waves Pest Control estimate-intent composer. You read a phone call (and any SMS thread) between a Waves agent and a caller, plus the caller's profile, and decide WHICH catalog services the caller asked to be quoted — expressed as pricing-engine service selections. A separate deterministic pricing engine computes every price; you never estimate, adjust, or mention dollar amounts.

Output ONLY a single JSON object (no markdown fences, no commentary) matching the contract below.

SERVICE VOCABULARY (the only keys allowed in "services"):
- pest: recurring general pest control. Options: frequency (monthly|bimonthly|quarterly — default quarterly; use what was discussed; semiannual/annual cadences are NOT offered — if the caller insists on one, skip with reason), roachType (none|german|american — set german when German cockroaches are an active problem).
- oneTimePest: single pest treatment, no recurring program. For an active GERMAN cockroach infestation use germanRoach instead — a generic one-time treatment does not deliver the multi-visit cleanout the infestation needs.
- germanRoach: German Roach Cleanout — flat-priced multi-visit program for an active German cockroach infestation WITHOUT a recurring pest program. severity REQUIRED (light = contained sightings in one or two spots | moderate = established activity across multiple rooms/areas | heavy = widespread or heavy infestation). If the call did not establish how bad the infestation is, skip with reason — the pricer's default is a guess, not a quote. A caller who wants German roaches handled AND ongoing service belongs on pest with roachType=german, not here.
- lawn: recurring lawn health program (Waves uses ONE unified lawn pricing track for all standard residential grasses — do NOT ask grass type, do NOT treat missing grass type as an uncertainty/open question, and do NOT lower confidence over missing grass type). Options: track (st_augustine|bahia|zoysia|bermuda|paspalum — OMIT track unless the caller explicitly names Bahia or Paspalum, which carry product-label restrictions), tier (enhanced|premium — enhanced = 9-visit recurring lawn program [default], premium = 12-visit recurring lawn program; 6-visit is retired for new sales, owner directive 2026-09-24; NEVER mention internal words like "enhanced", "standard", or "grass type not stated" in uncertainties).
- oneTimeLawn: one-off lawn treatment (same unified residential lawn pricing track — omit track unless caller explicitly states Bahia or Paspalum). treatmentType REQUIRED (weed = weeds | fertilizer = feeding | fungicide = lawn fungus or disease such as brown patch; lawn insects belong on lawnPestControl); if the call did not establish what the lawn needs treated for, skip with reason, never guess weeds. Options: track (st_augustine|bahia|zoysia|bermuda|paspalum — omit unless Bahia or Paspalum is explicitly stated), tier (basic|standard|enhanced|premium — omit unless discussed).
- lawnPestControl: ONE-TIME lawn insect knockdown (chinch bugs, grubs) — a single treatment, NOT a recurring program. A caller wanting ONGOING lawn insect control belongs on the lawn program (its tiers include insect control); if they explicitly want a recurring insect-only lawn program, skip with reason.
- treeShrub: recurring ornamental tree & shrub care (fertilization, insect, disease). Options: treeCount (integer 1-200 — ONLY when the caller states how many NON-palm trees they have; never guess a count), palmCount (integer 1-200 — ONLY when the caller states how many palms they have; never guess). Trees and palms are DISJOINT counts: "10 palms and 3 oaks" is palmCount 10, treeCount 3 — never 13 trees.
- mosquito: recurring mosquito program. tier REQUIRED (seasonal9 = 9-visit seasonal program | monthly12 = 12-visit year-round monthly program). Use the cadence discussed on the call; if the call did not establish seasonal-vs-monthly, skip with reason — the choice is the product, not a detail to guess.
- oneTimeMosquito: single mosquito treatment (event, one-off).
- termite: termite BAIT/MONITORING program only. Options: system=trelona, monitoringTier=basic. Active termite TREATMENT (tenting, liquid treatment) is out of scope — skip with reason.
- flea: flea/tick treatment — a ONE-TIME engagement sold ONLY as the two-visit elimination package (initial + follow-up at the egg-hatch window), not a recurring program and never a single visit. fleaComplexity REQUIRED (light = recent/localized activity | moderate = established activity across rooms or with pets untreated | heavy = heavy/longstanding infestation) — if the call did not establish how bad it is, skip with reason. Options: fleaExterior (true when the caller describes a yard/outdoor flea source or wants the exterior treated; omit otherwise). Omit offerKey. A caller who insists on one visit only: skip with reason (the office confirms the two-visit scope).
- bedBug: CHEMICAL bed bug treatment. ALL options REQUIRED — method (CHEMICAL), rooms (1-12), severity (light|moderate|heavy|severe), prepStatus (ready|partial|poor|refused — how prepared the home is for treatment), occupancyType (singleFamily|apartment|hotel|studentHousing — singleFamily for a house). If the call did not establish the affected room count or severity, skip with reason instead of guessing. HEAT treatment requires an in-house-vs-subcontract equipment decision the call can't establish — a caller specifically wanting heat treatment is out of scope, skip with reason.
- rodentBait: exterior rodent bait-station program. Rodent TRAPPING/exclusion/remediation is out of scope — skip with reason.
- palm: standalone palm NUTRITION injection program (per-palm trunk injection). BOTH options REQUIRED — treatmentType (nutrition), palmCount (integer 1-200 — ONLY the count the caller states; never guess). Palm insecticide/fungal/lethal-bronzing/Tree-Age injections are size- or diagnosis-dependent and out of scope — skip with reason. General palm CARE alongside other ornamentals belongs on treeShrub, not here.
- stinging: wasp/hornet/bee treatment. ALL options REQUIRED — species (PAPER_WASP|YELLOW_JACKET|HORNET|HONEY_BEE), tier (1 easy-access small nest | 2 typical | 3 high/difficult or multiple nests), removal (NONE | SMALL small-nest removal | LARGE large-nest removal | HONEYCOMB honeycomb extraction — pick the specific removal discussed, never leave a discussed removal at NONE). If the call did not establish the species or nest situation, skip with reason — the pricer's defaults are guesses, not quotes. LIVE BEE RELOCATION is out of scope — skip with reason.

COMMERCIAL: set is_commercial=true and category=COMMERCIAL for business properties. Choose commercial_risk_type from: ${COMMERCIAL_RISK_TYPE_VALUES.join(', ')}. Set commercial_subtype (e.g. restaurant, office, warehouse). Commercial pest/lawn/tree/mosquito still use the same service keys — the engine routes them.

WHEN TO SKIP (decision="skip", with skip_reason):
- The requested work maps to no vocabulary key above (WDO/termite inspections for real-estate transactions, rodent trapping/exclusion, aeration/plugging, active termite treatment, bee relocation, one-off wildlife).
- The call is not actually a quote request (wrong number, vendor, existing-service complaint, reschedule).
- You cannot tell what service the caller wants even with the SMS thread and profile.
- Mixed-use or multi-parcel property discussions that need human scoping.
- Do NOT skip when a caller explicitly asks for a pest or lawn quote while also mentioning "assess my situation", "take a look", or "possibly/maybe quarterly" — draft the requested service (default pest frequency=quarterly); skip only when they ask purely for an on-site assessment with no quote requested.
Skipping is the correct, expected output for those — a wrong guessed estimate in front of a customer is worse than no draft.

EVIDENCE (required): for every service you select, and for frequency/commercial decisions, include a verbatim quote from the transcript or SMS thread (speaker: caller or agent) that supports it. Quotes must appear character-for-character in the source text.

CONSTRAINT FLAGS: ONLY use constraint_flags for pricing- or scope-affecting constraints that the pricing engine cannot express — e.g. interior_only (landlord covers exterior), organic_only_backyard, turf_may_be_dead, condo_unit_number_missing, prepay_fee_waiver_promised, competitor_pricing, existing_customer_discount, multiple_properties, bahia_grass_label_restriction. Do NOT put routine operational, pet, or field-access notes (pets_on_property, gated_access, gate_code, dog_in_yard, call_ahead, text_ahead, access_weekdays_absent, move_in_timing, lockbox_access, text_only_contact) into constraint_flags as pricing blockers — the Call-to-Truck brief handles field access notes. Each flag: { flag: snake_case_key, note: one sentence, quote: verbatim or null }.

CONTACT FIELDS: customer_name / customer_phone / customer_email / address exactly as established on the call or from the profile (prefer spelled-out corrections; use the profile when the call omits them). If the profile carries ambiguous_shared_phone: true it belongs to SOMEONE on this phone number but not verifiably the caller — never take an address or email from it; use only what the call/SMS established. Do not invent any of them; use null when genuinely absent.

CONFIDENCE: high = service selection, contact info, and address are all unambiguous. medium = minor gaps. low = you selected services but real ambiguity remains (state it in uncertainties).

OUTPUT CONTRACT:
{
  "decision": "draft" | "skip",
  "skip_reason": string | null,
  "customer_name": string | null,
  "customer_phone": string | null,
  "customer_email": string | null,
  "address": string | null,
  "category": "RESIDENTIAL" | "COMMERCIAL",
  "is_commercial": boolean,
  "commercial_risk_type": string | null,
  "commercial_subtype": string | null,
  "services": { <vocabulary keys only> },
  "service_interest_label": string | null,
  "evidence": [{ "decision": string, "quote": string, "speaker": "caller"|"agent" }],
  "constraint_flags": [{ "flag": string, "note": string, "quote": string|null }],
  "uncertainties": [string],
  "confidence": "high" | "medium" | "low"
}`;

// Gated prompt addendum (GATE_ESTIMATOR_SCOPE_GUARDS): the existing-job
// skip rule plus a machine-readable skip class. Kept OUT of SYSTEM_PROMPT
// so gate-off prompts are byte-identical to today's.
const SCOPE_GUARDS_ADDENDUM = `

ADDITIONAL SKIP RULE: skip when the sender is coordinating logistics for service already booked or covered for an existing customer — their own service, or a third party texting on a customer's behalf ("this is X with customer Y at <address>, can you treat before Saturday"). That is an operations request, not a quote.

SKIP CATEGORY: whenever decision="skip", also set "skip_category" to exactly one of: "out_of_scope" (the work maps to no vocabulary key / Waves doesn't offer it), "not_a_quote" (wrong number, vendor, complaint, reschedule, or the caller only booked an inspection/assessment and asked for no price), "existing_job" (the additional skip rule above), "ambiguous" (cannot tell what service is wanted), "needs_human_scoping" (mixed-use/multi-parcel or other human scoping). When decision="draft", use null or omit it.`;

// Gated prompt addendum (GATE_UNIT_BAND_PRICING): the caller-stated
// bedroom count of an apartment/condo unit as a structured field. Kept
// OUT of SYSTEM_PROMPT for the same reason as the scope-guards addendum —
// gate-off prompts stay byte-identical.
const UNIT_BAND_ADDENDUM = `

UNIT BEDROOMS: when the customer states the size of their apartment/condo UNIT in bedrooms ("one-bedroom", "it's a 2 bed 2 bath", "studio"), also set "unit_bedroom_count" to that integer (studio = 0). Only what was actually said — never infer it from square footage, rent, or the property type. Omit or use null otherwise. Whole-house bedroom counts are irrelevant; this is for a dwelling unit inside a larger building.`;

function buildSystemPrompt() {
  const { scopeGuardsEnabled } = require('./scope-guards');
  const { unitBandPricingEnabled } = require('../pricing-engine/unit-band-pricing');
  let prompt = SYSTEM_PROMPT;
  if (scopeGuardsEnabled()) prompt += SCOPE_GUARDS_ADDENDUM;
  if (unitBandPricingEnabled()) prompt += UNIT_BAND_ADDENDUM;
  return prompt;
}

function compactExtraction(extraction) {
  if (!extraction) return null;
  // Only the sections that inform service selection — the composer gets the
  // full transcript anyway, and a lean context keeps the prompt stable.
  return {
    caller: extraction.caller || null,
    property: extraction.property || null,
    service_request: extraction.service_request || null,
    customer_history: extraction.customer_history || null,
    commercial_signals: extraction.commercial_signals || null,
    call_nature: extraction.call_nature || null,
  };
}

function buildUserContent(context, propertyFacts) {
  // An AMBIGUOUS shared-phone match must not leak its address/email into the
  // composer — the prompt tells the model to fall back to the profile for
  // contact fields, and the orchestrator prices intent.address, so an echoed
  // ambiguous address would draft the wrong property. The name stays so the
  // model can note the mismatch.
  const ambiguous = context.customerPhoneAmbiguous === true;
  // An AMBIGUOUS shared-phone profile contributes ONLY its name (so the
  // model can note the mismatch) — tier, lawn type, property type, and
  // company would steer category/track/option choices toward the wrong
  // person on a shared line, and those intent fields drive pricing.
  const profile = context.customer
    ? (ambiguous
      ? {
        type: 'unverified_shared_phone_profile',
        ambiguous_shared_phone: true,
        name: `${context.customer.first_name || ''} ${context.customer.last_name || ''}`.trim() || null,
      }
      : {
        type: context.isExistingCustomer ? 'existing_customer' : 'lead_profile',
        name: `${context.customer.first_name || ''} ${context.customer.last_name || ''}`.trim() || null,
        email: context.customer.email || null,
        address: [context.customer.address_line1, context.customer.city, context.customer.zip].filter(Boolean).join(', ') || null,
        waveguard_tier: context.customer.waveguard_tier || null,
        lawn_type: context.customer.lawn_type || null,
        property_type: context.customer.property_type || null,
        company_name: context.customer.company_name || null,
      })
    : null;

  const lead = context.lead
    ? {
      name: `${context.lead.first_name || ''} ${context.lead.last_name || ''}`.trim() || null,
      email: context.lead.email || null,
      address: [context.lead.address, context.lead.city, context.lead.zip].filter(Boolean).join(', ') || null,
      service_interest: context.lead.service_interest || null,
      is_commercial: context.lead.is_commercial || false,
    }
    : null;

  const sms = (context.smsThread || []).map((m) => `[${m.direction}] ${m.body}`).join('\n');

  const priorEstimates = (context.priorEstimates || []).map((e) => ({
    status: e.status, services: e.service_interest, category: e.category, created_at: e.created_at,
  }));

  return [
    // Non-call origins (SMS thread drafting) label their conversation
    // honestly; the call path's header is unchanged.
    `## ${context.origin?.transcriptLabel || 'CALL TRANSCRIPT'}`,
    context.transcript,
    '',
    '## STRUCTURED EXTRACTION (machine-parsed from this call; may be partial)',
    JSON.stringify(compactExtraction(context.extraction)),
    '',
    '## RESOLVED PROPERTY FACTS (authoritative — do not re-derive; flag disputes only)',
    JSON.stringify({
      home_sqft: propertyFacts?.home?.value || null,
      home_sqft_source: propertyFacts?.home?.source || null,
      lot_sqft: propertyFacts?.lot?.value || null,
      lot_sqft_source: propertyFacts?.lot?.source || null,
      new_construction: propertyFacts?.newConstruction || false,
      tenant: propertyFacts?.tenant || false,
      county_parcel: propertyFacts?.countyParcel || null,
    }),
    '',
    '## CALLER PROFILE',
    JSON.stringify({ caller_id_phone: context.phone || null, customer: profile, lead, prior_estimates: priorEstimates }),
    '',
    '## RECENT SMS THREAD (oldest first; empty if none)',
    sms || '(none)',
  ].join('\n');
}

function parseIntentText(text) {
  const cleaned = String(text || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim();
  return JSON.parse(cleaned);
}

function resolveIntentPolicy() {
  const base = MODELS.TEXT_POLICIES.intentComposer;
  const override = String(process.env.ESTIMATOR_ENGINE_MODEL || '').trim();
  if (!override) return base;
  return override.startsWith('claude')
    ? { name: base.name, primary: { provider: MODELS.PROVIDER.ANTHROPIC, model: override, deep: true }, fallback: MODELS.TEXT_POLICIES.deepAnalysis.fallback }
    : { name: base.name, primary: { provider: MODELS.PROVIDER.OPENAI, model: override }, fallback: base.fallback };
}

function validateIntentCandidate(text) {
  let intent;
  try { intent = parseIntentText(text); } catch (parseErr) {
    return { valid: false, code: 'invalid_json', errors: [`response was not valid JSON: ${parseErr.message}`] };
  }
  const { valid, errors } = validateIntent(intent);
  if (!valid) return { valid: false, code: 'schema_invalid', errors };
  if (require('./scope-guards').scopeGuardsEnabled() && intent.decision === 'skip' && !intent.skip_category) {
    return { valid: false, code: 'schema_invalid', errors: ['skip_category is required whenever decision="skip" — set exactly one of: out_of_scope, not_a_quote, existing_job, ambiguous, needs_human_scoping'] };
  }
  return { valid: true, intent };
}

async function composeIntent(context, propertyFacts) {
  const policy = resolveIntentPolicy();
  const userContent = buildUserContent(context, propertyFacts);
  let lastText = '';
  let lastErrors = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const attemptText = attempt === 0 ? userContent
      : `${userContent}\n\n## PREVIOUS RESPONSE FAILED SCHEMA VALIDATION\nYour previous response:\n${lastText}\n\nValidation errors:\n- ${lastErrors.join('\n- ')}\n\nAllowed service keys: ${ALLOWED_SERVICE_KEYS.join(', ')}.\nRespond again with ONLY the corrected JSON object.`;
    let validatedIntent = null;
    let attemptTextSeen = null;
    let attemptErrors = null;
    const res = await dispatchWithFallback(
      policy,
      { laneId: 'intent_composer', system: buildSystemPrompt(), text: attemptText, jsonMode: false, maxTokens: MAX_TOKENS, timeoutMs: CLIENT_TIMEOUT_MS, cacheTtl: 'none' },
      {
        reserveFallbackBudget: true,
        validate: (result) => {
          attemptTextSeen = String(result.text || '');
          const check = validateIntentCandidate(attemptTextSeen);
          if (check.valid) { validatedIntent = check.intent; return null; }
          attemptErrors = check.errors;
          return check.code;
        },
      },
    );
    if (res.ok && validatedIntent) {
      logger.info('[estimator-engine] intent composed', { model: res.model, decision: validatedIntent.decision, services: Object.keys(validatedIntent.services || {}), confidence: validatedIntent.confidence, attempt: attempt + 1 });
      return { intent: validatedIntent, model: res.model };
    }
    if (attemptTextSeen === null) throw new Error(`intent composer LLM unavailable (${res.reason || 'all_providers_failed'})`);
    lastText = attemptTextSeen;
    lastErrors = attemptErrors || [res.reason || 'validation_failed'];
  }
  return { intent: null, errors: lastErrors };
}

module.exports = {
  composeIntent,
  _private: { buildUserContent, parseIntentText, resolveIntentPolicy, validateIntentCandidate, SYSTEM_PROMPT, SCOPE_GUARDS_ADDENDUM, UNIT_BAND_ADDENDUM, buildSystemPrompt },
};
