const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const db = require('../models/db');
const { OPEN_LEAD_STATUSES, exceptClosedWebFormLead } = require('../services/lead-statuses');
const { followDuplicateLink } = require('../services/lead-estimate-link');
const { whereLiveCourtship } = require('../services/lead-courtship');
const { heardAboutFromBody, heardAboutFillIfEmpty } = require('../services/heard-about');
const { stampLeadFunnelRow, bridgeLeadFunnelStage, LEAD_STATUS_TO_FUNNEL_STAGE } = require('../services/lead-funnel-bridge');
// A wizard re-run of the same inquiry inside this window lands as a
// 'duplicate' of the prior open lead instead of a second 'new' one.
const WIZARD_LEAD_REUSE_DAYS = 30;

const { firstSourceEvidenceObjectSql, sourceEvidenceFromAttribution } = require('../services/lead-source-evidence');
const QUOTE_FIRST_SOURCE_EVIDENCE_SQL = firstSourceEvidenceObjectSql({ incomingDataSql: 'source_stage.incoming' });
const QUOTE_CARRIED_KEYS_SQL = "jsonb_strip_nulls(jsonb_build_object('additional_properties', COALESCE(extracted_data, '{}'::jsonb)->'additional_properties', 'timeline', COALESCE(extracted_data, '{}'::jsonb)->'timeline', 'duplicate_of_lead_id', COALESCE(extracted_data, '{}'::jsonb)->'duplicate_of_lead_id', 'won_estimate_id', COALESCE(extracted_data, '{}'::jsonb)->'won_estimate_id', 'address_unverified', COALESCE(extracted_data, '{}'::jsonb)->'address_unverified', 'address_verdict', COALESCE(extracted_data, '{}'::jsonb)->'address_verdict'))";
const QUOTE_SNAPSHOT_CARRIED_KEYS_SQL = "jsonb_strip_nulls(jsonb_build_object('additional_properties', COALESCE(extracted_data, '{}'::jsonb)->'additional_properties', 'timeline', COALESCE(extracted_data, '{}'::jsonb)->'timeline', 'won_estimate_id', COALESCE(extracted_data, '{}'::jsonb)->'won_estimate_id', 'address_unverified', COALESCE(extracted_data, '{}'::jsonb)->'address_unverified', 'address_verdict', COALESCE(extracted_data, '{}'::jsonb)->'address_verdict'))";
const QUOTE_UPDATE_EXTRACTED_SQL = `(SELECT CASE
  WHEN lead_type = 'quote_wizard'
    THEN ${QUOTE_CARRIED_KEYS_SQL} || (source_stage.incoming - 'source_evidence') || ${QUOTE_FIRST_SOURCE_EVIDENCE_SQL}
  ELSE COALESCE(extracted_data, '{}'::jsonb) || (source_stage.incoming - 'source_evidence')
END FROM (SELECT ?::jsonb AS incoming) AS source_stage)`;
const QUOTE_SNAPSHOT_EXTRACTED_SQL = `(SELECT ${QUOTE_SNAPSHOT_CARRIED_KEYS_SQL}
  || (source_stage.incoming - 'source_evidence') || ${QUOTE_FIRST_SOURCE_EVIDENCE_SQL}
  FROM (SELECT ?::jsonb AS incoming) AS source_stage)`;

// The most recent OPEN quote_wizard lead (inside the reuse window) whose
// email, phone AND quoted address all equal what this run typed — i.e. the
// same inquiry (same catalog service) submitted again — or null. Used ONLY to label the new row
// (status 'duplicate' + duplicate_of_lead_id); it never selects a row to
// update. /calculate is public, and a typed email is not ownership evidence
// (the token path proves ownership with an unguessable leadId + email), so
// an existing person's lead must never be mutated from here. A different
// address is a different inquiry (a second property), never a duplicate.
// extracted_data.duplicate_of_lead_id off a lead row (jsonb arrives parsed;
// legacy rows may carry a string), or null.
function parseExtracted(extractedData) {
  let data = extractedData;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
  return data || null;
}
function duplicateOfFromExtracted(extractedData) {
  return parseExtracted(extractedData)?.duplicate_of_lead_id || null;
}

// Free-text values are cut to the leads column they land in before any write:
// a 300-character first name overflowed leads.first_name (varchar 255) and the
// whole quote answered 500 (2026-11-05 new-customer walk). Sizes come from the
// leads migrations (initial table: plain strings = 255; service_key 80).
const LEAD_TEXT_LIMITS = {
  first_name: 255,
  last_name: 255,
  email: 255,
  phone: 255,
  address: 255,
  city: 255,
  zip: 255,
  service_interest: 255,
  service_key: 80,
};
// Cut by whole characters (code points), as Postgres counts varchar length, so
// an emoji at the cut never leaves half a surrogate pair behind. The one place
// this slice lives: the lead clamp, the name cut and the estimate name use it.
function cutChars(value, max) {
  if (typeof value !== 'string' || value.length <= max) return value;
  return Array.from(value).slice(0, max).join('');
}
function clampLeadText(fields) {
  const out = { ...fields };
  for (const [key, max] of Object.entries(LEAD_TEXT_LIMITS)) out[key] = cutChars(out[key], max);
  return out;
}
// The narrowest name columns on the /calculate path: customers.first_name and
// last_name, and customer_accounts.first_name and last_name, are varchar(50).
// estimates.customer_name ("first last") is varchar(100).
const CONTACT_NAME_MAX = 50;
const ESTIMATE_CUSTOMER_NAME_MAX = 100;

// Decide how `/calculate` may handle a lead's newest quote_wizard draft under lock:
//  - 'staff_archived': archived without any consuming booking → stays untouched, no handoff;
//  - 'consumed_keep_immutable': already booked into a non-cancelled visit or recorded in
//    commission_sales → leave the consumed draft archived so each self-booked quote keeps its
//    own immutable source_estimate_id / commission_sales lineage, and mint a fresh draft instead;
//  - 'refreshable': live draft (or archived only by a cancelled booking with no sale) → refresh in place.
async function wizardDraftConsumedState(trx, estimateId, archivedAt) {
  const consumedBy = await trx('scheduled_services')
    .where({ source_estimate_id: estimateId })
    .select('id', 'status');
  const hasAnyBooking = consumedBy.length > 0;
  const hasLiveBooking = consumedBy.some((row) => row.status !== 'cancelled');
  const hasCommissionSale = hasLiveBooking
    || Boolean(await trx('commission_sales').where({ estimate_id: estimateId }).first('id'));
  if (archivedAt && !hasAnyBooking) return 'staff_archived';
  if (hasLiveBooking || hasCommissionSale) return 'consumed_keep_immutable';
  return 'refreshable';
}

// Create (or reuse if a concurrent request just created one under the same lead lock) a fresh
// quote_wizard draft after the prior draft was consumed by a self-booking.
async function insertFreshWizardDraft(trx, {
  leadId, priorEstimateId, estFields, estimateDataObj, carried, carriedAddressFlag, clearedUnderLock,
}) {
  const nextData = carried
    ? { ...estimateDataObj, addressUnverified: true, addressUnverifiedFlag: carriedAddressFlag, addressUnverifiedClearedBy: null }
    : clearedUnderLock
      ? { ...estimateDataObj, addressUnverified: false, addressUnverifiedFlag: null }
      : estimateDataObj;
  const newerOpen = await trx('estimates')
    .where({ source: 'quote_wizard', status: 'draft' })
    .whereNull('archived_at')
    .whereNot({ id: priorEstimateId })
    .whereRaw("estimate_data->>'lead_id' = ?", [leadId])
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .forUpdate()
    .first('id', 'address');
  if (newerOpen) {
    const { DELIVERY_CLAIM_NOT_LIVE_SQL: CLAIM_NOT_LIVE } = require('../utils/estimate-claim-sql');
    const addrChanged = String(newerOpen.address || '').trim().toLowerCase()
      !== String(estFields.address || '').trim().toLowerCase();
    const updated = await trx('estimates').where({ id: newerOpen.id }).whereRaw(CLAIM_NOT_LIVE).update({
      ...estFields,
      estimate_data: nextData,
      ...(addrChanged ? { property_id: null } : {}),
      updated_at: new Date(),
    });
    return updated === 1 ? { id: newerOpen.id, claimBlocked: false } : { id: null, claimBlocked: true };
  }
  const [inserted] = await trx('estimates').insert({
    ...estFields,
    estimate_data: nextData,
    status: 'draft',
    source: 'quote_wizard',
  }).returning('id');
  return { id: inserted?.id || inserted || null, claimBlocked: false };
}

// `excludeLeadId` is the caller's OWN row (the token path re-checks a row the
// property-lookup stage already minted) — a row is never its own prior.
// `onlyLeadId` re-validates ONE already-chosen target against the exact same
// predicate (open lead, live courtship, identity) after the label lands.
async function findPriorOpenWizardLeadId(dbh, { email, phone, address, serviceKey, serviceInterest = null, excludeLeadId = null, beforeCreatedAt = null, onlyLeadId = null } = {}, now = Date.now()) {
  const emailLc = String(email || '').trim().toLowerCase();
  const phoneDigits = String(phone || '').replace(/\D/g, '').slice(-10);
  const addressLc = String(address || '').trim().toLowerCase().replace(/\s+/g, ' ');
  // The quoted service is part of the identity (codex #3834 r1 P1): pest
  // today and lawn next week at the same property are two opportunities. A
  // catalog key names it; the documented direct `services` shape carries no
  // key (docs/public-route-contracts.md), so its identity is the normalized
  // service mix — the label buildPublicQuoteServiceInterest derives from it
  // in a fixed order (codex #3834 r16 P2). Neither → never a duplicate.
  const serviceLabel = serviceKey ? null : String(serviceInterest || '').trim();
  if (!emailLc || phoneDigits.length !== 10 || !addressLc || (!serviceKey && !serviceLabel)) return null;
  const prior = await dbh('leads')
    .where(serviceKey ? { lead_type: 'quote_wizard', service_key: serviceKey } : { lead_type: 'quote_wizard', service_key: null, service_interest: serviceLabel })
    .whereNull('deleted_at')
    .whereRaw('LOWER(email) = ?', [emailLc])
    .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ?", [`%${phoneDigits}`])
    .whereRaw("LOWER(regexp_replace(COALESCE(address, ''), '\\s+', ' ', 'g')) = ?", [addressLc])
    .whereIn('status', OPEN_LEAD_STATUSES)
    // A prior run that added properties is a WIDER inquiry the pipeline keeps
    // open for its manual follow-ups (r10 P1) — never a duplicate target for
    // a single-property rerun, whose accepted draft would otherwise close
    // that wider work as won (codex #3834 r20 P1). The caller only looks up
    // when THIS run has none, so the identity is "no extra properties" on
    // both sides.
    .whereRaw("COALESCE(jsonb_array_length(COALESCE(extracted_data, '{}'::jsonb)->'additional_properties'), 0) = 0")
    // A lead whose FK-linked estimate already closed (expired / declined /
    // archived) is not a live courtship (codex #3834 r4 P1): a draft stamped
    // at it would be skipped at send behind the stale FK and mis-stamped at
    // accept. That rerun is a fresh inquiry and files as a normal new lead.
    // A lead still holding an OPEN estimate stays a duplicate target — the
    // same-phone estimate guard withholds the rerun's draft in that case.
    // The LATEST mirrored draft (estimate_data.lead_id) closing ends the
    // courtship the same way (codex #3834 r24 P1, r26 P1). One predicate,
    // shared with the nightly lead repeat sweep: services/lead-courtship.js.
    .modify(whereLiveCourtship)
    .where('created_at', '>', new Date(now - WIZARD_LEAD_REUSE_DAYS * 24 * 60 * 60 * 1000))
    // The token path only looks BACK: two lookup-minted rows for the same
    // inquiry reaching /calculate together must not each pick the other and
    // both close as 'duplicate' (codex #3834 r8 P1) — the newer row is the
    // duplicate, the older stays the open original.
    .modify((qb) => {
      if (excludeLeadId) qb.whereNot('id', excludeLeadId);
      if (beforeCreatedAt) qb.where('created_at', '<', beforeCreatedAt);
      if (onlyLeadId) qb.where('id', onlyLeadId);
    })
    .orderBy('created_at', 'desc')
    .first('id');
  return prior ? prior.id : null;
}
const { COCKROACH_PACKAGE_VISITS, publicSelectableService, quoteServicesForKey, mergeKeyedRequestOptions, LAWN_TRACKS } = require('../services/public-services-menu');
const logger = require('../services/logger');
const { generateEstimate, normalizeRoachType, constants: pricingConstants } = require('../services/pricing-engine');
const { commercialLowConfidenceRequiresSiteQuote } = require('../services/estimate-delivery-options');
const TwilioService = require('../services/twilio');
const { shortenOrPassthrough } = require('../services/short-url');
const { subscribeOrResubscribe, hasLiveConfirmation } = require('../services/newsletter-subscribers');
const { sendConfirmationEmail } = require('../services/newsletter-confirm');
const AutomationRunner = require('../services/automation-runner');
const { resolveLeadSource } = require('../services/lead-source-resolver');
const { attributionForSourceType, backfillCallLeadAttribution } = require('../services/ads/call-attribution');
const { sanitizeAnonUnitId } = require('../services/experimentation/growthbook');
const { etDateString } = require('../utils/datetime-et');
const { WAVEGUARD_SETUP_FEE, recurringMixHasMembershipFeeService } = require('../services/estimate-converter');
const { inferServiceLine, inferSpecificService, inferServiceBucket } = require('../utils/service-line-infer');
const smsTemplatesRouter = require('./admin-sms-templates');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const EmailTemplateLibrary = require('../services/email-template-library');
const sendgrid = require('../services/sendgrid-mail');
const { normalizeLeadAddress, splitStreetLineUnit, formatAddress } = require('../utils/address-normalizer');
const { lookupDimensionIsTrustworthy } = require('../services/lookup-confidence');
const { normalizeWebAdditionalProperties } = require('../utils/intake-normalize');
const { zipToCity } = require('../utils/zip-to-city');
const { normalizeWebsiteQuoteContact, applyContactNormalization, normalizeContactName } = require('../utils/intake-normalize');
const { isHoneypotTripped } = require('../utils/lead-abuse');
const {
  blockIfAutomatedEstimateDuplicate,
  onlyUntouchedWebFormShellsOpen,
  withAutomatedEstimatePhoneLock,
} = require('../services/estimate-automation-duplicates');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const { isSellableTreeShrubTier } = require('../services/pricing-engine/retired-sale-catalog');
const { PLUGGING_AREA_REQUIRED_REASON, MOSQUITO_LOT_AT_RECORD_CAP_TEXT } = require('../services/pricing-engine/service-pricing');
// customQuoteReason the engine stamps on every top dressing line (estimate-engine.js).
const TOP_DRESSING_QUOTE_ONLY_REASON = 'top_dressing_quote_only';
const PALM_ASSESSMENT_REQUIRED_REASON = 'palm_injection_assessment_required';
// Reasons the office prices by hand: a keyed quote-on-request product and top
// dressing (quote-only since 2026-10-29, owner). Both reuse the existing
// quote_on_request customer message and office notice; no new copy.
function isPricedByTeamReason(reason) {
  return reason === 'quote_on_request' || reason === TOP_DRESSING_QUOTE_ONLY_REASON || reason === PALM_ASSESSMENT_REQUIRED_REASON;
}
const {
  isCommercialProperty,
  normalizePropertyType,
} = require('../services/pricing-engine/commercial-helpers');

const PORTAL_BASE_URL = 'https://portal.wavespestcontrol.com';

// Resolve a TRUSTED lot size for the public quote, or null when none is known.
// The posted lotSqFt is NOT trustworthy on its own: the wizard seeds a synthetic
// 8,000 default when the lookup returns no parcel, and the customer may submit it
// unedited. So trust the lot only when (a) the property lookup actually measured
// the parcel (enriched.lotSqFt), or (b) the customer hand-confirmed/edited it on
// the confirm step (lotSizeConfirmed). Drives lotSizeMeasured, which keeps
// commercial mosquito from auto-pricing off a fabricated treatable area. Mirrors
// the realFootprintSqFt / buildingSizeMeasured pattern.
function resolveRealLotSqFt({ enrichedLotSqFt, lotSqFt, lotSizeConfirmed } = {}) {
  // A customer-confirmed (hand-entered/edited) lot wins over the lookup — they may
  // have corrected a stale parcel value (mirrors realFootprintSqFt + buildingSizeConfirmed).
  if (lotSizeConfirmed === true && Number(lotSqFt) > 0) return Number(lotSqFt);
  if (Number(enrichedLotSqFt) > 0) return Number(enrichedLotSqFt);
  return null;
}

// The building footprint the Tree & Shrub open-parcel bed basis may use on
// the public quote: read from the SERVER-SIDE lookup row only (Codex #6398
// security r11). The body's homeSqFt is unauthenticated and the half-lot
// coverage heuristic alone does not catch an inflated footprint on a large
// lot, so the basis never reads it; with no server-measured building the
// line is marked untrusted and the pricer parks it for review.
// The lookup's own `footprint` (buildEnrichedProfile) is read first; its
// `footprintUnknown` suppression (an aggregate parcel whose story count is
// unknown keeps the summed homeSqFt but no footprint) yields NO trusted
// footprint rather than a reconstruction from that sum (Codex r13 P1).
// Every lookup footprint is living area ÷ stories, so the story count must
// itself be trusted: 'default' means nobody knew and the lookup fell back to
// 1, which would pass a whole multi-story home off as its footprint (Codex
// security r13). The body's story count is never consulted.
// 'ai' covers both a public-record search hit and the Claude stories
// fallback; the latter stamps `_storiesEvidence` on the property record and
// only a direct, attributable, non-low-confidence answer counts
// (draft-builder#storiesSourceForPricing, the same grader the estimator and
// customer pricing apply) — an inferred one-story answer on a three-story
// home would otherwise pass the whole living area off as its footprint
// (Codex #6398 security r24).
const TRUSTED_STORIES_SOURCES = new Set(['ai', 'permit', 'verified', 'manual']);
// The lookup's own verify flags outrank the provenance label: a HIGH
// fieldVerifyFlags entry on squareFootage or stories (conflicting evidence)
// — or the global address flag — means "verify before pricing", and a
// footprint derived from either is not trusted (Codex #6398 r24 P1).
// The three story-count tests above as one answer: does the SERVER-SIDE lookup vouch for its own story count?
// A record-search 'ai' count with no fallback evidence passes here, as the Tree & Shrub footprint has always read it. The pest
// check above the 5,500 sq ft table also asks that such a count names its evidence on the record (storyCountHasEvidence).
function lookupStoriesAreTrusted(trustedTurf = {}, propertyRecord = null) {
  const t = trustedTurf && typeof trustedTurf === 'object' ? trustedTurf : {};
  if (!TRUSTED_STORIES_SOURCES.has(t.storiesSource) || !lookupDimensionIsTrustworthy(t, 'stories')) return false;
  if (t.storiesSource !== 'ai') return true;
  const { storiesSourceForPricing } = require('../services/estimator-engine/draft-builder');
  return storiesSourceForPricing({ stories: t.stories, storiesEvidence: propertyRecord?._storiesEvidence || null }) === 'lookup';
}
function trustedTreeShrubFootprintSqFt(trustedTurf = {}, propertyRecord = null) {
  const t = trustedTurf && typeof trustedTurf === 'object' ? trustedTurf : {};
  if (t.footprintUnknown === true) return null;
  if (!lookupDimensionIsTrustworthy(t, 'homeSqFt') || !lookupStoriesAreTrusted(t, propertyRecord)) return null;
  const stories = Math.max(1, Math.min(3, Number(t.stories) || 1));
  const perStory = (v) => Math.max(1, Math.round(Number(v) / stories));
  if (Number(t.footprint) > 0) return Number(t.footprint);
  if (Number(t.footprintSqFt) > 0) return Number(t.footprintSqFt);
  if (Number(t.buildingSqFt) > 0) return Number(t.buildingSqFt);
  if (Number(t.homeSqFt) > 0) return perStory(t.homeSqFt);
  if (Number(t.livingAreaSqFt) > 0) return perStory(t.livingAreaSqFt);
  return null;
}

// The whole-home living area of a RESIDENTIAL property from the SERVER-SIDE lookup row only (never the body, never the client's
// enriched profile): the lookup's living area, else the trusted footprint x the trusted story count. Null when no trusted building exists. The flea package
// sizes on total living area (owner ruling 2026-11-26); when the customer gave no home size the route would otherwise price
// it from the synthetic 2,000 default.
function trustedFleaHomeSqFt(trustedTurf = {}, propertyRecord = null) {
  // A multi-unit parcel's lookup area can be the summed area of every unit (a known story count does not set footprintUnknown):
  // never one home's size.
  const attestedUnits = Math.max(Number(trustedTurf?.unitCount) || 0, Number(trustedTurf?.parcel?.residentialUnits) || 0,
    Number(propertyRecord?.residentialUnits) || 0, Number(propertyRecord?.parcel?.residentialUnits) || 0);
  if (attestedUnits > 1) return null;
  // The lookup's own living area is the whole home, trusted on its own guards (its verify flags and the aggregate marker), never
  // on the story count: an unknown story count does not make a reliable living area unreliable.
  const t = trustedTurf && typeof trustedTurf === 'object' ? trustedTurf : {};
  if (t.footprintUnknown !== true && lookupDimensionIsTrustworthy(t, 'homeSqFt')) {
    const livingArea = Number(t.homeSqFt) > 0 ? Number(t.homeSqFt) : Number(t.livingAreaSqFt);
    if (livingArea > 0) return Math.round(livingArea);
  }
  // A ground-floor footprint is scaled by stories only with a TRUSTED story count (trustedTreeShrubFootprintSqFt).
  const footprint = trustedTreeShrubFootprintSqFt(t, propertyRecord);
  if (footprint == null) return null;
  const stories = Math.max(1, Math.min(3, Number(t.stories) || 1));
  return Math.round(footprint * stories);
}

// Pool and pool-cage features for the website quote. GATE_CAGE_TWO_SIZES (owner
// 2026-11-19, "hold"): a cage that today's four sizes call Large or Oversized keeps
// its manual-quote hold. One invariant: the cage size and the hold come from the best
// evidence under THIS request's gate state (the gate is read lazily, per request; a
// whole-module mock without the reader reads as off). The size policy is
// property-lookup/cage-sizes.js. `trusted` is the server's own cache-only re-read when
// it decided the cage (YES or NO); it beats the client's profile, which only an API
// caller can hand-build (the website forms echo the lookup unchanged).
//  - Gate on: price the two-size answer; hold the four-size answer's Large and
//    Oversized. A client with no decided poolCage (omitted, POSSIBLE, UNKNOWN) takes the
//    re-read's cage answer, so it prices like an explicit answer; a YES or an explicit
//    negative from the client stands.
//  - Gate off: a profile with its own poolCageLegacySize key (a two-size profile from
//    before a rollback) prices its four-size answer, the re-read first. Any other
//    profile is today's code exactly.
function isExplicitNoPool(profile) {
  if (!profile || typeof profile !== 'object') return false;
  if (profile.pool === false) return true;
  return String(profile.pool ?? '').trim().toUpperCase() === 'NO';
}

function websiteCageFeatures(ep, trustedTurf) {
  const twoSizesOn = require('../config/feature-gates').cageTwoSizesLive?.() === true;
  // Unconfirmed lookup echo carrying pool='NO' with a county screened-porch
  // sqft row is a patio/lanai, not a pool cage (matches Admin + Call Draft;
  // owner 2026-12-01 "fix all"). Explicit customer taps omit pool='NO' and
  // still price as a pool cage.
  const noPoolPorch = isExplicitNoPool(ep);
  const clientCage = !noPoolPorch && (ep.poolCage === 'YES' || ep.poolCage === true);
  const pool = !noPoolPorch && (ep.pool === 'YES' || ep.pool === true || ep.poolCage === 'YES');
  return twoSizesOn
    ? twoSizeCageFeatures(ep, decidedCage(trustedTurf), { pool, clientCage })
    : fourSizeCageFeatures(ep, decidedCage(trustedTurf), { pool, clientCage, noPoolPorch });
}

// Gate off. A profile with its own poolCageLegacySize key is a two-size profile from
// before a rollback: price its four-size answer, the re-read first, and inherit the
// re-read's cage when the client has no decided answer. Any other profile is today's code exactly.
function fourSizeCageFeatures(ep, trusted, { pool, clientCage, noPoolPorch = false }) {
  const { fourSizeOf } = require('../services/property-lookup/cage-sizes');
  if (Object.prototype.hasOwnProperty.call(ep, 'poolCageLegacySize')) {
    const four = fourSizeOf(trusted) || fourSizeOf(ep);
    // A client with no decided answer inherits the re-read's decided cage, as the gate-on path does.
    const trustedCage = clientCageUndecided(ep, clientCage) && String(trusted?.poolCage).toUpperCase() === 'YES';
    const poolCage = clientCage || trustedCage;
    // No cage, no size: the engine reads a Large size as a hold even without a cage.
    return { pool: pool || trustedCage, poolCage, poolCageSize: poolCage && four ? four.toLowerCase() : undefined };
  }
  const own = String(ep.poolCageSize || '').toLowerCase();
  return {
    pool,
    poolCage: clientCage,
    poolCageSize: !noPoolPorch && ['small', 'medium', 'large', 'oversized'].includes(own) ? String(ep.poolCageSize).toLowerCase() : undefined,
  };
}

// Gate on: price the two-size answer, hold the four-size answer's Large and
// Oversized. A client with no decided poolCage takes the re-read's cage answer, so it
// prices like an explicit YES (a held cage is held, a Medium one is charged); a YES or
// an explicit negative from the client stands.
function twoSizeCageFeatures(ep, trusted, { pool, clientCage }) {
  const { fourSizeOf, twoSizeOf, isHeldFourSize } = require('../services/property-lookup/cage-sizes');
  const four = fourSizeOf(trusted) || fourSizeOf(ep);
  const trustedCage = clientCageUndecided(ep, clientCage) && String(trusted?.poolCage).toUpperCase() === 'YES';
  const poolCage = clientCage || trustedCage;
  const size = twoSizeOf(trusted) ?? twoSizeOf(ep);
  return {
    pool: pool || trustedCage,
    poolCage,
    // No cage, no size: the engine reads a Large size as a hold even without a cage.
    poolCageSize: poolCage && size ? size.toLowerCase() : undefined,
    ...(poolCage && isHeldFourSize(four) ? { poolCageReview: true } : {}),
  };
}

// True when the client gave no decided cage answer: not a YES (clientCage) and not an
// explicit negative (NO in any case, or false). Omitted, POSSIBLE, UNKNOWN or any other
// value is undecided, so the server re-read's decided answer applies.
function clientCageUndecided(ep, clientCage) {
  return !clientCage && ep.poolCage !== false && String(ep.poolCage ?? '').trim().toUpperCase() !== 'NO';
}

// The server's re-read, only when it decided the cage (YES or NO).
// A county screened-porch row with no pool (pool !== 'YES') is not a pool cage.
function decidedCage(trustedTurf) {
  const cage = String(trustedTurf?.poolCage || '').toUpperCase();
  if (cage === 'NO') return trustedTurf;
  if (cage === 'YES') {
    return String(trustedTurf?.pool || '').toUpperCase() === 'YES' ? trustedTurf : null;
  }
  return null;
}

// Yard-touching water / dock signals for General Pest (+$3/visit) and Mosquito
// (+10% flat, owner 2026-12-01 "mosquito flat 10" + "gis 50ft"). When the server
// cache re-read (trustedTurf) carries water classification or a county dock, it
// owns all three fields atomically so a client payload cannot mix a spoofed
// waterDistance onto a server-read waterfront parcel.
function websiteWaterSignals(ep = {}, trustedTurf = {}) {
  const serverHasWater = Boolean(
    trustedTurf?.waterProximity || trustedTurf?.nearWater || trustedTurf?.waterDistance
    || trustedTurf?.hasDock === true
  );
  const waterProximity = serverHasWater
    ? (trustedTurf.waterProximity || trustedTurf.nearWater)
    : (ep.waterProximity || ep.nearWater);
  const waterDistance = serverHasWater ? trustedTurf.waterDistance : ep.waterDistance;
  const hasDock = trustedTurf?.hasDock === true || (!serverHasWater && ep.hasDock === true);
  return {
    ...(waterProximity ? { waterProximity } : {}),
    ...(waterDistance ? { waterDistance } : {}),
    ...(hasDock ? { hasDock: true } : {}),
  };
}

// Boolean nearWater for General Pest (+$3/visit) derived from the exact same
// server-first water signals (handles SWFWMD/lookup enums like LAKE_ADJACENT,
// county hasDock, and legacy YES/true client values).
function websiteNearWaterBool(ep = {}, trustedTurf = {}) {
  const signals = websiteWaterSignals(ep, trustedTurf);
  if (signals.hasDock === true) return true;
  const prox = String(signals.waterProximity ?? '').trim().toUpperCase();
  return Boolean(prox) && !['NONE', 'NO', 'FALSE', 'UNKNOWN'].includes(prox);
}

function isPublicCommercialQuote(body = {}, enriched = {}) {
  const enrichedCommercial = isCommercialProperty({
    propertyType: enriched.propertyType,
    category: enriched.category,
    isCommercial: enriched.isCommercial,
    commercialSubtype: enriched.commercialSubtype,
  });
  const bodyPropertyType = normalizePropertyType(body.propertyType);
  const bodyPropertyTypeLooksLikeWizardDefault =
    bodyPropertyType === 'single_family' &&
    !enriched.propertyType &&
    enrichedCommercial &&
    body.category === undefined &&
    body.isCommercial === undefined &&
    !body.commercialSubtype;

  return isCommercialProperty({
    propertyType: bodyPropertyTypeLooksLikeWizardDefault ? undefined : body.propertyType,
    category: body.category,
    isCommercial: body.isCommercial,
    commercialSubtype: body.commercialSubtype,
  }, {
    propertyType: enriched.propertyType,
    category: enriched.category,
    isCommercial: enriched.isCommercial,
    commercialSubtype: enriched.commercialSubtype,
  });
}

