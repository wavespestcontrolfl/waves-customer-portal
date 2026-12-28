// T&S Fast Complete context: eligibility reasons, per-product compliance
// flags, month products with last-visit amounts, last visit, and the rotation /
// palm-spacing warnings. Synthetic data; a table-keyed fake knex (filters are
// not interpreted — the SQL scoping is exercised by the Postgres lane).
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/photos', () => ({
  getViewUrl: jest.fn(async (key, ttl) => `https://signed.example.test/${key}?ttl=${ttl}`),
}));
jest.mock('../services/service-completion-profiles', () => ({
  resolveCompletionProfileForScheduledService: jest.fn(),
}));
// The live recurring rows the joint mosquito flag reads; the ownership classifier stays real.
jest.mock('../services/waveguard-existing-services', () => ({
  ...jest.requireActual('../services/waveguard-existing-services'),
  loadLiveRecurringObligationRows: jest.fn(async () => []),
}));

// The visit's property scope is a database walk of its own (lawn-assessment-history); here it is the visit's stamped property.
// The reviewed-area reader (reviewedAreas) and the area gate stay real.
jest.mock('../services/property-service-areas', () => ({
  ...jest.requireActual('../services/property-service-areas'),
  resolveVisitPropertyId: jest.fn(async (visit) => visit.property_id || null),
}));

const { resolveCompletionProfileForScheduledService } = require('../services/service-completion-profiles');
const { loadLiveRecurringObligationRows } = require('../services/waveguard-existing-services');
const PhotoService = require('../services/photos');
const logger = require('../services/logger');
const {
  buildTreeShrubFastContext,
  treeShrubFastIneligibleReason,
  treeShrubProductFlags,
  buildTreeShrubWarnings,
  lastAmountsByProduct,
  buildLastVisit,
  buildLastPalms,
} = require('../services/tree-shrub-fast-context');

const TS_PROFILE = { category: 'tree_shrub', serviceKey: 'tree_shrub_program', findingsType: 'tree_shrub', projectBacked: false, requiresProject: false, companions: [] };

const visit = (extra = {}) => ({
  id: 'visit-1', customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Tree & Shrub Care',
  service_id: 'cat-1', scheduled_date: '2026-10-01', status: 'confirmed', visit_id: null,
  cust_address_line1: '100 Example Court', cust_city: 'Bradenton', cust_state: 'FL', cust_zip: '34201',
  ...extra,
});

// Rows the fake serves per table name. A value that is an Error rejects.
function fakeKnex(tables) {
  const calls = [];
  const knex = jest.fn((table) => {
    const data = tables[table];
    const chain = {};
    for (const m of ['where', 'whereNot', 'whereIn', 'whereNull', 'whereNotNull', 'whereRaw', 'whereNotExists', 'leftJoin', 'join', 'orderBy', 'limit', 'select']) chain[m] = (...args) => { calls.push([table, m, ...args]); return chain; };
    const settle = () => (data instanceof Error ? Promise.reject(data) : Promise.resolve(Array.isArray(data) ? data : []));
    chain.first = async () => {
      if (data instanceof Error) throw data;
      return Array.isArray(data) ? data[0] : data;
    };
    chain.then = (resolve, reject) => settle().then(resolve, reject);
    chain.catch = (reject) => settle().catch(reject);
    return chain;
  });
  knex.raw = (sql) => ({ sql });
  knex.calls = calls;
  return knex;
}

const cat = (id, name, extra = {}) => ({ id, name, category: null, active_ingredient: null, moa_group: null, ...extra });

describe('treeShrubFastIneligibleReason', () => {
  const knex = (visitRow) => fakeKnex({ service_visits: visitRow });

  test('an eligible visit has no reason', async () => {
    expect(await treeShrubFastIneligibleReason(visit(), TS_PROFILE, knex())).toBeNull();
  });
  test('a lookup failure and a non-T&S profile are reasons', async () => {
    expect(await treeShrubFastIneligibleReason(visit(), null, knex())).toBe('profile_unavailable');
    expect(await treeShrubFastIneligibleReason(visit(), { ...TS_PROFILE, findingsType: 'pest' }, knex())).toBe('not_tree_shrub');
    expect(await treeShrubFastIneligibleReason(visit(), { ...TS_PROFILE, findingsType: null }, knex())).toBe('not_tree_shrub');
  });
  test('project-backed profiles are ineligible', async () => {
    expect(await treeShrubFastIneligibleReason(visit(), { ...TS_PROFILE, projectBacked: true }, knex())).toBe('project_backed');
    expect(await treeShrubFastIneligibleReason(visit(), { ...TS_PROFILE, requiresProject: true }, knex())).toBe('project_backed');
  });
  test('the retired lawn + T&S companion path is ineligible', async () => {
    expect(await treeShrubFastIneligibleReason(visit(), { ...TS_PROFILE, companions: [{ type: 'lawn', delivery: 'auto_send' }] }, knex())).toBe('has_companions');
  });
  test('a live visit group, or an orphaned pointer, is ineligible; a dissolved one is not', async () => {
    expect(await treeShrubFastIneligibleReason(visit({ visit_id: 'v' }), TS_PROFILE, knex({ status: 'open' }))).toBe('grouped_visit');
    expect(await treeShrubFastIneligibleReason(visit({ visit_id: 'v' }), TS_PROFILE, knex(undefined))).toBe('grouped_visit');
    expect(await treeShrubFastIneligibleReason(visit({ visit_id: 'v' }), TS_PROFILE, knex({ status: 'dissolved' }))).toBeNull();
  });
  test.each(['completed', 'cancelled', 'skipped', 'no_show', 'incomplete', 'rescheduled'])('terminal status %s is ineligible', async (status) => {
    expect(await treeShrubFastIneligibleReason(visit({ status }), TS_PROFILE, knex())).toBe('terminal_status');
  });
  test.each(['pending', 'confirmed', 'en_route', 'on_site'])('live status %s is eligible', async (status) => {
    expect(await treeShrubFastIneligibleReason(visit({ status }), TS_PROFILE, knex())).toBeNull();
  });
});

describe('treeShrubProductFlags', () => {
  const ctx = { serviceDate: '2026-07-10', zone: 'manatee_parrish' };
  test('N/P fertilizer is blackout in summer for a blackout zone, never otherwise', () => {
    const fert = cat('f', 'LESCO 13-0-13 60% PolyPlus Landscape');
    expect(treeShrubProductFlags(fert, ctx).npBlackout).toBe(true);
    expect(treeShrubProductFlags(fert, { ...ctx, serviceDate: '2026-10-01' }).npBlackout).toBe(false);
    expect(treeShrubProductFlags(fert, { ...ctx, zone: 'north_port' }).npBlackout).toBe(false);
    // A structured 0-N 0-P analysis wins over a fertilizer category, as at /complete.
    const zeroNp = cat('s', 'Summer Blend', { category: 'fertilizer', fertilizer_analysis: { n: 0, p: 0, k: 16 } });
    expect(treeShrubProductFlags(zeroNp, ctx).npBlackout).toBe(false);
    expect(treeShrubProductFlags(cat('k', 'Kontos Insecticide/Miticide'), ctx).npBlackout).toBe(false);
  });
  test('an N/P-free blend is not blackout', () => {
    expect(treeShrubProductFlags(cat('z', 'LESCO 0-0-16 Summer Blend'), ctx).npBlackout).toBe(false);
  });
  test('insect products and the rotation-logged families carry the closeout classifiers', () => {
    const kontos = treeShrubProductFlags(cat('k', 'Kontos Insecticide/Miticide', { category: 'insecticide' }), ctx);
    expect(kontos).toMatchObject({ insectFamily: true, needsIracFrac: true, injection: false });
    const kphite = treeShrubProductFlags(cat('p', 'KPHITE 7LP Systemic Fungicide', { category: 'fungicide' }), ctx);
    expect(kphite).toMatchObject({ insectFamily: false, needsIracFrac: true });
    const cytogro = treeShrubProductFlags(cat('c', 'Cytogro Liquid Biostimulant'), ctx);
    expect(cytogro).toMatchObject({ insectFamily: false, needsIracFrac: false, npBlackout: false, injection: false });
  });
  test('a category-only insecticide row is still the insect family', () => {
    expect(treeShrubProductFlags(cat('x', 'House Brand Spray', { category: 'insecticide' }), ctx).insectFamily).toBe(true);
  });
  test('a catalog IRAC group alone requires the rotation log', () => {
    expect(treeShrubProductFlags(cat('g', 'Unlabeled Product', { irac_group: '28' }), ctx).needsIracFrac).toBe(true);
  });
  test('injection products are flagged', () => {
    expect(treeShrubProductFlags(cat('i', 'Arborjet IMA-jet'), ctx).injection).toBe(true);
  });
});

