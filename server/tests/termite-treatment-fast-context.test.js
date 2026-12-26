// Termite short form contexts: which visits may use it, and what it loads.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/service-completion-profiles', () => ({ resolveCompletionProfileForScheduledService: jest.fn() }));

jest.mock('../services/closeout-dosage-hints', () => ({ loadCloseoutDosageHints: jest.fn() }));
jest.mock('../services/mosquito-rotation', () => ({ mosquitoMixFor: jest.fn(async () => ({ mix: 'polyzone', mixNote: 'why' })) }));

jest.mock('../services/rodent-trap-visits', () => ({ trapsLeftOut: jest.fn() }));

const { trapsLeftOut } = require('../services/rodent-trap-visits');
const { loadCloseoutDosageHints } = require('../services/closeout-dosage-hints');
const { resolveCompletionProfileForScheduledService } = require('../services/service-completion-profiles');
const { buildTermiteTreatmentFastContext, buildTermiteInspectionFastContext, buildRodentTrappingFastContext, buildMosquitoFastContext } = require('../services/termite-treatment-fast-context');
const { serviceKeys } = require('../../shared/termite-short-form.json');
const { serviceKeys: TRAPPING_KEYS } = require('../../shared/rodent-trapping-short-form.json');
const { serviceKeys: MOSQUITO_KEYS } = require('../../shared/mosquito-short-form.json');
const { VISIT_FACTS_CONTRACT } = require('../config/visit-facts-contract');

const PROFILE = { category: 'termite', serviceKey: 'termite_trenching', findingsType: 'termite_treatment', projectBacked: false, requiresProject: false, companions: [] };
const VISIT = { id: 'visit-1', customer_id: 'cust-1', property_id: 'prop-1', service_type: 'Termite Trenching Service', scheduled_date: '2026-12-23', status: 'confirmed', visit_id: null };
const CATALOG = [{ id: 'sc', name: 'Termidor SC', epa_reg_number: '7969-210', inventory_on_hand: '2' }];

function fakeKnex(tables) {
  const knex = (table) => {
    const data = tables[table];
    const chain = {};
    for (const m of ['where', 'whereNot', 'whereIn', 'whereNull', 'whereRaw', 'leftJoin', 'join', 'orderBy', 'limit', 'select']) chain[m] = () => chain;
    const settle = () => (data instanceof Error ? Promise.reject(data) : Promise.resolve(data));
    chain.first = async () => { const rows = await settle(); return Array.isArray(rows) ? rows[0] : rows; };
    chain.then = (resolve, reject) => settle().then((rows) => rows || []).then(resolve, reject);
    chain.catch = (reject) => chain.then((rows) => rows, reject);
    return chain;
  };
  knex.raw = (sql) => ({ sql });
  return knex;
}
const build = ({ visit = {}, profile = {}, ...tables } = {}) => {
  resolveCompletionProfileForScheduledService.mockResolvedValue(profile && { ...PROFILE, ...profile });
  return buildTermiteTreatmentFastContext('visit-1', fakeKnex({ scheduled_services: { ...VISIT, ...visit }, products_catalog: CATALOG, ...tables }));
};

test('an open trench visit loads its catalog, booked work and the feet traced for it', async () => {
  expect(await build({ treatment_zone_maps: { linear_ft: '160.4' } })).toMatchObject({
    ok: true, eligible: true, bookedWork: 'trench', tracedFeet: 160, wrapUp: true, service: { id: 'visit-1', serviceKey: 'termite_trenching' }, products: [{ id: 'sc' }],
  });
});

test('a failed trace read leaves the feet for the tech', async () => {
  expect(await build({ treatment_zone_maps: new Error('down') })).toMatchObject({ eligible: true, tracedFeet: null });
});

test('the feet on file and the quoted depth come along; two quoted depths are neither', async () => {
  loadCloseoutDosageHints.mockResolvedValueOnce({ linearFtPerimeter: 182 });
  const visit = { source_estimate_id: 'est-1' };
  expect(await build({ visit, estimates: { estimate_data: { result: { lineItems: [{ service: 'trenching', trenchDepthFt: 1.5 }] } } } })).toMatchObject({ tracedFeet: null, homeFeet: 182, quotedDepthFt: 1.5 });
  const two = JSON.stringify({ result: { lineItems: [{ service: 'trenching', trenchDepthFt: 1 }, { service: 'trenching', trenchDepthFt: 2 }] } });
  expect(await build({ visit, estimates: { estimate_data: two } })).toMatchObject({ homeFeet: null, quotedDepthFt: null });
  expect(await build({ visit, estimates: new Error('down') })).toMatchObject({ eligible: true, quotedDepthFt: null });
});

