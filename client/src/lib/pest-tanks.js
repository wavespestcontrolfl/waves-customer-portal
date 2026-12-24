// A general pest stop sprays outside from two tanks (protocol approved 2026-12-02): Taurus SC on the foundation, then LESCO
// Crosscheck Plus on the 6 ft band. The Job tab, Waves AI and the close-out all read these numbers.

const TAURUS_FT_PER_GAL = 320; // label: 2 qt per 160 ft of foundation, 1 ft up and 1 ft out
const BAND_FT = 6;
const FULL_TANK = 4; // the FlowZone holds 4 gal: a bigger job is a second fill, never a double dose in one tank

export const PER_GALLON = { taurus: 0.4, crosscheck: 0.625, surfactant: 0.0625 };
// What the band is sprayed at until a sprayer is tested. 0.625 fl oz per gal at 1.5 gal is 0.94 fl oz per 1,000 sq ft; the label
// allows 1. A tested sprayer's own numbers come from the server (server/services/pest-band-sprayer.js `pestBand`).
export const TARGET_GAL_PER_1000 = 1.5;
const TARGET_BAND = { galPer1000: TARGET_GAL_PER_1000, crosscheckPerGal: PER_GALLON.crosscheck };
export const DEFAULT_HOME_FEET = 240; // no size on file; pest-default-mix.js states the amounts it gives
const PICKER_FEET = [150, 200, DEFAULT_HOME_FEET, 300, 400];

const quarterDown = (gallons) => Math.max(0.25, Math.floor(gallons * 4 + 1e-9) / 4);
/** The band's gallons to the quarter: down, or up for a label that sets the least water. */
export function bandGallons(feet, galPer1000, up = false) {
  const gallons = (feet * BAND_FT * galPer1000) / 1000;
  return up ? Math.ceil(gallons * 4 - 1e-9) / 4 : quarterDown(gallons);
}
export const tankFills = (gallons) => (gallons > FULL_TANK ? [FULL_TANK, ...tankFills(gallons - FULL_TANK)] : [gallons]);
// What a technician can measure, never over: 1 fl oz and up goes down to the nearest 0.05, less than that to the eighth of a
// teaspoon (48 to the fl oz). The Job tab shows this and the close-out records it.
export function amountInTank(perGallon, gallons) {
  const amount = perGallon * gallons;
  const steps = amount >= 1 ? 20 : 48;
  return Math.floor(amount * steps + 1e-9) / steps;
}
export const amountFor = (perGallon, gallons) => tankFills(gallons).reduce((sum, fill) => sum + amountInTank(perGallon, fill), 0);

/** The gallons in each tank, and each product's total for the visit in fl oz. `band`: the sprayer's tested output and mix. */
export function pestTanks(feet, band = null) {
  const { galPer1000, crosscheckPerGal } = band || TARGET_BAND;
  const taurusGal = quarterDown(feet / TAURUS_FT_PER_GAL);
  const crosscheckGal = bandGallons(feet, galPer1000);
  return {
    taurusGal,
    crosscheckGal,
    taurus: amountFor(PER_GALLON.taurus, taurusGal),
    crosscheck: amountFor(crosscheckPerGal, crosscheckGal),
    surfactant: amountFor(PER_GALLON.surfactant, crosscheckGal),
  };
}

const toFive = (feet) => Math.max(5, Math.round(feet / 5) * 5);
const positive = (value) => (Number(value) > 0 ? Math.round(Number(value)) : null);

// Feet around for each side of a square the same size. A house is longer than it is wide, so a tenth over the square's 4; living area
// leaves out the garage, so more again (owner 2026-12-24, checked against 40 Manatee homes).
const AROUND = { outline: 4.4, living: 5.5 };

// A home with no feet on file, from its square feet. A condo or townhome shares walls, so its square feet say nothing about them.
function guessedFeet({ feetUnknown, firstFloorSource }, firstFloor, homeSqft) {
  if (feetUnknown || !homeSqft) return null;
  return (firstFloor && AROUND[firstFloorSource] || AROUND.outline) * Math.sqrt(homeSqft);
}

/** The feet around the home (`withCage`: around its pool cage too, from the county drawing): measured when on file, else a guess from its first floor (owner 2026-12-23), else from all its square feet. */
export function pestHomeSize(hints) {
  const onFile = hints || {};
  const firstFloor = positive(onFile.firstFloorSqft);
  const homeSqft = firstFloor || positive(onFile.homeSqft);
  const measured = positive(onFile.linearFtPerimeter);
  const around = measured || guessedFeet(onFile, firstFloor, homeSqft);
  if (!around) return { known: false, feet: DEFAULT_HOME_FEET, size: onFile.feetUnknown ? 'Shared walls: pick the feet' : 'Home size not on file' };
  const feet = toFive(around);
  const size = [
    homeSqft && `${firstFloor ? 'First floor' : 'Home'} ${homeSqft.toLocaleString('en-US')} sq ft`,
    `${measured ? '' : 'about '}${feet.toLocaleString('en-US')} ft around`,
    !measured && !firstFloor && 'check the size if two-story',
  ].filter(Boolean).join(' · ');
  const withCage = toFive(positive(onFile.linearFtWithCage) || 0);
  return { known: true, feet, size, ...(measured && withCage > feet ? { withCage } : {}) };
}

/** This home's feet with the four nearest other sizes to pick from: five fit one row on a phone. */
export function pickerFeet(homeFeet) {
  const away = (feet) => Math.abs(feet - homeFeet);
  const others = PICKER_FEET.filter((feet) => away(feet) > 20).sort((a, b) => away(a) - away(b) || b - a).slice(0, 4);
  return [homeFeet, ...others].sort((a, b) => a - b);
}

const FRACTIONS = { 0.25: '¼', 0.5: '½', 0.75: '¾' };
export function gallonsText(gallons) {
  const whole = Math.floor(gallons);
  if (gallons !== whole && !FRACTIONS[gallons - whole]) return `${gallons} gal`;
  return `${whole || ''}${FRACTIONS[gallons - whole] || ''} gal`;
}

// By stop: the feet a technician picked on the Job tab, and the feet its amounts were last shown for, which the close-out opens on.
export const pickedFeetByStop = new Map();
export const shownFeetByStop = new Map();
export const isTested = (band) => band?.status === 'tested';
/** The tanks the Job tab showed for this stop. Not opened: a typical home's at a tested sprayer's own mix, else null. */
export function shownTanks(stopId, band = null) {
  if (shownFeetByStop.has(stopId)) return pestTanks(shownFeetByStop.get(stopId), band);
  return isTested(band) ? pestTanks(DEFAULT_HOME_FEET, band) : null;
}