describe('buildTreeShrubWarnings', () => {
  const visitDate = '2026-10-01';
  const kontos = cat('kontos', 'Kontos Insecticide/Miticide', { irac_group: '23' });
  const mainspring = cat('mainspring', 'Mainspring GNL Insecticide', { irac_group: '28' });
  const kphite = cat('kphite', 'KPHITE 7LP Systemic Fungicide', { frac_group: 'P07' });
  const palm = cat('palm', 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)', { category: 'fertilizer' });
  const orn = cat('orn', 'LESCO 13-0-13 60% PolyPlus Landscape', { category: 'fertilizer' });
  const plain = cat('plain', 'Cytogro Liquid Biostimulant');
  const catalogRows = [kontos, mainspring, kphite, palm, orn, plain];

  const app = (daysAgo, row, extra = {}) => ({
    application_date: new Date(Date.UTC(2026, 9, 1 - daysAgo)).toISOString().slice(0, 10),
    product_id: row.id, product_name: row.name, category: row.category, active_ingredient: null,
    irac_group: row.irac_group ?? null, frac_group: row.frac_group ?? null, moa_group: row.moa_group ?? null,
    analysis_n: null, analysis_p: null, history_moa_group: null, ...extra,
  });

  test('no history, no warnings', () => {
    expect(buildTreeShrubWarnings({ catalogRows, applications: [], visitDate })).toEqual([]);
  });

  test('the same IRAC group within 60 days warns with the product name and days ago', () => {
    const warnings = buildTreeShrubWarnings({ catalogRows, applications: [app(21, kontos)], visitDate });
    expect(warnings).toEqual([{
      type: 'rotation', productId: 'kontos', productName: 'Kontos Insecticide/Miticide', group: 'IRAC 23',
      daysAgo: 21, appliedProductName: 'Kontos Insecticide/Miticide', appliedOn: '2026-09-10',
    }]);
  });

  test('the window is inclusive at 60 days and silent at 61; a different group never warns', () => {
    expect(buildTreeShrubWarnings({ catalogRows, applications: [app(60, kontos)], visitDate })).toHaveLength(1);
    expect(buildTreeShrubWarnings({ catalogRows, applications: [app(61, kontos)], visitDate })).toEqual([]);
    expect(buildTreeShrubWarnings({ catalogRows, applications: [app(10, mainspring)], visitDate }).map((w) => w.productId)).toEqual(['mainspring']);
  });

  test('a different product in the same group warns the candidate, naming what was applied', () => {
    const sibling = cat('sib', 'Another IRAC 23 Product', { irac_group: '23' });
    const warnings = buildTreeShrubWarnings({ catalogRows, applications: [app(5, sibling)], visitDate });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ productId: 'kontos', appliedProductName: 'Another IRAC 23 Product', daysAgo: 5 });
  });

  test('the most recent matching application is the one named', () => {
    const warnings = buildTreeShrubWarnings({ catalogRows, applications: [app(40, kontos), app(12, kontos)], visitDate });
    expect(warnings[0].daysAgo).toBe(12);
  });

  test('a ledger row with no catalog row falls back to its own moa_group', () => {
    const legacy = cat('legacy', 'Legacy Product', { moa_group: 'Group 3A' });
    const candidate = cat('cand', 'Candidate', { moa_group: '3A' });
    const warnings = buildTreeShrubWarnings({
      catalogRows: [candidate],
      applications: [app(9, legacy, { product_id: null, product_name: null, moa_group: null, history_moa_group: 'Group 3A' })],
      visitDate,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ type: 'rotation', productId: 'cand', group: 'MOA 3A' });
  });

  test('a combination product shares each of its groups: IRAC 28+4A warns a group-28 candidate', () => {
    const acelepryn = cat('acx', 'Acelepryn Xtra', { irac_group: '28+4A' });
    const warnings = buildTreeShrubWarnings({ catalogRows, applications: [app(14, acelepryn)], visitDate });
    expect(warnings).toEqual([expect.objectContaining({ type: 'rotation', productId: 'mainspring', group: 'IRAC 28', appliedProductName: 'Acelepryn Xtra' })]);
  });

  test('a single-group application warns a combination candidate on the shared group', () => {
    const temprid = cat('tfx', 'Temprid FX', { category: 'insecticide', moa_group: 'Group 3A + 4A' });
    const bifen = cat('bif', 'Bifenthrin', { category: 'insecticide', moa_group: 'Group 3A' });
    const warnings = buildTreeShrubWarnings({ catalogRows: [temprid], applications: [app(7, bifen)], visitDate });
    expect(warnings).toEqual([expect.objectContaining({ productId: 'tfx', group: 'IRAC 3A' })]);
  });

  test('moa_group takes its family from the category: a herbicide group 3 never matches a fungicide group 3', () => {
    const snapshot = cat('snap', 'Snapshot 2.5TG', { category: 'herbicide', moa_group: 'Group 3 + 29' });
    const headway = cat('head', 'Headway Fungicide', { category: 'fungicide', moa_group: 'Group 11 + 3' });
    const pillar = cat('pil', 'Pillar G Intrinsic', { category: 'fungicide', moa_group: 'Group 11 + 3' });
    expect(buildTreeShrubWarnings({ catalogRows: [snapshot], applications: [app(5, headway)], visitDate })).toEqual([]);
    expect(buildTreeShrubWarnings({ catalogRows: [pillar], applications: [app(5, headway)], visitDate }))
      .toEqual([expect.objectContaining({ productId: 'pil', group: 'FRAC 11, FRAC 3' })]);
  });

  test('a combination herbicide shares its secondary HRAC group', () => {
    const celsius = cat('cel', 'Celsius WG', { category: 'herbicide', hrac_group: '2', hrac_group_secondary: '4' });
    const speedzone = cat('spz', 'SpeedZone Southern', { category: 'herbicide', hrac_group: '4' });
    expect(buildTreeShrubWarnings({ catalogRows: [speedzone], applications: [app(6, celsius, { hrac_group: '2', hrac_group_secondary: '4' })], visitDate }))
      .toEqual([expect.objectContaining({ productId: 'spz', group: 'HRAC 4' })]);
  });

  test('an unlinked ledger row keeps its own category, so its moa_group keeps its family', () => {
    const snapshot = cat('snap', 'Snapshot 2.5TG', { category: 'herbicide', moa_group: 'Group 3 + 29' });
    const fungicideRow = { product_id: null, product_name: null, category: 'fungicide', moa_group: null, history_moa_group: 'Group 3' };
    expect(buildTreeShrubWarnings({ catalogRows: [snapshot], applications: [app(5, cat('x', 'x'), fungicideRow)], visitDate })).toEqual([]);
  });

  test('an unlinked palm fertilizer application (named through its service product) still warns on spacing', () => {
    const palmCandidate = cat('palm', 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)', { category: 'fertilizer' });
    const unlinked = {
      application_date: '2026-08-12', product_id: null, category: 'fertilizer',
      product_name: 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)', moa_group: null, history_moa_group: null,
    };
    expect(buildTreeShrubWarnings({ catalogRows: [palmCandidate], applications: [unlinked], visitDate }))
      .toEqual([expect.objectContaining({ type: 'palm_fertilizer_spacing', productId: 'palm', daysAgo: 50 })]);
  });

  test('an IRAC code never matches a FRAC code of the same text', () => {
    const fungicide = cat('fung', 'Some Fungicide', { frac_group: '23' });
    expect(buildTreeShrubWarnings({ catalogRows: [fungicide], applications: [app(5, kontos)], visitDate })).toEqual([]);
  });

  test('a palm fertilizer within three months warns on palm fertilizer candidates only', () => {
    const warnings = buildTreeShrubWarnings({ catalogRows, applications: [app(70, palm)], visitDate });
    expect(warnings).toEqual([{
      type: 'palm_fertilizer_spacing', productId: 'palm', productName: palm.name, windowDays: 92,
      daysAgo: 70, appliedProductName: palm.name, appliedOn: '2026-07-23',
    }]);
    // Day 76 is still inside three calendar months (the full form agrees).
    expect(buildTreeShrubWarnings({ catalogRows, applications: [app(76, palm)], visitDate })).toHaveLength(1);
    // Three full calendar months later (2026-07-01 → 2026-10-01) it is due again.
    expect(buildTreeShrubWarnings({ catalogRows, applications: [app(92, palm)], visitDate })).toEqual([]);
  });

  test('an ornamental (non-palm) fertilizer does not trigger the palm spacing warning', () => {
    expect(buildTreeShrubWarnings({ catalogRows, applications: [app(10, orn)], visitDate })).toEqual([]);
  });

  test('applications dated after the visit are ignored', () => {
    expect(buildTreeShrubWarnings({ catalogRows, applications: [app(-3, kontos)], visitDate })).toEqual([]);
  });
});

