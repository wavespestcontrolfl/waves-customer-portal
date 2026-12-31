'use strict';

/**
 * Non-blocking product + grass-type label & Waves-policy warnings for field technicians
 * (owner rulings 2026-10-01 & 2026-11-28: one universal quote/program lane,
 * keep label/policy limits as warnings only — never block product selection or
 * visit completion).
 *
 * Consumers:
 *   - previsit-brief.js (`labelGrassWarnings` in facts for VisitBriefPanel)
 *   - lawn-fast-complete.js (`grassProductWarnings` on Fast Complete sheet)
 *   - lawn-reservice-fast-context.js (`grassProductWarnings` on Re-service sheet)
 */

const logger = require('./logger');
const { noteMiss } = require('./read-misses');
const { grassTypeLabel, normalizeGrassType, recordedGrassNamesBahia } = require('./lawn-grass-context');
const { speedzoneOnStAugustine } = require('../config/speedzone-varieties');
const { isLawnTreatmentServiceType } = require('./lawn-treatment-visit');
const OTHER_GRASSES = Object.freeze(['carpetgrass', 'bahiagrass', 'bermudagrass', 'torpedograss', 'dallisgrass']);

function normalizeOtherGrasses(value) {
  const list = Array.isArray(value) ? value : [];
  return OTHER_GRASSES.filter((name) => list.includes(name));
}

async function profileAppliesToProperty(knex, customerId, propertyId, strict = false) {
  const scope = await require('./lawn-bermuda-removal').profilePropertyScope(knex, customerId, propertyId || null, strict);
  return scope.ok === true || (scope.count === 0 && !propertyId);
}

const KNOWN_GRASS_TYPES = new Set(['st_augustine', 'bermuda', 'zoysia', 'bahia']);

// What to use instead on a lawn that is Bahia. Left out for a patch of it in another lawn: Three-Way is not for St. Augustine.
const ON_BAHIA_USE = ' Use Three-Way for broadleaf weeds, Certainty for sedge.';

