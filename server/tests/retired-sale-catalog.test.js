/**
 * server/services/pricing-engine/retired-sale-catalog.js — the shared
 * chokepoint introduced in PR #4786 codex round 2 ("one more surface still
 * sells Light — fix it at the chokepoint"). Direct unit coverage for the
 * two predicates every new-sale boundary reads, including a regression
 * for a bug caught while wiring property-lookup-v2.js and public-quote.js
 * onto this module: `String(nonStringValue)` coercion (e.g. a single-
 * element array) must never accidentally satisfy a tier check.
 */
const {
  RETIRED_SALE_SERVICE_KEYS,
  retiredSaleServiceKeys,
  isRetiredTreeShrubTier,
  isSellableTreeShrubTier,
  isOfficeOnlyTreeShrubTier,
  isStaffTreeShrubTier,
  retiredSaleKeyForLabel,
} = require('../services/pricing-engine/retired-sale-catalog');
const constants = require('../services/pricing-engine/constants');

// Taken off the list by the owner, 2026-12-27 and 2026-12-28.
const REMOVED = [
  'lawn_care_one_time', 'area_addon_lawn_insect_spot', 'area_addon_lawn_insect_preventive',
  'area_addon_hardscape_weed', 'area_addon_fire_ant_yard', 'fire_ant', 'tick_control',
  'honey_bee_removal', 'termite_monitoring', 'vehicle_roach_addon', 'new_customer_inspection',
  'pest_inspection', 'pest_initial_cleanout', 'rodent_general_one_time', 'area_addon_web_sweep',
  'trap_only_retainer_standard', 'trap_only_retainer_plus', 'trap_only_retainer_monthly',
  'rodent_monitoring', 'rodent_exclusion', 'rodent_wire_mesh', 'rodent_bird_box', 'rodent_trapping_exclusion', 'rodent_trapping_sanitation', 'rodent_trapping_exclusion_sanitation', 'rodent_sanitation_light', 'rodent_sanitation_heavy', 'wildlife_trapping',
  'termite_pretreatment', 'termite_liquid',
];

describe('RETIRED_SALE_SERVICE_KEYS', () => {
  test('contains tree_shrub_quarterly, tree_shrub_6week, lawn_care_quarterly, german_roach_initial, and lawn_care_recurring', () => {
    expect([...RETIRED_SALE_SERVICE_KEYS]).toEqual([
      'tree_shrub_quarterly',
      'tree_shrub_6week',
      'lawn_care_quarterly',
      'german_roach_initial',
      'german_roach',
      'top_dressing',
      'dethatching',
      ...REMOVED,
      'lawn_care_recurring',
      'area_addon_bed_pre_emergent',
      'bed_weed_control',
    ]);
  });

  test('bed weed control is off sale until its switch is on', () => {
    process.env.GATE_BED_WEEDS = 'true';
    try {
      expect(retiredSaleServiceKeys().has('area_addon_bed_pre_emergent')).toBe(false);
      expect(retiredSaleKeyForLabel('One-Time Bed Weed Control')).toBeNull();
    } finally { delete process.env.GATE_BED_WEEDS; }
    expect(retiredSaleServiceKeys().has('area_addon_bed_pre_emergent')).toBe(true);
    for (const name of ['One-Time Bed Weed Control Service', 'Bed Pre-Emergent Weed Control']) expect(retiredSaleKeyForLabel(name)).toBe('area_addon_bed_pre_emergent');
  });

  test('honors LAWN_TIERS.standard.hidden reactivation for lawn_care_recurring while keeping 4x and german_roach_initial retired', () => {
    const prev = constants.LAWN_TIERS.standard.hidden;
    try {
      constants.LAWN_TIERS.standard.hidden = false;
      const keys = retiredSaleServiceKeys();
      expect(keys.has('lawn_care_recurring')).toBe(false);
      expect(keys.has('lawn_care_quarterly')).toBe(true);
      expect(keys.has('german_roach_initial')).toBe(true);
      expect(keys.has('tree_shrub_quarterly')).toBe(true);
      const { retiredSaleKeyForLabel: keyForLabel } = require('../services/pricing-engine/retired-sale-catalog');
      expect(keyForLabel('Bi-Monthly Lawn Care Service')).toBeNull();
      expect(keyForLabel('Quarterly Lawn Care Service')).toBe('lawn_care_quarterly');
      expect(keyForLabel('German Roach Initial Service (3-Visit)')).toBe('german_roach_initial');
    } finally {
      constants.LAWN_TIERS.standard.hidden = prev;
    }
  });

  test('does not contain FORMERLY_PUBLIC_KEYS members that are still fully sold (codex P1 round 2)', () => {
    for (const key of ['foam_drill', 'termite_spot_treatment', 'rodent_exclusion_only']) {
      expect(RETIRED_SALE_SERVICE_KEYS.has(key)).toBe(false);
    }
  });
});

