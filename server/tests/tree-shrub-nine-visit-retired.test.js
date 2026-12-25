// The 9-visit tree & shrub plan is off new quotes (owner 2026-12-24). Quotes saved
// before that carry an unselected 9x row, and some a frozen page copy with a 9x card:
// they must still open, show 6 visits at the same price, accept, and book every visit.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  acceptedEstimateDataForSelection, buildPricingBundle, recurringTreeShrubRowAtRetiredCadence, retiredTreeShrubPlanSold, retiredTreeShrubRequoteNeeded,
} = require('../routes/estimate-public');
const { manualAcceptLockedRowRefusal } = require('../services/estimate-manual-acceptance');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { generateEstimate, priceTreeShrub } = require('../services/pricing-engine');
const { converterFollowUpSeedingPattern } = require('../services/estimate-converter');

const shrubTier = (key, visits, mo, selected) => ({ name: key, tier: key, v: visits, mo, ann: mo * 12, pa: (mo * 12) / visits, selected, isSelected: selected });
const LADDER = [shrubTier('standard', 6, 35, true), shrubTier('enhanced', 9, 48, false)];
const SHRUB = { name: 'Tree & Shrub', service: 'tree_shrub', mo: 35, monthly: 35, ann: 420, perTreatment: 70, visitsPerYear: 6 };
const PEST = { name: 'Pest Control', service: 'pest_control', mo: 40, monthly: 40, ann: 480, perTreatment: 120, visitsPerYear: 4 };

function savedQuote({ services = [SHRUB], ts = LADDER, discount = 0, monthly = 35, sendSnapshot } = {}) {
  const pest = services.includes(PEST);
  return {
    id: `estimate-${Math.random().toString(36).slice(2)}`,
    status: 'viewed', monthly_total: monthly, annual_total: monthly * 12, onetime_total: 0, waveguard_tier: 'Bronze',
    estimate_data: {
      result: {
        hasRecurring: true,
        recurring: { tier: 'Bronze', discount, monthlyTotal: monthly, annualAfterDiscount: monthly * 12, services },
        results: {
          ts,
          ...(pest ? { pestTiers: [
            { label: 'Quarterly', mo: 40, ann: 480, pa: 120, apps: 4, recommended: true },
            { label: 'Bi-Monthly', mo: 60, ann: 720, pa: 120, apps: 6 },
            { label: 'Monthly', mo: 80, ann: 960, pa: 80, apps: 12 },
          ] } : {}),
        },
        oneTime: { items: [], total: 0 },
      },
      ...(sendSnapshot ? { sendSnapshot } : {}),
    },
  };
}

const section = (bundle) => bundle.services.find((entry) => entry.key === 'tree_shrub');
const cards = (bundle) => section(bundle).frequencies.map(({ key, label, monthly }) => [key, label, monthly]);

describe('a saved 6x quote that carries an unselected 9x row', () => {
  test('opens with the one 6-visit card at the same price', async () => {
    const quote = savedQuote();
    const bundle = await buildPricingBundle(quote);
    expect(retiredTreeShrubRequoteNeeded(quote.estimate_data)).toBe(false);
    expect(bundle.quoteRequired).not.toBe(true);
    expect(bundle.frequencies.map(({ key, monthly, visitsPerYear }) => [key, monthly, visitsPerYear])).toEqual([['standard', 35, 6]]);
  });

  test('accepts, and passes the retired-plan check', async () => {
    const quote = savedQuote();
    const [selectedFrequency] = (await buildPricingBundle(quote)).frequencies;
    const { data } = acceptedEstimateDataForSelection(quote.estimate_data, { selectedFrequency });
    expect(recurringTreeShrubRowAtRetiredCadence(data)).toBe(false);
    expect(data.result.recurring.services[0]).toMatchObject({ serviceKey: 'tree_shrub_program', visitsPerYear: 6, monthly: 35 });
  });

  test.each([['fresh', false], ['frozen when it was sent', true]])('beside pest (%s page), shows only 6 visits and books all six', async (_label, frozen) => {
    const quote = savedQuote({ services: [PEST, SHRUB], monthly: 75 });
    if (frozen) {
      const combo = (pest, tier, monthly) => ({ key: `pest_control:${pest}|tree_shrub:${tier}`, selection: { pest_control: pest, tree_shrub: tier }, monthly, annual: monthly * 12 });
      const live = await buildPricingBundle(quote);
      quote.estimate_data.sendSnapshot = { pricingBundle: {
        ...live,
        serviceCadenceCombos: [combo('quarterly', 'standard', 75), combo('quarterly', 'enhanced', 88),
          combo('bi_monthly', 'standard', 95), combo('bi_monthly', 'enhanced', 108), combo('monthly', 'standard', 115), combo('monthly', 'enhanced', 128)],
      } };
    }
    const bundle = await buildPricingBundle(quote);
    expect(Boolean(bundle.snapshotHit)).toBe(frozen);
    expect(cards(bundle)).toEqual([['standard', 'Bi-monthly (6 visits)', 35]]);
    expect(bundle.serviceCadenceCombos.map(({ key, monthly }) => [key, monthly])).toEqual([
      ['pest_control:quarterly|tree_shrub:standard', 75], ['pest_control:bi_monthly|tree_shrub:standard', 95], ['pest_control:monthly|tree_shrub:standard', 115],
    ]);

    // The page sends the shrub choice back, which is what stamps the 6-visit schedule on the saved row.
    const { data } = acceptedEstimateDataForSelection(quote.estimate_data, {
      selectedFrequency: bundle.frequencies[0],
      selectedCombo: bundle.serviceCadenceCombos[0],
      serviceCadences: { tree_shrub: section(bundle).defaultFrequencyKey },
      recurringSvcList: [PEST, SHRUB],
    });
    const row = data.result.recurring.services.find((svc) => svc.service === 'tree_shrub');
    expect(row).toMatchObject({ serviceKey: 'tree_shrub_program', frequency: 'bi_monthly', visitsPerYear: 6, monthly: 35 });
    expect(recurringTreeShrubRowAtRetiredCadence(data)).toBe(false);
    // Booked beside quarterly pest, the shrub visits still repeat every two months.
    expect(converterFollowUpSeedingPattern(row, { service_type: 'Tree & Shrub' }, 'quarterly')).toBe('bimonthly');
  });
});