function numberOrNull(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

// The wizard's existing-customer match (phone last-10 digits first, email
// second; never a deleted row) — ONE definition shared by the pre-pricing
// setup-waiver lookup and the post-pricing customer link (codex #3591 r14 P1).
// UNAMBIGUOUS only (codex #3591 r88 P1): a shared household/business contact
// matching TWO active rows must not link the estimate to an arbitrary
// .first() row — the linked customer's services drive the gained-family
// waiver reconciliation, so an arbitrary pick can strip the disclosed setup
// for the wrong property. Same exactly-one rule the r83 pre-pricing waiver
// probe applies: an ambiguous phone declines outright (falling through to
// email would resolve the same shared household by another key); only a
// no-match phone probe falls through.
//
// Same-person match: an ambiguous phone whose 2..10 rows are
// ALL one person at the typed address (names + street/unit/ZIP match, pairwise
// and against the typed contact) resolves to the nightly sweep's winner row,
// so a rerun does not add a customers row each time. `typed` is optional; the
// pre-pricing rodent lookup omits it and keeps the old null.
async function resolveAmbiguousPhoneSamePerson(database, phoneDigits, typed) {
  if (!typed) return null;
  const rows = await database('customers')
    .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ?", [`%${phoneDigits}`])
    .whereNull('deleted_at')
    .limit(11)
    .select('*');
  return require('../services/customer-dedupe').resolveSamePersonCluster(database, rows, typed);
}

async function findExistingCustomerByContact(database, { contactPhone, contactEmail } = {}, typed = null) {
  const phoneDigits = String(contactPhone || '').replace(/\D/g, '').slice(-10);
  const emailLc = String(contactEmail || '').trim().toLowerCase();
  if (phoneDigits.length === 10) {
    const matches = await database('customers')
      .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ?", [`%${phoneDigits}`])
      .whereNull('deleted_at')
      .limit(2)
      .select('*');
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return resolveAmbiguousPhoneSamePerson(database, phoneDigits, typed);
  }
  if (emailLc) {
    const matches = await database('customers')
      .whereRaw('LOWER(email) = ?', [emailLc])
      .whereNull('deleted_at')
      .limit(2)
      .select('*');
    if (matches.length === 1) return matches[0];
  }
  return null;
}

// Which one-time setup obligation a wizard estimate carries into its
// persisted setupFeeQuote (codex #3591 r17 P1): the WaveGuard membership fee
// (solo recurring pest/mosquito — the converter's own predicate) or the
// engine-authorized rodent bait-station setup a non-member rodent plan
// emitted. Mutually exclusive by construction (the membership-fee mix is a
// single non-rodent family; the rodent setup fires only without another
// qualifying family). Commercial / manual quotes never qualify.
function setupFeeQuoteBasisForEstimate(estimate, { commercialDetected = false, quoteRequired = false } = {}) {
  if (commercialDetected || quoteRequired) return { qualifies: false, kind: null, amount: 0 };
  if (recurringMixHasMembershipFeeService(recurringQuoteLines(estimate))) {
    return { qualifies: true, kind: 'waveguard_membership', amount: WAVEGUARD_SETUP_FEE };
  }
  const rodentSetup = (estimate?.lineItems || []).find((line) => line
    && String(line.service || '').toLowerCase() === 'rodent_bait_setup'
    && Number(line.priceAfterDiscount ?? line.price) > 0);
  if (rodentSetup) {
    return {
      qualifies: true,
      kind: 'rodent_bait_setup',
      amount: Math.round(Number(rodentSetup.priceAfterDiscount ?? rodentSetup.price) * 100) / 100,
    };
  }
  return { qualifies: false, kind: null, amount: 0 };
}

// The waiver step of the persisted setupFeeQuote (codex #3591 r18 P1): the
// ACCOUNT-LEVEL member waiver (any active WaveGuard tier) belongs to the
// membership fee only. The rodent bait-station setup is waived by an OTHER
// qualifying family — canonical evidence the engine already applied when it
// emitted (or withheld) the line — so a rodent-only Bronze member still owes
// it. An in-flight setup-fee claim anywhere on the account waives the
// MEMBERSHIP fee (one account setup at a time); the rodent setup is
// per-series and never self-waives (codex #3591 r64 P1: a second rodent
// program for another property must not ride the first series' in-flight
// stamp), so a queued claim waives it only when it belongs to THIS draft.
// returningWaives (GATE_RETURNING_SETUP_FEE_GAP, owner 2026-11-24): the returning-customer rule waives, a lapsed
// customer back inside one plan cycle + 30 days. Membership fee only. The frozen quote names the reason and
// never the visit dates: this quote belongs to whoever typed the matching phone or email.
function resolveSetupFeeQuoteDecision(basis, { activeMember = false, feeAlreadyQueued = false, queuedForThisDraft = false, returningWaives = false } = {}) {
  const memberWaives = activeMember && basis.kind === 'waveguard_membership';
  const queuedWaives = feeAlreadyQueued && (basis.kind === 'waveguard_membership' || queuedForThisDraft);
  if (memberWaives || queuedWaives) {
    return { amount: 0, waived: memberWaives ? 'existing_member' : 'fee_already_queued', kind: basis.kind };
  }
  return returningWaives && basis.kind === 'waveguard_membership'
    ? { amount: 0, waived: require('../services/returning-setup-fee-waiver').FROZEN_WAIVED_REASON, kind: basis.kind }
    : { amount: basis.amount, kind: basis.kind };
}

// The returning-customer rule is the last reason, asked only about a membership fee the account still owes.
// A member's or a queued fee's waiver is settled first from facts already read, so the visit history is never
// read for it and a failed history read cannot undo it. A failed read of the history keeps the fee
// (loadReturningVisitHistoryInSavepoint: a savepoint of the draft write's transaction, null on failure).
async function resolveSetupFeeQuoteWithReturningRule(basis, facts, { q, customerId, recurringLines, address }) {
  const settled = resolveSetupFeeQuoteDecision(basis, facts);
  if (settled.waived || basis.kind !== 'waveguard_membership') return settled;
  const Returning = require('../services/returning-setup-fee-waiver');
  const history = await Returning.loadReturningVisitHistoryInSavepoint(q, { customerId, address }, '[public-quote]');
  return Returning.decideReturningSetupFeeWaiverForPlan(recurringLines, history)
    ? resolveSetupFeeQuoteDecision(basis, { ...facts, returningWaives: true })
    : settled;
}

// Remove the engine's rodent_bait_setup line (and its share of the one-time
// totals) from a persisted wizard draft whose setupFeeQuote decided ZERO for
// the rodent kind (codex #3591 r26 P1).
function stripWaivedRodentSetupFromDraft(estimateDataObj = {}) {
  const engineResult = estimateDataObj?.engineResult;
  if (!engineResult || !Array.isArray(engineResult.lineItems)) return 0;
  let removed = 0;
  engineResult.lineItems = engineResult.lineItems.filter((line) => {
    if (String(line?.service || '').toLowerCase() !== 'rodent_bait_setup') return true;
    removed = Math.round((removed + (Number(line?.price) || 0)) * 100) / 100;
    return false;
  });
  if (!(removed > 0)) return 0;
  const minus = (v) => Math.max(0, Math.round(((Number(v) || 0) - removed) * 100) / 100);
  if (estimateDataObj.oneTimeTotal != null) estimateDataObj.oneTimeTotal = minus(estimateDataObj.oneTimeTotal);
  if (engineResult.summary && typeof engineResult.summary === 'object') {
    if (engineResult.summary.oneTimeTotal != null) engineResult.summary.oneTimeTotal = minus(engineResult.summary.oneTimeTotal);
    if (engineResult.summary.rodentBaitSetupTotal != null) engineResult.summary.rodentBaitSetupTotal = minus(engineResult.summary.rodentBaitSetupTotal);
    if (engineResult.summary.year1Total != null) engineResult.summary.year1Total = minus(engineResult.summary.year1Total);
  }
  return removed;
}

function isManualQuoteLine(line = {}) {
  if (line?.quoteRequired === true || line?.requiresManualReview === true) return true;
  // Priced commercial programs (commercial_lawn / commercial_tree_shrub /
  // commercial_pest auto_estimate — owner directive: ALL commercial auto-prices)
  // carry an annual and flow as normal priced recurring lines shown to the lead.
  // Only a commercial line with NO auto price (e.g. a mosquito/termite/rodent
  // service that collapses to a manual commercial_pest quote) is a manual line.
  if (String(line?.service || '').startsWith('commercial_')) {
    const hasAutoPrice = Number(line?.annual) > 0 || Number(line?.monthly) > 0 || Number(line?.price) > 0;
    return !hasAutoPrice;
  }
  return false;
}

function pricedRecurringServicesFromLineItems(lineItems = []) {
  return lineItems
    .filter((line) => line && typeof line === 'object' && !isManualQuoteLine(line))
    .map((line) => {
      const monthly = numberOrNull(line.monthlyAfterDiscount, line.monthly, line.price);
      if (!Number.isFinite(monthly) || monthly <= 0) return null;
      return {
        service: line.service,
        name: line.name || line.label || line.displayName || line.service,
        mo: Math.round(monthly * 100) / 100,
      };
    })
    .filter(Boolean);
}

function buildQuoteRequiredEstimateResult(estimate = {}, manualQuoteLines = []) {
  const lineItems = Array.isArray(estimate.lineItems) ? estimate.lineItems : [];
  const recurringServices = pricedRecurringServicesFromLineItems(lineItems);
  const recurringMonthly = recurringServices
    .reduce((sum, service) => sum + Number(service.mo || 0), 0);

  return {
    ...estimate,
    lineItems,
    specItems: manualQuoteLines,
    recurring: {
      services: recurringServices,
      grandTotal: Math.round(recurringMonthly * 100) / 100,
      monthlyTotal: Math.round(recurringMonthly * 100) / 100,
    },
    oneTime: {
      total: numberOrNull(estimate.summary?.oneTimeTotal) || 0,
      specItems: manualQuoteLines,
    },
  };
}

// Unit-suffixed address on a multi-unit parcel: county parcel data has no
// per-unit footprint, so the enrichment (and therefore the engine input)
// describes the WHOLE building — sqft, footprint, lot, commercial
// classification. Auto-pricing that quoted a 32-unit condo's resident
// $498/mo for quarterly pest (Unit 408, 2026-07-17). Force the same
// site-confirmed manual-quote contract as the low-confidence commercial
// path instead of showing a building-scale price for one door. Requires
// BOTH signals: a unit line on the address AND parcel unitCount > 1 — a
// bare unit line (no enrichment) or a multi-unit parcel with no unit
// (a genuine whole-building/association request, #2721) prices normally.
// Services whose price is a function of the LOT (treatable area) — a lot the
// lookup flagged verify-first must park these instead of pricing the
// synthetic sqft×4 fallback. One-time mosquito joins the recurring program
// here (service-menu phase 2; pre-push codex P0): resolveMosquitoTreatableArea
// grades any positive lot MEDIUM, so an unguarded flagged lot would have
// persisted a bookable price built from a made-up area.
function lotPricedServiceRequested(services = {}) {
  return !!(services.mosquito || services.oneTimeMosquito || services.treeShrub);
}

function unitOnMultiUnitParcelForcesSiteQuote(normalizedAddress = {}, enrichedProps = {}) {
  // The top-level unitCount keeps the shaped 1 on non-aggregated parcels
  // (promotion would move commercial per-unit pricing), so the county's own
  // count rides in parcel.residentialUnits — a unit-suffixed lead at a
  // residential-classified duplex still describes ONE door on a
  // whole-building enrichment and must site-quote. Older cached profiles
  // without the field keep the unitCount-only behavior.
  const attestedUnits = Math.max(
    Number(enrichedProps.unitCount) || 0,
    Number(enrichedProps.parcel?.residentialUnits) || 0,
  );
  if (!(attestedUnits > 1)) return false;
  if (String(normalizedAddress.line2 || '').trim()) return true;
  // Free-form submissions keep the unit INLINE in line1 when no dedicated
  // unit field was supplied ("123 Main St Apt 4" normalizes with an empty
  // line2) — reuse the normalizer's splitter so that input path can't
  // bypass the guard and show the building-scale price (Codex PR r1).
  const inline = splitStreetLineUnit(String(normalizedAddress.line1 || ''));
  return Boolean(inline && String(inline.unit || '').trim());
}

// Per-application price for the wizard result screen (owner request,
// 2026-06-12: lead with "$432/yr" wanted "$108 per application"). Only
// derivable when the quote has exactly ONE recurring line (counted by
// positive monthly, NOT by per-app fields — a multi-service quote where
// only one line exposes perApp must not present that line's per-app
// price as the whole quote's). Cadence comes from visitsPerYear (pest;
// its `frequency` is a string like 'quarterly') or numeric `frequency`
// (lawn exposes apps/year there and has no visitsPerYear). Anything
// underivable falls back to the annual caption client-side.
// Recurring lines on a quote (shared by derivePerApplication and the
// multi-service check — a quote with 2+ recurring lines has no single
// per-application price, and its surfaces must not fall back to a combined
// monthly total either; codex 2642 r3).
function recurringQuoteLines(estimate) {
  return (estimate?.lineItems || []).filter(
    (item) => Number(item?.monthlyAfterDiscount ?? item?.monthly) > 0
  );
}

// One recurring line → the price the customer is actually charged each time
// we treat, or null when this line can't be expressed that way.
// Recurring lines billed MONTHLY by design: their visit count is an
// operational cadence, not a billing unit — rodent bait is "quarterly visits
// (4/yr) — billed monthly to customer" (service-pricing.js) — so an
// annual÷visits figure would present a billing unit the customer never pays
// (codex #3124 r2, superseding r1's derive-from-annual direction for these).
//
// Residential termite bait is NOT in this set (codex #3124 r4): standalone
// termite bait is billed PER APPLICATION (owner 2026-07-20 — see
// estimate-converter.js supportsConverterFollowUpSeeding), and the engine
// emits it with an explicit perApp + visitsPerYear ({service:'termite_bait',
// monthly:24, perApp:72, visitsPerYear:4, annual:288} — verified against
// generateEstimate). Blacklisting it stripped the per-application pair from
// termite-only quotes and dropped the whole recurring_lines breakdown from
// every bundle containing one. The COMMERCIAL variants stay excluded: they
// carry perApp/perVisit too, but commercial is exempt from the
// per-application unit rule and bills monthly (AGENTS.md).
const MONTHLY_BILLED_SERVICE_KEYS = new Set([
  // rodent_bait left this set 2026-08-29 (owner directive): NEW bracket
  // pricing bills per quarterly application like the other recurring
  // programs. LEGACY monthly-billed rodent rows are still refused
  // per-application provenance by rodentBaitLineBillsMonthly below — the
  // row-level perApplicationBilled marker (stamped only by the new engine/
  // mapper) is the design signal, since legacy display rows carry a
  // perTreatment figure too.
  'commercial_rodent_bait',
  // Rider folded into the bait line at conversion, never a standalone charge —
  // listing it separately would double-count the hardware uplift.
  'termite_station_rental',
  'commercial_termite_bait',
]);

// Legacy rodent bait plans bill monthly; 2026-08-29+ rows bill per
// application and carry the explicit perApplicationBilled marker.
function rodentBaitLineBillsMonthly(line = {}) {
  return String(line.service || '').trim() === 'rodent_bait'
    && line.perApplicationBilled !== true;
}

function perApplicationForLine(line) {
  if (MONTHLY_BILLED_SERVICE_KEYS.has(String(line.service || '').trim())) return null;
  if (rodentBaitLineBillsMonthly(line)) return null;
  // A line qualifies only when it carries an EXPLICIT per-application signal
  // (perApp, or the perVisit that palm/mosquito shapes use) — monthly-billed
  // station lines deliberately emit neither, and that absence is the design
  // signal, not a data gap.
  const perAppRaw = Number(line.perApp) > 0
    ? Number(line.perApp)
    : (Number(line.perVisit) > 0 ? Number(line.perVisit) : 0);
  if (!(perAppRaw > 0)) return null;
  // Cadence: mosquito lines expose visits, lawn lines a numeric frequency,
  // pest lines visitsPerYear with a STRING frequency, palm appsPerYear
  // (codex 2642 r1/r3; #3124 r2).
  const visits = Number(line.visitsPerYear) > 0
    ? Number(line.visitsPerYear)
    : Number(line.visits) > 0
      ? Number(line.visits)
      : Number(line.appsPerYear) > 0
        ? Number(line.appsPerYear)
        : Number(line.frequency) > 0
          ? Number(line.frequency)
          : null;
  if (!visits) return null;
  // Exact cents (codex 2642 r1: whole-dollar rounding drifted the headline
  // from the monthly/annual math), preferring the DISCOUNTED annual over the
  // list per-application rate.
  const discountedAnnual = Number(line.annualAfterDiscount ?? line.finalAnnual ?? line.annual) || 0;
  const exact = discountedAnnual > 0 ? discountedAnnual / visits : perAppRaw;
  return {
    amount: Math.round(exact * 100) / 100,
    visitsPerYear: visits,
  };
}

function derivePerApplication(estimate) {
  const recurring = recurringQuoteLines(estimate);
  if (recurring.length !== 1) return null;
  return perApplicationForLine(recurring[0]);
}

// Customer-facing name per recurring engine service key. The raw rows from
// pricePestControl / priceLawnCare / priceRodentBait carry only a `service`
// key ('pest_control', 'rodent_bait') and no name — echoing that key would
// print "pest_control" on the quote widget, or force the external consumer to
// invent its own mapping (codex #3124 r1). Shapes match the existing
// customer-facing copy in BOOKING_FUNNEL_SERVICE_LABELS / UPSELL_LABELS.
const RECURRING_LINE_LABELS = {
  pest_control: 'Pest Control',
  lawn_care: 'Lawn Care',
  mosquito: 'Mosquito & No-See-Um Control',
  tree_shrub: 'Tree & Shrub Care',
  palm_injection: 'Palm Tree Injections',
  foam_recurring: 'Recurring Termite Foam Service',
  termite_bait: 'Termite Bait Monitoring',
  termite_bond: 'Termite Bond',
  trap_only_retainer: 'Rodent Trapping Retainer',
  commercial_pest: 'Commercial Pest Control',
  commercial_lawn: 'Commercial Lawn Care',
  commercial_mosquito: 'Commercial Mosquito Control',
  commercial_tree_shrub: 'Commercial Tree & Shrub Care',
};

// An engine-supplied display name wins; otherwise the service key must map to
// server-owned copy. Returns '' for an unrecognized key so the breakdown is
// dropped entirely rather than leaking an internal identifier.
function recurringLineDisplayLabel(line) {
  const supplied = String(line.name || line.label || line.displayName || '').trim();
  if (supplied) return supplied;
  const key = String(line.service || '').trim();
  return RECURRING_LINE_LABELS[key] || '';
}

// The measured basis behind a lawn price, for the public quote widget.
//
// Lawn is priced per treatable sq ft, so the area IS the price explanation.
// The widget renders "Priced for N sq ft" ONLY when this block is present —
// so it must carry the figure the engine actually priced from (lawnMeta.lsf /
// the lawn line's lawnSqFt), never the raw vision number, which the engine may
// cap or replace (TURF_CAPPED_TO_PARCEL, plausibleMaxTurfCap).
//
// `source` maps the engine's turfBasis ladder onto the widget's label set.
// Deliberately conservative: only a tech measurement or an uncapped vision
// figure gets a definite label. Every estimated/capped/fallback basis maps
// to the ESTIMATE family ('lot_estimate' et al), because claiming satellite
// precision for a lot-ratio guess is the same over-claim the estimate page
// avoids by labelling a county seed "County records (estimated)".
//
// Copy contract (owner ruling 2026-08-12: NO verify-on-first-visit wording —
// it writes a work order for the field tech): astro PR #464 renders these
// keys as "Estimated from property records". Until #464 deploys, the live
// widget still shows the older verify wording for these keys — merge #464
// with (or before) this PR.
const TURF_BASIS_TO_PUBLIC_SOURCE = {
  measuredTurfSf: 'measured',
  lawnSqFt: 'confirmed',
  estimatedTurfSf: 'ai_satellite',
  countyPrior: 'county',
  plausibleMaxTurfCap: 'lot_estimate',
  lotFallback: 'lot_estimate',
  legacyHardscapeEstimate: 'footprint_estimate',
};

function deriveLawnArea(estimate) {
  // commercial_lawn auto-prices from measured turf the same way (codex #3376
  // r1) — the commercial customer deserves the same basis line.
  const lawnLine = (estimate?.lineItems || []).find(
    (l) => l && (l.service === 'lawn_care' || l.service === 'commercial_lawn')
  );
  if (!lawnLine) return null;
  // Residential lines carry lawnSqFt; priceCommercialLawn stores its priced
  // area as turfSf (codex #3376 r2) — read both, residential name first.
  const turfSqFt = Number(lawnLine.lawnSqFt ?? lawnLine.turfSf);
  if (!Number.isFinite(turfSqFt) || turfSqFt <= 0) return null;
  const basis = String(lawnLine.turfBasis || '').trim();
  // A parcel-capped vision figure RETAINS turfBasis 'estimatedTurfSf' — the
  // clamp rides on property.turfFlags (codex #3376 r1). A capped number is
  // not a satellite measurement; demote it to the estimate family.
  const capped = Array.isArray(estimate?.property?.turfFlags)
    && estimate.property.turfFlags.includes('TURF_CAPPED_TO_PARCEL');
  return {
    turf_sqft: Math.round(turfSqFt),
    // Unknown/new bases fall to the verify family rather than defaulting to a
    // satellite claim — a basis added later must not silently inherit one.
    // NOTE: emit ONLY keys the widget's TURF_SOURCE_LABELS knows — its
    // fallback for unknown keys is the satellite label, so a novel key here
    // would resurface the exact over-claim this map exists to prevent.
    source: capped && basis === 'estimatedTurfSf'
      ? 'lot_estimate'
      : (TURF_BASIS_TO_PUBLIC_SOURCE[basis] || 'lot_estimate'),
  };
}

// Per-service per-application breakdown, so a MULTI-service quote can be
// quoted the way it bills instead of falling back to a combined monthly
// total — the unit rule applies to the public quote widget exactly as it does
// to the estimate page (AGENTS.md "Per application price copy").
//
// All-or-nothing on purpose: a partial breakdown would let the widget show
// two of three charged services and read as the whole plan. Callers that get
// null keep whatever single-service figure derivePerApplication produced.
function derivePerApplicationBreakdown(estimate) {
  const recurring = recurringQuoteLines(estimate);
  if (recurring.length === 0) return null;
  const lines = [];
  for (const line of recurring) {
    const perApp = perApplicationForLine(line);
    if (!perApp) return null;
    const label = recurringLineDisplayLabel(line);
    if (!label) return null;
    lines.push({
      label,
      per_application: perApp.amount,
      visits_per_year: perApp.visitsPerYear,
    });
  }
  return lines;
}

// Which SURFACE converted the visitor (Ask Waves chat vs the classic wizard) —
// strict allowlist so a public caller can't invent channels. Acquisition
// attribution (resolveLeadSource) is deliberately untouched: a paid click that
// converts via chat is still a paid click. lead_type / estimates.source stay
// 'quote_wizard' — they are dedup/replace discriminators, not cohorts.
function resolveEntryChannel(attr) {
  return attr?.channel === 'ai_chat' ? 'ai_chat' : 'quote_wizard';
}

// Same-phone wizard re-runs may refresh ONLY the wizard's own open draft.
// Estimates from any other source (admin/tech/lead automation) or already
// promoted past draft keep the duplicate hard-block.
function shouldRefreshWizardDraft(duplicateBlock) {
  return !!duplicateBlock
    && duplicateBlock.existingSource === 'quote_wizard'
    && duplicateBlock.existingStatus === 'draft';
}

// Owner 2026-11-21, "build" (GATE_WIZARD_SUPERSEDES_FORM_DRAFT, off unless
// exactly 'true'): an old web-form draft with no price that nobody touched
// must not cost a wizard visitor the booking link. When such drafts, of this
// run's own contact and for this run's own property, are EVERY open estimate
// of the phone, the block is dropped and the run writes its own estimate as
// for a new visitor (onlyUntouchedWebFormShellsOpen holds the rule). The old
// draft is only read, never changed. Any other open estimate still blocks.
// The contact and property tests answer "is this run the same request as
// the old form?". They are not proof of identity: this route has none. Once
// the run wrote its draft, the phone is in the wizard's normal state, and a
// later same-phone run refreshes that draft like every wizard draft (the
// branch below, owner-hit 2026-06-12). This rule does not change that.
// It has a gate because the unblocked run texts the person the booking link.
async function withoutFormShellBlock(trx, duplicateBlock, { phone, address, customerId, email }) {
  if (!duplicateBlock || shouldRefreshWizardDraft(duplicateBlock)) return duplicateBlock;
  // Only a web-form draft can be a shell, and the block names the newest
  // open estimate: any other newest estimate blocks without a read.
  if (duplicateBlock.existingSource !== 'lead_webhook' || duplicateBlock.existingStatus !== 'draft') return duplicateBlock;
  if (require('../config/feature-gates').wizardSupersedesFormDraftLive?.() !== true) return duplicateBlock;
  if (!await onlyUntouchedWebFormShellsOpen(trx, { phone, address, customerId, email })) return duplicateBlock;
  logger.info(`[public-quote] An untouched web-form draft (${duplicateBlock.existingEstimateId}) did not block the wizard estimate`);
  return null;
}

function normalizePublicQuotePestFrequency(value) {
  const raw = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  const aliases = {
    qtr: 'quarterly',
    quarter: 'quarterly',
    quarterly: 'quarterly',
    bi_monthly: 'bimonthly',
    bimonthly: 'bimonthly',
    every_other_month: 'bimonthly',
    monthly: 'monthly',
  };
  return aliases[raw] || 'quarterly';
}

// Customer-facing name of the roach add-on, per species, from the SAME
// admin-editable display config the engine's line item uses
// (pest_base.initial_roach.display via db-bridge — pricingConstants.PEST is
// the live merged object, so admin renames apply here without a restart).
// Takes a SCALE key: the recurring roach add-on prices at regular / german,
// the standalone cockroach package (catalog cockroach_control) at
// regular_standalone — pass the key the engine line actually uses. Fallbacks
// mirror pricePestInitialRoach's, for a stale config row predating the
// display key.
function publicQuoteRoachDisplayName(roachType) {
  const configured = pricingConstants.PEST?.pestInitialRoach?.display?.[roachType]?.name;
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  return roachType === 'german' ? 'German Cockroach Treatment' : 'Cockroach Treatment Service';
}

function publicQuotePestLabel(pest = {}) {
  const frequency = normalizePublicQuotePestFrequency(pest.frequency);
  const labels = {
    quarterly: 'Quarterly Pest Control',
    bimonthly: 'Bi-Monthly Pest Control',
    monthly: 'Monthly Pest Control',
  };
  const base = labels[frequency] || 'Quarterly Pest Control';
  // The engine prices a roach-knockdown modifier on the pest line when
  // roachType is set (the cockroach estimate/chip path) — reflect it in the
  // lead's service-interest label so the office sees what was quoted, under
  // the configured per-species customer-facing name (codex #3078 r3: the
  // hardcoded suffix ignored admin renames AND labeled German-roach quotes
  // with the regular name). Same normalization as the engine: raw values
  // like 'no'/'FALSE'/garbage normalize to 'none' and price no knockdown,
  // so they must not label one.
  const { roachType } = normalizeRoachType(pest.roachType || 'none');
  return roachType !== 'none'
    ? `${base} + ${publicQuoteRoachDisplayName(roachType)}`
    : base;
}

function publicQuoteCompactPestLabel(pest = {}) {
  return publicQuotePestLabel(pest).replace(' Pest Control', ' Pest');
}

// priceBedBugTreatment assertEnum-throws on any unknown key, so a public
// caller must never reach it with a label-ish value — the old 'residential'
// default was itself invalid (the engine key is singleFamily) and 500'd every
// chat-gate bed bug quote. Unknown/absent values collapse to the chat gate's
// product: a standard prepped single-family CHEMICAL treatment. Method is
// deliberately CHEMICAL-only here — HEAT/HYBRID carry extra required inputs
// (heat scope/footprint) no public surface collects.
function publicQuoteBedBugInput(bedBug = {}) {
  const pick = (value, allowed, fallback) => {
    const raw = String(value == null ? '' : value).trim().toLowerCase();
    return allowed.find((k) => k.toLowerCase() === raw) || fallback;
  };
  return {
    method: 'CHEMICAL',
    rooms: Number(bedBug.rooms) || 2,
    severity: pick(bedBug.severity, ['light', 'moderate', 'heavy', 'severe'], 'moderate'),
    prepStatus: pick(bedBug.prepStatus, ['ready', 'partial', 'poor'], 'ready'),
    occupancyType: pick(bedBug.occupancyType, ['singleFamily', 'apartment', 'hotel', 'studentHousing'], 'singleFamily'),
  };
}

// /booking/confirm prices a quote→book handoff's visits from the recurring
// annual only (annual_total / 4), and a generic /book link books the
// recurring cadence with no pay-at-visit pricing at all — either way, every
// one-time add-on the engine attached (pest_initial_roach from the roach
// chip, the lawn-pest knockdown, ...) silently vanishes from the booked
// series' billing. Mixed recurring + one-time quotes therefore get NO
// handoff token and NO self-book link; the office schedules them. (A plain
// recurring pest quote has oneTimeTotal 0 — setup fees are not in it.)
// The SHARED mixed-billing predicate (codex #3504 r18): this mint-time
// gate and the confirm-time draft gate (wizardDraftSelfServeBookable) must
// agree, or the CTA offers a slot that /booking/confirm then refuses.
// Specialty and installation totals count alongside oneTimeTotal.
function estimateBlocksBookingHandoff(estimate) {
  const { engineSummaryHasMixedBilling } = require('../services/booking-pay-at-visit');
  return engineSummaryHasMixedBilling(estimate?.summary || {}, { lineItems: estimate?.lineItems || [] });
}

// Services with no self-bookable slot shape: bed bug treatment is multi-visit
// with prep coordination, and bookingServiceFor('Bed Bug Treatment') falls
// through to the generic 60-minute pest_control slot — undersized and
// mis-labeled. These quotes show the price but the office schedules them.
const NO_SELF_BOOK_LINE_SERVICES = new Set([
  'bed_bug',
  // Cataloged booking_enabled=false (300–360 min visits): instant price,
  // never a self-book slot (GH codex #3585).
  'plugging',
  'top_dressing',
  // Standalone cockroach package (catalog cockroach_control): the self-book
  // funnel collapses the product to the generic pest_control key and persists
  // a visit with no catalog service_id, so completion could never resolve the
  // two-treatment profile that schedules the included second visit. Same
  // rule as bed_bug, the other TWO_TREATMENT_PACKAGE_KEYS member: instant
  // price, the owner books the first visit (codex #3842 r1 P1).
  'pest_initial_roach',
  // Fire Ant Yard Treatment & Area Add-Ons (GATE_TURF_PRICING_V2): instant quote only; office schedules.
  'area_addon_fire_ant_yard',
  'area_addon',
]);
function estimateBlocksSelfBookLink(estimate) {
  return estimateBlocksBookingHandoff(estimate)
    || (estimate?.lineItems || []).some((l) => l && NO_SELF_BOOK_LINE_SERVICES.has(l.service));
}

function compactServiceInterestPart(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const key = text.toLowerCase().replace(/\s+/g, ' ');
  const labels = {
    'quarterly pest control': 'Quarterly Pest',
    'bi-monthly pest control': 'Bi-Monthly Pest',
    'monthly pest control': 'Monthly Pest',
    'recurring pest control': 'Recurring Pest',
    'one-time pest control': 'One-Time Pest',
    'pest control consultation': 'Pest Consult',
    'recurring lawn care': 'Lawn Care',
    'one-time lawn care': 'One-Time Lawn',
    'lawn care consultation': 'Lawn Consult',
    'recurring mosquito control': 'Mosquito',
    'mosquito control': 'Mosquito',
    'mosquito & no-see-um control': 'Mosquito',
    'termite monitoring': 'Termite',
    'termite protection': 'Termite',
    'rodent bait stations': 'Rodent Bait',
    'rodent control': 'Rodent',
    'tree & shrub care': 'Tree/Shrub',
  };
  return labels[key]
    || compactRoachInterestPart(key)
    // Generic tail-compactors: the 2026-08-25 catalog renames suffixed
    // every service name with " Service", which pushed common combos past
    // the 32-char gate and silently dropped parts (codex #3484 P2).
    || text.replace(/ Pest Control\b/, ' Pest').replace(/ Control\b/, '').replace(/\s+Service$/, '');
}

// Compact form of the roach add-on suffix. The customer-facing name is
// admin-configurable (pest_base.initial_roach.display), so match the CURRENT
// configured names plus the shipped defaults (covers labels stored before a
// rename) instead of a fixed string. Without this, the renamed suffix blew
// the 32-char customers.lead_service_interest cap — "Quarterly Pest +
// Cockroach Treatment" is 36 chars, so buildCompactCustomerServiceInterest
// silently dropped the roach requirement from the lead record (codex #3078
// r3; the retired "Roach Knockdown" suffix was exactly at the cap).
function compactRoachInterestPart(normalizedKey) {
  const display = pricingConstants.PEST?.pestInitialRoach?.display || {};
  const candidates = [
    ...Object.entries(display).map(([scaleKey, cfg]) => [scaleKey, cfg?.name]),
    ['german', 'German Cockroach Treatment'],
    ['regular', 'Cockroach Treatment Service'],
  ];
  for (const [scaleKey, name] of candidates) {
    if (typeof name !== 'string') continue;
    const normalized = name.trim().toLowerCase().replace(/\s+/g, ' ');
    if (normalized && normalized === normalizedKey) {
      return String(scaleKey).startsWith('german') ? 'German Roach' : 'Roach';
    }
  }
  // Fallback for labels stored under a SINCE-RENAMED configured name (codex
  // #3078 r4: /upsell recompacts the lead's stored full label, and a
  // no-longer-configured suffix over the 32-char budget silently dropped the
  // roach requirement). Any roach-worded part compacts to the stable short
  // form; species from the wording. A configured name with no roach wording
  // is matched only while configured — an alias history would need
  // persistence, and every shipped/observed name carries 'roach'.
  if (/\broach\b|cockroach/.test(normalizedKey)) {
    return normalizedKey.includes('german') ? 'German Roach' : 'Roach';
  }
  return null;
}

function buildCompactCustomerServiceInterest(parts = []) {
  const compactParts = Array.from(new Set(
    parts
      .flatMap((part) => String(part || '').split(/\s+\+\s+/))
      .map(compactServiceInterestPart)
      .filter(Boolean)
  ));

  const kept = [];
  for (const part of compactParts) {
    const candidate = [...kept, part].join(' + ');
    if (candidate.length <= 32) {
      kept.push(part);
    }
  }
  return kept.join(' + ') || compactParts[0]?.slice(0, 32) || null;
}

// Keyed, non-instant product (C2): a synthetic QUOTE-REQUIRED estimate so the
// request rides the existing manual-quote lifecycle end to end — lead upsert
// (with service_key + catalog name), customers upsert, ad attribution, the
// quote_required response — instead of a parallel capture path (pre-push
// codex P1; CLAUDE.md rule 15). isManualQuoteLine() treats the line as manual.
function quoteOnRequestEstimate(keyedService, engineInput = {}) {
  return {
    lineItems: [{
      service: keyedService.service_key,
      serviceKey: keyedService.service_key,
      name: keyedService.name,
      quoteRequired: true,
      reason: 'quote_on_request',
    }],
    summary: { recurringMonthlyAfterDiscount: 0, recurringAnnualAfterDiscount: 0, oneTimeTotal: 0, specialtyTotal: 0 },
    property: { ...(engineInput.property || {}), turfFlags: [] },
    quoteOnRequest: true,
  };
}

// Keyed quotes carry the catalog name as the lead label — identity wins —
// EXCEPT the standalone cockroach package, whose engine line renders the
// admin-editable regular_standalone display name: the lead, notifications
// and the customer's compact interest must read what the estimate line the
// customer saw says, not a catalog name renamed independently of it (codex
// #3842 r1 P2). Null ⇒ derive both labels from the expanded services.
function keyedLeadLabel(keyedService, services = {}) {
  if (!keyedService || services.pestInitialRoach) return null;
  return keyedService.name;
}

const SIMPLE_PUBLIC_QUOTE_LABELS = Object.entries({
  oneTimePest: 'One-Time Pest Treatment', lawn: 'Recurring Lawn Care', mosquito: 'Recurring Mosquito Control',
  termite: 'Termite Monitoring', rodentBait: 'Rodent Bait Stations', treeShrub: 'Tree & Shrub Care',
  palm: 'Palm Injections', flea: 'Flea Treatment', stinging: 'Wasp & Hornet Control',
  rodentTrapping: 'Rodent Trapping', exclusion: 'Rodent Exclusion', sanitation: 'Rodent Sanitation',
  trenching: 'Termite Trenching', preSlab: 'Pre-Slab Termite Treatment', oneTimeLawn: 'One-Time Lawn Treatment',
  dethatching: 'Lawn Dethatching Service', plugging: 'Lawn Plugging Service', topDressing: 'Lawn Top Dressing Service',
  lawnPestControl: 'Lawn Pest Control', oneTimeMosquito: 'One-Time Mosquito Treatment',
  bedBug: 'Bed Bug Treatment Service', rodentInspection: 'Rodent Inspection Service', fireAnt: 'Fire Ant Yard Treatment',
});

function buildPublicQuoteServiceInterest(services = {}) {
  const parts = [];
  if (services.pest) parts.push(publicQuotePestLabel(services.pest));
  for (const [key, label] of SIMPLE_PUBLIC_QUOTE_LABELS) {
    if (services[key]) parts.push(label);
  }
  // Standalone package: the engine prices AND renders the regular_standalone
  // scale, so the lead label reads that scale's configured name (pre-push
  // codex P1 — the two names are admin-editable independently).
  if (services.pestInitialRoach) parts.push(publicQuoteRoachDisplayName('regular_standalone'));
  if (Array.isArray(services.areaAddOns) && services.areaAddOns.some((e) => e?.key === 'web_sweep')) {
    parts.push('Web Sweep');
  }
  return parts.join(' + ');
}

// Updates for an EXISTING customers row matched by the public quote wizard.
// The match is by phone digits / email from an unauthenticated form — NO
// proven identity — so contact and location fields (email, address lines,
// city/state/zip, lat/lng) are never backfilled here: anyone who knows a
// customer's phone could otherwise point that customer's email at their own
// inbox and receive invoices, pay links and reports. Only attribution /
// interest / property-size / last-contact fields land. The submitted contact
// details still reach staff via the leads row and the estimate mirror.
function buildExistingCustomerPublicQuoteUpdates({
  existingCust,
  serviceInterestForCustomer,
  leadSourceDetail,
  entryChannel,
  quoteCity,
  sqft,
  lot,
  landingForCustomer,
  utm,
}) {
  const updates = {
    last_contact_date: new Date(),
    last_contact_type: 'website_quote',
    lead_service_interest: serviceInterestForCustomer,
  };
  if (!existingCust.lead_source) updates.lead_source = 'website_quote';
  if (!existingCust.lead_source_detail) updates.lead_source_detail = leadSourceDetail;
  if (!existingCust.lead_source_channel) updates.lead_source_channel = entryChannel;
  if (!existingCust.lead_source_area && quoteCity) updates.lead_source_area = String(quoteCity).slice(0, 50);
  // customers.property_sqft is TREATED LAWN AREA by schema contract (initial_schema 20260401000001; lawn-size-sync
  // and property-service-areas mirror the turf profile into it). The quote form's `sqft` is the HOME square footage
  // (clamped, defaulting to 2,000), so it is never written here: a house size in the lawn mirror blocked the lawn
  // backfill for every website-quote customer and read as a lawn to every lawn reader (owner 2026-10-23). The home
  // figure still reaches pricing through the estimate (engine profile homeSqFt) and the lead row.
  if (existingCust.lot_sqft == null && lot) updates.lot_sqft = lot;
  if (!existingCust.landing_page_url && landingForCustomer) updates.landing_page_url = landingForCustomer;
  if (!existingCust.utm_data && utm) updates.utm_data = utm;
  return updates;
}

function buildCompactPublicQuoteServiceInterest(services = {}) {
  return buildCompactCustomerServiceInterest([
    services.pest ? publicQuoteCompactPestLabel(services.pest) : null,
    services.oneTimePest ? 'One-Time Pest' : null,
    services.lawn ? 'Lawn Care' : null,
    services.mosquito ? 'Mosquito' : null,
    services.termite ? 'Termite' : null,
    services.rodentBait ? 'Rodent Bait' : null,
    services.treeShrub ? 'Tree & Shrub' : null,
    services.palm ? 'Palm' : null,
    services.flea ? 'Flea' : null,
    services.stinging ? 'Wasp/Hornet' : null,
    services.rodentTrapping ? 'Rodent Trap' : null,
    services.exclusion ? 'Exclusion' : null,
    services.sanitation ? 'Sanitation' : null,
    services.trenching ? 'Trenching' : null,
    services.preSlab ? 'Pre-Slab' : null,
    services.oneTimeLawn ? 'One-Time Lawn' : null,
    services.dethatching ? 'Dethatching' : null,
    services.plugging ? 'Plugging' : null,
    services.topDressing ? 'Top Dressing' : null,
    services.lawnPestControl ? 'Lawn Pest' : null,
    services.oneTimeMosquito ? 'One-Time Mosquito' : null,
    // Through the compactor, so the 32-char customer interest follows the
    // configured standalone name like the full label does (codex #3842 r2 P2).
    services.pestInitialRoach ? compactServiceInterestPart(publicQuoteRoachDisplayName('regular_standalone')) : null,
    services.bedBug ? 'Bed Bug' : null,
    services.rodentInspection ? 'Rodent Inspection' : null,
  ]);
}

async function renderTemplate(templateKey, vars, context = {}) {
  try {
    if (typeof smsTemplatesRouter.getTemplate === 'function') {
      const body = await smsTemplatesRouter.getTemplate(templateKey, vars, context);
      if (body) return body;
    }
  } catch { /* fall through */ }
  return null;
}

async function sendQuoteRequestEmail({
  lead,
  email,
  firstName,
  requestedServices,
  propertyAddress,
  priceSummary,
  nextStepSummary,
  bookingUrl,
}) {
  if (!email || !sendgrid.isConfigured()) return { skipped: true };
  try {
    return await EmailTemplateLibrary.sendTemplate({
      templateKey: 'quote.request_received',
      to: email,
      payload: {
        first_name: firstName || 'there',
        requested_services: requestedServices || 'Service quote',
        property_address: propertyAddress || '',
        price_summary: priceSummary || '',
        next_step_summary: nextStepSummary || 'Our team will review the request and follow up if anything needs clarification.',
        booking_url: bookingUrl || '',
        support_phone: WAVES_SUPPORT_PHONE_DISPLAY,
      },
      recipientType: 'lead',
      recipientId: lead?.id || null,
      triggerEventId: `quote_request_received:${lead?.id || email}`,
      idempotencyKey: lead?.id ? `quote.request_received:${lead.id}` : null,
      categories: ['quote_request', 'quote_request_received'],
    });
  } catch (e) {
    logger.error(`[public-quote] quote request email failed for lead ${lead?.id || 'unknown'}: ${e.message}`);
    return { skipped: true, error: e.message };
  }
}

// The service keys /calculate accepts in its `services` map — hoisted to
// module scope (and exported) so the public MCP `how_to_request_quote` tool
// documents the exact same list instead of a divergent copy.
// Manual-quote reasons that park a RESIDENTIAL quote pending a property
// confirmation (lot / turf / unit). They share the customer-facing
// "outdoor area needs a quick confirmation" copy and must not be labelled
// commercial in the office bell (GH codex P2 on #3839).
const RESIDENTIAL_VERIFICATION_REASONS = new Set([
  'lot_size_requires_verification',
  'home_size_above_public_limit',
  'flea_home_over_4000_sqft_review',
  // A home above the pest footprint table whose story count no record confirms (the engine's own review reason).
  'stories_estimated',
  'mosquito_treatable_area_unverified',
  'unit_in_multi_unit_building',
  'low_confidence_turf_requires_field_verification',
  'unknown_grass_type_priced_st_augustine',
  'lawn_v13_bahia_no_program',
]);
// The RESIDENTIAL Tree & Shrub open-parcel holds (Codex #6398 r22): a
// lot-inferred bed with no server-trusted footprint, or a footprint over
// half the lot, parks the line via manualReviewReasons. Without this leg the
// 202 told the homeowner "Commercial properties require a manual quote" and
// the office bell filed the lead as commercial. The commercial program
// raises the same reason strings and keeps the commercial copy, so the
// classification reads the parked line's service, not the reason alone.
const OPEN_PARCEL_BASIS_REASONS = new Set([
  'open_parcel_basis_unconfirmed_footprint',
  'open_parcel_basis_footprint_over_half_lot',
]);
// The pricer appends bed_area_at_or_above_8000 BEFORE the open-parcel
// reasons, and quoteRequiredReason reads only manualReviewReasons[0], so the
// classification scans the parked line's whole reason list (Codex #6398 r23).
function isResidentialVerificationHold(reason, manualQuoteLine) {
  if (RESIDENTIAL_VERIFICATION_REASONS.has(reason)) return true;
  if (String(manualQuoteLine?.service || '').startsWith('commercial_')) return false;
  const reasons = Array.isArray(manualQuoteLine?.manualReviewReasons) ? manualQuoteLine.manualReviewReasons : [];
  return OPEN_PARCEL_BASIS_REASONS.has(reason) || reasons.some((r) => OPEN_PARCEL_BASIS_REASONS.has(r));
}
// Plain-English labels for admin Bell notifications so internal snake_case
// hold keys never surface in the owner's feed (owner ruling 2026-12-07).
const RESIDENTIAL_VERIFICATION_LABELS = Object.freeze({
  low_confidence_turf_requires_field_verification: 'needs yard size check',
  lot_size_requires_verification: 'needs lot size check',
  home_size_above_public_limit: 'home size above calculator limit',
  flea_home_over_4000_sqft_review: 'home over 4,000 sq ft',
  stories_estimated: 'story count needs check',
  mosquito_treatable_area_unverified: 'needs outdoor area check',
  unit_in_multi_unit_building: 'condo or multi-unit home',
  unknown_grass_type_priced_st_augustine: 'grass type needs check',
  lawn_v13_bahia_no_program: 'Bahia grass needs manual review',
  open_parcel_basis_unconfirmed_footprint: 'needs home footprint check',
  open_parcel_basis_footprint_over_half_lot: 'needs planting-bed area check',
});
function residentialVerificationLabel(reason) {
  const key = String(reason || '').trim();
  if (!key) return 'needs property check';
  return RESIDENTIAL_VERIFICATION_LABELS[key] || key.replace(/_/g, ' ');
}

const PUBLIC_QUOTE_SERVICE_KEYS = [
  'pest', 'oneTimePest', 'lawn', 'mosquito', 'termite', 'rodentBait', 'treeShrub', 'palm',
  'flea', 'stinging', 'rodentTrapping', 'exclusion', 'sanitation',
  'trenching', 'preSlab', 'oneTimeLawn', 'dethatching', 'plugging', 'topDressing',
  'lawnPestControl', 'bedBug',
  // Rodent Inspection: flat $75, instant on the website (owner ruling
  // 2026-08-29, quote-to-estimate alignment C2).
  'rodentInspection',
  // One-time mosquito: priced by treatable lot area from the lookup
  // (service-menu phase 2, 2026-09-03).
  'oneTimeMosquito',
];
// Engine keys a keyed catalog request expands to but the site may NEVER
// compose directly: the standalone cockroach package (cockroach_control →
// pestInitialRoach, owner ruling 2026-09-03) is instant only while the
// catalog row AND the live display count still describe the two-treatment
// package, and only the keyed path runs those checks
// (publicSelectableService → requestMatchesCatalogRow). A direct body is
// stripped of them before anything reads `services` (pre-push codex P0).
const KEYED_ONLY_SERVICE_KEYS = ['pestInitialRoach', 'fireAnt', 'areaAddOns'];

function publicDraftExtraLineFields(item) {
  const preserveKnobs = item?.pricingKnobs
    && (item.service === 'plugging' || item.service === 'area_addon' || item.service === 'area_addon_fire_ant_yard');
  return {
    ...(item?.addOnKey ? { addOnKey: item.addOnKey } : {}),
    ...(item?.visitContext ? { visitContext: item.visitContext } : {}),
    ...(item?.pluggingV2 === true ? { pluggingV2: true } : {}),
    ...(preserveKnobs ? { pricingKnobs: item.pricingKnobs } : {}),
  };
}

function applyTurfV2KeyedServices(engineInput, services) {
  if (services.fireAnt) {
    engineInput.services.fireAnt = {};
  }
  if (Array.isArray(services.areaAddOns) && services.areaAddOns.some((e) => e?.key === 'web_sweep')) {
    engineInput.services.areaAddOns = [{ key: 'web_sweep' }];
    engineInput.services.areaAddOnVisit = 'standalone';
  }
}
function dropKeyedOnlyServices(bodyServices) {
  if (!bodyServices || typeof bodyServices !== 'object') return bodyServices;
  if (!KEYED_ONLY_SERVICE_KEYS.some((k) => k in bodyServices)) return bodyServices;
  const out = { ...bodyServices };
  for (const k of KEYED_ONLY_SERVICE_KEYS) delete out[k];
  return out;
}

// Light (4x/quarterly) is retired for new sales (owner directive
// 2026-09-24) — reject it (and any other hidden/unknown tier) at this
// public, unkeyed boundary too, mirroring property-lookup-v2.js's builder
// validation (which only protects the admin/property-lookup path). Absent
// stays absent (the engine's own 'enhanced' default runs); a PRESENT but
// hidden tier is refused rather than silently priced — codex P1 pre-push:
// this route used to forward services.treeShrub.tier unchanged, so an
// unkeyed request could still persist a fresh Light quote after retirement.
// Shared chokepoint (codex P1 round 2 pre-push): isSellableTreeShrubTier
// (pricing-engine/retired-sale-catalog.js), never a locally hand-rolled
// hidden-flag check — the next tier retirement is one edit there, not one
// per file. Extracted so it's directly unit-testable without a full HTTP
// harness.
function publicQuoteTreeShrubTierRejection(tier) {
  // Absent means undefined/null/blank-after-trim ONLY (codex P0 round 4):
  // `String(tier || '')` used to coerce EVERY other type first, so an array
  // like ['standard'] stringified into the valid string 'standard' and
  // slipped past the deliberately type-strict allowlist below, while
  // present-but-falsy values (false, 0) coerced to '' and were wrongly
  // treated as absent instead of refused. Pass the RAW value through —
  // isSellableTreeShrubTier's own normalizedTierKey already rejects any
  // non-string type outright, so a garbage type (array/object/boolean/
  // number) reaches the SAME "not sellable" refusal a bad string gets.
  if (tier === undefined || tier === null) return null;
  if (typeof tier === 'string' && tier.trim() === '') return null;
  if (!isSellableTreeShrubTier(tier)) {
    return 'Tree & Shrub program must be standard or enhanced.';
  }
  return null;
}

// The tier /calculate forwards to the engine once the rejection above has
// passed: absent (undefined / null / blank-after-trim) stays ABSENT so the
// engine's own default runs. A whitespace-only tier used to be forwarded
// verbatim and normalizeTreeShrubTier trimmed it to an empty key and threw
// `Unknown T&S tier` — a server error instead of Standard (codex r17 P2).
function publicQuoteTreeShrubTierInput(tier) {
  return typeof tier === 'string' && tier.trim() ? tier : undefined;
}

function parsePublicQuotePalmInput(palm) {
  const raw = palm?.palmCount;
  if (typeof raw !== 'number' && (typeof raw !== 'string' || raw.trim() === '')) {
    return { error: 'Please enter a whole number of palms between 1 and 200 for a palm injection assessment.' };
  }
  const palmCount = Number(raw);
  if (!Number.isInteger(palmCount) || palmCount < 1 || palmCount > 200) {
    return { error: 'Please enter a whole number of palms between 1 and 200 for a palm injection assessment.' };
  }
  return {
    value: {
      palmCount,
      ...(palm.treatmentType ? { treatmentType: palm.treatmentType } : {}),
      assessmentOnly: true,
    },
  };
}

const quoteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many quote requests. Please try again later.' },
});

