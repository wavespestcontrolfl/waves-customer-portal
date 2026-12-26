// The label's rates for a spot product, per 1,000 sq ft, lowest first. The lawn sheet's slider moves a whole mix through them.
// Celsius WG (EPA 101563-141), "Use rates for weed control": low 0.057, medium 0.085, high 0.113 oz; 0.17 oz at most in 365 days.
// `cup`: it is measured in its own cup, marked in ounces.
// Certainty (EPA 59639-226, master label 2024-11-07, warm-season turf): 1.25 oz an acre; 1.25 to 2.0 oz on its "additional weeds",
// the higher rate for dense patches; sedge 1.25 oz only; 2.5 oz an acre a year. Medium is halfway, 1.625 oz (owner 2026-12-26).
const CERTAINTY_OVER_LOW = 'Not for sedge. This is the last Certainty this year.';
const between = (low, high) => [
  { label: 'Low', ratePer1000: low },
  { label: 'Medium', ratePer1000: Number(((low + high) / 2).toFixed(4)) },
  { label: 'High', ratePer1000: high },
];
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
  // Arena 50 WDG (EPA 59639-152), chinch bugs, in the program's 4 gal per 1,000 sq ft. The Florida 2(ee) split comes first (owner
  // 2026-12-26): 6.4 oz an acre, twice, 8 weeks apart, on St. Augustine only, until its sheet expires. Else one spray of 9.6 to
  // 12.8 oz; 12.8 oz is a whole year of every clothianidin product together.
  'Arena 50 WDG': [
    { label: 'Split', ratePer1000: 0.147, grass: 'st_augustine', until: '2028-12-31', tell: 'Same amount again in 8 weeks. Carry the Florida 2(ee) sheet.' },
    ...[['Low', 0.2203], ['Medium', 0.2571], ['High', 0.2938]].map(([label, ratePer1000]) => (
      { label, ratePer1000, note: 'Only if this lawn has had no Arena this year. This is the last one.' }
    )),
  ],
  // Tetrino (EPA 432-1591), turf table: 0.367 to 0.735 fl oz; 64 fl oz an acre a year, which is two high sprays.
  'Tetrino Insecticide': between(0.367, 0.735),
  // Artavia 2 SC (EPA 91234-74), turf table: 0.38 to 0.77 fl oz for the patch diseases, gray leaf spot and Pythium.
  'Artavia 2 SC (Azoxy)': between(0.38, 0.77),
  // Blindside (EPA 279-3411, 2024-07-18), St. Augustine: 0.115 to 0.23 oz; 0.23 oz is a whole year's amount.
  'Blindside Herbicide': between(0.115, 0.23).map((step, i) => (i ? { ...step, note: 'This is the last Blindside this year.' } : step)),
  // Gravex 20 EW (EPA 91234-283), home lawns: 1.2 fl oz only, in about 1 gal per 1,000 sq ft for leaf diseases. One rate, no slider.
  'Gravex 20 EW': [{ label: 'Low', ratePer1000: 1.2, galPer1000: 1 }],
  // Dispatch Sprayable: 0.735 fl oz, its rate for the longest gap (4 weeks). Waves is never back sooner than 6 (owner 2026-12-26).
  'Dispatch Sprayable Wetting Agent': [{ label: 'High', ratePer1000: 0.735 }],
};
// Headway (EPA 100-1216): a backpack mix may hold 0.615 fl oz a gallon at most, and the label's own spot mix is 1.5 fl oz in 2.5 gal or
// 3 fl oz in 5 gal per 1,000 sq ft. So the tank is always the same strength, and a higher rate covers less lawn. Take-all is 3 fl oz only.
const HEADWAY = 'Headway Fungicide';
const HEADWAY_STEPS = between(1.5, 3).map((step) => ({ ...step, galPer1000: step.ratePer1000 / 0.6 }));
// What the technician is told in place of the program's long line (owner 2026-12-26: "too much information").
const STEP_WORDS = {
  'Tetrino Insecticide': {
    reason: 'Chinch bugs in sunny turf',
    conditions: [
      'Count the bugs first, at the edge of the damaged patch', 'Low for a few new bugs, medium for a confirmed problem, high for heavy bugs with damage',
      'Also for grubs, at egg hatch', 'By itself in the tank', 'Stay 25 ft from water', 'Keep it off anything in bloom', 'Wait 4 weeks before spraying it again, 6 weeks for grubs',
    ],
  },
  'Arena 50 WDG': {
    reason: 'Chinch bugs outside the sunny turf',
    conditions: [
      'Count the bugs first, at the edge of the damaged patch', 'Spray it into the thatch and keep the tank stirring', 'Recheck at 5 and 12 days',
      'Water it in through the thatch',
    ],
  },
  'Blindside Herbicide': {
    reason: 'Weed spots, once the Celsius for the year is used up',
    conditions: ['Not on stressed grass', 'No surfactant and no Dispatch with it', 'Not on coarse sand with little organic matter', 'No watering for 24 hours'],
  },
  [HEADWAY]: { reason: 'Mapped take-all areas', conditions: ['30 days after the first take-all spray', 'Soil at 80 to 86 F, 2 inches down'] },
  'Suprado Insecticide': {
    reason: 'Young chinch bugs that other products did not stop',
    conditions: ['Backpack spots only, into the thatch', 'Wait 30 days before spraying it again', 'Water it in within 4 hours, 1/4 to 1/2 inch', 'No mowing until it is watered in'],
  },
};
const RANGE = /([\d.]+) to ([\d.]+) (?:fl oz|oz) per 1,000 sq ft/;

// Else the range the program's own line gives for its first use ("0.18 to 0.275 fl oz per 1,000 sq ft"); medium is halfway.
function rateSteps(name, raw, day) {
  if (name === HEADWAY) return /take-all/i.test(raw) ? HEADWAY_STEPS.slice(-1) : HEADWAY_STEPS;
  if (LABEL_RATE_STEPS[name]) return LABEL_RATE_STEPS[name].filter(({ until }) => !until || !day || day <= until);
  const range = String(raw || '').split(';')[0].match(RANGE);
  if (!range) return null;
  return between(Number(range[1]), Number(range[2]));
}

module.exports = { rateSteps, STEP_WORDS };
