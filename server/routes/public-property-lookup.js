const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { recoverAddressUnverified, nextAddressUnverified, flagCoversAddress, buildAddressVerdict, contactPairLockKey, cleanVerdictCovers, cachedAuditSuperseded, auditEvidenceAt, samePremiseDisplay, countyRollAnswered } = require('../services/lead-address-unverified');
const { performPropertyLookup, VACANT_SQFT_FLAG_COPY } = require('./property-lookup-v2');
const { resolveLeadSource } = require('../services/lead-source-resolver');
const { firstSourceEvidenceObjectSql, sourceEvidenceFromAttribution } = require('../services/lead-source-evidence');
const { normalizeLeadAddress, formatAddress } = require('../utils/address-normalizer');
const { normalizeWebAdditionalProperties } = require('../utils/intake-normalize');
const { inferredLeadZipCity } = require('../services/lead-service-area-guard');
const { verifyLeadPrefillToken, verifyLeadAttachToken } = require('../utils/lead-prefill-token');
const { applyQuizHandoffLeadPredicate } = require('../services/lead-statuses');
const { verifyTurnstileToken } = require('../utils/turnstile');
const { isHoneypotTripped, resolveSubmitHost } = require('../utils/lead-abuse');
const { sanitizeAnonUnitId } = require('../services/experimentation/growthbook');
const { normalizeTimeline, urgencyForTimeline } = require('../services/lead-timeline');
const { heardAboutFromBody, heardAboutFillIfEmpty } = require('../services/heard-about');
const { isEnabled } = require('../config/feature-gates');
const { scrubMapsKeysDeep } = require('../services/estimate-map-image');
const { signedMapImagePathFromStaticUrl } = require('../services/signed-map-image');

// Aggressive rate limit — each lookup spends real AI + Google Maps dollars.
// 5 per IP per hour is enough for a real lead to iterate on
// the address a couple of times, but blocks scripted abuse.
const lookupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many lookup requests. Please try again in an hour or call (941) 297-5749.' },
});

// The prefill exchange is a cheap indexed read, but still public — keep a lid on it.
const prefillLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' },
});

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const CALL_ATTACH_EXTRACTED_SQL = "COALESCE(extracted_data, '{}'::jsonb) || (?::jsonb - 'source_evidence')";
const PROPERTY_FIRST_SOURCE_EVIDENCE_SQL = firstSourceEvidenceObjectSql({ incomingDataSql: 'source_stage.incoming' });
const PROPERTY_COMPLETE_EXTRACTED_SQL = `(SELECT CASE
  WHEN lead_type = 'quote_wizard'
    THEN (source_stage.incoming - 'source_evidence') || ${PROPERTY_FIRST_SOURCE_EVIDENCE_SQL}
  ELSE COALESCE(extracted_data, '{}'::jsonb) || (source_stage.incoming - 'source_evidence')
END FROM (SELECT ?::jsonb AS incoming) AS source_stage)`;

// PII responses on a public token route are never cached, indexed, or leaked
// via referrer — same contract as prep-public.js / lawn-diagnostic.
const PRIVACY_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
};

function buildTokenAttachPatch(args) {
  const { wizardHeardAbout } = args;
  const patch = {
    first_name: args.firstName,
    last_name: args.lastName,
    email: String(args.email).toLowerCase().trim(),
    phone: args.normPhone,
    address: args.lookupAddress,
    city: args.normalizedAddress.city || inferredLeadZipCity(args.normalizedAddress.zip) || null,
    zip: args.normalizedAddress.zip || null,
    ...heardAboutFillIfEmpty(db, wizardHeardAbout),
    status: db.raw("CASE WHEN status = 'unresponsive' THEN 'new' ELSE status END"),
    extracted_data: db.raw(CALL_ATTACH_EXTRACTED_SQL, [JSON.stringify(args.startedStage)]),
    updated_at: new Date(),
  };
  if (args.serviceInterest) {
    patch.service_interest = db.raw('CASE WHEN service_key IS NULL THEN ? ELSE service_interest END', [args.serviceInterest]);
  }
  if (args.declaredUrgency) patch.urgency = args.declaredUrgency;
  if (args.anonId) patch.anon_id = args.anonId;
  return patch;
}

// Public-route write authority: ONLY a valid signed lead-prefill or quiz-attach
// token may update an existing lead row. Missing, expired, or refused tokens
// always fall through to inserting a fresh quote_wizard lead.
async function attachByPrefillOrQuizToken(args) {
  const prefillLeadId = firstNonEmpty(args.body.prefill_lead_id, args.body.prefillLeadId);
  const prefillToken = firstNonEmpty(args.body.prefill_token, args.body.prefillToken);
  const tokenPair = Boolean(prefillLeadId && prefillToken && UUID_RE.test(prefillLeadId));
  const voicemailAttach = tokenPair && verifyLeadPrefillToken(prefillLeadId, prefillToken);
  const quizAttach = tokenPair && !voicemailAttach && verifyLeadAttachToken(prefillLeadId, prefillToken);
  if (!voicemailAttach && !quizAttach) return null;
  try {
    const updated = await db('leads')
      .where({ id: prefillLeadId })
      .modify((attachable) => {
        if (quizAttach) applyQuizHandoffLeadPredicate(attachable);
        else attachable.whereNotIn('status', ['won', 'lost', 'disqualified', 'duplicate', 'handled']).whereNull('converted_at');
      })
      .update(buildTokenAttachPatch(args));
    if (!updated) return null;
    logger.info(`[public-property-lookup] wizard attached to existing lead ${prefillLeadId} via ${quizAttach ? 'quiz hand-off' : 'prefill'} token`);
    return { id: prefillLeadId };
  } catch (attachErr) {
    const errCode = attachErr?.code || attachErr?.name || 'error';
    logger.warn(`[public-property-lookup] prefill attach failed — falling back to new lead (${errCode})`);
    return null;
  }
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  return null;
}

