/**
 * Tips from your tech — registry contract.
 *
 * The registry copy prints verbatim on the customer's service report, so
 * every entry is held to the same screen as any other customer string, plus
 * the rule that a canned tip is advice and never a claim about this visit.
 * The resolver is the trust boundary: ids in, frozen copy out, nothing else.
 */

const {
  TIPS,
  TIP_GROUPS,
  TIP_HOOKS,
  SERVICE_LINES,
  SEASONS,
  MAX_TIPS_PER_VISIT,
  MAX_CUSTOM_TIP_CHARS,
  seasonForDate,
  LAWN_FINDINGS,
  lawnFindingsFromAssessment,
  lawnFindingsFromRun,
  LAWN_LABEL_FINDINGS,
  registryLineFor,
  yardMatches,
  tipsForVisit,
  resolveTipIds,
  freezeTechTips,
  sentenceCount,
} = require('../services/service-report/tip-library');
const { customerCopyViolations } = require('../services/service-report/technician-report-copy');
const { ITEMS: WATCH_ITEMS } = require('../config/tree-shrub-watch-list');

// A canned tip must not read as an observation of this house — that is what
// the tech's [Found] note lines are for.
const VISIT_CLAIM_RE = /\b(?:I|we)\s+(?:saw|noticed|found|spotted|observed)\b|\btoday\s+I\b|\bon\s+today'?s\s+visit\b/i;

const GROUP_IDS = new Set(TIP_GROUPS.map((g) => g.id));
const ID_RE = /^[a-z][a-z0-9_]+$/;

describe('tip-library registry', () => {
  test('has a usable library', () => {
    expect(TIPS.length).toBeGreaterThanOrEqual(40);
    expect(new Set(TIPS.map((t) => t.id)).size).toBe(TIPS.length);
  });

  test.each(TIPS.map((tip) => [tip.id, tip]))('%s is well-formed', (id, tip) => {
    expect(id).toMatch(ID_RE);
    expect(GROUP_IDS.has(tip.group)).toBe(true);
    expect(SEASONS).toContain(tip.season);
    expect(tip.lines.length).toBeGreaterThan(0);
    for (const line of tip.lines) expect(SERVICE_LINES).toContain(line);
    expect(tip.label.trim().length).toBeGreaterThan(0);
    expect(tip.label.length).toBeLessThanOrEqual(48);
    // keywords: lowercase, unique, and not just the label again
    expect(tip.keywords.length).toBeGreaterThan(0);
    expect(new Set(tip.keywords).size).toBe(tip.keywords.length);
    for (const kw of tip.keywords) expect(kw).toBe(kw.toLowerCase().trim());
    expect(tip.keywords).not.toContain(tip.label.toLowerCase());
  });

  test.each(TIPS.map((tip) => [tip.id, tip.copy]))('%s copy passes the customer-copy screen', (id, copy) => {
    expect(copy.trim().length).toBeGreaterThan(40);
    expect(customerCopyViolations(copy)).toEqual([]);
  });

  test.each(TIPS.map((tip) => [tip.id, tip.copy]))('%s copy is advice, not a visit claim', (id, copy) => {
    expect(copy).not.toMatch(VISIT_CLAIM_RE);
  });

  test('the visit-claim lint actually rejects a claim', () => {
    expect('I noticed your bromeliads were full.').toMatch(VISIT_CLAIM_RE);
    expect('Today I found a trail at the slider.').toMatch(VISIT_CLAIM_RE);
    expect('If you have bromeliads, flush the cups weekly.').not.toMatch(VISIT_CLAIM_RE);
  });

  test('every service line has at least one tip that leads for it', () => {
    for (const line of SERVICE_LINES) {
      expect(TIPS.some((tip) => tip.lines.includes(line))).toBe(true);
    }
  });

  test('the registry is deep-frozen — a consumer cannot alter what later resolutions emit', () => {
    'use strict';
    const tip = TIPS.find((t) => t.id === 'lawn_irrigation_portal');
    expect(Object.isFrozen(tip)).toBe(true);
    expect(Object.isFrozen(tip.keywords)).toBe(true);
    expect(Object.isFrozen(tip.link)).toBe(true);
    expect(() => { tip.copy = 'unscreened'; }).toThrow(TypeError);
    expect(() => { tip.link.path = '/evil'; }).toThrow(TypeError);
    const served = tipsForVisit({ serviceLine: 'lawn', date: new Date('2026-08-15T16:00:00Z') }).groups.flatMap((g) => g.tips).find((t) => t.id === tip.id);
    expect(Object.isFrozen(served)).toBe(true);
    expect(resolveTipIds([tip.id])[0].copy).toBe(tip.copy);
  });

  test('a tip that links only links inside the portal', () => {
    for (const tip of TIPS.filter((t) => t.link)) {
      expect(tip.link.path).toMatch(/^\/portal(?:\?|$)/);
      expect(tip.link.label.trim().length).toBeGreaterThan(0);
    }
  });
});

// The owner-approved T&S seed (2026-10-03): every draft label is either its
// own entry or maps to an older id whose copy the owner has not changed.
const TS_SEED_LABELS = {
  'Black film on leaves comes from insects': 'ts_black_film',
  'Check leaf undersides': 'ts_leaf_undersides',
  'Dusty leaves in dry weeks': 'ts_dusty_leaves_dry',
  'Chewed new leaves': 'ts_chewed_new_leaves',
  'Yellow new leaves with green veins': 'ts_yellow_new_leaves',
  "Don't trim yellow palm fronds": 'ts_palm_dont_trim_yellow',
  "Never prune above 9 and 3 o'clock": 'ts_palm_nine_and_three',
  'Keep fertilizer off the trunk': 'ts_palm_fertilizer_canopy',
  // Same advice as the older tip: the existing id and copy stay (frozen reports).
  'Pull mulch back from trunks': 'ts_mulch_trunk',
  'Water beds in the early morning': 'ts_water_early_morning',
  'Wet beds invite root rot': 'ts_soggy_beds_root_rot',
  'New plantings need extra water the first summer': 'ts_new_plantings_water',
  'Wait to prune cold damage': 'ts_wait_prune_cold',
  'Weeds in fresh mulch': 'ts_fresh_mulch_weeds',
  'Blooming shrubs get gentler treatment': 'ts_blooms_gentler',
};

describe('tree & shrub seed (owner-approved 2026-10-03)', () => {
  test('each of the 15 approved labels is present, or mapped to its older id', () => {
    expect(Object.keys(TS_SEED_LABELS)).toHaveLength(15);
    for (const [label, id] of Object.entries(TS_SEED_LABELS)) {
      const tip = TIPS.find((t) => t.id === id);
      expect(tip).toBeDefined();
      expect(tip.group).toBe('tree_shrub');
      expect(tip.lines).toContain('tree_shrub');
      if (id !== 'ts_mulch_trunk') {
        expect(tip.label).toBe(label);
        expect(id.startsWith('ts_')).toBe(true);
      }
    }
  });

  test('the older ts_ ids and their copy are untouched', () => {
    expect(TIPS.find((t) => t.id === 'ts_mulch_trunk').copy).toMatch(/^Mulch piled against the trunk keeps the bark wet/);
    expect(TIPS.find((t) => t.id === 'ts_deep_water').copy).toMatch(/^Root rot from overwatering looks like drought/);
    expect(TIPS.find((t) => t.id === 'ts_ants_on_trunk').copy).toMatch(/^Ants running up and down a trunk/);
  });

  test('every watchKey is a real key on the seasonal watch list', () => {
    const withKeys = TIPS.filter((t) => t.watchKeys);
    expect(withKeys.length).toBeGreaterThan(10);
    for (const tip of withKeys) {
      expect(tip.lines).toContain('tree_shrub');
      expect(tip.watchKeys.length).toBeGreaterThan(0);
      expect(new Set(tip.watchKeys).size).toBe(tip.watchKeys.length);
      for (const key of tip.watchKeys) expect(Object.hasOwn(WATCH_ITEMS, key)).toBe(true);
    }
  });

  test('the tree & shrub picker payload carries watchKeys, and general tips carry none', () => {
    const served = tipsForVisit({ serviceLine: 'tree_shrub', date: '2026-08-15' }).groups.flatMap((g) => g.tips);
    const byId = Object.fromEntries(served.map((t) => [t.id, t]));
    expect(byId.ts_black_film.watchKeys).toEqual(['scale', 'sooty_mold']);
    expect(byId.ts_palm_dont_trim_yellow.watchKeys).toContain('palm_potassium_deficiency');
    expect(byId.ts_mulch_trunk.watchKeys).toBeUndefined();
    expect(byId.ts_blooms_gentler.watchKeys).toBeUndefined();
    expect(Object.isFrozen(byId.ts_black_film.watchKeys)).toBe(true);
  });

  test('the new tips do not change which lines they lead for', () => {
    const ts = TIPS.filter((t) => t.id.startsWith('ts_') && t.id !== 'ts_ants_on_trunk');
    for (const tip of ts) expect(tip.lines).toEqual(['tree_shrub']);
  });

  test('wet and dry seasons lead with their own seasonal tips inside the group', () => {
    const ids = (date) => tipsForVisit({ serviceLine: 'tree_shrub', date }).groups.find((g) => g.id === 'tree_shrub').tips.map((t) => t.id);
    const wet = ids('2026-08-15');
    const dry = ids('2027-02-15');
    expect(wet.indexOf('ts_water_early_morning')).toBeLessThan(wet.indexOf('ts_dusty_leaves_dry'));
    expect(dry.indexOf('ts_dusty_leaves_dry')).toBeLessThan(dry.indexOf('ts_water_early_morning'));
  });
});

