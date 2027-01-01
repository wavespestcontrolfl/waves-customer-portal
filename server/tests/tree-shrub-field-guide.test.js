const { treeShrubFieldGuide } = require('../services/tree-shrub-field-guide');
const { treeShrubDueReason } = require('../services/tree-shrub-completion-defaults');
const { tree_shrub: program } = require('../config/protocols.json');
const visit = month => program.visits.find(row => row.month === month);
test('scheduled month projects only its own product details and equipment', () => {
  expect(treeShrubFieldGuide({ month: 'Jan' })).toBeNull();
  const january = treeShrubFieldGuide(visit('Jan'));
  expect(january.products.snapshot.equipment).toEqual(['hand', 'push']);
  expect(january.products.merit.equipment).toEqual(['soil']);
  expect(january.products.talus).toBeUndefined();
  const september = treeShrubFieldGuide(visit('Sep'));
  // Snapshot and the palm feed are routine on every month card (due gates decide).
  expect(september.products.snapshot.equipment).toEqual(['hand', 'push']);
  expect(september.products.f0016).toBeDefined();
  // Talus (residential use prohibited) and Headway (turf-only label) are gone.
  expect(september.products.talus).toBeUndefined();
  expect(september.products.headway).toBeUndefined();
  expect(september.products.tristar.mix).toBeUndefined();
});

test('Talus and Headway are not in the reference; TriStar carries the verified Cleary label', () => {
  const reference = require('../config/tree-shrub-field-guide.json');
  expect(reference.products.talus).toBeUndefined();
  expect(reference.products.headway).toBeUndefined();
  expect(JSON.stringify(reference)).not.toMatch(/talus|headway/i);
  expect(reference.products.tristar).toMatchObject({ name: 'TriStar 8.5 SL', equipment: ['bg', 'flowzone'] });
  // One rate row per label pest group (EPA 8033-106 ornamental table; Codex r3 #6185).
  expect(reference.products.tristar.rates).toEqual([
    ['4.0 fl oz / 100 gal', 'Aphids.'],
    ['8.5 fl oz / 100 gal', 'Mealybugs.'],
    ['8.5–16.5 fl oz / 100 gal', 'Whiteflies and soft scales. Use the higher rate when pressure is high.'],
  ]);
  expect(reference.products.tristar.mixes).toEqual([
    ['Aphids', 0.04, 0.04], ['Mealybugs', 0.085, 0.085], ['Whitefly or soft scale', 0.085, 0.165],
  ]);
  // The TriTek label lists sooty mold only for citrus: not an oil target here.
  expect(JSON.stringify([reference.products.tritek, reference.products.tritek15])).not.toMatch(/sooty/i);
  expect(reference.products.tristar.source).toMatch(/8033-106-1001/);
  // Every product a month card names exists in the reference.
  for (const row of program.visits) {
    for (const { key } of [...row.fieldGuide.routine, ...row.fieldGuide.conditional]) {
      expect(reference.products[key]).toBeDefined();
    }
    // Every month card offers Snapshot and the season's palm feed as routine.
    const routine = row.fieldGuide.routine.map(r => r.key);
    expect(routine).toContain('snapshot');
    expect(routine).toContain(['Jun', 'Jul', 'Aug', 'Sep'].includes(row.month) ? 'f0016' : 'f8012');
  }
});

test('Zylam carries the soil-drench dose by plant height, kept out of the per-gallon tank calculator', () => {
  const { zylam } = require('../config/tree-shrub-field-guide.json').products;
  expect(zylam.kind).toBe('Insects · foliar spray or soil drench');
  expect(zylam.rates).toEqual([
    ['7.25–16 fl oz / 100 gal', 'Ornamental foliar application.'],
    ['0.18–0.4 fl oz per ft of height', 'Soil drench, shrubs and sagos. Measure a sago from the soil to the frond tip.'],
    ['0.18–0.8 fl oz per inch DBH (trees <24 in DBH)', 'Soil drench, ornamental trees under 24 in trunk diameter at 4½ ft (multi-stem: sum all stems).'],
    ['0.4–0.8 fl oz per inch DBH (trees ≥24 in DBH)', 'Soil drench, large ornamental trees 24 in DBH or larger (multi-stem: sum all stems).'],
  ]);
  expect(zylam.limits).toEqual(expect.arrayContaining([
    'Rate a sago as a shrub by height. Never by trunk diameter: that is 3 to 5 times the dose.',
    'Single plants only. Never drench a hedge with Zylam.',
    'Drench only on moist soil: not dry, saturated or frozen.',
    // The label's three-application cap covers every method (Codex r1 #6200).
    'No more than three applications per growing season, sprays and drenches together.',
    'Yearly limit: 78.9 fl oz per acre, which is 1.81 fl oz per 1,000 sq ft of bed area, sprays and drenches together.',
  ]));
  // The label's drench carrier: 1 quart of mix per foot, or 1/2 inch of irrigation; moist soil for 7 days.
  expect(zylam.apply).toMatch(/Pull back mulch, rock or gravel so the mix pools at the base\./);
  expect(zylam.apply).toMatch(/at least 1 quart of water per foot of height/);
  expect(zylam.apply).toMatch(/irrigate 1\/2 inch right after\. Keep the soil moist 7 days\./);
  // The tank calculator keeps the foliar per-gallon range only.
  expect(zylam.mix).toEqual([0.0725, 0.16]);
  // Codex r5 #6200: the tank amount is named foliar-only, and the drench carries the label's timing.
  expect(zylam.mixLabel).toBe('Foliar spray only');
  expect(zylam.limits).toContain('After a soil drench, do not follow with a foliar Zylam spray or another neonicotinoid (label resistance direction).');
  expect(zylam.source).toMatch(/pp\. 2–6$/);
  expect(zylam.apply).toMatch(/never by the tank amount\. Label: soil applications early in the growing cycle/);
  expect(zylam.mixes).toBeUndefined();
});

