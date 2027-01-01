// Lawn tank sheet (GET /api/admin/protocols/lawn-mix) with GATE_LAWN_V13 on:
// the sheet uses the staged v13 protocol row's stated rate, not the catalog
// default, and derives a lb_n row from the visit's N target. Real handler and
// plan engine; stored protocol context, catalog and calibration are fixtures.
jest.mock('../models/db', () => jest.fn());
// The May Tetrino line left the live recipe (owner 2027-01-01); its code is still tested here.
jest.mock('../config/lawn-protocol-v13.json', () => require('./helpers/lawn-v13-with-tetrino'));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(), requireAdmin: jest.fn(), requireTechOrAdmin: jest.fn(),
}));
jest.mock('../services/lawn-protocol-operating-layer', () => ({
  getActiveLawnProtocol: jest.fn(),
  getProtocolWindowContext: jest.fn(),
  summarizeProtocolContext: jest.fn(),
  protocolReferenceSyncIssues: jest.fn(),
  lockDraftProtocol: jest.fn(),
}));

// The application-limit reader the plan and the sheet share (v13Limits calls it per selected product).
const mockCheckLimits = jest.fn();
jest.mock('../services/application-limits', () => ({
  checkLimits: (...args) => mockCheckLimits(...args),
  // The catch-up's ledger check scopes its query the way every limit reader does (the real helper builds query conditions only).
  scopeHistoryToTreatment: (...args) => jest.requireActual('../services/application-limits').scopeHistoryToTreatment(...args),
}));

const db = require('../models/db');
const operatingLayer = require('../services/lawn-protocol-operating-layer');
const adminProtocolsRouter = require('../routes/admin-protocols');
const { LAWN_V13_VERSION } = require('../services/lawn-program');

const NUTRA = 'LESCO Nutra-TECH T&O Micronutrient Package';
const DIM_2EW = 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide';
const F24 = 'LESCO 24-0-10 75% PolyPlus OPTI45 Spar-TECH 10% Cl MOP Turfgrass Granular Fertilizer 50 lb. Bag';
const F44 = 'LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer';
const TETRINO = 'Tetrino Insecticide';
const TETRINO_EVIDENCE = Object.freeze({
  tetrinoTarget: 'chinch',
  tetrinoCurrentObservations: 'Four damage-edge counts recorded; live chinch bugs found.',
});
const TETRINO_SELECTION = Object.freeze({ ...TETRINO_EVIDENCE, selectedConditionalProductNames: TETRINO });
const DIMENSION = 'LESCO Stonewall 0.37% 18-0-10';
const CATALOG = [
  { id: 'nt', name: NUTRA, aliases: [], default_rate_per_1000: 12, rate_unit: 'fl oz', cost_per_unit: 1, cost_unit: 'fl oz' },
  { id: 'dim2', name: DIM_2EW, aliases: [], default_rate_per_1000: null, rate_unit: 'fl oz', cost_per_unit: 1, cost_unit: 'fl oz' },
  { id: 'tet', name: TETRINO, aliases: [], default_rate_per_1000: 0.367, rate_unit: 'fl oz', cost_per_unit: 1, cost_unit: 'fl oz' },
  { id: 'are', name: 'Arena 50 WDG', aliases: [], default_rate_per_1000: 0.29, rate_unit: 'oz', cost_per_unit: 1, cost_unit: 'oz' },
  { id: 'cel', name: 'Celsius WG', aliases: [], default_rate_per_1000: 0.085, rate_unit: 'oz', cost_per_unit: 1, cost_unit: 'oz' },
  { id: 'nis', name: 'LESCO 90/10 Nonionic Surfactant', aliases: [], default_rate_per_1000: 0.25, rate_unit: 'fl oz', cost_per_unit: 1, cost_unit: 'fl oz' },
  { id: 'f24', name: F24, aliases: [], analysis_n: 24, analysis_k: 10, default_rate_per_1000: 4.2, rate_unit: 'lb', cost_per_unit: 1, cost_unit: 'lb' },
  // The polymer bag has no price yet (available by request): the sheet still plans it, with no cost.
  { id: 'f44', name: F44, aliases: [], analysis_n: 44, analysis_p: 0, analysis_k: 0, default_rate_per_1000: 2.27, rate_unit: 'lb', needs_pricing: true },
  { id: 'dim', name: DIMENSION, aliases: [], analysis_n: 18, analysis_k: 10, default_rate_per_1000: 2.78, rate_unit: 'lb', cost_per_unit: 1, cost_unit: 'lb' },
];
const V13_SUMMARY = {
  version: LAWN_V13_VERSION,
  products: [
    { productId: 'nt', ratePer1000: 6, rateUnit: 'fl oz', gates: {} },
    { productId: 'dim2', ratePer1000: 0.5, rateUnit: 'fl oz', gates: {} },
    { productId: 'f24', ratePer1000: null, rateUnit: 'lb_n', gates: {} },
    { productId: 'f44', ratePer1000: null, rateUnit: 'lb_n', gates: {} },
    { productId: 'dim', ratePer1000: null, rateUnit: 'lb_n', gates: {} },
    { productId: 'are', applicationMode: 'spot', ratePer1000: null, rateUnit: 'label_rate', gates: { trigger: 'chinch_20_to_25_per_sqft' } },
    { productId: 'cel', applicationMode: 'spot', ratePer1000: 0.085, rateUnit: 'oz', gates: { annualCounter: 'celsius_oz_per_1000' } },
    { productId: 'nis', applicationMode: 'spot', ratePer1000: null, rateUnit: 'label_rate', gates: { concentration: '0.25% v/v', tankMixWith: 'Celsius WG' } },
    { productId: 'tet', productName: TETRINO, ratePer1000: 0.367, rateUnit: 'fl oz', carrierGalPer1000: 2, gates: { sunnyTurfOnly: true, minDistanceFromWaterFt: 25, applyAlone: true } },
  ],
};

const handler = adminProtocolsRouter.stack.find((layer) => layer.route?.path === '/lawn-mix' && layer.route.methods.get).route.stack[0].handle;

function readQuery(rows) {
  const query = {};
  for (const method of ['where', 'orWhereNull', 'whereIn', 'join', 'select', 'orderByRaw', 'orderBy']) query[method] = jest.fn(() => query);
  query.first = jest.fn(async () => rows[0] || null);
  query.catch = (onRejected) => Promise.resolve(rows).catch(onRejected);
  query.then = (onFulfilled, onRejected) => Promise.resolve(rows).then(onFulfilled, onRejected);
  return query;
}