test('on a frozen page, lawn keeps its 9-visit card and its combinations beside a 6x shrub plan', async () => {
  const LAWN = { name: 'Lawn Care', service: 'lawn_care', mo: 60, monthly: 60, ann: 720, perTreatment: 80, visitsPerYear: 9 };
  const quote = savedQuote({ services: [PEST, LAWN, SHRUB], monthly: 135 });
  quote.estimate_data.result.results.lawn = [
    { name: '9x applications/yr', v: 9, mo: 60, pa: 80, ann: 720, recommended: true }, { name: '12x applications/yr', v: 12, mo: 90, pa: 90, ann: 1080 },
  ];
  const live = await buildPricingBundle(quote);
  const nine = live.serviceCadenceCombos.map((combo) => ({ ...combo, key: combo.key.replace(':standard', ':enhanced'), monthly: combo.monthly + 13, selection: { ...combo.selection, tree_shrub: 'enhanced' } }));
  quote.estimate_data.sendSnapshot = { pricingBundle: { ...live, serviceCadenceCombos: [...live.serviceCadenceCombos, ...nine] } };
  const bundle = await buildPricingBundle(quote);
  expect(bundle.snapshotHit).toBe(true);
  expect(bundle.services.find((entry) => entry.key === 'lawn_care').frequencies.map((card) => [card.key, card.visitsPerYear])).toEqual([['enhanced', 9], ['premium', 12]]);
  expect(cards(bundle)).toEqual([['standard', 'Bi-monthly (6 visits)', 35]]);
  expect(bundle.serviceCadenceCombos.map(({ key, monthly }) => [key, monthly])).toEqual(live.serviceCadenceCombos.map(({ key, monthly }) => [key, monthly]));
  expect(bundle.serviceCadenceCombos.map((combo) => combo.selection)).toContainEqual({ pest_control: 'quarterly', lawn_care: 'enhanced', tree_shrub: 'standard' });
});