const PRODUCT_GRASS_RULES = Object.freeze([
  Object.freeze({
    key: 'celsius_wg',
    shortName: 'Celsius WG',
    pattern: '\\bcelsius\\b',
    restrictOn: Object.freeze(['bahia', 'carpetgrass']),
    cautionOn: Object.freeze([]),
    restrictedMessage: `Celsius WG: NOT labeled for Bahiagrass. Do not spray on Bahia.${ON_BAHIA_USE}`,
    restrictedByGrass: Object.freeze({
      bahia: `Celsius WG: NOT labeled for Bahiagrass. Do not spray on Bahia.${ON_BAHIA_USE}`,
      carpetgrass: 'Celsius WG kills carpetgrass. Do not spray on carpetgrass patches.',
    }),
    cautionMessage: '',
    unknownGrassMessage: 'Check grass first: Celsius WG is NOT labeled for Bahiagrass and kills carpetgrass.',
  }),
  Object.freeze({
    key: 'certainty',
    shortName: 'Certainty',
    pattern: '\\bcertainty\\b|sulfosulfuron',
    restrictOn: Object.freeze([]),
    cautionOn: Object.freeze(['bahia']),
    restrictedMessage: '',
    cautionMessage: 'Certainty on Bahiagrass (Waves policy): labeled for warm-season turf — never tank-mix with Celsius WG on Bahia and verify spot label rate.',
    unknownGrassMessage: 'Check grass first: on Bahiagrass, Certainty must NOT be tank-mixed with Celsius WG (Waves policy).',
  }),
  Object.freeze({
    key: 'blindside',
    shortName: 'Blindside',
    pattern: '\\bblindside\\b',
    restrictOn: Object.freeze(['bahia', 'carpetgrass']),
    cautionOn: Object.freeze([]),
    restrictedMessage: `Blindside: NOT labeled for Bahiagrass (severe turf injury). Do not use on Bahia.${ON_BAHIA_USE}`,
    restrictedByGrass: Object.freeze({
      bahia: `Blindside: NOT labeled for Bahiagrass (severe turf injury). Do not use on Bahia.${ON_BAHIA_USE}`,
      carpetgrass: 'Blindside: NOT labeled for carpetgrass (severe turf injury). Do not spray on carpetgrass patches.',
    }),
    cautionMessage: '',
    unknownGrassMessage: 'Check grass first: Blindside is NOT labeled for Bahiagrass or carpetgrass.',
  }),
  Object.freeze({
    key: 'atrazine',
    shortName: 'Atrazine',
    pattern: '\\batrazine\\b',
    restrictOn: Object.freeze(['bermuda', 'zoysia', 'bahia', 'carpetgrass']),
    cautionOn: Object.freeze([]),
    restrictedMessage: 'Atrazine (Waves policy — St. Augustine only): do NOT use on Bermuda, Zoysia, Bahiagrass, or carpetgrass.',
    bermudaPatchMessage: 'Atrazine (Waves policy — St. Augustine only): do NOT use on Bermuda, Zoysia, Bahiagrass, or carpetgrass.',
    cautionMessage: '',
    unknownGrassMessage: 'Check grass first (Waves policy): Atrazine is for St. Augustine only — do NOT use on Bermuda, Zoysia, Bahiagrass, or carpetgrass.',
  }),
  Object.freeze({
    key: 'speedzone_southern',
    shortName: 'SpeedZone Southern',
    // The bare name counts as Southern, the same as the inventory alias.
    pattern: 'speed[^a-z0-9]*zone[^a-z0-9]*(?:southern|$)',
    // Owner 2026-12-26: held on St. Augustine until the variety is on file as one it may go on (config/speedzone-varieties.js).
    restrictOn: Object.freeze(['st_augustine', 'carpetgrass']),
    cautionOn: Object.freeze(['bermuda', 'zoysia', 'bahia']),
    restrictedMessage: 'SpeedZone Southern / EW: NOT labeled for carpetgrass (severe turf injury). Do not spray on carpetgrass patches.',
    restrictedByGrass: Object.freeze({
      st_augustine: 'SpeedZone Southern / EW: do NOT spray on any St. Augustine lawn unless its variety is on file and the label allows it (Waves rule).',
    }),
    cautionMessage: 'SpeedZone Southern / EW: apply only 50–85°F and do not apply if <40°F is forecast within 10 days.',
    cautionByGrass: Object.freeze({
      bermuda: 'SpeedZone Southern / EW: apply only 50–85°F, avoid heat-stressed turf, and do not apply if <40°F is forecast within 10 days.',
      zoysia: 'SpeedZone Southern / EW: verify cultivar, apply only 50–85°F, avoid heat-stressed turf, and do not apply if <40°F is forecast within 10 days.',
      bahia: 'SpeedZone Southern / EW: apply only 50–85°F and do not apply if <40°F is forecast within 10 days.',
    }),
    unknownGrassMessage: 'Check grass first: SpeedZone Southern / EW is NOT for any St. Augustine (Waves rule) or carpetgrass, and requires 50–85°F only, no <40°F within 10 days.',
  }),
  // Every other SpeedZone: only the St. Augustine ban. The Southern label limits above are not theirs.
  Object.freeze({
    key: 'speedzone_other',
    shortName: 'SpeedZone',
    pattern: 'speed[^a-z0-9]*zone(?![^a-z0-9]*(?:southern|$))',
    restrictOn: Object.freeze(['st_augustine']),
    cautionOn: Object.freeze([]),
    restrictedMessage: 'SpeedZone: do NOT spray on any St. Augustine lawn, whatever the variety (Waves rule).',
    cautionMessage: '',
    unknownGrassMessage: 'Check grass first: SpeedZone is NOT for any St. Augustine (Waves rule).',
  }),
  Object.freeze({
    key: 'recognition',
    shortName: 'Recognition',
    pattern: '\\brecognition\\b',
    restrictOn: Object.freeze(['bahia', 'carpetgrass']),
    cautionOn: Object.freeze(['st_augustine', 'bermuda', 'zoysia']),
    restrictedMessage: 'Recognition: NOT labeled for Bahiagrass (not in its labeled warm-season turf). Do not use on Bahia.',
    restrictedByGrass: Object.freeze({
      bahia: 'Recognition: NOT labeled for Bahiagrass (not in its labeled warm-season turf). Do not use on Bahia.',
      carpetgrass: 'Recognition: NOT labeled for carpetgrass. Do not spray on carpetgrass patches.',
    }),
    cautionByGrass: Object.freeze({
      st_augustine: 'Recognition: do NOT use on ProVista, Captiva, or Seville St. Augustine cultivars; pair with Fusilade II only for eligible bermuda-suppression accounts.',
      bermuda: 'Recognition: safe alone per label, EXCEPT do NOT tank-mix with Fusilade II on Bermudagrass (the tank mix suppresses/kills Bermuda).',
      zoysia: 'Recognition: follow Syngenta 2(ee) rules when tank-mixing with Fusilade II on Zoysiagrass (keep 2(ee) on hand).',
    }),
    cautionMessage: 'Recognition: check turf cultivar and never tank-mix with Fusilade II on Bermudagrass.',
    unknownGrassMessage: 'Check grass first: do NOT tank-mix Recognition with Fusilade II on Bermudagrass (tank mix kills Bermuda) or use on ProVista, Captiva, Seville, Bahia, or carpetgrass.',
  }),
  Object.freeze({
    key: 'fusilade_ii',
    shortName: 'Fusilade II',
    pattern: '\\bfusilade\\b|fluazifop',
    restrictOn: Object.freeze(['bermuda', 'bahia']),
    cautionOn: Object.freeze(['st_augustine', 'zoysia']),
    restrictedMessage: 'Fusilade II: kills Bermudagrass and injures Bahiagrass. Do not apply to Bermuda or Bahia lawns.',
    cautionByGrass: Object.freeze({
      st_augustine: 'Fusilade II: on St. Augustine, use ONLY tank-mixed with Recognition on eligible cultivars (never alone on St. Augustine; never on ProVista, Captiva, or Seville).',
      zoysia: 'Fusilade II on Zoysiagrass: can injure Zoysia if used alone — use only per Syngenta FIFRA 2(ee) Recognition + Fusilade II bermuda-suppression rules (keep 2(ee) on hand).',
    }),
    cautionMessage: 'Fusilade II: follow cultivar and Recognition tank-mix rules carefully.',
    unknownGrassMessage: 'Check grass first: Fusilade II kills Bermuda, injures Bahia and un-safened St. Augustine, and requires Syngenta 2(ee) rules on Zoysia.',
  }),
  Object.freeze({
    key: 'drive_xlr8',
    shortName: 'Drive XLR8',
    pattern: 'drive\\s*xlr8|quinclorac',
    restrictOn: Object.freeze(['st_augustine', 'bahia', 'carpetgrass']),
    cautionOn: Object.freeze([]),
    restrictedMessage: 'Drive XLR8 (quinclorac): NOT labeled for St. Augustine, Bahiagrass, or carpetgrass (severe turf injury).',
    cautionMessage: '',
    unknownGrassMessage: 'Check grass first: Drive XLR8 (quinclorac) injures St. Augustine, Bahiagrass, and carpetgrass.',
  }),
  Object.freeze({
    key: 'monument',
    shortName: 'Monument',
    pattern: '\\bmonument\\b|trifloxysulfuron',
    restrictOn: Object.freeze(['st_augustine', 'bahia', 'carpetgrass']),
    cautionOn: Object.freeze([]),
    restrictedMessage: 'Monument: NOT labeled for St. Augustine, Bahiagrass, or carpetgrass (Bermuda and Zoysia only).',
    cautionMessage: '',
    unknownGrassMessage: 'Check grass first: Monument is for Bermuda and Zoysia only (injures St. Augustine, Bahia, and carpetgrass).',
  }),
  Object.freeze({
    key: 'tribute_total',
    shortName: 'Tribute Total',
    pattern: 'tribute\\s*total',
    restrictOn: Object.freeze(['st_augustine', 'bahia', 'carpetgrass']),
    cautionOn: Object.freeze([]),
    restrictedMessage: 'Tribute Total: NOT labeled for St. Augustine, Bahiagrass, or carpetgrass (Bermuda and Zoysia only).',
    cautionMessage: '',
    unknownGrassMessage: 'Check grass first: Tribute Total is for Bermuda and Zoysia only (injures St. Augustine, Bahia, and carpetgrass).',
  }),
  Object.freeze({
    key: 'msm_manor',
    shortName: 'MSM / Manor',
    pattern: '\\b(msm|manor|metsulfuron)\\b',
    restrictOn: Object.freeze(['bahia']),
    cautionOn: Object.freeze(['st_augustine']),
    restrictedMessage: 'MSM / Manor (metsulfuron): kills Bahiagrass. Do not use on Bahia.',
    cautionMessage: 'MSM / Manor: check St. Augustine cultivar label and rate carefully (sensitive cultivars can injure).',
    unknownGrassMessage: 'Check grass first: MSM / Manor kills Bahiagrass and requires cultivar check on St. Augustine.',
  }),
  Object.freeze({
    key: 'segment_ii',
    shortName: 'Segment II',
    pattern: '\\bsegment\\s*ii\\b|sethoxydim',
    restrictOn: Object.freeze(['st_augustine', 'bermuda', 'zoysia', 'bahia']),
    cautionOn: Object.freeze([]),
    restrictedMessage: 'Segment II (sethoxydim): kills St. Augustine, Bermuda, Zoysia, and Bahia (for centipede/ornamental beds only).',
    cautionMessage: '',
    unknownGrassMessage: 'Check grass first: Segment II kills St. Augustine, Bermuda, Zoysia, and Bahia (centipede/beds only).',
  }),
  Object.freeze({
    key: 'headway',
    shortName: 'Headway (liquid)',
    pattern: '\\b(?:headway|strobe\\s*pro)\\b(?!\\s*(?:g\\b|granular\\b))',
    restrictOn: Object.freeze([]),
    cautionOn: Object.freeze(['bermuda']),
    restrictedMessage: '',
    cautionMessage: 'Headway (liquid) on Bermudagrass: label max is 3 fl oz per 1,000 sq ft every 30 days (avoid spraying >90°F on stressed turf).',
    bermudaPatchMessage: 'Bermudagrass patches noted: Headway (liquid) max on Bermuda patches is 3 fl oz per 1,000 sq ft every 30 days (avoid spraying >90°F on stressed turf).',
    unknownGrassMessage: 'Check grass first: Headway (liquid) on Bermudagrass is max 3 fl oz per 1,000 sq ft every 30 days (avoid >90°F on stressed turf).',
  }),
  Object.freeze({
    key: 'headway_g',
    shortName: 'Headway G',
    pattern: '\\bheadway\\s*(?:g\\b|granular\\b)',
    restrictOn: Object.freeze([]),
    cautionOn: Object.freeze(['bermuda']),
    restrictedMessage: '',
    cautionMessage: 'Headway G (granular) on Bermudagrass: label max is 3 lb per 1,000 sq ft every 30 days (avoid >90°F on stressed turf).',
    bermudaPatchMessage: 'Bermudagrass patches noted: Headway G (granular) max on Bermuda patches is 3 lb per 1,000 sq ft every 30 days.',
    unknownGrassMessage: 'Check grass first: Headway G (granular) on Bermudagrass is max 3 lb per 1,000 sq ft every 30 days.',
  }),
  Object.freeze({
    key: 'dismiss',
    shortName: 'Dismiss',
    pattern: '\\bdismiss\\b|sulfentrazone',
    restrictOn: Object.freeze([]),
    cautionOn: Object.freeze(['st_augustine', 'bermuda', 'zoysia', 'bahia']),
    restrictedMessage: '',
    cautionByGrass: Object.freeze({
      zoysia: 'Dismiss: apply under 85°F only; can cause temporary discoloration on susceptible Zoysia cultivars.',
    }),
    cautionMessage: 'Dismiss: apply under 85°F only; can cause temporary discoloration on St. Augustine, susceptible Zoysia cultivars, and Bahia.',
    unknownGrassMessage: 'Check grass & heat: Dismiss must be applied under 85°F and can discolor St. Augustine, susceptible Zoysia, or Bahia.',
  }),
  Object.freeze({
    key: 'sedgehammer_plus',
    shortName: 'SedgeHammer+',
    pattern: '\\bsedge\\s*hammer\\s*(?:\\+|plus)\\b|halosulfuron[^a-z0-9]*5%',
    restrictOn: Object.freeze([]),
    cautionOn: Object.freeze(['st_augustine', 'bermuda', 'zoysia', 'bahia']),
    restrictedMessage: '',
    cautionMessage: 'SedgeHammer+ already includes surfactant — do not add extra nonionic surfactant (13.5 g packet in 1 gal covers 1,000 sq ft).',
    unknownGrassMessage: 'SedgeHammer+ already includes surfactant — do not add extra nonionic surfactant (13.5 g packet in 1 gal covers 1,000 sq ft).',
  }),
  // EPA 10404-43: only dormant St. Augustine in Texas, Louisiana and Mississippi.
  Object.freeze({
    key: 'three_way',
    shortName: 'Three-Way',
    pattern: 'three[^a-z0-9]*way\\b',
    restrictOn: Object.freeze(['st_augustine']),
    cautionOn: Object.freeze([]),
    restrictedMessage: 'Three-Way: NOT labeled for St. Augustine in Florida. Do not spray on a St. Augustine lawn.',
    cautionMessage: '',
    unknownGrassMessage: 'Check grass first: Three-Way is NOT for St. Augustine lawns in Florida.',
  }),
  // EPA 91234-309: Fusilade II's active ingredient, with no turf use beside the grasses Waves treats.
  Object.freeze({
    key: 'vendra_ii',
    shortName: 'Vendra II',
    pattern: '\\bvendra\\b',
    restrictOn: Object.freeze(['st_augustine', 'bermuda', 'zoysia', 'bahia']),
    cautionOn: Object.freeze([]),
    restrictedMessage: 'Vendra II (fluazifop): kills or injures St. Augustine, Bermuda, Zoysia, and Bahia. Keep it off lawns.',
    cautionMessage: '',
    unknownGrassMessage: 'Vendra II (fluazifop): kills or injures St. Augustine, Bermuda, Zoysia, and Bahia. Keep it off lawns.',
  }),
  // EPA 91234-75 pages 36-41: St. Augustine on sod farms only; bermuda and zoysia are injured.
  Object.freeze({
    key: 'torocity',
    shortName: 'Torocity',
    pattern: '\\btorocity\\b',
    restrictOn: Object.freeze(['st_augustine', 'bermuda', 'zoysia']),
    cautionOn: Object.freeze(['bahia']),
    restrictedMessage: 'Torocity: do not spray on Bermudagrass or Zoysiagrass (turf injury).',
    restrictedByGrass: Object.freeze({
      st_augustine: 'Torocity: labeled for St. Augustine on sod farms only. Do not spray on a St. Augustine lawn.',
    }),
    cautionMessage: 'Torocity: Bahiagrass is not on the label. Do not spray it on Bahia.',
    bermudaPatchMessage: 'Bermudagrass patches noted: keep Torocity off them (turf injury).',
    unknownGrassMessage: 'Check grass first: Torocity is NOT for St. Augustine, Bermudagrass, Zoysiagrass, or seashore paspalum lawns, and is spot spray only on a home lawn.',
  }),
]);