async function lawnMix(query, reqExtra = {}) {
  const res = { json: jest.fn(), status: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await handler({ query: { track: 'bermuda', lawnSqft: '10000', ...query }, ...reqExtra }, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.json).toHaveBeenCalledTimes(1);
  return JSON.parse(JSON.stringify(res.json.mock.calls[0][0]));
}

const itemFor = (body, name) => body.items.find((item) => item.product?.name === name);

let visitRows = [];
let profileRows = [];
let customerRows = [];
beforeEach(() => {
  jest.clearAllMocks();
  visitRows = [];
  profileRows = [];
  customerRows = [];
  mockCheckLimits.mockReset().mockResolvedValue({ allowed: true, blocks: [], warnings: [] });
  process.env.GATE_LAWN_V13 = 'true';
  operatingLayer.getProtocolWindowContext.mockResolvedValue({ protocol: { version: LAWN_V13_VERSION } });
  operatingLayer.summarizeProtocolContext.mockReturnValue(V13_SUMMARY);
  db.mockImplementation((table) => {
    if (table === 'equipment_calibrations as ec') {
      return readQuery([{ id: 'cal', equipment_system_id: 'tank', system_name: 'Tank', system_type: 'tank', carrier_gal_per_1000: 1, tank_capacity_gal: 110, expires_at: '2099-01-01T00:00:00Z' }]);
    }
    if (table === 'products_catalog') return readQuery(CATALOG);
    if (table === 'product_aliases') return readQuery([]);
    if (table === 'scheduled_services') return readQuery(visitRows);
    if (table === 'customer_turf_profiles') return readQuery(profileRows);
    if (table === 'customers') return readQuery(customerRows);
    throw new Error(`Unexpected table: ${table}`);
  });
});

afterEach(() => { delete process.env.GATE_LAWN_V13; });

test('March tank sheet: Nutra-TECH is the v13 6 fl oz per 1,000, not the catalog 12; Dimension 2EW gets its stated rate', async () => {
  const body = await lawnMix({ month: '3' });
  expect(operatingLayer.getProtocolWindowContext).toHaveBeenCalledWith(db, expect.objectContaining({ grassTrack: 'bermuda' }));
  const nutra = itemFor(body, NUTRA);
  expect(nutra.jobMix).toMatchObject({ ratePer1000: 6, rateSource: 'protocol_rate', amount: 60, amountUnit: 'fl oz' });
  const dim2 = itemFor(body, DIM_2EW);
  expect(dim2.jobMix).toMatchObject({ ratePer1000: 0.5, rateSource: 'protocol_rate', amount: 5 });
});

test('?pdf=1 answers the same sheet as a PDF, at the address the sheet gives', async () => {
  expect((await lawnMix({ month: '3', lawnSqft: '5000' })).pdfUrl).toMatch(/^\/api\/admin\/protocols\/lawn-mix\?(?=.*month=3)(?=.*lawnSqft=5000).*pdf=1$/);
  const res = { json: jest.fn(), setHeader: jest.fn(), send: jest.fn() };
  const next = jest.fn();
  await handler({ query: { track: 'bermuda', month: '3', pdf: '1' } }, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.json).not.toHaveBeenCalled();
  expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
  expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', expect.stringMatching(/^attachment; filename="waves-lawn-mix-mar-[\d-]+\.pdf"$/));
  expect(res.send.mock.calls[0][0].subarray(0, 5).toString()).toBe('%PDF-');
});

test('a lb_n month derives from the N target: February 24-0-10 is 2.083 lb per 1,000 (0.5 lb N), not the 4.2 lb catalog default', async () => {
  const body = await lawnMix({ month: '2' });
  expect(itemFor(body, F24).jobMix).toMatchObject({ rateSource: 'target_n_analysis', amountUnit: 'lb' });
  expect(itemFor(body, F24).jobMix.ratePer1000).toBeCloseTo(2.0833, 3);
});

test('May: the LESCO 44-0-0 polymer bag derives 2.273 lb per 1,000 from the 1.0 lb N target and shows no cost while unpriced', async () => {
  const body = await lawnMix({ month: '5' });
  expect(itemFor(body, F44).jobMix).toMatchObject({ rateSource: 'target_n_analysis', amountUnit: 'lb', targetNPer1000: 1, materialCost: null });
  expect(itemFor(body, F44).jobMix.ratePer1000).toBeCloseTo(2.2727, 3);
  expect(itemFor(body, F44).jobMix.amount).toBeCloseTo(22.727, 2);
  expect(body.materialCostSummary).toMatchObject({ pricedLineCount: 0 });
});

test('April on a 9x plan (?visitsPerYear=9): Stonewall 18-0-10 at 4.056 lb per 1,000 (0.73 lb N), no 24-0-10, no cadence warning', async () => {
  const body = await lawnMix({ month: '4', visitsPerYear: '9' });
  expect(body.selectedItems.map((item) => item.product.name)).toEqual([DIMENSION]);
  expect(itemFor(body, DIMENSION).jobMix).toMatchObject({ rateSource: 'target_n_analysis', amountUnit: 'lb' });
  expect(itemFor(body, DIMENSION).jobMix.ratePer1000).toBeCloseTo(4.0556, 2);
  expect(itemFor(body, F44)).toBeUndefined();
  expect(itemFor(body, F24)).toBeUndefined();
  expect(body.warnings.map((w) => w.code)).not.toContain('lawn_v13_plan_cadence_unknown');
});

test('April on a 12x plan takes the 24-0-10 bag (0.75 lb N); with no plan given it keeps it too and warns, naming the 9x product', async () => {
  const twelve = await lawnMix({ month: '4', visitsPerYear: '12' });
  expect(twelve.selectedItems.map((item) => item.product.name)).toEqual([F24]);
  expect(twelve.warnings.map((w) => w.code)).not.toContain('lawn_v13_plan_cadence_unknown');
  const unknown = await lawnMix({ month: '4' });
  expect(unknown.selectedItems.map((item) => item.product.name)).toEqual([F24]);
  expect(unknown.warnings.find((w) => w.code === 'lawn_v13_plan_cadence_unknown').message).toContain(DIMENSION);
  // Months with one step never ask.
  expect((await lawnMix({ month: '1' })).warnings.map((w) => w.code)).not.toContain('lawn_v13_plan_cadence_unknown');
});

describe('the sheet opened from a visit applies the plan\'s application limits (v13Limits)', () => {
  const VISIT = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  const visit = { id: VISIT, customer_id: 'cust-1', property_id: 'prop-A', scheduled_date: '2026-03-12', service_id: null, service_type: 'Lawn Care', recurring_pattern: null, recurring_interval_days: null };
  const capBlock = { type: 'annual_max_rate', matchType: 'active_ingredient', message: `${DIM_2EW}: dithiopyr across all products this year is 96.4% of the yearly label cap; this application brings it to 141.8% — THIS APPLICATION WOULD EXCEED IT.` };

  test('a visit whose customer is at the dithiopyr cap: the Dimension 2EW line has no amount, says why, and the sheet carries the limit message; the rest of the mix stays', async () => {
    visitRows = [visit];
    mockCheckLimits.mockImplementation(async (customerId, productId) => (productId === 'dim2' ? { allowed: false, blocks: [capBlock], warnings: [] } : { allowed: true, blocks: [], warnings: [] }));
    const body = await lawnMix({ month: '3', scheduledServiceId: VISIT });
    const dim2 = itemFor(body, DIM_2EW);
    expect(dim2.jobMix).toBeNull();
    expect(dim2.unavailable.reason).toMatch(/application limit is reached/);
    expect(body.blocks).toEqual([expect.objectContaining({ code: 'lawn_v13_annual_limit', productName: DIM_2EW, message: capBlock.message })]);
    // Nutra-TECH (a different line) still computes.
    expect(itemFor(body, NUTRA).jobMix).toMatchObject({ amount: 60 });
    // The same call the plan makes: the visit's customer, product, date, the line's staged rate, the visit's property.
    expect(mockCheckLimits).toHaveBeenCalledWith('cust-1', 'dim2', expect.any(Date), db, {
      proposal: true,
      proposed: { ratePer1000: 0.5, unit: 'fl oz' },
      excludeScheduledServiceId: VISIT,
      propertyId: 'prop-A',
      service: visit,
      lawnReads: expect.any(Map),
    });
  });

  test('a capped product has no step in the mixing order; the rest of the mix keeps its steps', async () => {
    visitRows = [visit];
    mockCheckLimits.mockImplementation(async (customerId, productId) => (productId === 'dim2' ? { allowed: false, blocks: [capBlock], warnings: [] } : { allowed: true, blocks: [], warnings: [] }));
    const capped = await lawnMix({ month: '3', scheduledServiceId: VISIT });
    expect(capped.mixingOrder.map((step) => step.productName)).toEqual([NUTRA]);
    mockCheckLimits.mockResolvedValue({ allowed: true, blocks: [], warnings: [] });
    const clear = await lawnMix({ month: '3', scheduledServiceId: VISIT });
    expect(clear.mixingOrder.map((step) => step.productName).sort()).toEqual([NUTRA, DIM_2EW].sort());
  });

  test('a warning-level limit is a sheet warning and leaves the dose', async () => {
    visitRows = [visit];
    mockCheckLimits.mockImplementation(async (customerId, productId) => (productId === 'dim2'
      ? { allowed: true, blocks: [], warnings: [{ type: 'annual_max_rate', message: 'Dimension 2EW: 95.7% of the yearly label cap.' }] } : { allowed: true, blocks: [], warnings: [] }));
    const body = await lawnMix({ month: '3', scheduledServiceId: VISIT });
    expect(body.warnings).toContainEqual(expect.objectContaining({ code: 'lawn_v13_limit_warning', message: 'Dimension 2EW: 95.7% of the yearly label cap.' }));
    expect(itemFor(body, DIM_2EW).jobMix).toMatchObject({ amount: 5 });
    expect(body.blocks).toEqual([]);
  });

  test('no visit, an unknown visit and a malformed id check no limits (no customer to check)', async () => {
    mockCheckLimits.mockResolvedValue({ allowed: false, blocks: [capBlock], warnings: [] });
    for (const query of [{ month: '3' }, { month: '3', scheduledServiceId: 'not-a-uuid' }, { month: '3', scheduledServiceId: VISIT }]) {
      visitRows = [];
      const body = await lawnMix(query);
      expect(itemFor(body, DIM_2EW).jobMix).toMatchObject({ amount: 5 });
      expect(body.blocks).toEqual([]);
    }
    expect(mockCheckLimits).not.toHaveBeenCalled();
  });

  test('gate off: no limit check at all', async () => {
    delete process.env.GATE_LAWN_V13;
    visitRows = [visit];
    await lawnMix({ month: '3', track: 'st_augustine', scheduledServiceId: VISIT });
    expect(mockCheckLimits).not.toHaveBeenCalled();
  });
});

describe('the April step follows the visit the sheet is opened from (?scheduledServiceId=)', () => {
  const VISIT = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  const selected = (body) => body.selectedItems.map((item) => item.product.name);

  test('a visit whose series runs every 6 weeks (9x) gets Dimension without the caller sending a cadence', async () => {
    visitRows = [{ service_id: null, service_type: 'Lawn Care', recurring_pattern: 'every_6_weeks', recurring_interval_days: null }];
    const body = await lawnMix({ month: '4', scheduledServiceId: VISIT });
    expect(selected(body)).toEqual([DIMENSION]);
    expect(body.warnings.map((w) => w.code)).not.toContain('lawn_v13_plan_cadence_unknown');
  });

  test('a monthly visit keeps the 24-0-10 bag; an explicit ?visitsPerYear outranks the visit', async () => {
    visitRows = [{ service_id: null, service_type: 'Lawn Care', recurring_pattern: 'monthly', recurring_interval_days: null }];
    expect(selected(await lawnMix({ month: '4', scheduledServiceId: VISIT }))).toEqual([F24]);
    expect(selected(await lawnMix({ month: '4', scheduledServiceId: VISIT, visitsPerYear: '9' }))).toEqual([DIMENSION]);
  });

  test('a technician opening another technician\'s visit gets nothing from it: the read is scoped to their own assignments', async () => {
    // Codex r6 on #5998: the visit read must apply technicianCurrentVisitFilter like the job card.
    const row = { service_id: null, service_type: 'Lawn Care', recurring_pattern: 'every_6_weeks', recurring_interval_days: null, technician_id: 'tech-A' };
    const scopedFirst = jest.fn();
    db.mockImplementation((table) => {
      if (table !== 'scheduled_services') return readQuery(table === 'products_catalog' ? CATALOG : table === 'equipment_calibrations as ec'
        ? [{ id: 'cal', equipment_system_id: 'tank', system_name: 'Tank', system_type: 'tank', carrier_gal_per_1000: 1, tank_capacity_gal: 110, expires_at: '2099-01-01T00:00:00Z' }] : []);
      const conds = [];
      const q = { where: jest.fn((k, v) => { if (typeof k === 'string') conds.push([k, v]); return q; }), whereNotIn: jest.fn(() => q) };
      q.first = scopedFirst.mockImplementation(async () => (conds.every(([k, v]) => k !== 'scheduled_services.technician_id' || row.technician_id === v) ? row : null));
      return q;
    });
    const other = await lawnMix({ month: '4', scheduledServiceId: VISIT }, { techRole: 'technician', technicianId: 'tech-B' });
    expect(selected(other)).toEqual([F24]);
    expect(other.warnings.map((w) => w.code)).toContain('lawn_v13_plan_cadence_unknown');
    const own = await lawnMix({ month: '4', scheduledServiceId: VISIT }, { techRole: 'technician', technicianId: 'tech-A' });
    expect(selected(own)).toEqual([DIMENSION]);
    const staff = await lawnMix({ month: '4', scheduledServiceId: VISIT });
    expect(selected(staff)).toEqual([DIMENSION]);
  });

  test('a visit that states no plan, an unknown id and a malformed id all keep the 24-0-10 bag and warn', async () => {
    visitRows = [{ service_id: null, service_type: 'Lawn Care', recurring_pattern: null, recurring_interval_days: null }];
    for (const scheduledServiceId of [VISIT, 'not-a-uuid']) {
      const body = await lawnMix({ month: '4', scheduledServiceId });
      expect(selected(body)).toEqual([F24]);
      expect(body.warnings.map((w) => w.code)).toContain('lawn_v13_plan_cadence_unknown');
    }
    visitRows = [];
    expect((await lawnMix({ month: '4', scheduledServiceId: VISIT })).warnings.map((w) => w.code)).toContain('lawn_v13_plan_cadence_unknown');
  });
});

test('gate off: no structured read, the catalog rate answers for the old program', async () => {
  delete process.env.GATE_LAWN_V13;
  await lawnMix({ month: '1', track: 'st_augustine' });
  expect(operatingLayer.getProtocolWindowContext).not.toHaveBeenCalled();
});

test('gate on with no staged v13 protocol: 409, never a sheet priced at catalog defaults', async () => {
  operatingLayer.getProtocolWindowContext.mockResolvedValue({ protocol: { version: '2026.06' } });
  operatingLayer.summarizeProtocolContext.mockReturnValue({ version: '2026.06', products: [] });
  const res = { json: jest.fn(), status: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await handler({ query: { track: 'bermuda', lawnSqft: '10000', month: '1' } }, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'lawn_v13_protocol_missing' }));
});