describe('seasonForDate', () => {
  test('June through October is the wet season, in ET', () => {
    expect(seasonForDate(new Date('2026-06-01T04:00:00Z'))).toBe('wet');
    expect(seasonForDate(new Date('2026-10-31T23:00:00-04:00'))).toBe('wet');
    expect(seasonForDate(new Date('2026-11-01T00:30:00-04:00'))).toBe('dry');
    expect(seasonForDate(new Date('2026-02-14T12:00:00Z'))).toBe('dry');
  });

  test('the ET calendar day decides, not UTC', () => {
    // 2026-05-31 23:30 ET is still May in ET but already June 1 in UTC.
    expect(seasonForDate(new Date('2026-06-01T03:30:00Z'))).toBe('dry');
  });

  test('a YYYY-MM-DD calendar day is read as that day, never as UTC midnight', () => {
    expect(seasonForDate('2026-06-01')).toBe('wet');
    expect(seasonForDate('2026-11-01')).toBe('dry');
    expect(seasonForDate('2026-10-31')).toBe('wet');
  });
});

describe('freezeTechTips', () => {
  test('resolves ids and appends a clean custom line as the technician\'s own', () => {
    const { tips, dropped } = freezeTechTips({ ids: ['light_warm_bulbs'], custom: '  Keep the lanai door sweep tight — that is where the ants come in.  ' });
    expect(dropped).toEqual([]);
    expect(tips.map((t) => t.id)).toEqual(['light_warm_bulbs', 'custom']);
    expect(tips[1]).toEqual({ id: 'custom', copy: 'Keep the lanai door sweep tight — that is where the ants come in.', source: 'technician' });
  });

  test('a custom line the customer-copy screen rejects is dropped and reported', () => {
    const { tips, dropped } = freezeTechTips({ ids: [], custom: 'The ants are gone and your home is safe now.' });
    expect(tips).toEqual([]);
    expect(dropped).toHaveLength(1);
    expect(dropped[0].violations.length).toBeGreaterThan(0);
  });

  test('the cap counts the custom line; three library picks leave no room', () => {
    const { tips, dropped } = freezeTechTips({ ids: ['light_warm_bulbs', 'water_bromeliads', 'moisture_ac_drip'], custom: 'Flip the mats.' });
    expect(tips).toHaveLength(MAX_TIPS_PER_VISIT);
    expect(tips.map((t) => t.source)).toEqual(['library', 'library', 'library']);
    expect(dropped).toEqual([{ copy: 'Flip the mats.', violations: ['over_cap'] }]);
  });

  test('an over-long custom line is rejected as too_long, never truncated', () => {
    const long = `Flip the mats after rain. ${'Really. '.repeat(40)}`.trim();
    expect(long.length).toBeGreaterThan(MAX_CUSTOM_TIP_CHARS);
    const { tips, dropped } = freezeTechTips({ ids: [], custom: long });
    expect(tips).toEqual([]);
    expect(dropped).toEqual([{ copy: long, violations: ['too_long'] }]);
    const exact = 'x'.repeat(MAX_CUSTOM_TIP_CHARS - 26) + ' flip the mats after rain.';
    expect(exact.length).toBeLessThanOrEqual(MAX_CUSTOM_TIP_CHARS);
    expect(freezeTechTips({ ids: [], custom: exact }).tips[0].copy).toBe(exact);
  });

  test('a gate or access code in a custom line is rejected by the shared copy screen', () => {
    for (const line of ['Use 4417 to open the side gate.', 'Gate code is 4417.', 'The gate code 4417 gets you in.']) {
      const { tips, dropped } = freezeTechTips({ ids: [], custom: line });
      expect(tips).toEqual([]);
      expect(dropped[0].violations).toContain('access_code');
    }
  });

  test('a custom line is one sentence; several are rejected as multi_sentence', () => {
    expect(sentenceCount('Keep the lanai door sweep tight — that is where the ants come in.')).toBe(1);
    expect(sentenceCount('Set the A/C fan to Auto so the house settles near 50% humidity.')).toBe(1);
    expect(sentenceCount('Water 1.25 inches a week, early morning.')).toBe(1);
    expect(sentenceCount('Flip the mats. Empty the saucers. Trim the hedge!')).toBe(3);
    expect(sentenceCount('Do you have bromeliads? Flush them weekly.')).toBe(2);
    // capitalisation is not a sentence boundary signal
    expect(sentenceCount('Flip the mats. then empty the saucers.')).toBe(2);
    expect(sentenceCount('flip the mats! empty the saucers')).toBe(2);
    expect(freezeTechTips({ ids: [], custom: 'Flip the mats. then empty the saucers.' }).dropped[0].violations).toEqual(['multi_sentence']);
    const { tips, dropped } = freezeTechTips({ ids: [], custom: 'Flip the mats. Empty the saucers. Trim the hedge. Fix the drip.' });
    expect(tips).toEqual([]);
    expect(dropped).toEqual([{ copy: 'Flip the mats. Empty the saucers. Trim the hedge. Fix the drip.', violations: ['multi_sentence'] }]);
    expect(freezeTechTips({ ids: [], custom: 'Flip the mats after rain so they dry.' }).tips).toHaveLength(1);
  });

  test('an unknown id and a pick past the cap are reported, never silently dropped', () => {
    const { tips, dropped } = freezeTechTips({ ids: ['light_warm_bulbs', 'retired_tip', 'water_bromeliads', 'moisture_ac_drip', 'seal_door_sweeps'] });
    expect(tips.map((t) => t.id)).toEqual(['light_warm_bulbs', 'water_bromeliads', 'moisture_ac_drip']);
    expect(dropped).toEqual([
      { id: 'retired_tip', violations: ['unknown_tip'] },
      { id: 'seal_door_sweeps', violations: ['over_cap'] },
    ]);
    expect(freezeTechTips({ ids: ['light_warm_bulbs', 'light_warm_bulbs'] }).dropped).toEqual([]);
  });

  test('malformed input freezes nothing', () => {
    for (const bad of [undefined, null, 'x', 42, ['light_warm_bulbs'], { ids: 'light_warm_bulbs' }]) {
      expect(freezeTechTips(bad).tips).toEqual([]);
    }
    // a non-string custom value is ignored, never stringified into copy
    for (const custom of [{ text: 'x' }, ['Flip the mats.'], 42, true]) {
      expect(freezeTechTips({ ids: ['light_warm_bulbs'], custom })).toEqual({
        tips: [expect.objectContaining({ id: 'light_warm_bulbs', source: 'library' })],
        dropped: [],
      });
    }
  });
});

describe('registryLineFor', () => {
  test('exact registry lines pass through', () => {
    expect(registryLineFor('lawn')).toBe('lawn');
    expect(registryLineFor('Tree_Shrub')).toBe('tree_shrub');
  });

  test('service keys and display names go through the canonical detector; palm is the tree & shrub line', () => {
    expect(registryLineFor('wdo_inspection')).toBe('termite');
    expect(registryLineFor('WDO Inspection')).toBe('termite');
    expect(registryLineFor('Palm Injection')).toBe('tree_shrub');
    expect(registryLineFor('palm')).toBe('tree_shrub');
    expect(registryLineFor('Mosquito Treatment')).toBe('mosquito');
    expect(registryLineFor('Rodent Exclusion')).toBe('rodent');
    expect(registryLineFor('Quarterly Pest Control')).toBe('pest');
  });

  test('nothing recognisable falls back to pest', () => {
    expect(registryLineFor('bed_bug')).toBe('pest');
    expect(registryLineFor(undefined)).toBe('pest');
  });
});

// A visit with no yard facts known: a tip fits unless it needs a known yard fact or a different month.
const fitsBareVisit = (tip, month) => yardMatches(tip.yard, null) && (!tip.showMonths || tip.showMonths.includes(month));