const BRIEF_LINES_BY_GRASS = Object.freeze({
  bahia: Object.freeze({
    heading: 'Bahia on file',
    lines: Object.freeze([
      'Do not spray Celsius WG, Blindside, Atrazine (Waves policy), MSM / Manor, Recognition, Fusilade II, Drive XLR8, Monument, Tribute Total, or Segment II on Bahiagrass. Certainty: never mix with Celsius on Bahia. SpeedZone Southern / EW: 50–85°F only (none if <40°F within 10 days).',
    ]),
  }),
  bermuda: Object.freeze({
    heading: 'Bermuda on file',
    lines: Object.freeze([
      'Do not spray Atrazine (Waves policy), Fusilade II, or Segment II on Bermudagrass (Recognition + Fusilade II tank mix kills Bermuda).',
      'Headway on Bermudagrass: max 3 fl oz (liquid) or 3 lb (Headway G) per 1,000 sq ft every 30 days (avoid >90°F on stressed turf). SpeedZone Southern / EW: 50–85°F only (none if <40°F within 10 days).',
    ]),
  }),
  zoysia: Object.freeze({
    heading: 'Zoysia on file',
    lines: Object.freeze([
      'Do not spray Atrazine (Waves policy) or Segment II on Zoysiagrass. SpeedZone Southern / EW: verify cultivar, 50–85°F only (none if <40°F within 10 days).',
      'Fusilade II / Recognition: can injure Zoysia if Fusilade II is used alone — follow Syngenta 2(ee) Recognition + Fusilade II rules only.',
    ]),
  }),
  st_augustine: Object.freeze({
    heading: 'St. Augustine on file',
    lines: Object.freeze([
      'Do not spray Drive XLR8, Monument, Tribute Total, or Segment II on St. Augustine.',
      'Do NOT spray SpeedZone Southern / EW on any St. Augustine lawn unless its variety is on file and the label allows it (Waves rule). Recognition / Fusilade II: never on ProVista, Captiva, or Seville.',
    ]),
  }),
  unknown: Object.freeze({
    heading: 'Grass type not confirmed on file',
    lines: Object.freeze([
      'Confirm grass species on site before spraying herbicides: Celsius WG / Blindside are NOT for Bahia; Atrazine is St. Augustine only (Waves policy); Drive XLR8 is NOT for St. Augustine, Bahia, or carpetgrass; Monument / Tribute Total are NOT for St. Augustine; Celsius kills carpetgrass.',
    ]),
  }),
});

