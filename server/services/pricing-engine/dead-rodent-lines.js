'use strict';

// The two dead rodent services (engine line key = catalog service_key). Both carry the sold access tier and its
// on-site minutes, which size the booked slot.
const DEAD_RODENT_NAMES = Object.freeze({
  rodent_dead_animal_removal: 'Dead Rodent Removal',
  rodent_dead_animal_sanitation: 'Dead Rodent Removal & Sanitation',
});
const DEAD_RODENT_LINE_KEYS = Object.freeze(Object.keys(DEAD_RODENT_NAMES));
const isDeadRodentLine = (service) => DEAD_RODENT_LINE_KEYS.includes(service);

// A label or key that names one of them, or null. The combined service first: its name contains the other's.
function deadRodentKeyForText(raw = '') {
  if (!/dead[\s_-]*(?:rodent|animal)/i.test(raw)) return null;
  return /sanitation/i.test(raw) ? 'rodent_dead_animal_sanitation' : 'rodent_dead_animal_removal';
}

// The same-day fee (owner 2026-12-24): a flat $75 on either service when the visit is booked for the day the customer
// contacted us. A charge, never a service: no minutes, no visit, no percent discount. `sameDayDate` is that day (Eastern).
const SAME_DAY_FEE_KEY = 'dead_rodent_same_day_fee';
const SAME_DAY_FEE = 75;
const isSameDayFeeLine = (row) => String(row?.service || '').toLowerCase() === SAME_DAY_FEE_KEY;
const sameDayFeeLine = (sameDayDate) => ({
  service: SAME_DAY_FEE_KEY,
  name: 'Same-Day Service Fee',
  label: 'Same-Day Service Fee',
  price: SAME_DAY_FEE,
  oneTime: true,
  sameDayDate,
  discountable: false,
  discountEligible: false,
  excludedFromCoupons: true,
  excludeFromPctDiscount: true,
  detail: 'For a visit on the same day you contacted us',
});

// The fee beside a priced removal is its own line. A custom quote has no price yet, so the fee is said on that line
// instead: a $75 row there would be the only thing to pay, and could be accepted without the work.
function withSameDayFee(line, sameDayDate) {
  if (!sameDayDate) return [line];
  if (line.quoteRequired) return [{ ...line, sameDayDate, detail: `${line.detail}, plus the $${SAME_DAY_FEE} same-day fee` }];
  return [line, sameDayFeeLine(sameDayDate)];
}

module.exports = {
  DEAD_RODENT_NAMES, DEAD_RODENT_LINE_KEYS, isDeadRodentLine, deadRodentKeyForText, SAME_DAY_FEE_KEY, SAME_DAY_FEE, isSameDayFeeLine, withSameDayFee,
};