describe('lastAmountsByProduct', () => {
  test('the most recent actual amount per product wins; blank / zero / unitless rows are not amounts', () => {
    const history = [
      { service_date: '2026-09-01', products: [
        { product_id: 'a', total_amount: '0', amount_unit: 'oz' },
        { product_id: 'b', total_amount: '3', amount_unit: '' },
        { product_id: 'c', total_amount: '4.5', amount_unit: 'lb' },
      ] },
      { service_date: new Date('2026-06-01T00:00:00Z'), products: [
        { product_id: 'a', total_amount: '2', amount_unit: 'oz' },
        { product_id: 'c', total_amount: '9', amount_unit: 'lb' },
        { product_id: null, total_amount: '1', amount_unit: 'oz' },
      ] },
    ];
    const map = lastAmountsByProduct(history);
    expect(map.get('a')).toEqual({ totalAmount: 2, amountUnit: 'oz', serviceDate: '2026-06-01' });
    expect(map.has('b')).toBe(false);
    expect(map.get('c')).toEqual({ totalAmount: 4.5, amountUnit: 'lb', serviceDate: '2026-09-01' });
    expect(map.size).toBe(2);
  });
});

describe('per-area rate units never pre-fill', () => {
  test('a lb/1000sf row is skipped and an older real amount is used', () => {
    const history = [
      { id: 'r2', service_date: '2026-09-02', products: [{ product_id: 'snap', total_amount: '2.3', amount_unit: 'lb/1000sf' }] },
      { id: 'r1', service_date: '2026-07-01', products: [{ product_id: 'snap', total_amount: '25', amount_unit: 'lb' }] },
    ];
    expect(lastAmountsByProduct(history).get('snap')).toEqual({ totalAmount: 25, amountUnit: 'lb', serviceDate: '2026-07-01' });
  });

  test('the last visit lists a rate row with no amount', () => {
    const last = buildLastVisit([{ id: 'r2', status: 'completed', service_date: '2026-09-02', typed_values: {}, products: [{ product_id: 'snap', product_name: 'Snapshot 2.5TG', total_amount: '2.3', amount_unit: 'lb/1000sf' }] }]);
    expect(last.products).toEqual([{ productId: 'snap', productName: 'Snapshot 2.5TG', totalAmount: null, amountUnit: null }]);
  });

  // Palm follow-up C (owner 2026-10-24): the next visit shows the last count the tech typed.
  test('the last palm count is the newest COMPLETED visit that recorded one; zero is an answer, symptoms never carry', () => {
    const history = [
      { id: 'r4', status: 'incomplete', service_date: '2026-11-20', typed_values: { palm_count_total: '9' } },
      { id: 'r3', status: 'completed', service_date: '2026-11-02', typed_values: { plant_groups: 'Shrubs' } },
      { id: 'r2', status: 'completed', service_date: '2026-10-25', typed_values: { palm_count_total: ' 8 ', palm_count_large: '3', palm_types_seen: 'Queen palm, Royal palm', palm_symptoms: 'Spear leaf collapse' } },
      { id: 'r1', status: 'completed', service_date: '2026-07-01', typed_values: { palm_count_total: '12' } },
    ];
    expect(buildLastPalms(history)).toEqual({ serviceDate: '2026-10-25', count: 8, large: 3, types: ['Queen palm', 'Royal palm'] });
    expect(buildLastPalms([{ id: 'r1', status: 'completed', service_date: '2026-07-01', typed_values: { palm_count_total: '0', palm_count_large: 'many' } }]))
      .toEqual({ serviceDate: '2026-07-01', count: 0, large: null, types: [] });
    expect(buildLastPalms([{ id: 'r1', status: 'completed', service_date: '2026-07-01', typed_values: { palm_count_total: 'eight' } }])).toBeNull();
    expect(buildLastPalms([])).toBeNull();
  });
});