function restrictedProductsForPatch(patchKey) {
  return PRODUCT_GRASS_RULES
    .filter((rule) => rule.restrictOn.includes(patchKey))
    .map((rule) => rule.shortName);
}

function extraMixedGrassLines(otherGrasses = []) {
  const list = Array.isArray(otherGrasses) ? otherGrasses : [];
  const lines = [];
  if (list.includes('carpetgrass')) {
    const names = restrictedProductsForPatch('carpetgrass').join(', ');
    lines.push(`Carpetgrass also noted on lawn: keep ${names} off carpetgrass patches (injures or kills carpetgrass).`);
  }
  if (list.includes('bahiagrass')) {
    const names = restrictedProductsForPatch('bahia').join(', ');
    lines.push(`Bahiagrass patches also noted: keep ${names} off Bahia.`);
  }
  if (list.includes('bermudagrass')) {
    lines.push('Bermudagrass patches also noted: keep Atrazine off Bermudagrass patches (Waves policy); Headway max on Bermuda patches is 3 fl oz (liquid) or 3 lb (Headway G) per 1,000 sq ft every 30 days.');
  }
  if (list.includes('zoysiagrass')) {
    const names = restrictedProductsForPatch('zoysia').join(', ');
    lines.push(`Zoysiagrass patches also noted: keep ${names} off Zoysiagrass patches; check Zoysia cautions for Dismiss and Fusilade II.`);
  }
  return lines;
}