describe('isRetiredTreeShrubTier', () => {
  test('light and enhanced (hidden) and premium (removed alias) are retired', () => {
    expect(isRetiredTreeShrubTier('light')).toBe(true);
    expect(isRetiredTreeShrubTier('LIGHT')).toBe(true);
    expect(isRetiredTreeShrubTier(' light ')).toBe(true);
    expect(isRetiredTreeShrubTier('premium')).toBe(true);
    expect(isRetiredTreeShrubTier('enhanced')).toBe(true);
  });

  test('the sold tier is not retired', () => {
    expect(isRetiredTreeShrubTier('standard')).toBe(false);
  });

  test('an unknown value is not "retired" (it was never a tier at all)', () => {
    expect(isRetiredTreeShrubTier('gold')).toBe(false);
    expect(isRetiredTreeShrubTier('')).toBe(false);
    expect(isRetiredTreeShrubTier(undefined)).toBe(false);
    expect(isRetiredTreeShrubTier(null)).toBe(false);
  });

  test('a non-string value is never retired via accidental String() coercion', () => {
    expect(isRetiredTreeShrubTier(['light'])).toBe(false);
    expect(isRetiredTreeShrubTier(['premium'])).toBe(false);
    expect(isRetiredTreeShrubTier(0)).toBe(false);
    expect(isRetiredTreeShrubTier(false)).toBe(false);
    expect(isRetiredTreeShrubTier({ toString: () => 'light' })).toBe(false);
  });
});

// The office sells 4 visits a year again under its own key (owner 2026-12-22).
describe('four_x is office only', () => {
  test('staff may quote it; it is neither sellable elsewhere nor retired', () => {
    expect(isStaffTreeShrubTier('four_x')).toBe(true);
    expect(isOfficeOnlyTreeShrubTier(' FOUR_X ')).toBe(true);
    expect(isSellableTreeShrubTier('four_x')).toBe(false);
    expect(isRetiredTreeShrubTier('four_x')).toBe(false);
  });

  test('no other key becomes quotable by staff', () => {
    expect(['standard', 'enhanced', 'light', 'premium', 'gold', '', undefined, ['four_x'], '__proto__'].filter(isStaffTreeShrubTier)).toEqual(['standard']);
    expect(['standard', 'enhanced', 'light', 'premium', ['four_x'], '__proto__'].filter(isOfficeOnlyTreeShrubTier)).toEqual([]);
  });
});

describe('isSellableTreeShrubTier', () => {
  test('only the sold tier is sellable', () => {
    expect(isSellableTreeShrubTier('standard')).toBe(true);
    expect(isSellableTreeShrubTier('enhanced')).toBe(false);
    expect(isSellableTreeShrubTier(' Standard ')).toBe(true);
    expect(isSellableTreeShrubTier('light')).toBe(false);
    expect(isSellableTreeShrubTier('premium')).toBe(false);
    expect(isSellableTreeShrubTier('gold')).toBe(false);
    expect(isSellableTreeShrubTier('')).toBe(false);
    expect(isSellableTreeShrubTier(undefined)).toBe(false);
  });

  // The exact regression caught in property-lookup-tree-shrub-inputs.test.js
  // when this boundary was switched onto the shared chokepoint: the OLD
  // per-file check was a real Set.has() (type-strict — an array is never
  // === the string 'standard'), and a naive String(tier) here would
  // coerce a single-element array to its bare element and wrongly pass.
  test('a non-string value (array, object, number, boolean) is never sellable via accidental String() coercion', () => {
    expect(isSellableTreeShrubTier(['standard'])).toBe(false);
    expect(isSellableTreeShrubTier(['enhanced'])).toBe(false);
    expect(isSellableTreeShrubTier(0)).toBe(false);
    expect(isSellableTreeShrubTier(false)).toBe(false);
    expect(isSellableTreeShrubTier({ toString: () => 'standard' })).toBe(false);
  });
});