test.each([
  ['May Tetrino awaiting scouting evidence', TETRINO, { month: '5', selectedConditionalProductNames: TETRINO }],
  ['March herbicide on mixed turf', DIM_2EW, { month: '3', grassType: 'mixed' }],
  ['March herbicide on unknown turf', DIM_2EW, { month: '3', grassType: 'unknown' }],
])('%s has no job or full-tank quantity, even as a preview', async (_case, name, query) => {
  const sheet = await lawnMix(query);
  expect(itemFor(sheet, name)).toMatchObject({
    fieldHold: expect.any(String), selected: false,
    jobMix: null, plannedMix: null, fullTankMix: null, plannedFullTankMix: null,
  });
  expect(sheet.mixingOrder.map(step => step.productName)).not.toContain(name);
  expect(sheet.warnings).toContainEqual(expect.objectContaining({ productName: name, code: 'lawn_v13_' + itemFor(sheet, name).fieldHold }));
});

test('May Tetrino with current evidence is sunny-turf-only: 10,000 sq ft with no turf profile is the half, 1.835 fl oz, not 3.67', async () => {
  const body = await lawnMix({ month: '5', ...TETRINO_SELECTION });
  expect(itemFor(body, TETRINO).jobMix).toMatchObject({ ratePer1000: 0.367, rateSource: 'protocol_rate', amount: 1.835, carrierGallons: 10 });
  // A row without the flag is whole-lawn: January Nutra-TECH is still the full 60.
  expect(itemFor(await lawnMix({ month: '1' }), NUTRA).jobMix.amount).toBe(60);
});