const { deriveAddressUnverified, snapshotCoversAddress, recoverAddressUnverified, nextAddressUnverified, flagCoversAddress, countyRollAnswered, samePremiseDisplay, buildAddressVerdict, cleanVerdictCovers, contactPairLockKey, cachedAuditSuperseded, auditEvidenceAt } = require('../services/lead-address-unverified');

router.post('/calculate', quoteLimiter, async (req, res) => {
  try {
    // Honeypot (always on). /calculate is step 2 of the quote flow — the paid
    // property-lookup (step 1) carries the Turnstile check; here the cheap
    // pricing call just drops indiscriminate bots that filled the hidden field.
    if (isHoneypotTripped(req.body)) {
      logger.info('[public-quote] honeypot tripped — dropping calculate');
      return res.status(200).json({ ok: true });
    }
    const {
      leadId, firstName, lastName, email, phone, address, city, zip, homeSqFt: postedHomeSqFt,
      buildingSizeConfirmed,
      lotSqFt, lotSizeConfirmed, stories, propertyType, category, isCommercial, commercialSubtype,
      enriched, services: bodyServices, attribution,
    } = req.body || {};
    // A posted home size is a finite number or a numeric string. Anything else is no size and takes the 2,000 sq ft default: text
    // that is not a number, an infinite value, and a boolean, array or object (Number() would read true as 1 and [24000] as 24000).
    // It is never clamped to the ceiling, parked or stored.
    const homeSqFt = (typeof postedHomeSqFt === 'number' || typeof postedHomeSqFt === 'string') && Number.isFinite(Number(postedHomeSqFt))
      ? postedHomeSqFt
      : NaN;
    // Optional self-reported "How did you hear about us?" (+ the AI follow-up
    // prompt): fixed allowlist, unknown values silently dropped, never required.
    const wizardHeardAbout = heardAboutFromBody(req.body);
    // Keyed quote (C2): a catalog service_key expands SERVER-SIDE into the
    // exact engine request for that product (plus the few site-collected
    // options the engine needs, e.g. lawn grass type), so the site never
    // composes cadence/tier options and can never receive another product's
    // price. Resolved here; a selectable-but-not-instant key is answered as
    // quote-on-request AFTER contact validation, with the lead captured.
    const requestedServiceKey = String(req.body?.serviceKey ?? req.body?.service_key ?? '').trim().toLowerCase() || null;
    let keyedService = null;
    if (requestedServiceKey) {
      if (!/^[a-z0-9_]{1,80}$/.test(requestedServiceKey)) return res.status(400).json({ error: 'Unknown service.' });
      // publicSelectableService reads BOTH of the cockroach package's
      // authorities from the database (catalog row + persisted display
      // count) — never this process's engine constants.
      keyedService = await publicSelectableService(requestedServiceKey);
      if (!keyedService) return res.status(400).json({ error: 'Unknown service.' });
    }
    const keyedInstant = !!(keyedService && keyedService.instant && quoteServicesForKey(requestedServiceKey));
    // Keyed but not instant: no engine services — the request flows through
    // the standard manual-quote lifecycle on a synthetic quote-required estimate.
    // `let`: a keyed instant request demotes to quote-on-request right
    // before generateEstimate when the catalog row or the live display
    // config moved during the awaited lookups (see the re-check there).
    let keyedQuoteOnRequest = !!(keyedService && !keyedInstant);
    let services = keyedInstant ? mergeKeyedRequestOptions(quoteServicesForKey(requestedServiceKey), bodyServices)
      : (keyedQuoteOnRequest ? {} : dropKeyedOnlyServices(bodyServices));
    const normalizedAddress = normalizeLeadAddress({
      raw: address,
      line1: req.body.address_line1 || req.body.addressLine1,
      line2: req.body.address_line2 || req.body.addressLine2 || req.body.unit,
      city,
      state: req.body.state,
      zip,
      placeId: req.body.google_place_id || req.body.googlePlaceId,
      components: req.body.address_components || req.body.addressComponents,
    });
    // Inline street unit and dedicated unit field disagree — ambiguous, fail
    // closed like /api/booking/confirm rather than pick a door.
    if (normalizedAddress.unitConflict) {
      return res.status(400).json({ error: 'The street address and unit number disagree — please re-enter your address.' });
    }
    // Optional extra properties the visitor wants covered. Capture-only —
    // never priced by this route; each becomes a manual follow-up quote.
    const additionalProperties = normalizeWebAdditionalProperties(req.body, normalizedAddress.fullAddress);
    const quoteAddress = normalizedAddress.line1 || address;
    // Fall back to a ZIP lookup when neither the parsed address nor the client
    // supplied a city (free-text address with no Places pick). Feeds the lead,
    // customer, and existing-customer-update writes below.
    const quoteCity = normalizedAddress.city || city || zipToCity(normalizedAddress.zip) || '';
    const quoteState = normalizedAddress.state || 'FL';
    const quoteZip = normalizedAddress.zip || zip || '';
    const quoteFullAddress = normalizedAddress.fullAddress || [quoteAddress, quoteCity, [quoteState, quoteZip].filter(Boolean).join(' ')].filter(Boolean).join(', ');

    const contact = normalizeWebsiteQuoteContact({ firstName, lastName, email, phone });
    // Proper-case here (normalizeWebsiteQuoteContact only trims) so the leads
    // row written earlier in this request and the customer row are both
    // canonical — otherwise every quote like "CHARLES SANTIAGO" reintroduces raw
    // lead data after the backfill.
    // Cut once to the narrowest name column (50) so every later write — lead,
    // customer account, customer, newsletter, estimate, bell — sees one value.
    const contactFirstName = cutChars(normalizeContactName(contact.firstName), CONTACT_NAME_MAX);
    const contactLastName = cutChars(normalizeContactName(contact.lastName), CONTACT_NAME_MAX);
    const contactEmail = contact.email;
    const contactPhone = contact.phoneForStorage;
    const normalizedPhone = contact.phoneE164;

    if (!contactFirstName || !contactLastName || !contactEmail || !contactPhone || !quoteAddress) {
      return res.status(400).json({ error: 'Missing required contact or address fields.' });
    }
    // A keyed request always carries its product (quoteServicesForKey, or the
    // synthetic quote-on-request line) — only a site-composed body must name
    // at least one site-composable key.
    if (!keyedService && (!services || !PUBLIC_QUOTE_SERVICE_KEYS.some(k => services[k]))) {
      return res.status(400).json({ error: 'Select at least one service.' });
    }

    const ep = (enriched && typeof enriched === 'object') ? enriched : {};
    const commercialDetected = isPublicCommercialQuote({
      propertyType,
      category,
      isCommercial,
      commercialSubtype,
    }, ep);
    // Commercial auto-pricing is no-size-cap (owner directive 2026-06-28), so a
    // large commercial building/lot must NOT be clamped to the residential
    // 20k/200k ceilings before pricing — that would underquote it. Keep a sane
    // floor + a high overflow guard for commercial; residential is unchanged.
    const HOME_CAP = commercialDetected ? 5_000_000 : 20000;
    const LOT_CAP = commercialDetected ? 50_000_000 : 200000;
    const sqft = Math.max(500, Math.min(HOME_CAP, Number(homeSqFt) || 2000));
    // A residential home bigger than the public calculator's ceiling is never priced as the truncated size: pest keeps rising with
    // the footprint (owner 2026-11-26), so a 24,000 sq ft two-story clamped to 20,000 would quote a 10,000 sq ft footprint. A posted
    // size above the ceiling goes to the team for a hand price instead, WHATEVER the quote asks for: a lawn-only quote that stored
    // the truncated size would hand it to pest the day pest is added to that estimate.
    const homeSizeAbovePublicLimit = !commercialDetected && Number(homeSqFt) > HOME_CAP;
    // ONE resolved size for everything this quote stores or prices from: the engine input, the exclusion line and the lead's extracted data.
    // The size kept for the team is bounded at ten times the public ceiling (200,000 sq ft): a junk value such as 1e300 is finite, so
    // without the bound it would reach the price arithmetic (prices that overflow and store as null) and the integer size columns.
    const resolvedHomeSqFt = homeSizeAbovePublicLimit ? Math.min(Number(homeSqFt), HOME_CAP * 10) : sqft;
    // Resolve the TRUSTED lot once (lookup-measured or customer-confirmed) and use
    // it for BOTH the measured flag AND the lot fed to the engine — otherwise we
    // could mark the lot measured off enriched.lotSqFt while still pricing off the
    // stale/synthetic top-level value. When there's no trusted lot, fall back to
    // the synthetic sqft×4 default: lot-derived commercial lawn/tree still estimate
    // off it, but commercial mosquito reads lotSizeMeasured and stays manual.
    // SERVER-SIDE lookup profile, hoisted above the lot resolution so both
    // the lot-trust check here and the turf forwarding below read the same
    // trusted record (GH codex P1 on #3626). The cache key is the SAME
    // normalized street-only parcel address step 1 used
    // (public-property-lookup's parcelLookupAddress), rebuilt from THIS
    // request's normalizedAddress — never the raw `address` field alone,
    // which a crafted request could point at a different cached property
    // than the structured fields the quote stores (pre-push codex P0 r2).
    const parcelLookupAddress = normalizedAddress.line2
      ? formatAddress({
        line1: normalizedAddress.line1,
        city: normalizedAddress.city,
        state: normalizedAddress.state,
        zip: normalizedAddress.zip,
      })
      : (normalizedAddress.fullAddress || String(address || '').trim());
    let trustedTurf = {};
    let trustedRecord = null;
    let trustedProfileFound = false;
    // When the cached profile was saved (property_lookup_cache): a cache-only
    // re-read obtains no NEW evidence, so its county audit is only as fresh
    // as this stamp (see the staff-verdict check below).
    let trustedProfileCachedAt = null;
    const { performPropertyLookup, countyCeilingStillValid } = require('./property-lookup-v2');
    if (parcelLookupAddress) {
      try {
        // Scope decision: lookup-callers.js (public_quote: customer surface, never suite sizing).
        const { lookupOptionsFor } = require('../services/property-lookup/lookup-callers');
        const serverLookup = await performPropertyLookup(parcelLookupAddress, lookupOptionsFor('public_quote', { cacheOnly: true, persist: false }));
        if (serverLookup?.enriched) {
          trustedTurf = serverLookup.enriched;
          trustedRecord = serverLookup.propertyRecord || null;
          trustedProfileFound = true;
          trustedProfileCachedAt = auditEvidenceAt(serverLookup);
        }
      } catch (turfErr) {
        logger.warn(`[public-quote] server-side turf re-read failed — pricing without turf figures: ${turfErr.message}`);
        trustedTurf = {};
      }
    }
    // County roll could not vouch for the typed house number — carried on
    // the lead for the callback (see deriveAddressUnverified). Never
    // changes the price: the profile the engine priced from is unchanged.
    // The prior server-written flag on the visitor's OWN lead row (the
    // lookup stage persisted it; so does every /calculate) — ownership-
    // predicated (id + typed email, the same proof the UPDATE below uses),
    // only when the snapshot is for this address, and only the server-
    // written key (after a /calculate the snapshot's `enriched` is the
    // client's own submission — pre-push audit P1). It answers two cases:
    // the cache-only re-read misses when the lookup found an audit but no
    // record to cache (the missing-house-number case itself — codex r1
    // P1), and a GIS outage on a recalculation must not erase an earlier
    // authoritative warning (codex r5 P1).
    let priorAddressUnverified = null;
    // The clean evidence's ORIGINAL timestamp, carried onto the published
    // verdict so a recovered clean verdict never outranks a flag committed
    // after it (pre-push audit P1). Declared before the reconciliation
    // that assigns it.
    let cleanEvidenceAt = null;
    // The lookup stage's server-owned CLEAN verdict for this premise: it
    // stands in for a roll answer this run could not get (record-less
    // clean lookups are never cached) and supersedes every older warning
    // (pre-push audit P1).
    let leadCleanVerdict = false;
    // The own lead is read by id alone: this recovers a NEGATIVE verdict
    // (a flag can only withhold the handoff, never grant it), so a visitor
    // who corrected their email between the stages keeps the roll's
    // warning for the same judged address (codex r13 P1). The flag's own
    // stamped address still has to cover this request.
    if (leadId) {
      try {
        const own = await db('leads')
          .where({ id: leadId })
          .whereNull('deleted_at')
          .first('extracted_data');
        const snapshot = typeof own?.extracted_data === 'string' ? JSON.parse(own.extracted_data) : own?.extracted_data;
        // The own lead's clean verdict is NOT taken on its own: it joins the
        // contact-pair reconciliation below, where the newest evidence wins
        // by timestamp (pre-push audit P1).
        // Both checks: the snapshot's address (older flags carry no stamp)
        // AND the flag's own stamped address (a re-attach may have rewritten
        // the snapshot's address already).
        if (snapshot && snapshotCoversAddress(snapshot, normalizedAddress)) {
          const recovered = recoverAddressUnverified(snapshot);
          if (recovered && flagCoversAddress(recovered, normalizedAddress)) priorAddressUnverified = recovered;
        }
      } catch (snapErr) {
        logger.warn(`[public-quote] lookup-stage snapshot re-read failed — prior address flag not recovered: ${snapErr.code || snapErr.name || 'error'}`);
      }
    }
    // No prior flag on the lead row (a repeat lookup minted a fresh one):
    // a publication a FLAGGED run withdrew for this visitor still carries
    // the verdict — both contact factors plus the complete premise, the
    // same proof the withdrawal itself required (pre-push audit P1).
    // Earlier LEAD rows for the same contact pair and premise (a lookup
    // abandoned before /calculate leaves neither draft nor publication):
    // their flags carry over unless a newer clean verdict for the premise
    // supersedes them (pre-push audit P1).
    if (contactEmail && contactPhone) {
      try {
        const phoneTen = String(contactPhone).replace(/\D/g, '').slice(-10);
        const rows = phoneTen ? await db('leads')
          .whereNull('deleted_at')
          .whereRaw('LOWER(email) = ?', [String(contactEmail).toLowerCase().trim()])
          .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneTen])
          .whereRaw("(extracted_data->'address_unverified' IS NOT NULL OR extracted_data->'address_verdict' IS NOT NULL)")
          .select('id', 'extracted_data') : [];
        const parseSnap = (row) => (typeof row.extracted_data === 'string' ? (() => { try { return JSON.parse(row.extracted_data); } catch { return null; } })() : row.extracted_data);
        const snapshots = rows.map(parseSnap).filter(Boolean);
        // The visitor's OWN lead (leadId) is judged on the unit-insensitive
        // premise alone: a street-only intake that staff confirmed carries
        // the same incomplete locality on its clean verdict, and the strict
        // cross-lead rule would ignore it (codex r17 P1). Other leads still
        // need the complete locality.
        const newestClean = rows
          .map((row) => ({ own: String(row.id) === String(leadId || ''), snap: parseSnap(row) }))
          .filter(({ own, snap }) => snap && cleanVerdictCovers(snap, normalizedAddress, { requireLocality: !own }))
          .map(({ snap }) => Date.parse(snap.address_verdict?.at || '') || 0)
          .reduce((max, at) => Math.max(max, at), 0);
        // The clean verdict counts only when it is newer than EVERY matching
        // flag — a clean lookup followed by a flagged one and an outage must
        // end flagged (pre-push audit P1).
        // Cross-lead flags must be STAMPED with their premise: an unstamped
        // (older) flag on another lead for the same contact proves nothing
        // about this address (pre-push audit P1).
        // The own lead's flag (recovered above, possibly unstamped) joins
        // the reconciliation as a candidate.
        const matchingFlags = snapshots
          .map((snap) => recoverAddressUnverified(snap))
          .filter((flag) => flag && flag.address_line1 && flagCoversAddress(flag, normalizedAddress));
        if (priorAddressUnverified) matchingFlags.push(priorAddressUnverified);
        const newestFlag = matchingFlags.map((flag) => Date.parse(flag.flagged_at || '') || 0).reduce((max, at) => Math.max(max, at), 0);
        if (newestClean && newestClean > newestFlag) {
          leadCleanVerdict = true;
          priorAddressUnverified = null;
          cleanEvidenceAt = new Date(newestClean).toISOString();
        } else if (matchingFlags.length) {
          leadCleanVerdict = false;
          priorAddressUnverified = matchingFlags.sort((a, b) => (Date.parse(b.flagged_at || '') || 0) - (Date.parse(a.flagged_at || '') || 0))[0];
        }
      } catch (leadErr) {
        logger.warn(`[public-quote] contact-pair lead flag re-read failed: ${leadErr.code || leadErr.name || 'error'}`);
      }
    }
    if (!priorAddressUnverified && !leadCleanVerdict && contactEmail && contactPhone) {
      try {
        const rows = await db('estimates')
          .where({ source: 'quote_wizard' })
          .whereNotNull('archived_at')
          .whereRaw('LOWER(customer_email) = ?', [String(contactEmail).toLowerCase().trim()])
          .whereRaw("right(regexp_replace(COALESCE(customer_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [String(contactPhone).replace(/\D/g, '').slice(-10)])
          // No row cap: the premise match runs in code, and a cap applied
          // first could hide the one matching row behind newer unrelated
          // premises for the same contact pair (codex r6 P2).
          .whereRaw("estimate_data->'addressUnverifiedFlag' IS NOT NULL")
          .orderBy('updated_at', 'desc')
          .select('address', db.raw("estimate_data->'addressUnverifiedFlag' as flag"), db.raw("estimate_data->'proposal'->>'propertyAddress' as proposal_address"));
        // Judged on the CUSTOMER-FACING premise (a commercial proposal's
        // editable propertyAddress over the immutable base column), as the
        // withdrawal judges it, and the recovered flag itself must cover the
        // requested premise — a run for A must not inherit B's stored flag
        // (codex r48 P1).
        const { customerFacingPremise } = require('../services/website-quote-withdrawal');
        const match = rows.find((row) => samePremiseDisplay(customerFacingPremise(row), quoteFullAddress, { requireLocality: true }));
        if (match) {
          const recovered = recoverAddressUnverified({ address_unverified: match.flag });
          if (recovered && (!recovered.address_line1 || flagCoversAddress(recovered, normalizedAddress))) priorAddressUnverified = recovered;
        }
      } catch (withdrawnErr) {
        logger.warn(`[public-quote] withdrawn-publication flag re-read failed: ${withdrawnErr.code || withdrawnErr.name || 'error'}`);
      }
    }
    // A staff confirmation (a clean verdict newer than every flag, stamped
    // on the lead by the estimate revise) outranks the CACHED county audit
    // it was given in answer to: the cache-only re-read above obtained no
    // new evidence, so deriving a fresh flag from it would undo the
    // confirmation on the next recalculation (pre-push audit P1). Only a
    // profile cached AFTER the clean verdict may flag again.
    const profileEvidence = trustedProfileFound && !cachedAuditSuperseded({
      leadCleanVerdict, profileFound: trustedProfileFound, cachedAt: trustedProfileCachedAt, cleanEvidenceAt,
    });
    let addressUnverified = nextAddressUnverified({
      enriched: profileEvidence ? trustedTurf : null,
      profileFound: profileEvidence,
      prior: leadCleanVerdict ? null : priorAddressUnverified,
      evidenceAt: trustedProfileCachedAt,
    });
    // Did the county roll answer on THIS run (or, for this premise, on the
    // lookup stage)? Only an answer may clear a marker an existing draft
    // already carries (see the draft refresh).
    let rollAnsweredThisRun = (profileEvidence && countyRollAnswered(trustedTurf)) || leadCleanVerdict;
    // Set when an existing draft's own addressUnverified marker was carried
    // over under its row lock (a repeat lookup minted a NEW lead, so the
    // lead-level recovery above could not see it) — the handoff is then
    // withheld exactly as for a fresh flag (pre-push audit P1).
    let draftAddressBlockCarried = false;
    // The draft upsert is where an existing draft's block is carried and
    // reconciled; if that transaction fails (a deadlock, a setup-fee
    // write) the carry never ran, and the draft may be the ONLY carrier
    // of a block — the handoff is withheld rather than minted against an
    // unreconciled verdict (codex r27 P1).
    let draftReconcileFailed = false;
    // The structured audit carried with it, to land on the CURRENT lead
    // (a repeat lookup's new row was saved without it).
    let carriedAddressFlag = null;
    // Re-reconciled right before a draft verdict is PERSISTED (codex r20
    // P1): a flagged lookup that committed after this run's contact-pair
    // reconciliation released its lock must not be overwritten by this
    // run's clean marker. Under the contact-pair lock: the newest matching
    // flag newer than this run's clean evidence, else null.
    const draftVerdictLock = async (trx) => {
      if (contactEmail && contactPhone) {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['address-verdict', contactPairLockKey(contactEmail, contactPhone)]);
      }
    };
    // Two-way (codex r23 P1): returns { newerFlag } when a matching flag
    // committed after this run's clean evidence, { newerClean } when a
    // clean verdict committed after every matching flag (and after this
    // run's own flag), else {}.
    // `carriedFlag`: a block this run carried from the draft row (no
    // fresh audit flag of its own) is judged the same way, so a clean
    // verdict newer than it reads as { newerClean } too.
    const reconcileUnderLock = async (trx, { carriedFlag = null } = {}) => {
      if (!contactEmail || !contactPhone) return {};
      const { loadContactVerdicts, reconcileVerdictPrecedence } = require('../services/lead-address-unverified');
      // ONE shared read + decision with the lookup stage (codex r44 P2).
      const verdicts = await loadContactVerdicts(trx, { email: contactEmail, phone: contactPhone, premise: normalizedAddress, ownLeadId: lead?.id || null });
      return reconcileVerdictPrecedence({
        verdicts,
        blocked: addressUnverified || carriedFlag || null,
        extraFlags: [addressUnverified, carriedFlag].filter(Boolean),
        cleanAt: Math.max(
          Date.parse(cleanEvidenceAt || '') || 0,
          rollAnsweredThisRun ? (Date.parse(trustedProfileCachedAt || '') || 0) : 0,
        ),
      });
    };
    if (addressUnverified) {
      // Stamp the judged address on a freshly derived flag (a recovered
      // prior flag already carries its own).
      if (!addressUnverified.address_line1) {
        Object.assign(addressUnverified, {
          address_line1: String(normalizedAddress.line1 || '').trim() || null,
          city: String(normalizedAddress.city || '').trim() || null,
          state: String(normalizedAddress.state || '').trim().toUpperCase().slice(0, 2) || null,
          zip: (String(normalizedAddress.zip || '').match(/\d{5}/) || [''])[0] || null,
        });
      }
      logger.info(`[public-quote] county roll could not match the typed house number (${addressUnverified.county || 'county unknown'}) — lead flagged address_unverified`);
    }
    // A lot the lookup itself flagged verify-first (the condo unit-lot flag:
    // a per-unit folio carrying the association's parcel — GH codex P1 on
    // #3626; or any weak lot evidence) is NOT a measured lot on this
    // no-review-lane path. The measured VALUE comes from the SERVER profile,
    // never ep.lotSqFt — the client payload pricing a lot it attests itself
    // is the same manipulation vector as the turf P0 on #3622, and a cache
    // miss must fail to "unmeasured", not to the client's number (pre-push
    // codex P0). The customer-confirmed leg still wins — a hand-entered lot
    // is an explicit override. Canonical read: lookupDimensionIsTrustworthy.
    // Two DISTINCT verdicts (pre-push codex P0 r2/r3 + P1):
    //   lotVerifyFlagged — a returned profile whose lot the lookup flagged
    //     verify-first. Only this parks lot-priced services below; an
    //     ordinary cache miss keeps the synthetic-lot fallback for lot-derived
    //     lawn / tree lines, while every mosquito line (recurring, one-time,
    //     commercial) reads lotSizeMeasured in the engine and routes to
    //     review on it (owner ruling 2026-09-03).
    //   The measured VALUE is server-or-confirmed ONLY — the posted
    //     lotSqFt never reaches pricing without lotSizeConfirmed, so a
    //     caller cannot select rodent-bait brackets by attesting a lot.
    const lotVerifyFlagged = trustedProfileFound && !lookupDimensionIsTrustworthy(trustedTurf, 'lotSqFt');
    // The condo-scope flag says the lot measures the WRONG THING (shared
    // development), so scope-derived estimates (satellite turf, bed area)
    // are wrong-scope too. A GENERIC lot flag (two sources disagree) only
    // impugns the number — an independent vision turf measurement stays
    // valid there (GH codex P2), so only the scoped flag suppresses it.
    const condoScopeLotFlag = lotVerifyFlagged
      && Array.isArray(trustedTurf.fieldVerifyFlags)
      && trustedTurf.fieldVerifyFlags.some((f) => f && f.field === 'lotSize' && f.scope === 'unit_parcel');
    // The channel distinction is the REQUEST CONTRACT, never cache state
    // (pre-push P0 r5 + GH P0 r6: the cache is global with a 180-day TTL,
    // so keying on trustedProfileFound made an unchanged direct-API request
    // price differently depending on whether anyone else had looked the
    // address up). Wizard requests carry the `enriched` payload; the
    // documented direct-API shape (public-mcp how_to_request_quote) does
    // not, and keeps its legacy posted-lotSqFt engine-fallback role:
    // never "measured", never persisted, commercial mosquito still manual —
    // while the lot-flag park below still applies uniformly (a flagged
    // condo parks on every channel; that protection is this PR's point).
    const wizardShaped = !!(enriched && typeof enriched === 'object');
    const realLotSqFt = resolveRealLotSqFt({
      enrichedLotSqFt: wizardShaped && trustedProfileFound && !lotVerifyFlagged
        && Number(trustedTurf.lotSqFt) > 0
        ? trustedTurf.lotSqFt
        : null,
      lotSqFt,
      lotSizeConfirmed,
    });
    const lotSizeMeasured = realLotSqFt != null;
    // Wizard requests: server values govern absolutely — a flagged or
    // profile-less lot falls to the sqft×4 synthetic (a request-controlled
    // number must not select rodent-bait brackets past the server's own
    // record — codex P0 r3).
    const engineFallbackLot = !wizardShaped && Number(lotSqFt) > 0
      ? Number(lotSqFt)
      : resolvedHomeSqFt * 4;
    const lot = Math.max(500, Math.min(LOT_CAP, realLotSqFt ?? engineFallbackLot));
    // DB-safe measured value for the customers.lot_sqft writes below — a
    // public confirmed value like 1e100 would overflow the integer column
    // and fail the insert, dropping the quote's customer linkage (codex
    // P1). Synthetic fallbacks still persist as null.
    // Only a MEASURED or CONFIRMED lot reaches customers.lot_sqft on every
    // channel. The direct-API legacy leg (an unconfirmed posted lotSqFt
    // persisted as the customer's lot) is gone: customer-pricing-ai reads
    // customers.lot_sqft as a trusted measurement and prices mosquito from
    // it without lotSizeMeasured:false, so persisting the value the quote
    // just refused to price would have re-surfaced it as a one-tap
    // cross-sell price (GH codex P1 on #3839). customers has no lot
    // provenance column, so the unverified value is simply not promoted.
    const persistLotSource = realLotSqFt;
    const persistLotSqFt = persistLotSource != null
      ? Math.round(Math.max(500, Math.min(LOT_CAP, persistLotSource)))
      : null;

    // Greenlit 2026-04-18: enriched property features (pool/cage, shrub/tree
    // density, landscape complexity, near-water) flow into the
    // pricing engine so public quotes match what admin /estimate would price.
    // Same per-visit modifiers as admin (pool cage size defaults to medium:
    // small +$5, medium +$8, large +$12, oversized +$18; moderate shrubs/trees
    // are baseline $0 — see constants.js PEST.additionalAdjustments). The customer still
    // sees a ±5% range (variance_low/high below) so AI misclassification has
    // headroom. Zero retroactive impact: no quote_wizard leads existed when
    // this landed.
    // The website estimator's confirm step seeds homeSqFt to a synthetic 2,000 default when the
    // lookup didn't measure the building. Commercial PEST prices
    // off the BUILDING footprint (not lot-derivable), so flag whether we have a
    // MEASURED building size — priceCommercialPest falls back to a manual quote
    // when false rather than auto-pricing off the synthetic default. (Residential
    // and commercial lawn/tree ignore this flag.)
    // Commercial pest prices off the building FOOTPRINT. Resolve a real footprint
    // with correct per-source semantics — footprintSqFt/buildingSqFt are already
    // a footprint; homeSqFt/livingArea (and a user-CONFIRMED client homeSqFt) are
    // living area ÷ stories (mirrors resolvePestFootprint + livingAreaToFootprint).
    // Only the untouched synthetic 2,000 confirm default leaves this null → manual.
    const storiesNum = Math.max(1, Math.min(3, Number(stories) || Number(ep.stories) || 1));
    const livingAreaFootprint = (v) => Math.max(1, Math.round(Number(v) / storiesNum));
    const realFootprintSqFt = (() => {
      // A CONFIRMED building size (lookup-seeded, then possibly hand-corrected on
      // the confirm step) wins over the enriched measurement — the customer may
      // have corrected a stale lookup value (e.g. 5,000 → 20,000 sq ft).
      if (buildingSizeConfirmed === true && Number(homeSqFt) > 0) return livingAreaFootprint(homeSqFt);
      if (Number(ep.footprintSqFt) > 0) return Number(ep.footprintSqFt);
      if (Number(ep.buildingSqFt) > 0) return Number(ep.buildingSqFt);
      if (Number(ep.homeSqFt) > 0) return livingAreaFootprint(ep.homeSqFt);
      if (Number(ep.livingAreaSqFt) > 0) return livingAreaFootprint(ep.livingAreaSqFt);
      return null;
    })();
    const buildingSizeMeasured = realFootprintSqFt != null;
    const treeShrubFootprintSqFt = trustedTreeShrubFootprintSqFt(trustedTurf, trustedRecord);
    // No home size was posted (the 2,000 default is about to be substituted) and the server's own lookup measured a residential
    // home. Both fields are set here, never read from the body, and are read only by the services that size on the home's total
    // living area (flea, bed bug, rodent guarantee: resolveWholeHomeSize; the cockroach treatment prices on the ground-floor
    // footprint and never reads them), so they are set whatever the request asks for; nothing else changes.
    // The wizard's untouched confirm-step placeholder (a wizard-shaped request, exactly 2,000, buildingSizeConfirmed not true) is the
    // default too, never a customer-supplied size; a confirmed 2,000 sq ft home is genuine, and a direct API caller's explicit size
    // (no enriched profile) is always genuine.
    const homeSizeIsDefault = !(Number(homeSqFt) > 0) || (wizardShaped && buildingSizeConfirmed !== true && Number(homeSqFt) === 2000);
    const fleaMeasuredHomeSqFt = !commercialDetected && homeSizeIsDefault
      ? trustedFleaHomeSqFt(trustedTurf, trustedRecord)
      : null;
    // Pest above the 5,500 sq ft table (owner 2026-11-26, new quotes): the price rises with the footprint, the living area over
    // the stories, so the story count sets it. The count the engine gets (storiesNum) is the body's, as before: the wizard
    // echoing a lookup, or anything a direct caller typed. Above the table it is a known count only when the server's own
    // lookup vouches for the same number, and a count the lookup's AI found names its evidence (storyCountHasEvidence).
    // Otherwise storiesSource 'default' puts the engine's stories_estimated review on the pest line and the quote goes to the
    // team. The mark is set whatever the services, so pest added to this draft later is held too. A home above the 20,000 sq ft
    // ceiling is already held for the team under its own reason.
    const lookupVouchesForStories = lookupStoriesAreTrusted(trustedTurf, trustedRecord)
      && (trustedTurf.storiesSource !== 'ai' || require('../services/estimator-engine/draft-builder').storyCountHasEvidence(trustedRecord))
      && Number(trustedTurf.stories) === storiesNum;
    const storiesUnknownAboveTable = !commercialDetected && !homeSizeAbovePublicLimit
      && resolvedHomeSqFt > Number(pricingConstants.PEST.aboveTableStartSqFt) && !lookupVouchesForStories;
    let engineInput = {
      // The posted size itself when it is above the ceiling (that quote parks for a hand price): a stored draft re-priced later by
      // staff reads the real size, never the clamped one.
      homeSqFt: resolvedHomeSqFt,
      ...(fleaMeasuredHomeSqFt ? { fleaMeasuredHomeSqFt, homeSqFtIsDefault: true } : {}),
      // Tree & Shrub open-parcel basis: the server-measured footprint, never
      // the body's homeSqFt; absent → the pricer parks the lot-based line.
      ...(treeShrubFootprintSqFt != null ? { treeShrubFootprintSqFt } : {}),
      treeShrubFootprintTrusted: treeShrubFootprintSqFt != null,
      // For COMMERCIAL, pass the resolved footprint explicitly (resolvePestFootprint
      // reads footprintSqFt BEFORE homeSqFt, so the synthetic confirm default can't
      // win and there's no double ÷-stories). Residential is unchanged.
      ...(commercialDetected && realFootprintSqFt != null ? { footprintSqFt: realFootprintSqFt } : {}),
      buildingSizeMeasured,
      // True only for a REAL (lookup-measured or customer-confirmed) lot; when
      // absent we still pass the synthetic lot (sqft × 4, below) so lot-derived
      // commercial lawn/tree can estimate, but commercial mosquito reads this flag
      // and falls back to manual rather than auto-pricing a fabricated area.
      lotSizeMeasured,
      stories: storiesNum,
      ...(storiesUnknownAboveTable ? { storiesSource: 'default' } : {}),
      lotSqFt: lot,
      propertyType: commercialDetected ? 'commercial' : (propertyType || ep.propertyType || 'Single Family'),
      category: category || ep.category || null,
      isCommercial: commercialDetected,
      commercialSubtype: commercialSubtype || ep.commercialSubtype || null,
      features: {
        ...websiteCageFeatures(ep, trustedTurf),
        shrubs: (ep.shrubDensity || ep.shrubs || '').toString().toLowerCase() || undefined,
        trees: (ep.treeDensity || ep.trees || '').toString().toLowerCase() || undefined,
        complexity: (ep.landscapeComplexity || ep.complexity || '').toString().toLowerCase() || undefined,
        nearWater: websiteNearWaterBool(ep, trustedTurf),
      },
      // Yard-touching water / dock evidence for Mosquito (+10% flat across all
      // channels, owner 2026-12-01 "mosquito flat 10"). Server lookup wins
      // atomically when present; falls back to the posted profile.
      ...websiteWaterSignals(ep, trustedTurf),
      services: {},
    };
    // Only accept non-empty numeric values. Number(null)/Number('') are 0
    // (finite), so a missing measuredTurfSf would otherwise coerce to an
    // authoritative measured turf of 0 and suppress the estimatedTurfSf.
    const num = (v) => {
      if (v === null || v === undefined || v === '') return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };
    // Turf figures + PROVENANCE forward for EVERY property (residential was
    // lot-derived-only until the low-confidence review gate landed — GH codex
    // P1 on #3622: with the gate, a residential lawn key advertised as
    // instant would otherwise always price from the LOW lot fallback and
    // park instead of quoting). The engine grades by provenance: a vision
    // estimate quotes instantly at MEDIUM; a county-prior or turf-less
    // lookup grades LOW and routes to review — the audit's intent.
    // The figures come from the SERVER-SIDE lookup row (step 1 persisted it
    // via performPropertyLookup), NEVER from the client `enriched` payload —
    // payload turf as a pricing-authoritative input is a price-manipulation
    // vector (pre-push codex P0: estimatedTurfSf:1 → cheap bookable quote).
    // cacheOnly: no provider round-trips; a miss leaves turf unset, so the
    // engine lot-falls-back to LOW and routes to review — fail closed.
    // Provenance rides with the figure (codex #3376 final head): a
    // county-prior or parcel-capped lookup profile stripped of these
    // fields would re-grade as a plain vision measurement downstream and
    // lawn_area would claim 'ai_satellite' for a ratio guess or a capped
    // number — the exact over-claim the source mapping exists to prevent.
    engineInput.measuredTurfSf = num(trustedTurf.measuredTurfSf);
    // A parcel-capped vision estimate only describes the parcel it was
    // capped against. When the lot the ENGINE will price differs from the
    // lookup profile's lot (customer corrected it — lotSizeConfirmed wins),
    // the capped figure is stale and must not ride in as a MEDIUM vision
    // estimate; dropping it lands on the lot fallback → LOW → review
    // (GH codex P1 on 5b23b152d). An uncapped estimate is lot-independent
    // and forwards regardless.
    const parcelCapStale = (trustedTurf.turfCappedToParcel === true || trustedTurf.turfMethod === 'manatee_aerial_pixel')
      && Number(trustedTurf.lotSqFt) > 0
      && Math.abs(Number(lot) - Number(trustedTurf.lotSqFt)) > 1;
    // A flagged condo profile's vision turf measures the SHARED
    // development's grounds — condo records deliberately skip the parcel
    // turf cap — so it must not forward even after the customer confirms a
    // corrected lot (the confirmation fixes the LOT, not the turf scope;
    // the engine would still prefer the shared-grounds turf — GH codex P1
    // on 91b9c656a). Lawn then falls to the corrected lot's fallback → LOW
    // → the #3622 review gate, until an explicit turf area is supplied.
    // measuredTurfSf above is a real measurement of the serviced area and
    // forwards regardless.
    if (!parcelCapStale && !condoScopeLotFlag) {
      engineInput.estimatedTurfSf = num(trustedTurf.estimatedTurfSf);
      if (trustedTurf.turfSource) engineInput.turfSource = trustedTurf.turfSource;
      if (trustedTurf.turfCappedToParcel === true) engineInput.turfCappedToParcel = true;
      if (trustedTurf.turfMethod === 'manatee_aerial_pixel' && Number(trustedTurf.pixelTurf?.stripSf) > 0) {
        engineInput.pixelTurfStripSf = Number(trustedTurf.pixelTurf.stripSf);
      }
    }
    if (num(trustedTurf.countyTurfPriorSf) !== undefined) engineInput.countyTurfPriorSf = num(trustedTurf.countyTurfPriorSf);
    // The county-derived ceiling clamps a vision estimate that exceeds the
    // trusted county geometry (computeTurfArea's plausible-max path) — the
    // pricing-side counterpart to the coarse heuristic max. Same validity
    // contract as the estimator translator (countyCeilingStillValid): the
    // ceiling forwards only while THIS request's dimensions still match the
    // county dimensions it was computed from (pre-push codex P0 r3).
    if (countyCeilingStillValid(trustedTurf, { homeSqFt: resolvedHomeSqFt, lotSqFt: lot, stories: engineInput.stories })) {
      engineInput.countyTurfCeilingSf = trustedTurf.countyTurfCeilingSf;
    }
    if (commercialDetected) {
      // The commercial auto-pricers additionally price directly from bed /
      // tree / impervious dimensions. Pass those through so the profile
      // doesn't fall back to lot-derived estimates and mis-quote (then
      // persist/book/invoice the wrong commercial price). EXCEPT on a
      // lot-flagged profile (office-condo folio carrying the development's
      // parcel): its bed/impervious estimates describe the SHARED grounds
      // — the same wrong scope as the lot — and the engine prefers the
      // absolute bed estimate over deriving from a corrected lot, so an
      // office-condo unit could still price the development's beds after a
      // lotSizeConfirmed correction (GH codex P1 r6).
      if (!condoScopeLotFlag) {
        engineInput.imperviousSurfacePercent = num(ep.imperviousSurfacePercent ?? ep.imperviosSurfacePercent);
        engineInput.estimatedBedAreaSf = num(ep.estimatedBedAreaSf);
        engineInput.estimatedBedAreaPercent = num(ep.estimatedBedAreaPercent);
        if (ep.bedAreaSource) engineInput.bedAreaSource = ep.bedAreaSource;
      }
      engineInput.treeDensity = (ep.treeDensity || ep.trees || '').toString().toLowerCase() || undefined;
      engineInput.shrubDensity = (ep.shrubDensity || ep.shrubs || '').toString().toLowerCase() || undefined;
      engineInput.landscapeComplexity = (ep.landscapeComplexity || ep.complexity || '').toString().toLowerCase() || undefined;
      const palms = num(ep.palmCount);
      if (palms !== undefined) engineInput.palmCount = palms;
    }
    if (services.pest) {
      engineInput.services.pest = {
        frequency: services.pest.frequency || 'quarterly',
        // Forward the roach type (the cockroach chip path) so the engine
        // actually prices the knockdown modifier the label advertises. The
        // engine normalizes aliases and defaults invalid values to 'none'
        // with a warning.
        ...(services.pest.roachType ? { roachType: services.pest.roachType } : {}),
      };
    }
    if (services.oneTimePest) {
      // The website quote form's one-time pest shopper (intake frequency
      // "One-Time"): a single treatment priced off the quarterly anchor
      // (priceOneTimePest), never a recurring program. Urgency / after-hours
      // surcharges are FORCED off — this route mints quotes from an
      // unauthenticated body, and those premiums are staff-set on a real
      // schedule, not self-selected for a cheaper or dearer number.
      engineInput.services.oneTimePest = {
        urgency: 'NONE',
        afterHours: false,
        ...(services.oneTimePest.roachType ? { roachType: services.oneTimePest.roachType } : {}),
      };
    }
    if (services.lawn) {
      engineInput.services.lawn = {
        track: services.lawn.track || 'st_augustine',
        tier: services.lawn.tier || 'enhanced',
      };
    }
    if (services.mosquito) {
      engineInput.services.mosquito = {
        tier: services.mosquito.tier || 'monthly12',
        stationCount: services.mosquito.stationCount,
        dunkCount: services.mosquito.dunkCount,
      };
    }
    if (services.termite) {
      engineInput.services.termite = {
        // FORCED, not defaulted (codex P1): this route mints NEW quotes
        // from an unauthenticated body, so a caller-supplied 'advance' /
        // 'sentricon' must not buy an off-menu program — Trelona-only
        // (owner 2026-07-28). Replay compatibility lives in the stored-
        // estimate paths, never here.
        system: 'trelona',
        monitoringTier: 'basic',
        // Station rental is the website's termite number (owner 2026-08-29);
        // only the literal 'rent' passes, and only a keyed request sends it.
        ...(String(services.termite.ownership || '').toLowerCase() === 'rent' ? { ownership: 'rent' } : {}),
      };
    }
    if (services.rodentBait) {
      engineInput.services.rodentBait = {};
    }
    if (services.rodentInspection) {
      engineInput.services.rodentInspection = {};
    }
    if (services.treeShrub) {
      const treeShrubTierError = publicQuoteTreeShrubTierRejection(services.treeShrub.tier);
      if (treeShrubTierError) return res.status(400).json({ error: treeShrubTierError });
      // Only forward a real count. An explicit treeCount: 0 (the old ?? 0
      // default) suppresses priceTreeShrub's density fallback — it estimates
      // the count from the property's treeDensity only when the field is
      // absent — so blank-count estimate-page quotes priced zero trees.
      const treeShrubCount = Number(services.treeShrub.treeCount);
      // v4.7: distinct palms-on-property count for the routine palm-care
      // reserve. treeCount stays NON-palm trees where both are supplied.
      // ABSENCE means "not supplied" (no reserve); a PRESENT but malformed
      // value is rejected outright rather than silently dropped — dropping
      // it would return a confident zero-palm price for a palm-heavy job
      // once the knob is armed (codex P0). Bounds mirror the intent
      // contract: integer 1–200.
      const palmsSupplied = services.treeShrub.palmCount !== undefined
        && services.treeShrub.palmCount !== null
        && String(services.treeShrub.palmCount).trim() !== '';
      const treeShrubPalms = Number(services.treeShrub.palmCount);
      if (palmsSupplied
        && !(Number.isInteger(treeShrubPalms) && treeShrubPalms > 0 && treeShrubPalms <= 200)) {
        return res.status(400).json({ error: 'Palm count must be a whole number between 1 and 200.' });
      }
      engineInput.services.treeShrub = {
        tier: publicQuoteTreeShrubTierInput(services.treeShrub.tier),
        access: services.treeShrub.access || 'easy',
        ...(Number.isFinite(treeShrubCount) && treeShrubCount > 0 ? { treeCount: treeShrubCount } : {}),
        ...(palmsSupplied ? { palmCount: treeShrubPalms } : {}),
      };
    }
    if (services.palm) {
      const parsedPalm = parsePublicQuotePalmInput(services.palm);
      if (parsedPalm.error) return res.status(400).json({ error: parsedPalm.error });
      engineInput.services.palm = parsedPalm.value;
    }
    if (services.flea) {
      // Offer key is a whitelisted engine identity; anything else falls to
      // the engine default (the two-visit package). The retired single-visit
      // key is still whitelisted ON PURPOSE: priceFlea prices the package
      // and routes the line to review, so a cached form that still asks for
      // one visit fails closed instead of silently instant-quoting two.
      const FLEA_OFFERS = ['flea_knockdown_single', 'flea_elimination_two_visit'];
      const fleaOffer = FLEA_OFFERS.includes(String(services.flea.offerKey || '').toLowerCase()) ? String(services.flea.offerKey).toLowerCase() : null;
      const fleaComplexity = ['light', 'moderate', 'heavy'].includes(String(services.flea.fleaComplexity || '').toLowerCase())
        ? String(services.flea.fleaComplexity).toLowerCase() : null;
      engineInput.services.flea = {
        ...(fleaOffer ? { offerKey: fleaOffer } : {}),
        ...(fleaComplexity ? { fleaComplexity } : {}),
      };
    }
    if (services.stinging) {
      engineInput.services.stinging = {
        species: services.stinging.species || 'PAPER_WASP',
        tier: services.stinging.tier || 2,
        removal: services.stinging.removal || 'NONE',
      };
    }
    if (services.rodentTrapping) {
      engineInput.services.rodentTrapping = {
        pressure: services.rodentTrapping.pressure,
        emergency: !!services.rodentTrapping.emergency,
      };
    }
    if (services.exclusion) {
      engineInput.services.exclusion = {
        homeSqFt: resolvedHomeSqFt,
        stories: engineInput.stories,
      };
    }
    if (services.sanitation) {
      engineInput.services.sanitation = {
        tier: services.sanitation.tier || 'standard',
        affectedSqFt: services.sanitation.affectedSqFt || 0,
      };
    }
    if (services.trenching) {
      engineInput.services.trenching = {};
    }
    if (services.preSlab) {
      engineInput.services.preSlab = {};
    }
    if (services.oneTimeLawn) {
      engineInput.services.oneTimeLawn = {
        treatmentType: services.oneTimeLawn.treatmentType || 'weed',
        track: services.oneTimeLawn.track || services.lawn?.track || 'st_augustine',
        tier: services.oneTimeLawn.tier || services.lawn?.tier || 'enhanced',
      };
    }
    if (services.dethatching) {
      // Forward a positive explicit area — the lot-flag review exemption
      // above assumes the engine actually prices from it, and dropping it
      // here priced the (possibly development-wide) property turf instead
      // (GH codex P1 on 91b9c656a).
      const dethatchArea = Number(services.dethatching?.lawnSqFt);
      engineInput.services.dethatching = {
        ...(Number.isFinite(dethatchArea) && dethatchArea > 0 ? { lawnSqFt: dethatchArea } : {}),
      };
    }
    if (services.plugging) {
      // Forward a positive patch area so the engine prices the patch; when
      // absent the engine prices nothing and the quote goes to the office
      // (owner 2026-10-31: never the whole lawn).
      const pluggingArea = Number(services.plugging.area);
      engineInput.services.plugging = {
        spacing: services.plugging.spacing || 12,
        ...(Number.isFinite(pluggingArea) && pluggingArea > 0 ? { area: pluggingArea } : {}),
      };
    }
    if (services.topDressing) {
      // Same explicit-area forwarding contract as dethatching above.
      const topDressAreaSqFt = Number(services.topDressing?.lawnSqFt);
      engineInput.services.topDressing = {
        depth: services.topDressing.depth || 'eighth',
        ...(Number.isFinite(topDressAreaSqFt) && topDressAreaSqFt > 0 ? { lawnSqFt: topDressAreaSqFt } : {}),
      };
    }
    if (services.lawnPestControl) {
      // Track only — the pest knockdown is priced on the grass track's
      // bracket table, and the site collects it (keyed: lawn.track merged by
      // mergeKeyedRequestOptions; legacy chips: lawnPestControl.track).
      // Urgency / after-hours stay staff-set, same as oneTimePest above.
      const track = String(services.lawnPestControl.track || services.lawn?.track || '').toLowerCase();
      engineInput.services.lawnPestControl = LAWN_TRACKS.has(track) ? { track } : {};
    }
    if (services.oneTimeMosquito) {
      // Station / dunk add-ons are staff-scoped on the estimate, never
      // self-selected from an unauthenticated body (they move the price).
      engineInput.services.oneTimeMosquito = {};
    }
    if (services.pestInitialRoach) {
      // Standalone cockroach package: species, severity and the per-estimate
      // price override are staff-scoped (they move the price / scale) — the
      // site always prices the native regular_standalone scale. The
      // promised count and the verified catalog identity are FROZEN into
      // the input (the draft stores engineInput verbatim and regenerates
      // from it on send / view), so the estimate the customer accepts says
      // two visits and the accepted visit resolves to cockroach_control's
      // two-treatment completion profile whatever the display config says
      // later (codex #3842 r3 P1 ×2). Reachable only through the keyed
      // path, so keyedService is always the verified row here.
      engineInput.services.pestInitialRoach = {
        roachType: 'regular',
        packageTreatments: COCKROACH_PACKAGE_VISITS,
        catalogServiceKey: keyedService.service_key,
      };
    }
    applyTurfV2KeyedServices(engineInput, services);
    if (services.bedBug) {
      engineInput.services.bedBug = publicQuoteBedBugInput(services.bedBug);
    }

    // Rodent bait setup waiver needs the account's OTHER qualifying families
    // BEFORE pricing (codex #3591 r14 P1): the customer link below runs after
    // generateEstimate, so priorQualifyingServices is always empty here and a
    // member's draft would freeze — and later bill — a $99 setup the rule
    // waives. Resolved through the same contact rules as the link and the
    // canonical loader; a lookup failure BLOCKS the rodent quote (retry)
    // rather than mispricing it in either direction.
    if (services.rodentBait) {
      try {
        // UNAMBIGUOUS contact match only (codex #3591 r83 P1): duplicate
        // emails/phones are supported (shared household/business contacts,
        // migration 20260417000010), and an unordered .first() on a shared
        // contact would apply an arbitrary neighbor's account evidence —
        // nondeterministically waiving or adding the $99. Two or more
        // matches decline the evidence (fail toward charging; the accept
        // path re-derives against the actually-linked customer and the
        // gained-family reconciliation removes a fee the rule waives).
        const phoneDigits = String(contactPhone || '').replace(/\D/g, '').slice(-10);
        const emailLc = String(contactEmail || '').trim().toLowerCase();
        let contactMatches = [];
        if (phoneDigits.length === 10) {
          contactMatches = await db('customers')
            .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ?", [`%${phoneDigits}`])
            .whereNull('deleted_at')
            .limit(2)
            .select('id');
        }
        if (!contactMatches.length && emailLc) {
          contactMatches = await db('customers')
            .whereRaw('LOWER(email) = ?', [emailLc])
            .whereNull('deleted_at')
            .limit(2)
            .select('id');
        }
        const existingForWaiver = contactMatches.length === 1 ? contactMatches[0] : null;
        // STRICT (codex #3591 r71 P1): the default loader converts a failed
        // membership/catalog read into [] — this catch's 503 would never run
        // and /calculate would price and persist a $99 the customer's other
        // service waives.
        // planGate: false (codex #3591 r73 P1): the waiver counts live
        // qualifying families whether or not the tier stamp landed.
        engineInput.setupWaiverPriorQualifyingServices = existingForWaiver
          ? await require('../services/waveguard-existing-services').loadExistingQualifyingServiceKeys(db, existingForWaiver.id, { strict: true, planGate: false })
          : [];
      } catch (lookupErr) {
        logger.error(`[public-quote] rodent setup-waiver account lookup failed: ${lookupErr.message}`);
        return res.status(503).json({ error: 'Account lookup is temporarily unavailable — please retry in a moment.' });
      }
    }
    // Keyed instant: publicSelectableService passed the catalog-row gate
    // (visits / cadence / selectability, and for the cockroach package the
    // live display count) before the property / account lookups above
    // yielded. An admin catalog edit or pricing-config save in that window
    // would still price the product the row no longer describes — for the
    // cockroach package, "Includes 3 treatment visits" for an obligation
    // that stops after visit 2. Re-read the row through the SAME gate
    // immediately before the engine (nothing yields between the answer and
    // generateEstimate) and demote to the quote-on-request lifecycle; a
    // catalog read failure fails closed the same way (codex #3842 r2 P1 +
    // pre-push P1).
    if (keyedInstant && !keyedQuoteOnRequest) {
      // The cockroach gate's second authority lives in this process's
      // engine constants, which only the admin save's own worker resyncs —
      // pull the pricing_config row into THIS worker first (coalesced,
      // one read) so a replica cannot pass the gate on a stale count
      // (codex #3842 r3 P1).
      const fresh = await publicSelectableService(requestedServiceKey);
      if (!fresh?.instant) {
        keyedQuoteOnRequest = true;
        services = {};
        engineInput.services = {};
      }
    }
    // Service Library writes can land on a different Node process. Read the
    // active catalog row in this request and pass the price into the engine;
    // the process-local pricing singleton is only a fallback for paths that
    // have no database boundary.
    engineInput = await require('../services/pricing-engine/trusted-catalog-pricing')
      .withTrustedCatalogPricing(engineInput, { database: db });
    const estimate = keyedQuoteOnRequest ? quoteOnRequestEstimate(keyedService, engineInput) : generateEstimate(engineInput);
    const manualQuoteLines = (estimate?.lineItems || []).filter((line) =>
      isManualQuoteLine(line)
    );
    const manualQuoteLine = manualQuoteLines[0] || null;
    // The public ceiling is on the size a line PRICES on. When the server lookup's measured home replaced the placeholder on a line
    // (flea, bed bug, rodent guarantee: footprintSource 'lookup_measured_home') and that home is above the ceiling, the quote goes to the
    // team, as it does when the same size is posted. A measurement no line priced on changes nothing.
    const homeAbovePublicLimit = homeSizeAbovePublicLimit || (Number(fleaMeasuredHomeSqFt) > HOME_CAP
      && (estimate?.lineItems || []).some((line) => line?.footprintSource === 'lookup_measured_home'));
    // A commercial auto-priced line whose driving area is estimated carries a LOW
    // pricing confidence. When the aggregate ±20% band is too wide to show a
    // useful number (> $300/mo swing), the quote is force-converted to a
    // site-confirmed manual quote — same customer contract as any other manual
    // quote (no price, account-manager follow-up), which is correct here because
    // commercial estimates are re-confirmed by the account manager anyway.
    const lowConfidenceForcesSiteQuote = commercialLowConfidenceRequiresSiteQuote({
      engineResult: { lineItems: estimate?.lineItems || [] },
    });
    // The guard consults BOTH the client payload and the SERVER-SIDE lookup
    // profile: pricing now uses the trusted cached turf, so a unit-address
    // request that omits or falsifies the payload's unitCount/parcel
    // evidence must not slip a whole-building/association price past the
    // site-quote contract (pre-push codex P0 r4). A client can only ADD a
    // park signal this way, never remove the server's.
    const unitOnMultiUnitParcel = unitOnMultiUnitParcelForcesSiteQuote(normalizedAddress, ep)
      || unitOnMultiUnitParcelForcesSiteQuote(normalizedAddress, trustedTurf);
    // A lot-priced service (mosquito's treatable area and rodent bait's
    // 12k/20k lot brackets are the lot consumers on this path) on a
    // profile whose lot the lookup flagged verify-first, with no
    // customer-confirmed lot to fall back on, parks instead of pricing the
    // synthetic sqft×4 guess — the condo unit-lot flag exists precisely
    // because the parcel-scale figure (and any silent substitute) is not a
    // customer-ready basis (GH codex P1 on #3626). Profiles with NO lot
    // flag keep today's synthetic-lot pricing.
    // Area-priced consumers on this path: mosquito's treatable area, rodent
    // bait's 12k/20k brackets, tree & shrub's lot-derived bed area
    // (estimateTreeShrubBedAreaFromLot) — a rejected condo lot substituting
    // sqft×4 must not hand any of them a customer-ready price (codex P0 r4)
    // — and the TURF family: a vision turf estimate on a flagged condo lot
    // measures the shared development's grounds (condo records deliberately
    // skip the parcel turf cap) and grades MEDIUM, so a lawn-only request
    // would otherwise price the association's turf for one door (P1 r7).
    // Explicitly scoped add-on areas are independent of both the parcel lot
    // and satellite turf — the engine prices them directly and exempts them
    // from turf review (GH codex P2: a valid plugging patch measurement
    // keeps its exact quote; same contract for top dressing / dethatching).
    // Split by flag scope (GH codex P2 r7): a lot flag parks the LOT-priced
    // services (the number itself is impugned); only the CONDO-SCOPE flag
    // parks the turf family — on a generic flag the independent vision turf
    // still forwards above and lawn prices instantly, and where no vision
    // turf exists the engine's own LOW-turf gate (#3622) parks it anyway.
    // Channel rules (GH codex P0 r8): the GENERIC-flag leg is wizard-only —
    // a legacy direct-API request must price identically whether or not an
    // unrelated prior lookup cached a lot-evidence flag (same contract rule
    // as the fallback-lot fix above). The deliberate CONDO-SCOPE protection
    // applies on every channel. Rodent bait is exempt on BOTH channels
    // (codex #3591 r76 P2): the footprint-bracket pricer reads only
    // property.footprint — residential and commercial alike — so weak or
    // conflicting LOT evidence cannot change its result and must not force
    // lot_size_requires_verification over an instant quote.
    const lotPricedRequested = lotPricedServiceRequested(services);
    const lotFlagForcesSiteQuote = !lotSizeMeasured && (
      ((condoScopeLotFlag || (wizardShaped && lotVerifyFlagged)) && lotPricedRequested)
      || (condoScopeLotFlag && !!(services.lawn || services.oneTimeLawn || services.lawnPestControl
        || (services.topDressing && !(Number(services.topDressing?.lawnSqFt) > 0))
        || (services.dethatching && !(Number(services.dethatching?.lawnSqFt) > 0))
        || (services.plugging && !(Number(services.plugging?.area) > 0))))
    );
    // If ANY line still needs a manual quote (e.g. commercial pest, which is not
    // auto-priced), the whole public quote stays manual. The customer flow has
    // no partial-quote contract — setup fees, booking links, and delivery gates
    // all assume the quote is wholly priced or wholly manual. A lawn-only or
    // tree-only commercial quote has no manual line, so it prices instantly.
    const quoteRequired = !!manualQuoteLine || lowConfidenceForcesSiteQuote || unitOnMultiUnitParcel
      || lotFlagForcesSiteQuote || homeAbovePublicLimit;
    // A held pest line on a big home names its size hold, whatever the engine lists first on that line. A home with no measured lot
    // prices on a stand-in lot of 4 x the home size, and the engine lists that lot review (very_large_lot) first: reading reasons[0]
    // told the homeowner that commercial properties need a manual quote, and filed the lead as commercial. Above the 20,000 sq ft
    // ceiling the size hold names the quote; above the 5,500 sq ft table, the story-count hold.
    const heldPestLine = ['pest_control', 'one_time_pest'].includes(manualQuoteLine?.service);
    const quoteRequiredReason = manualQuoteLine?.reason
      // The turf-review lines expose their reason via customQuoteReason /
      // manualReviewReasons, not `reason` — without these legs a parked
      // RESIDENTIAL lawn quote fell through to the commercial fallback copy
      // below and told the customer commercial properties need a manual
      // quote (GH codex P2 on 2aaf7d9a5).
      || manualQuoteLine?.customQuoteReason
      || (heldPestLine && homeSizeAbovePublicLimit ? 'home_size_above_public_limit' : null)
      || (heldPestLine && manualQuoteLine.manualReviewReasons?.includes('stories_estimated') ? 'stories_estimated' : null)
      || (homeAbovePublicLimit ? 'home_size_above_public_limit' : null)
      || manualQuoteLine?.manualReviewReasons?.[0]
      || (lowConfidenceForcesSiteQuote ? 'commercial_low_confidence_site_confirmation' : null)
      || (unitOnMultiUnitParcel ? 'unit_in_multi_unit_building' : null)
      || (lotFlagForcesSiteQuote ? 'lot_size_requires_verification' : null);
    const quoteIsPricedByTeam = isPricedByTeamReason(quoteRequiredReason);
    const monthly = quoteRequired ? 0 : Number(estimate?.summary?.recurringMonthlyAfterDiscount || 0);
    const annual = quoteRequired ? 0 : Number(estimate?.summary?.recurringAnnualAfterDiscount || 0);
    // `let`: a ZERO rodent-setup decision (decided under the draft row lock
    // below) strips the setup from the draft AND from this outer total, so
    // the persisted estimates.onetime_total scalar and the API response
    // never show a waived setup (codex #3591 r27 P1).
    let oneTimeTotal = quoteRequired ? 0 : (
      Number(estimate?.summary?.oneTimeTotal || 0) +
      Number(estimate?.summary?.specialtyTotal || 0)
    );

    if (!quoteRequired && !monthly && !annual && !oneTimeTotal) {
      logger.error('[public-quote] Engine returned zero price', { engineInput, estimate });
      return res.status(500).json({ error: 'Unable to calculate a price right now.' });
    }

    // Commercial auto-priced lines (lawn / tree & shrub) carry an "estimated,
    // confirmed on site" disclaimer — the agreed mitigation for showing a
    // satellite-derived price instantly. Surface it on the response + persisted
    // data so the lead and the admin/accept views always see it.
    const commercialEstimatedLines = (estimate?.lineItems || []).filter(
      (line) => line && line.estimatedPricing === true && String(line.service || '').startsWith('commercial_')
    );
    const commercialDisclaimer = commercialEstimatedLines.length
      ? (commercialEstimatedLines[0].disclaimer || 'Estimated from property data — final price confirmed on site.')
      : null;

    const keyedLabel = keyedLeadLabel(keyedService, services);
    const serviceInterest = keyedLabel || buildPublicQuoteServiceInterest(services);
    const leadServiceKey = keyedService ? keyedService.service_key : null;
    const attr = (attribution && typeof attribution === 'object') ? attribution : null;
    // leads.gclid is varchar(200) (migration 20260401000110), unlike the other click ids.
    const gclid = attr?.gclid ? String(attr.gclid).slice(0, 200) : null;
    const wbraid = attr?.wbraid ? String(attr.wbraid).slice(0, 255) : null;
    const gbraid = attr?.gbraid ? String(attr.gbraid).slice(0, 255) : null;
    const fbclid = attr?.fbclid ? String(attr.fbclid).slice(0, 255) : null;
    const fbc = attr?.fbc ? String(attr.fbc).slice(0, 255) : null;
    const fbp = attr?.fbp ? String(attr.fbp).slice(0, 255) : null;
    // Anonymous experiment unit id (waves_exp_uid) — joins this lead to any
    // A/B assignments in experiment_exposures. First-class column like the
    // click ids so extracted_data replacement can't drop it.
    const anonId = sanitizeAnonUnitId(attr?.anon_id);
    const sourceMeta = await resolveLeadSource(attr);
    const sourceEvidence = sourceEvidenceFromAttribution(attr);
    const entryChannel = resolveEntryChannel(attr);

    const isOneTimeOnly = !monthly && !annual && oneTimeTotal > 0;
    const leadMonthlyValue = quoteRequired ? null : (monthly || null);

    const extractedDataObject = {
      stage: 'quote_calculated',
      // When the visitor last submitted THIS stage — the token path re-types
      // a lookup-minted row in place, so created_at is the mint, not the
      // submission. The staleness sweep judges a repeat recent by this stamp
      // (an admin edit bumps updated_at without the customer re-engaging —
      // codex #3861 r1 P2).
      wizard_submitted_at: new Date().toISOString(),
      entry_channel: entryChannel,
      homeSqFt: resolvedHomeSqFt,
      lotSqFt: lot,
      services,
      enriched: ep,
      annual,
      monthly,
      oneTimeTotal: oneTimeTotal || 0,
      isOneTimeOnly,
      quoteRequired,
      quoteRequiredReason,
      quoteRequiredService: manualQuoteLine?.service || null,
      manualQuoteLines,
      commercialEstimatedPricing: !!commercialDisclaimer,
      commercialDisclaimer: commercialDisclaimer || null,
      utm: attr?.utm || null,
      clickIds: { gclid, wbraid, gbraid, fbclid, fbc, fbp },
      referrer: attr?.referrer || null,
      landing_url: attr?.landing_url || null,
      ...(sourceEvidence ? { source_evidence: sourceEvidence } : {}),
      address: normalizedAddress,
      ...(additionalProperties.length ? { additional_properties: additionalProperties } : {}),
      // Always present: on the merge path (a lead the wizard attached to)
      // an omitted key would keep a stale flag from an earlier address —
      // null clears it once a clean lookup prices the corrected address
      // (codex r1 P2).
      // address_unverified / address_verdict are NOT written here: the
      // locked publication after the lead write owns them, so no verdict
      // ever commits outside the contact-pair lock (pre-push audit P1).
    };
    const extractedData = JSON.stringify(extractedDataObject);

    // If the property-lookup step already captured a lead row, update it
    // in place so we don't double-count leads for a single conversion.
    //
    // No lead token (a fresh browser session, a second run of the wizard
    // days later): resolve to the visitor's most recent OPEN quote_wizard
    // lead by the email they just typed — the same ownership evidence the
    // token path requires — instead of minting a new lead per run. One
    // visitor ran the calculator twice in two minutes on 2026-08-31 and got
    // two identical leads (three with the email lead), so the sweep, the
    // digest, and the office all counted one prospect three times.
    let lead;
    // Repeat-run ancestry (see the tokenless branch below). Set from the
    // stored row on the token path too: the browser's token after a repeat
    // run IS the duplicate row's id, and everything keyed on this flag
    // (attribution, bells) must see it on later stages (codex #3834 r3 P1).
    let duplicateOfLeadId = null;
    // The identity THIS request typed, as observed on the row (contact,
    // address, service — catalog key and label — extra-property count): every public write that
    // moves a label — the relabel (codex #3834 r13 P1) and the
    // post-validation reopen (r14 P1) — is scoped to it, so two requests on
    // one lookup token typing different inquiries never stamp or clear each
    // other's label. The count is what the token path read off the row; the
    // tokenless path labels only a row it inserted with no extra property.
    let observedExtraCount = additionalProperties.length;
    const scopedToTypedIdentity = (qb) => qb
      .where({ email: contactEmail, phone: contactPhone, address: quoteFullAddress, service_key: leadServiceKey, service_interest: serviceInterest })
      .whereRaw("COALESCE(jsonb_array_length(COALESCE(extracted_data, '{}'::jsonb)->'additional_properties'), 0) = ?", [observedExtraCount]);
    // Repeat-run dedupe: a repeat run files as status 'duplicate' of the open
    // lead it repeats, so the pipeline counts one prospect once.
    if (leadId) {
      // OWNERSHIP (atomic): leadId is a client-supplied id on a public,
      // PII-accepting write surface, so prove ownership the same way /upsell
      // does — the email the visitor just typed must match the email already on
      // the lead row (captured at property-lookup time, see
      // public-property-lookup.js). The predicate lives INSIDE the UPDATE, so
      // there is no check-then-write race and no id-only overwrite path: a
      // guessed/known id for someone else's lead matches zero rows and falls
      // through to creating a fresh lead below. /calculate already requires
      // contactEmail above, so a legitimate visitor's own row always matches.
      const updateFields = clampLeadText({
        first_name: contactFirstName,
        last_name: contactLastName,
        email: contactEmail,
        phone: contactPhone,
        address: quoteFullAddress,
        city: quoteCity || null,
        zip: quoteZip || null,
        service_interest: serviceInterest,
        service_key: leadServiceKey,
        monthly_value: leadMonthlyValue,
        // quote_wizard leads keep the historical replace semantics (each stage
        // snapshot supersedes the last). A lead the wizard ATTACHED to via the
        // voicemail text-back prefill token is a call-pipeline lead
        // (lead_type voicemail/inbound_call) — MERGE so the voicemail
        // provenance and the text-back one-shot stamp survive this stage, same
        // rule as the attach in public-property-lookup.js. CASE keeps the
        // ownership-predicated UPDATE atomic (no read-then-write).
        // The replace branch carries forward additional_properties and the
        // declared timeline captured at the property-lookup stage, a
        // won_estimate_id stamp, and the duplicate_of_lead_id marker a
        // repeat run stamped (codex #3834 r2 P1) — this merge write is the
        // path that does NOT re-derive the label (a lost
        // claim; the claimed write below derives its own marker)
        // (jsonb_strip_nulls drops a key the prior row never had); a value in
        // THIS stage's snapshot wins the merge.
        extracted_data: db.raw(
          QUOTE_UPDATE_EXTRACTED_SQL,
          [extractedData]
        ),
        updated_at: new Date(),
      });
      if (gclid) updateFields.gclid = gclid;
      if (wbraid) updateFields.wbraid = wbraid;
      if (gbraid) updateFields.gbraid = gbraid;
      if (fbclid) updateFields.fbclid = fbclid;
      if (fbc) updateFields.fbc = fbc;
      if (fbp) updateFields.fbp = fbp;
      if (anonId) updateFields.anon_id = anonId;
      // Self-reported "How did you hear about us?" — fills an EMPTY answer
      // only, never replaces one already recorded (the property-lookup stage
      // may have stored it; staff may have corrected it). One statement, so
      // the answer and its prompt are judged on the same pre-write row.
      Object.assign(updateFields, heardAboutFillIfEmpty(db, wizardHeardAbout));
      const RETURNING = ['id', 'lead_source_id', 'lead_type', 'status', 'extracted_data', 'created_at'];
      // A web-form lead reaches this route only through the quiz hand-off,
      // and keeps the hand-off's rule on this write too (still open, not
      // commercial): the lead webhook returns its id before the property
      // lookup has judged it. A refused lead matches zero rows, like a wrong
      // id, and this run files its own quote_wizard lead below.
      const ownRow = () => db('leads')
        .where({ id: leadId })
        .whereNull('deleted_at')
        .whereRaw('LOWER(email) = ?', [String(contactEmail).toLowerCase().trim()])
        .modify(exceptClosedWebFormLead);
      // The normal wizard flow mints a 'new' row at the property-lookup
      // stage and hands its token here, so this is where a repeat through
      // the documented flow is first fully typed (codex #3834 r7 P1). And a
      // marker computed from an earlier stage's fields may be stale: this
      // stage may have changed the property or the service (r4 P1), and a
      // different inquiry is not a duplicate of the old one. Re-run the
      // exact predicate against what was just typed, excluding THIS row —
      // the label moves, lands, or clears on this row only; nothing on the
      // original is written.
      const relabelable = (row) => !!row && row.lead_type === 'quote_wizard' && (row.status === 'new' || row.status === 'duplicate');
      // ONE write lands this request's fields on the run's own row under
      // `claim`. With a label (a marker, or null for 'new') the status and
      // marker that label implies land in the same statement over the
      // replace snapshot (quote_wizard rows: each stage supersedes the last)
      // that carries forward additional_properties, the declared timeline
      // and a won_estimate_id stamp — never the carried marker. Without a
      // label the fields land through the merge write (updateFields, which
      // keeps the stored marker) and the label stays the row's own. 0 rows
      // leaves `lead` null.
      const land = async (claim, label) => {
        const snapshotData = JSON.stringify({
          ...extractedDataObject,
          ...(label ? { duplicate_of_lead_id: label } : {}),
        });
        const relabel = label === undefined ? {} : {
          status: label ? 'duplicate' : 'new',
          extracted_data: db.raw(
            QUOTE_SNAPSHOT_EXTRACTED_SQL,
            [snapshotData],
          ),
        };
        const rows = await claim(ownRow()).update({ ...updateFields, ...relabel }).returning(RETURNING);
        lead = rows[0] || null;
        if (lead && label !== undefined) duplicateOfLeadId = label;
        else if (relabelable(lead)) duplicateOfLeadId = lead.status === 'duplicate' ? duplicateOfFromExtracted(lead.extracted_data) : null;
      };
      // The typed fields and the label they imply land in ONE claimed
      // write: the row's status and marker, as read just before, are the
      // claim. A fields-first write followed by a separate relabel left a
      // window where the row carried the NEW address or service under the
      // OLD marker, and a booking or acceptance resolver reading it in that
      // gap converted it and let the settlement book the old root (codex
      // #3834 r37 P1). Scoped to the status just read as before: a staff
      // transition landing in between (won / lost / contacted) wins and
      // this public retry claims 0 rows instead of regressing it (r9 P1);
      // on 0 rows the row is re-read and claimed once more — a concurrent
      // request on this token that moved the label — and a row still in
      // play after that reopens as 'new' (below).
      let prior = await ownRow().first(RETURNING);
      lead = null;
      for (let attempt = 0; !lead && relabelable(prior) && attempt < 2; attempt++) {
        const stored = prior.status === 'duplicate' ? duplicateOfFromExtracted(prior.extracted_data) : null;
        // A submission that adds properties is a wider inquiry, never a
        // repeat (codex #3834 r10 P1): the extra addresses live only on
        // this row and each is a manual follow-up quote the pipeline must
        // still show — a 'duplicate' label would bury them. The list the
        // property-lookup stage stored counts too (it is carried forward
        // when this stage omitted the optional field, r12 P1).
        const priorExtraCount = parseExtracted(prior.extracted_data)?.additional_properties?.length || 0;
        const widerInquiry = additionalProperties.length > 0 || priorExtraCount > 0;
        const desired = widerInquiry ? null : await findPriorOpenWizardLeadId(db, { email: contactEmail, phone: contactPhone, address: quoteFullAddress, serviceKey: leadServiceKey, serviceInterest, excludeLeadId: prior.id, beforeCreatedAt: prior.created_at });
        // ...claimed on the stored extra-property list as read as well: a
        // concurrent submission on this token that added properties (status
        // still 'new', marker still null) made it a wider inquiry, and this
        // claim must lose rather than label it a duplicate (pre-push P1).
        await land((q) => q
          .where({ status: prior.status })
          .whereRaw("extracted_data->>'duplicate_of_lead_id' IS NOT DISTINCT FROM ?", [stored])
          .whereRaw("COALESCE(jsonb_array_length(COALESCE(extracted_data, '{}'::jsonb)->'additional_properties'), 0) = ?", [priorExtraCount]), desired);
        if (!lead) prior = await ownRow().first(RETURNING);
      }
      // Claims exhausted while the row is still a wizard row in play
      // (concurrent requests on one token retyping in a tight loop): this
      // request's fields must never land under a marker another request
      // derived for ITS fields — that is the mismatch the claimed write
      // exists to prevent (pre-push P1 on 5e2777f). The row reopens as
      // 'new' with the marker cleared: one self-consistent open lead (the
      // pre-dedupe outcome), never a mislabelled one. Still claimed on the
      // status being in play, so a staff transition wins here too.
      if (!lead && relabelable(prior)) await land((q) => q.whereIn('status', ['new', 'duplicate']), null);
      // The row left play (a staff transition won): the fields land through
      // the merge write and the label is the row's own — whatever the winning
      // write left (nothing follows a marker on a row that is no longer
      // 'duplicate').
      if (!lead) await land((q) => q);
      if (relabelable(lead)) {
        // The identity this request wrote (contact, address, service,
        // extra-property count as observed on the row) scopes every later
        // public write that moves the label (r13 P1).
        observedExtraCount = parseExtracted(lead.extracted_data)?.additional_properties?.length || 0;
        if (duplicateOfLeadId) {
          // The row is filed as a repeat: a funnel row it carries at the
          // lead stage — its own earlier stamp, or a concurrent repeat's
          // root repair that picked it as root while this relabel was in
          // flight (the r10 chain B → A → O) — is a second row for a
          // prospect the root now carries. Drop it; the root's own row is
          // rebuilt below when missing (codex #3834 r14 P1). A row already
          // advanced past 'lead' is real engagement and stays. Conditioned
          // in the same statement on the row STILL carrying this request's
          // label, marker and typed identity: a second request on the token
          // that reopened the row as 'new' in between keeps its only funnel
          // row (codex r24 P2). Runs whenever the row carries the desired
          // label, not only when this request wrote it: a retry after a
          // relabel that committed but a delete that did not, or a lost
          // claim re-read as this duplicate, finishes the cleanup — the
          // statement's own guards make it 0 rows for any row that does not
          // carry exactly this label (codex #3834 r26 P2).
          await db('ad_service_attribution')
            .where({ lead_id: lead.id, funnel_stage: 'lead' })
            .whereExists(db('leads').select(db.raw('1')).where({ id: lead.id, status: 'duplicate' }).whereRaw("extracted_data->>'duplicate_of_lead_id' = ?", [duplicateOfLeadId]).modify(scopedToTypedIdentity))
            .del();
        }
      }
      if (lead && !lead.lead_source_id && sourceMeta.leadSourceId) {
        // Fills an EMPTY source only, judged in the write itself: a source
        // the office set since the ownership write above is kept.
        await db('leads').where({ id: lead.id }).whereNull('lead_source_id').update({ lead_source_id: sourceMeta.leadSourceId });
      }
    }
    // Same inquiry submitted again without the lead token (a fresh browser
    // session, a second run minutes later): the row still inserts — this
    // run's snapshot is what the visitor just saw — but as a 'duplicate' of
    // the open lead it repeats, so the pipeline, the sweep, and the digest
    // count one prospect once. Non-destructive by design (hook P0): nothing
    // on the earlier lead changes, and nothing later follows the marker to
    // it from this public surface — the duplicate row owns its own
    // lifecycle and upsells like any lead; folding it into the original is
    // a trusted-path job (the office merge). Two concurrent first runs can
    // still both land 'new' — the office merges those by hand, as before.
    if (!lead && !additionalProperties.length) {
      duplicateOfLeadId = await findPriorOpenWizardLeadId(db, { email: contactEmail, phone: contactPhone, address: quoteFullAddress, serviceKey: leadServiceKey, serviceInterest });
    }
    if (!lead) {
      const rows = await db('leads').insert({
        // Spread, not insert(clampLeadText(...)): this insert line is the
        // registered lead-writer anchor (config/lead-writer-registry.js).
        ...clampLeadText({
          first_name: contactFirstName,
          last_name: contactLastName,
          email: contactEmail,
          phone: contactPhone,
          address: quoteFullAddress,
          city: quoteCity || null,
          zip: quoteZip || null,
          service_interest: serviceInterest,
          service_key: leadServiceKey,
          lead_type: 'quote_wizard',
          first_contact_channel: 'website_quote',
          lead_source_id: sourceMeta.leadSourceId,
          monthly_value: leadMonthlyValue,
          status: duplicateOfLeadId ? 'duplicate' : 'new',
          gclid,
          wbraid,
          gbraid,
          fbclid,
          fbc,
          fbp,
          anon_id: anonId,
          heard_about: wizardHeardAbout.heardAbout,
          heard_about_prompt: wizardHeardAbout.heardAboutPrompt,
          extracted_data: duplicateOfLeadId
            ? JSON.stringify({ ...JSON.parse(extractedData), duplicate_of_lead_id: duplicateOfLeadId })
            : extractedData,
        }),
      }).returning(['id', 'lead_type']); // lead_type: the new-lead bell below marks only the wizard's own row
      lead = rows[0];
    }
    // The label was computed from a read of the target; if the office closed
    // that original between the read and the write (lost / won / deleted),
    // this submission is a fresh inquiry, not a repeat of a closed one
    // (codex #3834 r12 P1). Re-check after the write on both paths — through
    // the SAME predicate the lookup used (open lead, live courtship: no
    // declined / expired / archived estimate, identity), so the two cannot
    // drift — and reopen THIS row, scoped to the label it just received, so
    // a staff transition on this row in the meantime still wins.
    if (duplicateOfLeadId) {
      const targetOpen = await findPriorOpenWizardLeadId(db, { email: contactEmail, phone: contactPhone, address: quoteFullAddress, serviceKey: leadServiceKey, serviceInterest, onlyLeadId: duplicateOfLeadId });
      // A target that is no longer open because ITS OWN relabel landed in
      // flight (B picked A while A was filing as a repeat of O — the r10
      // chain) still reaches an open root: the recorded ancestry is valid
      // as a chain and every reader resolves it, so this row keeps its
      // marker instead of reopening as a second 'new' lead (codex #3834 r20
      // P1). Only a target whose ancestry reaches no live open root by the
      // same predicate is a closed one.
      let ancestryOpen = null;
      if (!targetOpen) {
        const target = await db('leads').where({ id: duplicateOfLeadId }).first();
        const root = target && target.status === 'duplicate' && !target.deleted_at ? await followDuplicateLink(db, target) : null;
        if (root && root.id !== target.id && root.id !== lead.id) {
          ancestryOpen = await findPriorOpenWizardLeadId(db, { email: contactEmail, phone: contactPhone, address: quoteFullAddress, serviceKey: leadServiceKey, serviceInterest, onlyLeadId: root.id });
        }
      }
      if (!targetOpen && !ancestryOpen) {
        // 0 rows ⇒ a staff transition on this row won; its marker stands and
        // the request keeps following the database (no second funnel row).
        // ...and to the identity this request typed plus the marker it just
        // validated: a concurrent request on the same token that replaced
        // the row's fields and stamped its own (valid) marker must not have
        // that label erased by this request's failed validation of the old
        // one (codex #3834 r14 P1).
        const reopened = await db('leads')
          .where({ id: lead.id, status: 'duplicate' })
          .whereRaw("extracted_data->>'duplicate_of_lead_id' = ?", [duplicateOfLeadId])
          .modify(scopedToTypedIdentity)
          .update({ status: 'new', extracted_data: db.raw("COALESCE(extracted_data, '{}'::jsonb) - 'duplicate_of_lead_id'"), updated_at: new Date() });
        if (reopened) duplicateOfLeadId = null;
      }
    }

    // The lead's verdict is (re)written under the contact-pair advisory
    // lock the booking confirm also takes: a flag becomes visible to a
    // concurrent old-link confirmation only in lock order, never as a
    // phantom row between its read and its insert (codex r11 P1). The
    // snapshot above already carries the same keys; this is the serialized
    // publication of them.
    if (lead?.id && contactEmail && contactPhone) {
      try {
        await db.transaction(async (trx) => {
          await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['address-verdict', contactPairLockKey(contactEmail, contactPhone)]);
          // Re-read the contact pair UNDER the lock: a flag committed since
          // the unlocked scan outranks a recovered clean verdict when it is
          // newer than that verdict's ORIGINAL evidence (pre-push audit P1).
          // A cached profile's clean answer is evidence from its CACHE time,
          // not now: a flag another lookup committed after that stamp
          // outranks it too (pre-push audit P1).
          const cachedCleanAt = profileEvidence && countyRollAnswered(trustedTurf) ? (trustedProfileCachedAt || null) : null;
          // The newest clean evidence the locked reconciliation accepted
          // (a staff/lookup verdict newer than the cache) — the persisted
          // clean stamp must never fall back to the older cache time
          // (pre-push audit P1 on r24).
          let acceptedCleanAt = 0;
          // Reconciled BOTH ways under the lock, whatever the pre-lock value:
          // a flag committed since the unlocked scan outranks a recovered
          // clean verdict when it is newer than that verdict's ORIGINAL
          // evidence, and a clean verdict committed since (a staff
          // confirmation, a clean lookup) outranks a recovered flag when it
          // is newer than every matching flag (codex r17 P1). A flag THIS
          // run derived from a live roll answer is stamped now and always
          // wins.
          {
            const phoneTen = String(contactPhone).replace(/\D/g, '').slice(-10);
            const lockedRows = await trx('leads')
              .whereNull('deleted_at')
              .whereRaw('LOWER(email) = ?', [String(contactEmail).toLowerCase().trim()])
              .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneTen])
              .whereRaw("(extracted_data->'address_unverified' IS NOT NULL OR extracted_data->'address_verdict' IS NOT NULL)")
              .select('id', 'extracted_data');
            const parseLocked = (row) => (typeof row.extracted_data === 'string' ? (() => { try { return JSON.parse(row.extracted_data); } catch { return null; } })() : row.extracted_data);
            const lockedClean = lockedRows
              .map((row) => ({ own: String(row.id) === String(lead.id), snap: parseLocked(row) }))
              .filter(({ own, snap }) => snap && cleanVerdictCovers(snap, normalizedAddress, { requireLocality: !own }))
              .map(({ snap }) => Date.parse(snap.address_verdict?.at || '') || 0)
              .reduce((max, at) => Math.max(max, at), 0);
            // BOTH clean timestamps independently, never first-wins (pre-push
            // audit P1 after r47): an older lead clean verdict must not hide
            // a newer cached county confirmation from this comparison.
            const cleanAt = Math.max(lockedClean, Date.parse(cleanEvidenceAt || '') || 0, Date.parse(cachedCleanAt || '') || 0);
            acceptedCleanAt = cleanAt;
            const lockedFlags = lockedRows
              .map((row) => recoverAddressUnverified(parseLocked(row)))
              .filter((flag) => flag && flag.address_line1 && flagCoversAddress(flag, normalizedAddress));
            if (addressUnverified) lockedFlags.push(addressUnverified);
            const newestFlag = lockedFlags
              .sort((a, b) => (Date.parse(b.flagged_at || '') || 0) - (Date.parse(a.flagged_at || '') || 0))[0] || null;
            const newestFlagAt = newestFlag ? (Date.parse(newestFlag.flagged_at || '') || 0) : 0;
            if (newestFlagAt > cleanAt) {
              if (!addressUnverified || newestFlag !== addressUnverified) {
                addressUnverified = newestFlag;
                leadCleanVerdict = false;
              }
            } else if (cleanAt > newestFlagAt && addressUnverified) {
              addressUnverified = null;
              leadCleanVerdict = true;
              rollAnsweredThisRun = true;
              cleanEvidenceAt = new Date(cleanAt).toISOString();
            }
          }
          // A clean answer for this premise SUPERSEDES the verdict riding on
          // publications an earlier flagged run withdrew for this contact pair —
          // otherwise a fresh lead during a later outage would recover the old
          // warning forever (pre-push audit P1). Same ownership proof as the
          // withdrawal: both contact factors plus the complete premise.
          // Deferred to AFTER the locked reconciliation above: a flag newer
          // than the cached clean answer restores addressUnverified there, and
          // the archived rows must keep their off-surface marker in that case
          // (codex r12 P1).
          if (!addressUnverified && rollAnsweredThisRun) {
            try {
              // Judged on the CUSTOMER-FACING premise (a commercial
              // proposal's editable propertyAddress over the immutable base
              // column), as the withdrawal judges it: a clean verdict for A
              // must not lift the hold on a proposal staff moved to B that a
              // later lookup flagged (pre-push audit P1 after r46).
              const { customerFacingPremise } = require('../services/website-quote-withdrawal');
              const stale = await trx('estimates')
                .where({ source: 'quote_wizard' })
                .whereNotNull('archived_at')
                .whereRaw('LOWER(customer_email) = ?', [String(contactEmail).toLowerCase().trim()])
                .whereRaw("right(regexp_replace(COALESCE(customer_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [String(contactPhone).replace(/\D/g, '').slice(-10)])
                .whereRaw("estimate_data->'addressUnverifiedFlag' IS NOT NULL")
                .select('id', 'address', trx.raw("estimate_data->'proposal'->>'propertyAddress' as proposal_address"));
              const superseded = stale
                .filter((row) => samePremiseDisplay(customerFacingPremise(row), quoteFullAddress, { requireLocality: true }));
              // Each write re-asserts the row's matched address AND this
              // contact pair (codex r39 P1): a customer edit that moved the
              // row to another pair and premise — and a lookup under that
              // pair that stamped a fresh rejection — must win, never be
              // cleared by this pair's clean answer.
              const contactPairPredicates = (q) => q
                .whereRaw('LOWER(customer_email) = ?', [String(contactEmail).toLowerCase().trim()])
                .whereRaw("right(regexp_replace(COALESCE(customer_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [String(contactPhone).replace(/\D/g, '').slice(-10)]);
              for (const row of superseded) {
                await trx('estimates')
                  .where({ id: row.id, address: row.address })
                  .modify(contactPairPredicates)
                  .whereRaw("estimate_data->'addressUnverifiedFlag' IS NOT NULL")
                  .update({
                    estimate_data: trx.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ addressUnverified: false, addressUnverifiedFlag: null, addressUnverifiedSupersededAt: new Date().toISOString() })]),
                    updated_at: new Date(),
                  });
              }
              // Legacy quote-wizard rows a flagged run BLOCKED without
              // archiving (scheduled / send_failed / draft …) get the block
              // lifted by the same clean verdict — otherwise every later
              // send keeps failing ADDRESS_UNVERIFIED after the roll
              // cleared the premise (codex r18 P1).
              const blocked = await trx('estimates')
                .where({ source: 'quote_wizard' })
                .whereNull('archived_at')
                .whereRaw('LOWER(customer_email) = ?', [String(contactEmail).toLowerCase().trim()])
                .whereRaw("right(regexp_replace(COALESCE(customer_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [String(contactPhone).replace(/\D/g, '').slice(-10)])
                .whereRaw("estimate_data->'addressUnverified' = 'true'::jsonb")
                .select('id', 'address', trx.raw("estimate_data->'proposal'->>'propertyAddress' as proposal_address"));
              const unblocked = blocked
                .filter((row) => samePremiseDisplay(customerFacingPremise(row), quoteFullAddress, { requireLocality: true }));
              for (const row of unblocked) {
                await trx('estimates')
                  .where({ id: row.id, address: row.address })
                  .modify(contactPairPredicates)
                  .whereRaw("estimate_data->'addressUnverified' = 'true'::jsonb")
                  .update({
                    estimate_data: trx.raw("COALESCE(estimate_data, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ addressUnverified: false, addressUnverifiedFlag: null, addressUnverifiedSupersededAt: new Date().toISOString() })]),
                    updated_at: new Date(),
                  });
              }
            } catch (supersedeErr) {
              logger.warn(`[public-quote] withdrawn-publication supersession failed: ${supersedeErr.code || supersedeErr.name || 'error'}`);
            }
          }
          const verdict = buildAddressVerdict({
            flag: addressUnverified,
            enriched: profileEvidence ? trustedTurf : (leadCleanVerdict ? { addressVerdict: 'audited' } : null),
            profileFound: profileEvidence || leadCleanVerdict,
            address: normalizedAddress,
          });
          if (verdict.status === 'clean') {
            const newestCleanAt = Math.max(acceptedCleanAt, Date.parse(cleanEvidenceAt || '') || 0, Date.parse(cachedCleanAt || '') || 0);
            if (newestCleanAt) verdict.at = new Date(newestCleanAt).toISOString();
          } else if (verdict.status === 'unanswered' && !addressUnverified && leadCleanVerdict) {
            // An UNANSWERED cached profile (no county answer) newer than a
            // recovered staff confirmation must not overwrite the lead's
            // clean verdict with 'unanswered' — older sibling-lead flags
            // would reactivate the block. The reconciled clean verdict
            // stands, at its original timestamp (codex r33 P1).
            const keptAt = Math.max(acceptedCleanAt, Date.parse(cleanEvidenceAt || '') || 0);
            Object.assign(verdict, buildAddressVerdict({ flag: null, enriched: { addressVerdict: 'audited' }, profileFound: true, address: normalizedAddress }), keptAt ? { at: new Date(keptAt).toISOString() } : {});
          }
          await trx('leads').where({ id: lead.id }).update({
            extracted_data: trx.raw("COALESCE(extracted_data, '{}'::jsonb) || ?::jsonb", [JSON.stringify({
              address_unverified: addressUnverified || null,
              address_verdict: verdict,
            })]),
            updated_at: new Date(),
          });
        });
      } catch (lockErr) {
        // FAIL CLOSED for a FLAGGED run (codex r21 P1): with the lead's
        // verdict unpersisted an older clean verdict would stand, and a
        // later outage would treat it as the roll's answer and clear the
        // draft's block — the recordless negative audit is never cached, so
        // the warning would be unrecoverable. The visitor retries.
        // …and for a CLEAN run whose verdict was to be persisted (codex r28
        // P1): the lead would keep its older flag while this run's
        // in-memory clean result wrote the draft unblocked and minted a
        // handoff that /booking/confirm — which re-reads the lead — then
        // refuses. Only a run the roll never answered may continue.
        if (addressUnverified || rollAnsweredThisRun) {
          logger.error(`[public-quote] locked verdict publication failed on a ${addressUnverified ? 'flagged' : 'clean'} run — refusing: ${lockErr.code || lockErr.name || 'error'}`);
          return res.status(503).json({ error: 'We could not finish checking this address. Please try again in a moment.' });
        }
        logger.warn(`[public-quote] locked verdict publication failed: ${lockErr.code || lockErr.name || 'error'}`);
      }
    }
    // Upsert a customers row so wizard-priced leads surface in /admin/customers
    // alongside the leads pipeline. Mirrors the lead-webhook precedent where
    // any qualified inbound creates a customer record at pipeline_stage=
    // 'new_lead'. Dedup: phone-digits regex first (matches /quick-add and the
    // customers search fallback), email second. NEVER downgrade an existing
    // active_customer/won row — only fill missing attribution and bump
    // last_contact_*. Lead and estimate are linked via customer_id once we
    // have it.
    let customerId = null;
    try {
      const existingCust = await findExistingCustomerByContact(db, { contactPhone, contactEmail }, {
        first_name: contactFirstName,
        last_name: contactLastName,
        address_line1: quoteAddress,
        address_line2: normalizedAddress.line2 || null,
        city: quoteCity || '',
        zip: quoteZip || '',
      });
      // Normalized email for the new-customer insert below (the shared
      // lookup normalizes its own copy — codex #3591 r15 P1 TDZ fix).
      const emailLc = String(contactEmail || '').trim().toLowerCase();

      // customers.lead_service_interest is varchar(32); a merged upsell string
      // ("Pest Control + Lawn Care + Mosquito...") will overflow. Truncate.
      // A keyed quote (instant or on-request) names its product from the
      // catalog — never derived from `services`, which is {} for on-request
      // (pre-push codex P1: that erased the customer's interest).
      const serviceInterestForCustomer = keyedLabel
        ? String(compactServiceInterestPart(keyedLabel) || keyedLabel).slice(0, 32)
        : buildCompactPublicQuoteServiceInterest(services);
      // landing_page_url is varchar(500); UTM-heavy URLs can creep past it.
      const landingForCustomer = attr?.landing_url ? String(attr.landing_url).slice(0, 500) : null;

      if (existingCust) {
        const updates = buildExistingCustomerPublicQuoteUpdates({
          existingCust,
          serviceInterestForCustomer,
          leadSourceDetail: sourceMeta.leadSourceDetail,
          entryChannel,
          quoteCity,
          sqft: resolvedHomeSqFt,
          // Persist only a MEASURED/confirmed lot — the sqft×4 engine
          // fallback must never be stored: customer-pricing-ai treats
          // customers.lot_sqft as authoritative before the lookup, so a
          // persisted fabrication would auto-price later quotes past the
          // review this request was routed to (GH codex P1).
          lot: persistLotSqFt,
          landingForCustomer,
          utm: attr?.utm,
        });
        await db('customers').where({ id: existingCust.id }).update(updates);
        customerId = existingCust.id;
      } else {
        const code = 'WAVES-' + Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');
        // Account layer: attach-or-create so the new lead profile is
        // login-complete (portal refresh sessions FK customer_accounts).
        // Lazy require: admin-customers is a route module (load-cycle risk).
        const { ensureCustomerAccount } = require('./admin-customers');
        const account = await ensureCustomerAccount(db, {
          firstName: contactFirstName,
          lastName: contactLastName,
          phone: contactPhone,
          email: emailLc,
        });
        const [newCust] = await db('customers').insert(applyContactNormalization({
          account_id: account.accountId,
          is_primary_profile: !account.existingCustomer,
          profile_label: account.existingCustomer ? 'Additional property' : 'Primary',
          first_name: contactFirstName,
          last_name: contactLastName,
          email: emailLc,
          phone: contactPhone,
          address_line1: quoteAddress,
          address_line2: normalizedAddress.line2 || null,
          city: quoteCity || '',
          state: quoteState || 'FL',
          zip: quoteZip || '',
          latitude: ep.lat || null,
          longitude: ep.lng || null,
          // property_sqft is the LAWN mirror, never the home size `sqft` (see
          // buildExistingCustomerPublicQuoteUpdates): left for a lawn writer.
          // Measured/confirmed only — never the engine's synthetic fallback
          // (GH codex P1, same rule as the existing-customer update above).
          lot_sqft: persistLotSqFt,
          pipeline_stage: 'new_lead',
          pipeline_stage_changed_at: new Date(),
          lead_source: 'website_quote',
          lead_source_detail: sourceMeta.leadSourceDetail,
          lead_source_channel: entryChannel,
          lead_source_area: quoteCity ? String(quoteCity).slice(0, 50) : null,
          lead_service_interest: serviceInterestForCustomer,
          landing_page_url: landingForCustomer,
          utm_data: attr?.utm || null,
          referral_code: code,
          last_contact_date: new Date(),
          last_contact_type: 'website_quote',
          active: true,
        })).returning(['id']);
        customerId = newCust.id;
      }

      if (customerId) {
        // The office's convert or close also writes this column. A web-form
        // lead (the quiz hand-off) it acted on since this run's ownership
        // write keeps the customer that action gave it (0 rows here).
        await db('leads').where({ id: lead.id }).modify(exceptClosedWebFormLead).update({ customer_id: customerId });
      }
    } catch (e) {
      logger.error(`[public-quote] Customer upsert failed: ${e.message}`);
    }

    // Every quote-wizard customer must be born reachable AND complete: the
    // consent validator reads notification_prefs (a missing row hard-failed
    // every send as NO_CONSENT_RECORD until backfilled by hand), and the
    // portal/irrigation surfaces read property_preferences. This route
    // historically skipped both default-row inserts the lead-webhook intake
    // path does. onConflict-ignore inside the helper means pre-existing
    // customers missing a row are covered without ever overwriting one
    // (a real opt-out's row always exists).
    if (customerId) {
      try {
        const { createDefaultCustomerRows } = require('../services/customer-default-rows');
        await createDefaultCustomerRows(db, customerId);
      } catch (e) {
        logger.error(`[public-quote] default-rows ensure failed: ${e.message}`);
      }
    }

    // Ad service attribution — the quote wizard is a lead entry point just like
    // the lead webhook, so it must stamp its own funnel row (nothing downstream
    // does): without this a wizard lead never appears in the ad-dollar funnel,
    // even after they pay. Channel key + paid flag come from the shared
    // source_type map so the wizard can't drift from the call/webhook paths.
    // onConflict(lead_id) dedupes against a row the webhook (or a prior wizard
    // submit updating the same property-lookup lead) already stamped. Outside
    // the customer-upsert try: a customer failure must not cost the funnel row
    // (customer_id may be null; such a row counts lead volume and simply can
    // never advance — correct, since it never converted).
    try {
      const channelAttr = attributionForSourceType(sourceMeta.sourceType);
      // A lead ATTACHED via the voicemail text-back prefill token is a
      // call-pipeline lead: its funnel row belongs to the CALL source (the
      // tracking number the prospect dialed) — a web-channel row here would
      // win the unique lead_id slot and permanently misattribute a paid/GBP
      // voicemail to the website. But the call processor's own attribution is
      // gated on customerId and voicemail recovery leads are customer-less at
      // call time, so no call row exists yet either: BACKFILL it now that the
      // wizard has linked the customer (lead_id dedupe + first-touch inside,
      // so re-submits and pre-existing rows are safe).
      const attachedCallLead = ['voicemail', 'inbound_call'].includes(lead?.lead_type);
      if (attachedCallLead) {
        await backfillCallLeadAttribution({ leadId: lead.id, customerId, serviceInterest });
      } else if (channelAttr || duplicateOfLeadId) {
        // A repeat run is not a second marketing lead: the funnel and
        // service-line queries count attribution rows without excluding
        // duplicate lead statuses (codex #3834 r2 P1), and the original's
        // row already carries this prospect — unless the original's own
        // best-effort insert never landed, in which case this run backfills
        // the ONE attribution row for the prospect onto the original's id
        // (codex #3834 r10 P2): a transient write miss must not become a
        // permanently missing funnel row. The check and the backfill target
        // the open ROOT of the ancestry, not the immediate parent — two
        // concurrent repeats can chain B → A → O, and the prospect gets one
        // funnel row, on O (pre-push P1 on r10).
        // The backfill row is the ORIGINAL touch, rebuilt from what the root
        // row stored (its lead source's channel, click ids, service, date) —
        // never this return visit's channel, which would credit acquisition
        // to the wrong touch and corrupt first-touch ROI (codex r11 P2). A
        // root whose stored source has no channel gets no row, exactly as
        // its own run would have.
        // The current touch needs a mapped channel; a repeat's root repair
        // does not depend on this visit's channel at all (pre-push r12).
        const touch = !channelAttr ? null : {
          leadId: lead.id, customerId, serviceInterest, leadDate: etDateString(), channel: channelAttr,
          leadSourceDetail: sourceMeta.leadSourceDetail, gclid, wbraid, gbraid, fbclid, fbc, fbp,
          utmCampaign: attr?.utm?.campaign || null, utmTerm: attr?.utm?.term || null,
          // The map's isPaid says the CHANNEL is a paid one; the resolver's
          // isPaidClick says THIS visit carried paid evidence (click id / cpc).
          // Both must hold — organic utm_source=facebook traffic lands in the
          // Facebook channel but must not count as paid spend attribution.
          isPaid: channelAttr.isPaid && sourceMeta.isPaidClick === true,
        };
        // The row lands on the KEEPER — the chain root for a repeat, this row
        // otherwise — and is re-checked against the keeper after the write:
        // a keeper chosen while its own relabel was in flight (B picked A
        // before A's relabel to O landed — the r10 chain) files as a
        // duplicate a moment later, and the row this request added is then a
        // second row for a prospect O carries. Paired with the relabel above
        // dropping its own lead-stage row, every interleaving leaves one
        // row, on the keeper (codex #3834 r14 P1).
        let keeperId = lead.id;
        let stampedId = null;
        let stampedStage = 'lead';
        if (duplicateOfLeadId) {
          const root = await followDuplicateLink(db, await db('leads').where({ id: duplicateOfLeadId }).first());
          // The root's row is the ORIGINAL touch rebuilt from what the root
          // row stored, belongs to the ROOT's customer, and starts at the
          // stage the root's current status maps to (r11 P2, r13 P2s, r15
          // P2): stampLeadFunnelRow. A vanished root (dead marker) gets nothing.
          keeperId = root ? root.id : null;
          stampedStage = root ? LEAD_STATUS_TO_FUNNEL_STAGE[root.status] || 'lead' : 'lead';
          stampedId = root ? await stampLeadFunnelRow(db, root, { customerId, serviceInterest }) : null;
        } else if (touch) {
          const [stamped] = await db('ad_service_attribution').insert({
            customer_id: touch.customerId,
            lead_id: touch.leadId,
            service_line: inferServiceLine(touch.serviceInterest),
            specific_service: inferSpecificService(touch.serviceInterest),
            service_bucket: inferServiceBucket(touch.serviceInterest),
            lead_date: touch.leadDate,
            lead_source: touch.channel.leadSource,
            lead_source_detail: touch.leadSourceDetail,
            gclid: touch.gclid || null,
            wbraid: touch.wbraid || null,
            gbraid: touch.gbraid || null,
            fbclid: touch.fbclid || null,
            fbc: touch.fbc || null,
            fbp: touch.fbp || null,
            utm_campaign: touch.utmCampaign,
            utm_term: touch.utmTerm,
            funnel_stage: 'lead',
            is_paid: touch.isPaid,
          }).onConflict('lead_id').ignore().returning('id');
          stampedId = stamped ? stamped.id : null;
        }
        if (!stampedId && keeperId && (duplicateOfLeadId || touch)) {
          // A retry after a partial run: the earlier attempt's insert landed
          // (ON CONFLICT now returns no id) but the reconcile below never
          // ran, so a keeper that filed as a duplicate would keep two rows
          // and one staff moved on would sit at the inserted stage forever.
          // Adopt the row when it still sits at the stage this repair
          // inserts (codex #3834 r26 P1); a row at any other stage is real
          // engagement — or another writer's — and is left alone.
          const existing = await db('ad_service_attribution').where({ lead_id: keeperId, funnel_stage: stampedStage }).first('id');
          stampedId = existing ? existing.id : null;
        }
        if (stampedId) {
          // ...and reconciled with the keeper's CURRENT status: a keeper that
          // filed as a duplicate meanwhile loses the row (r14 P1); a keeper
          // staff moved on (won / lost / contacted) while the repair was in
          // flight — whose own status bridge found no row to advance yet —
          // has the fresh row brought to that stage, so a won root never
          // sits at 'lead' and a lost one never advances (codex #3834 r17 P1).
          // The drop is ONE statement conditioned on both facts — the keeper
          // still 'duplicate' and the row still at the stage the repair
          // inserted — so a promotion (accept / self-booking) landing between
          // the read and the delete, which sets the keeper won and advances
          // this same row to booked, keeps its row: either order leaves the
          // delete at 0 rows (codex #3834 r19 P1).
          const keeper = await db('leads').where({ id: keeperId }).first('status');
          if (keeper?.status === 'duplicate') {
            await db('ad_service_attribution')
              .where({ id: stampedId, funnel_stage: stampedStage })
              .whereExists(db('leads').where({ id: keeperId, status: 'duplicate' }))
              .del();
          } else if (keeper && LEAD_STATUS_TO_FUNNEL_STAGE[keeper.status]) {
            await bridgeLeadFunnelStage(keeperId, keeper.status, db);
          }
        }
      }
    } catch (attrErr) {
      logger.error(`[public-quote] Ad attribution insert failed: ${attrErr.message}`);
    }

    // Mirror the priced quote into the estimates pipeline so wizard-generated
    // quotes show up alongside admin/tech estimates in /admin/estimates. Keyed
    // off lead_id in estimate_data — re-submits update the same draft instead
    // of stacking duplicates. Source 'quote_wizard' is the discriminator.
    // estimate_data is jsonb — pass the object directly so the ->>'lead_id'
    // lookup resolves; pre-stringifying risks pg storing it as a json string
    // scalar.
    // WaveGuard setup-fee disclosure, decided ONCE and frozen onto the draft:
    // the converter's service-type predicate (solo recurring pest OR solo
    // mosquito; bundles waived) + the existing-member waiver (the wizard
    // resolves matching customers above, so it is not necessarily anonymous —
    // an active plan member never pays the setup again), commercial always
    // suppressed. The frozen amount is what the widget discloses AND what the
    // self-booking handoff later stamps — never the live constant, so a
    // constant change between disclosure and booking can't bill an amount
    // the customer never saw.
    // Disclosure tracks CONVERSION billing exactly: the converter's own
    // service-mix predicate (solo recurring pest at any cadence, or solo
    // mosquito — bundles waived), so every quote the converter would charge
    // the fee on discloses it, and none that it waives does. Self-booking is
    // a SEPARATE, narrower decision (booking.js): only the seeded quarterly
    // pest series creates a plan at booking time and stamps the frozen fee;
    // every other self-book books a single visit, not the plan — the plan
    // and its fee arise at estimate conversion, where the converter's full
    // predicate (incl. this frozen disclosure's member waiver) applies.
    let setupFeeQuote = null;
    let setupFeeMixQualifies = false;
    let setupFeeBasis = null;
    try {
      setupFeeBasis = setupFeeQuoteBasisForEstimate(estimate, { commercialDetected, quoteRequired });
      setupFeeMixQualifies = setupFeeBasis.qualifies;
    } catch (feeErr) {
      // Can't even establish the service mix — leave the quote ABSENT
      // (legacy behavior for this draft; nothing new disclosed or charged).
      logger.warn(`[public-quote] setup-fee mix derivation failed: ${feeErr.message}`);
    }
    // The decision itself runs INSIDE the draft upsert transaction (below),
    // with the existing draft row locked FOR UPDATE — the self-booking path
    // stamps pending_setup_fee and archives the draft under the same row
    // lock, so a /calculate racing a booking always sees the committed stamp
    // and persists a waiver instead of reviving a second chargeable quote.
    // A qualifying mix ALWAYS persists a decision — never "absent", which
    // downstream code reads as a legacy draft and prices at the live
    // constant. Membership is read with errors visible; if any read fails,
    // the decision fails CLOSED in the customer's favor: a zero-waiver is
    // persisted, so nothing is disclosed and conversion charges nothing —
    // a bounded miss on a transient error, never a surprise $99.
    const decideSetupFeeQuote = async (q, draftEstimateId = null) => {
      if (!setupFeeMixQualifies) return null;
      try {
        let activeMember = false;
        let feeAlreadyQueued = false;
        let queuedForThisDraft = false;
        if (customerId) {
          const { isMembershipCustomerRow } = require('../services/waveguard-existing-services');
          const memberRow = await q('customers').where({ id: customerId }).first();
          activeMember = !!memberRow && memberRow.active !== false && isMembershipCustomerRow(memberRow);
          const { returningSetupFeeGapLive, hasActivePlanAtQuotedAddress } = require('../services/returning-setup-fee-waiver');
          if (activeMember && quoteFullAddress && returningSetupFeeGapLive()) {
            activeMember = await hasActivePlanAtQuotedAddress(q, memberRow, { address: quoteFullAddress });
          }
          // An outstanding setup-fee claim anywhere on the account also
          // waives: ANY nonzero pending_setup_fee counts — completion
          // temporarily flips the durable claim negative, and a failed mint
          // can leave the claim on a completed parent for a later series
          // visit to recover — and tier enrollment is asynchronous, so a
          // just-booked customer can still read as non-member here. A
          // revived draft must never be able to invoice a SECOND fee while
          // the first is anywhere in flight.
          // A claim only counts while it can still be CONSUMED: the claim
          // row itself is live, or a non-cancelled series child can still
          // complete and mint it. A fully-cancelled wizard series would
          // otherwise waive this customer's setup fee on every future plan
          // forever (Codex #3489 follow-up).
          const consumableClaimProbe = () => q('scheduled_services as claim')
            .where('claim.customer_id', customerId)
            .whereNotNull('claim.pending_setup_fee')
            .whereNot('claim.pending_setup_fee', 0)
            .where(function consumable() {
              // A NEGATIVE stamp is completion's in-progress/crash-recovery
                    // marker — resume may still mint or heal it regardless of the
                    // row's status, so it ALWAYS suppresses a second claim. A
                    // positive claim consumes only while its row can still
                    // complete; a completed/skipped/terminal parent's claim is
                    // recoverable only through a live child (the EXISTS arm).
                    this.where('claim.pending_setup_fee', '<', 0)
                      .orWhereIn('claim.status', ['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site'])
                // ...or while a PENDING completion attempt can still
                // resume and mint it: a worker can commit the parent
                // 'completed' and die before the claim step, leaving a
                // positive claim that the resume will consume (Codex #3500
                // r3) — a second quote must keep waiving until that attempt
                // resolves.
                .orWhereExists(function pendingCompletion() {
                  this.select(q.raw('1'))
                    .from('service_completion_attempts as sca')
                    .whereIn('sca.status', ['pending', 'side_effects_pending', 'side_effects_running'])
                    .whereRaw('(sca.service_id = claim.id OR sca.service_id IN (SELECT id FROM scheduled_services WHERE recurring_parent_id = claim.id))');
                })
                .orWhereExists(function liveChild() {
                  this.select(q.raw('1'))
                    .from('scheduled_services as child')
                    .whereRaw('child.recurring_parent_id = claim.id')
                    // Only statuses that can still COMPLETE consume a claim
                    // — completed/skipped/no_show children are done and
                    // cannot mint it (Codex #3500).
                    .whereIn('child.status', ['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site']);
                });
            });
          feeAlreadyQueued = !!(await consumableClaimProbe().first('claim.id'));
          // Provenance for the per-series rodent setup: the claim counts
          // against THIS quote only when its series was booked from this
          // draft (source_estimate_id) — the post-booking /calculate refresh
          // this decision serializes with — never from another series. Its
          // OWN probe (codex #3591 r65 P1): with several live rodent claims
          // the account-wide `.first()` is unordered and may not be this
          // draft's even when one exists.
          queuedForThisDraft = !!draftEstimateId
            && !!(await consumableClaimProbe().where('claim.source_estimate_id', draftEstimateId).first('claim.id'));
        }
        // Persist the WAIVER too, not just the fee: a waived draft carries
        // amount 0, and shouldIncludeWaveGuardSetupFeeForRecurring consumes
        // it — so conversion of this same draft can never re-add a fee that
        // /calculate disclosed as absent.
        // kind rides the decision: 'waveguard_membership' (solo pest/
        // mosquito) or 'rodent_bait_setup' (a non-member rodent plan — the
        // engine-authorized line amount, codex #3591 r17 P1). Either way
        // booking.js stamps pending_setup_fee from `amount` when the
        // self-booked series activates, so the obligation travels with the
        // handoff instead of vanishing with the archived draft.
        // Returning customer $99 rule (GATE_RETURNING_SETUP_FEE_GAP): the same history read and decision the staff
        // save makes, on this quote's own recurring lines, after the two waivers above are settled.
        return await resolveSetupFeeQuoteWithReturningRule(
          setupFeeBasis,
          { activeMember, feeAlreadyQueued, queuedForThisDraft },
          { q, customerId, recurringLines: recurringQuoteLines(estimate), address: quoteFullAddress },
        );
      } catch (memberErr) {
        // FAIL CLOSED toward the engine-priced line (codex #3591 r43 local
        // P0): a transient membership/claim lookup failure must never become
        // a permanent waiver — the persisted zero stripped the
        // engine-authorized $99 and the undercharge could never be repaired.
        // Keep the disclosed amount (a genuine member's fee is one staff
        // waive away; an erased one is gone); `unverified` records why.
        logger.warn(`[public-quote] setup-fee membership lookup failed — keeping the engine-priced fee (never waived on failure): ${memberErr.message}`);
        return { amount: setupFeeBasis.amount, kind: setupFeeBasis?.kind, unverified: 'membership_undetermined' };
      }
    };

    let draftEstimateId = null;
    try {
      const estimateDataObj = {
        // Always THIS run's row, duplicate or not (pre-push P0 on #3834 r4):
        // the draft is what /upsell may touch under this token, and a
        // pointer at the open original would let a typed-contact repeat
        // reach a draft it never proved ownership of. The pipeline does not
        // read this key (estimates carry no lead_id; a wizard draft is its
        // own Draft opportunity), so nothing is lost by keeping it local.
        lead_id: lead.id,
        // setupFeeQuote is injected just before each write, decided under
        // the same transaction/row lock as the write — see applySetupFeeQuote.
        services,
        monthly,
        annual,
        oneTimeTotal: oneTimeTotal || 0,
        isOneTimeOnly,
        enriched: ep,
        // The NORMALIZED input the engine actually priced (GH codex P1 on
        // #3628): `enriched` is the raw lookup payload — clamped sizes,
        // trusted-turf substitutions, normalized densities, and derived
        // service options live only here. Frozen verbatim for the
        // send-time pricing-audit provenance.
        engineInput,
        quoteRequired,
        quoteRequiredReason,
        quoteRequiredService: manualQuoteLine?.service || null,
        manualQuoteLines,
        engineResult: {
          summary: estimate?.summary || {},
          // Turf provenance flags (TURF_CAPPED_TO_PARCEL) — the estimate
          // view's measured-basis line demotes the satellite claim off these
          // when a staff-sent wizard draft renders (codex #3376 r2).
          ...(Array.isArray(estimate?.property?.turfFlags) && estimate.property.turfFlags.length
            ? { property: { turfFlags: estimate.property.turfFlags } }
            : {}),
          // Which price rules priced this quote (the 2026-11-26 fixes): the saved-estimate reader replays under them
          // (estimate-floor-signal-replay.js), so a wizard quote priced under the fixes never replays on the old rules.
          ...(typeof estimate?.pricingMetadata?.legacyPricingRules === 'boolean'
            ? { pricingMetadata: {
              legacyPricingRules: estimate.pricingMetadata.legacyPricingRules,
              // Two-story roof-point stamp (rodent exclusion, 2026-11-26).
              ...(typeof estimate.pricingMetadata.legacyTwoStoryRoof === 'boolean'
                ? { legacyTwoStoryRoof: estimate.pricingMetadata.legacyTwoStoryRoof }
                : {}),
              // WDO size + construction stamp (2026-11-26).
              ...(typeof estimate.pricingMetadata.legacyWdoFlat === 'boolean'
                ? { legacyWdoFlat: estimate.pricingMetadata.legacyWdoFlat }
                : {}),
              // One-time pest rule (new quotes only, 2026-11-26): its own stamp.
              ...(typeof estimate.pricingMetadata.legacyOneTimePestBuffer === 'boolean'
                ? { legacyOneTimePestBuffer: estimate.pricingMetadata.legacyOneTimePestBuffer }
                : {}),
              // Pest above the 5,500 sq ft table (new quotes only, 2026-11-26): its own stamp.
              ...(typeof estimate.pricingMetadata.legacyPestAboveTable === 'boolean'
                ? { legacyPestAboveTable: estimate.pricingMetadata.legacyPestAboveTable }
                : {}),
              // Whole-home sizing (bed bug, rodent guarantee on total living area; new quotes only, 2026-11-26): its own stamp.
              ...(typeof estimate.pricingMetadata.legacyWholeHomeSizing === 'boolean'
                ? { legacyWholeHomeSizing: estimate.pricingMetadata.legacyWholeHomeSizing }
                : {}),
              // One lawn price lane (new quotes only, owner 2026-11-26): its own stamp.
              ...(typeof estimate.pricingMetadata.legacyLawnOneLane === 'boolean'
                ? { legacyLawnOneLane: estimate.pricingMetadata.legacyLawnOneLane }
                : {}),
              // Specialty prices (bed bug rooms, mosquito above 2 acres, wasp level; 2026-11-26): ONE stamp.
              ...(typeof estimate.pricingMetadata.legacySpecialty1126 === 'boolean'
                ? { legacySpecialty1126: estimate.pricingMetadata.legacySpecialty1126 }
                : {}),
              // Termite bait % discount exclusion (new quotes only, owner 2026-11-28): its own stamp.
              ...require('../services/estimate-floor-signal-replay').pickBooleanRuleStamps(estimate.pricingMetadata, ['legacyRodentAudit1202', 'legacyTermiteBaitPercentDiscount', 'legacyLawnMinRaiseList', 'legacyMosquitoWaterFlat', 'legacyBedBugSubcontractFloor', 'palmPricingV2', 'memberFreeTier1Wasp', 'legacyMemberFreeTier1Wasp']),
              // Year-1 no-5% annual prepay stamp (GATE_NO_YEAR1_PREPAY_DISCOUNT, 2026-11-27).
              ...require('../services/estimate-floor-signal-replay').savedYear1PrepayNoPercentSignal({ pricingMetadata: estimate.pricingMetadata }),
            } }
            : {}),
          lineItems: (estimate?.lineItems || []).map(item => ({
            service: item.service,
            name: item.name || item.label || item.displayName,
            ...(typeof item.legacyPricingRules === 'boolean' ? { legacyPricingRules: item.legacyPricingRules } : {}),
            ...(typeof item.legacyTwoStoryRoof === 'boolean' ? { legacyTwoStoryRoof: item.legacyTwoStoryRoof } : {}),
            ...(typeof item.legacyWdoFlat === 'boolean' ? { legacyWdoFlat: item.legacyWdoFlat } : {}),
            ...(typeof item.legacyOneTimePestBuffer === 'boolean' ? { legacyOneTimePestBuffer: item.legacyOneTimePestBuffer } : {}),
            ...(typeof item.legacyPestAboveTable === 'boolean' ? { legacyPestAboveTable: item.legacyPestAboveTable } : {}),
            ...(typeof item.legacyWholeHomeSizing === 'boolean' ? { legacyWholeHomeSizing: item.legacyWholeHomeSizing } : {}),
            ...(typeof item.legacyLawnOneLane === 'boolean' ? { legacyLawnOneLane: item.legacyLawnOneLane } : {}),
            ...(typeof item.legacySpecialty1126 === 'boolean' ? { legacySpecialty1126: item.legacySpecialty1126 } : {}),
            ...require('../services/estimate-floor-signal-replay').pickBooleanRuleStamps(item, ['legacyRodentAudit1202', 'legacyTermiteBaitPercentDiscount', 'legacyLawnMinRaiseList', 'legacyMosquitoWaterFlat', 'legacyBedBugSubcontractFloor', 'pestLargeHomeBrackets', 'oneTimePestMemberPerkUnclamped', 'palmPricingV2', 'memberFreeTier1Wasp', 'legacyMemberFreeTier1Wasp']),
            annual: item.annualAfterDiscount ?? item.annual ?? null,
            monthly: item.monthlyAfterDiscount ?? item.monthly ?? null,
            price: item.priceAfterDiscount ?? item.price ?? null,
            total: item.totalAfterDiscount ?? item.total ?? null,
            // PRE-discount values + tier/floor provenance for the send-time
            // pricing audit (GH codex on #3628): the after-discount
            // projection above erased the discount entirely, so audited
            // wizard quotes looked undiscounted and their tier/floor basis
            // was unrecoverable.
            // The engine's own *BeforeDiscount fields outrank the base
            // values: discountHandledByPricingFunction services (one-time
            // pest) return price/annual already NET with the gross only in
            // *BeforeDiscount — copying the base there erased the discount
            // from the permanent audit (codex pre-push P1).
            annualBeforeDiscount: item.annualBeforeDiscount ?? item.annual ?? null,
            monthlyBeforeDiscount: item.monthlyBeforeDiscount ?? item.monthly ?? null,
            priceBeforeDiscount: item.priceBeforeDiscount ?? item.price ?? null,
            totalBeforeDiscount: item.totalBeforeDiscount ?? item.total ?? null,
            recurringCustomerDiscountRate: item.recurringCustomerDiscountRate ?? null,
            tier: item.tier ?? null,
            // Palm pricing evidence on the Tree & Shrub row: the customer
            // card's palm-care bullet shows a count only when this proves the
            // quote priced the palms (pricedTreeShrubPalmCount, #4789).
            ...(item.service === 'tree_shrub' && item.palmCount !== undefined
              ? {
                palmCount: item.palmCount,
                palmCountSource: item.palmCountSource ?? null,
                palmReserveActive: item.palmReserveActive ?? null,
              }
              : {}),
            // The T&S knob stamp (margin target, bed basis, density table)
            // rides on BOTH programs — the commercial line prices the same
            // lot-based bed and replays its own lotBedBasis — and does not
            // depend on a palm count being present (Codex #6398 r21).
            ...((item.service === 'tree_shrub' || item.service === 'commercial_tree_shrub') && item.pricingKnobs
              ? { pricingKnobs: item.pricingKnobs }
              : {}),
            ...publicDraftExtraLineFields(item),
            // Mosquito rows name their program via selectedProgram/tier and
            // carry station/dunk addOns — both feed the audit's COGS
            // overrides (GH codex on #3628).
            program: item.program ?? item.selectedProgram ?? item.tier ?? null,
            addOns: item.addOns ?? null,
            floorPa: item.floorPa ?? null,
            floorAnn: item.floorAnn ?? null,
            floorMo: item.floorMo ?? null,
            marginFloorMonthly: item.marginFloorMonthly ?? null,
            waveGuardDiscountEligible: item.waveGuardDiscountEligible ?? null,
            // Termite-bait hybrid lines carry their one-time installation
            // (price + persisted costs) — the audit splits it into its own
            // row (GH codex on #3628).
            installation: item.installation ?? null,
            // Package presentation the customer was quoted (standalone
            // cockroach: treatments = 2, "Includes 2 treatment visits."):
            // the saved-estimate renderer reads detail off this mirror and
            // the one-time fee card reads treatments (codex #3842 r2 P2).
            treatments: item.treatments ?? null,
            detail: item.detail ?? null,
            // Verified catalog identity a keyed public quote froze into the
            // line (see engineInput above) — the accept path resolves
            // service_id by it (codex #3842 r3 P1).
            catalogServiceKey: item.catalogServiceKey ?? null,
            // Residential T&S has no bed-area INPUT — the engine resolves a
            // lot-derived area and stores it on the line; the audit's
            // dimension picker reads it from here (GH codex on #3628).
            bedArea: item.bedArea ?? null,
            // Auto-priced commercial rows persist their authoritative
            // annual COGS at costs.total — commercial IDs are deliberately
            // outside SERVICE_MAP, so this block is the audit's only cost
            // source for them (GH codex on #3628).
            costs: item.costs ?? null,
            discountEligible: item.discountEligible ?? null,
            waveGuardTierEligible: item.waveGuardTierEligible ?? null,
            countsTowardWaveGuardTier: item.countsTowardWaveGuardTier ?? null,
            perApp: item.perApp ?? null,
            // Mosquito lines carry perVisit/visits instead of
            // perApp/visitsPerYear (codex 2642 r4) — preserve both shapes so
            // the mirrored estimate can render per-application pricing.
            perVisit: item.perVisit ?? null,
            visits: item.visits ?? null,
            // Sold-scope flags the estimate's one-time copy pack reads
            // (flea retreat terms + yard scope) — dropped here, the public
            // flea quote could never show its exact guarantee (GH codex
            // #3845 r1 P2).
            warrantyType: item.warrantyType ?? null,
            guaranteeWindowDaysAfterFollowUp: item.guaranteeWindowDaysAfterFollowUp ?? null,
            maxIncludedRetreats: item.maxIncludedRetreats ?? null,
            exteriorStatus: item.exteriorStatus ?? null,
            // Flea size rule the row was quoted under (estimate-flea-size-replay reads it; an unstamped flea row replays as pre-2026-11-26).
            ...(item.fleaSizeBasis ? { fleaSizeBasis: item.fleaSizeBasis, footprintUsed: item.footprintUsed ?? null, footprintSource: item.footprintSource ?? null, ...(item.fleaPostedHomeSqFt ? { fleaPostedHomeSqFt: item.fleaPostedHomeSqFt } : {}) } : {}),
            // Bed bug and rodent guarantee rows: the size the row priced on and its source (the replay restores a lookup-measured home from it).
            ...(item.homeSizeBasis ? { homeSizeBasis: item.homeSizeBasis, footprintUsed: item.footprintUsed, footprintSource: item.footprintSource, fleaPostedHomeSqFt: item.fleaPostedHomeSqFt } : {}),
            // Palm-injection lines carry cadence ONLY as appsPerYear (the
            // palm pricer emits no visits/frequency) — dropping it here
            // left the mirrored draft cadence-less, so a palm-only handoff
            // could never resolve a series plan (codex #3504 r3).
            appsPerYear: item.appsPerYear ?? null,
            // The engine emits BOTH a textual cadence (frequency:
            // 'monthly') and the authoritative numeric visitsPerYear —
            // the fallback below let the text shadow the number, so the
            // audit guessed the 4-visit default and costed monthly pest
            // at a third of its real COGS (GH codex P1).
            visitsPerYear: item.visitsPerYear ?? null,
            frequency: item.frequency ?? item.visitsPerYear ?? null,
            // Recurring foam carries an operator-chosen cadence + tier labor
            // duration; keep them so the accept/render/booking paths present the
            // sold cadence and reserve a long-enough slot (not quarterly/45-90min).
            cadence: item.cadence ?? null,
            estimatedDurationMinutes: item.estimatedDurationMinutes ?? null,
            // Curve stamp for the version-aware pest floors: the preference/
            // accept routes reconstruct the pest line from this mirror and
            // treat an unstamped line as legacy v1 — dropping the stamp here
            // would clamp a v2 quote's opt-outs at the lower v1 floor
            // (codex #2966 r5 P1).
            pricingVersion: item.pricingVersion ?? undefined,
            // Commercial auto-priced lines: keep the estimated-pricing metadata
            // (disclaimer/confidence/tax) so the accept/render path shows it.
            estimatedPricing: item.estimatedPricing === true ? true : undefined,
            disclaimer: item.disclaimer ?? undefined,
            commercialPricingMode: item.commercialPricingMode ?? undefined,
            isCommercial: item.isCommercial === true ? true : undefined,
            pricingConfidence: item.pricingConfidence ?? undefined,
            taxable: typeof item.taxable === 'boolean' ? item.taxable : undefined,
            taxCategory: item.taxCategory ?? undefined,
            // Flat commercial pricing — keep the exclusion so the accept path
            // never applies a WaveGuard/% discount to it.
            discountable: item.discountable === false ? false : undefined,
            excludeFromPctDiscount: item.excludeFromPctDiscount === true ? true : undefined,
            // The priced treatable area + provenance (lawn/commercial lawn
            // lines): the estimate view's measured-basis line reads these off
            // the mirrored draft when staff later sends it (codex #3376 r2 —
            // without them the slim mirror can never render the area line).
            lawnSqFt: item.lawnSqFt ?? undefined,
            turfSf: item.turfSf ?? undefined,
            turfBasis: item.turfBasis ?? undefined,
            // Commercial pest interior-service option (owner 2026-08-17):
            // the quote-time snapshot + sold-scope marker must survive this
            // thin mirror or a wizard-created commercial quote can never
            // offer the customer selector, and acceptance can't derive the
            // tech EXTERIOR ONLY scope (codex #3432 r7).
            interiorOption: item.interiorOption ?? undefined,
            interiorScope: item.interiorScope ?? undefined,
            // Rodent billing-unit marker + allowance (2026-08-29, codex
            // #3591 r6): without them the mirrored row reads as a LEGACY
            // monthly-billed rodent plan — discount-ineligible and showing
            // the list rate instead of the engine-authorized net.
            perApplicationBilled: item.perApplicationBilled === true ? true : undefined,
            stations: Number(item.stations) > 0 ? Number(item.stations) : undefined,
            // WaveGuard posture frozen EXPLICITLY at quote time (codex #3591
            // r45 local P0): the default qualifying/discountable posture must
            // survive this compact mirror too, or the replay signal reads
            // null and a later admin flag flip re-prices the sent token.
            ...(item.service === 'rodent_bait'
              && (item.perApplicationBilled === true || Number(item.stations) > 0 || item.pricingBasis === 'RODENT_BAIT_BRACKET')
              ? {
                tierQualifier: item.tierQualifier !== false && item.countsTowardWaveGuardTier !== false,
                countsTowardWaveGuardTier: item.tierQualifier !== false && item.countsTowardWaveGuardTier !== false,
                excludeFromPctDiscount: item.excludeFromPctDiscount === true || item.waveGuardDiscountEligible === false,
                waveGuardDiscountEligible: !(item.excludeFromPctDiscount === true || item.waveGuardDiscountEligible === false),
              }
              : {}),
          })),
          waveGuard: estimate?.waveGuard || null,
        },
        commercialEstimatedPricing: !!commercialDisclaimer,
        commercialDisclaimer: commercialDisclaimer || undefined,
        // Durable address block on the DRAFT: a booking link minted by an
        // earlier clean run stays HMAC-valid for days and re-checks this
        // draft through wizardDraftSelfServeBookable — the marker is what
        // that shared predicate reads, so the stale link dies with the
        // flag (codex #4667 r4 P1). Always written; false clears it once a
        // clean run refreshes the draft in place.
        addressUnverified: !!addressUnverified,
        // The structured audit beside the boolean, so a carry-over can put
        // the callback ask back on the current lead.
        addressUnverifiedFlag: addressUnverified || null,
      };
      if (quoteRequired) {
        // A quoteRequired draft with NO engine manual line (the unit-on-
        // multi-unit-parcel / low-confidence forces) must still persist a
        // quote-required spec item: the public estimate resolver derives
        // quote-required from the line items, so an empty specItems list
        // would let a staff-sent draft present the suppressed building-scale
        // price as acceptable again (Codex PR r1).
        const specLines = manualQuoteLines.length ? manualQuoteLines : [{
          service: serviceInterest || 'Service quote',
          quoteRequired: true,
          reason: quoteRequiredReason || 'manual_quote_required',
        }];
        estimateDataObj.result = buildQuoteRequiredEstimateResult(estimate, specLines);
      }
      const existingEst = await db('estimates')
        .where({ source: 'quote_wizard', status: 'draft' })
        .whereRaw("estimate_data->>'lead_id' = ?", [lead.id])
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .first();
      // A refreshed wizard draft whose ADDRESS changed must drop its stale
      // property_id (codex #3504 r11): the draft row is reused across
      // re-runs, the accept-time linkage links property_id on activation,
      // and linkAcceptedEstimateProperty prioritizes an existing
      // property_id over the address — a re-run for a different property
      // would otherwise stamp the next series with the OLD property.
      const wizardAddressChanged = (row) => String(row?.address || '').trim().toLowerCase()
        !== String(quoteFullAddress || '').trim().toLowerCase();
      // The locked draft's own county-roll marker survives a refresh whose
      // run got NO roll answer (outage, or a repeat lookup that minted a new
      // lead with no prior flag to recover): a clean answer clears it, a
      // changed address makes it moot, missing evidence keeps it (pre-push
      // audit P1). Read under the row lock.
      const carryDraftAddressBlock = (lockedRow) => {
        if (addressUnverified || rollAnsweredThisRun) return false;
        // Same PREMISE (street + locality, unit-insensitive), not the same
        // display string — an added apartment number is the same audited
        // house number (pre-push audit P1).
        if (!samePremiseDisplay(lockedRow?.address, quoteFullAddress)) return false;
        const data = typeof lockedRow?.estimate_data === 'string' ? (() => { try { return JSON.parse(lockedRow.estimate_data); } catch { return null; } })() : lockedRow?.estimate_data;
        if (data?.addressUnverified !== true) return false;
        if (data.addressUnverifiedFlag && typeof data.addressUnverifiedFlag === 'object') carriedAddressFlag = data.addressUnverifiedFlag;
        return true;
      };
      const estFields = {
        customer_id: customerId,
        customer_name: cutChars(`${contactFirstName} ${contactLastName}`, ESTIMATE_CUSTOMER_NAME_MAX),
        customer_phone: contactPhone,
        customer_email: contactEmail,
        address: quoteFullAddress,
        monthly_total: monthly || null,
        annual_total: annual || null,
        onetime_total: oneTimeTotal || null,
        service_interest: serviceInterest,
        lead_source: sourceMeta.leadSourceName,
        lead_source_detail: sourceMeta.leadSourceDetail,
        estimate_data: estimateDataObj,
        // Engine-priced wizard quote → explicit SERVER stamp (the send gate
        // fails closed on anything else); a quote-on-request key carries no
        // engine price and stays unstamped.
        pricing_authority: keyedQuoteOnRequest ? null : 'SERVER',
      };
      // Decide + inject the frozen fee, then write — all under the caller's
      // transaction with the target draft row locked, so a booking that
      // stamps pending_setup_fee and archives the draft (same row lock)
      // fully serializes with this refresh: the post-booking decision sees
      // the stamp and revives the draft with a WAIVER, never a second
      // chargeable quote.
      const applySetupFeeQuote = async (q) => {
        setupFeeQuote = await decideSetupFeeQuote(q, existingEst ? existingEst.id : null);
        if (setupFeeQuote) estimateDataObj.setupFeeQuote = setupFeeQuote;
        else delete estimateDataObj.setupFeeQuote;
        // A ZERO rodent-setup decision (claim already queued on the account,
        // or the customer-favorable lookup-failure waiver) must also remove
        // the engine's positive rodent_bait_setup row and its share of the
        // one-time total from the persisted draft — otherwise a refreshed or
        // staff-sent draft would still display and invoice the setup the
        // decision waived (codex #3591 r26 P1). frozenRodentBaitSetupAmount
        // honors the persisted zero decision as the belt.
        if (setupFeeQuote?.kind === 'rodent_bait_setup' && !(Number(setupFeeQuote.amount) > 0)) {
          const removed = stripWaivedRodentSetupFromDraft(estimateDataObj);
          if (removed > 0) {
            oneTimeTotal = Math.max(0, Math.round((oneTimeTotal - removed) * 100) / 100);
            estFields.onetime_total = oneTimeTotal || null;
          }
        }
      };
      if (existingEst) {
        // archived_at: null revives a draft the self-booking path retired
        // after consuming it (booking.js stamps the fee + archives) — a
        // fresh wizard run is a new live quote with a new frozen decision.
        // Revalidated under the row lock: only the wizard's own DRAFT may
        // be refreshed (mirror of the duplicate-path hard block), and the
        // archive is cleared ONLY when a consuming self-booking exists
        // (source_estimate_id correlation) — a STAFF-archived draft stays
        // archived and untouched: the response still carries this run's
        // pricing, it just mints no self-book handoff for it.
        await db.transaction(async (trx) => {
          await draftVerdictLock(trx);
          const lockedEst = await trx('estimates')
            .where({ id: existingEst.id })
            .forUpdate()
            .first('id', 'source', 'status', 'archived_at', 'address', 'estimate_data');
          if (!lockedEst || lockedEst.source !== 'quote_wizard' || lockedEst.status !== 'draft') return;
          const draftState = await wizardDraftConsumedState(trx, existingEst.id, lockedEst.archived_at);
          if (draftState === 'staff_archived') return;
          await applySetupFeeQuote(trx);
          let carried = carryDraftAddressBlock(lockedEst);
          let clearedUnderLock = false;
          {
            const rec = await reconcileUnderLock(trx, { carriedFlag: carried ? carriedAddressFlag : null });
            if (!carried && rec.newerFlag) { carried = true; carriedAddressFlag = rec.newerFlag; }
            if (rec.newerClean) { carried = false; clearedUnderLock = true; addressUnverified = null; cleanEvidenceAt = rec.newerClean; }
          }
          if (carried) draftAddressBlockCarried = true;
          if (draftState === 'consumed_keep_immutable') {
            const minted = await insertFreshWizardDraft(trx, {
              leadId: lead.id,
              priorEstimateId: existingEst.id,
              estFields,
              estimateDataObj,
              carried,
              carriedAddressFlag,
              clearedUnderLock,
            });
            draftEstimateId = minted.id;
            draftReconcileFailed = minted.claimBlocked;
            return;
          }
          // Never over a LIVE delivery claim (pre-push audit P1 after r45):
          // this whole-blob refresh would erase the delivering_at / token
          // another request holds across its provider sends, and a flag
          // stamped here would then be withdrawn under nobody's claim. A
          // refused refresh is retryable: no handoff is minted for it.
          const { DELIVERY_CLAIM_NOT_LIVE_SQL: CLAIM_NOT_LIVE } = require('../utils/estimate-claim-sql');
          const refreshedExisting = await trx('estimates').where({ id: existingEst.id }).whereRaw(CLAIM_NOT_LIVE).update({
            ...estFields,
            ...(carried ? { estimate_data: { ...estimateDataObj, addressUnverified: true, addressUnverifiedFlag: carriedAddressFlag, addressUnverifiedClearedBy: null } } : {}),
            ...(clearedUnderLock ? { estimate_data: { ...estimateDataObj, addressUnverified: false, addressUnverifiedFlag: null } } : {}),
            ...(wizardAddressChanged(lockedEst) ? { property_id: null } : {}),
            archived_at: null,
            updated_at: new Date(),
          });
          if (refreshedExisting === 1) {
            draftEstimateId = existingEst.id;
          } else {
            draftReconcileFailed = true;
            logger.info(`[public-quote] wizard draft ${existingEst.id} is under a live delivery claim — refresh refused, no handoff minted for lead ${lead.id} (retryable)`);
          }
        });
      } else {
        await withAutomatedEstimatePhoneLock(contactPhone, async (trx) => {
          // An untouched web-form draft alone does not block (owner
          // 2026-11-21; withoutFormShellBlock, dark behind its gate).
          const duplicateBlock = await withoutFormShellBlock(
            trx,
            await blockIfAutomatedEstimateDuplicate(contactPhone, { database: trx }),
            { phone: contactPhone, address: quoteFullAddress, customerId, email: contactEmail },
          );
          if (duplicateBlock) {
            // A wizard re-run by the same phone lands here with a NEW lead
            // id (the lead_id-keyed lookup above only matches re-submits of
            // the same lead). If the open estimate is the wizard's own
            // draft, refresh it with this run instead of discarding it —
            // otherwise the pipeline keeps the stale draft (e.g. a
            // commercial divert) and silently loses the newer priced quote
            // (owner-hit, 2026-06-12). Anything else — admin/tech estimate,
            // or a wizard draft already promoted to sent/viewed — keeps the
            // hard block so wizard data never clobbers a working estimate.
            if (shouldRefreshWizardDraft(duplicateBlock)) {
              // Re-validate under the row lock, not the pre-lock snapshot:
              // staff can promote or archive this draft between the
              // duplicate read and FOR UPDATE. A promoted/archived row must
              // not mint a handoff — the guarded update would affect zero
              // rows (or overwrite an archived row that stays archived)
              // while draftEstimateId still disclosed a fee and minted a
              // token whose live shape confirmation then rejects (Codex
              // #3489 follow-up). draftEstimateId is set ONLY when the
              // locked row is still the wizard's own live draft and the
              // update actually landed.
              await draftVerdictLock(trx);
              const lockedDup = await trx('estimates')
                .where({ id: duplicateBlock.existingEstimateId })
                .forUpdate()
                .first('id', 'source', 'status', 'archived_at', 'address', 'estimate_data');
              if (lockedDup && lockedDup.source === 'quote_wizard'
                && lockedDup.status === 'draft' && !lockedDup.archived_at) {
                await applySetupFeeQuote(trx);
                let carried = carryDraftAddressBlock(lockedDup);
                let clearedUnderLock = false;
                {
                  const rec = await reconcileUnderLock(trx, { carriedFlag: carried ? carriedAddressFlag : null });
                  if (!carried && rec.newerFlag) { carried = true; carriedAddressFlag = rec.newerFlag; }
                  if (rec.newerClean) { carried = false; clearedUnderLock = true; addressUnverified = null; cleanEvidenceAt = rec.newerClean; }
                }
                if (carried) draftAddressBlockCarried = true;
                const refreshed = await trx('estimates')
                  .where({ id: duplicateBlock.existingEstimateId, source: 'quote_wizard', status: 'draft' })
                  // …never over a LIVE delivery claim (pre-push audit P1
                  // after r45) — same rule as the lead-keyed refresh above.
                  .whereRaw(require('../utils/estimate-claim-sql').DELIVERY_CLAIM_NOT_LIVE_SQL)
                  .update({
                    ...estFields,
                    ...(carried ? { estimate_data: { ...estimateDataObj, addressUnverified: true, addressUnverifiedFlag: carriedAddressFlag, addressUnverifiedClearedBy: null } } : {}),
                    ...(clearedUnderLock ? { estimate_data: { ...estimateDataObj, addressUnverified: false, addressUnverifiedFlag: null } } : {}),
                    ...(wizardAddressChanged(lockedDup) ? { property_id: null } : {}),
                    updated_at: new Date(),
                  });
                if (refreshed === 1) {
                  draftEstimateId = duplicateBlock.existingEstimateId;
                  logger.info(`[public-quote] Estimate mirror refreshed wizard draft ${duplicateBlock.existingEstimateId} for lead ${lead.id} (same-phone re-run)`);
                } else {
                  // The locked row was live but the guarded write landed
                  // nowhere: a delivery claim is live on it — retryable.
                  draftReconcileFailed = true;
                  logger.info(`[public-quote] wizard draft ${duplicateBlock.existingEstimateId} is under a live delivery claim — refresh refused, no handoff minted for lead ${lead.id} (retryable)`);
                }
              } else {
                logger.info(`[public-quote] Wizard draft ${duplicateBlock.existingEstimateId} changed under lock (promoted/archived) — refresh skipped, no handoff minted for lead ${lead.id}`);
              }
            } else {
              logger.info(`[public-quote] Estimate mirror blocked by duplicate estimate ${duplicateBlock.existingEstimateId} for lead ${lead.id}`);
            }
          } else {
            // New draft: nothing to lock (no row, no handoff token exists
            // yet), but the queued-obligation check still rides this trx.
            await applySetupFeeQuote(trx);
            // The NEW row gets the same lock-and-reconcile as a refresh: a
            // flag a concurrent lookup committed since the reconciliation
            // released its lock rides onto the inserted draft (codex r22
            // P1).
            await draftVerdictLock(trx);
            const recInsert = await reconcileUnderLock(trx);
            const newerForInsert = recInsert.newerFlag || null;
            if (newerForInsert) { draftAddressBlockCarried = true; carriedAddressFlag = newerForInsert; }
            if (recInsert.newerClean) { addressUnverified = null; cleanEvidenceAt = recInsert.newerClean; }
            const [inserted] = await trx('estimates').insert({
              ...estFields,
              ...(newerForInsert ? { estimate_data: { ...estimateDataObj, addressUnverified: true, addressUnverifiedFlag: newerForInsert, addressUnverifiedClearedBy: null } } : {}),
              ...(recInsert.newerClean ? { estimate_data: { ...estimateDataObj, addressUnverified: false, addressUnverifiedFlag: null } } : {}),
              status: 'draft',
              source: 'quote_wizard',
            }).returning('id');
            draftEstimateId = inserted?.id || inserted || null;
          }
        });
      }
    } catch (e) {
      draftReconcileFailed = true;
      logger.error(`[public-quote] Estimate upsert failed — self-book handoff withheld: ${e.message}`);
    }
    await require('../services/estimate-sold-by').autoFillSoldByBestEffort(draftEstimateId, 'public-quote');
    // A carried draft block puts its structured audit back on the CURRENT
    // lead (own row, this run's insert/update above) so the lead card shows
    // the callback ask the draft still enforces (pre-push audit P1).
    // Written under the contact-pair lock, and only if the carried
    // evidence still wins: a lookup or staff confirmation committed after
    // the draft transaction must not have its newer verdict overwritten.
    // Both keys land together so address_unverified never disagrees with
    // address_verdict (pre-push audit P1 on r24).
    const carryFlagToLead = async () => {
      if (!(draftAddressBlockCarried && carriedAddressFlag && lead?.id)) return;
      try {
        await db.transaction(async (trx) => {
          await draftVerdictLock(trx);
          const rec = await reconcileUnderLock(trx, { carriedFlag: carriedAddressFlag });
          if (rec.newerClean) {
            logger.info('[public-quote] carried address flag not written — a clean verdict committed after it');
            return;
          }
          // The newest winning flag lands, never an older carried one over
          // a concurrently updated lead (codex r34 P1).
          if (rec.newerFlag) carriedAddressFlag = rec.newerFlag;
          const verdict = { ...buildAddressVerdict({ flag: carriedAddressFlag, address: normalizedAddress }), at: carriedAddressFlag.flagged_at || new Date().toISOString() };
          await trx('leads').where({ id: lead.id }).update({
            extracted_data: trx.raw("COALESCE(extracted_data, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ address_unverified: carriedAddressFlag, address_verdict: verdict })]),
            updated_at: new Date(),
          });
        });
      } catch (carryErr) {
        // FAIL CLOSED (codex r32 P1): when the draft is the only carrier of
        // the block, a lead returned without its flag lets a bare booking
        // request book the county-rejected premise. The caller refuses the
        // run; the visitor retries.
        logger.error(`[public-quote] carried address flag not written to the lead: ${carryErr.code || carryErr.name || 'error'}`);
        throw carryErr;
      }
    };
    try {
      await carryFlagToLead();
    } catch {
      return res.status(503).json({ error: 'We could not finish checking this address. Please try again in a moment.' });
    }

    try {
      const NotificationService = require('../services/notification-service');
      await NotificationService.notifyAdmin(
        'new_lead',
        quoteRequired
          ? (quoteIsPricedByTeam ? `Estimate requested: ${contactFirstName} ${contactLastName}` : `Manual quote needed: ${contactFirstName} ${contactLastName}`)
          : `Calculator quote: ${contactFirstName} ${contactLastName}`,
        `${quoteRequired
          ? (quoteIsPricedByTeam
            ? `${serviceInterest} · quote on request (website product pick) · ${quoteFullAddress}`
            : quoteRequiredReason === PLUGGING_AREA_REQUIRED_REASON
              ? `${serviceInterest} · needs the area to plug (sq ft) · ${quoteFullAddress}`
            : quoteRequiredReason === 'mosquito_lot_above_2_acres'
              ? `${serviceInterest} · ${manualQuoteLine?.mosquitoLotAtRecordCap === true ? MOSQUITO_LOT_AT_RECORD_CAP_TEXT : 'Lot above 2 acres: set the mosquito price by hand'} · ${quoteFullAddress}`
            : isResidentialVerificationHold(quoteRequiredReason, manualQuoteLine)
              ? `${serviceInterest} · needs property confirmation (${residentialVerificationLabel(quoteRequiredReason)}) · ${quoteFullAddress}`
              : `${serviceInterest} · commercial manual quote · ${quoteFullAddress}`)
          : isOneTimeOnly
            ? `${serviceInterest} · $${Math.round(oneTimeTotal)} one-time · ${quoteFullAddress}`
            : `${serviceInterest} · $${monthly.toFixed(2)}/mo · ${quoteFullAddress}`}${duplicateOfLeadId ? ' · repeat of an open lead (filed as duplicate)' : ''}`,
        // createdLead: the lead is this wizard run's own row (lead_type quote_wizard: inserted above, or minted by its
        // property-lookup stage), not a repeat filed as a duplicate, nor a voicemail or inbound-call lead the prefill
        // token attached this form to. The new-lead re-alert (new-lead-reminder.js intakeMarked) then counts a person's
        // contact from the lead's creation, not only from this bell, and only within 15 minutes of that creation.
        // bannerKind: a row that rings also sends ONE phone banner, at any hour, like a web form lead (bell-banners.js
        // kind new_lead_quote). The option is never stored, so the bell row is written exactly as without it.
        { icon: '\u{1F4B0}', link: `/admin/leads?lead=${lead.id}`, bannerKind: 'new_lead_quote', metadata: { leadId: lead.id, ...(duplicateOfLeadId ? { duplicateOfLeadId } : { createdLead: lead.lead_type === 'quote_wizard' }) } }
      );
    } catch (e) {
      logger.error(`[public-quote] Admin notify failed: ${e.message}`);
    }

    let bookingUrl = null;
    let bookingServiceLabel = null;
    // Commercial auto-priced quotes do NOT get a generic self-booking link: the
    // /book flow defaults a missing duration to ~60 min, so a no-size-cap
    // commercial job (priced from tens of thousands of sqft) could self-book a
    // residential-length slot. The price still shows instantly; a team member
    // schedules the (longer, route-sensitive) commercial visit.
    // estimateBlocksSelfBookLink adds two more no-link shapes: mixed
    // recurring + one-time quotes (the /book path would never bill the
    // one-time add-on) and bed bug (no right-sized bookable slot).
    // A keyed product the Service Library has set booking_enabled=false
    // prices instantly but never mints a self-book slot (GH codex #3585).
    const keyedNotBookable = !!(keyedService && keyedService.booking_enabled === false);
    // A house number the county roll could not vouch for gets NO self-book
    // link and no website publication: the price still shows, but the
    // visitor must not book (or publish) the bad address before the
    // callback confirms it — the exact incident path (codex #4667 r3 P1).
    // Rechecked once more right before the handoff is minted (codex r24
    // P1): a /property-lookup that committed a county flag AFTER this
    // run's draft transaction released the contact-pair lock has already
    // stamped the draft blocked, but this request's local verdict is stale
    // and would still mint and send a /book URL that /booking/confirm then
    // refuses with ADDRESS_UNVERIFIED. Under the same lock, the newest
    // matching flag newer than this run's clean evidence withholds the
    // handoff (and lands on the current lead). The persisted draft verdict
    // is not rewritten at this point (fail closed; the next run clears it
    // under the draft lock).
    if (!addressUnverified && !draftAddressBlockCarried && contactEmail && contactPhone) {
      try {
        const late = await db.transaction(async (trx) => {
          await draftVerdictLock(trx);
          return reconcileUnderLock(trx);
        });
        if (late.newerFlag) {
          draftAddressBlockCarried = true;
          carriedAddressFlag = late.newerFlag;
          logger.info('[public-quote] address flag committed after the draft write — handoff withheld');
          await carryFlagToLead();
        }
      } catch (recheckErr) {
        // FAIL CLOSED: without the recheck a link could go out to a number
        // the roll has just refused; the visitor retries, nothing is lost.
        logger.error(`[public-quote] pre-handoff address recheck failed — refusing the run: ${recheckErr.code || recheckErr.name || 'error'}`);
        return res.status(503).json({ error: 'We could not finish checking this address. Please try again in a moment.' });
      }
    }
    // Two different reasons withhold the link: an ADDRESS verdict (this
    // run's flag or a carried draft hold) also quarantines earlier
    // publications below; a failed draft reconciliation only withholds —
    // an unrelated upsert error must never archive valid publications or
    // stamp legacy rows blocked with no flag (pre-push audit P1 after r27).
    const addressVerdictBlocks = !!addressUnverified || draftAddressBlockCarried;
    const selfBookBlockedByAddress = addressVerdictBlocks || draftReconcileFailed;
    if (draftReconcileFailed && !addressVerdictBlocks) {
      logger.info('[public-quote] self-book link withheld — the draft reconciliation did not complete; the visitor retries');
    }
    if (addressVerdictBlocks) {
      logger.info('[public-quote] self-book link withheld — address flagged by the county-roll audit; office confirms on the callback');
      // A website estimate an EARLIER run already published for this lead
      // (publication promotes the row to `sent`, past the draft predicate)
      // stays customer-viewable and acceptable on its old token — archive
      // it so /estimate/:token and accept refuse it (both reject
      // archived_at outright); the office re-sends once the address is
      // confirmed (codex #4667 r5 P1). Own lead only; best-effort.
      try {
        // sent AND viewed: opening the link flips the row to 'viewed'
        // (estimate-public), which is just as acceptable (pre-push audit P1).
        // A repeat /property-lookup mints a NEW lead row (only a prefill
        // token re-attaches), so the earlier publication is found by the
        // visitor's verified ownership — the typed email, the same proof
        // the lead UPDATE uses — plus the same street line, not by lead id
        // alone (pre-push audit P1). Own publications only.
        // Candidates: this lead's own, or — ownership without a token —
        // BOTH typed contact factors (the pair the same-phone draft refresh
        // trusts); then the audited PREMISE is matched in code (street
        // with any unit stripped, plus the complete locality), never an
        // email plus a street with a mistyped locality (pre-push audit
        // P0) and never a display string a unit changes (pre-push audit P1).
        // Withdrawal and its critical audit row commit TOGETHER: a lost
        // audit row for a system-initiated archival is worse than a failed
        // run (codex r8 P2). The marker on the row is the durable guard
        // (estimateOffCustomerSurface) if this transaction fails.
        const { withdrawFlaggedPublications } = require('../services/website-quote-withdrawal');
        const withdrawn = await db.transaction(async (trx) => {
          await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['address-verdict', contactPairLockKey(contactEmail, contactPhone)]);
          // A staff clean verdict that committed after this run's draft
          // transaction (the office confirmed the number while this
          // request paused) outranks the local flag: withdrawing on it
          // would re-block the confirmed draft or archive a publication
          // the office just sent. Judged under this lock (pre-push audit
          // P1 on r24). The link stays withheld for this run — the
          // visitor's next run, or the office, hands it over.
          const rec = await reconcileUnderLock(trx, { carriedFlag: draftAddressBlockCarried ? carriedAddressFlag : null });
          if (rec.newerClean) {
            logger.info('[public-quote] withdrawal skipped — a clean verdict committed after this run\'s flag');
            return [];
          }
          return withdrawFlaggedPublications(trx, {
            leadId: lead.id, contactEmail, contactPhone, fullAddress: quoteFullAddress, flag: addressUnverified || carriedAddressFlag || null,
          });
        });
        if (withdrawn.length) {
          logger.info(`[public-quote] withdrew ${withdrawn.length} published website estimate(s) for the flagged address`);
        }
      } catch (withdrawErr) {
        // FAIL CLOSED: the off-surface marker is written inside the same
        // transaction and rolled back with it, so an earlier publication
        // would stay viewable and acceptable at the flagged number. The
        // visitor retries; nothing has been priced away (codex r9 P1).
        logger.error(`[public-quote] website estimate withdrawal failed — refusing the flagged run: ${withdrawErr.code || withdrawErr.name || 'error'}`);
        return res.status(503).json({ error: 'We could not finish checking this address. Please try again in a moment.' });
      }
    }
    if (!quoteRequired && !commercialDetected && !estimateBlocksSelfBookLink(estimate) && !keyedNotBookable && !selfBookBlockedByAddress) {
      try {
        let bookingServiceId;
        let recurringServiceLabelParam = null;
        if (isOneTimeOnly) {
          const { bookingServiceFor } = require('./estimate-public');
          const bookingService = bookingServiceFor(serviceInterest);
          bookingServiceId = bookingService.id;
          bookingServiceLabel = serviceInterest || bookingService.label;
        } else {
          // Derive the booking service from the PRICED lines, not the raw
          // service selection — in a mixed commercial quote the pest line is
          // manual (not bookable) while lawn/tree are priced, so booking must
          // point at what the lead can actually book.
          const pricedServiceKeys = new Set(
            (estimate?.lineItems || [])
              .filter((l) => l && !isManualQuoteLine(l) && (Number(l.annual) > 0 || Number(l.price) > 0))
              .map((l) => l.service)
          );
          const wantsPest = pricedServiceKeys.has('pest_control');
          const wantsLawn = pricedServiceKeys.has('lawn_care') || pricedServiceKeys.has('commercial_lawn');
          // palm_injection books under the tree_shrub visit — same bucket
          // bookingServiceFor() collapses 'palm' labels into on the one-time
          // path; without it a palm-only recurring quote falls to Lawn Care.
          const wantsTreeShrub = pricedServiceKeys.has('tree_shrub')
            || pricedServiceKeys.has('commercial_tree_shrub')
            || pricedServiceKeys.has('palm_injection');
          // Recurring programs beyond pest/lawn/tree map to their own funnel
          // services — previously they fell through to the Lawn Care link, so
          // a mosquito/termite/rodent quote invited the customer into the
          // wrong booking flow (Codex #2964 r2). Keep these branches in sync
          // with RECURRING_FUNNEL_MAPPABLE_SERVICES in booking-pay-at-visit.js
          // — confirm re-checks the same mappability before honoring a stale
          // handoff token (drafts refresh in place).
          const wantsMosquito = pricedServiceKeys.has('mosquito');
          const wantsTermite = pricedServiceKeys.has('termite_bait') || pricedServiceKeys.has('termite_bond');
          const wantsRodent = pricedServiceKeys.has('rodent_bait');
          if (wantsPest) {
            bookingServiceId = 'pest_control';
            bookingServiceLabel = wantsLawn ? 'Pest Control & Lawn Care' : 'Pest Control';
          } else if (wantsLawn) {
            bookingServiceId = 'lawn_care';
            bookingServiceLabel = 'Lawn Care';
          } else if (wantsTreeShrub) {
            // Tree/shrub-only (incl. commercial_tree_shrub auto-priced) must not
            // fall back to the Lawn Care booking link.
            bookingServiceId = 'tree_shrub';
            if (pricedServiceKeys.has('tree_shrub') || pricedServiceKeys.has('commercial_tree_shrub')) {
              bookingServiceLabel = 'Tree & Shrub';
            } else {
              // Palm-only rides the tree_shrub booking service, but the
              // visit's persisted service type must say what was quoted —
              // /booking stores quoted_service_label as resolvedServiceType.
              bookingServiceLabel = 'Palm Injections';
              recurringServiceLabelParam = bookingServiceLabel;
            }
          } else if (wantsMosquito) {
            bookingServiceId = 'mosquito';
            bookingServiceLabel = 'Mosquito Control';
          } else if (wantsTermite) {
            bookingServiceId = 'termite';
            bookingServiceLabel = 'Termite Inspection';
          } else if (wantsRodent) {
            bookingServiceId = 'rodent';
            bookingServiceLabel = 'Rodent Control';
          } else {
            // No funnel service matches this recurring shape (e.g. recurring
            // foam, guarantee-only programs). A misrouted link is worse than
            // no link — withhold the self-book URL (bookingUrl stays null;
            // email/SMS/astro all render their team-will-reach-out copy).
            bookingServiceId = null;
          }
        }
        if (bookingServiceId) {
        const bookingSource = isOneTimeOnly ? 'quote-wizard-onetime' : 'quote-wizard';
        const bookingParams = new URLSearchParams({ service: bookingServiceId, source: bookingSource });
        if (isOneTimeOnly && bookingServiceLabel) bookingParams.set('service_label', bookingServiceLabel);
        else if (recurringServiceLabelParam) bookingParams.set('service_label', recurringServiceLabelParam);
        // Lead correlation: /booking/confirm converts the quote's lead to won
        // only when the booking seeds a quarterly pest series OR carries
        // lead_id (booking.js `followUpRows.length > 0 || lead_id`). The
        // newly enabled non-pest/one-time handoffs seed no series, so without
        // this param their bookings stranded the lead in new_lead (Codex
        // #2964 r2). Not an identity input — booking.js treats lead_id as a
        // conversion signal only.
        bookingParams.set('lead', lead.id);
        // Quote→book handoff on EVERY self-book link (this builder already runs
        // only for self-bookable shapes — see the estimateBlocksSelfBookLink
        // gate above). The token is the customers-only gate pass
        // (GATE_BOOKING_CUSTOMERS_ONLY): without it a fresh quote-wizard lead
        // is refused at /booking/confirm and walled off the funnel they were
        // just invited into (owner directive 2026-07-23: the gate locks BARE
        // /book entries, never the estimator handoff). Whether the booking
        // also gets pay-at-visit PRICING is decided confirm-side per shape
        // (quarterly-pest-only, mixed-billing drift re-checked there) — an
        // unpriceable shape books price-less exactly as a bare entry did.
        if (draftEstimateId) {
          const { mintEstimateHandoffToken } = require('../utils/estimate-handoff-token');
          const inviteToken = mintEstimateHandoffToken(draftEstimateId);
          if (inviteToken) {
            bookingParams.set('estimate_id', draftEstimateId);
            bookingParams.set('estimate_token', inviteToken);
          }
        }
        const longBookingUrl = `${PORTAL_BASE_URL}/book?${bookingParams.toString()}`;
        bookingUrl = await shortenOrPassthrough(longBookingUrl, {
          kind: 'booking', entityType: 'leads', entityId: lead.id,
        });
        }
      } catch (e) {
        logger.error(`[public-quote] Booking URL failed: ${e.message}`);
      }
    }

    // Owner-approved website self-service: publish this run's eligible quote
    // using the same frozen send snapshot as other customer-visible estimates.
    // The legacy booking handoff is unchanged for deployed fleet consumers.
    let websiteEstimateUrl = null;
    if (req.body.websiteFlow === true && require('../config/feature-gates').isEnabled('websiteQuoteBooking')) {
      const selfBookable = !!bookingUrl && !!draftEstimateId;
      bookingUrl = null;
      if (selfBookable) {
        try {
          const { publishWebsiteQuote } = require('../services/website-quote-publication');
          const published = await publishWebsiteQuote({
            estimateId: draftEstimateId, leadId: lead.id, engineInput, engineResult: estimate,
            totals: { monthly_total: monthly, annual_total: annual, onetime_total: oneTimeTotal },
          });
          if (published) {
            websiteEstimateUrl = `${PORTAL_BASE_URL}/estimate/${published.token}?website=1`;
            bookingUrl = websiteEstimateUrl;
          }
        } catch (publishError) {
          logger.warn('[public-quote] Website publication unavailable', { estimateId: draftEstimateId, code: publishError.code || 'publication_failed' });
        }
      }
    }

    // The LAST recheck, after publication and immediately before the
    // customer delivery below (codex r31 P1): the pre-handoff recheck
    // released the contact-pair lock before URL shortening, publication and
    // the sends, so a /property-lookup that commits a county flag in that
    // window has blocked or archived the draft while this request still
    // holds a live bookingUrl. Under the same lock: a newer matching flag
    // withholds the link, withdraws this run's own publication and lands on
    // the lead. A failed recheck refuses the run (fail closed).
    // Re-run immediately before EACH provider send (codex r32 P1): the
    // email is awaited first and the SMS follows, so the SMS gets its own
    // locked recheck rather than reusing the email's answer.
    const recheckBeforeSend = async () => {
      if (!((bookingUrl || websiteEstimateUrl) && !addressUnverified && !draftAddressBlockCarried && contactEmail && contactPhone)) return;
      {
        const late = await db.transaction(async (trx) => {
          await draftVerdictLock(trx);
          const rec = await reconcileUnderLock(trx);
          if (rec.newerFlag) {
            const { withdrawFlaggedPublications } = require('../services/website-quote-withdrawal');
            await withdrawFlaggedPublications(trx, {
              leadId: lead.id, contactEmail, contactPhone, fullAddress: quoteFullAddress, flag: rec.newerFlag,
            });
          }
          return rec;
        });
        if (late.newerFlag) {
          draftAddressBlockCarried = true;
          carriedAddressFlag = late.newerFlag;
          bookingUrl = null;
          websiteEstimateUrl = null;
          logger.info('[public-quote] address flag committed before delivery — link withheld and this run\'s publication withdrawn');
          await carryFlagToLead();
        }
      }
    };
    try {
      await recheckBeforeSend();
    } catch (deliveryRecheckErr) {
      logger.error(`[public-quote] pre-delivery address recheck failed — refusing the run: ${deliveryRecheckErr.code || deliveryRecheckErr.name || 'error'}`);
      return res.status(503).json({ error: 'We could not finish checking this address. Please try again in a moment.' });
    }
    // A DELIVERY CLAIM on the linked estimate across BOTH provider sends
    // (codex #4667 r45 P1): the rechecks above release the contact-pair
    // lock before each provider call, so a lookup flagging this premise in
    // that gap could withdraw the publication while the email / text still
    // carries its link. The withdrawal refuses to commit while a claim is
    // fresh (the same protocol the admin send and the extension use);
    // token-fenced release after the SMS leg, TTL otherwise. No claim
    // (off-surface since the recheck, or another sender's live claim) →
    // the links are withheld, fail closed.
    let quoteDeliveryClaimToken = null;
    if ((bookingUrl || websiteEstimateUrl) && !draftEstimateId) {
      // A BARE link with no claimable draft (mirroring skipped — a
      // non-wizard estimate already stands for this contact) has nothing
      // the withdrawal can see: a county flag committed between the last
      // recheck and the provider call would leave the visitor a link that
      // /booking/confirm then refuses. Withheld, fail closed (codex r47
      // P1); the office follows up from the standing estimate.
      bookingUrl = null;
      websiteEstimateUrl = null;
      logger.info(`[public-quote] self-book link withheld for lead ${lead.id} — no claimable draft to fence the delivery`);
    }
    if (draftEstimateId && (bookingUrl || websiteEstimateUrl)) {
      const token = require('crypto').randomUUID();
      try {
        const { ADDRESS_UNVERIFIED_ABSENT_SQL, DELIVERY_CLAIM_NOT_LIVE_SQL } = require('../utils/estimate-claim-sql');
        const CLAIM_STAMP_SQL = "jsonb_set(COALESCE(estimate_data, '{}'::jsonb), '{estimatorEngine}', COALESCE(estimate_data->'estimatorEngine', '{}'::jsonb) || jsonb_build_object('delivering_at', ?::text, 'delivering_token', ?::text), true)";
        const taken = await db.transaction(async (trx) => {
          // A GROUPED draft's link renders its published siblings too: group
          // advisory lock first, then the anchor, then every link-visible
          // sibling locked in id order, verified on-surface and claimed with
          // the same token — the admin send's and the extension's protocol
          // (codex r48 P1). Any short claim rolls the whole attempt back.
          const groupRow = await trx('estimates').where({ id: draftEstimateId }).first('estimate_group_id');
          if (groupRow?.estimate_group_id) {
            await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['estimate-group-send', String(groupRow.estimate_group_id)]);
          }
          const row = await trx('estimates')
            .where({ id: draftEstimateId })
            .whereNull('archived_at')
            .whereRaw(ADDRESS_UNVERIFIED_ABSENT_SQL)
            .whereRaw(DELIVERY_CLAIM_NOT_LIVE_SQL)
            .forUpdate()
            .first('id');
          if (!row) return false;
          let visibleSiblingIds = [];
          if (groupRow?.estimate_group_id) {
            const siblings = await trx('estimates')
              .where({ estimate_group_id: groupRow.estimate_group_id })
              .whereNot({ id: draftEstimateId })
              .whereNull('archived_at')
              // …'sending' too: the public renderer's link-visible scope
              // includes it (codex r51 P1); a sibling under another sender's
              // live claim refuses this claim, which withholds the sends.
              .whereIn('status', ['sending', 'sent', 'viewed', 'expired'])
              .whereRaw("(status <> 'expired' OR ((sent_at IS NOT NULL OR viewed_at IS NOT NULL) AND COALESCE(disposition, '') <> 'expired_unsent'))")
              .orderBy('id')
              .forUpdate()
              .select('id', 'estimate_data');
            const { estimateOffCustomerSurface } = require('../utils/estimate-claim-sql');
            if (siblings.some((sib) => estimateOffCustomerSurface({ estimate_data: sib.estimate_data }))) return false;
            visibleSiblingIds = siblings.map((sib) => sib.id);
          }
          const claimedAt = new Date().toISOString();
          await trx('estimates').where({ id: draftEstimateId }).update({
            estimate_data: trx.raw(CLAIM_STAMP_SQL, [claimedAt, token]),
            updated_at: trx.fn.now(),
          });
          if (visibleSiblingIds.length) {
            const stamped = await trx('estimates')
              .whereIn('id', visibleSiblingIds)
              .whereRaw(DELIVERY_CLAIM_NOT_LIVE_SQL)
              .update({ estimate_data: trx.raw(CLAIM_STAMP_SQL, [claimedAt, token]), updated_at: trx.fn.now() });
            if (Number(stamped) !== visibleSiblingIds.length) {
              throw Object.assign(new Error('sibling delivery claim unavailable'), { code: 'SIBLING_CLAIM_UNAVAILABLE' });
            }
          }
          return true;
        });
        if (taken) {
          quoteDeliveryClaimToken = token;
        } else {
          bookingUrl = null;
          websiteEstimateUrl = null;
          logger.info('[public-quote] quote link withheld — the estimate left the customer surface (or is under another delivery) before the sends');
        }
      } catch (claimErr) {
        bookingUrl = null;
        websiteEstimateUrl = null;
        logger.warn(`[public-quote] quote delivery claim not taken — links withheld: ${claimErr.code || claimErr.name || 'db_error'}`);
      }
    }

    // Per-application phrasing when the quote resolves to one (owner
    // 2026-07-11: recurring emails lead per-application, never /mo where a
    // per-application figure exists; every amount shows cents). Multi-service
    // recurring quotes have no single per-application price AND must not
    // fall back to a combined monthly total (codex 2642 r3) — they defer to
    // the estimate the same way residential delivery emails do.
    const emailPerApp = quoteRequired ? null : derivePerApplication(estimate);
    const emailMultiRecurring = !quoteRequired && recurringQuoteLines(estimate).length > 1;
    const priceSummary = quoteRequired
      ? 'Manual review needed'
      : isOneTimeOnly
        ? `$${oneTimeTotal.toFixed(2)} one-time`
        // Commercial contract check FIRST (codex #3128 r5): commercial
        // pricers emit perApp + visit counts and the wizard supports
        // multi-service commercial selections, so both residential branches
        // below would otherwise describe a pay-monthly proposal per
        // application. Commercial is the documented exemption.
        : commercialDetected
          ? `$${monthly.toFixed(2)}/mo`
          : emailPerApp
            ? `$${Number(emailPerApp.amount).toFixed(2)}/application`
            : emailMultiRecurring
              ? 'Priced per application — full breakdown inside'
              // Last resort: a residential recurring line whose
              // per-application price could not be derived. Recurring work is
              // never described as a flat monthly charge (audit 2026-08-01) —
              // defer to the estimate rather than invent a cadence.
              : 'Priced per application — full breakdown inside';
    const nextStepSummary = quoteRequired
      ? 'A Waves team member will review the property details and follow up with the right quote.'
      : commercialDetected
        ? 'This is an estimated price based on your property details — a Waves team member will confirm it on site and schedule your service.'
        : !bookingUrl
          // No self-book link (mixed one-time add-on, bed bug, or link
          // failure) — never tell the lead to "book online" without one.
          ? 'A Waves team member will reach out shortly to get your service scheduled.'
          : 'You can book online now, or reply here if anything needs to be adjusted first.';

    await sendQuoteRequestEmail({
      lead,
      email: contactEmail,
      firstName: contactFirstName,
      requestedServices: serviceInterest,
      propertyAddress: quoteFullAddress,
      priceSummary,
      nextStepSummary,
      bookingUrl,
    });

    // Post-quote orchestration — customer self-serves with price + booking link.
    // The outbound-admin-call pattern is reserved for the no-price divert flow
    // via /api/leads (lead-webhook.js), where admin follow-up is actually needed.
    // Customer SMS: quote_wizard_booking_invite template (DB-editable).
    // NOT estimate_accepted_onetime — that copy ("Thanks for booking your
    // {service_label}") belongs to the estimate-acceptance moment; at the
    // quote moment nothing is booked yet, so leads were thanked for a
    // booking that doesn't exist (owner report, 2026-06-12).
    // The SMS's own locked recheck (codex r32 P1): the email above was
    // awaited first, and a flag that committed meanwhile must withhold
    // the link here too. Past the email, a failed recheck WITHHOLDS the
    // SMS (nothing else can be refused now) rather than sending a link it
    // could not vouch for.
    let smsLinkDeliverable = !!bookingUrl;
    if (smsLinkDeliverable) {
      try {
        await recheckBeforeSend();
        smsLinkDeliverable = !!bookingUrl;
      } catch (smsRecheckErr) {
        smsLinkDeliverable = false;
        // …and the JSON response's link and handoff token go with it (pre-push
        // audit P1 after r50): a recheck that could not vouch for the link
        // (a withdrawal refused by this run's own claim, say) must not hand
        // the same link back to the client either.
        bookingUrl = null;
        websiteEstimateUrl = null;
        logger.error(`[public-quote] pre-SMS address recheck failed — booking SMS and response link withheld: ${smsRecheckErr.code || smsRecheckErr.name || 'error'}`);
      }
    }
    if (normalizedPhone && !quoteRequired && bookingUrl && smsLinkDeliverable) {
      try {
        const customerBody = await renderTemplate(
          'quote_wizard_booking_invite',
          { first_name: contactFirstName, service_label: bookingServiceLabel || serviceInterest, booking_url: bookingUrl },
          {
            workflow: 'public_quote',
            entity_type: 'lead',
            entity_id: lead.id,
          },
        );
        if (!customerBody) {
          logger.warn(`[public-quote] quote_wizard_booking_invite template missing/disabled; booking SMS skipped for lead ${lead.id}`);
        } else {
          const smsResult = await sendCustomerMessage({
            to: normalizedPhone,
            body: customerBody,
            channel: 'sms',
            audience: 'lead',
            purpose: 'conversational',
            leadId: lead.id,
            identityTrustLevel: 'phone_provided_unverified',
            entryPoint: 'public_quote_booking_sms',
            metadata: {
              original_message_type: 'auto_reply',
            },
          });
          if (!smsResult.sent) {
            // No quiet-hours requeue: public_quote_booking_sms is a
            // customer-action entry point (owner ruling 2026-08-29) — the
            // invite answers the customer's own quote submission
            // immediately, at any hour, so QUIET_HOURS_HOLD cannot
            // surface here.
            logger.warn(`[public-quote] Customer SMS blocked/failed for lead ${lead.id}: ${smsResult.code || smsResult.reason || 'unknown'}`);
          } else {
            logger.info(`[public-quote] Customer SMS sent for lead ${lead.id}`);
            // The website quote's own link went out: record the delivery (never fails the quote).
            if (websiteEstimateUrl && bookingUrl === websiteEstimateUrl && draftEstimateId) {
              await require('../services/website-quote-publication').recordWebsiteLinkTexted(draftEstimateId, { result: smsResult, url: bookingUrl })
                .catch((e) => logger.warn(`[public-quote] website link delivery not recorded: ${e.message}`));
            }
          }
        }
      } catch (e) { logger.error(`[public-quote] Customer SMS failed: ${e.message}`); }
    }
    // The delivery claim is HELD through the HTTP handoff too — the JSON
    // response carries the same link and handoff token — and released
    // right before res.json (codex r49 P1); see the release below.

    // Newsletter enrollment — gated on explicit opt-in from a public quote
    // client. Public quote emails are user-provided and
    // unverified, so they go through the same double-opt-in path as the
    // public newsletter form. The promotional new_lead automation is queued
    // only after the subscriber confirms.
    const newsletterOptIn = req.body.newsletter_opt_in === true;
    const emailLc = contactEmail;

    if (newsletterOptIn && emailLc) {
      // SendGrid side: dual-write into newsletter_subscribers via the
      // shared helper (audit §9.3 — single source of truth for the
      // resub/insert/customer-link flow).
      try {
        const result = await subscribeOrResubscribe({
          email: emailLc,
          firstName: contactFirstName || null,
          lastName: contactLastName || null,
          source: 'quote_wizard',
          strict: true,
          requireConfirmation: true,
          // Unverified public email: throttle repeats, keep an opted-out row
          // opted out until the link is clicked (sweep #7765 B5).
          publicSignup: true,
        });
        // A throttled repeat sends no second email, but while the earlier
        // confirmation is still waiting for its click (a pending row, or an
        // opted-out row holding a live re-signup token) the lead rides it:
        // stamp it so the click enrolls this lead, not an older one.
        if (result.action === 'confirmation_sent' || result.action === 'confirmation_resent'
            || (result.action === 'confirmation_throttled' && hasLiveConfirmation(result.subscriber))) {
          await db('newsletter_subscribers').where({ id: result.subscriber.id }).update({
            quote_lead_automation_pending: true,
            // Carried through double opt-in so the confirmed enrollment can
            // still stamp the lead (consultation-booking block, Codex
            // #4813 r1 P1). Latest quote wins.
            quote_lead_id: lead.id,
            updated_at: new Date(),
          });
          try {
            if (result.action !== 'confirmation_throttled') await sendConfirmationEmail(result.subscriber);
          } catch (e) {
            logger.error(`[public-quote] confirmation email failed for subscriber id=${result.subscriber?.id}: ${e.message}`);
          }
          logger.info(`[public-quote] newsletter confirmation queued for lead ${lead.id} subscriber id=${result.subscriber?.id}`);
        } else if (result.action === 'already_active') {
          try {
            const r = await AutomationRunner.enrollCustomer({
              templateKey: 'new_lead',
              customer: {
                id: result.subscriber?.customer_id || customerId || null,
                email: emailLc,
                first_name: contactFirstName || null,
                last_name: contactLastName || null,
              },
              // Consultation-booking email block (dark behind
              // GATE_LEAD_INSPECTION_LINK) needs a lead id to render.
              context: { leadId: lead.id },
            });
            logger.info(`[public-quote] existing subscriber id=${result.subscriber?.id} new_lead ${r.enrolled ? 'queued' : 'skipped'}`);
          } catch (e) {
            logger.error(`[public-quote] existing subscriber id=${result.subscriber?.id} new_lead failed: ${e.message}`);
          }
        }
      } catch (e) { logger.error(`[public-quote] newsletter_subscribers dual-write failed: ${e.message}`); }
    }

    // has_setup_fee reads the frozen setupFeeQuote decided (and persisted on
    // the draft) above — one authority for disclosure, the mirrored estimate,
    // and the self-booking handoff's billing stamp. A waived (amount 0)
    // quote discloses nothing — and neither does a quote whose draft mirror
    // failed to mint (draftEstimateId null): with no persisted freeze there
    // is no billable handoff, and disclosing a fee the /book path could
    // never stamp would break disclosure↔billing agreement.
    // A rodent bait-station setup is ALREADY disclosed by the estimate's own
    // one-time line (oneTimeTotal) — has_setup_fee is the membership fee's
    // separate disclosure and must not double-show it.
    const hasSetupFee = Number(setupFeeQuote?.amount) > 0 && !!draftEstimateId
      && setupFeeQuote.kind !== 'rodent_bait_setup';

    // Confidence flag: when satellite enrichment came back empty (new construction,
    // missing imagery, AI couldn't classify), widen the customer-facing range from
    // ±5% to ±10% so we have headroom to true up on the site visit. Heuristic: if
    // none of the three landscape signals (shrubs/trees/complexity) classified,
    // we're flying blind on the modifiers that drive ~$5–$25/visit swings.
    const hasShrubs = !!(ep.shrubDensity || ep.shrubs);
    const hasTrees = !!(ep.treeDensity || ep.trees);
    const hasComplexity = !!(ep.landscapeComplexity || ep.complexity);
    const confidence = (hasShrubs || hasTrees || hasComplexity) ? 'high' : 'low';
    const varianceBand = confidence === 'low' ? 0.10 : 0.05;

    if (quoteRequired) {
      return res.status(202).json({
        lead_id: lead.id,
        quote_required: true,
        service: manualQuoteLine?.service || null,
        reason: quoteRequiredReason || 'commercial_property_manual_quote_required',
        service_interest: serviceInterest,
        message: quoteIsPricedByTeam
          ? (keyedService?.service_key === 'mosquito_misting_system'
            ? 'Mosquito misting systems are designed and priced on site — we\'ll call to schedule your free design visit.'
            : `${keyedService?.name || serviceInterest} is priced by our team, not the calculator — we'll send your estimate shortly.`)
          : quoteRequiredReason === 'unit_in_multi_unit_building'
          ? 'Condo and multi-unit pricing is set per unit, not per building — the Waves team will confirm the exact price for your unit.'
          : quoteRequiredReason === 'low_confidence_turf_requires_field_verification'
          ? 'Lawn pricing depends on your treatable turf area, and we could not measure it reliably from records alone — the Waves team will confirm it and send your exact price shortly.'
          : quoteRequiredReason === PLUGGING_AREA_REQUIRED_REASON
          ? 'Lawn plugging is priced by the square feet that need plugs — the Waves team will confirm that area with you and send your exact price shortly.'
          : (quoteRequiredReason === 'unknown_grass_type_priced_st_augustine' || quoteRequiredReason === 'lawn_v13_bahia_no_program')
          ? 'Your grass type needs a quick look from our team before we finalize lawn pricing — we\'ll send your exact price shortly.'
          : (quoteRequiredReason === 'lot_size_requires_verification' || quoteRequiredReason === 'mosquito_treatable_area_unverified')
          ? 'Your property\'s outdoor area needs a quick confirmation before we price this service — the Waves team will follow up with your exact price.'
          : (quoteRequiredReason === 'home_size_above_public_limit' || quoteRequiredReason === 'stories_estimated' || quoteRequiredReason === 'flea_home_over_4000_sqft_review')
          ? 'A home this size is priced by our team — we\'ll review it and send your exact price shortly.'
          : quoteRequiredReason === 'mosquito_lot_above_2_acres'
          ? 'Mosquito control for a property this size is priced by our team — we\'ll review your lot and send your exact price shortly.'
          : (!RESIDENTIAL_VERIFICATION_REASONS.has(quoteRequiredReason) && isResidentialVerificationHold(quoteRequiredReason, manualQuoteLine))
          ? 'Tree & shrub pricing depends on your planting-bed area, and we could not confirm your home\'s footprint from records alone — the Waves team will confirm it and send your exact price shortly.'
          // A stale single-visit flea request (retired offer key) prices the
          // two-visit package but parks for review — say so, never the
          // commercial fallback (GH codex #3845 r5 P2).
          : quoteRequiredReason === 'flea_single_visit_offer_retired'
          ? 'Flea control is now our two-visit Flea Elimination Package rather than a single treatment — the Waves team will confirm your package price shortly.'
          : lowConfidenceForcesSiteQuote && !manualQuoteLine
            ? 'This commercial estimate needs a quick site confirmation before we finalize the price. The Waves team has been notified.'
            : 'Commercial properties require a manual quote. The Waves team has been notified.',
      });
    }

    const response = {
      lead_id: lead.id,
      monthly_total: Math.round(monthly * 100) / 100,
      annual_total: Math.round(annual),
      variance_low: Math.round(monthly * (1 - varianceBand)),
      variance_high: Math.round(monthly * (1 + varianceBand)),
      confidence,
      has_setup_fee: hasSetupFee,
      service_interest: serviceInterest,
    };
    // Additive: the fee amount behind has_setup_fee, so the quote widget can
    // disclose the first-visit charge instead of hardcoding $99 client-side.
    // Same frozen value the draft persisted — disclosure and billing agree.
    if (hasSetupFee) {
      response.setup_fee_amount = setupFeeQuote.amount;
    }
    if (oneTimeTotal > 0) {
      // Cents-exact (codex #3591 r19 P2): a fractional live setup fee
      // ($79.50) must read the same on the widget as on the persisted draft
      // and the accepted invoice.
      response.one_time_total = Math.round(oneTimeTotal * 100) / 100;
    }
    // Additive: the rodent bait-station setup share inside one_time_total,
    // so the widget can name it without double-showing it as a membership
    // fee (has_setup_fee stays the membership disclosure).
    if (setupFeeQuote?.kind === 'rodent_bait_setup' && Number(setupFeeQuote.amount) > 0 && draftEstimateId) {
      response.rodent_setup_amount = setupFeeQuote.amount;
    }
    const perApplication = derivePerApplication(estimate);
    if (perApplication) {
      response.per_application = perApplication.amount;
      response.visits_per_year = perApplication.visitsPerYear;
    }
    // Additive: lets the quote widget quote a multi-service plan per service,
    // per application, instead of a combined monthly total. Single-service
    // quotes get a one-entry array that agrees with per_application above.
    const perApplicationLines = derivePerApplicationBreakdown(estimate);
    if (perApplicationLines) {
      response.recurring_lines = perApplicationLines;
    }
    // Multi-service recurring quotes have no single per-application price;
    // the result page uses this to avoid falling back to the combined
    // monthly total (codex 2642 r3).
    response.multi_recurring = recurringQuoteLines(estimate).length > 1;
    // Additive: the treatable area the lawn price was computed from, so the
    // widget can explain the per-application price instead of asserting one.
    // Absent whenever the quote has no priced lawn line — the widget then
    // falls back to its own estimate copy and makes no priced-basis claim.
    const lawnArea = deriveLawnArea(estimate);
    if (lawnArea) {
      response.lawn_area = lawnArea;
    }
    if (commercialDisclaimer) {
      response.estimated_pricing = true;
      response.disclaimer = commercialDisclaimer;
    }
    // Quote→book handoff: expose the draft estimate id + a server-trusted token
    // exactly when a self-book link was BUILT — bookingUrl is non-null only
    // for self-bookable shapes (!quoteRequired && !commercialDetected &&
    // !estimateBlocksSelfBookLink, plus a funnel-mappable service), so every
    // surface that offers "book online" carries the handoff and no surface
    // gets a token without a sanctioned link (the astro CTA's deploy-skew
    // fallback hand-builds a URL from id+token, so a token minted for a
    // withheld shape would resurrect the misrouted link). The token is both
    // the pricing correlation AND the customers-only gate pass
    // (GATE_BOOKING_CUSTOMERS_ONLY): estimator leads must reach
    // /booking/confirm with it or the gate walls them out of the funnel they
    // were just quoted in (owner directive 2026-07-23 — the gate locks BARE
    // /book entries, never the estimator handoff). Office-scheduled shapes
    // (commercial, manual-review, mixed recurring+one-time, bed bug, unmapped
    // recurring programs) get no token AND no booking_url — the client
    // renders a we'll-reach-out CTA instead of a book link. Pricing stays
    // confirm-side: unpriceable shapes book price-less.
    if (draftEstimateId && bookingUrl) {
      const { mintEstimateHandoffToken } = require('../utils/estimate-handoff-token');
      response.estimate_id = draftEstimateId;
      const estimateToken = mintEstimateHandoffToken(draftEstimateId);
      if (estimateToken) response.estimate_token = estimateToken;
    }
    // The server-built /book link (short URL; includes the correct portal
    // service id, quote-wizard source, and the handoff params above when
    // minted). The astro estimator CTA links HERE instead of hand-building
    // portal URLs from marketing slugs the portal can't parse. Null when the
    // office schedules this shape — the client must then show reach-out copy,
    // never a book link (same rule as nextStepSummary).
    if (bookingUrl) response.booking_url = bookingUrl;
    if (websiteEstimateUrl) response.website_estimate_url = websiteEstimateUrl;
    // The response is WRITTEN FIRST (codex r50 P1): the JSON link and
    // handoff token are handed to the client before the claim goes, so a
    // quarantine cannot land between the release and the send. Then every
    // handoff — both provider legs and this JSON link — is behind us and
    // this run's delivery claim is released (token-fenced; the shared
    // release also completes a deferred invalidation). Non-fatal — an
    // uncleared claim ages out by TTL. A quarantine that lands after this
    // point meets /booking/confirm's own locked recheck.
    res.json(response);
    if (quoteDeliveryClaimToken) {
      try {
        const adminEstimates = require('./admin-estimates');
        await adminEstimates.clearEstimateDeliveryClaim(draftEstimateId, quoteDeliveryClaimToken);
        const groupRow = await db('estimates').where({ id: draftEstimateId }).first('id', 'estimate_group_id');
        if (groupRow?.estimate_group_id) await adminEstimates.clearGroupSiblingDeliveryClaims(groupRow, quoteDeliveryClaimToken);
      } catch (releaseErr) {
        logger.warn(`[public-quote] quote delivery claim release failed (ages out by TTL): ${releaseErr.code || releaseErr.name || 'db_error'}`);
      }
    }
  } catch (err) {
    logger.error(`[public-quote] calculate failed: ${err.message}`, { stack: err.stack });
    res.status(500).json({ error: `Something went wrong. Please call ${WAVES_SUPPORT_PHONE_DISPLAY} for a quote.` });
  }
});

