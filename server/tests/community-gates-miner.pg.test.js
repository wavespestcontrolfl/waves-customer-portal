'use strict';

// Real PostgreSQL transaction tests (rolled back) + pure unit tests for
// server/services/community-gates-miner.js and POST /api/admin/community-gates/mine.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');
const { etDateString } = require('../utils/datetime-et');
const {
  mineCommunityGates, runNightlyGateScan, buildPublicRoadClassifier, clusterGateEvents, mergeEntryExitClusters, pickCorridorEvent,
} = require('../services/community-gates-miner');

describe('community-gates-miner pure specificity and clustering', () => {
  test('public road classifier flags cells crossed by 3+ communities or >=4 fast trips, keeping exclusive corridors private', () => {
    const fastTrips = [0, 1, 2, 3].map(() => ({ pts: [{ lat: 27.40, lng: -82.40, speedMph: 42 }] }));
    const windows = [
      { leg: { rootId: 'nb-a' }, inPts: [{ lat: 27.41, lng: -82.41 }, { lat: 27.42, lng: -82.42 }], outPts: [] },
      { leg: { rootId: 'nb-b' }, inPts: [{ lat: 27.41, lng: -82.41 }], outPts: [] },
      { leg: { rootId: 'nb-c' }, inPts: [{ lat: 27.41, lng: -82.41 }], outPts: [] },
    ];
    const forA = buildPublicRoadClassifier(fastTrips, windows)('nb-a');
    expect(forA(27.40, -82.40)).toBe(true);  // 4 fast trips
    expect(forA(27.41, -82.41)).toBe(true);  // 3 distinct communities
    expect(forA(27.42, -82.42)).toBe(false); // exclusive to nb-a
  });

  test('mergeEntryExitClusters unions distinct days and keeps latest timestamp across entry and exit', () => {
    const entries = clusterGateEvents([{ lat: 27.45, lng: -82.41, serviceDate: '2026-12-01', ms: 1000, dwellSec: 45, bearing: 90 }]);
    const exits = clusterGateEvents([
      { lat: 27.4501, lng: -82.4101, serviceDate: '2026-12-03', ms: 9000, dwellSec: null, bearing: 270 },
      { lat: 27.4550, lng: -82.4150, serviceDate: '2026-12-01', ms: 3000, dwellSec: null, bearing: 180 },
    ]);
    const merged = mergeEntryExitClusters(entries, exits);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ entryOk: true, exitOk: true, accessKind: 'guardhouse', medianDwellSec: 45, observedDays: 2 });
    expect(merged[0].lastObservedAt.getTime()).toBe(9000);
    expect(merged[1]).toMatchObject({ entryOk: false, exitOk: true, accessKind: 'open_exit' });
  });

  test('pickCorridorEvent isolates community-side corridor and ignores dwells across public road or all-public paths', () => {
    const isPublic = (lat) => lat >= 27.454 && lat <= 27.456;
    // All-public track must return null (never clamp onto home)
    const allPublic = [0, 1, 2, 3, 4].map((i) => ({ lat: 27.455, lng: -82.41, ms: i * 10000, speedMph: 25 }));
    expect(pickCorridorEvent(allPublic, 27.455, -82.41, () => true, 'entry')).toBeNull();
    // Adjacent community dwell on far side of public road (lat 27.459) must not be assigned to home at 27.450
    const twoCommunityPts = [
      { lat: 27.459, lng: -82.41, ms: 0, speedMph: 0 },
      { lat: 27.459, lng: -82.41, ms: 35000, speedMph: 0 },
      { lat: 27.456, lng: -82.41, ms: 60000, speedMph: 35 },
      { lat: 27.454, lng: -82.41, ms: 75000, speedMph: 35 },
      { lat: 27.452, lng: -82.41, ms: 95000, speedMph: 15 },
      { lat: 27.450, lng: -82.41, ms: 120000, speedMph: 0 },
    ];
    const picked = pickCorridorEvent(twoCommunityPts, 27.450, -82.41, isPublic, 'entry');
    expect(picked).not.toBeNull();
    expect(picked.lat).toBeCloseTo(27.452, 3);
    // Blocked corridor: two public points right outside home before any private sample -> reject far dwell
    const blockedPts = [
      { lat: 27.460, lng: -82.41, ms: 0, speedMph: 0 },
      { lat: 27.460, lng: -82.41, ms: 35000, speedMph: 0 },
      { lat: 27.456, lng: -82.41, ms: 60000, speedMph: 35 },
      { lat: 27.454, lng: -82.41, ms: 75000, speedMph: 35 },
      { lat: 27.4539, lng: -82.41, ms: 90000, speedMph: 0 },
    ];
    expect(pickCorridorEvent(blockedPts, 27.4538, -82.41, isPublic, 'entry')).toBeNull();
  });
});