test('May Tetrino with dry granular 44-0-0: its gate notes ride the item, the water-distance warning shows, no apply-alone block, mixing order stands', async () => {
  const body = await lawnMix({ month: '5', ...TETRINO_SELECTION });
  const item = itemFor(body, TETRINO);
  expect(item.gates).toEqual({ sunnyTurfOnly: true, minDistanceFromWaterFt: 25, applyAlone: true });
  expect(item.gateNotes.map((n) => `${n.severity}:${n.key}`)).toEqual(['required:minDistanceFromWaterFt', 'note:applyAlone', 'note:sunnyTurfOnly']);
  expect(body.warnings.find((w) => w.code === 'lawn_v13_product_gate')).toMatchObject({ gate: 'minDistanceFromWaterFt', message: 'Tetrino Insecticide: Keep 25 ft from ponds, lakes and canals; skip that strip.' });
  expect(body.blocks).toEqual([]);
  expect(body.mixingOrder.map((s) => s.productName)).toContain(TETRINO);
});

test('May Tetrino with Arena selected beside it: the plan engine\'s apply-alone rule, a block and no combined mixing order', async () => {
  const body = await lawnMix({ month: '5', ...TETRINO_EVIDENCE, selectedConditionalProductNames: `${TETRINO}, Arena 50 WDG` });
  expect(body.selectedItems.map((i) => i.product?.name).filter(Boolean).sort()).toEqual(['Arena 50 WDG', F44, TETRINO]);
  expect(body.blocks).toHaveLength(1);
  expect(body.blocks[0]).toMatchObject({ code: 'lawn_v13_apply_alone', productName: TETRINO });
  expect(body.mixingOrder).toEqual([]);
});

test('gate off: no v13 field on any item, no blocks, the mixing order is built as before', async () => {
  delete process.env.GATE_LAWN_V13;
  const body = await lawnMix({ month: '5', track: 'st_augustine' });
  expect(body.blocks).toEqual([]);
  for (const item of body.items) {
    for (const field of ['gates', 'gateNotes', 'spot', 'unavailable']) expect(field in item).toBe(false);
  }
});

test('an unlinked v13 line (matched product, no staged row) gets no quantity and says why, never the catalog default', async () => {
  operatingLayer.summarizeProtocolContext.mockReturnValue({ ...V13_SUMMARY, products: V13_SUMMARY.products.filter((row) => row.productId !== 'nt') });
  const body = await lawnMix({ month: '1' });
  const item = itemFor(body, NUTRA);
  expect([item.jobMix, item.plannedMix, item.fullTankMix, item.plannedFullTankMix]).toEqual([null, null, null, null]);
  expect(item.unavailable.reason).toMatch(/No protocol row is linked/);
});

test('/completion-actions with the gate on: products carry no amounts (January Nutra-TECH is never the catalog 12, Arena has none); the plan is the single source', async () => {
  const completionActions = adminProtocolsRouter.stack.find((layer) => layer.route?.path === '/completion-actions' && layer.route.methods.get).route.stack[0].handle;
  const call = async (query) => {
    const res = { json: jest.fn(), status: jest.fn() };
    res.status.mockReturnValue(res);
    await completionActions({ query: { serviceType: 'Lawn Care', track: 'bermuda', ...query } }, res, jest.fn());
    return JSON.parse(JSON.stringify(res.json.mock.calls[0][0]));
  };
  const body = await call({ month: '1' });
  const nutra = body.actions.find((a) => a.product?.name === NUTRA);
  expect(nutra.product).toMatchObject({ defaultRatePer1000: null, defaultRate: null, maxLabelRatePer1000: null });
  expect(body.note).toMatch(/amounts from the visit plan/);
  expect(JSON.stringify(body.actions)).not.toMatch(/"defaultRatePer1000":\s*[1-9]/);
  const may = await call({ month: '5' });
  expect(may.actions.find((a) => a.product?.name === 'Arena 50 WDG').product.defaultRatePer1000).toBeNull();
  // Gate off: the catalog default answers as before.
  delete process.env.GATE_LAWN_V13;
  const off = await call({ month: '1', track: 'st_augustine' });
  expect('note' in off).toBe(false);
  expect(off.actions.some((a) => a.product && a.product.defaultRatePer1000 != null)).toBe(true);
});

test('spot rows get no quantity anywhere on the sheet: no job, planned or full-tank amount, a label-rate reference and the note', async () => {
  const body = await lawnMix({ month: '5', selectedConditionalProductNames: 'Arena 50 WDG, Celsius WG, LESCO 90/10 Nonionic Surfactant' });
  for (const name of ['Arena 50 WDG', 'Celsius WG', 'LESCO 90/10 Nonionic Surfactant']) {
    const item = itemFor(body, name);
    expect(item.selected).toBe(true);
    expect({ name, mixes: [item.jobMix, item.plannedMix, item.fullTankMix, item.plannedFullTankMix] }).toEqual({ name, mixes: [null, null, null, null] });
    expect(item.spot.note).toBe('Spot: enter the area treated and the amount used.');
  }
  expect(itemFor(body, 'Arena 50 WDG').spot.reference).toBe('Label rate 0.29 oz per 1,000 sq ft');
  expect(itemFor(body, 'Celsius WG').spot.reference).toBe('Label rate 0.085 oz per 1,000 sq ft');
  // The surfactant is a concentration of the tank, never a per-1,000 rate.
  expect(itemFor(body, 'LESCO 90/10 Nonionic Surfactant').spot.reference).toBe('Label concentration 0.25% v/v');
});

test('a blocked sheet withholds every quantity of the selected products, spot or not, and keeps the reason', async () => {
  const body = await lawnMix({ month: '5', ...TETRINO_EVIDENCE, selectedConditionalProductNames: `${TETRINO}, Arena 50 WDG` });
  expect(body.blocks).toHaveLength(1);
  for (const item of body.items.filter((i) => i.selected)) {
    expect({ name: item.product?.name, mixes: [item.jobMix, item.plannedMix, item.fullTankMix, item.plannedFullTankMix] })
      .toEqual({ name: item.product?.name, mixes: [null, null, null, null] });
  }
  expect(body.materialCostSummary?.pricedLineCount ?? 0).toBe(0);
  expect(body.mixingOrder).toEqual([]);
});

test('whole-lawn rows keep their amounts beside the spot rows (a window with no apply-alone product): March Nutra-TECH and Dimension 2EW', async () => {
  const body = await lawnMix({ month: '3', selectedConditionalProductNames: 'Celsius WG' });
  expect(body.blocks).toEqual([]);
  expect(itemFor(body, NUTRA).jobMix.amount).toBe(60);
  expect(itemFor(body, DIM_2EW).jobMix.amount).toBe(5);
  expect(itemFor(body, 'Celsius WG').jobMix).toBeNull();
});

