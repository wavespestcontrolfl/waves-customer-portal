// Termite treatment short form context: which visits may use it, and what it loads.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/service-completion-profiles', () => ({ resolveCompletionProfileForScheduledService: jest.fn() }));

const { resolveCompletionProfileForScheduledService } = require('../services/service-completion-profiles');
const { buildTermiteTreatmentFastContext } = require('../services/termite-treatment-fast-context');
const { serviceKeys } = require('../../shared/termite-short-form.json');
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