describe('buildTreeShrubFastContext', () => {
  const catalog = [
    cat('snapshot', 'Snapshot 2.5TG', { category: 'herbicide' }),
    cat('palm', 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)', { category: 'fertilizer' }),
    cat('orn', 'LESCO 13-0-13 60% PolyPlus Landscape', { category: 'fertilizer' }),
    cat('kphite', 'KPHITE 7LP Systemic Fungicide', { category: 'fungicide', frac_group: 'P07' }),
  ];

  beforeEach(() => {
    resolveCompletionProfileForScheduledService.mockReset();
    resolveCompletionProfileForScheduledService.mockResolvedValue(TS_PROFILE);
  });

  test('a missing visit is not_found', async () => {
    expect(await buildTreeShrubFastContext('nope', fakeKnex({ scheduled_services: undefined }))).toEqual({ ok: false, reason: 'not_found' });
  });

  test('an ineligible visit answers the reason and identity only', async () => {
    resolveCompletionProfileForScheduledService.mockResolvedValue({ ...TS_PROFILE, findingsType: 'pest' });
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({ scheduled_services: visit() }));
    expect(ctx).toMatchObject({ ok: true, eligible: false, reason: 'not_tree_shrub', service: { id: 'visit-1', propertyId: 'prop-1', serviceKey: 'tree_shrub_program' } });
    expect(ctx.products).toBeUndefined();
  });

  test('no T&S history (prod today): month products carry no amount, lastVisit is null, nothing throws', async () => {
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': [], property_application_history: [],
      'property_application_history as pah': [],
    }));
    expect(ctx).toMatchObject({ ok: true, eligible: true, reason: null, lastVisit: null, warnings: [] });
    expect(ctx.warningsUnavailable).toBeUndefined();
    expect(ctx.service).toMatchObject({ id: 'visit-1', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-1', serviceKey: 'tree_shrub_program' });
    // October protocol: Snapshot, 8-0-12 palm and 13-0-13 (label dose on the
    // card, read 2026-10-22) — suggestions, no amounts invented. KPHITE (method
    // unverified) is withheld.
    expect(ctx.monthProducts).toEqual([
      { productId: 'snapshot', method: 'granular_broadcast' },
      { productId: 'palm', method: 'granular_broadcast' },
      { productId: 'orn', method: 'granular_broadcast' },
    ]);
    expect(ctx.products.map((p) => p.id)).toEqual(['snapshot', 'palm', 'orn', 'kphite']);
    expect(ctx.products.find((p) => p.id === 'kphite').tsFlags).toMatchObject({ needsIracFrac: true });
    expect(ctx.products.find((p) => p.id === 'palm').tsFlags.npBlackout).toBe(false);
  });

  test('due rules hold a Snapshot applied under 60 days ago; the palm feed still suggests', async () => {
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': [],
      'property_application_history as pah': [],
      'property_application_history as history': [
        { application_date: '2026-09-05', property_id: 'prop-1', product_name: 'Snapshot 2.5TG', application_rate: 2.3, rate_unit: 'lb' },
      ],
    }));
    expect(ctx.monthProducts).toEqual([{ productId: 'palm', method: 'granular_broadcast' }, { productId: 'orn', method: 'granular_broadcast' }]);
    expect(ctx.monthProductHolds).toEqual([{ name: 'Snapshot 2.5TG', reason: 'Snapshot was applied less than 60 days ago.' }]);
  });

  test('13-0-13 is held when the last one was under five months ago, and a palm feed does not hold it', async () => {
    const run = (history) => buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': [],
      'property_application_history as pah': [],
      'property_application_history as history': history,
    }));
    // Visit is 2026-10-01: a 13-0-13 on 2026-05-20 is 4 months 11 days back; a palm feed 2 weeks ago is a different rule.
    const recent = await run([
      { application_date: '2026-05-20', property_id: 'prop-1', product_name: 'LESCO 13-0-13 60% PolyPlus Landscape' },
      { application_date: '2026-09-17', property_id: 'prop-1', product_name: 'LESCO 0-0-16 #510513' },
    ]);
    expect(recent.monthProducts.map((p) => p.productId)).toEqual(['snapshot']);
    expect(recent.monthProductHolds).toEqual(expect.arrayContaining([
      { name: 'LESCO 13-0-13 60% PolyPlus Landscape', reason: 'The last 13-0-13 application was less than five months ago.' },
    ]));
    const spaced = await run([{ application_date: '2026-04-20', property_id: 'prop-1', product_name: 'LESCO 13-0-13 60% PolyPlus Landscape' }]);
    expect(spaced.monthProducts.map((p) => p.productId)).toContain('orn');
  });

  test('an unreadable application history holds Snapshot, the palm feed and 13-0-13 instead of suggesting them', async () => {
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': [],
      'property_application_history as pah': [],
      'property_application_history as history': new Error('db down'),
    }));
    expect(ctx.monthProducts).toEqual([]);
    expect(ctx.monthProductHolds.map((h) => h.name)).toEqual(['Snapshot 2.5TG', 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)', 'LESCO 13-0-13 60% PolyPlus Landscape']);
  });

  test('a summer visit in a blackout zone flags N/P fertilizer on the catalog rows', async () => {
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit({ scheduled_date: '2026-07-10' }), products_catalog: catalog,
    }));
    expect(ctx.products.find((p) => p.id === 'orn').tsFlags.npBlackout).toBe(true);
    expect(ctx.products.find((p) => p.id === 'snapshot').tsFlags.npBlackout).toBe(false);
  });

  test('the 13-0-13 month suggestion never carries last time\'s amount (its dose follows the treated sq ft); other products still do', async () => {
    const records = [{ id: 'rec-1', status: 'completed', service_date: '2026-03-01', typed_values: { plant_groups: 'Hedges' } }];
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': records,
      service_products: [
        { service_record_id: 'rec-1', product_id: 'orn', product_name: 'LESCO 13-0-13 60% PolyPlus Landscape', total_amount: '9', amount_unit: 'lb' },
        { service_record_id: 'rec-1', product_id: 'palm', product_name: 'LESCO 8-0-12 Palm', total_amount: '3', amount_unit: 'lb' },
      ],
    }));
    const byId = Object.fromEntries(ctx.monthProducts.map((m) => [m.productId, m]));
    expect(byId.orn).toBeDefined();
    expect(byId.orn.lastAmount).toBeUndefined();
    expect(byId.palm.lastAmount).toMatchObject({ totalAmount: 3, amountUnit: 'lb' });
  });

  test('last visit values and per-product last amounts come from the typed snapshot and service_products', async () => {
    const records = [
      { id: 'rec-2', status: 'completed', service_date: '2026-09-02', typed_values: { plant_groups: 'Palms, Shrubs', areas_treated: 'Front landscape, Foundation beds', landscape_condition: 'Good' } },
      { id: 'rec-1', status: 'completed', service_date: '2026-07-01', typed_values: { plant_groups: 'Hedges' } },
    ];
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': records,
      service_products: [
        { service_record_id: 'rec-2', product_id: 'kphite', product_name: 'KPHITE 7LP Systemic Fungicide', total_amount: '2.000', amount_unit: 'qt' },
        { service_record_id: 'rec-1', product_id: 'snapshot', product_name: 'Snapshot 2.5TG', total_amount: '25.5', amount_unit: 'lb' },
        { service_record_id: 'rec-1', product_id: 'kphite', product_name: 'KPHITE 7LP Systemic Fungicide', total_amount: '1', amount_unit: 'qt' },
      ],
    }));
    expect(ctx.lastVisit).toEqual({
      serviceRecordId: 'rec-2', serviceDate: '2026-09-02',
      plantGroups: ['Palms', 'Shrubs'], areasTreated: ['Front landscape', 'Foundation beds'],
      products: [{ productId: 'kphite', productName: 'KPHITE 7LP Systemic Fungicide', totalAmount: 2, amountUnit: 'qt' }],
    });
    const byId = Object.fromEntries(ctx.monthProducts.map((m) => [m.productId, m]));
    expect(byId.kphite).toBeUndefined();
    // Snapshot is quarterly: its amount comes from the earlier visit that applied it.
    expect(byId.snapshot.lastAmount).toEqual({ totalAmount: 25.5, amountUnit: 'lb', serviceDate: '2026-07-01' });
    expect(byId.palm.lastAmount).toBeUndefined();
  });

  // Owner 2026-11-26: a line flagged over its product's ceiling is a recorded typo; it is never offered again as the next visit's default.
  test('a flagged line is never a last amount or last-visit amount: the next older real amount stands (serviceProductId and older deductions)', async () => {
    const records = [
      { id: 'rec-3', status: 'completed', service_date: '2026-09-02', typed_values: {}, structured_notes: { inventoryDeductions: [{ status: 'not_deducted_implausible', serviceProductId: 'sp-3', productId: 'snapshot', amount: 9000, amountUnit: 'lb' }] } },
      // An older deduction that kept no service product id: matched by product, unit and amount.
      { id: 'rec-2', status: 'completed', service_date: '2026-07-01', typed_values: {}, structured_notes: JSON.stringify({ inventoryDeductions: [{ status: 'not_deducted_implausible', productId: 'palm', amount: 700, amountUnit: 'LB' }] }) },
      { id: 'rec-1', status: 'completed', service_date: '2026-05-01', typed_values: {}, structured_notes: null },
    ];
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': records,
      service_products: [
        { id: 'sp-3', service_record_id: 'rec-3', product_id: 'snapshot', product_name: 'Snapshot 2.5TG', total_amount: '9000.000', amount_unit: 'lb' },
        { id: 'sp-2', service_record_id: 'rec-2', product_id: 'palm', product_name: 'LESCO 8-0-12 Palm', total_amount: '700.000', amount_unit: 'lb' },
        { id: 'sp-1a', service_record_id: 'rec-1', product_id: 'snapshot', product_name: 'Snapshot 2.5TG', total_amount: '25.5', amount_unit: 'lb' },
        { id: 'sp-1b', service_record_id: 'rec-1', product_id: 'palm', product_name: 'LESCO 8-0-12 Palm', total_amount: '3', amount_unit: 'lb' },
      ],
    }));
    const byId = Object.fromEntries(ctx.monthProducts.map((m) => [m.productId, m]));
    expect(byId.snapshot.lastAmount).toEqual({ totalAmount: 25.5, amountUnit: 'lb', serviceDate: '2026-05-01' });
    expect(byId.palm.lastAmount).toEqual({ totalAmount: 3, amountUnit: 'lb', serviceDate: '2026-05-01' });
    // The last visit still lists the product (the line is saved as entered) but offers no amount.
    expect(ctx.lastVisit.products).toEqual([{ productId: 'snapshot', productName: 'Snapshot 2.5TG', totalAmount: null, amountUnit: null }]);
  });

  test('a flagged line with no earlier real amount leaves the amount blank', async () => {
    const records = [{ id: 'rec-3', status: 'completed', service_date: '2026-09-02', typed_values: {}, structured_notes: { inventoryDeductions: [{ status: 'not_deducted_implausible', serviceProductId: 'sp-3' }] } }];
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': records,
      service_products: [{ id: 'sp-3', service_record_id: 'rec-3', product_id: 'palm', product_name: 'LESCO 8-0-12 Palm', total_amount: '700', amount_unit: 'lb' }],
    }));
    expect(ctx.monthProducts.find((m) => m.productId === 'palm').lastAmount).toBeUndefined();
  });

  test('the history read asks for the record notes and the product line ids it matches on', async () => {
    const knex = fakeKnex({ scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': [{ id: 'rec-1', status: 'completed', service_date: '2026-05-01', typed_values: {} }], service_products: [] });
    await buildTreeShrubFastContext('visit-1', knex);
    const selects = knex.calls.filter(([, m]) => m === 'select').map(([table, , ...cols]) => [table, cols]);
    expect(selects.find(([t]) => t === 'service_records as sr')[1]).toContain('sr.structured_notes');
    expect(selects.find(([t]) => t === 'service_products')[1]).toContain('id');
  });

  test('the newest typed palm count at this property rides the context as lastPalms', async () => {
    const records = [
      { id: 'rec-3', status: 'completed', service_date: '2026-11-02', typed_values: { plant_groups: 'Shrubs' } },
      { id: 'rec-2', status: 'completed', service_date: '2026-10-25', typed_values: { plant_groups: 'Palms', palm_count_total: '8', palm_count_large: '3', palm_types_seen: 'Queen palm' } },
    ];
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': records, service_products: [],
    }));
    expect(ctx.lastVisit.serviceRecordId).toBe('rec-3');
    expect(ctx.lastPalms).toEqual({ serviceDate: '2026-10-25', count: 8, large: 3, types: ['Queen palm'] });
  });

  test('a failed history read degrades to blank pre-fill; a failed ledger read is warningsUnavailable', async () => {
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit(), products_catalog: catalog,
      'service_records as sr': new Error('boom'), 'property_application_history as pah': new Error('boom'),
    }));
    expect(ctx).toMatchObject({ ok: true, eligible: true, lastVisit: null, lastPalms: null, warnings: [], warningsUnavailable: true });
    expect(ctx.monthProducts.every((m) => m.lastAmount === undefined)).toBe(true);
  });

  test('a catalog that fails to load (the shared loader answers []) sends the visit to the full form', async () => {
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({ scheduled_services: visit(), products_catalog: new Error('db down') }));
    expect(ctx).toMatchObject({ ok: true, eligible: false, reason: 'catalog_unavailable', service: { id: 'visit-1' } });
    expect(ctx.products).toBeUndefined();
  });

  test('an unresolved property pre-fills nothing from history', async () => {
    const records = [{ id: 'rec-9', status: 'completed', service_date: '2026-09-02', typed_values: { plant_groups: 'Palms' } }];
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit({ property_id: null }), products_catalog: catalog, 'service_records as sr': records,
      service_products: [{ service_record_id: 'rec-9', product_id: 'kphite', total_amount: '2', amount_unit: 'qt' }],
    }));
    expect(ctx).toMatchObject({ ok: true, eligible: true, lastVisit: null });
    expect(ctx.monthProducts.every((m) => m.lastAmount === undefined)).toBe(true);
  });

  // The zone comes from the visit's stamped address, the customer's city only when the visit carries none; the server
  // reads the same fields, so a multi-property customer no longer takes the full form for a zone mismatch.
  test.each([
    ['a Bradenton property for a North Port customer', 'North Port', 'Bradenton', true],
    ['a North Port property for a Bradenton customer', 'Bradenton', 'North Port', false],
  ])('%s: the stamped visit address sets the blackout zone', async (_label, custCity, visitCity, blackout) => {
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit({
        scheduled_date: '2026-07-10', cust_city: custCity,
        service_address_line1: '200 Sample Lane', service_address_city: visitCity, service_address_state: 'FL', service_address_zip: '34203',
      }),
      products_catalog: catalog,
    }));
    expect(ctx).toMatchObject({ ok: true, eligible: true, service: { address: { city: visitCity } } });
    expect(ctx.products.find((p) => p.id === 'orn').tsFlags.npBlackout).toBe(blackout);
  });

  test.each([
    ['34240', 'sarasota_venice', false],
    ['34202', 'manatee_parrish', true],
    [null, 'other_unknown', false],
  ])('a Lakewood Ranch visit in ZIP %s shows the applicable NutriRoot choice', async (zip, zone, soilTestEligible) => {
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit({
        scheduled_date: '2026-11-19',
        service_address_line1: '200 Sample Lane', service_address_city: 'Lakewood Ranch', service_address_zip: zip,
      }),
      products_catalog: [...catalog, cat('nutriroot', 'Arborjet NutriRoot 2-2-3', { category: 'fertilizer' })],
    }));
    expect(ctx).toMatchObject({ eligible: true, ordinanceZone: zone });
    expect(ctx.products.find((row) => row.id === 'nutriroot').tsFlags.nutriRootSoilTestEligible).toBe(soilTestEligible);
  });

  test('a visit with no stamped address takes the customer city zone', async () => {
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit({ scheduled_date: '2026-07-10', cust_city: 'North Port' }),
      products_catalog: catalog,
    }));
    expect(ctx).toMatchObject({ ok: true, eligible: true });
    expect(ctx.products.find((p) => p.id === 'orn').tsFlags.npBlackout).toBe(false);
  });

  test('history: incomplete records feed amounts but never become the last visit', async () => {
    const records = [
      { id: 'rec-inc', status: 'incomplete', service_date: '2026-09-20', typed_values: { plant_groups: 'Hedges' } },
      { id: 'rec-ok', status: 'completed', service_date: '2026-09-02', typed_values: { plant_groups: 'Palms' } },
    ];
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': records,
      service_products: [
        { service_record_id: 'rec-inc', product_id: 'palm', total_amount: '3', amount_unit: 'lb' },
        { service_record_id: 'rec-ok', product_id: 'palm', total_amount: '2', amount_unit: 'lb' },
      ],
    }));
    expect(ctx.lastVisit).toMatchObject({ serviceRecordId: 'rec-ok', plantGroups: ['Palms'] });
    expect(ctx.monthProducts.find((m) => m.productId === 'palm').lastAmount).toEqual({ totalAmount: 3, amountUnit: 'lb', serviceDate: '2026-09-20' });
  });

  test('recent ledger rows produce warnings on the context', async () => {
    const ctx = await buildTreeShrubFastContext('visit-1', fakeKnex({
      scheduled_services: visit({ scheduled_date: '2026-10-01' }), products_catalog: catalog,
      'property_application_history as pah': [{
        application_date: '2026-09-21', product_id: 'kphite', product_name: 'KPHITE 7LP Systemic Fungicide',
        category: 'fungicide', frac_group: 'P07', irac_group: null, moa_group: null, history_moa_group: null,
      }],
    }));
    expect(ctx.warnings).toEqual([expect.objectContaining({ type: 'rotation', productId: 'kphite', daysAgo: 10, group: 'FRAC P07' })]);
  });
  describe('lastVisitPhotos', () => {
    const records = [
      { id: 'rec-2', status: 'completed', service_date: '2026-09-02', typed_values: {} },
      { id: 'rec-1', status: 'completed', service_date: '2026-07-01', typed_values: {} },
    ];
    const photo = (id, slot, extra = {}) => ({
      id, s3_key: `service-photos/rec-2/${id}.jpg`, ai_tags: slot ? { slot } : { captionSource: 'ai' },
      captured_at: '2026-09-02T14:05:00.000Z', created_at: '2026-09-02T14:06:00.000Z', ...extra,
    });
    const run = (service_photos, extra = {}) => {
      const knex = fakeKnex({ scheduled_services: visit(), products_catalog: catalog, 'service_records as sr': records, service_photos, ...extra });
      return buildTreeShrubFastContext('visit-1', knex).then((ctx) => ({ ctx, knex }));
    };
    beforeEach(() => { PhotoService.getViewUrl.mockClear(); logger.warn.mockClear(); });

    test('per-slot photos from the last completed record, signed with a short-lived URL, never a raw key', async () => {
      const { ctx, knex } = await run([
        photo('p1', 'front_beds'),
        photo('p2', 'whole_palm', { captured_at: null, created_at: '2026-09-02T14:10:00.000Z' }),
        photo('p3', null),
        photo('p4', 'not_a_slot'),
        photo('p5', '__proto__'),
        { ...photo('p6', 'leaf_close_up'), ai_tags: JSON.stringify({ slot: 'leaf_close_up' }) },
        { ...photo('p7', 'oldest_fronds'), s3_key: null },
      ]);
      expect(ctx.lastVisitPhotos).toEqual({
        front_beds: { url: 'https://signed.example.test/service-photos/rec-2/p1.jpg?ttl=3600', takenAt: '2026-09-02T14:05:00.000Z' },
        whole_palm: { url: 'https://signed.example.test/service-photos/rec-2/p2.jpg?ttl=3600', takenAt: '2026-09-02T14:10:00.000Z' },
        leaf_close_up: { url: 'https://signed.example.test/service-photos/rec-2/p6.jpg?ttl=3600', takenAt: '2026-09-02T14:05:00.000Z' },
      });
      // Scoped to the last completed record only (not rec-1), and to photos that carry tags.
      const photoCalls = knex.calls.filter(([table]) => table === 'service_photos');
      expect(photoCalls).toContainEqual(['service_photos', 'where', 'service_record_id', 'rec-2']);
      expect(photoCalls).toContainEqual(['service_photos', 'whereNotNull', 'ai_tags']);
      expect(JSON.stringify(photoCalls)).not.toContain('rec-1');
      // The history read it rides on is scoped to this property and bounded by the visit date.
      expect(knex.calls).toContainEqual(['service_records as sr', 'where', 'ss.property_id', 'prop-1']);
      expect(knex.calls).toContainEqual(['service_records as sr', 'where', 'sr.service_date', '<=', '2026-10-01']);
    });

    test('newest photo wins when a slot repeats', async () => {
      // The query orders newest first; the first row seen for a slot is the one shown.
      const { ctx } = await run([photo('new', 'front_beds'), photo('old', 'front_beds', { captured_at: '2026-09-02T13:00:00.000Z' })]);
      expect(ctx.lastVisitPhotos.front_beds.url).toContain('/new.jpg');
    });

    test('no slotted photos (prod today, or a full-form last visit) is an empty object', async () => {
      expect((await run([])).ctx.lastVisitPhotos).toEqual({});
      expect((await run([photo('p1', null)])).ctx.lastVisitPhotos).toEqual({});
    });

    test('no completed record, or an unresolved property, reads no photos', async () => {
      const none = await run([photo('p1', 'front_beds')], { 'service_records as sr': [] });
      expect(none.ctx.lastVisitPhotos).toEqual({});
      expect(none.knex.calls.some(([table]) => table === 'service_photos')).toBe(false);
      const knex = fakeKnex({ scheduled_services: visit({ property_id: null }), products_catalog: catalog, 'service_records as sr': records, service_photos: [photo('p1', 'front_beds')] });
      const ctx = await buildTreeShrubFastContext('visit-1', knex);
      expect(ctx.lastVisitPhotos).toEqual({});
      expect(knex.calls.some(([table]) => table === 'service_photos')).toBe(false);
    });

    test('an incomplete record never supplies photos', async () => {
      const { ctx } = await run([photo('p1', 'front_beds')], { 'service_records as sr': [{ id: 'rec-inc', status: 'incomplete', service_date: '2026-09-20', typed_values: {} }] });
      expect(ctx.lastVisitPhotos).toEqual({});
    });

    test('a failed photo read degrades to {} with a warning and the rest of the context stands', async () => {
      const { ctx } = await run(new Error('connection to 10.0.0.1 refused'));
      expect(ctx).toMatchObject({ ok: true, eligible: true, lastVisitPhotos: {} });
      expect(ctx.lastVisit.serviceRecordId).toBe('rec-2');
      expect(ctx.products.length).toBeGreaterThan(0);
      const warned = logger.warn.mock.calls.map(([message]) => message).join('\n');
      expect(warned).toContain('last visit photos unavailable');
      expect(warned).not.toContain('10.0.0.1');
    });

    test('a photo that will not sign loses only its own thumbnail', async () => {
      PhotoService.getViewUrl.mockRejectedValueOnce(Object.assign(new Error('signer down'), { code: 'SignerDown' }));
      const { ctx } = await run([photo('p1', 'front_beds'), photo('p2', 'whole_palm')]);
      expect(Object.keys(ctx.lastVisitPhotos)).toEqual(['whole_palm']);
      expect(logger.warn.mock.calls.map(([m]) => m).join('\n')).toContain('not signed');
    });

    test('a failed history read means no photos either', async () => {
      const { ctx } = await run([photo('p1', 'front_beds')], { 'service_records as sr': new Error('boom') });
      expect(ctx.lastVisitPhotos).toEqual({});
    });
  });
});

