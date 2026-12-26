// The label's named rates for a spot product, per 1,000 sq ft, lowest first. Read from the label; the lawn sheet slides through them.
// Celsius WG (EPA 101563-141), "Use rates for weed control": low 0.057, medium 0.085, high 0.113 oz; 0.17 oz at most in 365 days.
const LABEL_RATE_STEPS = {
  'Celsius WG': [
    { label: 'Low', ratePer1000: 0.057 },
    { label: 'Medium', ratePer1000: 0.085 },
    { label: 'High', ratePer1000: 0.113, note: 'After a high-rate spray, only one low-rate spray is left for the year.' },
  ],
};
const RANGE = /([\d.]+) to ([\d.]+) (?:fl oz|oz) per 1,000 sq ft/;

// Else the range the program's own line gives for its first use ("0.18 to 0.275 fl oz per 1,000 sq ft").
function rateSteps(name, raw) {
  if (LABEL_RATE_STEPS[name]) return LABEL_RATE_STEPS[name];
  const range = String(raw || '').split(';')[0].match(RANGE);
  return range ? [{ label: 'Low', ratePer1000: Number(range[1]) }, { label: 'High', ratePer1000: Number(range[2]) }] : null;
}

module.exports = { rateSteps };