function normalizedKnownGrass(grassType) {
  return KNOWN_GRASS_TYPES.has(grassType) ? grassType : null;
}

function grassBriefWarnings({ grassType = null, otherGrasses = [] } = {}) {
  const known = normalizedKnownGrass(grassType);
  const base = BRIEF_LINES_BY_GRASS[known || 'unknown'];
  const extra = extraMixedGrassLines(otherGrasses);
  return {
    grassType: known || (grassType || 'unknown'),
    grassLabel: grassTypeLabel(known) || 'Unknown',
    heading: base.heading,
    lines: [...base.lines, ...extra],
  };
}

function messageForGrass(rule, grass) {
  if (!grass) return '';
  if (rule.restrictOn.includes(grass)) {
    return rule.restrictedByGrass?.[grass] || rule.restrictedMessage || '';
  }
  if (rule.cautionOn.includes(grass)) return rule.cautionByGrass?.[grass] || rule.cautionMessage || '';
  return '';
}

function patchGrassesOf(known, otherGrasses) {
  const list = Array.isArray(otherGrasses) ? otherGrasses : [];
  const patches = [];
  if (list.includes('carpetgrass')) patches.push('carpetgrass');
  if (list.includes('bahiagrass') && known !== 'bahia') patches.push('bahia');
  if (list.includes('zoysiagrass') && known !== 'zoysia') patches.push('zoysia');
  return patches;
}