describe('GATE_TS_WATCH_LIST: the fast-context watchList', () => {
  const saved = process.env.GATE_TS_WATCH_LIST;
  afterEach(() => {
    if (saved === undefined) delete process.env.GATE_TS_WATCH_LIST; else process.env.GATE_TS_WATCH_LIST = saved;
  });
  const catalog = [cat('snapshot', 'Snapshot 2.5TG', { category: 'herbicide' })];
  const build = (scheduledDate) => buildTreeShrubFastContext('visit-1', fakeKnex({
    scheduled_services: visit({ scheduled_date: scheduledDate }), products_catalog: catalog,
  }));
  beforeEach(() => {
    resolveCompletionProfileForScheduledService.mockReset();
    resolveCompletionProfileForScheduledService.mockResolvedValue(TS_PROFILE);
  });

  test('gate off: the key is absent', async () => {
    delete process.env.GATE_TS_WATCH_LIST;
    const ctx = await build('2026-10-01');
    expect(ctx.eligible).toBe(true);
    expect('watchList' in ctx).toBe(false);
  });

  test('gate on: the visit month items, in order, as key / label / signal / referOnly', async () => {
    process.env.GATE_TS_WATCH_LIST = 'true';
    const ctx = await build('2026-12-03');
    expect(ctx.watchList.map((item) => item.key)).toEqual([
      'scale', 'cold_freeze_damage', 'declining_palms', 'sooty_mold',
      'palm_potassium_deficiency', 'palm_magnesium_deficiency', 'palm_fronds_dying_one_side', 'trunk_conk_base',
    ]);
    expect(ctx.watchList[0]).toEqual({ key: 'scale', label: 'Scale', signal: 'Possible scale', referOnly: false });
    expect(ctx.watchList.find((item) => item.key === 'declining_palms').referOnly).toBe(true);
    expect(Object.keys(ctx.watchList[0]).sort()).toEqual(['key', 'label', 'referOnly', 'signal']);
  });

  test('gate on: the month is the New York month of the visit date', async () => {
    process.env.GATE_TS_WATCH_LIST = 'true';
    expect((await build('2026-03-31')).watchList[0].key).toBe('whitefly');
    expect((await build('2026-04-01')).watchList.map((item) => item.key)).toContain('caterpillars');
  });

  test('an ineligible visit carries no watch list even with the gate on', async () => {
    process.env.GATE_TS_WATCH_LIST = 'true';
    resolveCompletionProfileForScheduledService.mockResolvedValue({ ...TS_PROFILE, findingsType: 'pest' });
    const ctx = await build('2026-10-01');
    expect(ctx.eligible).toBe(false);
    expect('watchList' in ctx).toBe(false);
  });
});

