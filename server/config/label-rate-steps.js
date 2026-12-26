// The label's rates for a spot product, per 1,000 sq ft, lowest first. The lawn sheet's slider moves a whole mix through them.
// Celsius WG (EPA 101563-141), "Use rates for weed control": low 0.057, medium 0.085, high 0.113 oz; 0.17 oz at most in 365 days.
// `cup`: it is measured in its own cup, marked in ounces.
// Certainty (EPA 59639-226, master label 2024-11-07, warm-season turf): 1.25 oz an acre; 1.25 to 2.0 oz on its "additional weeds",
// the higher rate for dense patches; sedge 1.25 oz only; 2.5 oz an acre a year. Medium is halfway, 1.625 oz (owner 2026-12-26).
const CERTAINTY_OVER_LOW = 'Not for sedge. This is the last Certainty this year.';
const LABEL_RATE_STEPS = {
  'Celsius WG': [
    { label: 'Low', ratePer1000: 0.057, cup: true },
    { label: 'Medium', ratePer1000: 0.085, cup: true },
    { label: 'High', ratePer1000: 0.113, cup: true, note: 'After high, only one low Celsius spray is left this year.' },
  ],
  'Certainty Turf Herbicide': [
    { label: 'Low', ratePer1000: 0.028 },
    { label: 'Medium', ratePer1000: 0.0373, note: CERTAINTY_OVER_LOW },
    { label: 'High', ratePer1000: 0.0459, note: CERTAINTY_OVER_LOW },
  ],
};
const RANGE = /([\d.]+) to ([\d.]+) (?:fl oz|oz) per 1,000 sq ft/;

// Else the range the program's own line gives for its first use ("0.18 to 0.275 fl oz per 1,000 sq ft"); medium is halfway.
function rateSteps(name, raw) {
  if (LABEL_RATE_STEPS[name]) return LABEL_RATE_STEPS[name];
  const range = String(raw || '').split(';')[0].match(RANGE);
  if (!range) return null;
  const [low, high] = [Number(range[1]), Number(range[2])];
  return [{ label: 'Low', ratePer1000: low }, { label: 'Medium', ratePer1000: (low + high) / 2 }, { label: 'High', ratePer1000: high }];
}

module.exports = { rateSteps };