test('Safari is the backup for Zylam: dosed in grams by plant size, on the cards that carry Zylam', () => {
  const { safari } = require('../config/tree-shrub-field-guide.json').products;
  expect(safari.mix).toBeUndefined();
  expect(safari.mixRates.map(({ dose }) => dose)).toEqual([
    '3 to 6 g per foot of height, or 1¼ to 2½ level tsp (a sago from the soil to the frond tip).',
    'Trunks under 24 in DBH: 3 to 12 g per inch DBH, or 1¼ to 5 level tsp. Trunks 24 in DBH or larger: 6 to 12 g per inch DBH, or 2½ to 5 level tsp (multi-stem: sum all stems).',
    '7 to 28 g per foot of hedge height, for each 100 ft of hedge.',
  ]);
  for (const { limit } of safari.mixRates) expect(limit).toMatch(/^Max 28\.1 g per 1,000 sq ft of bed area a year, shared with Zylam\./);
  for (const { month, secondary } of program.visits) {
    expect([month, /^Safari 20 SG is the backup/m.test(secondary)]).toEqual([month, /^Zylam/m.test(secondary)]);
  }
});

const application = (product_name, date, overrides = {}) => ({ product_name, application_date: date, property_id: 'property-a', rate_unit: 'lb', application_rate: 2.3, ...overrides });
test('Snapshot respects property, recent applications, rolling limits and unknown history units', () => {
  const due = rows => treeShrubDueReason('snapshot', rows, '2028-07-01', 'property-a');
  expect(due([])).toBeNull();
  expect(due([application('Snapshot 2.5TG', '2028-06-01')])).toMatch(/60 days/);
  expect(due([application('Snapshot 2.5TG', '2028-06-01', { property_id: 'property-b' })])).toBeNull();
  // Its generic counts as the same treatment.
  expect(due([application('Quali-Pro T/I 2.5 G', '2028-06-01')])).toMatch(/60 days/);
  expect(due([application('Quali-Pro Mefenoxam 2 AQ', '2028-06-01')])).toBeNull();
  expect(due([application('Snapshot 2.5TG', '2028-04-01', { property_id: null })])).toMatch(/unconfirmed property/);
  expect(due([application('Snapshot 2.5TG', '2028-04-01', { rate_unit: 'oz' })])).toMatch(/prior Snapshot rates/);
  // Three rounds at the program rate, or at the 3.45 lb used before it, leave room for the fourth; three at the label's highest do not.
  const year = rate => due(['2027-10-01', '2028-01-01', '2028-04-01'].map(date => application('Snapshot 2.5TG', date, { application_rate: rate })));
  expect([year(3.4), year(3.45)]).toEqual([null, null]);
  expect(year(4.6)).toMatch(/12-month limit/);
  expect(due([application('Snapshot 2.5TG', '2028-07-01')])).toMatch(/already recorded/);
  for (const date of [null, '', 'invalid', new Date(NaN)]) {
    expect(due([application('Snapshot 2.5TG', date)])).toMatch(/unconfirmed property or date/);
    expect(treeShrubDueReason('snapshot', [], date, 'property-a')).toMatch(/visit date/);
  }
});

test('both palm fertilizers and the old palm product share one three-month/four-feeding history', () => {
  const history = [application('8-2-12 palm fertilizer', '2028-04-30')];
  // Three months is 2028-07-30; up to 7 days before it is allowed (owner 2026-12-24).
  expect(treeShrubDueReason('f0016', history, '2028-07-22', 'property-a')).toMatch(/three months/);
  expect(treeShrubDueReason('f0016', history, '2028-07-23', 'property-a')).toBeNull();
  const four = ['2027-10-01', '2028-01-01', '2028-04-01', '2028-07-01'].map(date => application('LESCO 0-0-16', date));
  expect(treeShrubDueReason('f8012', four, '2028-09-23', 'property-a')).toMatch(/Four applications/);
  expect(treeShrubDueReason('f8012', four, '2028-09-24', 'property-a')).toBeNull();
  expect(treeShrubDueReason('f8012', [], '2028-10-01', null)).toMatch(/Confirm the service property/);
});