test('the feet the estimate priced, in each shape a trenching line is saved in; two that differ are neither', async () => {
  const feet = async (...lines) => (await build({ visit: { source_estimate_id: 'est-1' }, estimates: { estimate_data: { result: { lineItems: lines.map((line) => ({ service: 'trenching', ...line })) } } } })).quotedFeet;
  expect(await feet({ perimeter: 160, dirtLF: 120, concreteLF: 40 })).toBe(160);
  expect(await feet({ perimeter: 160 })).toBe(160);
  expect(await feet({ detail: '120 LF dirt + 40 LF concrete | Termidor SC' })).toBe(160);
  expect(await feet({ detail: 'Perimeter LF required' })).toBeNull();
  expect(await feet({ perimeter: 160 }, { perimeter: 90 })).toBeNull();
  expect(await build()).toMatchObject({ quotedFeet: null, quotedDepthFt: null });
});

test('a revised estimate gives its current depth, not the one an older engine result kept', async () => {
  const line = (trenchDepthFt) => ({ service: 'trenching', name: 'Trenching', price: 900, trenchDepthFt });
  const estimate_data = { result: { oneTime: { items: [line(2)] } }, engineResult: { lineItems: [line(1)] } };
  const visit = { source_estimate_id: 'est-1' };
  expect(await build({ visit, estimates: { estimate_data, pricing_authority: 'SERVER' } })).toMatchObject({ quotedDepthFt: 2 });
  expect(await build({ visit, estimates: { estimate_data: JSON.stringify(estimate_data) } })).toMatchObject({ quotedDepthFt: 2 });
  expect(await build({ visit, estimates: { estimate_data: { engineResult: { lineItems: [line(1.5)] } } } })).toMatchObject({ quotedDepthFt: 1.5 });
});

test('every termite treatment type but the new-construction pre-treat', async () => {
  const keys = VISIT_FACTS_CONTRACT.termite_treatment.catalogKeys.filter((key) => key !== 'termite_pretreatment');
  expect(Object.keys(serviceKeys).sort()).toEqual([...keys].sort());
  for (const serviceKey of keys) expect(await build({ profile: { serviceKey } })).toMatchObject({ eligible: true, bookedWork: serviceKeys[serviceKey] });
  for (const profile of [{ serviceKey: 'termite_pretreatment' }, { serviceKey: 'wdo_inspection', findingsType: 'wdo_inspection' }, { findingsType: null }]) {
    expect(await build({ profile })).toEqual({ ok: false, reason: 'not_termite_treatment' });
  }
});

test.each([
  ['project_backed', { profile: { projectBacked: true } }],
  ['has_companions', { profile: { companions: [{ type: 'cockroach' }] } }],
  ['grouped_visit', { visit: { visit_id: 'v' }, service_visits: { status: 'open' } }],
  ['grouped_visit', { visit: { visit_id: 'v' } }],
  ['terminal_status', { visit: { status: 'completed' } }],
  ['profile_unavailable', { profile: null }],
  ['catalog_unavailable', { products_catalog: new Error('down') }],
])('%s takes the full form or a retry', async (reason, setup) => {
  expect(await build(setup)).toMatchObject({ ok: true, eligible: false, reason });
});

test('a missing visit is not_found', async () => {
  resolveCompletionProfileForScheduledService.mockResolvedValue(PROFILE);
  expect(await buildTermiteTreatmentFastContext('nope', fakeKnex({}))).toEqual({ ok: false, reason: 'not_found' });
});

