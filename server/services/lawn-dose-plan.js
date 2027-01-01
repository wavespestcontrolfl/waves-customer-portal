/**
 * What the lawn Job tab reads beside a product's planned amount, from the visit's own lawn plan: the water this lawn
 * takes, a spot product's rate, what it is for, what must be true first, and why a line is off today. Nothing is worked
 * out again here: every number is the plan engine's.
 */
// Notes that only repeat the rate.
const { rateSteps, granuleSteps, STEP_WORDS } = require('../config/label-rate-steps');
const { lineLbRate } = require('./spreader-settings');
const RATE_NOTES = new Set(['concentration', 'rateRange', 'paleTurfRate']);

// "Arena 50 WDG — chinch bugs found at the edge (look first), 6.2 g per 1,000 sq ft in 4 gal into the thatch, recheck at
// 5 days; one application per lawn per year" is for "Chinch bugs found at the edge (look first)". Everything
// after that stays, watering in and waiting times included: only what the row already says is taken out (its rate, the tool,
// chemistry group and EPA numbers, a price). Past the first semicolon the text is another use or rule, kept word for word.
const CODES = /\s*\((?=[^)]*\b(?:Group|EPA|IRAC|FRAC)\b)[^;,)]*(?:,[^)]*)?\)/g;
const RATE = /^(?:[\d.]+(?: to [\d.]+)? (?:fl oz|oz|lb|g) per 1,000 sq ft(?: of treated area)?|[\d.]+% of the spray volume)(?:\s+\([^)]*\))?\s*/;
const ON_THE_ROW = /^(?:|hose|spreader|in the (?:Celsius )?weed mix)$/i;
const sentence = (text) => text[0].toUpperCase() + text.slice(1);
const partsOf = (text) => (text.match(/(?:\([^)]*\)|\d,\d{3}|[^,(])+/g) || []).map((part) => part.trim());
function clausesOf(raw) {
  const [first = '', ...rest] = String(raw || '').split(' \u2014 ').slice(1).join(', ').split(/;\s*(?![^(]*\))/);
  const parts = partsOf(first.replace(CODES, ''));
  const hasReason = Boolean(parts[0]) && !/^\d/.test(parts[0]);
  const kept = [...parts.slice(hasReason ? 1 : 0).map((part) => part.replace(RATE, '')).filter((part) => !ON_THE_ROW.test(part)), ...rest];
  return {
    reason: hasReason && !/\$/.test(parts[0]) ? sentence(parts[0]) : null,
    conditions: kept.map((part) => part.trim()).filter((part) => part && !/\$/.test(part)).map(sentence),
  };
}

// A granule the program names with no rate of its own (Dylox for grubs) goes down at its line's pounds, else the catalog's: the rate
// its spreader number is read at. A line with a range gets none.
function granuleRate({ raw, product, unavailable }) {
  if (unavailable) return null;
  const stated = lineLbRate(raw);
  const ratePer1000 = stated ? stated.rate : /^lbs?$/i.test(product?.rate_unit || '') && Number(product.default_rate_per_1000);
  return ratePer1000 > 0 ? { ratePer1000, unit: 'lb', galPer1000: null } : null;
}

function rateOf({ planMix, planSpot }) {
  if (planSpot) {
    const percent = Number(String(planSpot.reference || '').match(/concentration (\d+(?:\.\d+)?)\s*%/i)?.[1]) || null;
    return { ratePer1000: planSpot.ratePer1000, unit: planSpot.rateUnit, galPer1000: planSpot.carrierGalPer1000, percent, text: planSpot.reference || null };
  }
  if (!(planMix?.ratePer1000 > 0)) return null;
  const { ratePer1000, rateUnit, carrierGallons, treatedSqft } = planMix;
  return { ratePer1000, unit: rateUnit, galPer1000: carrierGallons > 0 && treatedSqft > 0 ? (carrierGallons / treatedSqft) * 1000 : null };
}

// The rate this line goes down at, with the slider's steps when its label gives a range.
function rateWithSteps(line, dry) {
  const rate = rateOf(line) || (dry ? granuleRate(line) : null);
  if (!rate) return { rate: null };
  const name = line.product?.name;
  if (dry) {
    const granules = line.planMix?.amount ? null : granuleSteps(name);
    return granules
      ? { rate: { ...rate, ratePer1000: granules[0].ratePer1000, galPer1000: null }, steps: { rateSteps: granules } }
      : { rate: { ...rate, galPer1000: null } };
  }
  return line.planSpot && rate.ratePer1000 > 0 ? { rate, steps: { rateSteps: rateSteps(name, line.raw) }, words: STEP_WORDS[name] } : { rate };
}
function gateNotes(line) {
  const notes = (line.gateNotes || []).filter((note) => !RATE_NOTES.has(note.key));
  const texts = (required) => notes.filter((note) => (note.severity === 'required') === required).map((note) => note.text);
  return { required: texts(true), notes: texts(false) };
}

// Another pest's own dose (waveguard-plan-engine.js pestDosesOf).
const pestDoses = ({ planSpot }) => Object.fromEntries(['grubRatePer1000', 'flOzPerMound'].filter((key) => planSpot?.[key]).map((key) => [key, planSpot[key]]));

/** Spread onto a lawn visit's own product card; nothing on an added service or another line. `isTankMixable`: job-card.js's own test of spray or spread. */
function lawnDoseForCard(facts, line, isTankMixable) {
  if (!facts.isLawn || line.source) return {};
  const dry = !isTankMixable({ ...line.product, rate_unit: line.planMix?.rateUnit || line.product.rate_unit });
  const { rate, steps, words } = rateWithSteps(line, dry);
  const { reason, conditions } = words || clausesOf(line.raw);
  const { treatedSqft, carrierGallons } = line.planMix || {};
  return {
    lawnDose: {
      dry,
      sqft: treatedSqft || null,
      waterGal: dry ? null : carrierGallons || null,
      rate,
      ...pestDoses(line),
      ...steps,
      reason,
      conditions,
      ...gateNotes(line),
      skip: line.unavailable?.reason || null,
    },
  };
}

module.exports = { lawnDoseForCard };