describe('inherited object keys are never tiers (codex P0 r8)', () => {
  test.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])('%s is neither sellable nor retired', (tier) => {
    expect(isSellableTreeShrubTier(tier)).toBe(false);
    expect(isRetiredTreeShrubTier(tier)).toBe(false);
  });
});

describe('retiredSaleKeyForLabel — free-text labels', () => {
  const { retiredSaleKeyForLabel, labelMayNameRetiredSale } = require('../services/pricing-engine/retired-sale-catalog');

  test('the family reads in the singular and the plural (codex r28)', () => {
    for (const label of ['Quarterly Tree & Shrub', 'Quarterly Trees & Shrubs', 'Trees and Shrubs 4x', 'trees/shrubs every 3 months', 'T&S quarterly', 'Ornamentals (Light)']) {
      expect(retiredSaleKeyForLabel(label)).toBe('tree_shrub_quarterly');
      expect(labelMayNameRetiredSale(label)).toBe(true);
    }
  });

  test('a 9-visit shrub label is the retired 6-week row; lawn 9x is not (owner 2026-12-24)', () => {
    for (const label of ['Every 6 Weeks Tree & Shrub Care', 'Tree & Shrub (9 visits)', 'T&S 9x', 'Tree & Shrub Care (Enhanced)', 'Trees and Shrubs every 42 days']) {
      expect(retiredSaleKeyForLabel(label)).toBe('tree_shrub_6week');
      expect(labelMayNameRetiredSale(label)).toBe(true);
    }
    expect(retiredSaleKeyForLabel('Lawn Care (9 visits)')).toBeNull();
  });

  test('a current-cadence label or another family is not the retired row', () => {
    for (const label of [
      'Bi-Monthly Trees & Shrubs',
      'Tree & Shrub Care (6x)',
      'Quarterly Pest Control',
      'Trees & Shrubs',
      'Enhanced Lawn Care (9x)',
      'Every 6 Weeks Lawn Care',
      'Premium Lawn Care (12x)',
      'One-Time Lawn Treatment',
      'Cockroach Treatment Service',
      'Vehicle German Roach Treatment (2 Visits)',
      'German Cockroach Treatment',
      'Initial German Roach Knockdown',
    ]) {
      expect(retiredSaleKeyForLabel(label)).toBeNull();
    }
    expect(retiredSaleKeyForLabel('German Roach Initial Service (3-Visit)')).toBe('german_roach_initial');
    expect(labelMayNameRetiredSale('German Roach Initial Service (3-Visit)')).toBe(true);
    // Sold as Cockroach Treatment since 2026-12-27.
    for (const label of ['German Roach Cleanout Service', 'German cockroach clean-out']) expect(retiredSaleKeyForLabel(label)).toBe('german_roach');
  });

  test('retired 4x and 6x lawn labels resolve cleanly to lawn_care_quarterly and lawn_care_recurring', () => {
    for (const label of ['Quarterly Lawn Care Service', '4x Lawn Care', 'Lawn Care every 90 days']) {
      expect(retiredSaleKeyForLabel(label)).toBe('lawn_care_quarterly');
      expect(labelMayNameRetiredSale(label)).toBe(true);
    }
    for (const label of ['Bi-Monthly Lawn Care Service', 'Lawn Care (6x)', 'Lawn Care every 60 days']) {
      expect(retiredSaleKeyForLabel(label)).toBe('lawn_care_recurring');
      expect(labelMayNameRetiredSale(label)).toBe(true);
    }
  });
});

test('"9 apps" is the retired 9-visit shrub plan, and lawn at 9 is not', () => {
  const { retiredSaleKeyForLabel } = require('../services/pricing-engine/retired-sale-catalog');
  expect(retiredSaleKeyForLabel('Tree & Shrub Care, 9 apps')).toBe('tree_shrub_6week');
  expect(retiredSaleKeyForLabel('Lawn Care, 9 apps')).toBeNull();
});