describe('the fast-context wrapUp', () => {
  const build = () => buildTreeShrubFastContext('visit-1', fakeKnex({
    scheduled_services: visit(), products_catalog: [cat('snapshot', 'Snapshot 2.5TG', { category: 'herbicide' })],
  }));
  beforeEach(() => {
    resolveCompletionProfileForScheduledService.mockReset();
    resolveCompletionProfileForScheduledService.mockResolvedValue(TS_PROFILE);
  });

  test('an eligible visit carries wrapUp: true', async () => {
    const ctx = await build();
    expect(ctx.eligible).toBe(true);
    expect(ctx.wrapUp).toBe(true);
  });

  test('an ineligible visit carries no wrapUp', async () => {
    resolveCompletionProfileForScheduledService.mockResolvedValue({ ...TS_PROFILE, findingsType: 'pest' });
    const ctx = await build();
    expect(ctx.eligible).toBe(false);
    expect('wrapUp' in ctx).toBe(false);
  });
});

describe('GATE_TS_PEST_CHECK: the fast-context pestCheck', () => {
  const saved = process.env.GATE_TS_PEST_CHECK;
  afterEach(() => {
    if (saved === undefined) delete process.env.GATE_TS_PEST_CHECK; else process.env.GATE_TS_PEST_CHECK = saved;
  });
  const catalog = [cat('snapshot', 'Snapshot 2.5TG', { category: 'herbicide' })];
  const build = () => buildTreeShrubFastContext('visit-1', fakeKnex({
    scheduled_services: visit({ scheduled_date: '2026-10-01' }), products_catalog: catalog,
  }));
  beforeEach(() => {
    resolveCompletionProfileForScheduledService.mockReset();
    resolveCompletionProfileForScheduledService.mockResolvedValue(TS_PROFILE);
  });

  test('gate off: the key is absent', async () => {
    delete process.env.GATE_TS_PEST_CHECK;
    const ctx = await build();
    expect(ctx.eligible).toBe(true);
    expect('pestCheck' in ctx).toBe(false);
  });

  test('gate on: the six insect types, key and label', async () => {
    process.env.GATE_TS_PEST_CHECK = 'true';
    const ctx = await build();
    expect(ctx.pestCheck.insectTypes.map((type) => type.key)).toEqual([
      'armored_scale', 'soft_scale', 'whitefly', 'caterpillars', 'mites', 'other',
    ]);
    expect(ctx.pestCheck.insectTypes[0]).toEqual({ key: 'armored_scale', label: 'Armored scale' });
  });

  test('an ineligible visit carries no pestCheck even with the gate on', async () => {
    process.env.GATE_TS_PEST_CHECK = 'true';
    resolveCompletionProfileForScheduledService.mockResolvedValue({ ...TS_PROFILE, findingsType: 'pest' });
    const ctx = await build();
    expect(ctx.eligible).toBe(false);
    expect('pestCheck' in ctx).toBe(false);
  });
});