// The city hold (North Port Nutra-TECH, June, August and September) on the tank sheet, as in the plan.
describe('the city hold on the tank sheet', () => {
  const VISIT = '4a3b2c1d-6e5f-4d8c-9b0a-1f2e3d4c5b6a';
  const WINDOW_KEY = 'northPortProductWindow';
  const gatedSummary = () => ({
    ...V13_SUMMARY,
    products: V13_SUMMARY.products.map((row) => (row.productId === 'nt' ? { ...row, ratePer1000: 12, gates: { [WINDOW_KEY]: true } } : row)),
  });
  const june = (changes = {}) => ({ id: VISIT, customer_id: 'c1', property_id: 'p1', scheduled_date: '2026-06-10', service_id: null, service_type: 'Lawn Care', recurring_pattern: 'monthly', recurring_interval_days: null, service_address_city: null, ...changes });
  const codes = (body) => body.warnings.map((w) => w.code);
  beforeEach(() => { operatingLayer.summarizeProtocolContext.mockReturnValue(gatedSummary()); });

  test('a North Port visit: Nutra-TECH is not selected, gets no amount and says why; the plan warning shows', async () => {
    visitRows = [june({ service_address_city: 'North Port' })];
    const body = await lawnMix({ month: '6', scheduledServiceId: VISIT });
    const nutra = itemFor(body, NUTRA);
    expect(nutra).toMatchObject({ selected: false, jobMix: null, plannedMix: null, fullTankMix: null });
    expect(nutra.unavailable.reason).toMatch(/North Port holds this product/);
    expect(nutra.gateNotes.map((n) => n.key)).toContain(WINDOW_KEY);
    expect(body.selectedItems.map((item) => item.product?.name)).not.toContain(NUTRA);
    expect(codes(body)).toContain('lawn_v13_north_port_product_window');
    expect(body.warnings.find((w) => w.code === 'lawn_v13_north_port_product_window').message).toMatch(/plan holds it back/);
  });

  test('the city resolves the way the plan resolves it: stamped address, then turf profile municipality, then customer city', async () => {
    visitRows = [june()];
    customerRows = [{ city: 'North Port' }];
    expect(itemFor(await lawnMix({ month: '6', scheduledServiceId: VISIT }), NUTRA)).toMatchObject({ selected: false, jobMix: null });
    profileRows = [{ municipality: 'Sarasota' }];
    expect(itemFor(await lawnMix({ month: '6', scheduledServiceId: VISIT }), NUTRA)).toMatchObject({ selected: true, jobMix: { amount: 120 } });
    visitRows = [june({ service_address_city: 'North Port' })];
    expect(itemFor(await lawnMix({ month: '6', scheduledServiceId: VISIT }), NUTRA)).toMatchObject({ selected: false, jobMix: null });
  });

  test('another city keeps the amount and shows no North Port warning', async () => {
    visitRows = [june({ service_address_city: 'Sarasota' })];
    const body = await lawnMix({ month: '6', scheduledServiceId: VISIT });
    expect(itemFor(body, NUTRA)).toMatchObject({ selected: true, jobMix: { amount: 120 } });
    expect(codes(body)).not.toContain('lawn_v13_north_port_product_window');
  });

  test('the reference sheet (no visit) keeps the amount and says North Port does not apply it June to September', async () => {
    const body = await lawnMix({ month: '6' });
    expect(itemFor(body, NUTRA)).toMatchObject({ selected: true, jobMix: { amount: 120 } });
    const warning = body.warnings.find((w) => w.code === 'lawn_v13_north_port_product_window');
    expect(warning).toMatchObject({ productName: NUTRA });
    expect(warning.message).toContain('North Port: not applied June to September');
    expect(body.warnings.filter((w) => w.code === 'lawn_v13_north_port_product_window')).toHaveLength(1);
  });

  test('a row without the product window gate gets no reference warning, and the gate off changes nothing', async () => {
    operatingLayer.summarizeProtocolContext.mockReturnValue(V13_SUMMARY);
    expect(codes(await lawnMix({ month: '6' }))).not.toContain('lawn_v13_north_port_product_window');
    delete process.env.GATE_LAWN_V13;
    expect(codes(await lawnMix({ month: '6', track: 'st_augustine' }))).not.toContain('lawn_v13_north_port_product_window');
  });
});

test('July is a spreader visit on the tank sheet: one whole-lawn line, the 0-0-50 at 1.0 lb (20261230223000)', async () => {
  const body = await lawnMix({ month: '7' });
  expect(body.items.filter((item) => item.role === 'base').map((item) => item.raw)).toEqual(['LESCO Elite 0-0-50 AM 18% S SOP Turfgrass Granular Fertilizer — 1.0 lb per 1,000 sq ft (0.5 lb K2O), spreader']);
});

// A visit on a 9x rounds series (recurring_pattern lawn_rounds_9) takes the step of its ROUND whatever calendar month the client sends
// (the schedule page sends the visit's calendar month with ?scheduledServiceId=): the sheet reads the round's step, its nitrogen target
// and its bag, the program rows of that step's window and the weed rows of the REAL date's window. Every other visit is unchanged.
describe('a 9x rounds visit takes the step of its round on the tank sheet', () => {
  const VISIT = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  const visit = (date, extra = {}) => ({ id: VISIT, customer_id: 'cust-1', property_id: null, scheduled_date: date, service_id: null, service_type: 'Lawn Care', recurring_pattern: 'lawn_rounds_9', recurring_interval_days: null, ...extra });
  const codes = (body) => body.warnings.map((w) => w.code);
  const secondary = (body) => String(body.visit.secondary || '');
  const lastWindowCall = () => operatingLayer.getProtocolWindowContext.mock.calls.map((call) => call[1]).filter((options) => options.roundStep).pop();

  test('round 3 (Mar 20, client month 3): February\'s 24-0-10 at 3.125 lb per 1,000 (0.75 lb N); March\'s weed mix', async () => {
    visitRows = [visit('2027-03-20')];
    const body = await lawnMix({ month: '3', track: 'st_augustine', scheduledServiceId: VISIT });
    expect(body.month).toBe('Feb');
    expect(body.selectedItems.map((item) => item.product.name)).toEqual([F24]);
    expect(itemFor(body, F24).jobMix).toMatchObject({ rateSource: 'target_n_analysis', targetNPer1000: 0.75, amountUnit: 'lb' });
    expect(itemFor(body, F24).jobMix.ratePer1000).toBeCloseTo(3.125, 3);
    expect(body.visit.objective.startsWith('N rate: 0.75 lb N.')).toBe(true);
    expect(lastWindowCall().roundStep).toMatchObject({ month: 2, spotMonth: 3 });
    expect(secondary(body)).toContain('Certainty Turf Herbicide');
    expect(secondary(body)).toContain('Blindside Herbicide');
    expect(codes(body)).not.toContain('lawn_v13_plan_cadence_unknown');
  });

  test('round 2 (Mar 10, St. Augustine): April\'s 9x Dimension bag (0.5 lb N) with February\'s green-up weed line: Celsius alone', async () => {
    visitRows = [visit('2027-03-10')];
    const body = await lawnMix({ month: '3', track: 'st_augustine', scheduledServiceId: VISIT });
    expect(body.month).toBe('Apr');
    expect(body.selectedItems.map((item) => item.product.name)).toEqual([DIMENSION]);
    expect(itemFor(body, DIMENSION).jobMix.ratePer1000).toBeCloseTo(4.0556, 2);
    expect(lastWindowCall().roundStep).toMatchObject({ month: 4, spotMonth: 2 });
    expect(secondary(body)).toContain('Celsius WG');
    expect(secondary(body)).not.toContain('Certainty Turf Herbicide');
    expect(secondary(body)).not.toContain('Blindside');
    expect(codes(body)).not.toContain('lawn_v13_plan_cadence_unknown');
  });

  test('round 2 (Mar 10) on bermuda: March\'s weed mix (the green-up rule is St. Augustine\'s)', async () => {
    visitRows = [visit('2027-03-10')];
    const body = await lawnMix({ month: '3', track: 'bermuda', scheduledServiceId: VISIT });
    expect(lastWindowCall().roundStep).toMatchObject({ month: 4, spotMonth: 3 });
    expect(secondary(body)).toContain('Certainty Turf Herbicide');
  });

  test('a 12x and a legacy 9x visit keep the calendar month: February 24-0-10 at 2.083 lb (0.5 lb N), no roundStep', async () => {
    for (const pattern of ['monthly', 'every_6_weeks', 'custom', null]) {
      operatingLayer.getProtocolWindowContext.mockClear();
      visitRows = [visit('2027-02-10', { recurring_pattern: pattern, recurring_interval_days: pattern === 'custom' ? 42 : null })];
      const body = await lawnMix({ month: '2', track: 'st_augustine', scheduledServiceId: VISIT });
      expect(body.month).toBe('Feb');
      expect(itemFor(body, F24).jobMix.ratePer1000).toBeCloseTo(2.0833, 3);
      expect(operatingLayer.getProtocolWindowContext.mock.calls.every((call) => !call[1].roundStep)).toBe(true);
    }
  });

  test('the reference sheet (no visit) is the calendar month it was asked for', async () => {
    const body = await lawnMix({ month: '3', track: 'st_augustine' });
    expect(body.month).toBe('Mar');
  });

  test('North Port, round 3 on Apr 5: the 24-0-10 is held with the ban warning; Mar 25 plans it', async () => {
    visitRows = [visit('2027-04-05', { service_address_city: 'North Port' })];
    const held = await lawnMix({ month: '4', track: 'st_augustine', scheduledServiceId: VISIT });
    expect(itemFor(held, F24)).toMatchObject({ selected: false, selectionReason: 'north_port_rounds_nitrogen', jobMix: null });
    expect(held.warnings.find((w) => w.code === 'lawn_rounds_north_port_nitrogen').message).toMatch(/North Port bans nitrogen and phosphorus from April 1 to September 30/);
    visitRows = [visit('2027-03-25', { service_address_city: 'North Port' })];
    const before = await lawnMix({ month: '3', track: 'st_augustine', scheduledServiceId: VISIT });
    expect(itemFor(before, F24)).toMatchObject({ selected: true });
    expect(itemFor(before, F24).jobMix.ratePer1000).toBeCloseTo(3.125, 3);
    expect(codes(before)).not.toContain('lawn_rounds_north_port_nitrogen');
  });

  test('North Port, round 2 on Feb 20 and Mar 10: the April Dimension row\'s stored northPortBlocked gate gives no note (the ban starts Apr 1); a legacy 9x April visit still gets it', async () => {
    operatingLayer.summarizeProtocolContext.mockReturnValue({
      ...V13_SUMMARY, products: V13_SUMMARY.products.map((row) => (row.productId === 'dim' ? { ...row, gates: { northPortBlocked: true } } : row)),
    });
    const noteKeys = (body) => (itemFor(body, DIMENSION).gateNotes || []).map((note) => note.key);
    for (const date of ['2027-02-20', '2027-03-10']) {
      visitRows = [visit(date, { service_address_city: 'North Port' })];
      const body = await lawnMix({ month: '2', track: 'st_augustine', scheduledServiceId: VISIT });
      expect(body.selectedItems.map((item) => item.product.name)).toEqual([DIMENSION]);
      expect(noteKeys(body)).not.toContain('northPortBlocked');
      expect(JSON.stringify(body.warnings)).not.toMatch(/Not allowed in North Port/);
    }
    visitRows = [visit('2027-04-09', { service_address_city: 'North Port', recurring_pattern: 'custom', recurring_interval_days: 42 })];
    const legacy = await lawnMix({ month: '4', track: 'st_augustine', scheduledServiceId: VISIT });
    expect(noteKeys(legacy)).toContain('northPortBlocked');
  });
});