describe('client mirror of the label matcher (codex r30)', () => {
  test('client/src/constants/retiredSaleLabels.js carries the same regexes', () => {
    const fs = require('fs');
    const path = require('path');
    const read = (file) => fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8');
    const literal = (source, name) => source.match(new RegExp(`const ${name} = (/.*/i);`))?.[1];
    const server = read('server/services/pricing-engine/retired-sale-catalog.js');
    const client = read('client/src/constants/retiredSaleLabels.js');
    for (const name of [
      'TREE_SHRUB_LABEL_RE',
      'QUARTERLY_CADENCE_RE',
      'NINE_VISIT_CADENCE_RE',
      'LIGHT_TIER_RE',
      'LAWN_CARE_LABEL_RE',
      'BIMONTHLY_CADENCE_RE',
      'GERMAN_ROACH_INITIAL_LABEL_RE',
    ]) {
      expect(literal(server, name)).toBeTruthy();
      expect(literal(client, name)).toBe(literal(server, name));
    }
  });

  test('the client mirror lists the same retired catalog keys, and knows the removed ones by the same names', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '../../client/src/constants/retiredSaleLabels.js'), 'utf8');
    const client = new Function(`${source.replace(/^export /gm, '')}; return { RETIRED_SALE_SERVICE_KEYS, retiredSaleKeyForLabel };`)();
    // Bed weeds follow a server switch, and the server leaves them out of the lists the client reads.
    expect(new Set([...client.RETIRED_SALE_SERVICE_KEYS, 'area_addon_bed_pre_emergent', 'bed_weed_control'])).toEqual(RETIRED_SALE_SERVICE_KEYS);
    expect(['Fire Ant Treatment Service', 'Rodent Inspection Service'].map(client.retiredSaleKeyForLabel)).toEqual(['fire_ant', null]);
  });

  test('the catalog short name of a removed service gets its catalog row checked', () => {
    const { labelMayNameRetiredSale } = require('../services/pricing-engine/retired-sale-catalog');
    expect(['Pest Cleanout', 'fire ants', 'Rodent One-Time', 'Trap Plus', 'rodent_exclusion', 'Rodent Inspection', 'Rodent Trapping', 'Rodent Exclusion'].map(labelMayNameRetiredSale)).toEqual([true, true, true, true, true, false, false, false]);
  });

  test('a removed service is known by its whole name, never by a mention of it', () => {
    expect(['Fire Ant Treatment Service', 'pest inspection', 'Web Sweep Service', 'Plus Trap-Only Retainer Service'].map(retiredSaleKeyForLabel)).toEqual(['fire_ant', 'pest_inspection', 'area_addon_web_sweep', 'trap_only_retainer_plus']);
    expect(['Rodent Trapping + Exclusion Service', 'Rodent Trapping & Exclusion', 'Rodent Trapping and Sanitation Service', 'Rodent Trapping, Exclusion & Sanitation Service', 'Monthly Rodent Bait Station Service', 'Roof-Entry Cover / Bird Box Service'].map(retiredSaleKeyForLabel))
      .toEqual(['rodent_trapping_exclusion', 'rodent_trapping_exclusion', 'rodent_trapping_sanitation', 'rodent_trapping_exclusion_sanitation', 'rodent_monitoring', 'rodent_bird_box']);
    expect(['Rodent Exclusion & Trapping Service', 'rodent exclusion + trapping'].map(retiredSaleKeyForLabel)).toEqual(['rodent_exclusion', 'rodent_exclusion']);
    expect(['Rodent Exclusion Service', 'Rodent Bait Station Service', 'Quarterly Rodent Bait Station Service', 'Rodent Sanitation Service', 'Rodent Sanitation (Light)'].map(retiredSaleKeyForLabel)).toEqual([null, null, null, null, null]);
    expect(['Rodent Sanitation Service — Light', 'Rodent Sanitation Service — Heavy'].map(retiredSaleKeyForLabel)).toEqual(['rodent_sanitation_light', 'rodent_sanitation_heavy']);
    expect(['Rodent Inspection Service', 'One-Time Lawn Pest Control Service', 'Rodent Trapping Service', 'Waves Assessment', 'Pest inspection and fire ants in back'].map(retiredSaleKeyForLabel)).toEqual([null, null, null, null, null]);
  });
});
