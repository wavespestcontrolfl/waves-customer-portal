/**
 * Office starting size for a county-measured pool cage
 * (owner 2026-11-17 "both", draft price study; always on, gate retired 2026-12-01).
 *
 * The lookup sizes a cage from the county's assessed area: over 600 sq ft is
 * Large, over 900 sq ft is Oversized (classifyPoolCageSize). In 90 days of
 * sent estimates every priced cage over 600 sq ft measured 2,000 sq ft or
 * less, and the office moved nearly all of them to Medium by hand. The two
 * office tools start such a cage at Medium:
 *   - the call-agent draft (estimator-engine pipeline), and
 *   - the estimate tool's first fill (POST /property-lookup answers
 *     meta.poolCageStartSize, stampEstimateToolCageStart).
 * The call-agent draft also follows the estimate tool on a cage with no
 * decided pool: the tool drops it, so the draft does too.
 *
 * NOT changed, on purpose: the lookup's own enriched.poolCageSize. The
 * website quote holds a Large or Oversized cage for a manual quote off that
 * field, and the website-lead draft, the customer price assistant, the tech
 * estimate tool and the moving re-price read it too. Small, Large and
 * Oversized stay selectable by hand in the estimate tool.
 *
 * GATE_CAGE_TWO_SIZES (owner 2026-11-19, "cage 1000") supersedes the Medium
 * start: with it on the lookup's own answer is two sizes (Medium up to 1,000
 * sq ft, Large above), so officeCageStartSize returns null and no
 * meta.poolCageStartSize is stamped. The call-agent draft still drops a cage
 * on a home with no decided pool. The estimate tool is told to offer two sizes
 * by meta.poolCageTwoSizes (stampEstimateToolCageStart).
 *
 * customerCageHold (owner 2026-11-19, "hold"): the automatic customer prices
 * (website quote, service-report offer card, restart offer) keep today's manual
 * quote for a cage the old four sizes call Large or Oversized, although the
 * lookup now says Medium. It is the single place a later "instant" ruling
 * would change. Office tools never read it.
 */

// A cage over this area is no longer the lookup's Medium (classifyPoolCageSize).
const CAGE_START_ABOVE_SQFT = 600;
// Owner limit: a cage over 2,000 sq ft stays Oversized.
const CAGE_START_MAX_SQFT = 2000;

// `?.()`: a whole-module feature-gates mock without the reader reads as off.
const twoSizesLive = () => require('../../config/feature-gates').cageTwoSizesLive?.() === true;

const {
  fourSizeOf, twoSizeOf, hasLegacyKey, isInferredCage,
} = require('./cage-sizes');

const up = (value) => String(value || '').toUpperCase();

// 'MEDIUM' when the office tools start this cage at Medium, else null (the
// lookup's own size stands). Keyed on the county's assessed area only: a
// cage sized from the satellite image has no area and keeps its size.
function officeCageStartSize(enriched) {
  if (twoSizesLive()) return null;
  const sqft = Number(enriched?.poolCageSqft);
  return sqft > CAGE_START_ABOVE_SQFT && sqft <= CAGE_START_MAX_SQFT ? 'MEDIUM' : null;
}

// Owner ruling 2026-12-15: confirmed measured Medium (<= 1,000 sq ft) and Large
// (> 1,000 sq ft) pool cages price automatically under GATE_CAGE_TWO_SIZES without
// forcing a manual-quote hold. Conflicting or missing saved seed evidence still
// holds via seededCageFeatures below.
function customerCageHold(_enriched) {
  return false;
}

