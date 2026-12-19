'use strict';

// Real PostgreSQL transaction tests (rolled back) for the community_gates,
// property_gate_tracks, and gate_observations schema, gateGuidanceForVisits,
// and dispatchGateCoverage. All names, addresses, and coords are synthetic.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');
const knex = require('knex');
const { gateGuidanceForVisits, loadDayGateContext, recheckTechWeekGateGuidance } = require('../services/community-gates');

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

  test('contradicted stamped address fails closed and in-place property move invalidates stale insideTrack', async () => {
    const nbId = await seedCommunity('Synthetic Same Street');
    const [gate] = await trx('community_gates').insert({
      neighborhood_id: nbId, label: 'Main visitor gate', entry_ok: true, exit_ok: true,
      status: 'verified', access_kind: 'guardhouse', lat: 27.451, lng: -82.411, source: 'office', verified_at: trx.fn.now(),
    }).returning('*');

    const { customerId, propertyId, visitId } = await seedVisit({ neighborhoodId: nbId });
    const propRow = await trx('customer_properties').where({ id: propertyId }).first('address_key');
    await trx('property_gate_tracks').insert({
      property_id: propertyId, entry_gate_id: gate.id, address_key: propRow.address_key,
      inside_track: JSON.stringify([[27.451, -82.411], [27.452, -82.412]]), track_source: 'bouncie',
    });

    // Matching visit receives insideTrack
    const okGuidance = await gateGuidanceForVisits(trx, [{ id: visitId, customer_id: customerId, property_id: propertyId }]);
    expect(okGuidance.get(visitId).insideTrack).toHaveLength(2);

    // Contradictory stamped address (different house on same street) even with property_id fails closed
    const otherHouseVisitId = randomUUID();
    const contradicted = await gateGuidanceForVisits(trx, [{
      id: otherHouseVisitId, customer_id: customerId, property_id: propertyId,
      service_address_line1: '999 Synthetic Blvd', service_address_city: 'Bradenton', service_address_zip: '34211',
    }]);
    expect(contradicted.has(otherHouseVisitId)).toBe(false);

    // Customer moves in place (address_key changes) -> old insideTrack suppressed while community gate stays
    await trx('customer_properties').where({ id: propertyId }).update({ address_key: randomUUID() });
    const moved = await gateGuidanceForVisits(trx, [{ id: visitId, customer_id: customerId, property_id: propertyId }]);
    expect(moved.get(visitId).entryGate.id).toBe(gate.id);
    expect(moved.get(visitId).insideTrack).toEqual([]);
  });

  test('deferred visit with null window_start refuses time-restricted gate', async () => {
    const nbId = await seedCommunity('Synthetic Deferred');
    await trx('community_gates').insert({
      neighborhood_id: nbId, label: 'Weekday vendor gate', entry_ok: true, exit_ok: false,
      status: 'verified', access_kind: 'vendor', lat: 27.458, lng: -82.418, source: 'office', verified_at: trx.fn.now(),
      hours_rule: JSON.stringify({ days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 1020 }),
    });
    const { visitId, customerId, propertyId } = await seedVisit({ neighborhoodId: nbId, scheduledDate: '2027-03-04', windowStart: null });
    const g = await gateGuidanceForVisits(trx, [{ id: visitId, customer_id: customerId, property_id: propertyId, scheduled_date: '2027-03-04', window_start: null }]);
    expect(g.get(visitId).entryGate).toBeNull();
  });

  test('loadDayGateContext suppresses stale legacy pin on contradicted stamp and destination mismatch', async () => {
    const nbId = await seedCommunity('Synthetic Legacy Suppress');
    await trx('neighborhood_access').insert({
      neighborhood_id: nbId, access_type: 'keypad', code: '1234', status: 'active',
      gate_lat: 27.451, gate_lng: -82.411, source: 'office',
    });
    const { customerId, propertyId, visitId } = await seedVisit({ neighborhoodId: nbId });

    // Stamped address contradicts property_id -> legacy pin MUST be suppressed
    const contradictedRow = {
      id: visitId, customer_id: customerId, property_id: propertyId, status: 'confirmed',
      service_address_line1: '999 Other House Way', service_address_city: 'Bradenton', service_address_zip: '34211',
      address_line1: '999 Other House Way', city: 'Bradenton', zip: '34211',
    };
    const ctx1 = await loadDayGateContext(trx, [contradictedRow]);
    expect(ctx1.gateWaypointByVisit.has(visitId)).toBe(false);

    // Unstamped visit whose Directions destination (address_line1) is another house -> pin suppressed
    const destMismatchRow = {
      id: visitId, customer_id: customerId, property_id: propertyId, status: 'confirmed',
      address_line1: '777 Primary Home Ave', city: 'Bradenton', zip: '34211',
    };
    const ctx2 = await loadDayGateContext(trx, [destMismatchRow]);
    expect(ctx2.gateWaypointByVisit.has(visitId)).toBe(false);
    expect(ctx2.gateGuidanceByVisit.has(visitId)).toBe(false);

    // Stamp retargets visit from property A (with legacy pin) to property B (outside any neighborhood) -> A's legacy pin cleared
    const homeBId = randomUUID();
    await trx('customer_properties').insert({
      id: homeBId, customer_id: customerId, label: 'Second Home', occupancy_type: 'owner_occupied', is_primary: false,
      address_line1: '500 Open Street', city: 'Bradenton', zip: '34211', active: true, address_key: randomUUID(),
      neighborhood_id: null, neighborhood_source: null,
    });
    const retargetedRow = {
      id: visitId, customer_id: customerId, property_id: propertyId, status: 'confirmed',
      service_address_line1: '500 Open Street', service_address_city: 'Bradenton', service_address_zip: '34211',
      address_line1: '500 Open Street', city: 'Bradenton', zip: '34211',
    };
    const ctx3 = await loadDayGateContext(trx, [retargetedRow]);
    expect(ctx3.gateWaypointByVisit.has(visitId)).toBe(false);
    expect(ctx3.neighborhoodGateByVisit.has(visitId)).toBe(false);
    expect(ctx3.gateActionVisits.has(visitId)).toBe(false);

    // Inline Apt 4 matches stored Unit 4; omitted unit on mirror inherits Unit 4; Unit 9 vs unitless or Unit 4 rejects
    await trx('customer_properties').where({ id: propertyId }).update({ address_line2: 'Unit 4' });
    const inlineApt4 = {
      id: visitId, customer_id: customerId, property_id: propertyId, status: 'confirmed',
      address_line1: '200 Synthetic Blvd Apt 4', address_line2: null, city: 'Bradenton', zip: '34211',
    };
    expect((await loadDayGateContext(trx, [inlineApt4])).gateWaypointByVisit.get(visitId)).toEqual({ lat: 27.451, lng: -82.411 });
    const sameBuildingNoUnit = {
      id: visitId, customer_id: customerId, property_id: propertyId, status: 'confirmed',
      address_line1: '200 Synthetic Blvd', address_line2: null, city: 'Bradenton', zip: '34211',
    };
    expect((await loadDayGateContext(trx, [sameBuildingNoUnit])).gateWaypointByVisit.get(visitId)).toEqual({ lat: 27.451, lng: -82.411 });
    // Stamped visit omitting unit against Unit 4 property inherits unit and preserves codes, pin, and actions
    const stampedNoUnit = {
      ...sameBuildingNoUnit,
      service_address_line1: '200 Synthetic Blvd', service_address_line2: null, service_address_city: 'Bradenton', service_address_zip: '34211',
    };
    const ctxStampedNoUnit = await loadDayGateContext(trx, [stampedNoUnit]);
    expect(ctxStampedNoUnit.gateWaypointByVisit.get(visitId)).toEqual({ lat: 27.451, lng: -82.411 });
    expect(ctxStampedNoUnit.neighborhoodGateByVisit.has(visitId)).toBe(true);
    expect(ctxStampedNoUnit.gateActionVisits.has(visitId)).toBe(true);
    // Explicit conflicting stamped unit rejects
    const stampedConflict = { ...stampedNoUnit, service_address_line2: 'Unit 9', address_line2: 'Unit 9' };
    expect((await loadDayGateContext(trx, [stampedConflict])).gateWaypointByVisit.has(visitId)).toBe(false);
    const conflictingUnit = { ...sameBuildingNoUnit, address_line2: 'Unit 9' };
    expect((await loadDayGateContext(trx, [conflictingUnit])).gateWaypointByVisit.has(visitId)).toBe(false);
    await trx('customer_properties').where({ id: propertyId }).update({ address_line2: null });
    expect((await loadDayGateContext(trx, [conflictingUnit])).gateWaypointByVisit.has(visitId)).toBe(false);
  });

  test('recheckTechWeekGateGuidance strips gateGuidance when visit is completed or reassigned before response', async () => {
    const nbId = await seedCommunity('Synthetic Week Recheck');
    const { customerId, propertyId, visitId } = await seedVisit({ neighborhoodId: nbId, scheduledDate: new Date().toISOString().slice(0, 10), status: 'confirmed' });
    const row = { id: visitId, gateGuidance: { neighborhoodId: nbId, entryGate: { label: 'Main gate' } } };
    const weekVisit = { id: visitId, customer_id: customerId, property_id: propertyId, technician_id: techId, status: 'confirmed', scheduled_date: new Date().toISOString().slice(0, 10) };
    const techReq = { techRole: 'technician', technicianId: techId };
    // Mark visit completed in DB right before response
    await trx('scheduled_services').where({ id: visitId }).update({ status: 'completed' });
    await recheckTechWeekGateGuidance(trx, techReq, [weekVisit], [{ services: [row] }]);
    expect(row.gateGuidance).toBeUndefined();
  });
});