describe('the fast-context jointMosquitoAccount flag', () => {
  const catalog = [cat('snapshot', 'Snapshot 2.5TG', { category: 'herbicide' })];
  const build = () => buildTreeShrubFastContext('visit-1', fakeKnex({ scheduled_services: visit(), products_catalog: catalog }));
  const row = (extra = {}) => ({ id: 'ss-9', service_type: 'Mosquito Control', status: 'pending', property_id: 'prop-1', ...extra });
  beforeEach(() => {
    resolveCompletionProfileForScheduledService.mockReset();
    resolveCompletionProfileForScheduledService.mockResolvedValue(TS_PROFILE);
    loadLiveRecurringObligationRows.mockReset();
    logger.warn.mockClear();
  });

  test('a live recurring mosquito row at this property is true', async () => {
    loadLiveRecurringObligationRows.mockResolvedValue([row()]);
    expect((await build()).jointMosquitoAccount).toBe(true);
    expect(loadLiveRecurringObligationRows).toHaveBeenCalledWith(expect.anything(), 'cust-1');
  });

  test('a row with no property link falls back to the customer level', async () => {
    loadLiveRecurringObligationRows.mockResolvedValue([row({ property_id: null })]);
    expect((await build()).jointMosquitoAccount).toBe(true);
  });

  test('no rows, other service lines, a one-time mosquito row, or another property are false', async () => {
    for (const rows of [
      [],
      [row({ service_type: 'Pest Control' }), row({ id: 'ss-8', service_type: 'Lawn Care' })],
      [row({ service_type: 'Mosquito One-Time' })],
      [row({ property_id: 'prop-2' })],
    ]) {
      loadLiveRecurringObligationRows.mockResolvedValue(rows);
      expect((await build()).jointMosquitoAccount).toBe(false);
    }
  });

  // Mosquito sold as a plan add-on line on another live recurring visit (Codex r1 #6200).
  describe('mosquito as an add-on line', () => {
    const ADDONS = 'scheduled_service_addons';
    // A program visit is recurring; a one-time visit passes { is_recurring: false }.
    const withAddons = (addons, extra = { is_recurring: true }) => fakeKnex({ scheduled_services: visit(extra), products_catalog: catalog, [ADDONS]: addons });
    const pest = () => row({ service_type: 'Pest Control' });

    test('a plan add-on line on a live row at this property is true, by key snapshot, catalog or line name', async () => {
      for (const line of [
        { addon_name: 'Add-on', service_key_snapshot: 'mosquito_monthly' },
        { addon_name: 'Add-on', service_key: 'mosquito_monthly', catalog_name: 'Mosquito Control' },
        { addon_name: 'Mosquito Barrier Treatment' },
      ]) {
        loadLiveRecurringObligationRows.mockResolvedValue([pest()]);
        const knex = withAddons([line]);
        expect((await buildTreeShrubFastContext('visit-1', knex)).jointMosquitoAccount).toBe(true);
        const calls = knex.calls.filter(([table]) => table === ADDONS);
        expect(calls).toContainEqual([ADDONS, 'whereIn', 'scheduled_service_addons.scheduled_service_id', ['ss-9', 'visit-1']]);
        // The one plan add-on predicate, not a copy of its SQL (Codex r2 #6200).
        expect(calls).toContainEqual([ADDONS, 'whereRaw', require('../services/service-library').ADDON_LINE_IS_PLAN_SQL]);
      }
    });

    test('no mosquito add-on, or a live row at another property, is false', async () => {
      loadLiveRecurringObligationRows.mockResolvedValue([pest()]);
      expect((await buildTreeShrubFastContext('visit-1', withAddons([{ addon_name: 'Rodent Bait Stations' }]))).jointMosquitoAccount).toBe(false);
      loadLiveRecurringObligationRows.mockResolvedValue([row({ service_type: 'Pest Control', property_id: 'prop-2' })]);
      // A row at another property is never read for add-ons; only this visit's own lines are.
      const knex = withAddons([{ addon_name: 'Rodent Bait Stations' }]);
      expect((await buildTreeShrubFastContext('visit-1', knex)).jointMosquitoAccount).toBe(false);
      expect(knex.calls.filter(([table]) => table === ADDONS)).toContainEqual([ADDONS, 'whereIn', 'scheduled_service_addons.scheduled_service_id', ['visit-1']]);
    });

    test('an overdue visit the lifecycle loader left out still reads its own add-on lines (Codex r5 #6200)', async () => {
      loadLiveRecurringObligationRows.mockResolvedValue([]);
      const knex = withAddons([{ addon_name: 'Mosquito Barrier Treatment' }]);
      expect((await buildTreeShrubFastContext('visit-1', knex)).jointMosquitoAccount).toBe(true);
      expect(knex.calls.filter(([table]) => table === ADDONS)).toContainEqual([ADDONS, 'whereIn', 'scheduled_service_addons.scheduled_service_id', ['visit-1']]);
    });

    test('a one-time visit never counts its own add-on lines: a NULL cadence there is one-off work (Codex r6 #6200)', async () => {
      loadLiveRecurringObligationRows.mockResolvedValue([]);
      const knex = withAddons([{ addon_name: 'Mosquito Barrier Treatment' }], { is_recurring: false });
      expect((await buildTreeShrubFastContext('visit-1', knex)).jointMosquitoAccount).toBe(false);
      expect(knex.calls.some(([table]) => table === ADDONS)).toBe(false);
    });

    test('an add-on read failure is false and logged', async () => {
      loadLiveRecurringObligationRows.mockResolvedValue([pest()]);
      const ctx = await buildTreeShrubFastContext('visit-1', withAddons(Object.assign(new Error('boom'), { code: '42P01' })));
      expect(ctx).toMatchObject({ ok: true, eligible: true, jointMosquitoAccount: false });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('mosquito account check unavailable'));
    });
  });

  test('a lookup failure is false, logged without the driver message, and the sheet still loads', async () => {
    loadLiveRecurringObligationRows.mockRejectedValue(Object.assign(new Error('select * from secret'), { code: 'ECONNRESET' }));
    const ctx = await build();
    expect(ctx).toMatchObject({ ok: true, eligible: true, jointMosquitoAccount: false });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('mosquito account check unavailable'));
    expect(logger.warn.mock.calls.flat().join(' ')).not.toContain('secret');
  });

  test('an ineligible visit carries no flag', async () => {
    resolveCompletionProfileForScheduledService.mockResolvedValue({ ...TS_PROFILE, findingsType: 'pest' });
    loadLiveRecurringObligationRows.mockResolvedValue([row()]);
    expect('jointMosquitoAccount' in await build()).toBe(false);
  });
});