describe('the inspection', () => {
  const inspect = ({ visit = {}, profile = {} } = {}) => {
    resolveCompletionProfileForScheduledService.mockResolvedValue({ ...PROFILE, serviceKey: 'termite_inspection', findingsType: 'termite_inspection', ...profile });
    return buildTermiteInspectionFastContext('visit-1', fakeKnex({ scheduled_services: { ...VISIT, ...visit }, products_catalog: new Error('never read') }));
  };

  test('loads its visit and no products', async () => {
    const ctx = await inspect();
    expect(ctx).toMatchObject({ ok: true, eligible: true, reason: null, wrapUp: true, service: { id: 'visit-1', serviceKey: 'termite_inspection' } });
    expect(ctx).not.toHaveProperty('products');
  });

  test('a WDO inspection and a treatment are other types; a closed, project or companion visit takes the full form', async () => {
    for (const findingsType of ['wdo_inspection', 'termite_treatment', null]) expect(await inspect({ profile: { findingsType } })).toEqual({ ok: false, reason: 'not_termite_inspection' });
    expect(await inspect({ visit: { status: 'completed' } })).toMatchObject({ eligible: false, reason: 'terminal_status' });
    expect(await inspect({ profile: { projectBacked: true } })).toMatchObject({ eligible: false, reason: 'project_backed' });
    expect(await inspect({ profile: { companions: [{ type: 'cockroach' }] } })).toMatchObject({ eligible: false, reason: 'has_companions' });
  });
});

test('rodent trapping: every trapping type but the ones with sealing or cleanup, and no products', async () => {
  const trap = (serviceKey, visit = {}) => {
    resolveCompletionProfileForScheduledService.mockResolvedValue({ ...PROFILE, category: 'rodent', serviceKey, findingsType: 'rodent_trapping' });
    return buildRodentTrappingFastContext('visit-1', fakeKnex({ scheduled_services: { ...VISIT, ...visit }, products_catalog: new Error('never read') }));
  };
  for (const serviceKey of VISIT_FACTS_CONTRACT.rodent_trapping.catalogKeys) {
    const combined = /_(?:exclusion|sanitation)/.test(serviceKey);
    expect([serviceKey, TRAPPING_KEYS.includes(serviceKey)]).toEqual([serviceKey, !combined]);
    const ctx = await trap(serviceKey);
    if (combined) expect(ctx).toEqual({ ok: false, reason: 'not_rodent_trapping' });
    else expect(ctx).toMatchObject({ ok: true, eligible: true, wrapUp: true, service: { serviceKey } });
  }
  trapsLeftOut.mockResolvedValue(true);
  expect(await trap('rodent_trapping')).toMatchObject({ eligible: true, trapsOut: true });
  trapsLeftOut.mockRejectedValue(new Error('down'));
  expect(await trap('rodent_trapping')).toMatchObject({ eligible: true, trapsOut: false });
  expect(await trap('rodent_trapping', { status: 'completed' })).toMatchObject({ eligible: false, reason: 'terminal_status' });
});

test('mosquito: the plans and the one-time spray load the catalog and the yard; a misting system is another type', async () => {
  const load = (profile, products = CATALOG) => {
    resolveCompletionProfileForScheduledService.mockResolvedValue({ ...PROFILE, category: 'mosquito', findingsType: null, ...profile });
    return buildMosquitoFastContext('visit-1', fakeKnex({ scheduled_services: VISIT, products_catalog: products }));
  };
  expect([...MOSQUITO_KEYS].sort()).toEqual([...VISIT_FACTS_CONTRACT.mosquito.catalogKeys, ...VISIT_FACTS_CONTRACT.mosquito_event.catalogKeys].sort());
  loadCloseoutDosageHints.mockResolvedValue({ mosquitoAreaSqft: 6500, mosquitoAreaEstimated: true });
  expect(await load({ serviceKey: 'mosquito_monthly' })).toMatchObject({ eligible: true, typed: false, yardSqft: 6500, yardEstimated: true, mix: 'polyzone', mixNote: 'why', products: [{ id: 'sc' }] });
  expect(loadCloseoutDosageHints.mock.calls[0][1]).toMatchObject({ id: 'visit-1', customer_id: 'cust-1' });
  loadCloseoutDosageHints.mockResolvedValue(null);
  expect(await load({ serviceKey: 'mosquito_one_time', findingsType: 'mosquito_event' })).toMatchObject({ eligible: true, typed: true, yardSqft: null, yardEstimated: false });
  expect(await load({ serviceKey: 'mosquito_monthly' }, new Error('down'))).toMatchObject({ eligible: false, reason: 'catalog_unavailable' });
  for (const profile of [{ serviceKey: 'mosquito_misting_service' }, { serviceKey: 'mosquito_monthly', findingsType: 'flea' }]) expect(await load(profile)).toEqual({ ok: false, reason: 'not_mosquito' });
});
