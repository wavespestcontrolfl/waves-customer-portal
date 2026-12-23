/**
 * What the lawn Job tab reads beside a product's planned amount, from the visit's own lawn plan: the water this lawn
 * takes, a spot product's rate, what it is for, what must be true first, and why a line is off today. Nothing is worked
 * out again here: every number is the plan engine's.
 */
// Notes that only repeat the rate.
const RATE_NOTES = new Set(['concentration', 'rateRange', 'paleTurfRate']);

// "Arena 50 WDG — chinch bugs found at the edge (count first), 0.147 oz per ..." is for "Chinch bugs found at the edge (count first)".
// Its other clauses count only when they set a condition ("under 85°F", "never ...", "no more than 3 in a row").
const CONDITION = /\b(never|not|no|only|alone|under \d+|max(imum)?|at most|at least|skip|hold)\b/i;
// A chemistry group or an EPA number is on the full card; a rate is on the row already.
const CODES = /\s*\((?=[^)]*\b(?:Group|EPA|IRAC|FRAC)\b)[^)]*\)/g;
const LEADING_RATE = /^[\d.]+(?: to [\d.]+)? (?:fl oz|oz|lb) per 1,000 sq ft(?: of treated area)?\s+/;
const sentence = (text) => text[0].toUpperCase() + text.slice(1);
function clausesOf(raw) {
  const text = String(raw || '').split(' \u2014 ').slice(1).join(', ').replace(CODES, '');
  if (/\$/.test(text)) return { reason: null, conditions: [] };
  const clauses = (text.match(/(?:\([^)]*\)|\d,\d{3}|[^,;(])+/g) || []).map((part) => part.trim()).filter(Boolean);
  const reason = clauses[0] && !/^\d/.test(clauses[0]) ? sentence(clauses[0]) : null;
  return { reason, conditions: clauses.slice(reason ? 1 : 0).map((part) => part.replace(LEADING_RATE, '')).filter((part) => CONDITION.test(part) && !/^not both$/i.test(part)).map(sentence) };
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

/** Spread onto a lawn visit's own product card; nothing on an added service or another line. `isTankMixable`: job-card.js's own test of spray or spread. */
function lawnDoseForCard(facts, line, isTankMixable) {
  if (!facts.isLawn || line.source) return {};
  const dry = !isTankMixable({ ...line.product, rate_unit: line.planMix?.rateUnit || line.product.rate_unit });
  const rate = rateOf(line);
  const { reason, conditions } = clausesOf(line.raw);
  const notes = (line.gateNotes || []).filter((note) => !RATE_NOTES.has(note.key));
  return {
    lawnDose: {
      dry,
      sqft: line.planMix?.treatedSqft || null,
      waterGal: dry ? null : line.planMix?.carrierGallons || null,
      rate: rate && { ...rate, ...(dry ? { galPer1000: null } : {}) },
      reason,
      conditions,
      required: notes.filter((note) => note.severity === 'required').map((note) => note.text),
      notes: notes.filter((note) => note.severity !== 'required').map((note) => note.text),
      skip: line.unavailable?.reason || null,
    },
  };
}

module.exports = { lawnDoseForCard };
