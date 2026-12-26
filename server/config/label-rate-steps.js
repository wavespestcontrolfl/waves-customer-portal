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
  // Arena 50 WDG (EPA 59639-152), chinch bugs: 9.6 to 12.8 oz an acre; 12.8 oz is a whole year, so any of these is the year's last.
  // At 2 gal per 1,000 sq ft (owner 2026-12-26; the label allows 1 to 5).
  'Arena 50 WDG': [9.6, 11.2, 12.8].map((ozPerAcre, i) => (
    { label: ['Low', 'Medium', 'High'][i], ratePer1000: Math.floor((ozPerAcre / 43.56) * 10000) / 10000, galPer1000: 2, note: 'This is the last Arena this year.' }
  )),
  // Tetrino (EPA 432-1591), turf table: 0.367 to 0.735 fl oz; 64 fl oz an acre a year, which is two high sprays.
  'Tetrino Insecticide': between(0.367, 0.735),
  // Artavia 2 SC (EPA 91234-74), turf table: 0.38 to 0.77 fl oz for the patch diseases, gray leaf spot and Pythium.
  'Artavia 2 SC (Azoxy)': between(0.38, 0.77),
  // Blindside (EPA 279-3411): the rates on file, 0.149 to 0.23 oz. 0.23 oz is a whole year's amount.
  'Blindside Herbicide': between(0.149, 0.23),
};
// Not here on purpose: Gravex on a home lawn is 1.2 fl oz only, and Headway for take-all is 3.0 fl oz only.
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
      'Florida split instead, St. Augustine only and with the 2(ee) sheet: 4.2 g per 1,000 sq ft now, the same again in 8 weeks', 'Water it in through the thatch',
    ],
  },
  'Suprado Insecticide': {
    reason: 'Young chinch bugs that other products did not stop',
    conditions: ['Backpack spots only, into the thatch', 'Wait 30 days before spraying it again', 'Water it in within 4 hours, 1/4 to 1/2 inch', 'No mowing until it is watered in'],
  },
};
const RANGE = /([\d.]+) to ([\d.]+) (?:fl oz|oz) per 1,000 sq ft/;

// Else the range the program's own line gives for its first use ("0.18 to 0.275 fl oz per 1,000 sq ft"); medium is halfway.
function rateSteps(name, raw) {
  if (LABEL_RATE_STEPS[name]) return LABEL_RATE_STEPS[name];
  const range = String(raw || '').split(';')[0].match(RANGE);
  if (!range) return null;
  return between(Number(range[1]), Number(range[2]));
}

module.exports = { rateSteps, STEP_WORDS };