describe('palm food up to 7 days before the three-month mark (owner 2026-12-24)', () => {
  const plusDays = (day, count) => new Date(Date.parse(`${day}T12:00:00Z`) + count * 86400000).toISOString().slice(0, 10);
  // Feeds at every visit the rule allows and returns the visits that were fed.
  const fedAt = (visits) => visits.reduce((fed, day) => (
    treeShrubDueReason('f8012', fed.map((date) => application('LESCO 8-0-12', date)), day, 'property-a') ? fed : [...fed, day]), []);

  test('a 4-visit plan is fed at all four visits, and again the next January', () => {
    const visits = ['2027-01-11', '2027-04-12', '2027-07-12', '2027-10-11', '2028-01-10'];
    expect(fedAt(visits)).toEqual(visits);
  });

  test('every weekday start in 2027 gets 4 of 4, and keeps them for two years', () => {
    const starts = Array.from({ length: 365 }, (_, i) => plusDays('2027-01-01', i))
      .filter((day) => ![0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay()));
    expect(starts).toHaveLength(261);
    const missed = (count) => starts.flatMap((start) => {
      const visits = Array.from({ length: count }, (_, i) => plusDays(start, 91 * i));
      const fed = fedAt(visits);
      return visits.filter((day) => !fed.includes(day)).map((day) => fed.filter((other) => other.slice(0, 4) === day.slice(0, 4)).length);
    });
    expect(missed(4)).toEqual([]);
    // The only visits skipped later would each be a fifth feeding in one calendar year.
    expect(new Set(missed(8))).toEqual(new Set([4]));
    expect(missed(8).length).toBeLessThan(5);
  });

  test('never five feedings in one calendar year', () => {
    const fed = ['2027-01-04', '2027-04-05', '2027-07-05', '2027-10-04'];
    const history = fed.map((date) => application('LESCO 8-0-12', date));
    expect(fedAt(fed)).toEqual(fed);
    expect(treeShrubDueReason('f8012', history, '2027-12-29', 'property-a')).toMatch(/Four applications/);
    expect(treeShrubDueReason('f8012', history, '2028-01-03', 'property-a')).toBeNull();
  });

  test('8 days early is still held, and four feedings a year stays the most', () => {
    const feeding = [application('LESCO 8-0-12', '2027-01-11')];
    expect(treeShrubDueReason('f8012', feeding, '2027-04-03', 'property-a')).toMatch(/three months/);
    expect(treeShrubDueReason('f8012', feeding, '2027-04-04', 'property-a')).toBeNull();
    // Every feeding as early as the rule allows still cannot fit a fifth inside the year.
    const early = ['2027-01-11', '2027-04-04', '2027-06-27', '2027-09-20'];
    expect(fedAt(early)).toEqual(early);
    expect(treeShrubDueReason('f8012', early.map((date) => application('LESCO 8-0-12', date)), '2027-12-13', 'property-a')).toMatch(/Four applications/);
  });

  test('the weed barrier keeps its own full 12-month window', () => {
    const four = ['2027-01-11', '2027-04-12', '2027-07-12', '2027-10-11'].map((date) => application('Snapshot 2.5TG', date, { application_rate: 2.3 }));
    expect(treeShrubDueReason('snapshot', four, '2028-01-10', 'property-a')).toMatch(/Four applications/);
  });
});

describe('13-0-13 bed fertilizer due rule (label read 2026-10-22)', () => {
  const orn = 'LESCO 13-0-13 60% PolyPlus Landscape';
  const due = (rows, date) => treeShrubDueReason('f13013', rows, date, 'property-a');
  test('never June 1 to September 30, any history', () => {
    for (const date of ['2028-06-01', '2028-07-15', '2028-09-30']) expect(due([], date)).toMatch(/June 1 to September 30/);
    expect(due([], '2028-05-31')).toBeNull();
    expect(due([], '2028-10-01')).toBeNull();
  });
  test('the June to September hold follows the property\'s ordinance zone: North Port is outside it; Sarasota, Manatee and an unknown zone are inside', () => {
    const inJuly = zone => treeShrubDueReason('f13013', [], '2028-07-15', 'property-a', zone);
    expect(inJuly('north_port')).toBeNull();
    for (const zone of ['sarasota_venice', 'manatee_parrish', 'other_unknown']) expect(inJuly(zone)).toMatch(/June 1 to September 30/);
    // No zone given keeps the conservative Sarasota/Manatee rule.
    expect(treeShrubDueReason('f13013', [], '2028-07-15', 'property-a')).toMatch(/June 1 to September 30/);
    // The other rules still apply in North Port.
    expect(treeShrubDueReason('f13013', [application(orn, '2028-05-20')], '2028-07-15', 'property-a', 'north_port')).toMatch(/less than five months/);
  });
  test('at least five calendar months after the last one', () => {
    // An October feeding clears on 2029-03-15; the next spring window opens after that.
    const history = [application(orn, '2028-10-15')];
    expect(due(history, '2029-03-14')).toMatch(/less than five months/);
    expect(due(history, '2029-03-15')).toBeNull();
    // April then October is the program: 5 months and 3 weeks apart.
    expect(due([application(orn, '2028-04-20')], '2028-10-01')).toBeNull();
    expect(due([application(orn, '2028-05-20')], '2028-10-01')).toMatch(/less than five months/);
  });
  test('every cadence gets a spring and a fall feeding: the rule picks the visit, not the month card', () => {
    // A spring feeding in February holds the March and April cards, skips the summer, and clears for the fall cards.
    const spring = [application(orn, '2028-02-20')];
    expect(due(spring, '2028-04-15')).toMatch(/less than five months/);
    expect(due(spring, '2028-07-24')).toMatch(/June 1 to September 30/);
    expect(due(spring, '2028-10-10')).toBeNull();
    expect(due(spring, '2028-11-10')).toBeNull();
    // A March feeding clears on August 20, so the first card that offers it again is October.
    expect(due([application(orn, '2028-03-20')], '2028-10-10')).toBeNull();
    // A fall feeding in November holds December and the winter cards, and clears for the spring cards.
    const fall = [application(orn, '2027-11-12')];
    expect(due(fall, '2028-02-10')).toMatch(/less than five months/);
    expect(due(fall, '2028-04-14')).toBeNull();
    expect(due(fall, '2028-05-15')).toBeNull();
  });
  test('at most two in twelve months', () => {
    expect(due([application(orn, '2028-04-15'), application(orn, '2028-10-15')], '2029-03-30')).toMatch(/Two 13-0-13/);
    expect(due([application(orn, '2027-10-15'), application(orn, '2028-04-15')], '2028-10-16')).toBeNull();
  });
  test('only 13-0-13 rows count, on this property, and a recorded 13-0-13 is not a palm feeding', () => {
    expect(due([application('LESCO 8-0-12 #511542', '2028-08-01')], '2028-10-01')).toBeNull();
    expect(due([application(orn, '2028-08-01', { property_id: 'property-b' })], '2028-10-01')).toBeNull();
    // The bag is titled "Palm & Tropical Ornamental Fertilizer": that name never holds a palm feed.
    expect(treeShrubDueReason('f8012', [application('LESCO 13-0-13 Palm & Tropical Ornamental Fertilizer', '2028-09-01')], '2028-10-01', 'property-a')).toBeNull();
    expect(due([application(orn, '2028-04-01', { property_id: null })], '2028-10-01')).toMatch(/unconfirmed property/);
    expect(due([], '2028-10-01')).toBeNull();
    expect(treeShrubDueReason('f13013', [], '2028-10-01', null)).toMatch(/Confirm the service property/);
  });
});