// Upsell labels: legacy clients send IDs; the server owns the copy that hits
// the lead row and admin SMS while already-open portal sessions age out.
const UPSELL_LABELS = {
  mosquito: 'Mosquito & No-See-Um Control',
  lawn_care: 'Lawn Care',
  pest_control: 'Pest Control',
  tree_shrub: 'Tree & Shrub Care',
  termite: 'Termite Protection',
};

router.post('/upsell', quoteLimiter, async (req, res) => {
  try {
    const { leadId, email, addOns } = req.body || {};
    if (!leadId || !email || !Array.isArray(addOns) || addOns.length === 0) {
      return res.status(400).json({ error: 'Missing leadId, email, or addOns.' });
    }

    const valid = addOns.filter(id => UPSELL_LABELS[id]);
    if (valid.length === 0) {
      return res.status(400).json({ error: 'No recognized add-ons.' });
    }

    // leadId + email match = good-enough public auth (customer just typed the
    // email in the same session). Avoids any-id-overwrite abuse. Never a
    // web-form lead: its id reaches a visitor only through the quiz hand-off,
    // and no page of the hand-off calls this route.
    const lead = await db('leads')
      .where({ id: leadId })
      .whereNull('deleted_at')
      .whereRaw('LOWER(email) = ?', [String(email).toLowerCase().trim()])
      .whereRaw("lead_type IS DISTINCT FROM 'form_submission'")
      .first();
    if (!lead) return res.status(404).json({ error: 'Lead not found.' });

    const addLabels = valid.map(id => UPSELL_LABELS[id]);
    const existing = (lead.service_interest || '').split(' + ').filter(Boolean);
    const mergedInterest = Array.from(new Set([...existing, ...addLabels])).join(' + ');

    // pg returns jsonb columns as already-parsed JS objects; only JSON.parse if
    // it somehow came back as a string (legacy rows, manual edits).
    let existingData = {};
    if (lead.extracted_data && typeof lead.extracted_data === 'object') {
      existingData = lead.extracted_data;
    } else if (typeof lead.extracted_data === 'string') {
      try { existingData = JSON.parse(lead.extracted_data); } catch { existingData = {}; }
    }
    // Merge with any prior upsell IDs so a second /upsell call (retry, back-nav,
    // or double-fire) doesn't drop what the customer already added.
    const prevUpsells = Array.isArray(existingData.upsell_interests) ? existingData.upsell_interests : [];
    const mergedUpsells = Array.from(new Set([...prevUpsells, ...valid]));
    const updatedData = { ...existingData, upsell_interests: mergedUpsells, upsell_added_at: new Date().toISOString() };

    await db('leads').where({ id: leadId }).update({
      service_interest: mergedInterest,
      extracted_data: JSON.stringify(updatedData),
      updated_at: new Date(),
    });

    // Keep the quote_wizard estimate row in sync — admins viewing the pipeline
    // should see the merged service_interest after an upsell add, not the
    // original /calculate snapshot. Scope to status='draft' so a late upsell
    // submission can't mutate an estimate that's already been sent/viewed/
    // accepted (admins may have edited service_interest by hand at that
    // point — the customer-side flow shouldn't overwrite that).
    try {
      await db('estimates')
        .where({ source: 'quote_wizard', status: 'draft' })
        .whereNull('archived_at')
        .whereRaw("estimate_data->>'lead_id' = ?", [leadId])
        .update({ service_interest: mergedInterest, updated_at: new Date() });
    } catch (e) { logger.error(`[public-quote] Estimate upsell sync failed: ${e.message}`); }

    // Cascade to the customer row's lead_service_interest (varchar(32), so use
    // the compact label set instead of slicing a full label mid-word).
    // Same scope guard as the estimate sync — only if pipeline_stage is still
    // 'new_lead', so we don't mutate active/won customer profiles.
    if (lead.customer_id) {
      const compactCustomerInterest = buildCompactCustomerServiceInterest([...existing, ...addLabels]);
      try {
        await db('customers')
          .where({ id: lead.customer_id, pipeline_stage: 'new_lead' })
          .update({
            lead_service_interest: compactCustomerInterest,
            last_contact_date: new Date(),
            last_contact_type: 'website_quote',
          });
      } catch (e) { logger.error(`[public-quote] Customer upsell sync failed: ${e.message}`); }
    }

    const firstName = lead.first_name || '';
    const lastName = lead.last_name || '';
    try {
      const NotificationService = require('../services/notification-service');
      await NotificationService.notifyAdmin(
        'estimate',
        `Upsell added: ${firstName} ${lastName}`.trim(),
        `+ ${addLabels.join(', ')}`,
        { icon: '\u{2728}', link: `/admin/leads?lead=${lead.id}`, metadata: { leadId: lead.id } }
      );
    } catch (e) { logger.error(`[public-quote] Upsell admin notification failed: ${e.message}`); }

    res.json({ ok: true, service_interest: mergedInterest });
  } catch (err) {
    logger.error(`[public-quote] upsell failed: ${err.message}`, { stack: err.stack });
    res.status(500).json({ error: 'Something went wrong.' });
  }
});

