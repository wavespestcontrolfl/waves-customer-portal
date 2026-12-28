'use strict';

// Which spray products take a nonionic surfactant, from their labels (read 2026-12-26). One list for the technician
// sheets and the server's tank check, so the two never disagree. Rules here only warn: nothing blocks a visit.
//
//   needs     the label says to add one (2 tsp per gallon, or 0.25% of the tank: the same spoon)
//   heat      takes one, but the label bars it above 90°F (Celsius WG)
//   avoid     the label says not to: it can discolor or burn the lawn
//   included  the product already has it
//
// A product that matches nothing is not judged. Its label may allow a surfactant for some jobs.

const RULES = [
  // Before SedgeHammer: the Plus packet carries its own.
  { use: 'included', name: 'SedgeHammer+', match: /\bsedge\s*hammer\s*(?:\+|plus)|halosulfuron[^a-z0-9]*5%/i },
  { use: 'avoid', name: 'Blindside', match: /\bblindside\b/i }, // EPA 279-3411: "Use of surfactants is not recommended."
  { use: 'avoid', name: 'Dismiss', match: /\bdismiss\b|\bsulfentrazone\s*4\s*(?:sc|f)\b/i }, // EPA 279-3295, 101563-315, 89442-36
  { use: 'avoid', name: 'SpeedZone', match: /\bspeed[\s-]*zone\b/i }, // EPA 2217-1031
  { use: 'avoid', name: 'Fludioxonil SC', match: /\bfludioxonil sc\b/i }, // EPA 42750-255: "oils or adjuvants may cause plant damage"
  { use: 'heat', name: 'Celsius', match: /\bcelsius\b/i },
  { use: 'needs', name: 'Certainty', match: /\bcertainty\b|\bsertay\b/i }, // EPA 59639-226
  { use: 'needs', name: 'SedgeHammer', match: /\bsedge\s*hammer\b|\bhalo\s*75|\bempero\b(?!\s*q)/i }, // EPA 81880-1, 89442-34, 91234-31
  { use: 'needs', name: 'Recognition', match: /\brecognition\b/i }, // EPA 100-1658
];

const SURFACTANT_RE = /\b(surfactant|surf-?ac|90\/10|non-?ionic|nis)\b/i;

function isSurfactant(product) {
  return /\badjuvant\b/i.test(String(product?.category || '')) || SURFACTANT_RE.test(String(product?.name || ''));
}

// The rule for one product name, or null.
function surfactantRule(name) {
  const rule = RULES.find((entry) => entry.match.test(String(name || '')));
  return rule ? { use: rule.use, name: rule.name } : null;
}

// The line for one product, given the products that share its tank (itself included), or null when all is well.
function surfactantWarning(product, tank) {
  const rule = surfactantRule(product?.name);
  if (!rule) return null;
  const present = tank.some(isSurfactant);
  if (rule.use === 'avoid') return present ? `Surfactant not recommended with ${rule.name}. Leave it out.` : null;
  if (rule.use === 'included') return present ? `${rule.name} already contains surfactant. Leave extra out.` : null;
  if (rule.use !== 'needs' || present) return null;
  // Beside a product that bars it or loses it in the heat, that product decides.
  const barred = tank.some((other) => ['avoid', 'heat'].includes(surfactantRule(other?.name)?.use));
  return barred ? null : `${rule.name} needs surfactant: 2 tsp per gallon.`;
}

module.exports = { isSurfactant, surfactantRule, surfactantWarning };