describe('a saved quote where 9 visits was the plan sold', () => {
  const NINE = { ...SHRUB, mo: 48, monthly: 48, ann: 576, perTreatment: 64, visitsPerYear: 9 };
  const BARE = { name: 'Tree & Shrub', service: 'tree_shrub' };
  const frozenCard = (key, visitsPerYear, monthly) => ({ key, label: key, serviceCategory: 'tree_shrub', monthly, annual: monthly * 12, visitsPerYear, billingFrequencyKey: 'monthly', included: [], addOns: [] });
  const FROZEN_SIX = frozenCard('standard', 6, 35);
  const FROZEN_NINE = frozenCard('enhanced', 9, 48);
  const frozenPage = (frequencies) => ({ pricingBundle: { frequencies, services: [], source: 'send_snapshot' } });
  const nineLadder = [shrubTier('standard', 6, 35, false), shrubTier('enhanced', 9, 48, true)];
  const shrubKeysShown = (bundle) => [
    ...bundle.frequencies.map((card) => card.key), ...bundle.services.flatMap((entry) => (entry.frequencies || []).map((card) => card.key)),
    ...(bundle.serviceCadenceCombos || []).map((combo) => combo.selection.tree_shrub),
  ];
  const UNPICKED = nineLadder.map((row) => ({ ...row, selected: false, isSelected: false }));
  test.each([
    ['with a 6x row beside it', { services: [NINE], ts: nineLadder, monthly: 48 }],
    ['alone', { services: [NINE], ts: [nineLadder[1]], monthly: 48 }],
    ['when only its price says so', { services: [{ name: 'Tree & Shrub', service: 'tree_shrub', mo: 48 }], ts: [shrubTier('standard', 6, 35), shrubTier('enhanced', 9, 48)], monthly: 48 }],
    ['with no tier rows', { services: [NINE], ts: [], monthly: 48 }],
    ['when only the tier row says so', { services: [{ name: 'Tree & Shrub', service: 'tree_shrub', mo: 48 }], ts: nineLadder, monthly: 48 }],
    ['when only a tier field on the plan row says so', { services: [{ name: 'Tree & Shrub', service: 'tree_shrub', tier: 'enhanced' }], ts: LADDER }],
    ['when that field is spelled 9x', { services: [{ name: 'Tree & Shrub', service: 'tree_shrub', selectedTier: '9x' }], ts: LADDER }],
    ['when only the plan total matches the 9x price', { services: [BARE], ts: UNPICKED, monthly: 48 }],
    ['when the frozen page has only a 9x card', { services: [BARE], ts: [], sendSnapshot: frozenPage([FROZEN_NINE]) }],
    ['when the frozen page has both cards and the price is the 9x one', { services: [{ ...BARE, mo: 48 }], ts: [], monthly: 48, sendSnapshot: frozenPage([FROZEN_SIX, FROZEN_NINE]) }],
    ['when the frozen page marks 9x as the choice', { services: [BARE], ts: [], monthly: 0, sendSnapshot: frozenPage([FROZEN_SIX, { ...FROZEN_NINE, selected: true }]) }],
    ['when only its catalog key in the service field says so', { services: [{ name: 'Tree & Shrub', service: 'tree_shrub_6week' }], ts: LADDER }],
    ['when its label says Enhanced', { services: [{ name: 'Tree & Shrub Care (Enhanced)', service: 'tree_shrub' }], ts: LADDER }],
    ['when its label says every 42 days', { services: [{ name: 'Tree & Shrub every 42 days', service: 'tree_shrub' }], ts: LADDER }],
    ['when the frozen page has only a 9x card and the saved rows pick nothing', { services: [{ ...BARE, mo: 40 }], ts: UNPICKED, monthly: 40, sendSnapshot: frozenPage([FROZEN_NINE]) }],
    ['when only the frozen combinations say so', { services: [PEST, BARE], ts: UNPICKED, monthly: 88, sendSnapshot: { pricingBundle: { frequencies: [], services: [], serviceCadenceCombos: [{ key: 'pest_control:quarterly|tree_shrub:enhanced', selection: { pest_control: 'quarterly', tree_shrub: 'enhanced' }, monthly: 88 }] } } }],
  ])('needs a new quote %s, on the page and from staff', async (_label, shape) => {
    const quote = savedQuote(shape);
    expect(retiredTreeShrubRequoteNeeded(quote.estimate_data)).toBe(true);
    const bundle = await buildPricingBundle(quote);
    expect(bundle.quoteRequired).toBe(true);
    expect(shrubKeysShown(bundle)).not.toContain('enhanced');
    expect(retiredTreeShrubPlanSold(quote.estimate_data)).toBe(true);
    expect(manualAcceptLockedRowRefusal({ ...quote, customer_id: 'customer-1' })).toMatchObject({ statusCode: 409, message: expect.stringMatching(/6x or 4x/) });
  });

  test.each([
    ['the plan total', (data) => { data.result.recurring.grandTotal = 48; }],
    ['the yearly plan total', (data) => { data.result.recurring.annualAfterDiscount = 576; }],
    ['the second-year monthly total', (data) => { data.result.totals = { year2mo: 48 }; }],
    ['the default on the frozen page', (data) => { data.sendSnapshot.pricingBundle.services = [{ key: 'tree_shrub', defaultFrequencyKey: 'enhanced', frequencies: [FROZEN_SIX, FROZEN_NINE] }]; }],
  ])('needs a new quote when only %s says 9 visits', async (_label, stamp) => {
    const quote = savedQuote({ services: [BARE], ts: [], monthly: 0, sendSnapshot: frozenPage([FROZEN_SIX, FROZEN_NINE]) });
    stamp(quote.estimate_data);
    expect(retiredTreeShrubRequoteNeeded(quote.estimate_data)).toBe(true);
    expect((await buildPricingBundle(quote)).quoteRequired).toBe(true);
  });

  test('a one-time quote is left alone when shrubs are unticked and the form still holds the old 9x pick', () => {
    const data = { inputs: { svcTs: false, svcOnetimePest: true, tsTier: 'enhanced' }, result: { recurring: { services: [] }, oneTime: { items: [{ service: 'one_time_pest', name: 'One-time pest', price: 199 }], total: 199 } } };
    expect(retiredTreeShrubRequoteNeeded(data)).toBe(false);
    expect(retiredTreeShrubPlanSold(data)).toBe(false);
  });

  test.each([
    ['the staff builder request', { engineRequest: { options: { treeShrubTier: 'enhanced' } } }],
    ['the engine inputs', { engineInputs: { services: { treeShrub: { tier: 'enhanced' } } } }],
    ['the builder form', { inputs: { svcTs: true, tsTier: 'enhanced' } }],
  ])('needs a new quote when the plan row says nothing and %s asked for 9x', async (_label, saved) => {
    const quote = savedQuote({ services: [{ ...BARE, mo: 48 }], ts: [], monthly: 48 });
    Object.assign(quote.estimate_data, saved);
    expect(retiredTreeShrubRequoteNeeded(quote.estimate_data)).toBe(true);
    expect(retiredTreeShrubPlanSold(quote.estimate_data)).toBe(true);
    // A row that says 6 visits is what was sold, whatever the form once held.
    quote.estimate_data.result.recurring.services = [SHRUB];
    expect(retiredTreeShrubRequoteNeeded(quote.estimate_data)).toBe(false);
  });

  test("the engine's own 9x line needs a new quote even when the plan row says nothing", () => {
    const quote = savedQuote({ services: [{ ...BARE, mo: 48 }], ts: [], monthly: 48 });
    quote.estimate_data.result.lineItems = [{ service: 'tree_shrub', tier: 'enhanced', frequency: 9, monthly: 48 }];
    expect(retiredTreeShrubRequoteNeeded(quote.estimate_data)).toBe(true);
  });

  test('an older frozen page whose cards name no service still drops the 9x card', async () => {
    const old = ({ serviceCategory, ...card }) => ({ ...card, included: [{ key: `tree_shrub_${card.key}`, label: 'tree & shrub program' }] });
    const bundle = await buildPricingBundle(savedQuote({ ts: [], sendSnapshot: frozenPage([old(FROZEN_SIX), old(FROZEN_NINE)]) }));
    expect(bundle.quoteRequired).toBe(false);
    expect(shrubKeysShown(bundle)).toEqual(expect.arrayContaining(['standard']));
    expect(shrubKeysShown(bundle)).not.toContain('enhanced');
  });

  test('saved inputs that ask for 9x, with no priced rows, need a new quote', () => {
    expect(retiredTreeShrubRequoteNeeded({ engineInputs: { services: { treeShrub: { tier: 'enhanced' } } } })).toBe(true);
    expect(retiredTreeShrubRequoteNeeded({ engineInputs: { services: { treeShrub: { tier: 'standard' } } } })).toBe(false);
  });

  test.each([
    ['a 6x quote with a 9x row beside it', { }],
    ['a 6x quote whose frozen page has both cards', { ts: [], sendSnapshot: frozenPage([FROZEN_SIX, FROZEN_NINE]) }],
    ['a quote whose shrubs were taken off', { services: [PEST], ts: nineLadder, monthly: 40 }],
  ])('leaves %s alone', (_label, shape) => {
    const quote = savedQuote(shape);
    expect(retiredTreeShrubRequoteNeeded(quote.estimate_data)).toBe(false);
    expect(retiredTreeShrubPlanSold(quote.estimate_data)).toBe(false);
    expect(manualAcceptLockedRowRefusal({ ...quote, customer_id: 'customer-1' })).toBeNull();
  });

  test.each([
    { visitsPerYear: 9 }, { visits_per_year: 9 }, { frequency: 'every_6_weeks' }, { tier: 'enhanced' }, { serviceKey: 'tree_shrub_6week' },
    { name: 'Every 6 Weeks Tree & Shrub Care Service' }, { name: 'Tree & Shrub Care (9 visits)' }, { name: 'Tree & Shrub Care, 9x applications/yr' }, { frequency: 9 },
  ])('the accept check refuses %j', (row) => {
    expect(recurringTreeShrubRowAtRetiredCadence({ recurring: { services: [{ name: 'Tree & Shrub', service: 'tree_shrub', ...row }] } })).toBe(true);
  });
});