// A keyed Static Maps URL becomes an absolute, short-lived, signed proxy URL
// (or null when it cannot be signed — the form then simply shows no image).
// Lifetime is the 24 h cap, not the 2 h default: the marketing quote form
// cannot re-request the lookup, so a form left open on the confirm step must
// not blank its satellite image. Tradeoff: a leaked lookup URL replays for up
// to a day (rate-limited, and it only ever shows that one already-shown map).
const LOOKUP_IMAGE_TTL_SECONDS = 24 * 60 * 60;
function publicSatelliteImageUrl(raw) {
  if (!raw) return null;
  return signedMapImagePathFromStaticUrl(raw, { absolute: true, ttlSeconds: LOOKUP_IMAGE_TTL_SECONDS });
}

function publicSatellitePayload(satellite) {
  if (!satellite) return null;
  return {
    closeUrl: publicSatelliteImageUrl(satellite.closeUrl),
    microCloseUrl: publicSatelliteImageUrl(satellite.microCloseUrl),
    wideUrl: publicSatelliteImageUrl(satellite.wideUrl),
    inServiceArea: satellite.inServiceArea,
  };
}

function publicPropertySummary(record) {
  if (!record) return null;
  return {
    propertyType: record.propertyType,
    squareFootage: record.squareFootage,
    lotSize: record.lotSize,
    yearBuilt: record.yearBuilt,
  };
}

function publicLookupMeta(meta) {
  if (!meta || typeof meta !== 'object') return meta;
  // Credential configuration and attempted-provider health are staff-only.
  // Strip at the public boundary for both fresh and cached lookup results.
  const { providerStatus: _providerStatus, attemptId: _attemptId, ...rest } = meta;
  return rest;
}

function publicLookupErrors(errors) {
  // Only the service-area verdict is public. Provider failures can reveal
  // credential configuration or upstream diagnostics; staff keeps those.
  const outsideServiceArea = Array.isArray(errors) && errors.some((error) => (
    error?.source === 'geo' && error.message === 'Outside SWFL service area'
  ));
  return outsideServiceArea ? [{ source: 'geo', message: 'Outside SWFL service area' }] : [];
}

// Public copy of the enriched profile. The admin lookup's plat-median
// estimate (subdivisionMedian: plat name, county, neighbor sample and
// range for an unassessed vacant parcel) is staff-only context — this
// unauthenticated route's contract returns facts for the requested parcel,
// so the block is dropped from both the response and the lead snapshot.
function publicEnrichedProfile(enriched) {
  if (!enriched || typeof enriched !== 'object') return enriched ?? null;
  // addressVerdict is a server-owned trust marker (the lead's verdict is
  // derived from it server-side) — never part of the public payload
  // (codex #4667 r11 P0). suiteSize/suiteBuildingTotalSqFt are defensive:
  // this route never opts into commercialSuiteSizing (performPropertyLookup
  // opt-in, primary review of PR #4840), so buildEnrichedProfile never sets
  // them here today — stripped anyway so a future caller of this function
  // can never leak them by accident.
  // permitBuildingFacts (the home's own building permit: number, plan
  // figures; address-match R2-B, GATE_LOOKUP_PERMIT_FACTS) is staff/engine
  // only, exactly like subdivisionMedian: stripped from the response and the
  // lead snapshot, and a story count the permit filled (storiesSource
  // 'permit') goes back to the default so no permit-derived figure reaches
  // the public payload.
  // countyRoofRaw / roofStyleHint / roofTileStyle (the county's own roof
  // words and the barrel-vs-flat tile reads, owner 2026-11-19) are staff
  // evidence for a later price: stripped like permitBuildingFacts.
  // constructionTrusted / foundationTrusted (the lookup's trust verdicts the WDO price reads, owner 2026-11-26) are staff-side pricing
  // evidence: never part of the public payload or the lead snapshot.
  const { subdivisionMedian, permitBuildingFacts, addressVerdict, suiteSize: _suiteSize, suiteBuildingTotalSqFt: _suiteBuildingTotalSqFt, unitScopedLookup: _unitScopedLookup, countyRoofRaw: _countyRoofRaw, roofStyleHint: _roofStyleHint, roofTileStyle: _roofTileStyle, constructionTrusted: _constructionTrusted, foundationTrusted: _foundationTrusted, pixelTurfDiag: _pixelTurfDiag, countyPhotoLawn: _countyPhotoLawn, termiteBaitWalls: _termiteBaitWalls, firstFloor: _firstFloor, ...rest } = enriched;
  const permitStories = rest.storiesSource === 'permit';
  if (permitStories) { rest.stories = 1; rest.storiesSource = 'default'; }
  if ((!subdivisionMedian && !permitBuildingFacts) || !Array.isArray(rest.fieldVerifyFlags)) return rest;
  // The homeSqFt verify flag spells the same figures out in prose (the plat
  // median, or the permit number and plan) — swap in the source-free
  // vacant-parcel copy (one shared string, never a regex).
  return {
    ...rest,
    fieldVerifyFlags: rest.fieldVerifyFlags.map((flag) => (
      flag?.field === 'homeSqFt' ? { ...flag, reason: VACANT_SQFT_FLAG_COPY } : flag
    )),
  };
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const str = String(value).trim();
    if (str) return str;
  }
  return '';
}

