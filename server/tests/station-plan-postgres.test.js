// An install visit's planned stations on the technician's sheet and through the completion's own station steps, against real
// PostgreSQL (each test rolls back). Sends, charges and calls nothing.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

jest.mock('../services/photos', () => ({ CUSTOMER_DWELL_TTL_SECONDS: 60, getViewUrl: async (key) => `https://files.test/${key}` }));

const { randomUUID } = require('crypto');
const { etDateString } = require('../utils/datetime-et');
const StationPlan = require('../services/station-plan');
const Facts = require('../services/visit-station-facts');
const { photosByProgram } = require('../services/station-map-photo');
const { buildStationMapCurrentContext, buildStationMapReportContext } = require('../services/termite-stations');

const ref = { lat: 27.44, lng: -82.46, zoom: 20, width: 640, height: 340, photo: 'manatee_2026_rgb/27.44000,-82.46000' };
const spot = (cx, over = {}) => ({ type: 'circle', cx, cy: 0.5, r: 0.035, ref: { ...ref, ...over } });
const image = { center: { lat: 27.44, lng: -82.46 }, zoom: 20, width: 640, height: 340 };
const profile = { findingsType: 'rodent_bait_station', companions: [] };

postgres('the planned stations of an install visit (live Postgres)', () => {
  let database;
  let trx;
  let customerId;
  let visitId;
  beforeAll(() => { database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(async () => { if (database) await database.destroy(); });
  beforeEach(async () => {
    process.env.GATE_STATION_AI_PLACEMENT = 'true';
    trx = await database.transaction();
    const service = await trx('services').where({ service_key: 'rodent_bait_quarterly' }).first('id', 'name');
    [{ id: customerId }] = await trx('customers').insert({ first_name: 'Sample', last_name: 'Customer', phone: '+19415550100', latitude: 27.44, longitude: -82.46 }).returning('id');
    [{ id: visitId }] = await trx('scheduled_services').insert({ customer_id: customerId, scheduled_date: etDateString(new Date()), status: 'on_site', service_id: service.id, service_type: service.name }).returning('id');
    await trx('station_placement_plans').insert({ scheduled_service_id: visitId, program: 'rodent', status: 'planned', home: '27.44000,-82.46000', spots: JSON.stringify([spot(0.3), spot(0.6)]) });
  });
  afterEach(async () => { delete process.env.GATE_STATION_AI_PLACEMENT; await trx.rollback(); });

  const payload = (over = {}) => ({ available: true, stationsLoaded: true, stations: [], nextStationNumberByProgram: { termite: 1, rodent: 1, trapping: 1 }, image, ...over });
  const mapped = (over) => StationPlan.planForMap(trx, { visitId, payload: payload(over) });
  const record = async () => (await trx('service_records').insert({ customer_id: customerId, scheduled_service_id: visitId, service_date: etDateString(new Date()), service_type: 'Rodent Bait Stations' }).returning('id'))[0].id;
  const stations = () => trx('termite_stations').where({ customer_id: customerId }).orderBy('station_number');
  const plan = () => trx('station_placement_plans').where({ scheduled_service_id: visitId }).first();
  const entries = (...xs) => xs.map((cx) => ({ shape: spot(cx), status: 'ok' }));
  // The two station steps of a completion, in its order.
  const finish = async (sent, { visitOutcome = 'completed', seen = [] } = {}) => {
    const body = { customerId, visitId, visitOutcome, profile, stationRosterSeen: seen, termiteStations: sent };
    await Facts.assertStationRosterUnderLock(trx, body);
    return Facts.writeSheetStationChecksInCompletion(trx, { ...body, serviceRecordId: await record() });
  };

  test('the map shows the plan on its county photo, and nothing is on record', async () => {
    const map = await mapped();
    expect(map.stationPlan).toMatchObject({ program: 'rodent', shapes: [{ cx: 0.3 }, { cx: 0.6 }] });
    expect(map.stationPhoto).toMatchObject({
      photo: ref.photo, url: 'https://files.test/station-maps/manatee_2026_rgb/27.44000,-82.46000.jpg', center: { lat: 27.44, lng: -82.46 }, attributionText: 'Photo © Manatee County 2026 (3-inch)',
    });
    expect(await stations()).toEqual([]);
  });

  test('no plan is shown when the switch is off, the home ever had a station, or the visit moved to another home', async () => {
    expect((await mapped({ nextStationNumberByProgram: { termite: 1, rodent: 4, trapping: 1 } })).stationPlan).toBeNull();
    expect((await mapped({ image: { ...image, center: { lat: 27.4402, lng: -82.46 } } })).stationPlan).toBeNull();
    delete process.env.GATE_STATION_AI_PLACEMENT;
    expect((await mapped()).stationPlan).toBeNull();
  });

  test('a later visit shows the saved stations on the photo they were placed on', async () => {
    const [near, far] = [spot(0.3, { lat: 27.44001, photo: undefined }), spot(0.6)];
    const map = await mapped({ stations: [{ id: 'a', program: 'rodent', geometryImage: near }, { id: 'b', program: 'rodent', geometryImage: far }, { id: 'c', program: 'termite', geometryImage: spot(0.5) }] });
    expect(map.stationPlan).toBeNull();
    expect(map.stationPhoto.photo).toBe(ref.photo);
    expect(Object.keys(map.stationPhoto.pins)).toEqual(['a', 'b']);
    expect(map.stationPhoto.pins.b.cx).toBe(0.6);
    expect(Object.keys((await StationPlan.withStationPhotos(payload({ stations: map.stations }))).stationPhotos)).toEqual(['rodent', 'termite']);
    expect(map.stationPhoto.pins.a.cy).toBeLessThan(0.5);
  });

  test('saved pins stay on their photo after a small correction of the address, though Google\'s map lost them', async () => {
    const pins = [spot(0.3, {}), { ...spot(0.6), cy: 0.95 }];
    await trx('termite_stations').insert(pins.map((shape, i) => ({ customer_id: customerId, program: 'rodent', station_number: i + 1, geometry_image: JSON.stringify(shape) })));
    const moved = { ...image, center: { lat: 27.44015, lng: -82.46 } };
    const slice = await require('../services/termite-stations').loadStationsForPropertyMap(trx, customerId, moved);
    expect(slice.stations.some((station) => station.staleMark)).toBe(true);
    const map = await mapped({ stations: slice.stations, nextStationNumberByProgram: slice.nextStationNumberByProgram, image: moved });
    expect(map.stations.map((station) => [map.stationPhoto.pins[station.id].cx, map.stationPhoto.pins[station.id].cy, station.staleMark])).toEqual([[0.3, 0.5, false], [0.6, 0.95, false]]);
    expect(map.stations.some((station) => 'savedImage' in station)).toBe(false);
    // Another home, or a photo that can't be loaded: neither the photo nor its pins.
    const away = { ...image, center: { lat: 27.4405, lng: -82.46 } };
    const other = await require('../services/termite-stations').loadStationsForPropertyMap(trx, customerId, away);
    expect((await mapped({ stations: other.stations, nextStationNumberByProgram: other.nextStationNumberByProgram, image: away }))).toMatchObject({ stationPhoto: null, stations: [{ geometryImage: null, staleMark: true }, { geometryImage: null, staleMark: true }] });
  });

  test('the technician\'s arrangement replaces the plan and keeps its photo', async () => {
    const seen = [spot(0.3), spot(0.6)];
    expect(await StationPlan.savePlan(trx, { visitId, entries: entries(...Array.from({ length: 81 }, (_, i) => 0.1 + i / 200)), seen })).toBe(false);
    expect(await StationPlan.savePlan(trx, { visitId, entries: entries(0.2, 0.4, 0.8), seen })).toBe(true);
    // A second device still showing the first arrangement does not overwrite it.
    expect(await StationPlan.savePlan(trx, { visitId, entries: entries(0.1), seen })).toBe(false);
    expect((await plan()).spots.map((s) => [s.cx, s.ref.photo])).toEqual([[0.2, ref.photo], [0.4, ref.photo], [0.8, ref.photo]]);
    // A pin off the plan's photo is refused: the plan could not be shown again.
    for (const photo of [undefined, 'manatee_2026_rgb/27.50000,-82.46000']) {
      expect(await StationPlan.savePlan(trx, { visitId, entries: [{ shape: spot(0.2) }, { shape: spot(0.5, { photo }) }], seen: [spot(0.2), spot(0.4), spot(0.8)] })).toBe(false);
    }
    expect((await plan()).spots).toHaveLength(3);
    expect(await stations()).toEqual([]);
    await trx('station_placement_plans').update({ status: 'recorded' });
    expect(await StationPlan.savePlan(trx, { visitId, entries: entries(0.2), seen: [spot(0.2), spot(0.4), spot(0.8)] })).toBe(false);
  });

  test('a completed visit records every planned station once, each with its check', async () => {
    await finish(entries(0.3, 0.6));
    expect((await stations()).map((s) => [s.station_number, s.program, s.is_active, s.geometry_image.cx])).toEqual([[1, 'rodent', true, 0.3], [2, 'rodent', true, 0.6]]);
    expect(await trx('termite_station_checks').whereIn('station_id', (await stations()).map((s) => s.id))).toHaveLength(2);
    expect((await plan()).status).toBe('recorded');
    // The sync after the commit leaves them alone; it still writes the full form's own.
    expect(StationPlan.syncsAfterCommit({ visitOutcome: 'completed', entries: entries(0.3, 0.6), stationRosterSeen: [] })).toBe(false);
    expect(StationPlan.syncsAfterCommit({ visitOutcome: 'completed', entries: entries(0.3, 0.6) })).toBe(true);
    await expect(finish(entries(0.3, 0.6))).rejects.toMatchObject({ code: 'station_roster_changed' });
  });

  test('nothing is recorded for another outcome, a changed plan, a home that has stations, or a visit with no plan', async () => {
    await expect(finish(entries(0.3, 0.6), { visitOutcome: 'inspection_only' })).rejects.toMatchObject({ code: 'station_checks_incomplete' });
    await expect(finish(entries(0.3, 0.6), { visitOutcome: 'customer_declined' })).rejects.toMatchObject({ code: 'station_checks_incomplete' });
    // A new station has no condition but in place.
    await expect(finish([{ shape: spot(0.3), status: 'ok' }, { shape: spot(0.6), status: 'inaccessible' }])).rejects.toMatchObject({ code: 'station_checks_incomplete' });
    await expect(finish(entries(0.3))).rejects.toMatchObject({ code: 'station_roster_changed' });
    // The same number of pins, but one was moved on another device after this sheet loaded.
    await expect(finish(entries(0.3, 0.7))).rejects.toMatchObject({ code: 'station_roster_changed' });
    await expect(finish(entries(0.3, 0.6), { seen: [randomUUID()] })).rejects.toMatchObject({ code: 'station_checks_incomplete' });
    expect(await stations()).toEqual([]);
    await trx('termite_stations').insert({ customer_id: customerId, program: 'rodent', station_number: 1, geometry_image: JSON.stringify(spot(0.1)) });
    await expect(finish(entries(0.3, 0.6))).rejects.toMatchObject({ code: 'station_roster_changed' });
    await trx('termite_stations').del();
    await trx('station_placement_plans').del();
    await expect(finish(entries(0.3, 0.6))).rejects.toMatchObject({ code: 'station_roster_changed' });
    expect(await stations()).toEqual([]);
  });

  test('a closed visit shows no plan and takes no more edits', async () => {
    for (const status of ['completed', 'cancelled', 'no_show']) {
      await trx('scheduled_services').where({ id: visitId }).update({ status });
      expect((await mapped()).stationPlan).toBeNull();
      expect(await StationPlan.savePlan(trx, { visitId, entries: entries(0.2), seen: [spot(0.3), spot(0.6)] })).toBe(false);
    }
    expect((await plan()).spots).toHaveLength(2);
  });

  test('a placement photo is never used for the house next door', () => {
    const { photoHere } = require('../services/station-map-photo');
    const photo = { center: { lat: 27.44, lng: -82.46 } };
    const at = (metres) => photoHere(photo, { center: { lat: 27.44 + metres / 111320, lng: -82.46 } });
    expect([at(0), at(16), at(19), at(30)]).toEqual([photo, photo, null, null]);
  });

  test('a plan is refused once the switch is off, or the visit is at another home', async () => {
    process.env.GATE_STATION_AI_PLACEMENT = 'false';
    await expect(finish(entries(0.3, 0.6))).rejects.toMatchObject({ code: 'station_roster_changed' });
    expect(await StationPlan.savePlan(trx, { visitId, entries: entries(0.2), seen: [spot(0.3), spot(0.6)] })).toBe(false);
    process.env.GATE_STATION_AI_PLACEMENT = 'true';
    await trx('scheduled_services').where({ id: visitId }).update({ lat: 27.5, lng: -82.46 });
    await expect(finish(entries(0.3, 0.6))).rejects.toMatchObject({ code: 'station_roster_changed' });
    expect(await stations()).toEqual([]);
  });

  test('a plan is refused when the home had a station since the sheet loaded, even a retired one', async () => {
    await trx('termite_stations').insert({ customer_id: customerId, program: 'rodent', station_number: 1, geometry_image: JSON.stringify(spot(0.4)), is_active: false });
    await expect(finish(entries(0.3, 0.6))).rejects.toMatchObject({ code: 'station_roster_changed' });
    expect(await stations()).toHaveLength(1);
  });

  test('a plan is refused once the visit is changed to a service that never installs', async () => {
    const monitoring = await trx('services').where({ service_key: 'termite_monitoring' }).first('id', 'name');
    await trx('scheduled_services').where({ id: visitId }).update({ service_id: monitoring.id, service_type: monitoring.name });
    await trx('station_placement_plans').where({ scheduled_service_id: visitId }).update({ program: 'termite' });
    expect(await StationPlan.planCovers(trx, { visitId, program: 'termite', entries: entries(0.3, 0.6) })).toBe(false);
    expect((await mapped()).stationPlan).toBeNull();
  });

  test('the frozen report says installed, never inspected or checked, and only for the install', () => {
    const { buildTypedReportSnapshot } = require('../services/service-report/activity-indicators');
    const sent = { visitOutcome: 'completed', entries: entries(0.3, 0.6), stationRosterSeen: [] };
    for (const [projectType, values, kind] of [
      ['rodent_bait_station', { stations_checked: '2', bait_consumption: 'None' }, 'exterior rodent'],
      ['termite_bait_station', { stations_checked: '2', stations_with_activity: '0', termite_activity: 'None observed', bait_consumption: 'None — bait intact' }, 'termite'],
    ]) {
      const facts = { projectType, values, activity: null };
      const copy = StationPlan.reportSnapshot(facts, sent);
      const words = JSON.stringify([copy.todaysResult, copy.findings.map((item) => item.customerLabel)]);
      expect(copy.todaysResult.headline).toMatch(/bait stations are in place\.$/);
      expect(copy.todaysResult.body).toMatch(new RegExp(`^We installed 2 ${kind} bait stations`));
      expect(words).toContain('Stations installed');
      expect(JSON.stringify([copy.todaysResult, copy.findings.map((item) => [item.customerLabel, item.customerValueLabel])])).not.toMatch(/inspect|checked|observed|consumption|activity/i);
      expect(copy.installed).toBe(true);
      // The number is the plan's, whatever the form said.
      expect(StationPlan.reportSnapshot({ ...facts, values: { ...values, stations_checked: '8' } }, sent).todaysResult.body).toMatch(/^We installed 2/);
      // The report the technician read is the customer's, unless it says something the record denies: then none of it is.
      const result = (technicianReportBody, over = {}, activity = null) => StationPlan.reportSnapshot({ ...facts, activity, technicianReportBody }, { ...sent, ...over }).todaysResult;
      const own = 'WHAT WE DID AND WHY\nWe installed 2 bait stations around the home.';
      expect(result(own)).toMatchObject({ body: own, bodySource: 'technician_report', headline: copy.todaysResult.headline });
      expect(result('We installed two bait stations. The stations will be checked every quarter.').bodySource).toBe('technician_report');
      expect(result('We inspected the outside walls in 2026. We installed 2 bait stations.').bodySource).toBe('technician_report');
      for (const wrong of ['We found heavy activity at the stations.', 'We checked 2 bait stations and all is well.', 'All stations were inspected.', 'We installed 8 bait stations.', 'We installed eight new rodent bait stations.',
        'We installed bait stations around the house, 8 in total.', 'Bait stations installed: 8.', 'We installed 2 bait stations. We checked them all.', 'We installed 2 bait stations. All were checked.', 'We installed 2 bait stations. No activity was found in the stations.', 'No bait stations were installed.', 'We were unable to install the bait stations today.', 'We will install the bait stations next week.', 'We couldn’t get the bait stations installed.', 'Thank you for having us today.', 'We serviced 2 exterior rodent bait stations.',
        'We installed 2 bait stations. All bait was intact, with no consumption.']) {
        expect(result(wrong)).toEqual(copy.todaysResult);
      }
      // Termites seen in the mulch are said as recorded, not as feeding at a station put in today.
      const seenLive = StationPlan.reportSnapshot({ ...facts, projectType: 'termite_bait_station', values: { stations_checked: '2', termite_activity: 'Active termites present' } }, sent);
      expect(seenLive.findings.find((item) => item.fieldKey === 'termite_activity').customerValueLabel).toBe('Active termites present');
      // One written for a pest visit finished with it stays on that visit's report.
      expect(result(own, { body: { finishedWith: 'pest' } })).toEqual(copy.todaysResult);
      // Any other visit's is built as always.
      for (const other of [{ ...sent, stationRosterSeen: ['a'] }, { visitOutcome: 'completed' }]) {
        expect(StationPlan.reportSnapshot({ ...facts, technicianReportBody: own }, other)).toEqual(buildTypedReportSnapshot({ ...facts, technicianReportBody: own }));
      }
      // The form's default zero is no reading; a real finding is.
      expect([StationPlan.scoreToKeep(0, sent), StationPlan.scoreToKeep(4, sent), StationPlan.scoreToKeep(0, { ...sent, stationRosterSeen: ['a'] })]).toEqual([null, 4, 0]);
    }
  });

  test('the report writer is told the stations were installed, never that they were checked', async () => {
    const lines = () => Facts.stationChecksWriterLinesForVisit(trx, { scheduledServiceId: visitId, structuredFindings: { type: 'rodent_bait_station' }, stationChecks: [] });
    expect((await lines()).completed).toMatch(/2 rodent bait stations installed on this visit/);
    expect((await lines()).observed).toBe('');
    // Nor does the form's own record say so: its count and defaults are left out, a real finding is not.
    const values = { stations_checked: '2', total_stations: '2', bait_consumption: 'None', termite_activity: 'Active termites present' };
    expect(Facts.writerValues(await lines(), values)).toEqual({ total_stations: '2', termite_activity: 'Active termites present' });
    expect(Facts.writerValues(await lines(), null)).toBeNull();
    expect([Facts.writerScore(await lines(), 0), Facts.writerScore(await lines(), 4), Facts.writerScore({}, 0)]).toEqual([null, 4, 0]);
    await trx('station_placement_plans').del();
    expect((await lines()).completed).toBe('');
    expect(Facts.writerValues(await lines(), values)).toBe(values);
  });
});

test('a customer map shows our photo only when the stations were placed on it', async () => {
  const satelliteMap = { available: true, live: { url: 'live.png' }, attributionText: 'Google' };
  const context = async (shape) => {
    const stationRows = [{ id: 1, program: 'rodent', station_number: 1, is_active: true, geometry_image: shape }];
    return buildStationMapCurrentContext({ stationRows, satelliteMap, imageContext: image, photos: await photosByProgram(stationRows), program: 'rodent' });
  };
  expect(await context(spot(0.4))).toMatchObject({ available: true, image: { url: 'https://files.test/station-maps/manatee_2026_rgb/27.44000,-82.46000.jpg' }, attributionText: 'Photo © Manatee County 2026 (3-inch)' });
  for (const photo of [undefined, '../other/27.44000,-82.46000']) {
    expect(await context(spot(0.4, { photo }))).toMatchObject({ image: { url: 'live.png' }, attributionText: 'Google' });
  }
});

test('after an address change the old home\'s photo and pins are not shown as the new one\'s', async () => {
  const stationRows = [{ id: 1, program: 'rodent', station_number: 1, is_active: true, geometry_image: spot(0.4) }];
  const photos = await photosByProgram(stationRows);
  const context = (lat, over = photos) => buildStationMapCurrentContext({
    stationRows, satelliteMap: { available: true, live: { url: 'live.png' } }, imageContext: { ...image, center: { lat, lng: -82.46 } }, photos: over, program: 'rodent',
  });
  expect(context(27.44).available).toBe(true);
  // Across town, next door, and here with a photo that would not load: no pin is moved to Google's picture.
  expect([context(27.5), context(27.4402), context(27.44, { rodent: null })].map((map) => map.available)).toEqual([false, false, false]);
});

test('the report of the visit that installed the stations says installed', () => {
  const day = etDateString(new Date());
  const build = (installed) => buildStationMapReportContext({
    stationRows: [{ id: 1, program: 'rodent', station_number: 1, is_active: true, created_at: `${day}T15:00:00Z`, geometry_image: spot(0.4, { photo: undefined }) }],
    checkRows: [{ station_id: 1, status: 'ok' }], satelliteMap: { available: true, live: { url: 'live.png' } }, imageContext: image,
    typedTypes: ['rodent_bait_station'], serviceDate: day, installed,
  });
  expect(build(true)).toMatchObject({ available: true, summary: { total: 1, installed: true } });
  expect(build(false).summary).not.toHaveProperty('installed');
});