// The spring pre-emergent catch-up (owner 2026-10-29, lawn-rounds-catchup.js): a new customer's first rounds visit in round 3 with no
// pre-emergent on the ledger this year carries Dimension 2EW (0.5 fl oz per 1,000, hose, 1 gal) beside the round's bag, labelled; the sheet
// reads the plan's own decision, drops a capped line with a warning (never a block), and no other visit changes.
describe('the spring pre-emergent catch-up on the tank sheet', () => {
  const VISIT = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  const DIM_2EW = 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide';
  const LABEL = 'Spring pre-emergent catch-up for a new customer';
  const visit = (date, extra = {}) => ({ id: VISIT, customer_id: 'cust-1', property_id: null, scheduled_date: date, service_id: null, service_type: 'Lawn Care', recurring_pattern: 'lawn_rounds_9', recurring_interval_days: null, ...extra });
  const codes = (body) => body.warnings.map((w) => w.code);
  const lastWindowCall = () => operatingLayer.getProtocolWindowContext.mock.calls.map((call) => call[1]).filter((options) => options.roundStep).pop();

  let earlierVisit = null;
  let ledger = [];
  let savedDim2;
  let added;
  beforeEach(() => {
    earlierVisit = null;
    ledger = [];
    const idx = CATALOG.findIndex((p) => p.id === 'dim2');
    savedDim2 = CATALOG[idx];
    added = { id: 'd2ew', name: DIM_2EW, aliases: [], active_ingredient: 'dithiopyr', default_rate_per_1000: 0.5, rate_unit: 'fl oz', cost_per_unit: 1, cost_unit: 'fl oz' };
    CATALOG[idx] = added;
    operatingLayer.summarizeProtocolContext.mockReturnValue({
      ...V13_SUMMARY,
      products: [
        ...V13_SUMMARY.products.filter((r) => r.productId !== 'dim2'),
        { productId: 'd2ew', role: 'pre_emergent', applicationMode: 'broadcast', ratePer1000: 0.5, rateUnit: 'fl oz', carrierGalPer1000: 1, defaultInPlan: true, gates: { annualCounter: 'prodiamine_oz_per_1000' } },
      ],
    });
    const baseImplementation = db.getMockImplementation();
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') {
        const query = readQuery(visitRows);
        for (const method of ['whereNot', 'whereNotIn', 'orWhere']) query[method] = jest.fn(() => query);
        // The decision reads the visit's parent, then looks for an earlier visit of its series; the sheet loads the visit itself.
        query.first = jest.fn(async (...columns) => (columns[0] === 'recurring_parent_id' ? { recurring_parent_id: null }
          : (columns.length === 1 && columns[0] === 'id' ? earlierVisit : visitRows[0] || null)));
        return query;
      }
      if (table === 'property_application_history as pah') {
        const query = readQuery(ledger);
        for (const method of ['leftJoin', 'whereNull', 'whereNotIn', 'orWhereRaw', 'whereRaw']) query[method] = jest.fn(() => query);
        return query;
      }
      return baseImplementation(table);
    });
  });
  afterEach(() => { CATALOG[CATALOG.indexOf(added)] = savedDim2; });

  const sheet = (date = '2027-03-20', extra = {}) => { visitRows = [visit(date, extra)]; return lawnMix({ month: '3', track: 'st_augustine', scheduledServiceId: VISIT }); };

  test('first visit, no pre-emergent this year: the bag and Dimension 2EW at 0.5 fl oz, hose, 1 gal, labelled; round 3 stays 0.75 lb N', async () => {
    const body = await sheet();
    expect(body.selectedItems.map((item) => item.product.name)).toEqual([F24, DIM_2EW]);
    const line = itemFor(body, DIM_2EW);
    expect(line).toMatchObject({ selected: true, roundsCatchUp: true, roundsCatchUpLabel: LABEL });
    expect(line.jobMix).toMatchObject({ ratePer1000: 0.5, rateUnit: 'fl oz', amount: 5, carrierGallons: 10 });
    expect(line.gateNotes.find((note) => note.key === 'roundsCatchUp').text).toMatch(new RegExp(`^${LABEL}\\.`));
    expect(itemFor(body, F24).jobMix).toMatchObject({ targetNPer1000: 0.75 });
    expect(lastWindowCall().roundStep).toMatchObject({ month: 2, spotMonth: 3, catchUp: true });
    expect(body.blocks).toEqual([]);
    expect(codes(body)).not.toContain('lawn_rounds_catchup_unavailable');
  });

  test('no sprayer picked and the big tanks differ: the catch-up hose pass keeps its own 1 gal per 1,000, no tank\'s', async () => {
    const tanks = [
      { id: 'cal-1', equipment_system_id: 'tank1', system_name: '110-Gallon Spray Tank #1', system_type: 'tank', carrier_gal_per_1000: 2, tank_capacity_gal: 110, calibration_status: 'field_verified', expires_at: null },
      { id: 'cal-2', equipment_system_id: 'tank2', system_name: 'Udor tank #2', system_type: 'tank', carrier_gal_per_1000: 4, tank_capacity_gal: 110, calibration_status: 'owner_estimate', expires_at: null },
    ];
    const base = db.getMockImplementation();
    db.mockImplementation((table) => (table === 'equipment_calibrations as ec' ? readQuery(tanks) : base(table)));
    const body = await sheet();
    expect(body.equipment.tankOptions).toHaveLength(2);
    expect(itemFor(body, DIM_2EW).jobMix).toMatchObject({ amount: 5, carrierGallons: 10 });
    expect(itemFor(body, DIM_2EW)).not.toHaveProperty('carrierFromRig');
    // Each tank's full tank at the hose pass's 1 gal per 1,000: 110,000 sq ft, 55 fl oz on either tank.
    expect(itemFor(body, DIM_2EW).tankAmounts.tankOptions.map((option) => option.fullTank.amount)).toEqual([55, 55]);
    // Picking a tank keeps that amount: its full tank is sized at the line's own volume, not the tank's 2.0.
    const picked = await lawnMix({ month: '3', track: 'st_augustine', scheduledServiceId: VISIT, equipmentSystemId: 'tank1' });
    expect(itemFor(picked, DIM_2EW).fullTankMix).toMatchObject({ amount: 55 });
    // A visit with its own assigned rig sizes on it: no "No sprayer picked", no per-tank lines.
    const assigned = await sheet('2027-03-20', { assigned_equipment_system_id: 'tank1' });
    expect(assigned.equipment).toMatchObject({ systemName: '110-Gallon Spray Tank #1', carrierGalPer1000: 2 });
    expect(assigned.equipment.tankOptions).toBeUndefined();
    expect(itemFor(assigned, DIM_2EW).tankAmounts.tankOptions).toBeUndefined();
    // A visit assigned by calibration only resolves that calibration's sprayer the same way.
    const withTanks = db.getMockImplementation();
    db.mockImplementation((table) => (table === 'equipment_calibrations' ? readQuery([{ equipment_system_id: 'tank1' }]) : withTanks(table)));
    const byCalibration = await sheet('2027-03-20', { assigned_calibration_id: 'cal-1' });
    expect(byCalibration.equipment.tankOptions).toBeUndefined();
    expect(db).toHaveBeenCalledWith('equipment_calibrations');
  });

  test('a pre-emergent on the ledger this year: no catch-up, and the window read asks for none', async () => {
    ledger = [{ id: 'h1' }];
    const body = await sheet();
    expect(body.selectedItems.map((item) => item.product.name)).toEqual([F24]);
    expect(body.items.some((item) => item.roundsCatchUp)).toBe(false);
    expect(lastWindowCall().roundStep.catchUp).toBeUndefined();
  });

  test('an earlier visit in the series: no catch-up', async () => {
    earlierVisit = { id: 'earlier' };
    const body = await sheet();
    expect(body.selectedItems.map((item) => item.product.name)).toEqual([F24]);
  });

  test('a capped 2EW: the line leaves with a warning and the sheet has no block', async () => {
    mockCheckLimits.mockImplementation(async (_customer, productId) => (productId === 'd2ew'
      ? { allowed: false, blocks: [{ type: 'annual_max_rate', message: 'Dimension 2EW: dithiopyr 114% of the yearly label cap.' }], warnings: [] }
      : { allowed: true, blocks: [], warnings: [] }));
    const body = await sheet();
    expect(body.selectedItems.map((item) => item.product.name)).toEqual([F24]);
    expect(body.items.some((item) => item.roundsCatchUp)).toBe(false);
    expect(body.blocks).toEqual([]);
    expect(body.warnings.find((w) => w.code === 'lawn_rounds_catchup_unavailable').message).toMatch(/not planned on this visit \(a yearly application limit is reached\)/);
  });

  test('an inactive 2EW product: the line leaves with the plan\'s warning, no block', async () => {
    added.active = false;
    const body = await sheet();
    expect(body.selectedItems.map((item) => item.product.name)).toEqual([F24]);
    expect(body.blocks).toEqual([]);
    expect(body.warnings.find((w) => w.code === 'lawn_rounds_catchup_unavailable').message).toMatch(/is inactive/);
  });

  test('a first round-4 visit (May 5) and a 12x March visit: no catch-up', async () => {
    const may = await sheet('2027-05-05');
    expect(may.items.some((item) => item.roundsCatchUp)).toBe(false);
    visitRows = [visit('2027-03-20', { recurring_pattern: 'monthly' })];
    const twelveX = await lawnMix({ month: '3', track: 'st_augustine', scheduledServiceId: VISIT });
    expect(twelveX.items.some((item) => item.roundsCatchUp)).toBe(false);
    expect(operatingLayer.getProtocolWindowContext.mock.calls.every((call) => !call[1].roundStep?.catchUp)).toBe(true);
  });
});