module.exports = router;
module.exports._internals = {
  isResidentialVerificationHold,
  trustedTreeShrubFootprintSqFt,
  trustedFleaHomeSqFt,
  deriveAddressUnverified,
  findPriorOpenWizardLeadId,
  clampLeadText,
  cutChars,
  CONTACT_NAME_MAX,
  LEAD_TEXT_LIMITS,
  duplicateOfFromExtracted,
  WIZARD_LEAD_REUSE_DAYS,
  isPublicCommercialQuote,
  publicQuotePestLabel,
  perApplicationForLine,
  rodentBaitLineBillsMonthly,
  MONTHLY_BILLED_SERVICE_KEYS,
  publicQuoteBedBugInput,
  estimateBlocksBookingHandoff,
  estimateBlocksSelfBookLink,
  keyedLeadLabel,
  dropKeyedOnlyServices,
  compactServiceInterestPart,
  buildPublicQuoteServiceInterest,
  buildCompactPublicQuoteServiceInterest,
  quoteOnRequestEstimate,
  isPricedByTeamReason,
  isManualQuoteLine,
  residentialVerificationLabel,
  buildExistingCustomerPublicQuoteUpdates,
  findExistingCustomerByContact,
  setupFeeQuoteBasisForEstimate,
  resolveSetupFeeQuoteDecision,
  resolveSetupFeeQuoteWithReturningRule,
  stripWaivedRodentSetupFromDraft,
  buildCompactCustomerServiceInterest,
  derivePerApplication,
  derivePerApplicationBreakdown,
  deriveLawnArea,
  withoutFormShellBlock,
  shouldRefreshWizardDraft,
  resolveRealLotSqFt,
  resolveEntryChannel,
  unitOnMultiUnitParcelForcesSiteQuote,
  lotPricedServiceRequested,
  publicQuoteTreeShrubTierRejection,
  publicQuoteTreeShrubTierInput,
  websiteCageFeatures,
  websiteWaterSignals,
  websiteNearWaterBool,
  QUOTE_UPDATE_EXTRACTED_SQL,
  QUOTE_SNAPSHOT_EXTRACTED_SQL,
  wizardDraftConsumedState,
  insertFreshWizardDraft,
};
module.exports.PUBLIC_QUOTE_SERVICE_KEYS = PUBLIC_QUOTE_SERVICE_KEYS;
module.exports.KEYED_ONLY_SERVICE_KEYS = KEYED_ONLY_SERVICE_KEYS;