// A St. Augustine variety SpeedZone Southern may go on: its own note, with the label's temperatures.
function confirmedVarietyMessage(rule, known, cultivar) {
  if (rule.key !== 'speedzone_southern' || known !== 'st_augustine') return null;
  const { hold, note } = speedzoneOnStAugustine(cultivar);
  return hold ? null : [rule.cautionMessage, note].filter(Boolean).join(' ');
}

function resolveRuleForGrass(rule, { grassType = null, otherGrasses = [], cultivar = null } = {}) {
  const known = normalizedKnownGrass(grassType);
  const messages = [];
  const pushUnique = (msg) => { if (msg && !messages.includes(msg)) messages.push(msg); };
  pushUnique(known ? confirmedVarietyMessage(rule, known, cultivar) || messageForGrass(rule, known) : rule.unknownGrassMessage);
  for (const patch of patchGrassesOf(known, otherGrasses)) {
    pushUnique(messageForGrass(rule, patch).replace(ON_BAHIA_USE, ''));
  }
  if (rule.bermudaPatchMessage && Array.isArray(otherGrasses) && otherGrasses.includes('bermudagrass') && known !== 'bermuda') {
    pushUnique(rule.bermudaPatchMessage);
  }
  return messages.length
    ? { key: rule.key, pattern: rule.pattern, message: messages.join(' '), severity: 'warning' }
    : null;
}

function activeGrassProductRules({ grassType = null, otherGrasses = [], cultivar = null } = {}) {
  const rules = [];
  for (const rule of PRODUCT_GRASS_RULES) {
    const resolved = resolveRuleForGrass(rule, { grassType, otherGrasses, cultivar });
    if (resolved) rules.push(resolved);
  }
  const known = normalizedKnownGrass(grassType);
  return {
    grassType: known || (grassType || 'unknown'),
    grassLabel: grassTypeLabel(known) || 'Unknown',
    otherGrasses: Array.isArray(otherGrasses) ? [...otherGrasses] : [],
    rules,
  };
}