test('lawn winterizer does not count as a palm feeding but the confirmed palm SKU does', () => {
  expect(treeShrubDueReason('f0016', [application('0-0-16 Winterizer', '2028-09-01')], '2028-10-01', 'property-a')).toBeNull();
  expect(treeShrubDueReason('f0016', [application('LESCO 0-0-16 Winterizer', '2028-09-01')], '2028-10-01', 'property-a')).toBeNull();
  expect(treeShrubDueReason('f8012', [application('LESCO 0-0-16 #510513', '2028-09-01')], '2028-10-01', 'property-a')).toMatch(/three months/);
});

test('Fast Complete Snapshot rows (total, no rate) count toward the annual limit instead of blocking', () => {
  const due = rows => treeShrubDueReason('snapshot', rows, '2028-07-01', 'property-a');
  const fast = (date, overrides = {}) => application('Snapshot 2.5TG', date, { application_rate: null, rate_unit: null, total_amount: 25.5, amount_unit: 'lb', ...overrides });
  // One earlier-quarter row with no area reserves the label max (4.6) and leaves room.
  expect(due([fast('2028-04-01')])).toBeNull();
  // Two reserved rows leave room for one more round at the program rate; three do not.
  expect(due([fast('2027-10-01'), fast('2028-01-01')])).toBeNull();
  expect(due([fast('2027-10-01'), fast('2028-01-01'), fast('2028-04-01')])).toMatch(/12-month limit/);
  // With the bed area recorded, the rate is derived: 25.5 lb over 11,000 sq ft = 2.32.
  expect(due([fast('2027-10-01', { area_value: 11000, area_unit: 'sqft' }), fast('2028-01-01', { area_value: 11000, area_unit: 'sqft' })])).toBeNull();
  // Neither a rate nor an amount: still unreviewable.
  expect(due([fast('2028-04-01', { total_amount: null })])).toMatch(/prior Snapshot rates/);
  expect(due([fast('2028-04-01', { amount_unit: 'fl oz' })])).toMatch(/prior Snapshot rates/);
});

test('palm spacing is one rule, three calendar months less 7 days, shared with Fast Complete', () => {
  const { palmFeedingTooSoon } = require('../services/tree-shrub-completion-defaults');
  const { buildTreeShrubWarnings } = require('../services/tree-shrub-fast-context');
  // 2028-04-30 → three months later is 2028-07-30, so 2028-07-23 is the first day allowed.
  expect(palmFeedingTooSoon('2028-04-30', '2028-07-19')).toBe(true);
  expect(palmFeedingTooSoon('2028-04-30', '2028-07-22')).toBe(true);
  expect(palmFeedingTooSoon('2028-04-30', '2028-07-23')).toBe(false);
  const palm = { id: 'palm', name: 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)', category: 'fertilizer' };
  const applications = [{ application_date: '2028-04-30', product_id: 'palm', product_name: palm.name, category: 'fertilizer' }];
  const warn = date => buildTreeShrubWarnings({ catalogRows: [palm], applications, visitDate: date }).filter(w => w.type === 'palm_fertilizer_spacing');
  expect(warn('2028-07-22')).toHaveLength(1);
  expect(warn('2028-07-23')).toHaveLength(0);
});

test('history older than 12 months never holds a suggestion; undated rows still do', () => {
  const due = rows => treeShrubDueReason('snapshot', rows, '2028-07-01', 'property-a');
  expect(due([application('Snapshot 2.5TG', '2026-03-01', { property_id: null })])).toBeNull();
  expect(due([application('Snapshot 2.5TG', '2028-03-01', { property_id: null })])).toMatch(/unconfirmed property/);
  expect(due([application('Snapshot 2.5TG', null)])).toMatch(/unconfirmed property or date/);
});

