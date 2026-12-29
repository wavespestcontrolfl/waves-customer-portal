// Display text for the Tree & Shrub result in the staff estimate builder.
// Display only: the saved row names stay as they are, because older quotes
// match their rows by name.

// The programs staff can quote. Names are visit counts (owner 2026-08-04), keyed by the row's tier.
export const TREE_SHRUB_PROGRAM_LABELS = {
  standard: "6x applications/yr",
  four_x: "4x applications/yr",
};

// A reopened quote that already went out with one program keeps it: the customer has seen that offer.
export function sentWithOneShrubProgram(source) {
  return source?.status !== "draft"
    && source?.inputs?.svcTs === true
    && source.engineRequest?.options?.treeShrubOfferFourAndSix !== true;
}

// Whether the customer gets both programs, 4 and 6 visits, to pick from (owner 2026-12-28). The builder then
// has no Program field: 6x is marked, and staff mark 4x by tapping its price row (owner 2026-12-29).
// Technicians, walk-up quotes, moves and commercial jobs quote one program: undefined, so the request leaves it out.
export function offersBothShrubPrograms({ form, isAdminOperator, commercial, moves, editMode }) {
  return (form.svcTs && isAdminOperator && !commercial && !moves.some(Boolean) && !editMode?.oneShrubProgram) || undefined;
}

function countOf(n, noun) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

// Palms found on the property are free while both palm rates are zero (quotes
// from before Sept 24); palms typed on the service line always price.
function palmsArePriced(meta) {
  const rates = meta.pricingKnobs || {};
  return meta.palmCountSource !== "property" || Number(rates.perPalmAnnual) > 0 || Number(rates.minutesPerPalmVisit) > 0;
}

// "1,400 sq ft beds | 3 trees | 4 palms (1 large)"
export function treeShrubFactsText(meta, largePalms) {
  const palms = Number(meta?.palmCount) || 0;
  const large = Math.min(Number(largePalms) || 0, palms);
  // Trees guessed from density give way to priced palms (they may be the same
  // plants), so a guess is never shown beside a palm count.
  const treesReplaced = palms > 0 && palmsArePriced(meta) && meta.treeCountSource === "density_estimate";
  return [
    `${(Number(meta?.eb) || 0).toLocaleString()} sq ft beds`,
    treesReplaced ? null : countOf(Number(meta?.et) || 0, "tree"),
    // Non-breaking, so a phone never splits "(1 large)" across two lines.
    palms > 0 ? `${countOf(palms, "palm")}${large > 0 ? ` (${large} large)` : ""}`.replaceAll(" ", "\u00a0") : null,
  ].filter(Boolean).join(" | ");
}

// What the palms add to one visit. The server computes the number
// (tsMeta.palmAddPerVisit); a result without it says nothing.
export function treeShrubPalmAddText(meta) {
  const palms = Number(meta?.palmCount) || 0;
  const add = meta?.palmAddPerVisit;
  if (palms <= 0 || typeof add !== "number") return null;
  if (add === 0) return `${countOf(palms, "palm")}, no extra charge at the monthly minimum`;
  return `${countOf(palms, "palm")} ${palms === 1 ? "adds" : "add"} $${add.toFixed(2)} a visit, before discounts`;
}

// The large-palm multiplier from the live price settings, as help text. The
// multiplier is left out when the settings cannot be read or it changes nothing.
export function largePalmHelpText(materialRates) {
  const factor = Number(materialRates?.palm_large_factor);
  const palmRateOn = Number(materialRates?.palm_per_palm_annual) > 0 || Number(materialRates?.palm_minutes_per_visit) > 0;
  return palmRateOn && factor > 1 && factor <= 5
    ? `Canopy wider than about 15 ft. Each counts as ${factor} palms in the price.`
    : "Canopy wider than about 15 ft.";
}

// The price rows to show. 9x is no longer sold: a saved quote's 9x row shows only if that was the
// plan quoted, and then it stays the marked one until staff regenerate the quote at 6x or 4x.
export function shownTreeShrubRows(rows, programTier) {
  const soldNine = rows.find((row) => Number(row.v) === 9 && (row.selected || row.isSelected));
  return rows
    .filter((row) => Number(row.v) !== 9 || row === soldNine)
    .sort((a, b) => Number(a.v) - Number(b.v))
    .map((row) => ({ ...row, chosen: soldNine ? row === soldNine : row.tier === programTier }));
}
