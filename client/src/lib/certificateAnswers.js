// What the slab certificate form can work out by itself (owner 2026-12-24). The licensed applicator checks it and signs.
import { lookupPretreatProduct } from './termitePretreatRates';
import { warrantyRenewalDate } from './pretreatWarrantyValues';
import { pestHomeSize, pickerFeet } from './pest-tanks';

const METHODS = {
  soil_liquid: 'Soil barrier (chemical)',
  wood_treatment: 'Wood treatment (borate)',
  bait: 'Bait system',
};
const TRENCH_KEYS = ['linear_feet', 'foundation_type', 'trench_depth_ft'];
const FINAL_EXTERIOR = /^final_exterior_/;

export const has = (value) => value != null && String(value).trim() !== '';

export const certificateMethod = (productName) => METHODS[lookupPretreatProduct(productName)?.kind] || '';

// A product we do not know never settles the method, even with the answer cleared.
function settlesMethod(findings) {
  const method = certificateMethod(findings.product_name);
  return method !== '' && method === findings.treatment_method;
}

// The feet around a slab of this size, with other sizes to pick from. Null until its square feet are known.
export function slabFeet(squareFootage) {
  const homeSqft = Number(String(squareFootage || '').replace(/,/g, '').match(/^\s*\d+(\.\d+)?/)?.[0]);
  if (!(homeSqft > 0)) return null;
  const { feet } = pestHomeSize({ homeSqft });
  return { feet, choices: pickerFeet(feet), note: `About ${feet} ft, worked out from the slab’s ${homeSqft.toLocaleString('en-US')} sq ft. Tap another size or type it if it’s off.` };
}

const feetGuess = (squareFootage) => String(slabFeet(squareFootage)?.feet ?? '');

// What changes along with an answer: the method follows the product, when the product settles it, and the worked-out
// feet follow the slab's size. Feet that somebody picked or typed stay.
export function followingAnswers(findings, key, value) {
  const method = key === 'product_name' && certificateMethod(value);
  if (method) return { treatment_method: method };
  const guessed = key === 'square_footage' && has(findings.foundation_type)
    && String(findings.linear_feet ?? '') === feetGuess(findings.square_footage);
  return guessed ? { linear_feet: feetGuess(value) } : {};
}

// The usual start for a trench around a slab. "No" clears all three: the certificate prints what these boxes hold.
export function trenchAnswers(findings, answer) {
  if (answer === 'No') return { linear_feet: '', foundation_type: '', trench_depth_ft: '' };
  return { linear_feet: findings.linear_feet || feetGuess(findings.square_footage), foundation_type: findings.foundation_type || 'Slab-on-grade', trench_depth_ft: findings.trench_depth_ft || '1' };
}

function borateBoxes(findings) {
  const extra = Array.isArray(findings.additional_applications) ? findings.additional_applications : [];
  if (findings.treatment_method === METHODS.wood_treatment) return ['framing_inspection_date', 'wood_base_plate_pct'];
  return extra.some((row) => row?.treatment_method === METHODS.wood_treatment) ? ['borate_treatment_date'] : [];
}

/**
 * Which boxes this job needs. A box that holds an answer always shows: nothing prints that the applicator cannot see.
 * Returns { trenched, asksMethod, asksTrench, chemistryMissing, shows(key) }.
 */
export function certificateBoxes(findings, fields) {
  const kind = lookupPretreatProduct(findings.product_name)?.kind;
  const trenched = TRENCH_KEYS.some((key) => has(findings[key]));
  const shown = new Set([
    ...(kind === 'bait' ? ['linear_feet'] : []),
    ...(trenched && kind !== 'bait' ? TRENCH_KEYS : []),
    ...(kind === 'bait' || kind === 'wood_treatment' ? [] : ['gallons_applied']),
    ...borateBoxes(findings),
    ...(warrantyRenewalDate('2026-01-01', findings.warranty_type) ? ['renewal_due'] : []),
  ]);
  const laterVisit = fields.some(({ key }) => FINAL_EXTERIOR.test(key) && has(findings[key]));
  return {
    trenched,
    asksMethod: has(findings.product_name) && !settlesMethod(findings),
    asksTrench: kind !== 'bait' && (kind !== 'wood_treatment' || trenched),
    chemistryMissing: has(findings.product_name) && !(has(findings.epa_registration) && has(findings.active_ingredient)
      && (kind || has(findings.concentration_pct))),
    shows: (key) => shown.has(key) || has(findings[key]) || (laterVisit && FINAL_EXTERIOR.test(key)),
  };
}

// The trench adds gallons to the certificate only with its length.
export function certificateIssue(findings) {
  const trench = has(findings.trench_depth_ft) || has(findings.foundation_type);
  return trench && !has(findings.linear_feet) ? 'Enter the feet around the slab, or answer No to “Trenched around the outside?”.' : '';
}

// "240 gal on the slab + 86 gal in the trench, at the label rate (~260.8 fl oz concentrate at 0.8 fl oz/gal)."
export function gallonsLine(chemistry) {
  if (chemistry?.status !== 'ok') return '';
  if (chemistry.needsDepth) return chemistry.note;
  const parts = [[chemistry.horizontalGallons, 'on the slab'], [chemistry.verticalGallons, 'in the trench']]
    .filter(([gallons]) => gallons > 0).map(([gallons, where]) => `${gallons} gal ${where}`);
  if (!parts.length) return '';
  const rate = chemistry.volumeAdjusted ? 'the label’s rate for this strength' : 'the label rate';
  return `${parts.join(' + ')}, at ${rate}${chemistry.concentrateNote ? ` (${chemistry.concentrateNote})` : ''}. Change it if you used a different amount.`;
}