test('a rate unit written with a comma ("lb/1,000 sq ft") is recognized', () => {
  const due = rows => treeShrubDueReason('snapshot', rows, '2028-07-01', 'property-a');
  expect(due([application('Snapshot 2.5TG', '2028-04-01', { rate_unit: 'lb/1,000 sq ft' })])).toBeNull();
});

describe('DiPel and manganese sulfate guide entries (owner 2026-10-05)', () => {
  const guide = require('../config/tree-shrub-field-guide.json');
  const protocols = require('../config/protocols.json');
  const conditionalKeys = (month) => protocols.tree_shrub.visits
    .find((v) => v.month === month).fieldGuide.conditional.map((c) => c.key);

  test('both products carry a label source and no fluid-ounce mix for the dry Bt powder', () => {
    expect(guide.products.dipel.source).toMatch(/EPA 73049-39/);
    expect(guide.products.dipel.mixes).toBeUndefined();
    expect(guide.products.mnsulfate.url).toMatch(/MANGANESESULFATE/i);
    expect(guide.products.mnsulfate.limits.join(' ')).toMatch(/stain/i);
  });

  test('they are conditional only, in the caterpillar and palm-manganese months', () => {
    for (const m of ['Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Dec']) expect(conditionalKeys(m)).toContain('dipel');
    for (const m of ['Feb', 'May', 'Jun', 'Sep', 'Nov']) expect(conditionalKeys(m)).toContain('mnsulfate');
    for (const v of protocols.tree_shrub.visits) {
      expect(v.primary).not.toMatch(/dipel|manganese sulfate/i);
      expect((v.fieldGuide.routine || []).map((r) => r.key)).not.toEqual(expect.arrayContaining(['dipel', 'mnsulfate']));
    }
  });
});