/** The rule a product breaks on the lawn's main grass ({ grassLabel, message }), or null: a caution, a patch of another grass and a lawn with no grass on file are not one. */
function productNotForGrass(productName, { grassType = null, cultivar = null } = {}) {
  const known = normalizedKnownGrass(grassType);
  const rule = known && PRODUCT_GRASS_RULES.find((entry) => entry.restrictOn.includes(known) && new RegExp(entry.pattern, 'i').test(String(productName || '')));
  if (!rule || confirmedVarietyMessage(rule, known, cultivar)) return null;
  return { grassLabel: grassTypeLabel(known), message: messageForGrass(rule, known) };
}

async function resolveProfileMatch(svc, scopeKey, knex) {
  const linkage = require('./estimate-property-linkage');
  const { sameResolvedProperty } = require('./service-report/visit-property-scope');
  const keyMatches = (row) => {
    const k = row ? linkage.normalizedStampedStreet(row.address_line1, row.address_line2, row.city, row.zip) : null;
    return Boolean(k && !linkage.scopeKeyLacksLocality(k) && sameResolvedProperty(scopeKey, k));
  };
  if (svc.property_id) {
    const prop = await knex('customer_properties')
      .where({ id: svc.property_id, customer_id: svc.customer_id })
      .first('id', 'address_line1', 'address_line2', 'city', 'zip');
    return { matched: keyMatches(prop), verifiedPropertyId: keyMatches(prop) ? svc.property_id : null };
  }
  const props = await knex('customer_properties')
    .where({ customer_id: svc.customer_id, active: true })
    .select('id', 'is_primary', 'address_line1', 'address_line2', 'city', 'zip');
  if (Array.isArray(props) && props.length > 0) {
    const hits = props.filter(keyMatches);
    return hits.length === 1
      ? { matched: true, verifiedPropertyId: hits[0].id || null }
      : { matched: false, verifiedPropertyId: null };
  }
  const customer = await knex('customers').where({ id: svc.customer_id }).first('address_line1', 'address_line2', 'city', 'zip');
  return { matched: keyMatches(customer), verifiedPropertyId: null };
}

// A lookup that failed throws: loadVisitGrassProfile answers it for its caller.
async function resolveVerifiedProfilePropertyId(svc, knex) {
  if (!svc?.service_address_line1 && !svc?.source_estimate_id) {
    return { matched: true, verifiedPropertyId: svc?.property_id || null };
  }
  if (typeof knex !== 'function') return { matched: false, verifiedPropertyId: null };
  const { resolveVisitPropertyScope } = require('./service-report/visit-property-scope');
  let failed = false;
  const scope = await resolveVisitPropertyScope(svc, knex, { onLookupFailure: () => { failed = true; } });
  if (failed) throw new Error('visit property not read');
  if (!scope?.hasEvidence) return { matched: true, verifiedPropertyId: svc?.property_id || null };
  if (!scope.key) return { matched: false, verifiedPropertyId: null };
  return resolveProfileMatch(svc, scope.key, knex);
}

function normalizeProfileObject(found) {
  return found && !Array.isArray(found) && typeof found === 'object' ? found : null;
}

function extraLegacyPatchGrasses(legacyText, grassKey) {
  const text = String(legacyText || '');
  if (!text) return [];
  const extras = [];
  if (grassKey !== 'bermuda' && /\b(bermuda(?:\s*grass)?|celebration|tifway|tifgrand|latitude\s*36)\b/i.test(text)) extras.push('bermudagrass');
  if (grassKey !== 'zoysia' && /\b(zoysia(?:\s*grass)?|empire|zeon|geo|jamur|palisades)\b/i.test(text)) extras.push('zoysiagrass');
  if (/carpet\s*grass/i.test(text)) extras.push('carpetgrass');
  if (grassKey !== 'bahia' && /\b(bahia(?:\s*grass)?|argentine|pensacola)\b/i.test(text)) extras.push('bahiagrass');
  return extras;
}

function mergeOtherGrasses(baseList, extras) {
  const merged = [...baseList];
  for (const item of extras) {
    if (!merged.includes(item)) merged.push(item);
  }
  return merged;
}

const cultivarOf = (profile) => (profile?.cultivar ? { cultivar: profile.cultivar } : {});

