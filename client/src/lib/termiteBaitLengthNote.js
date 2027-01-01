// The one line under the blank termite bait "Perimeter LF Override" box: the length the price uses.
// Display only. Once priced, the server's own answer is shown. Before that it follows the pricer's order: the county's
// walls, then a Perimeter LF (trenching) box staff typed, then the footprint formula.
// Both rules are the pricer's own (server/services/pricing-engine/termite-bait-length.js).
import { isCommercialEstimateInput } from "./estimateEngine";

const LIVING_AREA_TOLERANCE = 0.10;
const NOT_A_DETACHED_HOME = /condo|town|duplex|triplex|quad|attached|multi|villa|apartment|commercial/i;

const positive = (value) => (Number(value) > 0 ? Number(value) : null);
const fromCounty = (feet) => `Using ${Math.round(feet)} ft, from county wall drawing`;
const fromBox = (feet) => `Using ${Math.round(feet)} ft, from the Perimeter LF box`;
const estimated = (feet) => `Using about ${Math.round(feet)} ft, estimated from footprint`;

// The first floor the county drew, for the auto-filled footprint. Same rule as countyFirstFloorSqFt in
// server/services/pricing-engine/property-calculator.js: one whole home, at the size and story count the lookup gave.
export function drawnFirstFloor(form, profile) {
  const drawn = profile?.firstFloor;
  const sameHome = Number(drawn?.livingSqFt) === Number(form.homeSqFt) && Number(drawn?.stories) === (Number(form.stories) || 1);
  if (!sameHome || isCommercialEstimateInput(form) || NOT_A_DETACHED_HOME.test(form.propertyType)) return null;
  return Number(drawn.sqFt) < Number(drawn.livingSqFt) ? positive(drawn.sqFt) : null;
}

function countyFeet(walls, form, revising) {
  if (walls?.kept) return positive(walls.kept.feet);
  // A saved quote keeps the length it was priced on, so a newer measurement is not promised before the server answers.
  if (!walls || revising) return null;
  const county = Number(walls.livingSqFt);
  if (!(Math.abs(county - Number(form.homeSqFt)) <= county * LIVING_AREA_TOLERANCE)) return null;
  return positive(walls.aroundCageFt) || positive(walls.wallsFt);
}

function formulaFeet(form) {
  const footprint = positive(form.termiteFootprintSqFt);
  const layout = String(form.termiteBaitComplexity || form.landscapeComplexity || "").toLowerCase();
  return footprint && 4 * Math.sqrt(footprint) * (layout === "moderate" || layout === "complex" ? 1.35 : 1.25);
}

// The Perimeter LF (trenching) box, unless the lookup filled it with its own estimate.
const typedBoxFeet = (form) => (form._trenchingPerimeterAuto ? null : positive(form.trenchingPerimeterLF));

export function termiteBaitLengthNote({ form, walls, priced, revising = false }) {
  if (positive(form.termitePerimeterLF)) return null;
  const answer = priced?.measurements?.perimeterLF;
  const typedBox = typedBoxFeet(form);
  if (positive(answer?.value)) {
    return ({ county_walls: fromCounty, property_perimeter: typedBox && fromBox }[answer.source] || estimated)(answer.value);
  }
  const homeWalls = NOT_A_DETACHED_HOME.test(form.propertyType) ? null : walls;
  const county = countyFeet(homeWalls, form, revising);
  if (county) return fromCounty(county);
  if (homeWalls && revising) return null;
  if (typedBox) return fromBox(typedBox);
  const formula = formulaFeet(form);
  return formula && estimated(formula);
}