describe('Acelepryn, Reliant and the Distance yearly limit (owner 2026-10-09)', () => {
  const guide = require('../config/tree-shrub-field-guide.json');
  const protocols = require('../config/protocols.json');
  const visits = protocols.tree_shrub.visits;
  const conditional = (month) => visits.find((v) => v.month === month).fieldGuide.conditional;

  test('caterpillar jobs name Acelepryn; Mainspring is the whitefly product', () => {
    for (const month of ['Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug']) {
      const visit = visits.find((v) => v.month === month);
      const line = visit.secondary.split('\n').find((l) => /^Acelepryn Insecticide: 2–16 fl oz\/100 gal for leaf-feeding caterpillars, live finds only; not for whitefly;/.test(l));
      expect(line).toBeDefined();
      // The raw line is the whole card when the guide gate is off: it carries every label limit itself.
      for (const limit of [
        'no more than 0.37 fl oz per 1,000 sq ft in one spray and 0.88 fl oz per 1,000 sq ft a year, lawn Acelepryn on the same area included',
        'at least 1 gal of mix per 1,000 sq ft', 'not when rain is forecast within 48 hours',
        'keep people and pets out until the spray dries', 'at least 7 days between sprays ($5.66)',
      ]) expect(line).toContain(limit);
      expect(visit.primary).not.toMatch(/acelepryn/i);
    }
    for (const visit of visits) {
      expect(`${visit.primary}\n${visit.secondary}`).not.toMatch(/mainspring[^\n]*caterpillar/i);
      for (const row of visit.fieldGuide.conditional) {
        expect(row.key === 'mainspring' && /caterpillar/i.test(row.where)).toBe(false);
      }
    }
    // The structured guide replaces the card text when it is on, so every card that names
    // Acelepryn in its text must also carry the guide row.
    for (const visit of visits) {
      const named = /^Acelepryn /m.test(visit.secondary);
      expect(visit.fieldGuide.conditional.some((row) => row.key === 'acelepryn')).toBe(named);
      if (named) expect(visit.fieldGuide.conditional).toContainEqual({ key: 'acelepryn', where: 'Caterpillars, live finds' });
    }
  });

  test('the Acelepryn entry carries the landscape label rate and limits', () => {
    const acelepryn = guide.products.acelepryn;
    expect(acelepryn.source).toMatch(/EPA 100-1489/);
    expect(acelepryn.rates[0][0]).toBe('2–16 fl oz / 100 gal');
    expect(acelepryn.mix).toEqual([0.02, 0.16]);
    expect(acelepryn.targets).toMatch(/No whitefly use/);
    expect(acelepryn.name).toBe('Acelepryn Insecticide');
    expect(acelepryn.limits.join(' ')).toMatch(/rain is forecast within 48 hours/);
    expect(acelepryn.limits.join(' ')).toMatch(/At least 7 days between treatments\..*38\.3 fl oz per acre/);
  });

  test('Reliant takes the KPHITE entry: foliar by the gallon, drench by the rig', () => {
    expect(guide.products.kphite).toBeUndefined();
    const reliant = guide.products.reliant;
    expect(reliant.source).toMatch(/EPA 83416-1/);
    // Codex r1 #6218: the residential table, not the nursery one. Foliar only; the residential
    // drench (0.5–1% at 25 gal per 100 sq ft) is named as a limit, never offered as a rate.
    expect(reliant.source).toMatch(/residential Ornamental Applications/);
    expect(reliant.rates.map((r) => r[0])).toEqual(['Foliar: 2–4 tsp / gal']);
    // Exact thirds of a fl oz (2 and 4 tsp per gallon). The mix must exist: the job card's
    // label and weather hold applies only to guide products with one (job-card.js).
    expect(reliant.mix).toEqual([1 / 3, 2 / 3]);
    expect(reliant.mix[0] * 6).toBe(2);
    expect(reliant.mix[1] * 6).toBe(4);
    expect(reliant.limits.join(' ')).toMatch(/rain is forecast within 24 hours.*out until the spray dries/);
    expect(JSON.stringify(reliant)).not.toMatch(/6¼|12¾/);
    expect(reliant.limits.join(' ')).toMatch(/No soil drench on the program\..*0\.5–1% mix/);
    for (const month of ['Mar', 'Jun', 'Oct']) {
      expect(conditional(month)).toContainEqual({ key: 'reliant', where: 'Root-rot history or replacement plantings' });
    }
  });

  test('the Acelepryn line resolves to the plain catalog product, not Acelepryn Xtra (Codex r1 #6218)', () => {
    const { matchCatalogProduct } = require('../services/waveguard-plan-engine');
    const catalog = [
      { id: 'xtra', name: 'Acelepryn Xtra', best_price: 150 },
      { id: 'plain', name: 'Acelepryn Insecticide', best_price: 905 },
    ];
    const line = visits.find((v) => v.month === 'Apr').secondary.split('\n').find((l) => /^Acelepryn/.test(l));
    expect(matchCatalogProduct({ raw: line }, catalog)?.id).toBe('plain');
  });

  test('the Mainspring guide entry no longer offers caterpillars', () => {
    const mainspring = guide.products.mainspring;
    expect(mainspring.rates.map((r) => r[1]).join(' ')).not.toMatch(/caterpillar/i);
    expect(mainspring.targets).toMatch(/Caterpillars are on the label but not used/);
    expect(mainspring.program).toMatch(/never Mainspring/);
  });

  test('a card that names Distance or Reliant in its text carries the guide row, and the reverse (Codex r5 #6218)', () => {
    for (const visit of visits) {
      const text = `${visit.primary}\n${visit.secondary}`;
      for (const [key, pattern] of [['distance', /^Distance IGR/m], ['reliant', /^Reliant Systemic Fungicide/m]]) {
        expect([visit.month, key, visit.fieldGuide.conditional.some((row) => row.key === key)]).toEqual([visit.month, key, pattern.test(text)]);
      }
      expect(text).not.toMatch(/Distance IGR on live crawlers only/);
    }
  });

  test('the Reliant line resolves to the catalog row once it exists; copper is an absolute no in the guide too', () => {
    const { matchCatalogProduct } = require('../services/waveguard-plan-engine');
    const line = visits.find((v) => v.month === 'Mar').secondary.split('\n').find((l) => /^Reliant/.test(l));
    expect(matchCatalogProduct({ raw: line }, [{ id: 'reliant', name: 'Reliant Systemic Fungicide', best_price: 96.99 }])?.id).toBe('reliant');
    expect(guide.products.reliant.limits).toContain('Do not tank mix with copper. Jar test and small plant test before a mix with foliar fertilizer.');
  });

  test('every card key has a guide entry', () => {
    for (const visit of visits) {
      for (const section of ['routine', 'conditional']) {
        for (const row of visit.fieldGuide[section] || []) expect(guide.products[row.key]).toBeDefined();
      }
    }
  });

  test('Distance: whitefly rate with its limits; the scale use is on hold on every line and in the guide', () => {
    const lines = visits.flatMap((v) => `${v.primary}\n${v.secondary}`.split('\n')).filter((line) => /^Distance IGR/.test(line));
    expect(lines).toHaveLength(7);
    for (const line of lines) {
      expect(line).toMatch(/6–8 fl oz\/100 gal at the label volume of 5 gal of mix per 1,000 sq ft, one 8 fl oz spray a year or 6 then 6 with 21 to 28 days between; scale: HOLD — do not apply it for scale/);
      expect(line).not.toMatch(/listed scales 8–12/);
    }
    const distance = guide.products.distance;
    // No scale rate or mix is offered while the label's two yearly figures for scale are unreconciled.
    expect(distance.mixes).toEqual([['Whiteflies', 0.06, 0.08]]);
    expect(JSON.stringify(distance.rates)).not.toMatch(/8–12/);
    expect(distance.rates[1][0]).toBe('Scale and mealybug: HOLD');
    const limits = distance.limits.join(' ');
    expect(limits).toMatch(/6 fl oz followed by 6 fl oz 21 to 28 days later/);
    expect(distance.apply).toMatch(/Label volume/);
    expect(limits).toMatch(/Scale and mealybug: on hold\./);
    expect(limits).toMatch(/Do not apply Distance for scale or mealybug/);
    expect(limits).not.toMatch(/two per six months/);
    for (const visit of visits) {
      for (const row of visit.fieldGuide.conditional) if (row.key === 'distance') expect(row.where).toBe('Whitefly nymphs; scale on hold');
    }
  });
});