// The features to price for a SEEDED cage (an accepted estimate's saved features replayed on a lookup
// miss), under THIS call's gate. `evidence` is the seed's own cage evidence (county area, the four-size
// answer, and the presence of the legacy key), or null. Pure apart from the gate read. A seed's
// poolCageReview is never removed here:
//  - Gate on: confirmed matching two-size evidence prices Medium or Large cleanly without manual
//    review (owner 2026-12-15). Missing/inferred evidence (!four / !two), a saved Oversized cage,
//    or any conflict in EITHER direction between the saved size and evidence (saved Large vs Medium
//    evidence, OR saved Medium/Small vs Large evidence) keeps poolCageReview: true so the engine
//    holds it for staff review.
//  - Gate off (rollback): saved Oversized stays held; any seed whose four-size evidence is Oversized
//    (including a two-size saved Large with 1,200+ sq ft evidence) reconstructs to 'oversized' so the
//    engine holds it. Otherwise a saved Large keeps its size, and a two-size seed (legacy key) prices
//    its four-size answer.
function expectedTwoSizeForSaved(savedSize) {
  if (savedSize === 'LARGE') return 'LARGE';
  if (savedSize === 'SMALL' || savedSize === 'MEDIUM') return 'MEDIUM';
  return null;
}

function seededCageTwoSizes(features, evidence, savedSize, four) {
  const two = twoSizeOf(evidence);
  const expectedTwo = expectedTwoSizeForSaved(savedSize);
  const conflictingOrMissing = !four || !two || savedSize === 'OVERSIZED' || !expectedTwo || expectedTwo !== two;
  return {
    ...features,
    poolCageSize: two ? two.toLowerCase() : features.poolCageSize,
    ...(conflictingOrMissing ? { poolCageReview: true } : {}),
  };
}

function seededCageFourSizes(features, evidence, savedSize, four) {
  if (savedSize === 'OVERSIZED') return features;
  if (isInferredCage(evidence)) return { ...features, poolCageReview: true };
  if (four === 'OVERSIZED' && (hasLegacyKey(evidence) || savedSize === 'LARGE')) {
    return { ...features, poolCageSize: 'oversized' };
  }
  if (savedSize === 'LARGE') {
    return four === 'LARGE' ? features : { ...features, poolCageReview: true };
  }
  return hasLegacyKey(evidence) && four ? { ...features, poolCageSize: four.toLowerCase() } : features;
}

function seededCageFeatures(features, evidence) {
  if (!features || features.poolCage !== true || !features.poolCageSize) return features;
  const four = fourSizeOf(evidence);
  const savedSize = up(features.poolCageSize);
  return twoSizesLive()
    ? seededCageTwoSizes(features, evidence, savedSize, four)
    : seededCageFourSizes(features, evidence, savedSize, four);
}

// The lookup profile as the call-agent draft prices it. When nothing changes,
// the SAME object comes back. The lookup's profile is never mutated.
function agentDraftCageProfile(enriched) {
  if (!enriched || up(enriched.poolCage) !== 'YES') return enriched;
  // The estimate tool counts a cage only with a decided pool (a 'POSSIBLE'
  // pool is satellite-only and may be the neighbor's).
  if (up(enriched.pool) !== 'YES') return { ...enriched, poolCage: 'NO', poolCageSize: 'NONE' };
  const startSize = officeCageStartSize(enriched);
  return startSize ? { ...enriched, poolCageSize: startSize } : enriched;
}

// The estimate tool's half: names the starting size BESIDE the profile, never
// in it (enriched.poolCageSize stays the lookup's own size, and the profile is
// what the estimate saves). The tool's first fill reads meta.poolCageStartSize.
// Absent while the gate is off. GATE_CAGE_TWO_SIZES: also names meta.poolCageTwoSizes
// (the tool then offers Medium and Large only), absent while that gate is off.
function stampEstimateToolCageStart(result) {
  if (twoSizesLive() && result?.meta) result.meta.poolCageTwoSizes = true;
  const startSize = officeCageStartSize(result?.enriched);
  if (startSize && result.meta) result.meta.poolCageStartSize = startSize;
  return result;
}

module.exports = {
  officeCageStartSize, agentDraftCageProfile, stampEstimateToolCageStart, customerCageHold, seededCageFeatures,
};