function buildResolvedProfile(profile, legacyText) {
  const baseOther = normalizeOtherGrasses(profile?.other_grasses);
  const profileGrass = normalizeGrassType(profile?.grass_type) || normalizeGrassType(profile?.track_key);
  const grassKey = profileGrass || normalizeGrassType(legacyText) || null;
  const legacySource = profile?.grass_type || profile?.track_key ? null : legacyText;
  const legacyExtras = extraLegacyPatchGrasses(legacySource, grassKey);
  const withLegacyExtras = mergeOtherGrasses(baseOther, legacyExtras);
  if (!recordedGrassNamesBahia(profile, legacySource) || grassKey === 'bahia') {
    return { grassType: grassKey, otherGrasses: withLegacyExtras, ...cultivarOf(profile) };
  }
  return {
    grassType: grassKey || 'bahia',
    otherGrasses: grassKey ? mergeOtherGrasses(withLegacyExtras, ['bahiagrass']) : withLegacyExtras,
  };
}

async function loadSecondaryPropertyGrass(customerId, verifiedPropertyId, knex) {
  if (!customerId || !verifiedPropertyId || typeof knex !== 'function') return { grassType: null, otherGrasses: [] };
  const row = await knex('customer_properties').where({ id: verifiedPropertyId, customer_id: customerId }).first('lawn_type');
  return row?.lawn_type ? buildResolvedProfile(null, row.lawn_type) : { grassType: null, otherGrasses: [] };
}

// The older lawn text of the customer's own home: the property's own, then the customer's.
async function homeLawnText(customerId, propertyId, knex) {
  const home = propertyId ? await knex('customer_properties').where({ id: propertyId, customer_id: customerId }).first('lawn_type') : null;
  return home?.lawn_type || (await knex('customers').where({ id: customerId }).first('lawn_type'))?.lawn_type || null;
}

async function readVisitGrassProfile(svc, knex, strict) {
  const { matched, verifiedPropertyId } = await resolveVerifiedProfilePropertyId(svc, knex);
  if (!matched) return { grassType: null, otherGrasses: [] };
  if (!(await profileAppliesToProperty(knex, svc.customer_id, verifiedPropertyId, strict))) {
    return await loadSecondaryPropertyGrass(svc.customer_id, verifiedPropertyId, knex);
  }
  const found = await require('./customer-pricing-ai').loadTurfProfile(knex, svc.customer_id, { strict: true });
  const profile = normalizeProfileObject(found);
  const hasProfileGrass = Boolean(normalizeGrassType(profile?.grass_type) || normalizeGrassType(profile?.track_key));
  return buildResolvedProfile(profile, hasProfileGrass || typeof knex !== 'function' ? null : await homeLawnText(svc.customer_id, verifiedPropertyId, knex));
}

// `strict`: a read that failed throws, so it is not taken for a lawn with no grass on file.
async function loadVisitGrassProfile(svc, knex, { strict = false } = {}) {
  if (!svc?.customer_id || !knex) return { grassType: null, otherGrasses: [] };
  try {
    return await readVisitGrassProfile(svc, knex, strict);
  } catch (err) {
    if (strict) throw err;
    noteMiss();
    logger.warn?.(`[lawn-product-grass-warnings] profile load skipped for visit ${svc?.id}: ${err.message}`);
    return { grassType: null, otherGrasses: [] };
  }
}

async function grassBriefWarningsForVisit(svc, knex) {
  try {
    if (!svc || !isLawnTreatmentServiceType(svc.service_type)) return null;
    const profile = await loadVisitGrassProfile(svc, knex);
    return grassBriefWarnings(profile);
  } catch (err) {
    noteMiss();
    logger.warn?.(`[lawn-product-grass-warnings] brief warnings skipped for visit ${svc?.id}: ${err.message}`);
    return null;
  }
}

async function buildGrassProductWarningContext(svc, knex) {
  try {
    if (!svc) return null;
    const profile = await loadVisitGrassProfile(svc, knex);
    return activeGrassProductRules(profile);
  } catch (err) {
    logger.warn?.(`[lawn-product-grass-warnings] sheet warnings skipped for visit ${svc?.id}: ${err.message}`);
    return null;
  }
}

module.exports = {
  PRODUCT_GRASS_RULES,
  grassBriefWarnings,
  activeGrassProductRules,
  productNotForGrass,
  loadVisitGrassProfile,
  grassBriefWarningsForVisit,
  buildGrassProductWarningContext,
};