describe('13-0-13 and Sequestar guide entries (labels read 2026-10-22)', () => {
  const { products } = require('../config/tree-shrub-field-guide.json');
  const fs = require('fs');
  const path = require('path');

  test('13-0-13 carries the bag label analysis, the Waves bed and tree rates and the county reason', () => {
    const orn = products.f13013;
    expect(orn.pending).toBeUndefined();
    expect(orn.targets).toMatch(/13% nitrogen \(7\.8% slow release\), 13% potash, 2% magnesium/);
    expect(orn.targets).toMatch(/no phosphate/i);
    expect(orn.rates.map(([rate]) => rate)).toEqual([
      'Waves beds: 0.75 lb / 100 sq ft',
      'Trees and larger shrubs: ½ lb / inch of trunk diameter',
      'Bag label: 1–1½ lb / 100 sq ft beds',
    ]);
    expect(orn.rates[0][1]).toMatch(/1,200 sq ft bed takes 9 lb/);
    expect(orn.rates[0][1]).toMatch(/0\.98 lb nitrogen per 1,000 sq ft/);
    expect(orn.rates[1][1]).toMatch(/Never more than 0\.75 lb per 100 sq ft of the area under it/);
    expect(orn.rates[2][1]).toMatch(/1\.3 lb nitrogen per 1,000 sq ft, over the county limit/);
    expect(orn.limits.join('\n')).toMatch(/spring and late fall, at least 5 months apart/);
    expect(orn.limits.join('\n')).toMatch(/No nitrogen or phosphorus fertilizer June 1 to Sept\. 30/);
    expect(orn.summary).toBe('0.75 lb / 100 sq ft beds · ½ lb / inch trunk');
  });

  test('Sequestar carries the symptom use, the three label doses and the oil rule', () => {
    const iron = products.sequestar;
    expect(iron.pending).toBeUndefined();
    expect(iron.targets).toMatch(/Iron chlorosis: yellow new leaves with green veins/);
    expect(iron.rates.map(([rate]) => rate)).toEqual([
      'Small shrubs: 2 oz each',
      'Large shrubs and trees: up to 2 oz / inch of trunk diameter',
      'Beds and groundcovers: up to 2 oz / 100 sq ft',
    ]);
    expect(iron.limits.join('\n')).toMatch(/Label direction for shrubs and trees: apply annually in the spring before the flush of growth, or when deficiency symptoms appear/);
    // The label's own direction is quoted; the entry states no "once a year per plant" cap of its own.
    expect(JSON.stringify(iron)).not.toMatch(/once a year|once per year|per year|per plant per/i);
    expect(iron.limits.join('\n')).toMatch(/Never tank-mix with oil/);
    expect(iron.program).toMatch(/only when iron chlorosis shows/);
  });

  test('both label links point at a PDF shipped with the client', () => {
    for (const key of ['f13013', 'sequestar']) {
      const url = products[key].url;
      expect(url).toMatch(/^\/labels\/.+\.pdf$/);
      expect(fs.existsSync(path.join(__dirname, '../../client/public', url))).toBe(true);
    }
  });
});

describe('palm-type table (owner 2026-10-23; every fact from UF/IFAS)', () => {
  const reference = require('../config/tree-shrub-field-guide.json');
  const { palmTypes } = reference;
  const byKey = Object.fromEntries(palmTypes.rows.map(row => [row.key, row]));

  test('one row per common SW Florida palm, plus other / not sure; every cell is filled', () => {
    expect(palmTypes.rows.map(row => row.key)).toEqual([
      'sabal', 'queen', 'royal', 'foxtail', 'christmas', 'pygmy', 'canary', 'date',
      'bismarck', 'washingtonia', 'coconut', 'areca', 'pindo', 'chinese-fan', 'other',
    ]);
    for (const row of palmTypes.rows) {
      expect(['yes', 'not listed', 'unknown']).toContain(row.lethalBronzing);
      expect(['yes', 'no', 'partly', 'unknown']).toContain(row.selfCleaning);
      expect(row.nutrients.length).toBeGreaterThan(0);
      expect(row.note.length).toBeGreaterThan(0);
    }
    expect(byKey.other).toMatchObject({ lethalBronzing: 'unknown', nutrients: 'unknown', selfCleaning: 'unknown' });
  });

  test('lethal bronzing column matches the UF PP163 host table', () => {
    const hosts = ['sabal', 'queen', 'christmas', 'pygmy', 'canary', 'date', 'bismarck', 'coconut', 'pindo', 'chinese-fan'];
    for (const key of hosts) expect({ key, lb: byKey[key].lethalBronzing }).toEqual({ key, lb: 'yes' });
    // Not on UF's 21-species list today, and the note never reads as immune (Codex
    // memo review 2026-10-24): "not currently listed as a confirmed host".
    for (const key of ['royal', 'foxtail', 'washingtonia', 'areca']) {
      expect({ key, lb: byKey[key].lethalBronzing }).toEqual({ key, lb: 'not listed' });
      expect(byKey[key].note).toMatch(/^Not currently listed as a confirmed host \(UF\)\. /);
    }
    expect(JSON.stringify(palmTypes)).not.toMatch(/Not a UF host/);
  });

  test('a host or a symptom calls for an assessment, never an automatic offer of the preventive', () => {
    expect(palmTypes.intro).toMatch(/which palms to assess for the lethal bronzing preventive/);
    expect(palmTypes.intro).toMatch(/Neither one alone is a reason to recommend the preventive/);
    expect(byKey.other.note).toMatch(/before you assess it for the preventive/);
    expect(JSON.stringify(palmTypes)).not.toMatch(/\boffer/i);
  });

  test('feeding goes through the soil first: nutrient injections only for a chronic deficiency (UF EP261)', () => {
    expect(palmTypes.feedingNote).toMatch(/feeding through the soil first/);
    expect(palmTypes.feedingNote).toMatch(/except for a chronic deficiency that soil feeding did not correct/);
    expect(palmTypes.feedingNote).toMatch(/permanent scar/);
    expect(palmTypes.sources.map(src => src.url)).toContain('https://edis.ifas.ufl.edu/publication/EP261');
  });

  test('one counting rule: a clump or a multi-trunk palm is one palm, sized by the whole clump', () => {
    expect(palmTypes.countNote).toMatch(/one palm for each planting spot/);
    expect(palmTypes.countNote).toMatch(/A clump or a multi-trunk palm .* counts as one palm, whatever the number of trunks/);
    expect(palmTypes.countNote).toMatch(/canopy of the whole clump/);
    expect(palmTypes.countNote).toMatch(/Palms planted apart count one each/);
  });

  test('says palm type changes neither the plan price nor the fertilizer, and cites UF sources', () => {
    expect(palmTypes.planNote).toMatch(/does not change the plan price or the fertilizer/);
    expect(palmTypes.planNote).toMatch(/all palm species/);
    expect(palmTypes.sources.length).toBeGreaterThanOrEqual(3);
    for (const src of palmTypes.sources) expect(src.url).toMatch(/^https:\/\/edis\.ifas\.ufl\.edu\/publication\/[A-Z]+\d+$/);
    expect(JSON.stringify(palmTypes)).not.toMatch(/\$\s?\d/);
  });

  test('the visit payload carries the table only where it carries the palm chart', () => {
    let withPalm = 0;
    for (const row of program.visits) {
      const guide = treeShrubFieldGuide(row);
      if (row.fieldGuide.palm) { withPalm += 1; expect(guide.palmTypes).toBe(palmTypes); } else expect(guide.palmTypes).toBeNull();
    }
    expect(withPalm).toBeGreaterThan(0);
  });
});