jest.setTimeout(30000);

postgres('mineCommunityGates real Postgres safety and non-overwrite invariants', () => {
  let database; let trx;
  const TODAY = etDateString(new Date());

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });

  beforeEach(async () => { trx = await database.transaction(); });
  afterEach(async () => { if (trx) await trx.rollback(); trx = null; });
  afterAll(async () => { if (database) await database.destroy(); });

  test('dryRun writes zero rows; apply inserts observed candidates + address_key tracks and never overwrites verified/office data', async () => {
    const [tech] = await trx('technicians').insert({ name: 'Sample Miner Tech', role: 'technician', employment_status: 'active', auth_token_version: 1 }).returning('id');
    const [nb] = await trx('neighborhoods').insert({
      name: 'Synthetic Guardhouse Oaks', county: 'Manatee', match_key: `manatee|synthetic guardhouse ${randomUUID()}`,
      source: 'office', active: true, subdivision_names: JSON.stringify([]),
    }).returning('id');
    const customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Sample', last_name: 'Owner', phone: '+12025550177',
      email: `${customerId}@example.invalid`, address_line1: '300 Synthetic Way', city: 'Bradenton', zip: '34211',
    });
    const propertyId = randomUUID();
    const addrKey = randomUUID();
    await trx('customer_properties').insert({
      id: propertyId, customer_id: customerId, label: 'Primary', occupancy_type: 'owner_occupied', is_primary: true,
      address_line1: '300 Synthetic Way', city: 'Bradenton', zip: '34211', active: true, address_key: addrKey,
      latitude: 27.456, longitude: -82.416, neighborhood_id: nb.id, neighborhood_source: 'office',
    });
    const visitId = randomUUID();
    const baseMs = Date.now() - 2 * 3600000;
    const arrIso = new Date(baseMs + 240000).toISOString();
    const depIso = new Date(baseMs + 1800000).toISOString();
    await trx('scheduled_services').insert({
      id: visitId, customer_id: customerId, property_id: propertyId, technician_id: tech.id,
      service_type: 'Quarterly Pest Control', scheduled_date: TODAY, window_start: '09:00:00', status: 'completed',
      service_address_line1: '300 Synthetic Way', service_address_city: 'Bradenton', service_address_zip: '34211',
    });
    await trx('visit_gps_legs').insert({
      scheduled_service_id: visitId, leg_group_key: `grp-${visitId}`, technician_id: tech.id, vehicle_imei: 'IMEI-SYNTH-1',
      service_date: TODAY, status: 'matched', gps_arrived_at: arrIso, gps_departed_at: depIso, algorithm_version: 1,
    });
    // Inbound trip: approaches guardhouse (27.451, -82.411), dwells 35s at 0 mph, drives to home (27.456, -82.416)
    const samples = [
      { lat: 27.448, lon: -82.408, speed: 35, timestamp: new Date(baseMs).toISOString() },
      { lat: 27.450, lon: -82.410, speed: 15, timestamp: new Date(baseMs + 30000).toISOString() },
      { lat: 27.451, lon: -82.411, speed: 0, timestamp: new Date(baseMs + 60000).toISOString() },
      { lat: 27.451, lon: -82.411, speed: 0, timestamp: new Date(baseMs + 95000).toISOString() },
      { lat: 27.453, lon: -82.413, speed: 20, timestamp: new Date(baseMs + 160000).toISOString() },
      { lat: 27.456, lon: -82.416, speed: 0, timestamp: arrIso },
    ];
    await trx('bouncie_webhook_log').insert({
      event_type: 'trip-data', vehicle_imei: 'IMEI-SYNTH-1', received_at: arrIso,
      payload: JSON.stringify({ transactionId: `trip-${visitId}`, imei: 'IMEI-SYNTH-1', data: samples }),
    });

    // Dry run finds candidate without writing rows
    const dry = await mineCommunityGates(trx, { dryRun: true, lookbackDays: 30, neighborhoodId: nb.id });
    expect(dry.gatesInserted).toBe(0);
    expect(dry.communitiesAnalyzed).toBe(1);
    expect(await trx('community_gates').where({ neighborhood_id: nb.id })).toHaveLength(0);

    // Apply writes status='observed' gate + property_gate_tracks with address_key
    const applied = await mineCommunityGates(trx, { dryRun: false, lookbackDays: 30, neighborhoodId: nb.id });
    expect(applied.gatesInserted).toBe(1);
    expect(applied.tracksSaved).toBe(1);
    const [gate] = await trx('community_gates').where({ neighborhood_id: nb.id });
    expect(gate.status).toBe('observed');
    expect(gate.source).toBe('bouncie');
    expect(gate.access_kind).toBe('guardhouse');
    expect(gate.median_dwell_sec).toBeGreaterThanOrEqual(30);
    const [track] = await trx('property_gate_tracks').where({ property_id: propertyId });
    expect(track.address_key).toBe(addrKey);
    expect(track.entry_gate_id).toBe(gate.id);

    // Manually edited observed gate (source='office') and office tracks are preserved on rescan
    await trx('community_gates').where({ id: gate.id }).update({ status: 'observed', label: 'Staff Corrected Lane', source: 'office' });
    await trx('property_gate_tracks').where({ id: track.id }).update({ track_source: 'office', inside_track: JSON.stringify([[27.451, -82.411], [27.456, -82.416]]) });
    const rerun = await mineCommunityGates(trx, { dryRun: false, lookbackDays: 30, neighborhoodId: nb.id });
    expect(rerun.gatesInserted).toBe(0);
    expect(rerun.tracksSaved).toBe(0);
    const [afterGate] = await trx('community_gates').where({ id: gate.id });
    expect(afterGate.label).toBe('Staff Corrected Lane');
    expect(afterGate.source).toBe('office');
    const [afterTrack] = await trx('property_gate_tracks').where({ id: track.id });
    expect(afterTrack.track_source).toBe('office');

    // Nearby in-place move (within 100m): unstamped visit lacks historical address evidence so track is NOT rebound
    await trx('property_gate_tracks').where({ id: track.id }).del();
    await trx('scheduled_services').where({ id: visitId }).update({ service_address_line1: null, service_address_city: null, service_address_zip: null });
    await trx('customer_properties').where({ id: propertyId }).update({ latitude: 27.4565, longitude: -82.4165, address_key: randomUUID() });
    const nearbyMoveRun = await mineCommunityGates(trx, { dryRun: false, lookbackDays: 30, neighborhoodId: nb.id });
    expect(nearbyMoveRun.tracksSaved).toBe(0);

    // Gate moved 60m (>50m invalidation threshold) does not re-associate obsolete Bouncie track
    await trx('scheduled_services').where({ id: visitId }).update({ service_address_line1: '300 Synthetic Way', service_address_city: 'Bradenton', service_address_zip: '34211' });
    await trx('customer_properties').where({ id: propertyId }).update({ latitude: 27.456, longitude: -82.416, address_key: addrKey });
    await trx('community_gates').where({ id: gate.id }).update({ lat: 27.4516, lng: -82.411 });
    const movedGateRun = await mineCommunityGates(trx, { dryRun: false, lookbackDays: 30, neighborhoodId: nb.id });
    expect(movedGateRun.tracksSaved).toBe(0);

    // When mining itself shifts an existing Bouncie gate >50m (within 75m merge radius), stale track gate refs are cleared
    const [otherProp] = await trx('customer_properties').insert({
      id: randomUUID(), customer_id: customerId, label: 'Other', occupancy_type: 'owner_occupied', is_primary: false,
      address_line1: '305 Synthetic Way', city: 'Bradenton', zip: '34211', active: true, address_key: randomUUID(),
      latitude: 27.457, longitude: -82.417, neighborhood_id: nb.id, neighborhood_source: 'office',
    }).returning('id');
    await trx('community_gates').where({ id: gate.id }).update({ source: 'bouncie', status: 'observed', lat: 27.4516, lng: -82.411 });
    await trx('property_gate_tracks').insert({
      property_id: otherProp.id, address_key: randomUUID(), entry_gate_id: gate.id, exit_gate_id: gate.id,
      inside_track: JSON.stringify([[27.4516, -82.411], [27.457, -82.417]]), track_source: 'office',
    });
    await mineCommunityGates(trx, { dryRun: false, lookbackDays: 30, neighborhoodId: nb.id });
    const clearedTrack = await trx('property_gate_tracks').where({ property_id: otherProp.id }).first('*');
    expect(clearedTrack.entry_gate_id).toBeNull();
    expect(clearedTrack.exit_gate_id).toBeNull();
  });

  // GATE_ENTRANCE_AUTO_SCAN (owner 2026-12-31): one home, one van, one trip a day.
  const HOME = { lat: 27.456, lng: -82.416 };
  const GATE_B = [{ lat: 27.448, lon: -82.408, speed: 35, t: 160 }, { lat: 27.450, lon: -82.410, speed: 15, t: 190 }];
  const drive = (stopSec, lead = []) => [
    ...lead, ...GATE_B,
    { lat: 27.451, lon: -82.411, speed: 0, t: 220 }, { lat: 27.451, lon: -82.411, speed: 0, t: 220 + stopSec },
    { lat: 27.453, lon: -82.413, speed: 20, t: 320 }, { lat: HOME.lat, lon: HOME.lng, speed: 0, t: 400 },
  ];
  // Turned back at the south gate, then in through a second one north of the home.
  const TURNED_BACK_THEN_NORTH = [
    { lat: 27.449, lon: -82.409, speed: 25, t: 0 }, { lat: 27.450, lon: -82.410, speed: 15, t: 30 },
    { lat: 27.451, lon: -82.411, speed: 0, t: 60 }, { lat: 27.451, lon: -82.411, speed: 0, t: 80 },
    { lat: 27.450, lon: -82.410, speed: 10, t: 100 },
    { lat: 27.462, lon: -82.422, speed: 15, t: 190 },
    { lat: 27.461, lon: -82.421, speed: 0, t: 220 }, { lat: 27.461, lon: -82.421, speed: 0, t: 255 },
    { lat: 27.459, lon: -82.419, speed: 20, t: 320 }, { lat: HOME.lat, lon: HOME.lng, speed: 0, t: 400 },
  ];
  // Up a private road to a gate at 27.446, a 20 s stop, and back out the way it came.
  const TURN_BACK = [
    { lat: 27.443, lon: -82.400, speed: 25, t: 0 }, { lat: 27.445, lon: -82.400, speed: 15, t: 30 },
    { lat: 27.446, lon: -82.400, speed: 0, t: 60 }, { lat: 27.446, lon: -82.400, speed: 0, t: 80 },
    { lat: 27.445, lon: -82.400, speed: 10, t: 100 },
  ];
  const seedHome = async (name, { gated = true } = {}) => {
    const [tech] = await trx('technicians').insert({ name: 'Sample Scan Tech', role: 'technician', employment_status: 'active', auth_token_version: 1 }).returning('id');
    const [nb] = await trx('neighborhoods').insert({
      name, county: 'Manatee', match_key: `manatee|${name.toLowerCase()} ${randomUUID()}`, source: 'office', active: true, subdivision_names: JSON.stringify([]),
    }).returning('id');
    const customerId = randomUUID(); const propertyId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Sample', last_name: 'Owner', phone: '+12025550178',
      email: `${customerId}@example.invalid`, address_line1: '310 Synthetic Way', city: 'Bradenton', zip: '34211',
    });
    await trx('customer_properties').insert({
      id: propertyId, customer_id: customerId, label: 'Primary', occupancy_type: 'owner_occupied', is_primary: true,
      address_line1: '310 Synthetic Way', city: 'Bradenton', zip: '34211', active: true, address_key: randomUUID(),
      latitude: HOME.lat, longitude: HOME.lng, neighborhood_id: nb.id, neighborhood_source: 'office',
    });
    if (gated) await trx('neighborhood_access').insert({ neighborhood_id: nb.id, access_type: 'keypad', code: '0000', source: 'office' });
    return { nb: nb.id, techId: tech.id, customerId, propertyId };
  };
  const seedTrip = async (home, hoursAgo, points) => {
    const visitId = randomUUID(); const baseMs = Date.now() - hoursAgo * 3600000;
    const at = (sec) => new Date(baseMs + sec * 1000).toISOString();
    await trx('scheduled_services').insert({
      id: visitId, customer_id: home.customerId, property_id: home.propertyId, technician_id: home.techId,
      service_type: 'Quarterly Pest Control', scheduled_date: TODAY, window_start: '09:00:00', status: 'completed',
      service_address_line1: '310 Synthetic Way', service_address_city: 'Bradenton', service_address_zip: '34211',
    });
    await trx('visit_gps_legs').insert({
      scheduled_service_id: visitId, leg_group_key: `grp-${visitId}`, technician_id: home.techId, vehicle_imei: `I-${visitId.slice(0, 12)}`,
      service_date: TODAY, status: 'matched', gps_arrived_at: at(400), gps_departed_at: at(1800), algorithm_version: 1,
    });
    await trx('bouncie_webhook_log').insert({
      event_type: 'trip-data', vehicle_imei: `I-${visitId.slice(0, 12)}`, received_at: at(400),
      payload: JSON.stringify({ transactionId: `trip-${visitId}`, imei: `I-${visitId.slice(0, 12)}`, data: points.map(({ t, ...p }) => ({ ...p, timestamp: at(t) })) }),
    });
    // The drive away, saved when its data arrives.
    return (out) => trx('bouncie_webhook_log').insert({
      event_type: 'trip-data', vehicle_imei: `I-${visitId.slice(0, 12)}`, received_at: at(2100),
      payload: JSON.stringify({ transactionId: `out-${visitId}`, imei: `I-${visitId.slice(0, 12)}`, data: out.map(({ t, ...p }) => ({ ...p, timestamp: at(t) })) }),
    });
  };
  const scan = (nb) => mineCommunityGates(trx, { dryRun: false, lookbackDays: 30, neighborhoodId: nb });
  const gatesOf = (nb) => trx('community_gates').where({ neighborhood_id: nb }).orderBy('lat', 'desc');

  describe('with GATE_ENTRANCE_AUTO_SCAN on', () => {
    beforeEach(() => { process.env.GATE_ENTRANCE_AUTO_SCAN = 'true'; });
    afterEach(() => { delete process.env.GATE_ENTRANCE_AUTO_SCAN; });

    test('a turn-back and then one clean entry: the entered gate goes live and the other is saved as a resident gate', async () => {
      const home = await seedHome('Synthetic Transmitter Oaks');
      await seedTrip(home, 3, drive(35, TURN_BACK));
      const out = await scan(home.nb);
      expect(out).toMatchObject({ gatesInserted: 1, gatesVerified: 1, gatesBlocked: 1 });
      const [entered, resident] = await gatesOf(home.nb);
      expect(entered).toMatchObject({ status: 'verified', access_kind: 'guardhouse', entry_ok: true, source: 'bouncie', verified_by: null });
      expect(entered.verified_at).toBeTruthy();
      expect(resident).toMatchObject({ status: 'restricted', access_kind: 'resident_only', entry_ok: false, exit_ok: false, source: 'bouncie', label: 'Resident gate' });
      expect(Number(resident.lat)).toBeCloseTo(27.446, 3);
      const notes = await trx('gate_observations').where({ neighborhood_id: home.nb }).orderBy('outcome').select('community_gate_id', 'outcome', 'note');
      expect(notes).toEqual([
        { community_gate_id: entered.id, outcome: 'crossed', note: 'Scan: live after a clean entry' },
        { community_gate_id: resident.id, outcome: 'resident_only', note: 'Scan: the van turned back here' },
      ]);
      // The next night changes nothing and writes no second note.
      expect(await scan(home.nb)).toMatchObject({ gatesInserted: 0, gatesVerified: 0, gatesBlocked: 0 });
      expect(await trx('gate_observations').where({ neighborhood_id: home.nb })).toHaveLength(2);
    });

    test('a short stop where nothing says the neighborhood is gated stays a suggestion until a code is on file', async () => {
      const home = await seedHome('Synthetic Open Meadows', { gated: false });
      await seedTrip(home, 3, drive(12));
      expect(await scan(home.nb)).toMatchObject({ gatesInserted: 1, gatesVerified: 0 });
      expect((await gatesOf(home.nb))[0]).toMatchObject({ status: 'observed', access_kind: 'unknown' });
      // A customer's unreviewed note is not proof of a gate.
      await trx('neighborhood_access').insert({ neighborhood_id: home.nb, access_type: 'instructions', status: 'needs_confirm', instructions: 'synthetic note', source: 'customer_sms' });
      expect(await scan(home.nb)).toMatchObject({ gatesVerified: 0 });
      await trx('neighborhood_access').insert({ neighborhood_id: home.nb, access_type: 'keypad', code: '0000', source: 'office' });
      expect(await scan(home.nb)).toMatchObject({ gatesInserted: 0, gatesVerified: 1 });
      expect((await gatesOf(home.nb))[0].status).toBe('verified');
    });

    test('a long stop is no proof of a gate: entrances wait until a person confirms one, then the rest go live', async () => {
      const home = await seedHome('Synthetic Traffic Light', { gated: false });
      await seedTrip(home, 30, drive(35, TURN_BACK));
      expect(await scan(home.nb)).toMatchObject({ gatesInserted: 1, gatesVerified: 0, gatesBlocked: 0 });
      const [stop] = await gatesOf(home.nb);
      expect(stop).toMatchObject({ status: 'observed', access_kind: 'guardhouse' });
      // The saved stop is still no proof the next night.
      expect(await scan(home.nb)).toMatchObject({ gatesVerified: 0, gatesBlocked: 0 });
      await trx('community_gates').where({ id: stop.id }).update({ status: 'verified', verified_at: trx.fn.now(), verified_by: randomUUID() });
      await seedTrip(home, 3, TURNED_BACK_THEN_NORTH);
      expect(await scan(home.nb)).toMatchObject({ gatesInserted: 1, gatesVerified: 1 });
      expect((await gatesOf(home.nb))[0].status).toBe('verified');
    });

    test('an entrance the scan put live learns later that vans also leave through it', async () => {
      const home = await seedHome('Synthetic Late Exit');
      const driveAway = await seedTrip(home, 3, drive(35));
      expect(await scan(home.nb)).toMatchObject({ gatesVerified: 1 });
      expect((await gatesOf(home.nb))[0]).toMatchObject({ status: 'verified', exit_ok: false });
      await driveAway([
        { lat: HOME.lat, lon: HOME.lng, speed: 0, t: 1800 }, { lat: 27.453, lon: -82.413, speed: 20, t: 1880 },
        { lat: 27.451, lon: -82.411, speed: 0, t: 1950 }, { lat: 27.451, lon: -82.411, speed: 0, t: 1970 }, { lat: 27.450, lon: -82.410, speed: 15, t: 1990 },
        { lat: 27.448, lon: -82.408, speed: 35, t: 2020 }, { lat: 27.440, lon: -82.400, speed: 40, t: 2100 },
      ]);
      await scan(home.nb);
      expect((await gatesOf(home.nb))[0]).toMatchObject({ status: 'verified', exit_ok: true });
    });

    test('an entrance the scan put live is paused for the office when a later trip is turned back there', async () => {
      const home = await seedHome('Synthetic Later Turn Back');
      await seedTrip(home, 30, drive(35));
      expect(await scan(home.nb)).toMatchObject({ gatesVerified: 1 });
      await seedTrip(home, 3, TURNED_BACK_THEN_NORTH);
      expect(await scan(home.nb)).toMatchObject({ gatesPaused: 1, gatesBlocked: 0 });
      const [north, contested] = await gatesOf(home.nb);
      expect(north.status).toBe('verified');
      expect(contested).toMatchObject({ status: 'disputed', verified_at: null });
      expect(await scan(home.nb)).toMatchObject({ gatesPaused: 0, gatesVerified: 0 });
    });

    test('a gate a van entered once and was turned back from once waits for the office, and a blocked gate is never put live', async () => {
      const home = await seedHome('Synthetic Two Gates');
      await seedTrip(home, 30, drive(35));
      // Another day: turned back at that same gate, then in through a second one north of the home.
      await seedTrip(home, 3, TURNED_BACK_THEN_NORTH);
      expect(await scan(home.nb)).toMatchObject({ gatesInserted: 2, gatesVerified: 1, gatesBlocked: 0 });
      const [north, contested] = await gatesOf(home.nb);
      expect(north.status).toBe('verified');
      expect(contested).toMatchObject({ status: 'observed', access_kind: 'guardhouse' });
      // A technician's tap blocked the north gate: later scans leave it blocked.
      await trx('community_gates').where({ id: north.id }).update({ access_kind: 'resident_only', status: 'restricted', entry_ok: false, exit_ok: false, source: 'tech', verified_at: null });
      expect(await scan(home.nb)).toMatchObject({ gatesVerified: 0, gatesBlocked: 0 });
      expect((await trx('community_gates').where({ id: north.id }).first('status')).status).toBe('restricted');
    });
  });

  test('a dry run says what the scan would do and saves nothing', async () => {
    process.env.GATE_ENTRANCE_AUTO_SCAN = 'dry';
    try {
      const home = await seedHome('Synthetic Dry Run');
      await seedTrip(home, 3, drive(35, TURN_BACK));
      const said = [];
      const out = await runNightlyGateScan(trx, { info: (line) => said.push(line), error: (line) => said.push(line) });
      expect(out.would).toEqual(expect.arrayContaining([{ name: 'Synthetic Dry Run', live: 1, resident: 1, paused: 0, proof: 'code or entry on file' }]));
      expect(said[0]).toMatch(/dry run, nothing saved: .*Synthetic Dry Run 1 live 1 resident 0 paused \(code or entry on file\)/);
      expect(await gatesOf(home.nb)).toHaveLength(0);
      expect(await trx('gate_observations').where({ neighborhood_id: home.nb })).toHaveLength(0);
    } finally { delete process.env.GATE_ENTRANCE_AUTO_SCAN; }
  });

  test('with the switch off the same trip only suggests: nothing goes live and no resident gate is saved', async () => {
    const home = await seedHome('Synthetic Switch Off');
    await seedTrip(home, 3, drive(35, TURN_BACK));
    expect(await scan(home.nb)).toMatchObject({ gatesInserted: 1, gatesVerified: 0, gatesBlocked: 0 });
    const gates = await gatesOf(home.nb);
    expect(gates).toHaveLength(1);
    expect(gates[0].status).toBe('observed');
    expect(await trx('gate_observations').where({ neighborhood_id: home.nb })).toHaveLength(0);
  });
});