const SERVICE_INTEREST_LABELS = {
  pest: 'Pest Control',
  general_pest: 'Pest Control',
  pest_control: 'Pest Control',
  pest_control_lawn_care: 'Pest Control + Lawn Care',
  general_pest_lawn_care: 'Pest Control + Lawn Care',
  lawn: 'Lawn Care',
  lawn_care: 'Lawn Care',
  mosquito_control: 'Mosquito Control',
  mosquito_lawn_care: 'Mosquito Control + Lawn Care',
  termite_treatment: 'Termite Treatment',
  bed_bug_treatment: 'Bed Bug Treatment Service',
  ant_control: 'Ant Control',
  flea_tick_control: 'Flea & Tick Control',
  spider_wasp_control: 'Spider & Wasp Control',
  lawn_fertilization: 'Lawn Fertilization',
  weed_control: 'Weed Control',
  lawn_weed_control: 'Lawn Weed Control',
  lawn_insect_control: 'Lawn Insect Control',
  lawn_fungus_control: 'Lawn Fungus Control',
  lawn_pest_control: 'Lawn Pest Control',
  tree_shrub_care: 'Tree & Shrub Care',
  palm_injections: 'Palm Tree Injections',
  aeration_plugging: 'Lawn Aeration & Plugging',
  not_sure_pest: 'Pest Control Consultation',
  not_sure_lawn: 'Lawn Care Consultation',
  not_sure_both: 'Pest Control + Lawn Care Consultation',
  inspection: 'Inspection',
  commercial_service: 'Commercial Service',
  both: 'Pest Control + Lawn Care',
  mosquito: 'Mosquito Control',
  termite: 'Termite',
  rodent: 'Rodent Control',
  rodent_control: 'Rodent Control',
  tree_shrub: 'Tree & Shrub Care',
  flea: 'Flea Control',
  cockroach: 'Cockroach Control',
  bed_bug: 'Bed Bug',
  bedbug: 'Bed Bug',
  dethatching: 'Lawn Care Consultation', // not offered, like top dressing
  top_dressing: 'Lawn Care Consultation', // not offered: a lawn question for the office
  overseeding: 'Overseeding',
  other: 'Other Services',
};

const FREQUENCY_LABELS = {
  ongoing: 'Recurring',
  recurring: 'Recurring',
  'one-time': 'One-Time',
  one_time: 'One-Time',
  'not-sure': 'Consultation',
  not_sure: 'Consultation',
  consult: 'Consultation',
};

function titleizeServiceValue(value) {
  return String(value || '')
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
}

function serviceLabelFor(value) {
  const raw = firstNonEmpty(value);
  if (!raw) return '';
  const key = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (SERVICE_INTEREST_LABELS[key]) return SERVICE_INTEREST_LABELS[key];
  return /^[a-z0-9_-]+$/i.test(raw) ? titleizeServiceValue(raw) : raw;
}

