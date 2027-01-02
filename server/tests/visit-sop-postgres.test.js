// The SOP on a visit through PostgreSQL: the tables, which SOP a visit gets, the revision saved when it is finished, and the
// "this step is wrong" reports. Needs a migrated database (the Database suite in CI). Every fixture rolls back.
const SKIP = !process.env.DATABASE_URL;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.GATE_STAFF_DEFAULT_DENY = 'true'; // as in production: a technician reaches only the listed routes

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/twilio', () => ({}));
jest.mock('../services/product-label-rates', () => ({ ...jest.requireActual('../services/product-label-rates'), checkReviewedRateSources: jest.fn() }));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUsers: jest.fn(async () => ({ sent: 0 })) }));

const { randomUUID } = require('crypto');
const knex = require('knex');
const logger = require('../services/logger');
const { checkReviewedRateSources } = require('../services/product-label-rates');
const migration = require('../models/migrations/20261222050000_visit_sops');
const { keepRevision, loadVisitSop, saveVisitSop } = require('../services/visit-sop');
const { reportStep, openReports, closeReport } = require('../services/sop-step-reports');
const { markComplete } = require('../services/track-transitions');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
let database;
let mockPg;

describeDb('SOP on the job (PostgreSQL)', () => {
  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
  });
  beforeEach(async () => { jest.clearAllMocks(); checkReviewedRateSources.mockResolvedValue({}); mockPg = await database.transaction(); });
  afterEach(async () => { const trx = mockPg; mockPg = database; await trx.rollback(); });
  afterAll(() => database?.destroy());

  async function catalog(serviceKey) {
    return (await mockPg('services').where({ service_key: serviceKey }).first('id', 'name')) || {};
  }
  async function visit(serviceKey, { grass, ...fields } = {}) {
    const customerId = randomUUID();
    await mockPg('customers').insert({ id: customerId, first_name: 'Fixture', last_name: 'Customer', phone: '+15005550006' });
    if (grass) await mockPg('customer_turf_profiles').insert({ customer_id: customerId, grass_type: grass, track_key: grass, active: true });
    const service = await catalog(serviceKey);
    const [row] = await mockPg('scheduled_services').insert({
      customer_id: customerId, scheduled_date: '2026-06-10', service_type: service.name, service_id: service.id, status: 'on_site', track_state: 'on_property', ...fields,
    }).returning('id');
    return row.id;
  }
  const savedFor = (id) => mockPg('visit_sops').where({ scheduled_service_id: id }).first();

  test('down removes only what this migration added, and up restores it (idempotent)', async () => {
    await migration.down(mockPg);
    expect(await mockPg.schema.hasTable('visit_sops')).toBe(false);
    await migration.up(mockPg);
    await migration.up(mockPg);
    for (const name of ['sop_revisions', 'visit_sops', 'sop_step_reports']) expect(await mockPg.schema.hasTable(name)).toBe(true);
  });

  test('finishing a visit saves the revision the technician saw, with its wording, and the first save stands', async () => {
    const id = await visit('pest_general_quarterly');
    const sop = await loadVisitSop(id);
    expect(sop).toMatchObject({ available: true, revision: expect.stringMatching(/^[0-9a-f]{10}$/) });
    expect(await savedFor(id)).toBeUndefined();
    expect(await markComplete(id)).toMatchObject({ ok: true, state: 'complete' });
    expect(await savedFor(id)).toMatchObject({ revision: sop.revision, reason: null });
    const kept = await mockPg('sop_revisions').where({ revision: sop.revision }).first();
    expect(kept.content.primaryLines).toEqual(sop.primaryLines);
    expect(kept.content.gear).toEqual(sop.gear);
    expect(sop.gear.map((item) => item.name)).toContain('B&G sprayer');
    expect(kept.content.generatedDate).toBeUndefined();
    const { saved_at: first } = await savedFor(id);
    await saveVisitSop(id);
    expect((await savedFor(id)).saved_at).toEqual(first);
  });

  test('a tree & shrub visit still to do has its card: the plan, the next visit and the amounts for the home, none of it saved', async () => {
    const id = await visit('tree_shrub_program', { recurring_pattern: 'bimonthly', scheduled_date: '2026-06-10', created_at: '2026-05-01' }); // booked before bed weeds became their own service
    const { customer_id: customerId, service_id: serviceId } = await mockPg('scheduled_services').where({ id }).first();
    const [{ id: propertyId }] = await mockPg('customer_properties').insert({ customer_id: customerId, address_line1: '1 Fixture Way', city: 'Bradenton',
      zip: '34205', address_key: `fixture-${id}`, active: true, is_primary: true, bed_sqft: 2000 }).returning('id');
    await mockPg('scheduled_services').where({ id }).update({ property_id: propertyId });
    const booked = (day, status) => mockPg('scheduled_services').insert({ customer_id: customerId, property_id: propertyId, service_id: serviceId, service_type: 'Tree & Shrub', scheduled_date: day, status });
    await booked('2026-07-01', 'cancelled');
    await booked('2026-08-10', 'pending');
    // Production's row was added by hand, so no migration has it.
    if (!await mockPg('products_catalog').whereILike('name', 'Snapshot 2.5TG%').first()) await mockPg('products_catalog').insert({ name: 'Snapshot 2.5TG', category: 'herbicide', active: true });
    const { treeShrub: card } = await loadVisitSop(id);
    expect(card).toMatchObject({ month: 'Jun', perYear: 6, nextDay: '2026-08-10' });
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('[tree-shrub'));
    expect(card.home.beds.sqft).toBe(2000);
    expect(card.spread.find(({ key }) => key === 'snapshot')).toMatchObject({ lb: 6.8, scoops: 6.5, skip: null });
    // The office is told about a step of the card; a written line the card took the place of is refused.
    const { revision, primaryLines: [written] } = await loadVisitSop(id);
    const report = (step) => reportStep({ visitId: id, technicianId: null, revision, step, note: 'Fixture note' });
    expect(await report('Spread: Snapshot 2.5TG')).toMatchObject({ statusCode: 201 });
    expect(await report(written)).toMatchObject({ statusCode: 400 });
    await saveVisitSop(id);
    expect((await savedFor(id)).revision).toBe(revision);
    expect((await mockPg('sop_revisions').where({ revision }).first()).content.treeShrub).toBeUndefined();
  });

  describe('a bait station visit has its card for the home', () => {
    const bait = async (fields = {}) => {
      const id = await visit('termite_bait', fields);
      const { customer_id: customerId } = await mockPg('scheduled_services').where({ id }).first('customer_id');
      return { id, customerId, card: async () => (await loadVisitSop(id)).baitStations };
    };
    const station = async (customerId, number, checks, fields = {}) => {
      const [row] = await mockPg('termite_stations').insert({ customer_id: customerId, station_number: number, geometry_image: '{}', ...fields }).returning('id');
      for (const [day, status] of checks) {
        const [record] = await mockPg('service_records').insert({ customer_id: customerId, service_date: day, service_type: 'Termite Bait Station' }).returning('id');
        await mockPg('termite_station_checks').insert({ station_id: row.id, service_record_id: record.id, status });
      }
    };
    const property = async (customerId, name, primary = false) => (await mockPg('customer_properties').insert({
      customer_id: customerId, address_line1: name, city: 'Bradenton', zip: '34205', address_key: `fixture-${randomUUID()}`, active: true, is_primary: primary,
    }).returning('id'))[0].id;

    test('a home with nothing on file: no station, no bond, no quote, and none of the card is saved', async () => {
      const { id, card } = await bait();
      const { quoted, ...rest } = await card();
      expect(rest).toMatchObject({ stations: 0, lastDay: null, dueDay: null, coverage: null });
      expect(quoted).toBeNull();
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('[termite-bait-card]'));
      const { revision } = await loadVisitSop(id);
      const report = await reportStep({ visitId: id, technicianId: null, revision, step: 'Check: Open', note: 'Fixture note' });
      expect(report).toMatchObject({ statusCode: 201 });
      expect((await mockPg('sop_revisions').where({ revision }).first()).content.baitStations).toBeUndefined();
    });

    test('the next check is due 15 months after the station checked longest ago', async () => {
      const { customerId, card } = await bait();
      await station(customerId, 1, [['2025-01-31', 'ok'], ['2026-02-10', 'serviced']]);
      await station(customerId, 2, [['2025-08-31', 'ok'], ['2026-02-10', 'inaccessible']]);
      await station(customerId, 3, [], { is_active: false });
      await station(customerId, 4, [['2026-05-01', 'ok']], { program: 'rodent' });
      expect(await card()).toMatchObject({ stations: 2, lastDay: '2026-02-10', dueDay: '2026-11-30' });
      // One never opened: the day it went in is not known, so no due day is said.
      await station(customerId, 5, [['2026-02-10', 'inaccessible']]);
      expect(await card()).toMatchObject({ stations: 3, lastDay: '2026-02-10', dueDay: null });
    });

    test('a bond counts at its own home and until its last day', async () => {
      const { id, customerId, card } = await bait();
      const [home, other] = [await property(customerId, '1 Fixture Way'), await property(customerId, '2 Fixture Way')];
      await mockPg('scheduled_services').where({ id }).update({ property_id: home });
      const [anchor] = await mockPg('scheduled_services').insert({ customer_id: customerId, property_id: other, scheduled_date: '2024-03-03', service_type: 'Termite Bond', status: 'completed' }).returning('id');
      const [bond] = await mockPg('termite_bonds').insert({ customer_id: customerId, scheduled_service_id: anchor.id, service_type: 'Termite Bond Service (5-Year Term)', term_years: 5, started_at: '2024-03-03', renews_at: '2029-03-03' }).returning('id');
      expect((await card()).coverage).toBeNull();
      await mockPg('scheduled_services').where({ id: anchor.id }).update({ property_id: home });
      expect((await card()).coverage).toEqual({ kind: 'bond', years: 5, ends: '2029-03-03', repairs: false });
      await mockPg('termite_bonds').where({ id: bond.id }).update({ renews_at: '2026-06-10' });
      expect((await card()).coverage).toMatchObject({ kind: 'bond', ends: '2026-06-10' });
      await mockPg('termite_bonds').where({ id: bond.id }).update({ renews_at: '2026-06-09' });
      expect((await card()).coverage).toBeNull();
    });

    test('a bond, an agreement or a visit with no home on it is the customer\'s own home, never another one', async () => {
      const { id, customerId, card } = await bait();
      const [own, other] = [await property(customerId, '1 Fixture Way', true), await property(customerId, '2 Fixture Way')];
      const at = (table, row, home) => mockPg(table).where({ id: row }).update({ property_id: home });
      const covered = async (home) => { await at('scheduled_services', id, home); return (await card()).coverage?.kind || null; };
      const [estimate] = await mockPg('estimates').insert({ customer_id: customerId, property_id: other, status: 'accepted' }).returning('id');
      const [term] = await mockPg('annual_prepay_terms').insert({ customer_id: customerId, source_estimate_id: estimate.id, term_start: '2026-01-01', term_end: '2026-12-31', status: 'active', annual_plan_version: 'v3' }).returning('id');
      expect([await covered(null), await covered(own), await covered(other)]).toEqual([null, null, 'agreement']);
      await at('estimates', estimate.id, null);
      expect([await covered(null), await covered(own), await covered(other)]).toEqual(['agreement', 'agreement', null]);
      await mockPg('annual_prepay_terms').where({ id: term.id }).del();
      const [anchor] = await mockPg('scheduled_services').insert({ customer_id: customerId, property_id: other, scheduled_date: '2024-03-03', service_type: 'Termite Bond', status: 'completed' }).returning('id');
      await mockPg('termite_bonds').insert({ customer_id: customerId, scheduled_service_id: anchor.id, service_type: 'Termite Bond Service (5-Year Term)', term_years: 5, started_at: '2024-03-03', renews_at: '2029-03-03' });
      expect([await covered(null), await covered(own), await covered(other)]).toEqual([null, null, 'bond']);
      await at('scheduled_services', anchor.id, null);
      expect([await covered(null), await covered(own), await covered(other)]).toEqual(['bond', 'bond', null]);
    });

    test('a yearly agreement covers its own home while it is paid, and the quote is counted', async () => {
      const { id, customerId, card } = await bait();
      const [home, other] = [await property(customerId, '1 Fixture Way'), await property(customerId, '2 Fixture Way')];
      const [estimate] = await mockPg('estimates').insert({ customer_id: customerId, property_id: home, status: 'accepted', estimate_data: JSON.stringify({ engineResult: { lineItems: [{ service: 'termite_bait', stations: 14 }] } }) }).returning('id');
      await mockPg('scheduled_services').where({ id }).update({ property_id: home, source_estimate_id: estimate.id });
      const [term] = await mockPg('annual_prepay_terms').insert({ customer_id: customerId, source_estimate_id: estimate.id, term_start: '2026-01-01', term_end: '2026-12-31', status: 'active', annual_plan_version: 'v3' }).returning('id');
      expect(await card()).toMatchObject({ quoted: 14, coverage: { kind: 'agreement', ends: '2026-12-31' } });
      await mockPg('estimates').where({ id: estimate.id }).update({ property_id: other });
      expect((await card()).coverage).toBeNull();
      await mockPg('estimates').where({ id: estimate.id }).update({ property_id: home });
      // Another prepaid year is not the termite agreement.
      await mockPg('annual_prepay_terms').where({ id: term.id }).update({ annual_plan_version: null });
      expect((await card()).coverage).toBeNull();
    });
  });

  test('a lawn visit gets the SOP of its own grass and month, and no grass on file is said, not guessed', async () => {
    const bermuda = await loadVisitSop(await visit('lawn_care_6week', { grass: 'bermuda' }));
    const augustine = await loadVisitSop(await visit('lawn_care_6week', { grass: 'st_augustine' }));
    expect(bermuda).toMatchObject({ available: true, service: { isLawn: true, month: 'Jun' } });
    expect(bermuda.revision).not.toBe(augustine.revision);
    const second = await visit('lawn_care_6week', { grass: 'bermuda' });
    const { customer_id: customerId } = await mockPg('scheduled_services').where({ id: second }).first('customer_id');
    const [{ id: propertyId }] = await mockPg('customer_properties').insert({
      customer_id: customerId, address_line1: '2 Fixture Way', city: 'Bradenton', zip: '34205', address_key: `fixture-${second}`, active: true, is_primary: false,
    }).returning('id');
    await mockPg('scheduled_services').where({ id: second }).update({ property_id: propertyId });
    expect(await loadVisitSop(second)).toEqual({ available: false, unavailableReason: 'The grass on file is for the main home, not this address.' });
    const id = await visit('lawn_care_6week');
    await saveVisitSop(id);
    expect(await savedFor(id)).toMatchObject({ revision: null, reason: 'No grass type with a lawn program is on file.' });
  });

  test('a lawn visit gets the step the planner gives it: the bag of its round, and no SOP when it is booked on another program', async () => {
    const gate = process.env.GATE_LAWN_V13;
    process.env.GATE_LAWN_V13 = 'true';
    try {
      const lawn = async (fields) => loadVisitSop(await visit('lawn_care_recurring', { grass: 'st_augustine', scheduled_date: '2027-02-10', ...fields }));
      const rounds = await lawn({ recurring_pattern: 'lawn_rounds_9' });
      expect(rounds).toMatchObject({ available: true, service: { month: 'Apr' } });
      expect(rounds.primaryLines.join(' ')).toContain('LESCO Stonewall 0.37% 18-0-10');
      expect((await lawn({ recurring_pattern: 'monthly' })).service.month).toBe('Feb');
      expect((await lawn({ recurring_pattern: 'monthly', grass: 'bermuda' })).grass).toContain('Bermuda');
      // A Bahia lawn has the same steps, under its own name, with what stays off it first among the safety rules.
      const [plain, bahia] = [await lawn({ recurring_pattern: 'monthly' }), await lawn({ recurring_pattern: 'monthly', grass: 'bahia' })];
      expect(bahia.primaryLines).toEqual(plain.primaryLines);
      expect(bahia.grass).toMatch(/Bahia/);
      // The line every visit starts with stays first (config/every-visit-safety.js); the Bahia rule leads the program's own.
      expect(bahia.safetyRules).toEqual([plain.safetyRules[0], 'Celsius WG and Blindside: Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.', ...plain.safetyRules.slice(1)]);
      expect(plain.safetyRules[0]).toMatch(/^Parked on the street/);
      expect(plain.safetyRules.join(' ')).not.toMatch(/Not on Bahia/);
      expect(bahia.revision).not.toBe(plain.revision);
      // A patch of Bahia in another lawn is not a Bahia lawn: Three-Way is not for St. Augustine.
      const patchy = await visit('lawn_care_recurring', { scheduled_date: '2027-02-10', recurring_pattern: 'monthly' });
      const { customer_id: patchyCustomer } = await mockPg('scheduled_services').where({ id: patchy }).first('customer_id');
      await mockPg('customers').where({ id: patchyCustomer }).update({ lawn_type: 'St. Augustine with Bahia patches' });
      expect((await loadVisitSop(patchy)).safetyRules).toEqual(plain.safetyRules);
      expect(await lawn({ grass: 'mixed' })).toEqual({ available: false, unavailableReason: 'The grass on file is mixed or unknown. Check the grass first, then use the job card.' });
      expect(await lawn({ lawn_protocol_key: 'fixture_older_program', lawn_protocol_version: '2020.01', lawn_protocol_window_key: 'feb' }))
        .toEqual({ available: false, unavailableReason: 'This visit is booked on another lawn program. Use the job card.' });
    } finally { if (gate === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = gate; }
  });

  test('a one-time lawn visit never gets, or saves, a step of the lawn program', async () => {
    const id = await visit('lawn_care_one_time', { grass: 'st_augustine' });
    const none = { available: false, unavailableReason: 'A one-time lawn visit is not a visit of the lawn program. Use the job card.' };
    expect(await loadVisitSop(id)).toEqual(none);
    await markComplete(id);
    expect(await savedFor(id)).toMatchObject({ revision: null, reason: none.unavailableReason });
  });

  test('a visit closed out for an earlier day does not save the SOP of today', async () => {
    const id = await visit('pest_general_quarterly');
    await markComplete(id, { completedAt: new Date(Date.now() - 3 * 86400000) });
    expect(await savedFor(id)).toMatchObject({ revision: null, reason: 'This visit was finished on a later day, so the SOP of that day is not known.' });
  });

  test('a form sent the day after the visit does not save the SOP of today', async () => {
    const { etDateString } = require('../utils/datetime-et');
    const before = (days) => new Date(Date.now() - days * 86400000);
    const id = await visit('pest_general_quarterly', { scheduled_date: etDateString(before(1)), arrived_at: before(1) });
    await markComplete(id);
    expect(await savedFor(id)).toMatchObject({ revision: null, reason: 'This visit was finished on a later day, so the SOP of that day is not known.' });
  });

  test('the stage in the booked name picks the SOP, and a stage with no SOP of its own never shows another one', async () => {
    const booked = async (key, serviceType, fields = {}) => loadVisitSop(await visit(key, { service_type: serviceType, ...fields }));
    expect(await booked('flea_tick', 'Flea Control Service')).toMatchObject({ available: true, service: { programKey: 'flea', visitNumber: 1 } });
    expect(await booked('flea_tick', 'Flea Treatment 2')).toMatchObject({ available: true, service: { programKey: 'flea', visitNumber: 2 } });
    // A linked follow-up booked under a general name is still the follow-up of its own service.
    const firstVisit = await visit('cockroach_control');
    const { visitNumber: firstStage } = (await loadVisitSop(firstVisit)).service;
    const followup = await booked('cockroach_control', 'Pest Control Service', { followup_source_service_id: firstVisit });
    expect(followup).toMatchObject({ available: true, service: { programKey: 'cockroach' } });
    expect(followup.service.visitNumber).not.toBe(firstStage);
    expect(await booked('bed_bug_treatment', 'Bed Bug Heat Treatment')).toEqual({ available: false, unavailableReason: 'There is no separate SOP for this stage of the service. Use the job card.' });
  });

  test('finishing a visit never asks EPA about a label, and the revision is the same with and without that check', async () => {
    const id = await visit('lawn_care_6week', { grass: 'bermuda' });
    const shown = await loadVisitSop(id, mockPg, { labelCheck: true });
    expect(checkReviewedRateSources).toHaveBeenCalledTimes(1);
    checkReviewedRateSources.mockImplementation(() => new Promise(() => {})); // EPA does not answer
    expect(await markComplete(id)).toMatchObject({ ok: true, state: 'complete' });
    expect(await savedFor(id)).toMatchObject({ revision: shown.revision });
    expect(checkReviewedRateSources).toHaveBeenCalledTimes(1);
  });

  test('a finished visit keeps showing the SOP saved that day, whatever changes afterwards', async () => {
    const id = await visit('lawn_care_6week', { grass: 'bermuda' });
    const before = await loadVisitSop(id);
    await saveVisitSop(id);
    const customer = mockPg('scheduled_services').where({ id }).select('customer_id');
    await mockPg('customer_turf_profiles').whereIn('customer_id', customer).update({ grass_type: 'st_augustine', track_key: 'st_augustine' });
    expect(await loadVisitSop(id)).toEqual(JSON.parse(JSON.stringify(before)));
    const older = await visit('pest_general_quarterly', { status: 'completed', track_state: 'complete' });
    expect(await loadVisitSop(older)).toEqual({ available: false, unavailableReason: 'No SOP was saved when this visit was finished.' });
    const half = await visit('pest_general_quarterly', { status: 'completed' }); // the tracker step failed
    expect((await loadVisitSop(half)).available).toBe(false);
    const none = await visit('lawn_care_6week');
    await saveVisitSop(none);
    expect(await loadVisitSop(none)).toEqual({ available: false, unavailableReason: 'No grass type with a lawn program is on file.' });
  });

  test('a pre-treat still to do has its card; the card is never saved with the words, so a finished one has none', async () => {
    const id = await visit('termite_slab_pretreat');
    const sop = await loadVisitSop(id);
    expect(sop.pretreat.products.length).toBeGreaterThan(0);
    await keepRevision(mockPg, sop);
    const { content } = await mockPg('sop_revisions').where({ revision: sop.revision }).first('content');
    expect(content.primaryLines).toEqual(sop.primaryLines);
    expect(content.pretreat).toBeUndefined();
    await saveVisitSop(id);
    expect((await loadVisitSop(id)).pretreat).toBeUndefined();
  });

  test('a general pest visit has its card with this customer\'s stations, and the card is never saved with the words', async () => {
    const id = await visit('pest_general_quarterly');
    const { customer_id: customerId } = await mockPg('scheduled_services').where({ id }).first('customer_id');
    const sop = await loadVisitSop(id);
    expect(sop.pestCard).toMatchObject({ visitId: id, stations: false, sizing: { taurusYearly: { count: 0 } } });
    await mockPg('termite_stations').insert({ customer_id: customerId, station_number: 1, program: 'termite', is_active: true, geometry_image: '{}' });
    expect((await loadVisitSop(id)).pestCard.stations).toBe(true);
    await keepRevision(mockPg, sop);
    const { content } = await mockPg('sop_revisions').where({ revision: sop.revision }).first('content');
    expect(content.pestCard).toBeUndefined();
  });

  test('a flea visit still to do has its card with the day of its follow-up; the card is never saved with the words', async () => {
    const id = await visit('flea_tick');
    const { customer_id: customerId, service_id: serviceId } = await mockPg('scheduled_services').where({ id }).first();
    const followUp = (day, link, status = 'pending') => mockPg('scheduled_services').insert({ customer_id: customerId, service_id: serviceId, service_type: 'Flea Follow-Up', scheduled_date: day, status, ...link });
    await followUp('2026-06-20', { parent_service_id: id }, 'cancelled');
    await followUp('2026-06-22', {});
    await followUp('2026-06-24', { followup_source_service_id: id });
    const sop = await loadVisitSop(id);
    expect(sop.flea).toMatchObject({ visit: 1, nextDay: '2026-06-24' });
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('[flea-card'));
    await keepRevision(mockPg, sop);
    const { content } = await mockPg('sop_revisions').where({ revision: sop.revision }).first('content');
    expect(content.primaryLines).toEqual(sop.primaryLines);
    expect(content.flea).toBeUndefined();
  });

  test.each([['flea_tick', 'flea'], ['bed_bug_treatment', 'bedBug']])('a %s package booked up front has the day of its next visit on each card, never an open-ended series', async (serviceKey, key) => {
    const first = await visit(serviceKey);
    const { customer_id: customerId, service_id: serviceId, service_type: serviceType } = await mockPg('scheduled_services').where({ id: first }).first();
    await mockPg('scheduled_services').where({ id: first }).update({ recurring_ongoing: false });
    const later = async (day, fields) => (await mockPg('scheduled_services').insert({ customer_id: customerId, service_id: serviceId, service_type: serviceType, scheduled_date: day, status: 'pending', recurring_parent_id: first, recurring_ongoing: false, ...fields }).returning('id'))[0].id;
    await later('2026-06-17', { status: 'cancelled' });
    await later('2026-06-18', { recurring_ongoing: true });
    const second = await later('2026-06-24');
    const third = await later('2026-07-08');
    const nextDay = async (id) => (await loadVisitSop(id))[key].nextDay;
    expect(await nextDay(first)).toBe('2026-06-24');
    expect(await nextDay(second)).toBe('2026-07-08');
    expect(await nextDay(third)).toBeNull();
    await mockPg('scheduled_services').where({ id: first }).update({ recurring_ongoing: true });
    expect(await nextDay(first)).toBeNull();
  });

  test('a Bora-Care visit still to do has its card and its own safety rules; the card is never saved with the words', async () => {
    const sop = await loadVisitSop(await visit('bora_care'));
    expect(sop.boraCare.parts).toEqual(['Bring', 'Check', 'Mix', 'Spray', 'Finish']);
    expect(sop.boraCare.noticeWarning).toMatch(/^No signed Florida consumer notice on file/);
    expect(sop.safetyRules.join(' ')).toMatch(/respirator/);
    expect(sop.safetyRules.join(' ')).not.toMatch(/trench|Termidor/i);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('[bora-care-card'));
    await keepRevision(mockPg, sop);
    const { content } = await mockPg('sop_revisions').where({ revision: sop.revision }).first('content');
    expect(content.boraCare).toBeUndefined();
  });

  test('a mosquito plan visit gets the SOP of the spray whose turn it is, as on the stop, with what went down there too recently', async () => {
    const id = await visit('mosquito_monthly');
    expect((await loadVisitSop(id)).mosquito).toMatchObject({ visit: 1, note: null });
    const { customer_id: customerId } = await mockPg('scheduled_services').where({ id }).first('customer_id');
    const [{ id: productId }] = await mockPg('products_catalog').insert({ name: 'Fixture PolyZone', category: 'insecticide', active: true }).returning('id');
    const [{ id: recordId }] = await mockPg('service_records').insert({ customer_id: customerId, service_date: '2026-05-25', service_type: 'Mosquito Barrier Treatment' }).returning('id');
    await mockPg('property_application_history').insert({ customer_id: customerId, product_id: productId, service_record_id: recordId, application_date: '2026-05-25' });
    const sop = await loadVisitSop(id);
    expect(sop).toMatchObject({ service: { visitNumber: 6 }, mosquito: { visit: 6, note: expect.stringMatching(/^Adjourn or PolyZone went down here on May 25/) } });
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('[mosquito'));
    await keepRevision(mockPg, sop);
    const { content } = await mockPg('sop_revisions').where({ revision: sop.revision }).first('content');
    expect(content.primaryLines).toEqual(sop.primaryLines);
    expect(content.mosquito).toBeUndefined();
  });

  test('a termite foam visit still to do has its card with the holes its estimate sold; the card is never saved with the words', async () => {
    const id = await visit('termite_spot_treatment');
    const { customer_id: customerId } = await mockPg('scheduled_services').where({ id }).first();
    const [estimate] = await mockPg('estimates').insert({ customer_id: customerId, status: 'accepted', estimate_data: JSON.stringify({ result: { oneTime: { items: [{ service: 'foam_drill', points: 8, price: 100 }] } } }) }).returning('id');
    await mockPg('scheduled_services').where({ id }).update({ source_estimate_id: estimate.id });
    const sop = await loadVisitSop(id);
    expect(sop.foam).toMatchObject({ holes: 8, cans: 2 });
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('[termite-foam-card'));
    await keepRevision(mockPg, sop);
    const { content } = await mockPg('sop_revisions').where({ revision: sop.revision }).first('content');
    expect(content.primaryLines).toEqual(sop.primaryLines);
    expect(content.foam).toBeUndefined();
  });

  test('a bed bug visit still to do has its card with the day of its follow-up; the card is never saved with the words', async () => {
    const id = await visit('bed_bug_treatment');
    const { customer_id: customerId, service_id: serviceId } = await mockPg('scheduled_services').where({ id }).first();
    await mockPg('scheduled_services').insert({ customer_id: customerId, service_id: serviceId, service_type: 'Bed Bug Follow-Up', scheduled_date: '2026-06-24', status: 'pending', followup_source_service_id: id });
    const sop = await loadVisitSop(id);
    expect(sop.bedBug).toMatchObject({ visit: 2, nextDay: '2026-06-24' });
    await keepRevision(mockPg, sop);
    const { content } = await mockPg('sop_revisions').where({ revision: sop.revision }).first('content');
    expect(content.primaryLines).toEqual(sop.primaryLines);
    expect(content.bedBug).toBeUndefined();
  });

  test('a palm injection visit still to do has its card with the labels on file; the card is never saved with the words', async () => {
    const id = await visit('palm_injection');
    const sop = await loadVisitSop(id);
    expect(sop.palm.parts).toContain('Mix');
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('[palm-injection-card'));
    await keepRevision(mockPg, sop);
    const { content } = await mockPg('sop_revisions').where({ revision: sop.revision }).first('content');
    expect(content.primaryLines).toEqual(sop.primaryLines);
    expect(content.palm).toBeUndefined();
  });

  test('a lawn visit still to do has its card with what is on file, the last visit and the next one; the card is never saved with the words', async () => {
    const gate = process.env.GATE_LAWN_V13;
    process.env.GATE_LAWN_V13 = 'true';
    try {
    const id = await visit('lawn_care_6week', { grass: 'st_augustine' });
    const { customer_id: customerId, service_id: serviceId } = await mockPg('scheduled_services').where({ id }).first();
    const [{ id: propertyId }] = await mockPg('customer_properties').insert({ customer_id: customerId, address_line1: '1 Fixture Way', city: 'Bradenton',
      zip: '34205', address_key: `fixture-${id}`, active: true, is_primary: true }).returning('id');
    await mockPg('scheduled_services').where({ id }).update({ property_id: propertyId });
    await mockPg('scheduled_services').insert({ customer_id: customerId, property_id: propertyId, service_id: serviceId, service_type: 'Lawn Care', scheduled_date: '2026-07-22', status: 'pending' });
    // One on hold is off the route, so it is not the next visit.
    process.env.GATE_VISIT_HOLD = 'true';
    await mockPg('scheduled_services').insert({ customer_id: customerId, property_id: propertyId, service_id: serviceId, service_type: 'Lawn Care', scheduled_date: '2026-07-10', status: 'pending', held_at: new Date() });
    await mockPg('property_application_history').insert({ customer_id: customerId, property_id: propertyId, application_date: '2026-05-01', target_pest: 'Chinch bugs' });
    const sop = await loadVisitSop(id);
    expect(sop.lawn).toMatchObject({ month: 'Jun', ways: ['Spray'], nextDay: '2026-07-22', seen: { 'Chinch bugs': 'Last visit' } });
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('[lawn-card'));
    await keepRevision(mockPg, sop);
    const { content } = await mockPg('sop_revisions').where({ revision: sop.revision }).first('content');
    expect(content.primaryLines).toEqual(sop.primaryLines);
    expect(content.lawn).toBeUndefined();
    } finally { delete process.env.GATE_VISIT_HOLD; if (gate === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = gate; }
  });

  test('a visit with no SOP saves why; a failed save never stops the visit from finishing', async () => {
    const id = await visit('pest_general_quarterly', { service_id: null });
    expect(await markComplete(id)).toMatchObject({ ok: true });
    expect(await savedFor(id)).toMatchObject({ revision: null, reason: 'This visit is not linked to a service in the catalog.' });

    const broken = await visit('pest_general_quarterly');
    const conn = Object.assign((name) => { if (name === 'visit_sops') throw new Error('fixture outage'); return mockPg(name); }, { raw: (...args) => mockPg.raw(...args) });
    await expect(saveVisitSop(broken, conn)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('fixture outage'));
  });

  test('a report keeps person, visit, revision, step and note, rings one bell, and closing it closes the bell', async () => {
    const [{ id: technicianId }] = await mockPg('technicians').insert({ name: 'Fixture technician', role: 'technician' }).returning('id');
    const visitId = await visit('pest_general_quarterly');
    const sop = await loadVisitSop(visitId);
    const report = (extra = {}) => reportStep({ visitId, technicianId, revision: sop.revision, step: 'Outside: band', note: 'The order is wrong', ...extra });
    expect(await report({ note: ' ' })).toMatchObject({ statusCode: 400 });
    expect(await report({ step: 'Not a step' })).toMatchObject({ statusCode: 400 });
    expect(await report({ revision: '0000000000' })).toMatchObject({ statusCode: 409 });
    expect(await openReports()).toEqual([]);

    // The bell cannot be raised: no report is kept, so the technician is told and can send it again.
    await mockPg.raw("CREATE FUNCTION fixture_no_bell() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture no bell'; END $$");
    await mockPg.raw('CREATE TRIGGER fixture_no_bell BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION fixture_no_bell()');
    await expect(report()).rejects.toThrow();
    expect(await openReports()).toEqual([]);
    await mockPg.raw('DROP TRIGGER fixture_no_bell ON notifications');

    const { statusCode, id } = await report();
    expect(statusCode).toBe(201);
    expect(await mockPg('sop_step_reports').where({ id }).first()).toMatchObject({
      technician_id: technicianId, scheduled_service_id: visitId, revision: sop.revision, step: 'Outside: band', note: 'The order is wrong', closed_at: null,
    });
    expect(await report()).toEqual({ statusCode: 200, id }); // sent again after a lost reply
    expect(await openReports()).toEqual([expect.objectContaining({ id, technician_name: 'Fixture technician', service_name: sop.service.name, visit_date: '2026-06-10' })]);
    const bells = () => mockPg('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`sop-step:${id}`]);
    expect(await bells()).toEqual([expect.objectContaining({ done_at: null })]);

    expect(await closeReport({ id, outcome: 'maybe', closedBy: technicianId })).toMatchObject({ statusCode: 400 });
    // The bell cannot be closed: the report stays open, so it can be closed again.
    await mockPg.raw("CREATE FUNCTION fixture_outage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture outage'; END $$");
    await mockPg.raw('CREATE TRIGGER fixture_outage BEFORE UPDATE ON notifications FOR EACH ROW EXECUTE FUNCTION fixture_outage()');
    await expect(closeReport({ id, outcome: 'no_change', closedBy: technicianId })).rejects.toThrow('fixture outage');
    expect(await openReports()).toHaveLength(1);
    await mockPg.raw('DROP TRIGGER fixture_outage ON notifications');
    expect(await closeReport({ id, outcome: 'no_change', closedBy: technicianId })).toMatchObject({ statusCode: 200 });
    expect(await closeReport({ id, outcome: 'no_change', closedBy: technicianId })).toMatchObject({ statusCode: 404 });
    expect(await openReports()).toEqual([]);
    expect((await bells())[0].done_at).not.toBeNull();
  });

  test('a signed-in technician reads the SOP and reports a step on their own visit only, and cannot close a report', async () => {
    const { etDateString } = require('../utils/datetime-et');
    const [{ id: technicianId }] = await mockPg('technicians').insert({
      name: 'Fixture technician', role: 'technician', active: true, employment_status: 'active', auth_token_version: 1, must_change_password: false,
    }).returning('id');
    const own = await visit('pest_general_quarterly', { technician_id: technicianId, scheduled_date: etDateString() });
    const other = await visit('pest_general_quarterly', { scheduled_date: etDateString() });
    const app = require('express')();
    app.use(require('express').json());
    app.use('/api/admin/protocols', require('../routes/admin-protocols'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const token = require('jsonwebtoken').sign({ technicianId, type: 'access', tokenVersion: 1 }, require('../config').jwt.secret);
      const call = async (path, body) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/protocols/${path}`, {
          method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, body: await response.json() };
      };
      const sop = await call(`visit-sop/${own}`);
      expect(sop).toMatchObject({ status: 200, body: { available: true } });
      expect(sop.body.service.pdfUrl).toBe(`/api/admin/protocols/visit-sop/${own}?pdf=1`);
      const pdf = await fetch(`http://127.0.0.1:${server.address().port}${sop.body.service.pdfUrl}`, { headers: { Authorization: `Bearer ${token}` } });
      expect(pdf.headers.get('content-type')).toBe('application/pdf');
      expect(pdf.headers.get('content-disposition')).toContain(sop.body.revision);
      const trapping = await visit('rodent_trapping', { technician_id: technicianId, scheduled_date: etDateString() });
      const { rows } = (await call(`visit-sop/${trapping}`)).body.priceList[0];
      expect(rows).toContainEqual({ label: 'Each extra check', price: '$95' });
      const report = { revision: sop.body.revision, step: sop.body.pestCard.parts[3], note: 'The order is wrong' };
      expect((await call(`visit-sop/${other}`)).status).toBe(404);
      expect((await call(`visit-sop/${other}/reports`, report)).status).toBe(404);
      const sent = await call(`visit-sop/${own}/reports`, report);
      expect(sent.status).toBe(201);
      expect((await call(`step-reports/${sent.body.id}/close`, { outcome: 'no_change' })).status).toBe(403);
      expect(await openReports()).toEqual([expect.objectContaining({ id: sent.body.id })]);
    } finally { await new Promise((resolve) => { server.close(resolve); }); }
  });
});
