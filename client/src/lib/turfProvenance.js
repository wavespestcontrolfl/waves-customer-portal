// Pure helper formatting Treatable Lawn Area provenance, imagery date,
// pixel-vs-AI disagreement callouts, and deferred background notes for
// EstimateToolViewV2 without duplicating pricing math.

const DISAGREEMENT_MIN_SF = 750;
const DISAGREEMENT_MIN_RATIO = 0.15;
const PENDING_MAX_AGE_MS = 60 * 1000;
const RETRY_COOLDOWN_MS = 10 * 60 * 1000;

function formatSf(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 0 ? `${n.toLocaleString("en-US")} sf` : "0 sf";
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function nonNegativeInt(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

// Sizes counted from a photo of one lot, so they hold only while the Lot box still has that lot.
export function isCountedFromPhoto(profile) {
  return ["manatee_aerial_pixel", "county_photo_height"].includes(profile?.turfMethod);
}

function formatPixelDetail(pixel) {
  const source = pixel?.sourceLabel || "Manatee County aerial";
  const imageryWindow = pixel?.imageryWindow
    || (pixel?.flightYear ? `${pixel.flightYear} aerial` : "Dec 2024–Jan 2025");
  const inLot = positiveInt(pixel?.inLotSf);
  const stripNum = Number(pixel?.stripSf);
  const strip = Number.isFinite(stripNum) && stripNum > 0 ? Math.round(stripNum) : 0;
  if (inLot === null) return `${source} (${imageryWindow})`;
  const parts = strip > 0
    ? `${inLot.toLocaleString("en-US")} in-lot + ${strip.toLocaleString("en-US")} curb strip`
    : `${inLot.toLocaleString("en-US")} in-lot`;
  return `${source} (${imageryWindow}) · ${parts}`;
}

function resolveBadgeLabel({ pixelActive, countyPriorActive, countyPhoto, aiSf, lotSf }) {
  if (countyPhoto) return `County photo ${formatSf(countyPhoto.turfSf)}`;
  if (pixelActive) return `County aerial ${formatSf(aiSf)}`;
  if (countyPriorActive) return `County est. ${formatSf(aiSf)}`;
  if (aiSf !== null) return `AI guess ${formatSf(aiSf)}`;
  if (lotSf !== null) return `Lot est. ${formatSf(lotSf)}`;
  return "AI 0 sf";
}

function resolveDisplaySource({ confirmed, pixelActive, countyPriorActive, countyPhoto, aiSf, lotSf }) {
  if (confirmed) return "Confirmed";
  if (countyPhoto) return "County photo";
  if (pixelActive) return "County aerial";
  if (countyPriorActive) return "County estimate";
  if (aiSf !== null) return "Using AI";
  if (lotSf !== null) return "Lot estimate";
  return "No estimate";
}

function resolveSourceDetail({ confirmed, pixelActive, countyPriorActive, countyPhoto, pixel, aiSf, lotSf }) {
  if (confirmed) return "Confirmed by staff";
  if (countyPhoto) return `County photo, ${countyPhoto.flown}`;
  if (pixelActive) return formatPixelDetail(pixel);
  if (countyPriorActive) return "Estimated from county records";
  if (aiSf !== null) return "AI satellite guess";
  if (lotSf !== null) return "Estimated from lot size";
  return null;
}

function buildDisagreementWarning({ pixelActive, confirmed, pixel, aiSf }) {
  if (!pixelActive || confirmed) return null;
  const pixelTotal = positiveInt(pixel?.totalSf ?? aiSf);
  const aiBaseline = nonNegativeInt(pixel?.aiTurfSf);
  if (pixelTotal === null || aiBaseline === null) return null;
  const diff = Math.abs(pixelTotal - aiBaseline);
  if (diff < DISAGREEMENT_MIN_SF || (diff / Math.max(pixelTotal, 1)) < DISAGREEMENT_MIN_RATIO) {
    return null;
  }
  return `County aerial (${formatSf(pixelTotal)}) and AI guess (${formatSf(aiBaseline)}) differ by ${formatSf(diff)} — check the yard photo if this changes the price.`;
}

function buildPendingNote({ pixelActive, confirmed, diag, nowMs }) {
  if (pixelActive || confirmed || diag?.status !== "timeout_deferred") return null;
  const attemptedMs = diag?.attemptedAt ? Date.parse(diag.attemptedAt) : NaN;
  const ageMs = Number.isFinite(attemptedMs) ? nowMs - attemptedMs : Infinity;
  if (ageMs >= -PENDING_MAX_AGE_MS && ageMs <= PENDING_MAX_AGE_MS) {
    return "Manatee aerial check is finishing in the background — run lookup again in a few seconds for pixel turf.";
  }
  if (ageMs > PENDING_MAX_AGE_MS && ageMs < RETRY_COOLDOWN_MS) {
    return "Manatee aerial check timed out — run lookup again to check for a saved result, or retry in 10 minutes.";
  }
  return "Manatee aerial check timed out — run lookup again to retry pixel turf.";
}

function resolveTurfModes(enrichedProfile, aiSf, lookupStale) {
  if (lookupStale || aiSf === null) {
    return { pixelActive: false, countyPriorActive: false, pixel: null };
  }
  const pixelActive = isCountedFromPhoto(enrichedProfile);
  const countyPriorActive = !pixelActive && enrichedProfile?.turfSource === "county_prior";
  return {
    pixelActive,
    countyPriorActive,
    pixel: pixelActive ? (enrichedProfile?.pixelTurf || null) : null,
  };
}

// The county photo reading of a home whose satellite picture is older than the house, while the Lot and home boxes
// still hold the home it was read for (lookupDimsChanged).
export function countyPhotoSuggestion(profile, dimsChanged) {
  if (profile?.turfObservation !== "unobservable" || dimsChanged.lot || dimsChanged.building) return undefined;
  return profile.countyPhotoLawn;
}

// The lawn size an unconfirmed quote shows: the county photo, then the pricing engine's live answer, then the answer
// saved with the lookup while its lot still holds.
export function turfPreviewSf({ profile, dimsChanged, enginePreviewSf, lotSqFt }) {
  const photo = countyPhotoSuggestion(profile, dimsChanged);
  if (photo) return photo.turfSf;
  if (enginePreviewSf !== null) return enginePreviewSf;
  const saved = profile?.turfObservation === "unobservable" && lotSqFt > 0 && !dimsChanged.lot && !dimsChanged.building;
  return saved ? profile.turfFallbackPreviewSf : null;
}

function buildUnverifiedNote({ profile, confirmed, countyPhoto }) {
  if (confirmed || profile?.turfObservation !== "unobservable") return null;
  return countyPhoto
    ? "Read by AI from the county photo. Confirm sq ft before pricing."
    : "Low confidence — satellite imagery appears to predate construction, so this lot-based estimate is unverified. Confirm sq ft before pricing.";
}

export function describeTurfProvenance({
  enrichedProfile,
  aiTurfSqFt,
  confirmedTurfSqFt,
  lotEstimateTurfSqFt,
  countyPhoto = null,
  lookupStale = false,
  onFile = false,
  nowMs = Date.now(),
}) {
  const aiSf = positiveInt(aiTurfSqFt);
  const lotSf = positiveInt(lotEstimateTurfSqFt);
  const confirmed = confirmedTurfSqFt !== null && confirmedTurfSqFt !== undefined;
  const { pixelActive, countyPriorActive, pixel } = resolveTurfModes(enrichedProfile, aiSf, lookupStale);
  const diag = lookupStale ? null : enrichedProfile?.pixelTurfDiag;

  return {
    pixelActive,
    badgeLabel: resolveBadgeLabel({ pixelActive, countyPriorActive, countyPhoto, aiSf, lotSf }),
    displaySource: onFile ? "On file" : resolveDisplaySource({ confirmed, pixelActive, countyPriorActive, countyPhoto, aiSf, lotSf }),
    sourceDetail: onFile ? "On file" : resolveSourceDetail({ confirmed, pixelActive, countyPriorActive, countyPhoto, pixel, aiSf, lotSf }),
    disagreementWarning: buildDisagreementWarning({ pixelActive, confirmed, pixel, aiSf }),
    unverifiedNote: buildUnverifiedNote({ profile: enrichedProfile, confirmed, countyPhoto }),
    pendingNote: buildPendingNote({ pixelActive, confirmed, diag, nowMs }),
  };
}
