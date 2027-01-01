'use strict';

// Real PostgreSQL transaction tests (rolled back) for /api/admin/community-gates
// routes (admin CRUD, technician visit report/track authz, merged neighborhoods,
// resident_only invariants, track address_key binding) and dispatchGateCoverage.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

let mockConnection;
let mockStaff;
jest.mock('../models/db', () => {
  const database = (...args) => mockConnection(...args);
  database.transaction = (...args) => mockConnection.transaction(...args);
  database.raw = (...args) => mockConnection.raw(...args);
  return database;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = mockStaff.role; req.technicianId = mockStaff.id; next(); },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
const mockEmit = jest.fn(async () => null);
jest.mock('../services/dispatch-assignment', () => ({ emitDispatchJobUpdate: (...args) => mockEmit(...args) }));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const express = require('express');
const router = require('../routes/admin-community-gates');
const { etDateString } = require('../utils/datetime-et');
const { dispatchGateCoverage } = require('../services/community-gates');

jest.setTimeout(30000);

postgres('admin-community-gates routes and dispatchGateCoverage', () => {
  let database; let trx; let server; let baseUrl;
  let admin; let tech1; let tech2;
  const TODAY = etDateString(new Date());

  const call = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  const seedStaff = async (name, role) => {
    const [row] = await trx('technicians')
      .insert({ name, role, employment_status: 'active', auth_token_version: 1 }).returning('id');
    return { id: row.id, role };
  };

  const seedCommunity = async (name, { active = true, mergedIntoId = null } = {}) => {
    const [row] = await trx('neighborhoods').insert({
      name, county: 'Manatee', match_key: `manatee|${name.toLowerCase()} ${randomUUID()}`,
      source: 'office', active, merged_into_id: mergedIntoId, subdivision_names: JSON.stringify([]),
    }).returning('id');
    return row.id;
  };

  const seedVisit = async ({ neighborhoodId, techId, scheduledDate = TODAY, windowStart = '09:00:00', status = 'confirmed' }) => {
    const customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Sample', last_name: 'Client',
      phone: testPhone(), email: `${customerId}@example.invalid`,
      address_line1: '200 Synthetic Blvd', city: 'Bradenton', zip: '34211',
    });
    const propertyId = randomUUID();
    const addrKey = randomUUID();
    await trx('customer_properties').insert({
      id: propertyId, customer_id: customerId, label: 'Primary', occupancy_type: 'owner_occupied', is_primary: true,
      address_line1: '200 Synthetic Blvd', city: 'Bradenton', zip: '34211', active: true,
      address_key: addrKey, neighborhood_id: neighborhoodId, neighborhood_source: neighborhoodId ? 'office' : null,
    });
    const [visit] = await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, property_id: propertyId, technician_id: techId,
      service_type: 'Quarterly Pest Control', scheduled_date: scheduledDate, window_start: windowStart, status,
    }).returning('*');
    return { customerId, propertyId, addressKey: addrKey, visitId: visit.id };
  };

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    const app = express();
    app.use(express.json());
    app.use('/', router);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(async () => {
    mockEmit.mockClear();
    trx = await database.transaction();
    mockConnection = trx;
    admin = await seedStaff('Sample Admin', 'admin');
    tech1 = await seedStaff('Sample Tech One', 'technician');
    tech2 = await seedStaff('Sample Tech Two', 'technician');
    mockStaff = admin;
  });

  afterEach(async () => { if (trx) await trx.rollback(); trx = null; });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  test('admin CRUD enforces resident_only consistency, exposes merged-neighborhood gates, and deletes cleanly', async () => {
    const rootNb = await seedCommunity('Synthetic Lakes');
    const childNb = await seedCommunity('Synthetic Lakes Ph 2', { active: false, mergedIntoId: rootNb });
    await trx('community_gates').insert({
      neighborhood_id: childNb, label: 'Phase 2 Guardhouse', entry_ok: true, exit_ok: true, status: 'verified',
      access_kind: 'guardhouse', lat: 27.451, lng: -82.411, median_dwell_sec: 95, source: 'bouncie', verified_at: trx.fn.now(),
    });

    // Reject verified resident_only on create
    const badRes = await call('POST', `/neighborhoods/${rootNb}/gates`, {
      label: 'North RFID', lat: 27.452, lng: -82.412, accessKind: 'resident_only', status: 'verified',
    });
    expect(badRes.status).toBe(400);

    // Default resident_only creates restricted with entryOk=false, exitOk=false
    const okRes = await call('POST', `/neighborhoods/${rootNb}/gates`, {
      label: 'North RFID', lat: 27.452, lng: -82.412, accessKind: 'resident_only',
    });
    expect(okRes.status).toBe(201);
    expect(okRes.body.gate).toMatchObject({ status: 'restricted', entryOk: false, exitOk: false, accessKind: 'resident_only' });

    // Reject patching resident_only to verified or entryOk=true
    const badPatch = await call('PATCH', `/gates/${okRes.body.gate.id}`, { status: 'verified' });
    expect(badPatch.status).toBe(400);

    // Reject boolean/array approachBearing and array/tiny-zero coords
    const badBearing = await call('PATCH', `/gates/${okRes.body.gate.id}`, { approachBearing: [90] });
    expect(badBearing.status).toBe(400);
    expect((await call('POST', `/neighborhoods/${rootNb}/gates`, { label: 'Zero', lat: [], lng: -82.41 })).status).toBe(400);
    expect((await call('POST', `/neighborhoods/${rootNb}/gates`, { label: 'Tiny', lat: 1e-9, lng: -1e-9 })).status).toBe(400);

    // Keypad dwell does NOT pollute slowestGuardhouses, and pagination does not hide top guardhouses
    await trx('community_gates').insert({
      neighborhood_id: rootNb, label: 'Keypad Gate', entry_ok: true, exit_ok: true, status: 'verified',
      access_kind: 'keypad', lat: 27.453, lng: -82.413, median_dwell_sec: 999, source: 'bouncie', verified_at: trx.fn.now(),
    });
    const list = await call('GET', `/?q=${encodeURIComponent('Synthetic Lakes')}&limit=1&offset=1`);
    expect(list.status).toBe(200);
    expect(list.body.slowestGuardhouses.some((g) => g.id === rootNb && g.medianDwellSec === 95)).toBe(true);
    const fullList = await call('GET', `/?q=${encodeURIComponent('Synthetic Lakes')}`);
    const comm = fullList.body.communities.find((c) => c.id === rootNb);
    expect(comm.gates).toHaveLength(3);

    // open_exit defaults to entryOk=false, exitOk=true (never routes arrivals through an exit)
    const openExitRes = await call('POST', `/neighborhoods/${rootNb}/gates`, {
      label: 'South Exit', lat: 27.454, lng: -82.414, accessKind: 'open_exit',
    });
    expect(openExitRes.status).toBe(201);
    expect(openExitRes.body.gate).toMatchObject({ entryOk: false, exitOk: true, status: 'verified' });

    // Combined q + status filters exclude communities with no matching gates
    const filteredEmpty = await call('GET', `/?q=${encodeURIComponent('Synthetic Lakes')}&status=disputed`);
    expect(filteredEmpty.status).toBe(200);
    expect(filteredEmpty.body.communities).toEqual([]);

    // Delete works
    const del = await call('DELETE', `/gates/${okRes.body.gate.id}`);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
  });

  test('technician visit report enforces route ownership, drops verified gate to disputed, and never auto-verifies new pins', async () => {
    const nb = await seedCommunity('Synthetic Pines');
    const [gate] = await trx('community_gates').insert({
      neighborhood_id: nb, label: 'East Gate', entry_ok: true, exit_ok: true, status: 'verified',
      access_kind: 'guardhouse', lat: 27.46, lng: -82.42, source: 'office', verified_at: trx.fn.now(),
    }).returning('*');
    const v1 = await seedVisit({ neighborhoodId: nb, techId: tech1.id });

    // Tech 2 gets 404 on Tech 1's visit and 403 on admin routes
    mockStaff = tech2;
    expect((await call('POST', `/visits/${v1.visitId}/report`, { outcome: 'resident_only', gateId: gate.id })).status).toBe(404);
    expect((await call('GET', '/')).status).toBe(403);
    expect((await call('POST', '/mine', { dryRun: true })).status).toBe(403);

    // Admin validates /mine body and runs dry-run scan cleanly
    mockStaff = admin;
    expect((await call('POST', '/mine', { dryRun: 'yes' })).status).toBe(400);
    expect((await call('POST', '/mine', { lookbackDays: 3 })).status).toBe(400);
    expect((await call('POST', '/mine', { neighborhoodId: ['bad'] })).status).toBe(400);
    const dryMine = await call('POST', '/mine', { dryRun: true, lookbackDays: 30, neighborhoodId: nb });
    expect(dryMine.status).toBe(200);
    expect(dryMine.body.dryRun).toBe(true);

    // Tech 1 rejects partial single-NULL coordinates and non-string array gateId
    mockStaff = tech1;
    expect((await call('POST', `/visits/${v1.visitId}/report`, { outcome: 'wrong_turn', lat: 27.46, lng: null })).status).toBe(400);
    expect((await call('POST', `/visits/${v1.visitId}/report`, { outcome: 'wrong_turn', gateId: [gate.id] })).status).toBe(400);

    // Tech 1 disputes verified gate -> status drops to disputed, and response omits free-text label/laneNote
    await trx('community_gates').where({ id: gate.id }).update({ lane_note: 'Gate code #9876' });
    const dispute = await call('POST', `/visits/${v1.visitId}/report`, {
      outcome: 'resident_only', direction: 'entry', gateId: gate.id, note: 'Resident barcode only',
    });
    expect(dispute.status).toBe(201);
    expect(dispute.body.gate).toEqual({ id: gate.id, status: 'disputed', source: 'office' });
    expect(dispute.body.gate.label).toBeUndefined();
    expect(dispute.body.gate.laneNote).toBeUndefined();

    // Tech 1 reporting verified_here at new spot creates status='observed' (never auto-promoted)
    const techPin = await call('POST', `/visits/${v1.visitId}/report`, {
      outcome: 'verified_here', direction: 'entry', lat: 27.465, lng: -82.425, note: 'Visitor booth open',
    });
    expect(techPin.status).toBe(201);
    expect(techPin.body.gate.status).toBe('observed');
    expect(techPin.body.gate.source).toBe('tech');
    expect(techPin.body.gate.laneNote).toBeUndefined();
  });

  test('one resident-only tap blocks the gate where the phone stands, not the one the visit was sent to, and rings the office until it looks', async () => {
    const nb = await seedCommunity('Synthetic Transmitter Bay');
    const [good] = await trx('community_gates').insert({
      neighborhood_id: nb, label: 'Visitor Gate', entry_ok: true, exit_ok: true, status: 'verified',
      access_kind: 'guardhouse', lat: 27.46, lng: -82.42, source: 'office', verified_at: trx.fn.now(),
    }).returning('*');
    const [wrong] = await trx('community_gates').insert({
      neighborhood_id: nb, label: 'Observed visitor gate', entry_ok: true, exit_ok: true, status: 'verified',
      access_kind: 'unknown', lat: 27.47, lng: -82.43, source: 'bouncie', verified_at: trx.fn.now(),
    }).returning('*');
    const v1 = await seedVisit({ neighborhoodId: nb, techId: tech1.id });
    await trx('property_gate_tracks').insert({
      property_id: v1.propertyId, address_key: v1.addressKey, entry_gate_id: wrong.id,
      inside_track: JSON.stringify([[27.47, -82.43], [27.471, -82.431]]), track_source: 'bouncie',
    });
    const bells = () => trx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`gate-report:${nb}`]);
    mockStaff = tech1;

    // Standing 20 m from the second gate: that one is blocked, the good one is untouched.
    const tap = await call('POST', `/visits/${v1.visitId}/report`, { outcome: 'resident_only', lat: 27.4701, lng: -82.4301 });
    expect(tap.status).toBe(201);
    expect(tap.body.gate).toEqual({ id: wrong.id, status: 'restricted', source: 'tech' });
    const after = await trx('community_gates').where({ id: wrong.id }).first('*');
    expect(after).toMatchObject({ access_kind: 'resident_only', status: 'restricted', entry_ok: false, exit_ok: false, verified_at: null });
    expect((await trx('community_gates').where({ id: good.id }).first('status')).status).toBe('verified');
    expect((await trx('property_gate_tracks').where({ property_id: v1.propertyId }).first('entry_gate_id')).entry_gate_id).toBeNull();
    const rung = await bells();
    expect(rung).toHaveLength(1);
    expect(rung[0].title).toBe('Schedule — check the entrances at Synthetic Transmitter Bay');
    expect(JSON.stringify(rung[0])).not.toMatch(/Visitor Gate|27\.47/);

    // No gate within 75 m: a new resident gate is saved there, and the same bell stays one bell.
    const fresh = await call('POST', `/visits/${v1.visitId}/report`, { outcome: 'resident_only', lat: 27.48, lng: -82.44 });
    expect(fresh.status).toBe(201);
    const made = await trx('community_gates').where({ id: fresh.body.gate.id }).first('*');
    expect(made).toMatchObject({ access_kind: 'resident_only', status: 'restricted', entry_ok: false, exit_ok: false, source: 'tech', label: 'Resident gate' });
    expect(await bells()).toHaveLength(1);
    expect(await trx('gate_observations').where({ neighborhood_id: nb, outcome: 'resident_only' })).toHaveLength(2);

    // The office changes an entrance there: the bell closes.
    mockStaff = admin;
    expect((await call('PATCH', `/gates/${made.id}`, { label: 'North resident gate' })).status).toBe(200);
    const [closed] = await bells();
    expect(closed.done_at).toBeTruthy();

    // A later report there rings again: the closed bell does not swallow it.
    mockStaff = tech1;
    expect((await call('POST', `/visits/${v1.visitId}/report`, { outcome: 'resident_only', lat: 27.49, lng: -82.45 })).status).toBe(201);
    expect((await bells()).filter((b) => !b.done_at)).toHaveLength(1);
  });

  test('visit track binds address_key, protects office tracks for same address, and refreshes after address move', async () => {
    const nb = await seedCommunity('Synthetic Oaks');
    const [visitorGate] = await trx('community_gates').insert({
      neighborhood_id: nb, label: 'Visitor Gate', entry_ok: true, exit_ok: true, status: 'verified',
      access_kind: 'guardhouse', lat: 27.47, lng: -82.43, source: 'office', verified_at: trx.fn.now(),
    }).returning('*');
    const [rfidGate] = await trx('community_gates').insert({
      neighborhood_id: nb, label: 'RFID Only', entry_ok: false, exit_ok: false, status: 'restricted',
      access_kind: 'resident_only', lat: 27.475, lng: -82.435, source: 'office',
    }).returning('*');
    const v1 = await seedVisit({ neighborhoodId: nb, techId: tech1.id });

    // First track upload without entryGateId is rejected (would be unplayable)
    mockStaff = admin;
    expect((await call('POST', `/visits/${v1.visitId}/track`, {
      points: [[27.47, -82.43], [27.471, -82.431]],
    })).status).toBe(400);

    // Admin saves office track with valid entryGateId
    const saved = await call('POST', `/visits/${v1.visitId}/track`, {
      entryGateId: visitorGate.id,
      points: [[27.47, -82.43], [27.471, -82.431], [27.472, -82.432]],
    });
    expect(saved.status).toBe(200);
    const row1 = await trx('property_gate_tracks').where({ property_id: v1.propertyId }).first('*');
    expect(row1.address_key).toBe(v1.addressKey);
    expect(row1.track_source).toBe('office');

    // Tech cannot use resident_only or exit-only gate as entryGateId, nor resident_only as exitGateId
    const [exitOnlyGate] = await trx('community_gates').insert({
      neighborhood_id: nb, label: 'Exit Only', entry_ok: false, exit_ok: true, status: 'verified',
      access_kind: 'open_exit', lat: 27.476, lng: -82.436, source: 'office', verified_at: trx.fn.now(),
    }).returning('*');
    mockStaff = tech1;
    expect((await call('POST', `/visits/${v1.visitId}/track`, {
      entryGateId: rfidGate.id, points: [[27.475, -82.435], [27.472, -82.432]],
    })).status).toBe(400);
    expect((await call('POST', `/visits/${v1.visitId}/track`, {
      entryGateId: exitOnlyGate.id, points: [[27.476, -82.436], [27.472, -82.432]],
    })).status).toBe(400);
    expect((await call('POST', `/visits/${v1.visitId}/track`, {
      entryGateId: visitorGate.id, exitGateId: rfidGate.id, points: [[27.47, -82.43], [27.472, -82.432]],
    })).status).toBe(400);

    // Moving a gate > 50m invalidates entry_gate_id on dependent tracks
    mockStaff = admin;
    const movedGate = await call('PATCH', `/gates/${visitorGate.id}`, { lat: 27.475, lng: -82.435 });
    expect(movedGate.status).toBe(200);
    const invalidatedTrack = await trx('property_gate_tracks').where({ property_id: v1.propertyId }).first('*');
    expect(invalidatedTrack.entry_gate_id).toBeNull();
    // Restore gate entry link on track for remaining assertions
    await trx('property_gate_tracks').where({ property_id: v1.propertyId }).update({ entry_gate_id: visitorGate.id });
    mockStaff = tech1;

    // Tech cannot overwrite office track while property is at the same address_key
    const kept = await call('POST', `/visits/${v1.visitId}/track`, {
      entryGateId: visitorGate.id,
      points: [[27.47, -82.43], [27.479, -82.439]],
    });
    expect(kept.status).toBe(200);
    expect(kept.body.keptOfficeTrack).toBe(true);

    // If customer moves in place (address_key changes), tech CAN record track for new home
    const newAddrKey = randomUUID();
    await trx('customer_properties').where({ id: v1.propertyId }).update({ address_key: newAddrKey });
    const moved = await call('POST', `/visits/${v1.visitId}/track`, {
      entryGateId: visitorGate.id,
      points: [[27.47, -82.43], [27.479, -82.439]],
    });
    expect(moved.status).toBe(200);
    expect(moved.body.keptOfficeTrack).toBeUndefined();
    const row2 = await trx('property_gate_tracks').where({ property_id: v1.propertyId }).first('*');
    expect(row2.address_key).toBe(newAddrKey);
    expect(row2.track_source).toBe('tech_phone');
  });

  test('dispatchGateCoverage evaluates per-visit hours, exclusive upper date, active statuses, and excludes held visits', async () => {
    const nb = await seedCommunity('Synthetic Coverage');
    await trx('community_gates').insert({
      neighborhood_id: nb, label: 'Weekday vendor gate', entry_ok: true, exit_ok: false, status: 'verified',
      access_kind: 'vendor', lat: 27.48, lng: -82.44, source: 'office', verified_at: trx.fn.now(),
      hours_rule: JSON.stringify({ days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 1020 }),
    });
    // Thu 09:00 -> covered; Sat 10:00 -> unverified; Completed & Day 15 excluded; Held visit excluded when GATE_VISIT_HOLD=true
    await seedVisit({ neighborhoodId: nb, techId: tech1.id, scheduledDate: '2027-02-04', windowStart: '09:00:00', status: 'confirmed' });
    await seedVisit({ neighborhoodId: nb, techId: tech1.id, scheduledDate: '2027-02-06', windowStart: '10:00:00', status: 'confirmed' });
    await seedVisit({ neighborhoodId: nb, techId: tech1.id, scheduledDate: '2027-02-06', windowStart: '11:00:00', status: 'completed' });
    await seedVisit({ neighborhoodId: nb, techId: tech1.id, scheduledDate: '2027-02-15', windowStart: '10:00:00', status: 'confirmed' });
    const held = await seedVisit({ neighborhoodId: nb, techId: tech1.id, scheduledDate: '2027-02-06', windowStart: '12:00:00', status: 'confirmed' });
    await trx('scheduled_services').where({ id: held.visitId }).update({ held_at: trx.fn.now() });

    const prevGate = process.env.GATE_VISIT_HOLD;
    process.env.GATE_VISIT_HOLD = 'true';
    try {
      const cov = await dispatchGateCoverage(trx, { fromDate: '2027-02-01', days: 14 });
      const row = cov.unverifiedCommunities.find((c) => c.id === nb);
      expect(row).toBeDefined();
      expect(row.visitCount).toBe(1);
      expect(cov.verifiedVisits).toBeGreaterThanOrEqual(1);
    } finally {
      if (prevGate === undefined) delete process.env.GATE_VISIT_HOLD;
      else process.env.GATE_VISIT_HOLD = prevGate;
    }
  });

  test('the coverage names every neighborhood whose visits have no verified entrance, most visits first', async () => {
    const waiting = [];
    for (let i = 0; i < 25; i += 1) waiting.push(await seedCommunity(`Synthetic Waiting ${i}`));
    await trx('community_gates').insert(waiting.map((id) => ({
      neighborhood_id: id, label: 'Seen gate', entry_ok: true, exit_ok: true, status: 'observed',
      access_kind: 'unknown', lat: 27.48, lng: -82.44, source: 'bouncie',
    })));
    for (const id of [...waiting, waiting[24]]) await seedVisit({ neighborhoodId: id, techId: tech1.id, scheduledDate: '2027-02-04' });

    const { unverifiedCommunities } = await dispatchGateCoverage(trx, { fromDate: '2027-02-01', days: 14 });
    const named = unverifiedCommunities.filter(({ id }) => waiting.includes(id));
    expect(named).toHaveLength(25);
    expect(named[0]).toEqual({ id: waiting[24], name: 'Synthetic Waiting 24', visitCount: 2 });
  });
});