function normalizeFrequencyKey(value) {
  return firstNonEmpty(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function formatServiceInterestForFrequency(serviceLabel, frequency) {
  const label = serviceLabelFor(serviceLabel);
  if (!label) return '';
  if (/\bconsultation\b/i.test(label)) return label;
  const frequencyKey = normalizeFrequencyKey(frequency);
  const frequencyLabel = FREQUENCY_LABELS[frequencyKey] ?? titleizeServiceValue(frequency);
  if (!frequencyLabel) return label;
  return label.split(/\s+\+\s+/)
    .filter(Boolean)
    .map(part => (frequencyLabel === 'Consultation' ? `${part} Consultation` : `${frequencyLabel} ${part}`))
    .join(' + ');
}

function normalizeServiceInterest(body = {}) {
  const explicit = firstNonEmpty(body.service_interest, body.serviceInterest, body.service);
  if (explicit) return serviceLabelFor(explicit);

  const interest = firstNonEmpty(body.specific_service, body.specificService, body.interest);
  const otherService = firstNonEmpty(body.otherService, body.other_service);
  if (!interest) return '';
  const serviceLabel = interest.toLowerCase() === 'other'
    ? serviceLabelFor(otherService || interest)
    : serviceLabelFor(interest);
  const frequency = firstNonEmpty(body.frequency, body.Frequency);
  return frequency ? formatServiceInterestForFrequency(serviceLabel, frequency) : serviceLabel;
}

// POST /lead-prefill {lead_id, token} — exchange a voicemail text-back link's
// HMAC token (utils/lead-prefill-token.js) for that lead's own contact fields,
// so the /estimate wizard arrives prefilled. POST with a JSON body on purpose:
// the token is a bearer credential and query strings land verbatim in
// morgan/Railway request logs (the AGENTS.md PII-in-logs rule); bodies don't.
// 404 on ANY failure — invalid, expired, or mismatched token and unknown lead
// are indistinguishable (no oracle). PREFILL authority only: this returns the
// contact data we already texted the link-holder; it is never accepted as
// identity or pricing authority on a money path.
router.post('/lead-prefill', prefillLimiter, async (req, res) => {
  res.set(PRIVACY_HEADERS);
  try {
    const leadId = String(req.body?.lead_id || '').trim();
    const token = String(req.body?.token || '').trim();
    if (!leadId || !token || !UUID_RE.test(leadId) || !verifyLeadPrefillToken(leadId, token)) {
      return res.status(404).json({ error: 'not_found' });
    }
    const lead = await db('leads')
      .where({ id: leadId })
      .first('id', 'first_name', 'last_name', 'email', 'phone', 'address', 'city', 'zip', 'service_interest');
    if (!lead) return res.status(404).json({ error: 'not_found' });
    res.json({
      lead_id: lead.id,
      first_name: lead.first_name || null,
      last_name: lead.last_name || null,
      email: lead.email || null,
      phone: lead.phone || null,
      address: lead.address || null,
      city: lead.city || null,
      zip: lead.zip || null,
      service_interest: lead.service_interest || null,
    });
  } catch (err) {
    logger.error(`[public-property-lookup] lead-prefill failed: ${err.message}`);
    res.status(404).json({ error: 'not_found' });
  }
});

router.post('/property-lookup', lookupLimiter, async (req, res) => {
  try {
    // --- Abuse guards, BEFORE the paid satellite + AI lookup ---
    // Honeypot (always on): a bot that filled the hidden field gets a benign
    // 200 with no lead + no lookup spend. Old cached pages omit it → passes.
    if (isHoneypotTripped(req.body)) {
      logger.info('[property-lookup] honeypot tripped — dropping before paid lookup');
      return res.status(200).json({ lead_id: null, enriched: null });
    }
    // Cloudflare Turnstile (gated behind GATE_LEAD_TURNSTILE). Same verify as the
    // lead webhook: fail OPEN on misconfig/CF error, block (403) only when the
    // gate is on AND the owning-widget secret gives a definitive rejection. While
    // the gate is off it verify-and-logs (shadow) but never blocks.
    const turnstileToken = req.body && (req.body.turnstile_token || req.body['cf-turnstile-response']);
    const turnstile = await verifyTurnstileToken(turnstileToken, req.ip, resolveSubmitHost(req));
    if (!turnstile.ok) {
      logger.info(`[property-lookup] turnstile ${turnstile.reason} (enforced=${turnstile.enforced}, gate=${isEnabled('leadTurnstile')})`);
      if (isEnabled('leadTurnstile') && turnstile.enforced) {
        return res.status(403).json({ error: 'Verification failed. Please try again.' });
      }
    }

    const { firstName, lastName, email, phone, address, attribution } = req.body || {};
    const normalizedAddress = normalizeLeadAddress({
      raw: address,
      line1: req.body.address_line1 || req.body.addressLine1,
      line2: req.body.address_line2 || req.body.addressLine2 || req.body.unit,
      city: req.body.city,
      state: req.body.state,
      zip: req.body.zip,
      placeId: req.body.google_place_id || req.body.googlePlaceId,
      components: req.body.address_components || req.body.addressComponents,
    });
    // Optional extra properties the visitor wants covered. Capture-only —
    // never priced here; each becomes a manual follow-up quote.
    const additionalProperties = normalizeWebAdditionalProperties(req.body, normalizedAddress.fullAddress);
    // Inline street unit and dedicated unit field disagree — ambiguous. Fail
    // closed BEFORE the lead insert/update below (same guard as
    // /public/quote/calculate) so no lead is captured on the wrong unit.
    if (normalizedAddress.unitConflict) {
      return res.status(400).json({ error: 'The street address and unit number disagree — please re-enter your address.' });
    }
    const lookupAddress = normalizedAddress.fullAddress || String(address || '').trim();
    const streetForValidation = normalizedAddress.line1 || String(address || '').trim();
    // The parcel/geocode lookup gets the STREET-ONLY composition — a unit
    // inline between street and city can degrade county-roll matching. The
    // lead-facing fields keep the unit via fullAddress.
    const parcelLookupAddress = normalizedAddress.line2
      ? formatAddress({
        line1: normalizedAddress.line1,
        city: normalizedAddress.city,
        state: normalizedAddress.state,
        zip: normalizedAddress.zip,
      })
      : lookupAddress;

    if (!firstName || !lastName) return res.status(400).json({ error: 'Name required.' });
    if (!/^\S+@\S+\.\S+$/.test(email || '')) return res.status(400).json({ error: 'Valid email required.' });
    const normPhone = normalizePhone(phone);
    if (!normPhone) return res.status(400).json({ error: 'Valid 10-digit phone required.' });
    if (
      !lookupAddress
      || !streetForValidation
      || streetForValidation.length < 5
      || !/\d/.test(streetForValidation)
      || !/[A-Za-z]/.test(streetForValidation)
    ) return res.status(400).json({ error: 'Address required.' });

    const attr = (attribution && typeof attribution === 'object') ? attribution : null;
    // leads.gclid is varchar(200) (migration 20260401000110), unlike the other click ids.
    const gclid = attr?.gclid ? String(attr.gclid).slice(0, 200) : null;
    const wbraid = attr?.wbraid ? String(attr.wbraid).slice(0, 255) : null;
    const gbraid = attr?.gbraid ? String(attr.gbraid).slice(0, 255) : null;
    const fbclid = attr?.fbclid ? String(attr.fbclid).slice(0, 255) : null;
    const fbc = attr?.fbc ? String(attr.fbc).slice(0, 255) : null;
    const fbp = attr?.fbp ? String(attr.fbp).slice(0, 255) : null;
    // Anonymous experiment unit id (waves_exp_uid) — joins this lead to any
    // A/B assignments in experiment_exposures. Stored as a first-class column
    // (like the click ids above) so later extracted_data rewrites can't drop it.
    const anonId = sanitizeAnonUnitId(attr?.anon_id);
    const sourceMeta = await resolveLeadSource(attr);
    const sourceEvidence = sourceEvidenceFromAttribution(attr);
    const serviceInterest = normalizeServiceInterest(req.body || {});
    // Declared "when do you want this handled?" (quote-form tile). Persisted
    // verbatim in extracted_data and mapped onto leads.urgency; null when the
    // form didn't ask, so nothing is guessed.
    const timeline = normalizeTimeline(req.body?.timeline);
    const declaredUrgency = urgencyForTimeline(timeline);
    // Optional self-reported "How did you hear about us?" — the intake (this
    // request) is where the wizard asks it, so a visitor who leaves before
    // /calculate still counts. Fixed allowlist; unknown values dropped.
    const wizardHeardAbout = heardAboutFromBody(req.body);

    const startedStage = {
      stage: 'property_lookup_started',
      service_interest: serviceInterest || null,
      ...(timeline ? { timeline } : {}),
      utm: attr?.utm || null,
      clickIds: { gclid, wbraid, gbraid, fbclid, fbc, fbp },
      referrer: attr?.referrer || null,
      landing_url: attr?.landing_url || null,
      ...(sourceEvidence ? { source_evidence: sourceEvidence } : {}),
      address: normalizedAddress,
      ...(additionalProperties.length ? { additional_properties: additionalProperties } : {}),
    };

    // Voicemail text-back prefill attach: when the request carries a valid
    // lead-prefill token (minted ONLY by the voicemail text-back SMS), UPDATE
    // that existing call-pipeline lead instead of minting a duplicate row.
    // Typed values win over the voicemail extraction — the user is the
    // authority on their own name/email/address — but call attribution
    // (lead_source_id / lead_type / first_contact_*) is preserved, and
    // extracted_data is MERGED (not replaced) so the voicemail provenance and
    // the text-back one-shot stamp survive the wizard stages. Terminal or
    // converted leads never re-attach — a re-entry after the lead closed is a
    // fresh lead like any other visitor.
    //
    // The quiz pages' hand-off rides the same two fields with an ATTACH token
    // (minted by the lead webhook for the lead a quiz submission just created,
    // and only when that quiz ends on the price page): the same UPDATE, so the
    // quiz lead keeps its form_submission type, its source and its quiz
    // answers, and the visitor makes one lead, not two. An attach token is
    // not a prefill token: /lead-prefill above refuses it. Its guards are
    // narrower than the voicemail path's, which reopens an unresponsive call
    // lead on purpose: the quiz lead must pass the hand-off's rule
    // (applyQuizHandoffLeadPredicate: open, not deleted, not commercial). A
    // lead the office closed, removed or flagged as a business inside the
    // token's two hours is not continued; that visitor files a fresh
    // quote_wizard lead. The price calculation keeps the same rule on its own
    // write (routes/public-quote.js).
    let lead = await attachByPrefillOrQuizToken({
      body: req.body, normPhone, firstName, lastName, email, lookupAddress, normalizedAddress,
      serviceInterest, declaredUrgency, anonId, wizardHeardAbout, startedStage,
    });
    const attachedToExistingLead = Boolean(lead);

    // Capture the lead BEFORE firing the expensive API chain. Abuse-protection
    // + marketing attribution + recovery if the user bails mid-flow.
    if (!lead) {
      [lead] = await db('leads').insert({
        first_name: firstName,
        last_name: lastName,
        email: String(email).toLowerCase().trim(),
        phone: normPhone,
        address: lookupAddress,
        city: normalizedAddress.city || inferredLeadZipCity(normalizedAddress.zip) || null,
        zip: normalizedAddress.zip || null,
        lead_type: 'quote_wizard',
        first_contact_channel: 'website_quote',
        lead_source_id: sourceMeta.leadSourceId,
        status: 'new',
        gclid,
        wbraid,
        gbraid,
        fbclid,
        fbc,
        fbp,
        anon_id: anonId,
        heard_about: wizardHeardAbout.heardAbout,
        heard_about_prompt: wizardHeardAbout.heardAboutPrompt,
        service_interest: serviceInterest || null,
        ...(declaredUrgency ? { urgency: declaredUrgency } : {}),
        extracted_data: JSON.stringify(startedStage),
      }).returning(['id']);
    }

    if (!lead?.id) {
      logger.error('[public-property-lookup] lead insert returned no id');
      return res.status(500).json({ error: 'Property lookup failed. Please call (941) 297-5749 to speak with our team.' });
    }

    // Scope decision: lookup-callers.js (public_property_lookup: customer surface, never suite sizing).
    const { lookupOptionsFor } = require('../services/property-lookup/lookup-callers');
    const result = await performPropertyLookup(parcelLookupAddress, lookupOptionsFor('public_property_lookup', { termiteBaitWalls: !normalizedAddress.line2, countyFirstFloor: !normalizedAddress.line2 }));
    const propertyRecord = publicPropertySummary(result.propertyRecord || result.rentcast);
    const enriched = publicEnrichedProfile(result.enriched);

    // A lead this run re-attached to (prefill token) may already carry a
    // county-roll flag from an earlier run: a GIS outage on THIS lookup must
    // not erase it through the merge below — only a clean roll answer, or
    // a changed address, clears it (pre-push audit P1). Token-verified own
    // row; the server-written key only.
    let priorAddressUnverified = null;
    if (attachedToExistingLead) {
      try {
        const own = await db('leads').where({ id: lead.id }).first('extracted_data');
        const snapshot = typeof own?.extracted_data === 'string' ? JSON.parse(own.extracted_data) : own?.extracted_data;
        // The attach above already merged THIS run's address into the
        // snapshot, so judge the flag on its own stamped address.
        // A STAMPED flag only: an unstamped (older) flag would pass the
        // permissive cover check while the snapshot's own address is no
        // longer the flag's — the attach above already overwrote it
        // (pre-push audit P1).
        const recovered = recoverAddressUnverified(snapshot);
        if (recovered && recovered.address_line1 && flagCoversAddress(recovered, normalizedAddress)) priorAddressUnverified = recovered;
      } catch (priorErr) {
        logger.warn(`[public-property-lookup] prior address flag re-read failed: ${priorErr.code || priorErr.name || 'error'}`);
      }
    }
    // A CACHED audit (no new evidence this run) is outranked by a staff
    // clean verdict for this premise stamped on any of the contact pair's
    // leads AFTER it was cached and after every matching flag — otherwise
    // a repeat lookup re-derives the flag staff already overruled and the
    // next /calculate blocks the booking again (pre-push audit P1). A
    // live lookup is fresh evidence and always stands.
    // Newest staff / lookup CLEAN verdict for this premise across the
    // contact pair, newer than every matching flag — read pre-lock for the
    // derivation and AGAIN under the contact-pair lock below, so a
    // confirmation that commits while this lookup runs is honoured rather
    // than merely ordered before a stale overwrite (codex r19 P1).
    const resolveStaffCleanAt = async (conn) => {
      if (!email || !normPhone) return null;
      try {
        // ONE shared read with /calculate's reconciliation (codex r44 P2).
        const { loadContactVerdicts } = require('../services/lead-address-unverified');
        const verdicts = await loadContactVerdicts(conn, { email, phone: normPhone, premise: normalizedAddress, ownLeadId: lead.id });
        resolveStaffCleanAt.lastNewestFlag = verdicts.newestFlag;
        resolveStaffCleanAt.lastNewestFlagAt = verdicts.newestFlagAt;
        return verdicts.newestCleanAt && verdicts.newestCleanAt > verdicts.newestFlagAt ? new Date(verdicts.newestCleanAt).toISOString() : null;
      } catch (cleanErr) {
        logger.warn(`[public-property-lookup] contact-pair clean verdict re-read failed: ${cleanErr.code || cleanErr.name || 'error'}`);
        return null;
      }
    };
    let staffCleanAt = (result?.meta?.cache === 'hit' && result?.enriched) ? await resolveStaffCleanAt(db) : null;
    let cachedAuditStale = cachedAuditSuperseded({
      leadCleanVerdict: !!staffCleanAt, profileFound: !!result?.enriched, cachedAt: auditEvidenceAt(result), cleanEvidenceAt: staffCleanAt,
    });
    let addressUnverified = cachedAuditStale
      ? null
      // The cached audit's own evidence time, never this request's: an old
      // negative audit revisited today must not outrank a newer clean cached
      // result (codex r37 P1) — the same option /calculate passes.
      : nextAddressUnverified({ enriched: result.enriched, profileFound: !!result?.enriched, prior: priorAddressUnverified, evidenceAt: auditEvidenceAt(result) });
    if (addressUnverified && !addressUnverified.address_line1) {
      Object.assign(addressUnverified, {
        address_line1: String(normalizedAddress.line1 || '').trim() || null,
        city: String(normalizedAddress.city || '').trim() || null,
        state: String(normalizedAddress.state || '').trim().toUpperCase().slice(0, 2) || null,
        zip: (String(normalizedAddress.zip || '').match(/\d{5}/) || [''])[0] || null,
      });
    }

    // Persist the enriched profile on the lead so a stale/abandoned row is
    // still useful for follow-up. On an attached call-pipeline lead, MERGE so
    // the voicemail provenance keys survive (same rule as the attach above).
    try {
      const completeStage = {
        stage: 'property_lookup_complete',
        enriched: enriched || null,
        propertyRecord,
        rentcast: propertyRecord,
        avm: result.avm || null,
        ai_sources: result.aiAnalysis?._sources || null,
        service_interest: serviceInterest || null,
        ...(timeline ? { timeline } : {}),
        utm: attr?.utm || null,
        clickIds: { gclid, wbraid, gbraid, fbclid, fbc, fbp },
        referrer: attr?.referrer || null,
        landing_url: attr?.landing_url || null,
        ...(sourceEvidence ? { source_evidence: sourceEvidence } : {}),
        address: normalizedAddress,
        ...(additionalProperties.length ? { additional_properties: additionalProperties } : {}),
        // County roll could not vouch for the typed house number (see
        // lead-address-unverified). Derived from the SERVER result, so an
        // abandoned row already carries the callback ask; /calculate
        // re-derives it (or recovers this one when its cache read misses).
      };
      // The attach above decided whether this run continues an existing
      // lead. This write and the verdict write below are the same request's:
      // they merge keys into extracted_data and write no column an office
      // action writes, so a lead the office closes while the lookup runs
      // ends as it would had the lookup finished first. The price
      // calculation re-checks the lead on its own write.
      await db('leads').where({ id: lead.id }).update({
        // Call-led token attaches never acquire browser evidence. A genuine
        // quote-wizard row keeps its first valid evidence, or fills it once
        // when a later stage is the first one that can prove a source.
        extracted_data: db.raw(PROPERTY_COMPLETE_EXTRACTED_SQL, [JSON.stringify(completeStage)]),
        updated_at: new Date(),
      });
    } catch (e) {
      logger.error(`[public-property-lookup] lead update failed: ${e.message}`);
    }
    // The verdict keys are published UNDER the contact-pair advisory lock
    // the booking confirm takes, never in the unlocked write above
    // (pre-push audit P1). FAIL CLOSED: a rolled-back verdict/quarantine
    // (a deadlock, the withdrawal, its critical audit row) must not answer
    // as a successful lookup while an earlier publication stays
    // acceptable at the flagged number (codex r20 P1). The visitor retries.
    try {
      await db.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['address-verdict', contactPairLockKey(email, normPhone)]);
        // Re-reconciled UNDER the lock (codex r19 P1): a clean verdict that
        // committed since the pre-lock read outranks this run's audit when
        // it is newer than the audit's own evidence time (a live audit is
        // stamped now and always stands).
        // …BOTH ways, whatever the pre-lock value (codex r21 P1): a flag
        // another request committed since (a recordless county audit is
        // never cached, so nothing else could recover it) outranks this
        // run's clean answer when it is newer than this run's evidence.
        // The reconciled clean verdict's own timestamp, kept when this
        // lookup supplies no new county evidence (codex r30 P1).
        let reconciledCleanAt = null;
        {
          const lockedCleanAt = await resolveStaffCleanAt(trx);
          reconciledCleanAt = lockedCleanAt || null;
          // Evidence time ONLY for an actual county answer: an unanswered
          // lookup (outage, no record) has no clean evidence, so an older
          // matching flag on the contact pair must still win and carry the
          // warning through the outage (codex r30 P0).
          const evidenceAt = countyRollAnswered(result?.enriched)
            ? (Date.parse(auditEvidenceAt(result) || '') || Date.parse(result?.meta?.timestamp || '') || 0)
            : 0;
          const newerFlag = resolveStaffCleanAt.lastNewestFlag;
          const newerFlagAt = resolveStaffCleanAt.lastNewestFlagAt || 0;
          // ONE shared precedence decision (codex r45 P2): cached audit
          // superseded by a newer staff verdict; a clean run adopting a
          // newer covering flag; an already-superseded run persisting the
          // newer under-lock clean timestamp; an already-flagged run
          // adopting a newer stored flag.
          const { applyLookupVerdictPrecedence } = require('../services/lead-address-unverified');
          ({ addressUnverified, staffCleanAt, cachedAuditStale } = applyLookupVerdictPrecedence({
            addressUnverified, staffCleanAt, cachedAuditStale,
            lockedCleanAt, newerFlag, newerFlagAt, evidenceAt, profileFound: !!result?.enriched, cachedAt: auditEvidenceAt(result),
          }));
        }
        // A FLAGGED verdict quarantines the visitor's earlier publications
        // for this premise right here — a visitor who abandons before
        // /calculate must not keep an acceptable link from a clean run
        // (codex r17 P1). Same transaction and lock as the verdict.
        if (addressUnverified) {
          const { withdrawFlaggedPublications } = require('../services/website-quote-withdrawal');
          await withdrawFlaggedPublications(trx, {
            leadId: lead.id, contactEmail: email, contactPhone: normPhone, fullAddress: normalizedAddress.fullAddress || lookupAddress, flag: addressUnverified,
          });
        } else if (cachedAuditStale || countyRollAnswered(result?.enriched)) {
          // The CLEAN counterpart (codex r27 P1): a clean county answer (or
          // a staff verdict that superseded the cached audit) lifts the
          // block on this pair's legacy rows at the same premise, under the
          // same lock — the withdrawal service's own inverse.
          const { liftLegacyBlocksForCleanVerdict } = require('../services/website-quote-withdrawal');
          const lifted = await liftLegacyBlocksForCleanVerdict(trx, {
            contactEmail: email, contactPhone: normPhone, fullAddress: normalizedAddress.fullAddress || lookupAddress,
          });
          if (lifted) logger.info(`[public-property-lookup] clean verdict lifted the address block on ${lifted} legacy estimate(s)`);
        }
        await trx('leads').where({ id: lead.id }).update({
          extracted_data: trx.raw("COALESCE(extracted_data, '{}'::jsonb) || ?::jsonb", [JSON.stringify({
            address_unverified: addressUnverified,
            // Server-owned verdict for this address (clean / flagged /
            // unanswered) — a clean one supersedes older warnings downstream.
            address_verdict: (() => {
              if (!cachedAuditStale) {
                const verdict = buildAddressVerdict({ flag: addressUnverified, enriched: result.enriched, profileFound: !!result?.enriched, address: normalizedAddress });
                // A clean answer served from the cache is evidence from the
                // audit's own time, never this request's: a revisit of an
                // older spelling must not out-date a newer flag on an
                // equivalent premise (codex #4667 r16 P1).
                // …and a LIVE clean audit keeps its own auditedAt too (pre-push
                // audit P1 after r45): with overlapping lookups a clean audit
                // obtained BEFORE a rejection could otherwise persist later
                // with the write's timestamp and falsely supersede it.
                // A live county_record match carries no audit stamp — its
                // profile timestamp is the evidence time, the same fallback
                // the locked reconciliation uses (pre-push audit P1 after r45).
                const evidenceAt = auditEvidenceAt(result) || result?.meta?.timestamp || null;
                // …and never OLDER than a clean verdict the reconciliation
                // accepted under the lock (a staff confirmation newer than
                // this delayed live audit): the newest accepted clean
                // timestamp is persisted (pre-push audit P1 after r48).
                const newestCleanAt = [evidenceAt, reconciledCleanAt].filter(Boolean)
                  .sort((a, b) => (Date.parse(b) || 0) - (Date.parse(a) || 0))[0] || null;
                if (verdict.status === 'clean' && newestCleanAt) verdict.at = newestCleanAt;
                // An UNANSWERED lookup (a county outage) that reattached to a
                // lead the reconciliation found clean for this premise must
                // not overwrite that clean verdict with 'unanswered' — an
                // older flagged sibling lead would win the next /calculate
                // and re-block the confirmed address. The reconciled verdict
                // stands, at its original timestamp (codex r30 P1).
                if (verdict.status === 'unanswered' && !addressUnverified && reconciledCleanAt) {
                  return { ...buildAddressVerdict({ flag: null, enriched: { addressVerdict: 'audited' }, profileFound: true, address: normalizedAddress }), at: reconciledCleanAt };
                }
                return verdict;
              }
              // The staff verdict is the evidence, at ITS timestamp.
              return { ...buildAddressVerdict({ flag: null, enriched: { addressVerdict: 'audited' }, profileFound: true, address: normalizedAddress }), at: staffCleanAt };
            })(),
          })]),
          updated_at: new Date(),
        });
      });
    } catch (verdictErr) {
      logger.error(`[public-property-lookup] address verdict publication failed — refusing the lookup: ${verdictErr.code || verdictErr.name || 'error'}`);
      // The captured lead already committed WITHOUT its flag (the stage
      // write above): a visitor who abandons after this 503 would leave a
      // pipeline row with no callback warning and no send guards. Fail
      // CLOSED: mark the derived flag on the lead outside the rolled-back
      // transaction, best-effort (codex r37 P1).
      // …in its OWN transaction under the same contact-pair lock, with
      // precedence rechecked (codex r49 P1): a booking confirmation holding
      // that lock reads the lead's verdict and inserts its appointment as
      // one unit, so the fallback lands before or after it, never between;
      // and a clean verdict newer than this flag (a staff confirmation) is
      // not overwritten.
      // …NEVER when the rollback WAS a live delivery claim (codex r51 P1):
      // the sender's estimate-only claim check would pass while this flag
      // lands on the lead, and /booking/confirm would then refuse the link
      // it just delivered. The 503 sends the visitor back through the
      // lookup once the claim lapses (its TTL is minutes).
      if (addressUnverified && lead?.id && verdictErr?.code !== 'DELIVERY_CLAIM_LIVE') {
        await db.transaction(async (ftrx) => {
          await ftrx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['address-verdict', contactPairLockKey(email, normPhone)]);
          const { loadContactVerdicts } = require('../services/lead-address-unverified');
          const verdicts = (email && normPhone)
            ? await loadContactVerdicts(ftrx, { email, phone: normPhone, premise: normalizedAddress, ownLeadId: lead.id })
            : { newestCleanAt: 0 };
          if (verdicts.newestCleanAt > (Date.parse(addressUnverified.flagged_at || '') || 0)) return;
          await ftrx('leads').where({ id: lead.id }).update({
            extracted_data: ftrx.raw("COALESCE(extracted_data, '{}'::jsonb) || ?::jsonb", [JSON.stringify({
              address_unverified: addressUnverified,
              address_verdict: buildAddressVerdict({ flag: addressUnverified, enriched: result?.enriched, profileFound: !!result?.enriched, address: normalizedAddress }),
            })]),
            updated_at: new Date(),
          });
        }).catch((markErr) => logger.error(`[public-property-lookup] fail-closed lead mark failed: ${markErr.code || markErr.name || 'error'}`));
      }
      return res.status(503).json({ error: 'We could not finish checking this address. Please try again in a moment.' });
    }

    // Scrub the SOURCE payload first, THEN attach the signed URLs: a signed
    // token's signature can (rarely) contain a run that looks like a bare Google
    // key, and the scrub must never truncate it.
    const publicBody = scrubMapsKeysDeep({
      lead_id: lead.id,
      enriched,
      propertyRecord,
      rentcast: propertyRecord,
      // The lookup builds keyed Static Maps URLs (the server key, which also
      // serves Geocoding/Routes and so cannot be referrer-restricted). An
      // anonymous caller only ever gets short-lived signed proxy URLs
      // (absolute: the marketing site renders them cross-origin); the
      // response is also scrubbed of any Maps key as a last line.
      aiAnalysis: result.aiAnalysis ? {
        sources: result.aiAnalysis._sources,
        confidence: result.aiAnalysis._claudeConfidence || result.aiAnalysis.confidenceScore,
      } : null,
      errors: publicLookupErrors(result.errors),
      meta: publicLookupMeta(result.meta),
    });
    publicBody.satellite = publicSatellitePayload(result.satellite);
    res.json(publicBody);
  } catch (err) {
    logger.error(`[public-property-lookup] failed: ${err.message}`, { stack: err.stack });
    res.status(500).json({ error: 'Property lookup failed. Please call (941) 297-5749 to speak with our team.' });
  }
});

module.exports = router;
module.exports._test = {
  publicSatelliteImageUrl,
  publicSatellitePayload,
  publicLookupErrors,
  publicLookupMeta,
  publicEnrichedProfile,
  normalizeServiceInterest,
  formatServiceInterestForFrequency,
  CALL_ATTACH_EXTRACTED_SQL,
  PROPERTY_COMPLETE_EXTRACTED_SQL,
  attachByPrefillOrQuizToken,
};
