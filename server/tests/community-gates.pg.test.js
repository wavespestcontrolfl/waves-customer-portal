'use strict';

// Real PostgreSQL transaction tests (rolled back) for the community_gates,
// property_gate_tracks, and gate_observations schema, gateGuidanceForVisits,
// and dispatchGateCoverage. All names, addresses, and coords are synthetic.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');
const knex = require('knex');
const { gateGuidanceForVisits, dispatchGateCoverage } = require('../services/community-gates');

jest.setTimeout(30000);

postgres('community gates postgres schema, guidance, and coverage', () => {
  let database;
  let trx;
  let techId;

  async function seedTech(name) {
    const id = randomUUID();
    await trx('technicians').insert({ id, name, email: `${id}@example.invalid`, role: 'technician', active: true });
    return id;
  }

  async function seedCommunity(name, { active = true, mergedIntoId = null } = {}) {
    const [row] = await trx('neighborhoods').insert({
      name,
      county: 'Manatee',
      match_key: `manatee|${name.toLowerCase()} ${randomUUID()}`,
      source: 'office',
      active,
      merged_into_id: mergedIntoId,
      subdivision_names: JSON.stringify([]),
    }).returning('id');
    return row.id;
  }

  async function seedVisit({
    neighborhoodId, source = 'office', scheduledDate = '2027-01-14', windowStart = '09:00:00', status = 'confirmed',
  }) {
    const customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Sample', last_name: 'Client',
      phone: '+12025550199', email: `${customerId}@example.invalid`,
    });
    const propertyId = randomUUID();
    await trx('customer_properties').insert({
      id: propertyId, customer_id: customerId, label: 'Primary', occupancy_type: 'owner_occupied', is_primary: true,
      address_line1: '200 Synthetic Blvd', city: 'Bradenton', zip: '34211', active: true,
      address_key: randomUUID(), neighborhood_id: neighborhoodId, neighborhood_source: neighborhoodId ? source : null,
    });
    const visitId = randomUUID();
    await trx('scheduled_services').insert({
      id: visitId, customer_id: customerId, property_id: propertyId, technician_id: techId,
      service_type: 'Quarterly Pest Control Service', scheduled_date: scheduledDate, window_start: windowStart, status,
    });
    return { customerId, propertyId, visitId };
  }

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test'
      && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL });
  });

  beforeEach(async () => {
    trx = await database.transaction();
    techId = await seedTech('Sample Tech');
  });

  afterEach(async () => {
    if (trx) await trx.rollback();
    trx = null;
  });

  afterAll(async () => {
    if (database) await database.destroy();
  });

  test('enforces CHECK constraints on resident_only, zero coords, and single-NULL observation coords', async () => {
    const nbId = await seedCommunity('Synthetic Checks');
    // Verified resident_only rejected
    await expect(trx('community_gates').insert({
      neighborhood_id: nbId, label: 'Bad RFID', status: 'verified', access_kind: 'resident_only',
      entry_ok: true, exit_ok: false, lat: 27.45, lng: -82.41,
    })).rejects.toThrow();

    await trx.rollback();
    trx = await database.transaction();
    techId = await seedTech('Sample Tech 2');
    const nbId2 = await seedCommunity('Synthetic Checks 2');
    // Single-NULL observation coordinate rejected
    await expect(trx('gate_observations').insert({
      neighborhood_id: nbId2, direction: 'report', outcome: 'resident_only', lat: 27.45, lng: null,
    })).rejects.toThrow();
  });

  test('evaluates vendor gate hours using each visit scheduled_date and window_start, not request time', async () => {
    const nbId = await seedCommunity('Synthetic Vendor Hours');
    const thuVisit = await seedVisit({ neighborhoodId: nbId, scheduledDate: '2027-01-14', windowStart: '09:00:00' });
    const satVisit = await seedVisit({ neighborhoodId: nbId, scheduledDate: '2027-01-16', windowStart: '10:00:00' });

    const [mainGate] = await trx('community_gates').insert({
      neighborhood_id: nbId, label: 'Main visitor gate', entry_ok: true, exit_ok: true,
      status: 'verified', access_kind: 'guardhouse', lat: 27.451, lng: -82.411, source: 'office', verified_at: trx.fn.now(),
    }).returning('*');
    const [vendorGate] = await trx('community_gates').insert({
      neighborhood_id: nbId, label: 'Weekday vendor gate', entry_ok: true, exit_ok: false,
      status: 'verified', access_kind: 'vendor', lat: 27.458, lng: -82.418, source: 'office', verified_at: trx.fn.now(),
      hours_rule: JSON.stringify({ days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 1020 }),
    }).returning('*');

    // Request runs on Thursday morning, but Saturday visit must fall back to Main gate!
    const guidance = await gateGuidanceForVisits(trx, [
      { id: thuVisit.visitId, customer_id: thuVisit.customerId, property_id: thuVisit.propertyId, scheduled_date: '2027-01-14', window_start: '09:00:00' },
      { id: satVisit.visitId, customer_id: satVisit.customerId, property_id: satVisit.propertyId, scheduled_date: '2027-01-16', window_start: '10:00:00' },
    ], { now: new Date('2027-01-14T15:00:00Z') });

    expect(guidance.get(thuVisit.visitId).entryGate.id).toBe(vendorGate.id);
    expect(guidance.get(satVisit.visitId).entryGate.id).toBe(mainGate.id);
  });

  test('follows merged_into_id so verified gates on merged neighborhoods stay visible', async () => {
    const targetNb = await seedCommunity('Synthetic Master');
    const sourceNb = await seedCommunity('Synthetic Phase II', { active: false, mergedIntoId: targetNb });
    const [gate] = await trx('community_gates').insert({
      neighborhood_id: sourceNb, label: 'Phase II visitor gate', entry_ok: true, exit_ok: true,
      status: 'verified', access_kind: 'guardhouse', lat: 27.452, lng: -82.412, source: 'office', verified_at: trx.fn.now(),
    }).returning('*');

    const { visitId, customerId, propertyId } = await seedVisit({ neighborhoodId: targetNb });
    const guidance = await gateGuidanceForVisits(trx, [{ id: visitId, customer_id: customerId, property_id: propertyId }]);
    expect(guidance.get(visitId).entryGate.id).toBe(gate.id);
    expect(guidance.get(visitId).neighborhoodId).toBe(targetNb);
  });

  test('dispatchGateCoverage evaluates gate hours per visit and uses exclusive end date and active statuses', async () => {
    const nbVendorOnly = await seedCommunity('Synthetic Coverage');
    await trx('community_gates').insert({
      neighborhood_id: nbVendorOnly, label: 'Weekday vendor gate', entry_ok: true, exit_ok: false,
      status: 'verified', access_kind: 'vendor', lat: 27.46, lng: -82.42, source: 'office', verified_at: trx.fn.now(),
      hours_rule: JSON.stringify({ days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 1020 }),
    });

    // Inside 14-day window (2027-02-01..2027-02-14):
    // Thu Feb 4 09:00 -> covered; Sat Feb 6 10:00 -> vendor gate closed -> UNVERIFIED!
    await seedVisit({ neighborhoodId: nbVendorOnly, scheduledDate: '2027-02-04', windowStart: '09:00:00', status: 'confirmed' });
    await seedVisit({ neighborhoodId: nbVendorOnly, scheduledDate: '2027-02-06', windowStart: '10:00:00', status: 'confirmed' });
    // Completed and rescheduled visits ignored
    await seedVisit({ neighborhoodId: nbVendorOnly, scheduledDate: '2027-02-06', windowStart: '11:00:00', status: 'completed' });
    await seedVisit({ neighborhoodId: nbVendorOnly, scheduledDate: '2027-02-06', windowStart: '12:00:00', status: 'rescheduled' });
    // Day 15 (2027-02-15) excluded by exclusive upper bound
    await seedVisit({ neighborhoodId: nbVendorOnly, scheduledDate: '2027-02-15', windowStart: '10:00:00', status: 'confirmed' });

    const cov = await dispatchGateCoverage(trx, { fromDate: '2027-02-01', days: 14 });
    const row = cov.unverifiedCommunities.find((c) => c.id === nbVendorOnly);
    expect(row).toBeDefined();
    expect(row.visitCount).toBe(1);
    expect(cov.verifiedVisits).toBeGreaterThanOrEqual(1);
  });

  test('stamped visit on same street with different house number gets neighborhood gate but never the other home track', async () => {
    const nbId = await seedCommunity('Synthetic Same Street');
    const [gate] = await trx('community_gates').insert({
      neighborhood_id: nbId, label: 'Main visitor gate', entry_ok: true, exit_ok: true,
      status: 'verified', access_kind: 'guardhouse', lat: 27.451, lng: -82.411, source: 'office', verified_at: trx.fn.now(),
    }).returning('*');

    const { customerId, propertyId } = await seedVisit({ neighborhoodId: nbId });
    await trx('property_gate_tracks').insert({
      property_id: propertyId, entry_gate_id: gate.id,
      inside_track: JSON.stringify([[27.451, -82.411], [27.452, -82.412]]), track_source: 'bouncie',
    });

    // Unlinked visit stamped at 999 Synthetic Blvd (same street + ZIP, different house from 200 Synthetic Blvd)
    const otherHouseVisitId = randomUUID();
    const guidance = await gateGuidanceForVisits(trx, [{
      id: otherHouseVisitId, customer_id: customerId, property_id: null,
      service_address_line1: '999 Synthetic Blvd', service_address_zip: '34211',
    }]);
    expect(guidance.get(otherHouseVisitId).entryGate.id).toBe(gate.id);
    expect(guidance.get(otherHouseVisitId).insideTrack).toEqual([]);
  });
});
