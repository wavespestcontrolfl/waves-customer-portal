// The label's rates for a spot product, per 1,000 sq ft, lowest first. The lawn sheet's slider moves a whole mix through them.
// Celsius WG (EPA 101563-141), "Use rates for weed control": low 0.057, medium 0.085, high 0.113 oz; 0.17 oz at most in 365 days.
// `cup`: it is measured in its own cup, marked in ounces.
// Certainty (EPA 59639-226, master label 2024-11-07, warm-season turf): 1.25 oz an acre; 1.25 to 2.0 oz on its "additional weeds",
// the higher rate for dense patches; sedge 1.25 oz only; 2.5 oz an acre a year. Medium is halfway, 1.625 oz (owner 2026-12-26).
const CERTAINTY_OVER_LOW = 'Not for sedge. This is the last Certainty this year.';
const BLINDSIDE_LAST = 'This is the last Blindside this year.';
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
  // Arena 50 WDG (EPA 59639-152), chinch bugs, in the program's 4 gal per 1,000 sq ft: 9.6 to 12.8 oz an acre, 6.2 to 8.3 g per
  // 1,000 sq ft. Once a year, starting on low (owner 2026-12-26): a second spray would pass the label's 12.8 oz an acre a year.
  'Arena 50 WDG': [
    { label: 'Low', ratePer1000: 0.2203 }, { label: 'Medium', ratePer1000: 0.2571 }, { label: 'High', ratePer1000: 0.2938 },
  ],
  // Dylox 420 SL (EPA 432-1464), turf table: 6.9 fl oz only, in at least 2 gal per 1,000 sq ft. One rate, no slider.
  'Dylox 420 SL T&O Insecticide': [{ label: 'Low', ratePer1000: 6.9, galPer1000: 2 }],
  // Tetrino (EPA 432-1591), turf table: 0.367 to 0.735 fl oz; 64 fl oz an acre a year, which is two high sprays.
  'Tetrino Insecticide': between(0.367, 0.735),
  // Artavia 2 SC (EPA 91234-74), turf table: 0.38 to 0.77 fl oz for the patch diseases, gray leaf spot and Pythium.
  'Artavia 2 SC (Azoxy)': between(0.38, 0.77).map((step, i) => (i === 2 ? { ...step, start: true } : step)), // the program's own rate
  // Blindside (EPA 279-3411, 2024-07-18), St. Augustine: 0.115 to 0.23 oz; 0.23 oz is a whole year's amount.
  // 6.5, 8.4 or 13 g in 4 gal over 2,000 sq ft (owner 2026-12-26). Medium is the program's own rate, where the slider starts.
  'Blindside Herbicide': [
    { label: 'Low', ratePer1000: 0.115 },
    { label: 'Medium', ratePer1000: 0.149, start: true, note: BLINDSIDE_LAST },
    { label: 'High', ratePer1000: 0.23, note: BLINDSIDE_LAST },
  ],
  // Gravex 20 EW (EPA 91234-283), home lawns: 1.2 fl oz only, in about 1 gal per 1,000 sq ft for leaf diseases. One rate, no slider.
  'Gravex 20 EW': [{ label: 'Low', ratePer1000: 1.2, galPer1000: 1 }],
  // Headway (EPA 100-1216), 1.5 to 3 fl oz in the program's 5 gal per 1,000 sq ft (owner 2026-12-26), so a 4 gal tank holds 1.2 to
  // 2.4 fl oz: under the label's backpack limit of 0.615 fl oz a gallon. The label's own take-all rate is 3 fl oz, where it starts.
  'Headway Fungicide': between(1.5, 3).map((step) => ({ ...step, galPer1000: 5 })),
  // Dispatch Sprayable: 16, 24 or 32 fl oz an acre (owner 2026-12-26). Medium is the program's own 0.55 fl oz, where the slider starts.
  'Dispatch Sprayable Wetting Agent': [{ label: 'Low', ratePer1000: 0.367 }, { label: 'Medium', ratePer1000: 0.55, start: true }, { label: 'High', ratePer1000: 0.735 }],
};
// What the technician is told in place of the program's long line (owner 2026-12-26: "too much information").
const STEP_WORDS = {
  'Tetrino Insecticide': {
    reason: 'Chinch bugs, the backup after Arena',
    conditions: [
      'Count the bugs first, at the edge of the damaged patch', 'Low for a few new bugs, medium for a confirmed problem, high for heavy bugs with damage',
      'Also for grubs, at egg hatch', 'FlowZone #2 or #3', 'Stay 25 ft from water', 'Keep it off anything in bloom', 'Wait 4 weeks before spraying it again, 6 weeks for grubs',
    ],
  },
  'Dylox 420 SL T&O Insecticide': {
    reason: 'Chinch bugs or grubs, the backup after Arena',
    conditions: [
      'Chinch bugs: once a year, after Arena', 'Grubs: large ones', 'Dry soil: water the spot first', 'Not on soaked ground', 'Water it in the same day', 'Stay 25 ft from water',
      'Wait 7 days before spraying it again', 'At most twice a year on each lawn',
    ],
  },
  'Arena 50 WDG': {
    reason: 'Chinch bugs or grubs, used first',
    conditions: [
      'Count the bugs first, at the edge of the damaged patch', 'Spray it into the thatch and keep the tank stirring', 'Recheck at 5 and 12 days', 'Once a year on each lawn',
      'Water it in through the thatch',
    ],
  },
  'Blindside Herbicide': {
    reason: 'Weed spots, once the Celsius for the year is used up',
    conditions: ['Not on stressed grass', 'No surfactant and no Dispatch with it', 'Not on coarse sand with little organic matter', 'No watering for 24 hours'],
  },
  'Headway Fungicide': { reason: 'Mapped take-all areas', conditions: ['30 days after the first take-all spray', 'Soil at 80 to 86 F, 2 inches down'] },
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

// A granule with a slider on the visit too: Advion for mole crickets, starting on low (owner 2026-12-26).
const granuleSteps = (name) => (name === 'Advion Insect Granule' ? require('./target-rates')[name][0].steps.map(({ rate, ...step }) => ({ ...step, ratePer1000: rate })) : null);

const near = (a, b) => Math.abs(a - b) < 1e-4;
const GRAMS = 28.3495;
// A small weight keeps its second decimal: 1.06 g is not 1.1 g in a full tank.
const inGrams = (ounces) => { const each = ounces * GRAMS >= 5 ? 10 : 100; return Math.round(ounces * GRAMS * each) / each; };

// In the program with a range in its own line, and no rate of its own in the catalog.
const PROGRAM_ONLY = { 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide': between(0.37, 0.73).map((step, i) => (i === 1 ? { ...step, start: true } : step)) }; // the program's 0.5 is nearest medium
const DRY = /WDG|WG|(?<!Liquid )Herbicide$/;
// Water: 2 gal per 1,000 sq ft, which every label here allows (owner 2026-12-28).
function programUse(name) {
  const steps = LABEL_RATE_STEPS[name] || PROGRAM_ONLY[name];
  if (!steps) return [];
  const high = steps[steps.length - 1].ratePer1000;
  return [{ site: 'lawn_program', siteLabel: 'Lawn', serviceLines: ['lawn'], ...(/Pre-Emergent/.test(name) && { way: 'lawn' }), basis: 'per_1000', unit: DRY.test(name) ? 'oz' : 'fl oz', rateMin: steps[0].ratePer1000, defaultRate: (steps.find((step) => step.start) || steps[0]).ratePer1000, rateMax: high, carrierGalPer1000: 2 }];
}

// Antapex's label rates by target, in grams per gallon (owner 2026-12-26). It comes with a cup marked at 10, 20 and 30 g, so a target
// shows only the marks its rate allows: ants are locked at 10 g, and bed bugs at the program's 20 g.
const CUP_MARKS = [{ label: 'Low', rate: 10 }, { label: 'Medium', rate: 20 }, { label: 'High', rate: 30 }];
const target = (site, siteLabel, low, high = low) => ({ site, siteLabel, serviceLines: ['pest'], basis: 'per_gallon', unit: 'g', rateMin: low, defaultRate: low, rateMax: high,
  ...(high > low && { steps: CUP_MARKS.filter(({ rate }) => rate >= low && rate <= high) }) });
// Dylox 6.2 G (EPA 432-1308), pounds per 1,000 sq ft (owner 2026-12-26). The visit's program keeps it to grubs and mole crickets.
const onLawn = (site, siteLabel, low, high = low) => ({ site, siteLabel, serviceLines: ['lawn'], basis: 'per_1000', unit: 'lb', rateMin: low, defaultRate: (low + high) / 2, rateMax: high,
  ...(high > low && { steps: between(low, high).map(({ label, ratePer1000 }) => ({ label, rate: ratePer1000 })) }) });
// Recognition, weighed in grams, in 2 gal per 1,000 sq ft: 0.03 to 0.045 oz, and the high rate only for the label's Group B weeds.
const recognition = (site, siteLabel, steps) => ({ site, siteLabel, serviceLines: ['lawn'], basis: 'per_1000', unit: 'g', carrierGalPer1000: 2, note: 'Add nonionic surfactant, 0.25%.',
  rateMin: steps[0].rate, defaultRate: (steps[1] || steps[0]).rate, rateMax: steps[steps.length - 1].rate, ...(steps.length > 1 && { steps }) });
const RECOGNITION = between(0.03, 0.045).map(({ label, ratePer1000 }) => ({ label, rate: inGrams(ratePer1000) }));
// Abamectin 0.15 EC, ornamentals only: 4 or 8 fl oz per 100 gallons by pest, and always 8 to 16 fl oz per acre, so the area covered sets the amount (no slider).
const ML = 29.5735;
const abamectin = (site, siteLabel, per100) => ({ site, siteLabel, serviceLines: ['tree_shrub'], basis: 'per_gallon', unit: 'mL', defaultRate: (per100 / 100) * ML, rateText: `${per100} fl oz per 100 gal`,
  perAcre: { min: 8 * ML, max: 16 * ML }, coversPerGallon: 150, note: 'Not for lawns. Test the coverage with water first.' }); // 600 sq ft in 4 gal, to be checked (owner 2026-12-26)
// Armada 50 WDG (EPA 101563-142), weighed in grams, by disease, in 2 gal per 1,000 sq ft (owner 2026-12-26: grams in 4 gal over 2,000 sq ft).
const armada = (site, siteLabel, ...inFourGallons) => {
  const steps = ['Low', 'Medium', 'High'].map((label, i) => ({ label, rate: Number((inFourGallons[i] / 2).toFixed(2)) }));
  return { site, siteLabel, serviceLines: ['lawn'], basis: 'per_1000', unit: 'g', carrierGalPer1000: 2, rateMin: steps[0].rate, defaultRate: steps[1].rate, rateMax: steps[2].rate, steps };
};
const TARGET_USES = {
  ...require('./target-rates'),
  'Armada 50 WDG': [armada('leaf_spot', 'Gray leaf spot and brown patch', 34.1, 59.5, 85), armada('large_patch', 'Large patch', 68.1, 76.5, 85)],
  'Recognition Post Emergent Herbicide': [
    recognition('weeds', 'Other weeds on the label', RECOGNITION), recognition('group_b', 'Purple nutsedge, torpedograss, buttonweed seedlings', RECOGNITION.slice(2)),
  ],
  'Quali-Pro Abamectin 0.15 EC': [
    abamectin('mites', 'Mites', 4), abamectin('leafminers', 'Leafminers', 8), abamectin('sucking', 'Aphids, thrips, whiteflies', 8),
  ],
  'Dylox 6.2 G Granular Insecticide': [
    onLawn('grubs', 'White grubs', 3), onLawn('mole_crickets', 'Mole crickets', 3), onLawn('billbugs', 'Billbug larvae', 3),
    onLawn('webworms', 'Sod webworms', 2, 3), onLawn('armyworms', 'Armyworms', 2, 3), onLawn('cutworms', 'Cutworms', 2, 3),
  ],
  'Atticus Antapex WSG': [
    target('ants', 'Ants (not Pharaoh ants)', 10), target('carpenter_ants', 'Carpenter ants', 10, 20), target('roaches', 'German and American roaches, inside', 10, 30),
    target('fleas', 'Fleas', 10), target('spiders', 'Spiders (not brown recluse)', 30), target('wasps', 'Paper wasps and yellowjackets', 30), target('bed_bugs', 'Bed bugs', 20),
  ],
};

// The rate steps of one of the calculator's uses: the label's named ones above, else its own range with the house rate as medium.
function stepsOfUse(name, use, only) {
  const [low, house, high] = [use.rateMin, use.defaultRate, use.rateMax].map(Number);
  const named = use.basis === 'per_1000' && use.serviceLines?.includes('lawn') ? LABEL_RATE_STEPS[name] : null;
  if (named && (only || named.some(({ ratePer1000 }) => near(ratePer1000, house)))) return named.map(({ ratePer1000, galPer1000, ...step }) => ({ ...step, rate: ratePer1000, gal: galPer1000 }));
  if (!(low > 0) || !(high > low)) return null;
  const medium = house > low && house < high ? house : Number(((low + high) / 2).toFixed(4));
  return [{ label: 'Low', rate: low }, { label: 'Medium', rate: medium }, { label: 'High', rate: high }];
}

/** A product's uses for the mix calculator: with their steps, and a dry lawn product in grams, as on the visit (only Celsius has an ounce cup). */
function calculatorUses(name, uses) {
  const targets = TARGET_USES[name];
  // The catalog's own use stays for a service the targets do not cover (Crosscheck around the home).
  if (targets) return [...targets, ...catalogUses(name, uses.filter((use) => use.site !== 'catalog_default' && !targets.some(({ serviceLines }) => serviceLines.some((line) => use.serviceLines?.includes(line)))))];
  return catalogUses(name, uses.length ? uses : programUse(name));
}
function catalogUses(name, uses) {
  return uses.map((use) => {
    const steps = stepsOfUse(name, use, uses.length === 1);
    const start = steps && (steps.find(({ rate }) => near(rate, Number(use.defaultRate))) || steps.find((step) => step.start) || steps[0]);
    const sized = steps ? { ...use, rateMin: steps[0].rate, defaultRate: start.rate, rateMax: steps[steps.length - 1].rate, carrierGalPer1000: start.gal || use.carrierGalPer1000, ...(steps.length > 1 && { steps }) } : use;
    if (use.basis !== 'per_1000' || use.unit !== 'oz' || steps?.[0].cup) return sized;
    return { ...sized, unit: 'g', rateMin: inGrams(sized.rateMin), defaultRate: inGrams(sized.defaultRate), rateMax: inGrams(sized.rateMax), ...(sized.steps && { steps: sized.steps.map((step) => ({ ...step, rate: inGrams(step.rate) })) }) };
  });
}

// No longer used (Crosscheck replaced Talak, owner 2026-11-18 and 2026-12-26): not offered in the calculator. Old visits keep it.
const notUsed = (name) => /^Atticus Talak\b/.test(name);

/** The water a lawn product's spots go down in alone, gallons per 1,000 sq ft, or null. In a mix the most any of its products takes counts (client lawn-product-tabs.js). */
function spotWater(name) {
  const use = (TARGET_USES[name] || []).find(({ basis, serviceLines, carrierGalPer1000 }) => basis === 'per_1000' && serviceLines.includes('lawn') && carrierGalPer1000 > 0);
  return use ? use.spotGalPer1000 || use.carrierGalPer1000 : null;
}

module.exports = { rateSteps, spotWater, granuleSteps, calculatorUses, notUsed, STEP_WORDS };
