function isPresent(value) {
  return value !== undefined && value !== null && String(value).trim() !== "";
}

// Reason tokens that get purpose-written customer copy instead of a humanized
// token (e.g. "commercial_risk_type_review" would otherwise read "Commercial risk
// type review", which is internal jargon).
const FRIENDLY_QUOTE_REASONS = {
  commercial_risk_type_review:
    "Your Waves account manager will confirm this commercial service plan with you before it’s finalized.",
  commercial_low_confidence_site_confirmation:
    "This commercial estimate needs a quick site confirmation — your Waves account manager will confirm the price with you before it’s finalized.",
  unit_in_multi_unit_building:
    "Condo and multi-unit pricing is set per unit, not per building — your Waves account manager will confirm the exact price for your unit before it’s finalized.",
  retired_lawn_cadence_requote:
    "Our lawn care programs have been updated since this quote was sent — call Waves and we’ll refresh your lawn plan with current pricing.",
  retired_lawn_cadence_selection:
    "This estimate’s lawn plan uses a retired schedule — call Waves and we’ll refresh your quote with the current lawn plan options.",
  legacy_lawn_pricing_requote:
    "Our lawn care programs have been updated since this quote was sent — call Waves and we’ll refresh your lawn plan with current pricing.",
  area_addon_area_above_largest_tier:
    "This area is larger than our standard add-on sizes — Waves will confirm the price with you before it’s finalized.",
  area_addon_yearly_limit_reached:
    "This treatment was applied at your property too recently to repeat — Waves will confirm what can be scheduled and the price before it’s finalized.",
  area_addon_history_unavailable:
    "Waves could not check this property’s treatment history — Waves will confirm this treatment and its price before it’s finalized.",
  area_addon_grass_not_covered_by_label_rate:
    "This treatment is priced for St. Augustine lawns only — Waves will confirm the right option and price for your grass before it’s finalized.",
  mosquito_misting_invalid_nozzles:
    "The nozzle count must be a whole number in range, so the included count was priced instead. Correct it before this goes out.",
  mosquito_misting_invalid_risers:
    "The riser count must be a whole number of zero or more, so none were priced. Correct it before this goes out.",
  mosquito_misting_invalid_refills:
    "The refills per year must be a whole number in range, so the standard count was used. Correct it before this goes out.",
  mosquito_misting_unknown_tier:
    "The misting system choice was not recognized, so the default system was priced. Correct it before this goes out.",
  mosquito_misting_unknown_solution:
    "The refill solution was not recognized, so the default solution was priced. Correct it before this goes out.",
  mosquito_misting_oversize:
    "This misting layout has more nozzles than our standard system — Waves will confirm the price with you before it’s finalized.",
  mosquito_lot_above_2_acres:
    "Mosquito service for a lot this size is priced by Waves — we’ll confirm your price before it’s finalized.",
  mosquito_misting_oversize_risers:
    "This misting layout has more risers than our standard system — Waves will confirm the price with you before it’s finalized.",
  concrete_pct_clamped:
    "Manual concrete coverage exceeded the 60% cap and was clamped to 60% — confirm actual concrete vs. dirt footage on site before finalizing.",
  termite_bait_county_photo_disagree:
    "The county wall lengths and the roof photo give different station counts — check the station count before finalizing.",
  termite_bait_photo_unavailable:
    "No roof photo was available to check the county wall lengths — check the station count before finalizing.",
  termite_bait_cage_unconfirmed:
    "The county drawing, the roof photo and the county's open permits do not agree on a pool cage — check the station count before finalizing.",
  termite_bait_length_unusual:
    "The county wall length is far from the usual length for a home this size — check the station count before finalizing.",
  foam_points_out_of_range:
    "Spot foam injection count is outside the standard 1–20 point range — manual review is required before finalizing.",
};

export function humanizeQuoteReason(value) {
  if (!isPresent(value)) return "";
  const raw = String(value).trim();
  const friendly = FRIENDLY_QUOTE_REASONS[raw.toLowerCase()];
  if (friendly) return friendly;
  const looksLikeToken = raw.includes("_") || /^[A-Z0-9-]+$/.test(raw);
  if (!looksLikeToken) return raw;

  const sentence = raw
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return sentence ? sentence.charAt(0).toUpperCase() + sentence.slice(1) : "";
}

export function quoteRequiredReasonCandidates(item = {}) {
  if (!item || typeof item !== "object") return [];
  const candidates = [
    item.customQuoteReason,
    item.quoteRequiredReason,
    item.reason,
    item.warning,
    item.warningText,
    ...(Array.isArray(item.warnings) ? item.warnings : []),
    ...(Array.isArray(item.manualReviewReasons) ? item.manualReviewReasons : []),
    ...(Array.isArray(item.measurementWarnings) ? item.measurementWarnings : []),
  ];
  const seen = new Set();
  return candidates
    .map(humanizeQuoteReason)
    .filter(Boolean)
    .filter((reason) => {
      const key = reason.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function quoteRequiredReasonText(item = {}, fallback = "Requires review before final pricing.") {
  return quoteRequiredReasonCandidates(item)[0] || fallback;
}

export function quoteRequiredReasonNote(item = {}, existingText = "", fallback = "Requires review before final pricing.") {
  const reason = quoteRequiredReasonText(item, fallback);
  if (!reason) return "";
  const existing = String(existingText || "").toLowerCase();
  const normalizedExisting = humanizeQuoteReason(existingText).toLowerCase();
  const normalizedReason = reason.toLowerCase();
  return (existing && existing.includes(normalizedReason)) || normalizedExisting.includes(normalizedReason) ? "" : reason;
}