test('a new shrub quote carries 6 visits only, and old 9x data still prices', () => {
  const property = { homeSqFt: 2000, lotSqFt: 9000, stories: 1, estimatedBedAreaSf: 1400, bedArea: 1400, features: { treeCount: 3, access: 'easy' } };
  const mapped = mapV1ToLegacyShape(generateEstimate({ ...property, services: { treeShrub: {} } }));
  expect(mapped.results.ts.map((row) => [row.tier, row.v])).toEqual([['standard', 6]]);
  expect(priceTreeShrub(property, { tier: 'enhanced' })).toMatchObject({ tier: 'enhanced', frequency: 9 });
});

test('lawn keeps its 9-visit plan', () => {
  const lawn = { name: 'Lawn Care', service: 'lawn_care', visitsPerYear: 9, tier: 'enhanced', frequency: 'every_6_weeks' };
  expect(recurringTreeShrubRowAtRetiredCadence({ recurring: { services: [lawn] } })).toBe(false);
});

describe('20261224220000 the 9-visit catalog row stops being bookable', () => {
  const migration = require('../models/migrations/20261224220000_tree_shrub_retire_6week');
  const fakeKnex = (rows, { table = true, column = true } = {}) => Object.assign(
    () => ({ where: ({ service_key: key }) => ({ update: async (patch) => rows.filter((row) => row.service_key === key).forEach((row) => Object.assign(row, patch)) }) }),
    { schema: { hasTable: async () => table, hasColumn: async () => column }, fn: { now: () => 'NOW' } },
  );
  const row = (serviceKey) => ({ service_key: serviceKey, is_active: true, customer_visible: true, booking_enabled: true, public_quote_selectable: true });

  test('only that row changes; it stays active and visible, and down() puts it back', async () => {
    const rows = [row('tree_shrub_6week'), row('tree_shrub_program'), row('lawn_care_6week')];
    await migration.up(fakeKnex(rows));
    expect(rows[0]).toMatchObject({ is_active: true, customer_visible: true, booking_enabled: false, public_quote_selectable: false });
    expect(rows.slice(1)).toEqual([row('tree_shrub_program'), row('lawn_care_6week')]);
    await migration.down(fakeKnex(rows));
    expect(rows[0]).toMatchObject({ booking_enabled: true, public_quote_selectable: true });
  });

  test('a database without the table or the columns is left alone', async () => {
    const rows = [row('tree_shrub_6week')];
    await migration.up(fakeKnex(rows, { table: false }));
    await migration.up(fakeKnex(rows, { column: false }));
    expect(rows).toEqual([row('tree_shrub_6week')]);
  });
});