// Owner 2026-11-27: the tank sheet shows every product's amount; spot work gets the 4 gal FlowZone amount. The fill amounts
// (lawn-tank-reference.js) read the staged row's rate, the line's own spray volume, else the sprayer's calibration.
describe('the tank sheet fill amounts on the v13 program', () => {
  const BACKPACK = {
    id: 'cal-bp', equipment_system_id: 'backpack', system_name: 'FlowZone Typhoon Backpack', system_type: 'backpack',
    carrier_gal_per_1000: 1.33, tank_capacity_gal: 4, calibration_status: 'estimated', expires_at: '2099-01-01T00:00:00Z',
  };
  beforeEach(() => {
    const base = db.getMockImplementation();
    db.mockImplementation((table) => {
      const query = base(table);
      if (table !== 'equipment_calibrations as ec') return query;
      query.where = jest.fn((key, value) => {
        if (key === 'es.system_type' && value === 'backpack') query.catch = (onRejected) => Promise.resolve([BACKPACK]).catch(onRejected);
        return query;
      });
      return query;
    });
  });

  test('May: Tetrino on its row\'s 2 gal, per 100 gal and per 110 gal; Arena on its line\'s 4 gal; Celsius on the FlowZone test; the surfactant as 0.25% of the fill', async () => {
    const body = await lawnMix({ month: '5' });
    // amount = rate per 1,000 sq ft x (tank gallons / carrier gal per 1,000 sq ft)
    expect(itemFor(body, TETRINO).tankAmounts).toMatchObject({
      application: 'spray', bigTank: true, ratePer1000: 0.367, rateSource: 'protocol_rate', applyAlone: true, mixWith: null,
      per100Gal: { gallons: 100, amount: 18.35, amountUnit: 'fl oz', carrierGalPer1000: 2, carrierSource: 'row' },
      fullTank: { gallons: 110, amount: 20.185 },
      backpack4Gal: { gallons: 4, amount: 0.734, carrierGalPer1000: 2 },
    });
    // A spot row (the plan gives it no job quantity) still has its fill amounts on the sheet, and its plan state rides along.
    const arena = itemFor(body, 'Arena 50 WDG');
    expect(arena.jobMix).toBeNull();
    expect(arena.tankAmounts).toMatchObject({
      planState: 'spot', bigTank: false, per100Gal: null, fixedCarrierGalPer1000: 4, fixedCarrierSource: 'line',
      // The label-rate row states no rate: the recipe line's 6.2 g (0.2187 oz), never the catalog's 0.29 oz.
      ratePer1000: 0.2187, rateSource: 'recipe_line_rate',
      backpack4Gal: { amount: 0.219, amountUnit: 'oz', metricAmount: 6.2, metricUnit: 'g', carrierGalPer1000: 4, carrierSource: 'line' },
      // The FlowZone puts out 1.33, not the line's 4 gal: the card says how to put the dose on; the spot row needs no big-tank check.
      volumeChecks: [{ use: null, sprayerName: 'FlowZone Typhoon Backpack', labelGalPer1000: 4, sprayerGalPer1000: 1.33 }],
    });
    expect(itemFor(body, 'Celsius WG').tankAmounts).toMatchObject({
      ratePer1000: 0.085, backpack4Gal: { amount: 0.256, amountUnit: 'oz', carrierGalPer1000: 1.33, carrierSource: 'calibration' },
    });
    expect(itemFor(body, 'LESCO 90/10 Nonionic Surfactant').tankAmounts).toMatchObject({
      concentrationPercent: 0.25, mixWith: 'Celsius WG', backpack4Gal: { amount: 1.28, amountUnit: 'fl oz', carrierSource: 'concentration' },
      surfactantNote: 'Leave the surfactant out if it is 90°F or hotter.',
    });
    expect(body.warnings).toContainEqual(expect.objectContaining({
      code: 'backpack_calibration_overdue_or_estimated',
      message: 'Sprayer not field tested: FlowZone Typhoon Backpack at 1.33 gal per 1,000 sq ft (estimated, not field tested). Amounts below assume that. Test the sprayer.',
    }));
  });

  test('no sprayer picked and the big tanks differ (owner 2026-11-27: 2.0 and 4.0): a named amount per tank, Tetrino on its row\'s 2 gal in both, and each tank\'s line', async () => {
    const tanks = [
      { id: 'cal-1', equipment_system_id: 'tank1', system_name: '110-Gallon Spray Tank #1', system_type: 'tank', carrier_gal_per_1000: 2, tank_capacity_gal: 110, calibration_status: 'field_verified', expires_at: null, verification_notes: 'Tank counts.' },
      { id: 'cal-2', equipment_system_id: 'tank2', system_name: 'Udor tank #2', system_type: 'tank', carrier_gal_per_1000: 4, tank_capacity_gal: 110, calibration_status: 'owner_estimate', expires_at: null },
    ];
    const base = db.getMockImplementation();
    db.mockImplementation((table) => (table === 'equipment_calibrations as ec' ? readQuery(tanks) : base(table)));
    const body = await lawnMix({ month: '5' });
    const { tankOptions } = itemFor(body, TETRINO).tankAmounts;
    expect(tankOptions.map((option) => [option.sprayerName, option.fullTank.amount])).toEqual([['110-Gallon Spray Tank #1', 20.185], ['Udor tank #2', 20.185]]);
    expect(itemFor(body, TETRINO).tankAmounts.volumeChecks).toContainEqual(expect.objectContaining({ sprayerName: 'Udor tank #2', labelGalPer1000: 2, sprayerGalPer1000: 4 }));
    expect(body.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'sprayer_number', message: '110-Gallon Spray Tank #1: 2 gal per 1,000 sq ft, from tank counts.' }),
      expect.objectContaining({ code: 'other_tank_sprayer_number', message: 'Udor tank #2: 4 gal per 1,000 sq ft, owner estimate.' }),
    ]));
    // No single coverage or full-tank mix: each tank's coverage, named.
    expect(body.equipment).toMatchObject({ tankCoverageSqft: null, carrierGalPer1000: null, equipmentSystemId: null, systemName: 'No sprayer picked: 110-Gallon Spray Tank #1 or Udor tank #2' });
    // An area mix keeps its product amount, not the first tank's spray volume.
    const january = await lawnMix({ month: '1' });
    expect(itemFor(january, NUTRA).jobMix).toMatchObject({ amount: 60, carrierGallons: null });
    expect(body.equipment.tankOptions.map((option) => [option.systemName, option.tankCoverageSqft])).toEqual([['110-Gallon Spray Tank #1', 55000], ['Udor tank #2', 27500]]);
    expect(itemFor(body, TETRINO)).toMatchObject({ fullTankMix: null, plannedFullTankMix: null });
    // A failed tank list read fails the sheet, never one tank's number alone.
    db.mockImplementation((table) => {
      if (table !== 'equipment_calibrations as ec') return base(table);
      const query = readQuery(tanks);
      query.then = (onFulfilled, onRejected) => Promise.reject(new Error('read failed')).then(onFulfilled, onRejected);
      return query;
    });
    const res = { json: jest.fn(), status: jest.fn() };
    const next = jest.fn();
    await handler({ query: { track: 'bermuda', lawnSqft: '10000', month: '5' } }, res, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'read failed' }));
    db.mockImplementation((table) => (table === 'equipment_calibrations as ec' ? readQuery(tanks) : base(table)));
    // A picked sprayer: its own amount only.
    const picked = await lawnMix({ month: '5', equipmentSystemId: 'tank1' });
    expect(itemFor(picked, TETRINO).tankAmounts.tankOptions).toBeUndefined();
    expect(picked.warnings.map((warning) => warning.code)).not.toContain('other_tank_sprayer_number');
    expect(picked.equipment.tankOptions).toBeUndefined();
  });

  test('the FlowZone on the owner\'s standing number (no expiry, owner 2026-11-27) gets a neutral note, not a test prompt', async () => {
    Object.assign(BACKPACK, { carrier_gal_per_1000: 2, calibration_status: 'owner_estimate', expires_at: null });
    try {
      const body = await lawnMix({ month: '5' });
      expect(body.warnings).toContainEqual({ code: 'backpack_sprayer_number', severity: 'note', equipmentSystemId: 'backpack', message: 'FlowZone Typhoon Backpack: 2 gal per 1,000 sq ft, owner estimate.' });
      expect(body.warnings.filter((warning) => /FlowZone/.test(warning.message)).map((warning) => warning.code)).toEqual(['backpack_sprayer_number']);
      expect(itemFor(body, 'Celsius WG').tankAmounts.backpack4Gal).toMatchObject({ amount: 0.17, carrierGalPer1000: 2, carrierSource: 'calibration' });
    } finally {
      Object.assign(BACKPACK, { carrier_gal_per_1000: 1.33, calibration_status: 'estimated', expires_at: '2099-01-01T00:00:00Z' });
    }
  });

  test('a granular bag is a spreader line: its rate, no tank amount', async () => {
    const body = await lawnMix({ month: '4', visitsPerYear: '12' });
    const bag = itemFor(body, F24).tankAmounts;
    expect(bag).toMatchObject({ application: 'spreader', rateUnit: 'lb', per100Gal: null, fullTank: null, backpack4Gal: null });
    expect(bag.ratePer1000).toBeCloseTo(3.125, 3);
    // Owner 2026-11-27 / 2026-12-04: its LESCO spreader number at that rate (3.125 is within 3% of the 3.1 lb row), badged math_estimate.
    expect(itemFor(body, F24).spreader).toMatchObject({ spreader: 'LESCO rotary', setting: 9.5, basis: 'math_estimate', text: 'Spreader: LESCO #9½, math estimate. Weigh test at first use.' });
    // A sprayed product gets no spreader field.
    expect(body.items.filter((item) => item.tankAmounts?.application === 'spray').every((item) => item.spreader === null)).toBe(true);
  });

  test('a technician gets the same fill amounts with no price field in them', async () => {
    const body = await lawnMix({ month: '5' }, { techRole: 'technician' });
    expect(JSON.stringify(itemFor(body, 'Celsius WG').tankAmounts)).not.toMatch(/cost|price/i);
    expect(itemFor(body, 'Celsius WG').tankAmounts.backpack4Gal).toMatchObject({ amount: 0.256 });
  });
});