describe('tipsForVisit', () => {
  test.each(SERVICE_LINES)('only offers tips relevant to %s, including search results', (serviceLine) => {
    const { line, groups } = tipsForVisit({ serviceLine, date: '2026-08-15' });
    const all = groups.flatMap((group) => group.tips);
    expect(line).toBe(serviceLine);
    // (no yard known: a tip that needs a known yard fact, or another month, stays out)
    expect(all.map((tip) => tip.id).sort()).toEqual(TIPS.filter((tip) => tip.lines.includes(serviceLine) && !tip.services && fitsBareVisit(tip, 8)).map((tip) => tip.id).sort());
    expect(groups.every((group) => group.tips.length > 0)).toBe(true);
  });

  test('dry season leads with lighting and exclusion for a pest visit', () => {
    const { season, groups } = tipsForVisit({ serviceLine: 'pest', date: new Date('2026-01-20T16:00:00Z') });
    expect(season).toBe('dry');
    expect(groups[0].id).toBe('lighting');
    expect(groups[1].id).toBe('sealing');
  });

  test('never hides an out-of-season tip; it sorts after in-season tips in its group', () => {
    const { groups } = tipsForVisit({ serviceLine: 'pest', date: new Date('2026-01-20T16:00:00Z') });
    const water = groups.find((g) => g.id === 'water');
    expect(water.tips.map((t) => t.id)).toContain('water_gutters');
    expect(water.tips.map((t) => t.id)).not.toContain('water_weekly_dump');
    const allTip = water.tips.findIndex((t) => t.season === 'all');
    const wetTip = water.tips.findIndex((t) => t.season === 'wet');
    expect(allTip).toBeLessThan(wetTip);
  });

  // The interesting ones (`hook`, owner 2026-12-24) first, then registry order.
  const GENERAL_PEST_LEAD = [
    'pest_most_bugs_help', 'ant_ghost_many_queens', 'ant_carpenter_no_wood', 'ant_paver_sand', 'spider_golden_web', 'palmetto_slow_growers', 'silverfish_shedding',
    'pal_dry_drains', 'gp_sprinkler_off_wall', 'gp_first_days', 'gp_garage_dusk', 'gp_pressure_wash_first', 'gp_garage_floor_edge',
  ];

  test('a visit whose service has its own tips leads with them; other visits never list them (owner-approved 2026-10-02)', () => {
    const bedBug = tipsForVisit({ serviceLine: 'pest', serviceKey: 'bed_bug_treatment', date: '2026-10-02' });
    expect(bedBug.groups[0]).toMatchObject({ id: 'for_service', label: 'For this service', primary: true });
    expect(bedBug.groups[0].tips.map((tip) => tip.id)).toEqual(['bb_credit_card', 'bb_empty_room', 'bb_dryer_heat', 'bb_stay_put', 'bb_no_foggers', 'bb_encasements', 'bb_travel', 'bb_clutter', 'bb_not_dirt', 'bb_skip_home_remedies']);
    expect(bedBug.groups.slice(1).flatMap((group) => group.tips).some((tip) => tip.services)).toBe(false);
    const quarterly = tipsForVisit({ serviceLine: 'pest', serviceKey: 'pest_general_quarterly', date: '2026-10-02' });
    expect(quarterly.groups[0].tips.map((tip) => tip.id)).toEqual(GENERAL_PEST_LEAD);
    // The one-time pest identity is one_time_pest_control in prod and
    // pest_initial_cleanout in migration-built databases (Codex #5582).
    for (const serviceKey of ['one_time_pest_control', 'pest_initial_cleanout']) {
      expect(tipsForVisit({ serviceLine: 'pest', serviceKey, date: '2026-10-02' }).groups[0].tips.map((tip) => tip.id)).toEqual(GENERAL_PEST_LEAD);
    }
    for (const serviceKey of [null, 'lawn_care', 'not_a_service']) {
      const visit = tipsForVisit({ serviceLine: 'pest', serviceKey, date: '2026-10-02' });
      expect(visit.groups.map((group) => group.id)).not.toContain('for_service');
      expect(visit.groups.flatMap((group) => group.tips).some((tip) => tip.services)).toBe(false);
    }
  });

  // The keys come from the visit facts registry's own form lines, so a
  // service added to the trapping or recurring pest form fails here until its
  // tips reach it (codex local r2, r3 on #5582).
  test('every visit on the trapping form, and the combined exclusion & trapping service, leads with the trapping tips', () => {
    const { VISIT_FACTS_CONTRACT } = require('../config/visit-facts-contract');
    const trapping = ['rt_doors_closed', 'rt_leave_traps', 'rt_no_store_bait', 'rt_note_noises'];
    for (const serviceKey of [...VISIT_FACTS_CONTRACT.rodent_trapping.catalogKeys, 'rodent_exclusion']) {
      const lead = tipsForVisit({ serviceLine: 'rodent', serviceKey, date: '2026-10-02' }).groups[0];
      expect(lead.id).toBe('for_service');
      expect(lead.tips.map((tip) => tip.id)).toEqual(expect.arrayContaining(trapping));
    }
    // The diagnostic rodent visits set no traps: no tip says they are out.
    for (const serviceKey of VISIT_FACTS_CONTRACT.rodent_inspection.catalogKeys) {
      const tips = tipsForVisit({ serviceLine: 'rodent', serviceKey, date: '2026-10-02' }).groups.flatMap((group) => group.tips);
      expect(tips.map((tip) => tip.id).filter((id) => trapping.includes(id))).toEqual([]);
    }
  });

  test('every recurring pest visit leads with the drains tip', () => {
    const { VISIT_FACTS_CONTRACT } = require('../config/visit-facts-contract');
    for (const serviceKey of VISIT_FACTS_CONTRACT.recurring_pest.catalogKeys) {
      expect(tipsForVisit({ serviceLine: 'pest', serviceKey, date: '2026-10-02' }).groups[0].tips.map((tip) => tip.id)).toContain('pal_dry_drains');
    }
  });

  test('the treated-soil tips go only where the soil along the foundation is the barrier (codex local r4 on #5582)', () => {
    const lead = (serviceKey) => tipsForVisit({ serviceLine: 'termite', serviceKey, date: '2026-10-02' }).groups[0].tips.map((tip) => tip.id);
    for (const serviceKey of ['termite_liquid', 'termite_trenching']) {
      expect(lead(serviceKey)).toEqual(expect.arrayContaining(['tl_before_digging', 'tl_water_off_soil', 'tl_new_slabs']));
    }
    for (const serviceKey of ['foam_drill', 'foam_recurring', 'termite_spot_treatment']) {
      expect(lead(serviceKey)).toContain('tl_new_slabs');
      expect(lead(serviceKey)).not.toContain('tl_before_digging');
      expect(lead(serviceKey)).not.toContain('tl_water_off_soil');
    }
  });

  test('a tip that names work goes only to services that do it (GitHub Codex on #5582)', () => {
    const lead = (serviceLine, serviceKey) => (tipsForVisit({ serviceLine, serviceKey, date: '2026-10-02' }).groups.find((group) => group.id === 'for_service')?.tips || []).map((tip) => tip.id);
    // flea_tick is the flea-only Flea Control Service: no tick advice.
    expect(lead('pest', 'flea_tick').filter((id) => id.startsWith('tick_'))).toEqual([]);
    expect(lead('pest', 'tick_control')).toEqual(expect.arrayContaining(['tick_mow_edges', 'tick_wood_line', 'tick_check']));
    // Detection-only monitoring places no bait.
    expect(lead('termite', 'termite_monitoring')).not.toContain('tb_no_spray_stations');
    expect(lead('termite', 'termite_bait')).toContain('tb_no_spray_stations');
    // Native-roach packages get no German-roach advice.
    for (const serviceKey of ['cockroach_control', 'pest_initial_roach']) {
      expect(lead('pest', serviceKey).filter((id) => id.startsWith('gr_'))).toEqual([]);
    }
    expect(lead('pest', 'german_roach').filter((id) => id.startsWith('gr_'))).toHaveLength(5);
    // A mesh or bird-box job seals one opening, not the house.
    for (const serviceKey of ['rodent_wire_mesh', 'rodent_bird_box']) expect(lead('rodent', serviceKey)).not.toContain('rx_garage_door');
    expect(lead('rodent', 'rodent_exclusion')).toContain('rx_garage_door');
    // The flea tip claims only the house, which every flea visit treats.
    expect(TIPS.find((tip) => tip.id === 'flea_pet_prevention').copy).toMatch(/^Treating the house handles/);
  });

  test('a service tip sorts in-season first in its lead group', () => {
    const dry = tipsForVisit({ serviceLine: 'pest', serviceKey: 'bee_wasp_removal', date: '2026-01-20' });
    expect(dry.groups[0].tips.map((tip) => tip.id)).toEqual(['bw_resting_swarm', 'bw_cicada_killer', 'bw_dont_seal_active', 'bw_call_early', 'bw_cover_sweets']);
  });

  test('every service tip names catalog-shaped service keys', () => {
    const withServices = TIPS.filter((tip) => tip.services);
    expect(withServices).toHaveLength(115);
    for (const tip of withServices) {
      expect(tip.services.length).toBeGreaterThan(0);
      expect(new Set(tip.services).size).toBe(tip.services.length);
      for (const key of tip.services) expect(key).toMatch(/^[a-z][a-z0-9_]+$/);
    }
  });

  test('a lawn visit leads with the lawn group', () => {
    const { groups } = tipsForVisit({ serviceLine: 'lawn', date: new Date('2026-08-15T16:00:00Z') });
    expect(groups.filter((g) => g.primary).map((g) => g.id)).toContain('lawn');
    expect(groups.find((g) => g.id === 'lawn').tips.map((t) => t.id)).toContain('lawn_irrigation_portal');
  });
});