describe('20261224220010 the Settings note stops calling 9x a live upsell', () => {
  const note = require('../models/migrations/20261224220010_ts_material_rates_retire_9x_note');
  const fakeKnex = (row, audits) => Object.assign(
    (table) => ({
      where: () => ({ forUpdate: () => ({ first: async () => row }), update: async ({ data }) => { row.data = data; } }),
      insert: async (entry) => audits.push({ table, ...entry }),
    }),
    { schema: { hasTable: async () => true }, fn: { now: () => 'NOW' } },
  );

  test('only the words change, with an audit row, and down() restores them', async () => {
    const audits = [];
    const row = { data: { fixed: 15, per_tree: 4, enhanced_factor: 1.25, note: note.OLD_NOTE } };
    await note.up(fakeKnex(row, audits));
    expect(JSON.parse(row.data)).toEqual({ fixed: 15, per_tree: 4, enhanced_factor: 1.25, note: note.NEW_NOTE });
    expect(note.NEW_NOTE).toMatch(/Enhanced 9x is RETIRED for new sales/);
    expect(audits).toEqual([expect.objectContaining({ table: 'pricing_config_audit', config_key: 'ts_material_rates' })]);
    await note.down(fakeKnex(row, audits));
    expect(JSON.parse(row.data).note).toBe(note.OLD_NOTE);
  });

  test('a note an admin rewrote is left alone', async () => {
    const audits = [];
    const row = { data: { fixed: 15, note: 'my own words' } };
    await note.up(fakeKnex(row, audits));
    expect(row.data).toEqual({ fixed: 15, note: 'my own words' });
    expect(audits).toEqual([]);
  });
});