describe('soil drench, Green Garde root feeder, and NUTRIROOT reference rates', () => {
  const guide = require('../config/tree-shrub-field-guide.json');

  test('Merit 2F carries >=15 in DBH large-tree rate, bucket/FlowZone-only rule, and FL groundwater guard', () => {
    const { merit } = guide.products;
    expect(merit.rates.map(([r]) => r)).toContain('0.1–0.4 fl oz / inch of trunk diameter (trees ≥15 in DBH)');
    expect(merit.apply).toMatch(/10 gal of water per 1,000 sq ft/);
    expect(merit.limits.join(' ')).toMatch(/0\.59 fl oz per 1,000 sq ft/);
    expect(merit.limits.join(' ')).toMatch(/never apply DBH-dosed systemic insecticides from the 110-gal tank/i);
    expect(merit.limits.join(' ')).toMatch(/Florida sandy-soil groundwater advisory/i);
  });

  test('Zylam Liquid carries <24 in and >=24 in DBH tree drench rows and bucket/FlowZone-only guard', () => {
    const { zylam } = guide.products;
    expect(zylam.equipment).toContain('soil');
    expect(zylam.mixRates.find((r) => /ornamental trees/i.test(r.where))).toMatchObject({
      epa: '2217-937',
      dose: expect.stringMatching(/0\.18 to 0\.8 fl oz per inch DBH.*0\.4 to 0\.8 fl oz per inch DBH/),
    });
    expect(zylam.limits.join(' ')).toMatch(/never apply DBH-dosed soil drenches from the 110-gal tank/i);
  });

  test('Sequestar 6% Fe EDDHA carries same-day irrigation, blackout allowance, and red-stain bucket-only rule', () => {
    const { sequestar } = guide.products;
    expect(sequestar.apply).toMatch(/SAME DAY/i);
    expect(sequestar.limits.join(' ')).toMatch(/0-0-0 iron chelate.*June 1 to Sept\. 30/i);
    expect(sequestar.limits.join(' ')).toMatch(/never in 110-gal Tank #2/i);
  });

  test('Green Garde root feeder and NUTRIROOT carry verified rates plus June 1-Sept 30 blackout ban without entering monthly visits', () => {
    expect(guide.equipment.root_feeder).toMatchObject({
      model: '38919 + 4-hole tip 38901',
      detail: expect.stringMatching(/nutrients and root biostimulants only/i),
    });
    const { nutriroot } = guide.products;
    expect(nutriroot.equipment).toEqual(['soil', 'root_feeder']);
    expect(nutriroot.mixRates.every((r) => !r.perGallon && typeof r.dose === 'string')).toBe(true);
    expect(nutriroot.mixRates[1].dose).toMatch(/16 fl oz per gal water alone \(8 fl oz\/gal when tank-mixed\).*18 in on-center grid/i);
    expect(nutriroot.limits.join(' ')).toMatch(/June 1 to Sept\. 30/);
    expect(JSON.stringify(program.visits)).not.toMatch(/nutriroot/i);
  });
});
