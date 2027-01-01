// The words of the protocol reference (ProtocolReferenceTabV2). Kept out of SchedulePage.jsx, so the reference opens without
// the long completion form.
import trackSafetyRules from "../../../shared/lawn-track-safety-rules.json";

// Strips legacy boilerplate from historical imported appointment notes.
export function stripLegacyBoilerplate(notes) {
  if (!notes) return "";
  return notes
    .replace(/\*{3}\s*Please make changes.*?(?:\*{3}|$)/gis, "")
    .replace(
      /Please make changes to this appointment in the [\s\S]*?next sync\./gi,
      "",
    )
    .replace(/New customer\s*[-\u2013\u2014]\s*first visit/gi, "")
    .replace(/New customer\s*[-\u2013\u2014]\s*first time/gi, "")
    .replace(/First[-\s]time customer/gi, "")
    .replace(/Booked online/gi, "")
    .replace(/Any changes made here will be overwritten.*$/gim, "")
    .replace(/\|\s*$/g, "")
    .replace(/^\s*\|/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/* Product descriptions — plain-language for techs and Virginia */
export const PRODUCT_DESCRIPTIONS = {
  // Before the generic key: the plain product is the caterpillar product on lawn and tree & shrub lines.
  "acelepryn insecticide": "chlorantraniliprole for leaf-feeding caterpillars (IRAC 28)",
  "acelepryn xtra": "prevents chinch bugs, webworms, and grubs for 2-3 months",
  acelepryn: "prevents chinch bugs, webworms, and grubs for 2-3 months",
  "speedzone southern": "kills broadleaf weeds, NOT for St. Augustine unless the variety is confirmed; 50-85\u00b0F only",
  speedzone: "kills broadleaf weeds, NOT for any St. Augustine; 50-85\u00b0F only",
  "celsius wg": "selective weed killer for warm-season grass (max 3x/year)",
  celsius: "selective weed killer for warm-season grass (max 3x/year)",
  "k-flow 0-0-25":
    "potassium that strengthens roots against drought and disease",
  "k-flow": "potassium that strengthens roots against drought and disease",
  "prodiamine 65 wdg":
    "pre-emergent that stops crabgrass and weeds before they sprout",
  prodiamine: "pre-emergent that stops crabgrass and weeds before they sprout",
  "lesco 24-0-11": "slow-release nitrogen fertilizer for steady green-up",
  "lesco 24-0-10": "slow-release nitrogen fertilizer for steady green-up",
  "lesco 24-2-11":
    "slow-release fertilizer with phosphorus for root development",
  "lesco 0-0-18": "potassium + magnesium for winter root strength",
  "lesco elite 0-0-28":
    "premium potassium for winter hardiness and root health",
  "chelated iron plus":
    "foliar iron for deep green color without excess growth",
  "chelated iron": "foliar iron for deep green color without excess growth",
  "high mn combo": "manganese and micronutrients for stress recovery",
  "carbonpro-l":
    "biostimulant that feeds soil biology and improves nutrient uptake",
  "headway g":
    "dual-action fungicide for large patch and take-all root rot (FRAC 11+3)",
  headway:
    "dual-action fungicide for large patch and take-all root rot (FRAC 11+3)",
  "medallion sc":
    "fungicide for large patch, different mode of action (FRAC 12)",
  medallion: "fungicide for large patch, different mode of action (FRAC 12)",
  "armada 50 wdg": "fungicide for fall disease prevention (FRAC 3+11)",
  armada: "fungicide for fall disease prevention (FRAC 3+11)",
  velista: "fungicide for large patch rescue, SDHI mode of action (FRAC 7)",
  "sedgehammer plus": "kills nutsedge without damaging turf",
  sedgehammer: "kills nutsedge without damaging turf",
  dismiss: "fast-acting sedge control, visible results in days",
  "primo maxx":
    "plant growth regulator for denser, thicker turf (Premium only)",
  "talstar p": "broad-spectrum insecticide for chinch bug rescue treatment",
  talstar: "broad-spectrum insecticide for chinch bug rescue treatment",
  "arena 50 wdg":
    "backup insecticide if Talstar fails, different mode of action (Group 4A)",
  arena:
    "backup insecticide if Talstar fails, different mode of action (Group 4A)",
  hydretain: "moisture manager that reduces watering needs by 50%",
  "atrazine 4l":
    "winter broadleaf and grassy weed control (apply under 85F only)",
  atrazine: "winter broadleaf and grassy weed control (apply under 85F only)",
  "three-way":
    "broadleaf weed killer, backup when Atrazine is weather-blocked",
  "blindside wdg":
    "broadleaf + sedge control, safe fallback after Celsius cap (Groups 14+2)",
  blindside:
    "broadleaf + sedge control, safe fallback after Celsius cap (Groups 14+2)",
  "pillar sc":
    "dual fungicide for take-all root rot / low-light stress sites (FRAC 11+3)",
  pillar:
    "dual fungicide for take-all root rot / low-light stress sites (FRAC 11+3)",
  "moisture manager": "wetting agent that helps water penetrate compacted soil",
  dispatch: "wetting agent that helps water penetrate compacted soil",
  "green flo 6-0-0": "calcium supplement for summer cation balance",
  "green flo phyte plus":
    "phosphite + potassium for disease suppression and root health",
  "snapshot 2.5tg": "granular bed pre-emergent for long residual weed prevention",
  snapshot: "granular bed pre-emergent for long residual weed prevention",
  "8-2-12": "palm fertilizer with potassium and magnesium for palm nutrition",
  "8-0-12": "LESCO palm fertilizer #511542; dose in pounds from the canopy chart",
  "0-0-16": "LESCO palm fertilizer #510513; potassium and magnesium without N or P",
  "13-0-13": "ornamental fertilizer used only where N/P rules allow",
  "suffoil-x": "horticultural oil for scale, mites, and whitefly crawlers when plant/weather safe",
  suffoil: "horticultural oil for scale, mites, and whitefly crawlers when plant/weather safe",
  tritek: "horticultural oil for scale, mites, and whitefly crawlers when plant/weather safe",
  merit: "imidacloprid systemic; counts as IRAC 4A/neonic pressure",
  zylam: "fast systemic rescue; counts as IRAC 4A/neonic pressure",
  kontos: "non-neonic systemic rotation for sucking pests and mites (IRAC 23)",
  mainspring: "non-neonic option for whiteflies, leafminers, and resistance management (IRAC 28)",
  "distance igr": "insect growth regulator for whitefly eggs and nymphs (IRAC 7C)",
  distance: "insect growth regulator for whitefly eggs and nymphs (IRAC 7C)",
  talus: "insect growth regulator for immature whitefly and scale stages (IRAC 16)",
  "kphite 7lp": "phosphite support for root/oomycete pressure; FRAC P07",
  kphite: "phosphite support for root/oomycete pressure; FRAC P07",
  reliant: "phosphite support for root/oomycete pressure; FRAC P07",
  conserve: "spinosyn option for caterpillar/thrips-type work where labeled",
  floramite: "miticide for confirmed mite pressure only",
  "liquid copper": "contact protectant for labeled leaf or bacterial disease; keep separate from oil",
  eddha: "iron chelate for high-pH chlorosis situations",
  shortstop: "plant growth regulator add-on for healthy established hedges",
};

/* Safety rules per track: shared with the mixing sheet's PDF */
export const TRACK_SAFETY_RULES = trackSafetyRules;

/* Overrides for a lawn payload that carries its own safety_rules (the v13 program,
   GATE_LAWN_V13): Celsius is limited to 2 applications a year there. The base list above keeps the
   legacy wording (3) for the gate-off protocol. */
export const PRODUCT_DESCRIPTIONS_V13 = {
  "celsius wg": "selective weed killer for warm-season grass (max 2x/year)",
  celsius: "selective weed killer for warm-season grass (max 2x/year)",
  "lesco 10-0-22":
    "slow-release fertilizer with extra potassium for winter hardiness",
  "lesco 44-0-0":
    "slow-release nitrogen fertilizer that feeds the lawn for 3 to 4 months",
  "lesco black out 0-0-24":
    "potassium fertilizer with no nitrogen for winter hardiness",
  "k-acetate":
    "potassium that helps the lawn handle summer heat and stress",
};