describe('resolveTipIds', () => {
  test('resolves known ids to frozen copy and drops everything else', () => {
    const resolved = resolveTipIds(['light_warm_bulbs', 'not_a_tip', '', null, 'water_bromeliads']);
    expect(resolved.map((t) => t.id)).toEqual(['light_warm_bulbs', 'water_bromeliads']);
    for (const entry of resolved) {
      expect(entry.source).toBe('library');
      const tip = TIPS.find((t) => t.id === entry.id);
      expect(entry.copy).toBe(tip.sourcedCopy || tip.copy);
    }
  });

  test('an aftercare tip freezes its flag; an advice tip carries none (owner 2026-10-09)', () => {
    const [after, advice] = resolveTipIds(['plug_stay_off', 'light_warm_bulbs']);
    expect(after.aftercare).toBe(true);
    expect(advice).not.toHaveProperty('aftercare');
    expect(TIPS.filter((tip) => tip.aftercare).length).toBeGreaterThanOrEqual(10);
    for (const tip of TIPS) if ('aftercare' in tip) expect(tip.aftercare).toBe(true);
  });

  test('never carries client-supplied copy', () => {
    const resolved = resolveTipIds([{ id: 'light_warm_bulbs', copy: 'unreviewed text' }]);
    expect(resolved).toEqual([]);
  });

  test('collapses duplicates and caps at the per-visit maximum', () => {
    const ids = ['light_warm_bulbs', 'light_warm_bulbs', 'water_bromeliads', 'moisture_ac_drip', 'seal_door_sweeps'];
    const resolved = resolveTipIds(ids);
    expect(resolved.length).toBe(MAX_TIPS_PER_VISIT);
    expect(resolved.map((t) => t.id)).toEqual(['light_warm_bulbs', 'water_bromeliads', 'moisture_ac_drip']);
  });

  test('carries the portal link for a linking tip and nothing for the rest', () => {
    const [linked, plain] = resolveTipIds(['lawn_irrigation_portal', 'lawn_sharp_blade']);
    expect(linked.link).toEqual({ label: 'My Property', path: '/portal?tab=property' });
    expect(plain.link).toBeUndefined();
  });

  test('the link is a snapshot — editing a resolved payload never edits the registry', () => {
    const [first] = resolveTipIds(['lawn_irrigation_portal']);
    first.link.path = '/evil';
    expect(resolveTipIds(['lawn_irrigation_portal'])[0].link.path).toBe('/portal?tab=property');
    expect(TIPS.find((t) => t.id === 'lawn_irrigation_portal').link.path).toBe('/portal?tab=property');
  });

  test('tolerates non-array input', () => {
    expect(resolveTipIds(undefined)).toEqual([]);
    expect(resolveTipIds('light_warm_bulbs')).toEqual([]);
  });
});

