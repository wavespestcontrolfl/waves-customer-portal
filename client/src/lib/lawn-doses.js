import { problemsOf } from "./lawn-problems";
import { formatFlOzRange } from "./mix-amount";

// A lawn product's amounts as a technician measures them, from the numbers the server put on the card (`lawnDose`,
// services/lawn-dose-plan.js). Rounded down, so the rounding never goes over the plan.

const FL_OZ_PER_GAL = 128;
const MOUNDS = "Fire ant mounds";
const isFlOz = (unit) => /^fl[\s_]*oz$/i.test(unit || "");
// A dry product is weighed in grams however much of it there is (owner 2026-12-26: "very confusing if you use ounces and grams").
const G_PER_OZ = 28.3495;
const measured = (amount, unit) => (unit === "oz" ? `${Number((amount * G_PER_OZ).toFixed(1)).toLocaleString("en-US")} g` : formatFlOzRange(amount, null, unit));
const floorTo = (value, step) => Number((Math.floor(value / step + 1e-6) * step).toFixed(2));

export function amountText({ amount, unit }) {
  if (/^lb/i.test(unit || "")) return `${floorTo(amount, amount < 1 ? 0.01 : 0.1)} lb`;
  if (!isFlOz(unit) || amount < 16) return measured(amount, unit);
  const flOz = Math.floor(amount + 1e-6);
  const gal = Math.floor(flOz / FL_OZ_PER_GAL);
  return [gal && `${gal} gal`, flOz % FL_OZ_PER_GAL && `${flOz % FL_OZ_PER_GAL} fl oz`].filter(Boolean).join(" + ");
}

// A spot product: what goes in the picked backpack when its spray volume is known, else its rate.
// `bare`: without the tank, for a row under a heading that says it.
export function spotText({ dry, rate }, gallons, { bare = false } = {}) {
  const tank = bare ? "" : ` in ${gallons} gal`;
  if (!rate) return null;
  if (rate.percent) return `${formatFlOzRange((rate.percent / 100) * gallons * FL_OZ_PER_GAL, null, "fl oz")}${tank}`;
  if (!(rate.ratePer1000 > 0)) return rate.text?.replace(/^Label rate /, "") || null;
  if (!dry && rate.galPer1000 > 0) return `${measured((rate.ratePer1000 / rate.galPer1000) * gallons, rate.unit)}${tank}`;
  return `${measured(rate.ratePer1000, rate.unit)} per 1,000 sq ft`;
}

// The lawn one backpack must cover for that amount to be the label's rate.
export function coversText({ dry, rate }, gallons) {
  if (dry || !(rate?.galPer1000 > 0) || !(rate.ratePer1000 > 0)) return null;
  return `${gallons} gal covers ${(Math.round((gallons / rate.galPer1000) * 100) * 10).toLocaleString("en-US")} sq ft`;
}

// "Rust on zoysia" is not for a St. Augustine lawn. A line that also names this lawn's grass stays; so does every line
// when the grass is mixed or not known.
const GRASSES = { st_augustine: /st\.? augustine/i, bermuda: /bermuda/i, zoysia: /zoysia/i, bahia: /bahia/i };
const forOtherGrass = (text, own) => Boolean(own) && /\bon (bermuda|zoysia|st\.? augustine)/i.test(text || "") && !own.test(text);
export const isForGrass = ({ lawnDose, line }, grassType) => !forOtherGrass(lawnDose.reason, GRASSES[grassType]) || GRASSES[grassType].test(line || "");
// The same for the other uses listed on a product's line.
export const forThisGrass = (product, grassType) => ({ ...product, lawnDose: { ...product.lawnDose, conditions: product.lawnDose.conditions?.filter((text) => !forOtherGrass(text, GRASSES[grassType])) } });

// A product for a problem its tank's leader is not for (Certainty, sedge) is its own choice. One that names no problem (the surfactant) goes with the mix.
const ownProblem = (product, lead) => Boolean(product.lawnDose.reason) && !problemsOf(product).some((problem) => problemsOf(lead).includes(problem));

// Spot products the program puts in one mix ("Tank mix with Celsius WG."), each set led by the product the others name.
export function spotMixes(products) {
  const leadOf = (product) => {
    const named = product.lawnDose.notes.map((note) => note.match(/^Tank mix with (.+)\.$/)?.[1]).find(Boolean);
    const lead = named && products.find((other) => other !== product && other.name.startsWith(named) && !other.lawnDose.notes.some((note) => note.startsWith("Tank mix with")));
    return lead && !ownProblem(product, lead) ? lead : product;
  };
  return products.filter((product) => leadOf(product) === product).map((lead) => products.filter((product) => leadOf(product) === lead).sort((a, b) => (b === lead) - (a === lead)));
}

/** The product at what one pest takes, where that is not its card's rate: grubs (Arena) and fire ant mounds (Crosscheck). Else as it is. */
export function atPestDose(product, problem) {
  const { grubRatePer1000, flOzPerMound, rate, conditions = [] } = product.lawnDose;
  const own = (change) => ({ ...product, ownDose: true, lawnDose: { ...product.lawnDose, rateSteps: null, ...change } });
  if (problem === "Grubs" && grubRatePer1000) return own({ rate: { ...rate, ratePer1000: grubRatePer1000 } });
  if (problem !== MOUNDS || !flOzPerMound) return product;
  const from = conditions.findIndex((text) => /^fire ant mounds/i.test(text));
  return own({ reason: `${MOUNDS} only`, conditions: conditions.slice(Math.max(0, from)), rate: { text: `${flOzPerMound} fl oz on each mound` } });
}

/** The spot products for a fire ant mound the month's line names after another pest: that pest's entry does not say it. */
export const moundMixes = (mixes) => mixes.flat().filter((product) => product.lawnDose.flOzPerMound && !problemsOf(product).includes(MOUNDS)).map((product) => [atPestDose(product, MOUNDS)]);

// The same facts for Waves AI, which answers from the open card.
export function lawnDoseForAsk({ lawnDose: dose, planned, yearUse }) {
  if (!dose) return {};
  return {
    for: dose.reason,
    year_use: yearUse ? [yearUse.text, yearUse.alert, ...yearUse.details].filter(Boolean) : undefined,
    lawn_sqft: planned ? dose.sqft : undefined,
    water_gal: planned ? dose.waterGal : undefined,
    spot_rate: planned ? undefined : [1, 4].map((gallons) => spotText(dose, gallons)).filter((text, i, all) => all.indexOf(text) === i),
    grub_spot_rate: dose.grubRatePer1000 ? spotText({ ...dose, rate: { ...dose.rate, ratePer1000: dose.grubRatePer1000 } }, 4) : undefined,
    fire_ant_mound: dose.flOzPerMound ? `${dose.flOzPerMound} fl oz on each mound` : undefined,
    spot_coverage: planned ? undefined : coversText(dose, 1),
    must_be_true_first: dose.required,
    notes: [...(dose.conditions || []), ...dose.notes],
    not_today: dose.skip,
  };
}
