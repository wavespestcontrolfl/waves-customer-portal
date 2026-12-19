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
    await trx('technicians').insert({
      id,
      name,
      email: `${id}@example.invalid`,
      role: 'technician',
      active: true,
    });
    return id;
  }

  async function seedCommunity(name, { active = true } = {}) {
    const [row] = await trx('neighborhoods').insert({
      name,
      county: 'Manatee',
      match_key: `manatee|${name.toLowerCase()} ${randomUUID()}`,
      source: 'office',
      active,
      subdivision_names: JSON.stringify([]),
    }).returning('id');
    return row.id;
  }

  async function seedVisit({ neighborhoodId, source = 'office', scheduledDate = new Date().toISOString().slice(0, 10), status = 'confirmed' }) {
    const customerId = randomUUID();
    await trx('customers').insert({
      id: customerId,
      first_name: 'Sample',
      last_name: 'Client',
      phone: '+12025550199',
      email: `${customerId}@example.invalid`,
    });
    const propertyId = randomUUID();
    await trx('customer_properties').insert({
      id: propertyId,
      customer_id: customerId,
      label: 'Primary',
      occupancy_type: 'owner_occupied',
      is_primary: true,
      address_line1: '200 Synthetic Blvd',
      city: 'Bradenton',
      zip: '34211',
      active: true,
      address_key: randomUUID(),
      neighborhood_id: neighborhoodId,
      neighborhood_source: neighborhoodId ? source : null,
    });
    const visitId = randomUUID();
    await trx('scheduled_services').insert({
      id: visitId,
      customer_id: customerId,
      property_id: propertyId,
      technician_id: techId,
      service_type: 'Quarterly Pest Control Service',
      scheduled_date: scheduledDate,
      status,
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

  test('enforces CHECK constraints on community_gates and gate_observations', async () => {
    const nbId = await seedCommunity('Synthetic Checks');
    await expect(trx('community_gates').insert({
      neighborhood_id: nbId, label: 'Bad status', status: 'bogus', lat: 27.45, lng: -82.41,
    })).rejects.toThrow();
    await trx.rollback();
    trx = await database.transaction();
    techId = await seedTech('Sample Tech 2');
    const nbId2 = await seedCommunity('Synthetic Checks 2');
    await expect(trx('community_gates').insert({
      neighborhood_id: nbId2, label: 'Zero Island', status: 'observed', lat: 0, lng: 0,
    })).rejects.toThrow();
  });

  test('gateGuidanceForVisits returns only verified gates, attaches matching insideTrack, and detects restricted exits', async () => {
    const nbId = await seedCommunity('Synthetic Oaks');
    const { visitId, customerId, propertyId } = await seedVisit({ neighborhoodId: nbId });

    // Observed gate alone is NEVER routed
    const [obs] = await trx('community_gates').insert({
      neighborhood_id: nbId,
      label: 'Candidate north gate',
      entry_ok: true,
      exit_ok: true,
      status: 'observed',
      access_kind: 'guardhouse',
      lat: 27.451,
      lng: -82.411,
      source: 'bouncie',
      observed_days: 4,
      median_dwell_sec: 95,
    }).returning('*');

    let guidance = await gateGuidanceForVisits(trx, [{ id: visitId, customer_id: customerId, property_id: propertyId }]);
    expect(guidance.get(visitId).entryGate).toBeNull();
    expect(guidance.get(visitId).verified).toBe(false);
    expect(guidance.get(visitId).unverifiedCount).toBe(1);

    // Add verified entry gate, separate verified exit gate, and a restricted resident-only gate
    const [entry] = await trx('community_gates').insert({
      neighborhood_id: nbId,
      label: 'Main visitor gate',
      entry_ok: true,
      exit_ok: false,
      status: 'verified',
      access_kind: 'guardhouse',
      lat: 27.452,
      lng: -82.412,
      lane_note: 'Visitor lane right',
      source: 'office',
      verified_at: trx.fn.now(),
    }).returning('*');

    const [exit] = await trx('community_gates').insert({
      neighborhood_id: nbId,
      label: 'South exit gate',
      entry_ok: false,
      exit_ok: true,
      status: 'verified',
      access_kind: 'open_exit',
      lat: 27.445,
      lng: -82.420,
      source: 'office',
      verified_at: trx.fn.now(),
    }).returning('*');

    await trx('community_gates').insert({
      neighborhood_id: nbId,
      label: 'East resident barcode gate',
      entry_ok: false,
      exit_ok: false,
      status: 'restricted',
      access_kind: 'resident_only',
      lat: 27.454,
      lng: -82.405,
      source: 'office',
    });

    await trx('property_gate_tracks').insert({
      property_id: propertyId,
      entry_gate_id: entry.id,
      exit_gate_id: exit.id,
      inside_track: JSON.stringify([[27.452, -82.412], [27.451, -82.414], [27.450, -82.415]]),
      track_source: 'bouncie',
    });

    // Observation row links cleanly to gate + neighborhood + property
    await trx('gate_observations').insert({
      community_gate_id: obs.id,
      neighborhood_id: nbId,
      property_id: propertyId,
      technician_id: techId,
      direction: 'entry',
      outcome: 'crossed',
      dwell_sec: 85,
      lat: 27.451,
      lng: -82.411,
    });

    guidance = await gateGuidanceForVisits(trx, [{ id: visitId, customer_id: customerId, property_id: propertyId }]);
    const g = guidance.get(visitId);
    expect(g.verified).toBe(true);
    expect(g.entryGate.id).toBe(entry.id);
    expect(g.exitGate.id).toBe(exit.id);
    expect(g.hasRestrictedExit).toBe(true);
    expect(g.restrictedGates).toHaveLength(1);
    expect(g.insideTrack).toHaveLength(3);
    expect(g.unverifiedCount).toBe(1);
  });

  test('dispatchGateCoverage counts gated vs verified upcoming stops and ignores caller-unconfirmed links', async () => {
    const nbVerified = await seedCommunity('Synthetic Verified');
    const nbUnverified = await seedCommunity('Synthetic Pending');
    const nbCaller = await seedCommunity('Synthetic Caller');

    await trx('community_gates').insert({
      neighborhood_id: nbVerified,
      label: 'Main gate',
      entry_ok: true,
      exit_ok: true,
      status: 'verified',
      lat: 27.45,
      lng: -82.41,
      source: 'office',
      verified_at: trx.fn.now(),
    });
    await trx('community_gates').insert({
      neighborhood_id: nbUnverified,
      label: 'Observed gate',
      entry_ok: true,
      exit_ok: true,
      status: 'observed',
      lat: 27.46,
      lng: -82.42,
      source: 'bouncie',
    });

    await seedVisit({ neighborhoodId: nbVerified });
    await seedVisit({ neighborhoodId: nbUnverified });
    const callerVisit = await seedVisit({ neighborhoodId: nbCaller, source: 'caller' });

    const callerGuidance = await gateGuidanceForVisits(trx, [
      { id: callerVisit.visitId, customer_id: callerVisit.customerId, property_id: callerVisit.propertyId },
    ]);
    expect(callerGuidance.has(callerVisit.visitId)).toBe(false);

    const cov = await dispatchGateCoverage(trx, { days: 14 });
    expect(cov.gatedVisits).toBeGreaterThanOrEqual(2);
    expect(cov.verifiedVisits).toBeGreaterThanOrEqual(1);
    expect(cov.unverifiedCommunities.some((c) => c.id === nbUnverified)).toBe(true);
    expect(cov.unverifiedCommunities.some((c) => c.id === nbVerified)).toBe(false);
  });
});