// Lawn library (owner 2026-09-29, scope round 3c): ~20 advice tips keyed to the
// seasonal watch list. The metadata only reorders the picker.
describe('lawn tip library', () => {
  const LAWN = TIPS.filter((t) => t.group === 'lawn');
  const ids = (opts) => tipsForVisit({ serviceLine: 'lawn', ...opts }).groups.find((g) => g.id === 'lawn').tips.map((t) => t.id);

  test('has about twenty lawn tips and every finding and month key is a real one', () => {
    expect(LAWN.length).toBeGreaterThanOrEqual(20);
    const families = new Set(Object.values(LAWN_FINDINGS));
    for (const tip of LAWN) {
      for (const key of tip.findings || []) expect(Object.keys(LAWN_FINDINGS)).toContain(key);
      for (const month of tip.months || []) expect(Number.isInteger(month) && month >= 1 && month <= 12).toBe(true);
    }
    expect(families.size).toBeGreaterThan(0);
  });

  // Owner rulings: no sod install, no aeration upsell, no product result
  // timelines, no watering or mowing-height numbers beyond the seed's two
  // (a third; half an inch), and the business is Waves Pest Control.
  // (The portal tip is the pre-existing, separately approved one: "about two minutes" is the form, not a result.)
  // These are the lawn PROGRAM's tips. A tip written for a one-off job
  // (`services`: plugging, pest knockdown; owner
  // approved the wording 2026-10-09) is that job's aftercare: it names the
  // job and how long the lawn takes to recover from it.
  // lawn_tall_deep_roots: the owner approved its UF/IFAS mowing height
  // (3.5 to 4 inches, St. Augustine yards only) by name on 2026-12-24.
  const OWN_RULING = ['lawn_irrigation_portal', 'lawn_tall_deep_roots'];
  test.each(LAWN.filter((t) => !OWN_RULING.includes(t.id) && !t.services).map((t) => [t.id, t.copy]))('%s keeps to the lawn copy rulings', (id, copy) => {
    expect(copy).not.toMatch(/\b(?:sod(?!\s+webworm)|aerat\w*|dethatch\w*|track [A-D]|Lawn Care)\b/i);
    expect(copy).not.toMatch(/\b\d+(?:\.\d+)?\s*(?:-|to)?\s*\d*\s*(?:days?|weeks?|months?|hours?|minutes?|inch(?:es)?|in\b|")/i);
    expect(copy).not.toMatch(/\b(?:two|three|four|five|six|seven|ten|fourteen|twenty)\s+(?:days?|weeks?|months?|hours?|minutes?)\b/i);
  });

  test('without findings or a seed month the lawn order is the registry order, in-season first', () => {
    const wet = ids({ date: '2026-08-15' });
    expect(wet.indexOf('lawn_water_morning')).toBeLessThan(wet.indexOf('lawn_bag_clippings'));
    const dry = ids({ date: '2026-01-15' });
    expect(dry.indexOf('lawn_irrigation_portal')).toBeLessThan(dry.indexOf('lawn_water_morning'));
  });

  test('the month lifts its tips: October leads with the watch-list tips, February with the spring tip', () => {
    const oct = ids({ date: '2026-10-05' });
    expect(oct.slice(0, 3).every((id) => LAWN.find((t) => t.id === id).months?.includes(10))).toBe(true);
    expect(oct.indexOf('lawn_cooler_nights')).toBeLessThan(oct.indexOf('lawn_early_spring_low_mow'));
    expect(ids({ date: '2026-02-10' })[0]).toBe('lawn_early_spring_low_mow');
  });

  test('a confirmed finding lifts its tips above the month and the season', () => {
    const disease = ids({ date: '2026-10-05', findings: ['disease'] });
    expect(disease.slice(0, 5)).toEqual(expect.arrayContaining(['lawn_bag_clippings', 'lawn_skip_extra_nitrogen', 'lawn_water_morning']));
    const thatch = ids({ date: '2026-08-15', findings: ['thatch'] });
    expect(thatch[0]).toBe('lawn_thatch_half_inch');
    // a named finding lifts only its own tips
    const webworm = ids({ date: '2026-08-15', findings: ['sod_webworm'] });
    expect(webworm[0]).toBe('lawn_moths_at_dusk');
    expect(webworm.indexOf('lawn_digging_animals')).toBeGreaterThan(webworm.indexOf('lawn_moths_at_dusk'));
  });

  test('ranking never hides or adds a tip, and unknown findings change nothing', () => {
    const base = ids({ date: '2026-10-05' });
    expect([...ids({ date: '2026-10-05', findings: ['disease', 'weeds'] })].sort()).toEqual([...base].sort());
    expect(ids({ date: '2026-10-05', findings: ['not_a_finding', 7, null] })).toEqual(base);
    expect(ids({ date: '2026-10-05', findings: 'disease' })).toEqual(base);
  });

  test('other lines keep their order when findings are passed', () => {
    const order = (opts) => tipsForVisit({ serviceLine: 'pest', date: '2026-01-20', ...opts }).groups.flatMap((g) => g.tips.map((t) => t.id));
    expect(order({ findings: ['disease'] })).toEqual(order({}));
  });

  describe('lawnFindingsFromAssessment', () => {
    test('reads only a tech-confirmed assessment', () => {
      expect(lawnFindingsFromAssessment(null)).toEqual([]);
      expect(lawnFindingsFromAssessment({ confirmed_by_tech: false, fungus_control: 20, thatch_level: 20 })).toEqual([]);
    });

    test('low confirmed scores and tech stress flags become coarse finding keys', () => {
      expect(lawnFindingsFromAssessment({
        confirmed_by_tech: true, fungus_control: 75, thatch_level: 60, weed_suppression: 90,
        stress_flags: { shade_stress: true, drought_stress: false, recent_scalp: true },
      }).sort()).toEqual(['disease', 'scalping', 'shade', 'thatch', 'weeds']);
      expect(lawnFindingsFromAssessment({
        confirmed_by_tech: true, fungus_control: 95, thatch_level: 85, weed_suppression: 98,
        stress_flags: JSON.stringify({ disease_suspicion: true, drought_stress: true }),
      }).sort()).toEqual(['disease', 'drought']);
    });

    test('a blank score or unreadable flags add nothing', () => {
      expect(lawnFindingsFromAssessment({ confirmed_by_tech: true, fungus_control: null, thatch_level: '', weed_suppression: undefined, stress_flags: '{not json' })).toEqual([]);
    });
  });

  describe('lawnFindingsFromRun', () => {
    const known = new Set([...Object.keys(LAWN_FINDINGS), ...Object.values(LAWN_FINDINGS)]);

    test('every label in the table is a customer label the visit pipeline can store, and maps to real finding keys', () => {
      const { CONDITION_LABEL_VALUES } = require('../services/lawn-diagnostic-report');
      for (const [label, keys] of Object.entries(LAWN_LABEL_FINDINGS)) {
        expect(CONDITION_LABEL_VALUES).toContain(label);
        for (const key of keys) expect(known.has(key)).toBe(true);
      }
    });

    test('kept findings and non-negated technician details map; rejected, unknown and clean ones do not', () => {
      const run = {
        reviewed_findings: [
          { label: 'chinch bug activity', keep: true },
          { label: 'grub activity', keep: false },
          { label: 'overwatering signal', keep: true },
          { label: 'caterpillar activity' },
        ],
        added_details: [
          { label: 'gray leaf spot', negated: false },
          { label: 'weed pressure', negated: true },
          { label: 'no major visible stress', negated: true },
        ],
      };
      expect(lawnFindingsFromRun(run).sort()).toEqual(['armyworm', 'chinch_bugs', 'gray_leaf_spot', 'sod_webworm']);
    });

    test('a missing, unreviewed or unreadable run gives nothing', () => {
      for (const run of [null, undefined, {}, { reviewed_findings: null, added_details: null }, { reviewed_findings: '{bad' }, { reviewed_findings: [null, 3, {}] }]) {
        expect(lawnFindingsFromRun(run)).toEqual([]);
      }
      expect(lawnFindingsFromRun({ reviewed_findings: [{ label: 'constructor', keep: true }, { label: '__proto__' }] })).toEqual([]);
    });
  });
});

describe('open search and pest tags (owner 2026-10-09)', () => {
  const { TIP_PESTS } = require('../services/service-report/tip-library');

  test('more holds every tip the list leaves out, and nothing twice', () => {
    for (const [serviceLine, serviceKey] of [['pest', 'pest_general_quarterly'], ['pest', 'german_roach'], ['lawn', null], ['termite', 'termite_bait']]) {
      const visit = tipsForVisit({ serviceLine, serviceKey, date: '2026-10-09' });
      const listed = visit.groups.flatMap((group) => group.tips).map((tip) => tip.id);
      const more = visit.more.map((tip) => tip.id);
      const offered = TIPS.filter((tip) => fitsBareVisit(tip, 10));
      expect([...listed, ...more].sort()).toEqual(offered.map((tip) => tip.id).sort());
      expect(new Set([...listed, ...more]).size).toBe(offered.length);
    }
  });

  test('a recurring pest visit can reach roach and flea advice, but never lists it unasked', () => {
    const visit = tipsForVisit({ serviceLine: 'pest', serviceKey: 'pest_general_quarterly', date: '2026-10-09' });
    const listed = visit.groups.flatMap((group) => group.tips).map((tip) => tip.id);
    const more = visit.more.map((tip) => tip.id);
    for (const id of ['gr_hitchhikers', 'flea_shady_spots', 'fa_leave_mounds']) {
      expect(listed).not.toContain(id);
      expect(more).toContain(id);
    }
  });

  test('every pest tag is a pest chip, with no repeats', () => {
    const tagged = TIPS.filter((tip) => tip.pests);
    expect(tagged.length).toBeGreaterThan(0);
    for (const tip of tagged) {
      expect(tip.pests.length).toBeGreaterThan(0);
      expect(new Set(tip.pests).size).toBe(tip.pests.length);
      for (const pest of tip.pests) expect(TIP_PESTS).toContain(pest);
    }
    for (const pest of TIP_PESTS) expect(tagged.some((tip) => tip.pests.includes(pest))).toBe(true);
  });

  test('a general tip that names the treatment says so, and is never pest-tagged', () => {
    const NAMES_WORK = /\b(treated|the treatment|I treat|where I worked|what I put down)\b/i;
    for (const tip of TIPS.filter((t) => !t.services)) {
      expect([tip.id, tip.namesWork === true]).toEqual([tip.id, NAMES_WORK.test(tip.copy)]);
      if (tip.namesWork) expect(tip.pests).toBeUndefined();
    }
    expect(TIPS.filter((t) => t.namesWork).map((t) => t.id).sort()).toEqual(['ant_wipe_trail', 'ext_shrub_clearance', 'lawn_mow_after_weed_treatment', 'lawn_treated_weeds_leave', 'seal_screen_tears']);
  });

  test('the inspection tips lead both rodent inspection identities', () => {
    for (const serviceKey of ['rodent_inspection', 'rodent_general_one_time']) {
      expect(tipsForVisit({ serviceLine: 'rodent', serviceKey, date: '2026-10-09' }).groups[0].tips.map((tip) => tip.id)).toEqual(['ri_listen', 'ri_no_store_poison']);
    }
  });

  test('a pest-tagged tip claims no work, so it is true on a visit that did none of it', () => {
    for (const tip of TIPS.filter((t) => t.pests)) {
      expect(tip.copy).not.toMatch(/\b(bait|traps|stations?|treated|the treatment|I treat|where I worked|what I put down)\b/i);
    }
  });
});

describe('tips with facts (owner 2026-10-24)', () => {
  const { FACTS } = require('../services/email-division/fact-register-data');
  const { CITATION_HOSTS, citationUrlAllowed, printableCitations } = require('../services/service-report/tip-library');
  const { etDateString } = require('../utils/datetime-et');
  const factBySlug = new Map(FACTS.map((fact) => [fact.slug, fact]));
  const sourcedTips = TIPS.filter((tip) => tip.sources);
  const spoken = (tip) => tip.sourcedCopy || tip.copy;
  // A figure is digits (with a decimal or thousands separator) or a vulgar
  // fraction. A year is a date, not a figure: a study's year, an order's end.
  const figures = (text) => (String(text).match(/\d+(?:[.,]\d+)*|[¼½¾⅓⅔⅛⅜⅝⅞]/g) || [])
    .filter((n) => !/^(?:19|20)\d\d$/.test(n));
  // Copy that names an authority owes a source under that authority's label.
  const AUTHORITY_NAMES = [
    [/\bUF\/IFAS\b/, 'UF/IFAS'],
    [/\bCDC\b/, 'CDC'],
    [/\bEPA\b/, 'EPA'],
    [/\bSWFWMD\b/, 'SWFWMD'],
    [/\bFlorida(?:'s)? Department of Agriculture\b|\bFDACS\b/, 'Florida Dept. of Agriculture'],
    [/\bFlorida Department of Health\b/, 'Florida Dept. of Health'],
    [/\bFWC\b/, 'FWC'],
  ];
  // Figures that are an example of what to write down, or the owner's own
  // instruction (Topchoice watered in within 24 hours, 2026-10-09), not a claim.
  const INSTRUCTION_FIGURES = new Set(['rt_note_noises', 'ri_listen', 'fa_water_in']);

  test('the first batch is in', () => {
    expect(sourcedTips.length).toBeGreaterThanOrEqual(60);
  });

  test.each(sourcedTips.map((tip) => [tip.id, tip]))('%s names one or two live register facts, each link on an allowed host', (id, tip) => {
    expect(tip.sources.length).toBeGreaterThanOrEqual(1);
    expect(tip.sources.length).toBeLessThanOrEqual(2);
    const today = etDateString(new Date());
    for (const source of tip.sources) {
      const fact = factBySlug.get(source.fact);
      expect(fact).toBeDefined();
      // An expired fact fails here on purpose: refresh the fact (or change
      // the tip) before its words go stale on customers' reports.
      if (fact.expiresOn) expect(fact.expiresOn > today).toBe(true);
      expect(source.label.trim().length).toBeGreaterThan(0);
      expect(source.label.length).toBeLessThanOrEqual(60);
      const url = source.url || fact.sourceUrls[0];
      expect(fact.sourceUrls).toContain(url);
      expect(citationUrlAllowed(url)).toBe(true);
    }
  });

  test.each(sourcedTips.map((tip) => [tip.id, tip]))('%s: every figure in the sourced words appears in its facts\' quotes', (id, tip) => {
    const quoted = new Set(figures(tip.sources.map((source) => factBySlug.get(source.fact).quote).join(' ')));
    expect(figures(spoken(tip)).filter((n) => !quoted.has(n))).toEqual([]);
  });

  test.each(sourcedTips.filter((tip) => tip.sourcedCopy).map((tip) => [tip.id, tip.sourcedCopy]))('%s sourced words pass the customer-copy screen, stay advice, and fit 300 characters', (id, copy) => {
    expect(customerCopyViolations(copy)).toEqual([]);
    expect(copy).not.toMatch(VISIT_CLAIM_RE);
    expect(copy.length).toBeLessThanOrEqual(300);
  });

  test('an authority named in a tip\'s words is one of its cited sources', () => {
    const missing = [];
    for (const tip of TIPS) {
      for (const text of [tip.copy, tip.sourcedCopy].filter(Boolean)) {
        for (const [name, label] of AUTHORITY_NAMES) {
          if (name.test(text) && !(tip.sources || []).some((source) => source.label === label)) missing.push(`${tip.id}: ${label}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  // Owner 2026-10-26, "say both": the LED finding every source agrees on, then
  // UF/IFAS Extension Sarasota County's warm-white advice.
  test('the porch-bulb tip says both the LED finding and UF/IFAS\'s warm-white advice, each from its own quote', () => {
    const tip = TIPS.find((t) => t.id === 'light_warm_bulbs');
    const quoteOf = (label) => factBySlug.get(tip.sources.find((source) => source.label === label).fact).quote;
    expect(quoteOf('Ecology and Evolution, 2016')).toContain('approximately four times fewer insects than traditional FIL lighting');
    expect(quoteOf('UF/IFAS')).toContain('least attractive to insects, so the most effective lightbulb to use, are those labeled warm white');
    expect(quoteOf('UF/IFAS')).toContain('LED bulbs below 3600K will emit warm or ultra warm white light');
    expect(tip.copy).toMatch(/^Go LED on the porch\. In a 2016 field study, LEDs drew about four times fewer insects than incandescent bulbs and about half as many as compact fluorescents\./);
    expect(tip.copy).toMatch(/UF\/IFAS says the best LEDs outdoors are warm white, below 3600K/);
    // The first copy's remark about colour is gone.
    expect(tip.copy).not.toMatch(/no difference|made no/i);
    expect(tip.copy.length).toBeLessThanOrEqual(300);
  });

  test('an unsourced tip states no figure, except an example of what to write down', () => {
    const offenders = TIPS.filter((tip) => !tip.sources && figures(tip.copy).length && !INSTRUCTION_FIGURES.has(tip.id)).map((tip) => tip.id);
    expect(offenders).toEqual([]);
  });

  test('the host rule: https on a listed host or its subdomain, nothing else', () => {
    for (const ok of ['https://www.cdc.gov/ticks/prevention/index.html', 'https://ask.ifas.ufl.edu/publication/LH040', 'https://pmc.ncbi.nlm.nih.gov/articles/PMC5108255/', 'https://www.swfwmd.state.fl.us/business/epermitting/district-water-restrictions', 'https://myfwc.com/conservation/', 'https://www.fdacs.gov/x', 'https://www.epa.gov/x']) {
      expect(citationUrlAllowed(ok)).toBe(true);
    }
    for (const bad of ['http://www.cdc.gov/x', 'https://cdc.gov.evil.example/x', 'https://notmyfwc.com/x', 'https://user:pw@www.cdc.gov/x', 'https://evil.state.fl.us/x', 'https://example.com/x', 'javascript:alert(1)', '', null]) {
      expect(citationUrlAllowed(bad)).toBe(false);
    }
    expect(CITATION_HOSTS).not.toContain('state.fl.us');
  });

  test('a citation prints only with a label and an allowed link', () => {
    expect(printableCitations([
      { label: 'CDC', url: 'https://www.cdc.gov/x' },
      { label: '', url: 'https://www.cdc.gov/x' },
      { label: 'Anyone', url: 'https://example.com/claim' },
      { label: 'x'.repeat(61), url: 'https://www.cdc.gov/x' },
      null,
      'CDC',
    ])).toEqual([{ label: 'CDC', url: 'https://www.cdc.gov/x' }]);
    expect(printableCitations(undefined)).toEqual([]);
  });

  test('a sourced tip freezes its sourced words and its citations, as a snapshot', () => {
    const [gutters, morning, litter] = resolveTipIds(['water_gutters', 'lawn_water_morning', 'ext_leaf_litter'], { date: '2026-10-24' });
    expect(gutters.copy).toBe(TIPS.find((t) => t.id === 'water_gutters').sourcedCopy);
    expect(gutters.citations).toEqual([{ label: 'UF/IFAS', url: 'https://ask.ifas.ufl.edu/publication/IN1045' }]);
    // its live copy already names the sources, so the words stay and the links come
    expect(morning.copy).toBe(TIPS.find((t) => t.id === 'lawn_water_morning').copy);
    expect(morning.citations.map((c) => c.label)).toEqual(['UF/IFAS', 'SWFWMD']);
    expect(litter.citations).toBeUndefined();
    gutters.citations[0].label = 'edited';
    expect(resolveTipIds(['water_gutters'], { date: '2026-10-24' })[0].citations[0].label).toBe('UF/IFAS');
    expect(freezeTechTips({ ids: ['water_gutters'] }).tips[0].citations).toHaveLength(1);
  });

  test('a fact gives no citation from its expiresOn day on, as the register reads it', () => {
    const labels = (date) => resolveTipIds(['lawn_water_morning'], { date })[0].citations.map((c) => c.label);
    expect(labels('2027-03-31')).toEqual(['UF/IFAS', 'SWFWMD']);
    expect(labels('2027-04-01')).toEqual(['UF/IFAS']);
  });
});

describe('the picker shows the words the completion freezes', () => {
  const served = (opts) => {
    const library = tipsForVisit({ serviceLine: 'mosquito', date: '2026-07-15', ...opts });
    return [...library.groups.flatMap((group) => group.tips), ...library.more];
  };

  test('a sourced tip is served with its sourced words, matching the freeze', () => {
    const tip = served({}).find((t) => t.id === 'water_gutters');
    expect(tip.copy).toBe(TIPS.find((t) => t.id === 'water_gutters').sourcedCopy);
    expect(tip.copy).toBe(resolveTipIds(['water_gutters'], { date: '2026-07-15' })[0].copy);
    expect(Object.isFrozen(tip)).toBe(true);
  });
});

describe('tips matched to the yard (owner 2026-10-24)', () => {
  const { yardMatches } = require('../services/service-report/tip-library');
  const ids = (opts) => {
    const library = tipsForVisit(opts);
    return new Set([...library.groups.flatMap((group) => group.tips), ...library.more].map((tip) => tip.id));
  };
  const knockdown = { serviceLine: 'lawn', serviceKey: 'lawn_pest_knockdown', date: '2026-07-15' };

  test('no filter fits every yard; grass, county and city need a known match (fail closed)', () => {
    expect(yardMatches(undefined, null)).toBe(true);
    expect(yardMatches({ grass: ['st_augustine'] }, { grass: 'st_augustine', grassTrusted: true })).toBe(true);
    expect(yardMatches({ grass: ['st_augustine'] }, { grass: 'st_augustine', grassTrusted: false })).toBe(false);
    expect(yardMatches({ grass: ['st_augustine'] }, { grass: 'bahia', grassTrusted: true })).toBe(false);
    expect(yardMatches({ grass: ['st_augustine'] }, null)).toBe(false);
    expect(yardMatches({ county: ['Sarasota'] }, { county: 'Sarasota' })).toBe(true);
    expect(yardMatches({ county: ['Sarasota'] }, { county: null })).toBe(false);
    expect(yardMatches({ city: ['north port'] }, { city: 'north port' })).toBe(true);
    expect(yardMatches({ city: ['north port'] }, { city: 'venice' })).toBe(false);
  });

  test('an irrigation tip hides only where the yard is known to have no system', () => {
    expect(yardMatches({ irrigation: 'system' }, { irrigationSystem: false })).toBe(false);
    expect(yardMatches({ irrigation: 'system' }, { irrigationSystem: true })).toBe(true);
    expect(yardMatches({ irrigation: 'system' }, { irrigationSystem: null })).toBe(true);
    expect(yardMatches({ irrigation: 'system' }, null)).toBe(true);
  });

  test('a grass tip needs a trusted, matching grass, in every list including search', () => {
    expect(ids({ ...knockdown }).has('lk_fills_from_edges')).toBe(false);
    expect(ids({ ...knockdown, yard: { grass: 'bahia', grassTrusted: true } }).has('lk_fills_from_edges')).toBe(false);
    expect(ids({ ...knockdown, yard: { grass: 'zoysia', grassTrusted: false } }).has('lk_fills_from_edges')).toBe(false);
    expect(ids({ ...knockdown, yard: { grass: 'zoysia', grassTrusted: true } }).has('lk_fills_from_edges')).toBe(true);
  });

  test('the sprinkler tips leave a yard known to have no system', () => {
    const noSystem = ids({ ...knockdown, yard: { irrigationSystem: false } });
    expect(noSystem.has('lawn_check_heads_after_mow')).toBe(false);
    expect(noSystem.has('lawn_irrigation_portal')).toBe(false);
    expect(ids({ ...knockdown }).has('lawn_check_heads_after_mow')).toBe(true);
  });

  test('a month-bound tip shows only in its months (large patch, November through May)', () => {
    expect(ids({ ...knockdown }).has('lawn_shade_dry_between')).toBe(false);
    expect(ids({ ...knockdown, date: '2026-01-15' }).has('lawn_shade_dry_between')).toBe(true);
  });

  test('every yard filter and month list names real values', () => {
    const GRASSES = new Set(['st_augustine', 'bermuda', 'zoysia', 'bahia']);
    for (const tip of TIPS.filter((t) => t.yard)) {
      expect(Object.keys(tip.yard).every((key) => ['grass', 'irrigation', 'county', 'city', 'water'].includes(key))).toBe(true);
      if (tip.yard.water) expect(['county', 'reclaimed', 'well']).toContain(tip.yard.water);
      for (const grass of tip.yard.grass || []) expect(GRASSES.has(grass)).toBe(true);
      for (const county of tip.yard.county || []) expect(['Manatee', 'Sarasota', 'Charlotte']).toContain(county);
      for (const city of tip.yard.city || []) expect(city).toBe(city.toLowerCase());
      if (tip.yard.irrigation) expect(tip.yard.irrigation).toBe('system');
    }
    for (const tip of TIPS.filter((t) => t.showMonths)) {
      for (const month of tip.showMonths) expect(Number.isInteger(month) && month >= 1 && month <= 12).toBe(true);
    }
  });
});

describe('the picker shows the sources and names the post (owner 2026-10-24)', () => {
  const served = (opts) => {
    const library = tipsForVisit(opts);
    return [...library.groups.flatMap((group) => group.tips), ...library.more];
  };

  test('a sourced tip carries the citations the completion would freeze that day', () => {
    const on = served({ serviceLine: 'lawn', date: '2026-07-15' }).find((tip) => tip.id === 'lawn_water_morning');
    expect(on.citations).toEqual(resolveTipIds(['lawn_water_morning'], { date: '2026-07-15' })[0].citations);
    expect(on.citations.map((citation) => citation.label)).toEqual(['UF/IFAS', 'SWFWMD']);
    expect(Object.isFrozen(on.citations)).toBe(true);
    // The water-shortage order ends 2027-03-31: from the next day the picker,
    // like the freeze, names UF/IFAS alone.
    const after = served({ serviceLine: 'lawn', date: '2027-04-01' }).find((tip) => tip.id === 'lawn_water_morning');
    expect(after.citations.map((citation) => citation.label)).toEqual(['UF/IFAS']);
  });

  test('a named post is a hub path, and never one the review found titled for a town (decision 2)', () => {
    const named = TIPS.filter((tip) => tip.blog?.path);
    expect(named.length).toBeGreaterThan(0);
    for (const tip of TIPS.filter((t) => t.blog)) {
      expect(Object.keys(tip.blog).every((key) => ['path', 'topic'].includes(key))).toBe(true);
      expect(Boolean(tip.blog.path || tip.blog.topic)).toBe(true);
    }
    for (const tip of named) expect(tip.blog.path).toMatch(/^\/[a-z0-9-]+\/[a-z0-9-]+\/$/);
    // The six posts titled for one town (2026-10-24) are named by no tip. The
    // porch-light post is named by the three lighting tips once its warm-bulb
    // claim follows the 2016 LED study (astro #731).
    const NEVER = [
      '/pest-control/get-rid-of-roof-rats-lakewood-ranch/', '/termite/termite-infestation-in-venice/',
      '/mosquito/professional-mosquito-treatment/', '/pest-control/get-rid-of-ghost-ants-in-sarasota/',
      '/pest-control/get-rid-of-cockroaches/', '/pest-control/get-rid-of-fleas/',
    ];
    expect(named.filter((tip) => NEVER.includes(tip.blog.path)).map((tip) => tip.id)).toEqual([]);
  });
});

describe('a topic for the post a tip lacks (tech-tip-blog-seeder, owner 2026-10-24, decisions 2 and 3)', () => {
  const { phraseProblem, normalizePhrase } = require('../services/service-report/report-blog-suggestion');
  test('every topic is one the blog queue takes as written: plain, lower case, a topic and not a place or person', () => {
    const topics = TIPS.filter((tip) => tip.blog?.topic);
    expect(topics.length).toBeGreaterThan(0);
    for (const tip of topics) {
      expect(tip.blog.topic).toBe(normalizePhrase(tip.blog.topic));
      expect([tip.id, phraseProblem(tip.blog.topic)]).toEqual([tip.id, null]);
    }
  });

  test('the pairings dropped for a town-titled or off-subject post carry a topic instead (decision 2)', () => {
    const DROPPED = [
      'ext_shrub_clearance', 'ext_palm_roof', 'seal_soffit_vents', 'rodent_bird_feeders', 'rodent_fallen_fruit',
      'ext_mulch_gap', 'termite_slab_edge', 'water_lanai_drains', 'interior_pet_bowls', 'interior_trash_night',
      'flea_shady_spots', 'moisture_bath_fan', 'interior_range_grease', 'interior_cardboard', 'water_gutters',
      'water_floor_mats', 'moisture_ac_drip', 'termite_wood_soil',
    ];
    for (const id of DROPPED) {
      const tip = TIPS.find((t) => t.id === id);
      expect([id, Boolean(tip?.blog?.topic), Boolean(tip?.blog?.path)]).toEqual([id, true, false]);
    }
  });
});

describe('tips written for tips with facts (sourcedOnly, owner 2026-10-24, part 4)', () => {
  const { yardMatches } = require('../services/service-report/tip-library');
  const ids = (opts) => {
    const library = tipsForVisit(opts);
    return new Set([...library.groups.flatMap((group) => group.tips), ...library.more].map((tip) => tip.id));
  };
  const NEW = TIPS.filter((tip) => tip.sourcedOnly);

  test('each has its own sources and one text, its copy', () => {
    expect(NEW.length).toBeGreaterThan(0);
    for (const tip of NEW) {
      expect([tip.id, Array.isArray(tip.sources) && tip.sources.length > 0]).toEqual([tip.id, true]);
      expect([tip.id, tip.sourcedCopy]).toEqual([tip.id, undefined]);
    }
  });

  test('listed where the yard and month fit, and frozen with their citations', () => {
    expect(ids({ serviceLine: 'lawn', date: '2026-07-15' }).has('lawn_mow_dry')).toBe(true);
    const [frozen] = resolveTipIds(['lawn_mow_dry'], { date: '2026-07-15' });
    expect(frozen.id).toBe('lawn_mow_dry');
    expect(frozen.citations.map((citation) => citation.label)).toEqual(['UF/IFAS']);
  });

  test('a reclaimed-water tip needs the source saved for this home', () => {
    expect(yardMatches({ water: 'reclaimed' }, { waterSource: 'reclaimed' })).toBe(true);
    expect(yardMatches({ water: 'reclaimed' }, { waterSource: 'county' })).toBe(false);
    expect(yardMatches({ water: 'reclaimed' }, { waterSource: null })).toBe(false);
    expect(ids({ serviceLine: 'lawn', date: '2026-07-15' }).has('lawn_reclaimed_water')).toBe(false);
    expect(ids({ serviceLine: 'lawn', date: '2026-07-15', yard: { waterSource: 'reclaimed' } }).has('lawn_reclaimed_water')).toBe(true);
  });

  test('the Sarasota County fertilizer season is never shown in North Port, whose season starts April 1', () => {
    const july = { serviceLine: 'lawn', date: '2026-07-15' };
    expect(ids({ ...july, yard: { county: 'Sarasota', city: 'venice' } }).has('lawn_fertilizer_season')).toBe(true);
    expect(ids({ ...july, yard: { county: 'Sarasota', city: 'north port' } }).has('lawn_fertilizer_season')).toBe(false);
    expect(ids({ ...july, yard: { county: 'Charlotte', city: 'port charlotte' } }).has('lawn_fertilizer_season')).toBe(false);
  });

  // The weekday depends on the yard's own city or county, so the filter is what
  // keeps it true (owner 2026-10-26). Read that day: Manatee County, Bradenton,
  // unincorporated Sarasota County, the City of Sarasota and North Port publish
  // the district's table; the City of Venice's own sheet says even numbers
  // Tuesday and odd Thursday; the order covers only portions of Charlotte.
  test('the watering-day tip shows only where the yard\'s own city or county follows the district\'s table', () => {
    const tip = TIPS.find((t) => t.id === 'lawn_watering_day');
    const sprinklers = { irrigationSystem: true };
    for (const [county, city] of [['Manatee', 'bradenton'], ['Manatee', 'lakewood ranch'], ['Sarasota', 'sarasota'], ['Sarasota', 'north port']]) {
      expect([county, city, yardMatches(tip.yard, { ...sprinklers, county, city })]).toEqual([county, city, true]);
    }
    for (const [county, city] of [['Sarasota', 'venice'], ['Sarasota', 'nokomis'], ['Manatee', 'palmetto'], ['Manatee', 'holmes beach'], ['Charlotte', 'port charlotte'], ['Charlotte', 'babcock ranch'], [null, 'sarasota'], ['Sarasota', null]]) {
      expect([county, city, yardMatches(tip.yard, { ...sprinklers, county, city })]).toEqual([county, city, false]);
    }
    expect(yardMatches(tip.yard, { county: 'Manatee', city: 'bradenton', irrigationSystem: false })).toBe(false);
  });

  // A tip with facts speaks its facts' words, so a fact's expiry takes the tip
  // out of the picker and the freeze that day, in any year (a month list
  // repeats every year; pre-push Codex P1, 2026-10-26).
  test('a tip with facts is dropped from the day a fact it cites expires, in the picker and at the freeze', () => {
    const { FACTS } = require('../services/email-division/fact-register-data');
    const tip = TIPS.find((t) => t.id === 'lawn_watering_day');
    expect(FACTS.find((fact) => fact.slug === tip.sources[0].fact).expiresOn).toBe('2027-04-01');
    const visit = { serviceLine: 'lawn', yard: { irrigationSystem: true, county: 'Manatee', city: 'bradenton' } };
    const freeze = (date) => freezeTechTips({ ids: ['lawn_watering_day'] }, { date });
    for (const date of ['2026-10-26', '2027-03-31']) {
      expect([date, ids({ ...visit, date }).has('lawn_watering_day')]).toEqual([date, true]);
      expect(freeze(date).tips.map((t) => t.id)).toEqual(['lawn_watering_day']);
    }
    for (const date of ['2027-04-01', '2027-10-26', '2028-01-15']) {
      expect([date, ids({ ...visit, date }).has('lawn_watering_day')]).toEqual([date, false]);
      expect(freeze(date).tips).toEqual([]);
      // Retired, not over the cap: the completion route words the two differently.
      expect(freeze(date).dropped).toEqual([{ id: 'lawn_watering_day', violations: ['unknown_tip'] }]);
    }
  });

  test('the weekdays in the watering-day tip are the ones its fact quotes, and it claims nothing for reclaimed-only sprinklers', () => {
    const { FACTS } = require('../services/email-division/fact-register-data');
    const tip = TIPS.find((t) => t.id === 'lawn_watering_day');
    const { quote } = FACTS.find((fact) => fact.slug === tip.sources[0].fact);
    for (const [digits, day] of [['0 or 1', 'Monday'], ['2 or 3', 'Tuesday'], ['4 or 5', 'Wednesday'], ['6 or 7', 'Thursday'], ['8 or 9', 'Friday']]) {
      expect(tip.copy).toMatch(new RegExp(`${digits}, (?:your day is )?${day}`));
      expect(quote).toMatch(new RegExp(`${digits}(?: shall only water on|, on) ${day}`));
    }
    expect(tip.copy).not.toMatch(/Saturday|Sunday/);
    expect(tip.copy).toMatch(/^Unless your sprinklers run only on reclaimed water/);
  });

  test('IRRIGATION_RESTRICTION_POLICY=none hides lawn_watering_day and strips SWFWMD restriction wording and citations from watering tips', () => {
    const prev = process.env.IRRIGATION_RESTRICTION_POLICY;
    process.env.IRRIGATION_RESTRICTION_POLICY = 'none';
    try {
      const visit = { serviceLine: 'lawn', date: '2026-12-21', yard: { irrigationSystem: true, county: 'Manatee', city: 'bradenton' } };
      expect(ids(visit).has('lawn_watering_day')).toBe(false);
      expect(freezeTechTips({ ids: ['lawn_watering_day'] }, { date: '2026-12-21' }).tips).toEqual([]);

      const [morning, deep, plug] = resolveTipIds(['lawn_water_morning', 'lawn_deep_water', 'plug_light_water'], { date: '2026-12-21' });
      expect(morning.copy).toContain('starting between 4 and 6 a.m.');
      expect(morning.copy).not.toMatch(/water-shortage order|end by 4 a\.m\.|March 31, 2027/i);
      expect(morning.citations.map((c) => c.label)).toEqual(['UF/IFAS']);

      expect(deep.copy).not.toMatch(/watering rules/i);
      expect(plug.copy).not.toMatch(/watering rules|assigned day/i);
      expect(plug.citations.map((c) => c.label)).toEqual(['UF/IFAS']);

      const [newPlant] = resolveTipIds(['ts_new_plantings_water'], { date: '2026-12-21' });
      expect(newPlant.copy).not.toMatch(/watering rules/i);
      expect(newPlant.citations.map((c) => c.label)).toEqual(['UF/IFAS']);
    } finally {
      if (prev === undefined) delete process.env.IRRIGATION_RESTRICTION_POLICY;
      else process.env.IRRIGATION_RESTRICTION_POLICY = prev;
    }
  });
});

describe('interesting tips (owner 2026-12-24: 50 approved)', () => {
  const HOOKED = TIPS.filter((tip) => tip.hook);
  const lead = (opts) => tipsForVisit({ date: '2026-12-24', ...opts }).groups[0].tips;

  test('forty-nine, each with a source, a post or topic of its own, and a known hook', () => {
    expect(HOOKED).toHaveLength(49);
    for (const tip of HOOKED) {
      expect([tip.id, TIP_HOOKS.includes(tip.hook)]).toEqual([tip.id, true]);
      expect([tip.id, tip.sourcedOnly, Boolean(tip.blog)]).toEqual([tip.id, true, true]);
      expect([tip.id, tip.copy.length <= 300]).toEqual([tip.id, true]);
    }
  });

  test('one leads every kind of visit it was written for', () => {
    for (const [serviceLine, serviceKey] of [['mosquito', 'mosquito_monthly'], ['mosquito', 'mosquito_misting_system'], ['pest', 'pest_general_quarterly'], ['pest', 'flea_tick'], ['pest', 'fire_ant'], ['pest', 'wildlife_trapping'], ['termite', 'termite_bait'], ['lawn', 'top_dressing']]) {
      expect([serviceKey, Boolean(lead({ serviceLine, serviceKey })[0].hook)]).toEqual([serviceKey, true]);
    }
    for (const line of ['termite', 'rodent', 'tree_shrub', 'lawn']) {
      expect([line, tipsForVisit({ serviceLine: line, date: '2026-12-24' }).groups.find((group) => group.id === line).tips.some((tip) => tip.hook)]).toEqual([line, true]);
    }
  });

  test('a hook only breaks a tie: a confirmed lawn finding and the month still come first', () => {
    const lawn = (opts) => tipsForVisit({ serviceLine: 'lawn', ...opts }).groups.find((group) => group.id === 'lawn').tips.map((tip) => tip.id);
    expect(lawn({ date: '2026-08-15', findings: ['sod_webworm'] })[0]).toBe('lawn_moths_at_dusk');
    expect(lawn({ date: '2026-02-10' })[0]).toBe('lawn_early_spring_low_mow');
  });

  test('the termite swarm tips lead in swarm season, and stay listed the rest of the year', () => {
    const swarm = ['termite_wing_check', 'termite_dropped_wings', 'termite_asian_north'];
    const termite = (date) => tipsForVisit({ serviceLine: 'termite', date }).groups.find((group) => group.id === 'termite').tips.map((tip) => tip.id);
    expect(termite('2027-04-10').slice(0, 3)).toEqual(swarm);
    expect(termite('2026-12-24')).toEqual(expect.arrayContaining(swarm));
  });

  test('bait advice reaches only the visits that place bait', () => {
    for (const serviceKey of ['termite_liquid', 'termite_monitoring', 'termite_inspection']) {
      expect(tipsForVisit({ serviceLine: 'termite', serviceKey, date: '2026-12-24' }).groups.flatMap((group) => group.tips).map((tip) => tip.id).filter((id) => ['tb_few_feed_rest', 'tb_bait_is_slow'].includes(id))).toEqual([]);
    }
  });
});

// A cockroach treatment opened on a spider post (owner 2026-12-31).
describe('a visit sold for one pest starts with its own tips', () => {
  const visit = (serviceKey) => tipsForVisit({ serviceLine: 'pest', serviceKey, date: '2026-12-31' });
  test('a roach, flea or bed bug visit says so; a general pest visit and one with no service do not', () => {
    expect(['german_roach', 'cockroach_control', 'flea_tick', 'bed_bug_treatment'].map((key) => visit(key).ownTipsOnly)).toEqual([true, true, true, true]);
    expect(['pest_general_quarterly', 'pest_initial_palmetto_knockdown', null].map((key) => visit(key).ownTipsOnly)).toEqual([undefined, undefined, undefined]);
    expect(tipsForVisit({ serviceLine: 'lawn', date: '2026-12-31' }).ownTipsOnly).toBeUndefined();
  });
  test('a German roach tip names the German roach post', () => {
    const own = visit('german_roach').groups[0];
    expect(own.id).toBe('for_service');
    expect(TIPS.filter((tip) => own.tips.some((t) => t.id === tip.id) && tip.blog?.path).map((tip) => tip.blog.path)).toContain('/pest-control/get-rid-of-german-cockroaches/');
  });
});

describe('a job that shares another service’s tips leads with them (owner 2026-12-31)', () => {
  const lead = (serviceLine, serviceKey) => (tipsForVisit({ serviceLine, serviceKey, date: '2027-01-05' }).groups.find((group) => group.id === 'for_service')?.tips || []).map((tip) => tip.id);
  test('a misting system visit of any kind opens on mosquito and misting tips', () => {
    for (const key of ['mosquito_misting_system', 'mosquito_misting_install', 'mosquito_misting_refill', 'mosquito_misting_service']) {
      expect(lead('mosquito', key)).toEqual(expect.arrayContaining(['ms_nozzles_clear', 'ms_mist_times', 'mq_eggs_wait']));
    }
    expect(lead('mosquito', 'mosquito_monthly')).not.toContain('ms_nozzles_clear');
  });
  test('honey bee removal gets the bee tips, never the wasp ones', () => {
    expect(lead('pest', 'honey_bee_removal').sort()).toEqual(['bw_dont_seal_active', 'bw_resting_swarm']);
  });
  // Both put down Topchoice: no bait, and it has to be watered in.
  test.each(['fire_ant', 'area_addon_fire_ant_yard'])('%s gets every fire ant tip, and none speaks of bait or of holding the sprinklers', (serviceKey) => {
    const tips = lead('pest', serviceKey);
    expect([...tips].sort()).toEqual(['fa_leave_mounds', 'fa_no_store_products', 'fa_queen_eggs', 'fa_shovel_myth', 'fa_spot_a_mound', 'fa_water_in']);
    const said = TIPS.filter((tip) => tips.includes(tip.id)).map((tip) => `${tip.copy} ${tip.sourcedCopy || ''}`).join(' ');
    expect(said).not.toMatch(/\bbait\b|skip(?:ping)? (?:the|that|one)/i);
  });
  test.each([
    ['termite', 'termite_slab_pretreat', 'tp_slab_soil'],
    ['termite', 'termite_bond_1yr', 'tr_inspection_gap'],
    ['termite', 'termite_bond_5yr', 'tr_inspection_gap'],
    ['termite', 'termite_bond_10yr', 'tr_inspection_gap'],
    ['termite', 'termite_renewal', 'tr_inspection_gap'],
    ['termite', 'powderpost_beetle', 'pb_fresh_powder'],
    ['termite', 'powderpost_beetle_furniture', 'pb_fresh_powder'],
    ['rodent', 'rodent_dead_animal_removal', 'rd_smell_back'],
    ['rodent', 'rodent_dead_animal_sanitation', 'rd_smell_back'],
  ])('%s: %s opens on its own tip %s (owner 2027-01-01)', (serviceLine, serviceKey, id) => {
    expect(lead(serviceLine, serviceKey)).toEqual([id]);
  });
});