describe('the fast-context neonicCap', () => {
  const catalog = [
    cat('zylam', 'Zylam Insecticide', { category: 'insecticide', active_ingredient: 'Dinotefuran' }),
    cat('snapshot', 'Snapshot 2.5TG', { category: 'herbicide' }),
  ];
  const ledgerRow = { product_name: 'Zylam Insecticide', active_ingredient: 'Dinotefuran', quantity_applied: 9.8625, quantity_unit: 'fl_oz', service_line: 'tree_shrub' };
  const build = (tables = {}) => buildTreeShrubFastContext('visit-1', fakeKnex({
    scheduled_services: visit({ scheduled_date: '2026-10-01' }),
    products_catalog: catalog,
    customer_properties: { bed_sqft: 10890 },
    'property_application_history as pah': [ledgerRow, { product_name: 'Merit 2F', active_ingredient: 'Imidacloprid', quantity_applied: 50, quantity_unit: 'fl_oz', service_line: 'lawn' }],
    ...tables,
  }));
  beforeEach(() => {
    resolveCompletionProfileForScheduledService.mockReset();
    resolveCompletionProfileForScheduledService.mockResolvedValue(TS_PROFILE);
  });

  test('what is left of Zylam at this property, a lawn visit\'s imidacloprid left out', async () => {
    const ctx = await build();
    // The year is today's (ET), the day a completion records, not the scheduled day.
    const thisYear = Number(require('../utils/datetime-et').etDateString().slice(0, 4));
    expect(ctx.neonicCap).toMatchObject({ available: true, year: thisYear, bedSqft: 10890 });
    const lastDecember = await build({ scheduled_services: visit({ scheduled_date: `${thisYear - 1}-12-30` }) });
    expect(lastDecember.neonicCap.year).toBe(thisYear);
    expect(ctx.neonicCap.ingredients.find((entry) => entry.key === 'imidacloprid').usedShare).toBe(0);
    const dino = ctx.neonicCap.ingredients.find((entry) => entry.key === 'dinotefuran');
    expect(dino.usedShare).toBeCloseTo(0.5, 6);
    expect(dino.capByProduct).toEqual([{ productId: 'zylam', name: 'Zylam', unit: 'fl_oz', yearlyAmount: 19.725, remainingAmount: 9.8625, maxApplications: 3, applicationsUsed: 1 }]);
  });

  test('no bed area: the reason rides the payload and no amount does', async () => {
    const ctx = await build({ customer_properties: { bed_sqft: null } });
    const dino = ctx.neonicCap.ingredients.find((entry) => entry.key === 'dinotefuran');
    expect(dino).toMatchObject({ usedShare: null, reason: 'bed_area_needed' });
    expect(dino.capByProduct[0]).toMatchObject({ productId: 'zylam', yearlyAmount: null, remainingAmount: null });
  });

  test('a failed ledger read: available:false and the sheet still loads', async () => {
    const ctx = await build({ 'property_application_history as pah': new Error('boom') });
    expect(ctx.eligible).toBe(true);
    expect(ctx.neonicCap).toMatchObject({ available: false, reason: 'ledger_unavailable' });
  });

  test('an ineligible visit carries no neonicCap', async () => {
    resolveCompletionProfileForScheduledService.mockResolvedValue({ ...TS_PROFILE, findingsType: 'pest' });
    const ctx = await build();
    expect(ctx.eligible).toBe(false);
    expect('neonicCap' in ctx).toBe(false);
  });
});


describe('buildTreeShrubFastContext bedSqft (the 13-0-13 row\'s treated-area prefill: the reviewed bed area, else this address\'s own size, marked an estimate)', () => {
  const catalog = [cat('snapshot', 'Snapshot 2.5TG', { category: 'herbicide' })];
  const { addressKey } = require('../services/customer-properties');
  const base = { id: 'prop-1', customer_id: 'cust-1', active: true, is_primary: false, address_line1: '100 Example Court', city: 'Bradenton', state: 'FL', zip: '34201' };
  // A property whose beds figure was reviewed in the area editor (the full form's reviewed state).
  const reviewed = (sqft = 1200, bed = sqft) => {
    const property = { ...base, bed_sqft: bed };
    return { ...property, service_area_measurements: { addressKey: addressKey(property), areas: { beds: { sqft, source: 'field', reviewedAt: '2026-09-27', reviewedBy: 'tech-1' } } } };
  };
  const build = (tables) => buildTreeShrubFastContext('visit-1', fakeKnex({ scheduled_services: visit(), products_catalog: catalog, ...tables }));
  const priorGate = process.env.GATE_PROPERTY_SERVICE_AREAS;
  beforeEach(() => {
    resolveCompletionProfileForScheduledService.mockReset();
    resolveCompletionProfileForScheduledService.mockResolvedValue(TS_PROFILE);
    process.env.GATE_PROPERTY_SERVICE_AREAS = 'true';
  });
  afterEach(() => {
    if (priorGate === undefined) delete process.env.GATE_PROPERTY_SERVICE_AREAS; else process.env.GATE_PROPERTY_SERVICE_AREAS = priorGate;
  });
  test('a reviewed bed area rides the context as a number', async () => {
    expect((await build({ customer_properties: reviewed(1200) })).bedSqft).toBe(1200);
  });
  test('a size no one reviewed prefills as an estimate; the customer\'s own figure, which names no address, never does', async () => {
    expect(await build({ customer_properties: { ...base, bed_sqft: 1200 } })).toMatchObject({ bedSqft: 1200, bedSqftEstimated: true });
    expect(await build({ customer_properties: reviewed(1200) })).toMatchObject({ bedSqft: 1200, bedSqftEstimated: false });
    const legacyUnreviewed = { ...base, bed_sqft: 1200, service_area_measurements: { addressKey: addressKey(base), areas: { beds: { sqft: 1200, source: 'recorded', reviewedAt: null, reviewedBy: null } } } };
    expect(await build({ customer_properties: legacyUnreviewed })).toMatchObject({ bedSqft: 1200, bedSqftEstimated: true });
    expect((await build({ customer_properties: { ...base, bed_sqft: null, is_primary: true }, customers: { bed_sqft: 900 } })).bedSqft).toBeNull();
  });
  test('the estimate\'s bed size fills in when nothing else is on file', async () => {
    const priced = { ...base, bed_sqft: null, service_area_measurements: { addressKey: addressKey(base), estimateSizing: { bedSqFt: 800 } } };
    expect(await build({ customer_properties: priced })).toMatchObject({ bedSqft: 800, bedSqftEstimated: true });
  });
  test('a figure changed since its review is an estimate; one saved for another address does not prefill', async () => {
    expect(await build({ customer_properties: reviewed(1200, 1500) })).toMatchObject({ bedSqft: 1500, bedSqftEstimated: true });
    expect((await build({ customer_properties: { ...reviewed(1200), zip: '34202' } })).bedSqft).toBeNull();
  });
  test('no area anywhere, the area gate off, no property, or a failed read is null and the sheet still loads', async () => {
    expect((await build({ customer_properties: reviewed(0) })).bedSqft).toBeNull();
    expect((await build({ customer_properties: undefined })).bedSqft).toBeNull();
    process.env.GATE_PROPERTY_SERVICE_AREAS = 'false';
    expect((await build({ customer_properties: reviewed(1200) })).bedSqft).toBeNull();
    process.env.GATE_PROPERTY_SERVICE_AREAS = 'true';
    const failed = await build({ customer_properties: new Error('down') });
    expect(failed.eligible).toBe(true);
    expect(failed.bedSqft).toBeNull();
  });
});
