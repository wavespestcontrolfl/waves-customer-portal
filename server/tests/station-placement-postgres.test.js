// Bait stations planned by AI before an install visit, against real PostgreSQL (each test rolls back). The county photo,
// the building file, the model and the office alert are faked: no network, no paid call, nothing sent.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
let mockConnection;
jest.setTimeout(30000);
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockAlerts = [];
let mockAlertsDown = false;
jest.mock('../services/admin-alert-compose', () => {
  const actual = jest.requireActual('../services/admin-alert-compose');
  return { ...actual, raiseAdminAlert: async (category, spec, opts) => {
    if (mockAlertsDown) return null;
    mockAlerts.push({ ...actual.composeAdminAlert(spec), opts });
    return { id: 'alert' };
  } };
});
const mockSaved = jest.fn(async () => {});
jest.mock('../services/station-map-photo', () => ({ ...jest.requireActual('../services/station-map-photo'), saveStationPhoto: (...a) => mockSaved(...a) }));
const mockLedger = jest.fn(async (_provider, _model, fn) => fn());
jest.mock('../services/llm-dispatch-metrics', () => ({ ...jest.requireActual('../services/llm-dispatch-metrics'), ledgerCall: (...a) => mockLedger(...a) }));
let mockPrice;
jest.mock('../services/llm-cost', () => {
  const actual = jest.requireActual('../services/llm-cost');
  const model = require('../config/models').GEMINI_STATION_PLACEMENT;
  return { ...actual, loadPrices: async () => ({ map: new Map(mockPrice ? [[actual.normalizeModelId(model), mockPrice]] : []) }) };
});

const sharp = require('sharp');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const StationPlan = require('../services/station-plan');
const { runStationPlacement } = require('../services/station-placement');

const SHEET_GATES = ['GATE_STATION_FAST_COMPLETE', 'GATE_FAST_COMPLETE_REPORT', 'GATE_TYPED_VOICE_FILL'];
const NOON = parseETDateTime(`${etDateString(new Date())}T12:00`);
const day = (n) => etDateString(addETDays(NOON, n));
const box = (x0, y0, x1, y1) => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
// A 60 by 40 ft home in the middle of the 150 ft photo.
const answer = (over = {}) => ({ home: 'one', hidden_tenths: 1, roof: box(300, 367, 700, 633), areas: [], door: [{ x: 500, y: 633 }], cover: [], ...over });

postgres('bait stations planned before an install visit (live Postgres)', () => {
  let database;
  let trx;
  let photo;
  let services;
  const realFetch = global.fetch;
  const google = {};

  beforeAll(async () => {
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL });
    services = Object.fromEntries((await database('services').whereIn('service_key', ['rodent_bait_quarterly', 'termite_bait', 'termite_monitoring', 'termite_cartridge_replacement', 'termite_active_annual', 'termite_active_bait_quarterly'])).map((s) => [s.service_key, s]));
    const roof = await sharp({ create: { width: 260, height: 173, channels: 3, background: '#c8b8a8' } }).png().toBuffer();
    photo = await sharp({ create: { width: 866, height: 866, channels: 3, background: '#3c6e3c' } }).composite([{ input: roof, gravity: 'centre' }]).jpeg().toBuffer();
  });
  afterAll(async () => { SHEET_GATES.forEach((gate) => { delete process.env[gate]; }); global.fetch = realFetch; if (database) await database.destroy(); });

  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    mockAlerts.length = 0;
    mockAlertsDown = false;
    mockLedger.mockClear();
    mockSaved.mockReset().mockResolvedValue();
    process.env.GEMINI_API_KEY = 'test-key';
    SHEET_GATES.forEach((gate) => { process.env[gate] = 'true'; });
    // Only this suite's own visits may be picked up.
    await trx('scheduled_services').whereIn('status', ['pending', 'confirmed']).update({ status: 'cancelled' });
    const [tech] = await trx('technicians').insert({ name: 'Station Test' }).returning('id');
    await trx('user_feature_flags').insert({ user_id: tech.id, flag_key: 'station-map-v1', enabled: true });
    Object.assign(google, { posts: [], reply: null, postStatus: 200, readStatus: 200, photoStatus: 200 });
    mockPrice = { input: 1.5, output: 7.5, cacheRead: null, cacheWrite: null, reasoning: null, tiers: [] };
    global.fetch = jest.fn(async (url, opts = {}) => {
      const to = String(url);
      const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
      if (to.includes('FeatureServer')) return json({ features: [] });
      if (to.includes('generativelanguage')) {
        if (opts.method === 'POST') { google.posts.push(JSON.parse(opts.body)); return json({ name: `batches/${google.posts.length}` }, google.postStatus); }
        return json(google.reply || { metadata: { state: 'BATCH_STATE_RUNNING' } }, google.readStatus);
      }
      return { ok: google.photoStatus < 400, status: google.photoStatus, arrayBuffer: async () => photo };
    });
  });
  afterEach(async () => { delete process.env.GATE_STATION_AI_PLACEMENT; await trx.rollback(); });

  const home = async (over = {}) => (await trx('customers').insert({ first_name: 'Sample', last_name: 'Customer', phone: '+19415550100', zip: '34203', latitude: 27.44, longitude: -82.46, ...over }).returning('id'))[0].id;
  // Saved one after another, as real visits are: inside one transaction the default created_at is the same for every row.
  const visit = async (customerId, over = {}, key = 'rodent_bait_quarterly') => (await trx('scheduled_services').insert({
    customer_id: customerId, scheduled_date: day(4), status: 'confirmed', service_id: services[key].id, service_type: services[key].name, created_at: trx.raw('clock_timestamp()'), ...over,
  }).returning('id'))[0].id;
  // Homes of their own: visits at one point share its answer.
  const homes = (n) => Array.from({ length: n }, (_, i) => home({ latitude: 27.44 + i / 100 })).reduce(async (all, one) => [...await all, await one], Promise.resolve([]));
  const plans = () => trx('station_placement_plans').orderBy('created_at');
  const answered = (value, usage = { promptTokenCount: 2000, candidatesTokenCount: 1000, totalTokenCount: 3000 }) => {
    google.reply = { done: true, response: { inlinedResponses: { inlinedResponses: [{ response: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(value) }] } }], usageMetadata: usage } }] } } };
  };

  test('one home: asked once, then planned at the real cost with nothing installed', async () => {
    const id = await visit(await home());
    await runStationPlacement(NOON);
    await runStationPlacement(NOON);
    expect(mockSaved.mock.calls).toEqual([['manatee_2026_rgb/27.44000,-82.46000', expect.any(Buffer)]]);
    expect(google.posts).toHaveLength(1);
    expect(await plans()).toMatchObject([{ scheduled_service_id: id, program: 'rodent', status: 'submitted', batch_name: 'batches/1' }]);
    answered(answer());
    await runStationPlacement(NOON);
    const [plan] = await plans();
    expect(plan).toMatchObject({ status: 'planned', reason: null });
    // 2,000 in at $1.50 and 1,000 out at $7.50 a million, halved for the batch API.
    expect(Number(plan.cost_cents)).toBeCloseTo(0.525, 3);
    expect(plan.spots.length).toBeGreaterThanOrEqual(4);
    for (const spot of plan.spots) expect(spot).toMatchObject({ type: 'circle', r: 0.035, ref: { lat: 27.44, lng: -82.46, zoom: 20, width: 640, height: 340, photo: 'manatee_2026_rgb/27.44000,-82.46000' } });
    expect(mockLedger.mock.calls.map((call) => call[3].laneId)).toEqual(['station_placement']);
    expect(await trx('termite_stations').where({ customer_id: (await trx('scheduled_services').where({ id }).first()).customer_id })).toEqual([]);
    expect(mockAlerts).toEqual([]);
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(1);
  });

  test('only a first station visit in the next week is asked about', async () => {
    const mapped = await home();
    await trx('termite_stations').insert({ customer_id: mapped, program: 'rodent', station_number: 1, is_active: false, geometry_image: JSON.stringify({ type: 'circle', cx: 0.5, cy: 0.5, r: 0.035 }) });
    await visit(mapped);
    const served = await home();
    await visit(served, { status: 'completed', scheduled_date: day(-90) });
    await visit(served);
    await visit(await home(), { scheduled_date: day(9) });
    await visit(await home(), { status: 'cancelled' });
    await visit(await home({ deleted_at: new Date() }));
    await runStationPlacement(NOON);
    expect(await plans()).toEqual([]);
    // Two booked visits: the first one is the install. A termite station does not count for rodent.
    const both = await home();
    await trx('termite_stations').insert({ customer_id: both, program: 'termite', station_number: 1, geometry_image: JSON.stringify({ type: 'circle', cx: 0.5, cy: 0.5, r: 0.035 }) });
    await visit(both, { scheduled_date: day(5) });
    const first = await visit(both, { scheduled_date: day(3) });
    await runStationPlacement(NOON);
    expect((await plans()).map((p) => p.scheduled_service_id)).toEqual([first]);
  });

  test('the $1 month is a hard stop: no call past it, the office is told once, and the visit is asked about when there is room again', async () => {
    const spent = (await trx('station_placement_plans').insert({ program: 'rodent', status: 'planned', cost_cents: 98.6 }).returning('id'))[0].id;
    const id = await visit(await home());
    await runStationPlacement(NOON);
    await runStationPlacement(NOON);
    expect(google.posts).toEqual([]);
    expect(await trx('station_placement_plans').where({ scheduled_service_id: id })).toMatchObject([{ status: 'blank', reason: 'month_cap', cost_cents: '0.000' }]);
    expect(mockAlerts).toHaveLength(1);
    await trx('station_placement_plans').where({ id: spent }).update({ cost_cents: 90 });
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(1);
  });

  test('a cost is stored rounded up, never down', async () => {
    await visit(await home());
    await runStationPlacement(NOON);
    answered(answer(), { promptTokenCount: 2239, candidatesTokenCount: 335, thoughtsTokenCount: 849, totalTokenCount: 3423 });
    await runStationPlacement(NOON);
    // 0.611925 cents.
    expect(await plans()).toMatchObject([{ cost_cents: '0.612' }]);
    await trx('station_placement_plans').del();
    await runStationPlacement(NOON);
    answered(answer(), { promptTokenCount: 2239, candidatesTokenCount: 336, thoughtsTokenCount: 849, totalTokenCount: 3424 });
    await runStationPlacement(NOON);
    // 0.6123 cents.
    expect(await plans()).toMatchObject([{ cost_cents: '0.613' }]);
  });

  test('a plan is set aside when an earlier visit or installed stations make it wrong, and its notice closes', async () => {
    const customerId = await home();
    const later = await visit(customerId);
    await runStationPlacement(NOON);
    answered(answer());
    await runStationPlacement(NOON);
    await trx('notifications').insert({ recipient_type: 'admin', category: 'schedule', title: 'x', body: 'x', metadata: JSON.stringify({ dedupeKey: `station-placement:${later}:rodent` }) });
    const earlier = await visit(customerId, { scheduled_date: day(1) });
    await runStationPlacement(NOON);
    const statusOf = async (id) => (await trx('station_placement_plans').where({ scheduled_service_id: id })).map((p) => p.status);
    expect([await statusOf(later), await statusOf(earlier)]).toEqual([['unused'], ['planned']]);
    expect((await trx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`station-placement:${later}:rodent`]).first()).done_at).not.toBeNull();
    await trx('termite_stations').insert({ customer_id: customerId, program: 'rodent', station_number: 1, geometry_image: JSON.stringify({ type: 'circle', cx: 0.5, cy: 0.5, r: 0.035 }) });
    await runStationPlacement(NOON);
    expect(await statusOf(earlier)).toEqual(['unused']);
    expect(google.posts).toHaveLength(1);
  });

  test('a call out counts at the most it can cost (1.95 cents here), so three can never pass the cap', async () => {
    await trx('station_placement_plans').insert({ program: 'rodent', status: 'planned', cost_cents: 96 });
    for (const customerId of await homes(3)) await visit(customerId);
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(2);
  });

  test('a model with no known price is never called', async () => {
    await visit(await home());
    mockPrice = null;
    await runStationPlacement(NOON);
    expect(google.posts).toEqual([]);
    expect(await plans()).toEqual([]);
  });

  test('no key or price: a visit tomorrow is blank and the office told, and it is asked about once there is one', async () => {
    await visit(await home(), { scheduled_date: day(1) });
    delete process.env.GEMINI_API_KEY;
    await runStationPlacement(NOON);
    await runStationPlacement(NOON);
    expect(await plans()).toMatchObject([{ status: 'blank', reason: 'not_ready', cost_cents: '0.000' }]);
    expect(mockAlerts).toHaveLength(1);
    process.env.GEMINI_API_KEY = 'test-key';
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(1);
  });

  test('an answer still out half an hour before the visit is given up, and the office is told', async () => {
    await visit(await home(), { scheduled_date: day(0), window_start: '13:00' });
    await runStationPlacement(NOON);
    await runStationPlacement(new Date(NOON.getTime() + 15 * 60 * 1000));
    expect(mockAlerts).toEqual([]);
    await runStationPlacement(new Date(NOON.getTime() + 31 * 60 * 1000));
    expect(await plans()).toMatchObject([{ status: 'blank', reason: 'no_answer' }]);
    expect(mockAlerts).toHaveLength(1);
  });

  test('a call that may have been billed is never sent again; a refused one or a missing photo is tried later', async () => {
    const id = await visit(await home());
    google.photoStatus = 503;
    await runStationPlacement(NOON);
    expect(await plans()).toEqual([]);
    // Our copy of the photo could not be saved: nothing was paid either.
    google.photoStatus = 200;
    mockSaved.mockRejectedValueOnce(new Error('storage down'));
    await runStationPlacement(NOON);
    expect(google.posts).toEqual([]);
    expect(await plans()).toEqual([]);
    google.postStatus = 429;
    await runStationPlacement(NOON);
    expect(await plans()).toEqual([]);
    google.postStatus = 500;
    await runStationPlacement(NOON);
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(2);
    expect(await plans()).toMatchObject([{ scheduled_service_id: id, status: 'blank', reason: 'no_answer', cost_cents: '1.950' }]);
    expect(mockAlerts).toMatchObject([{ headline: 'Schedule — Sample: rodent station map is blank', opts: { dedupeKey: `station-placement:${id}:rodent`, metadata: { scheduledServiceId: id } } }]);
  });

  test('an answer that never comes, or can\'t be read, leaves the map blank after a day', async () => {
    await visit(await home());
    await runStationPlacement(NOON);
    google.readStatus = 404;
    await runStationPlacement(NOON);
    expect(await plans()).toMatchObject([{ status: 'submitted' }]);
    await trx('station_placement_plans').update({ created_at: new Date(NOON.getTime() - 25 * 3600 * 1000) });
    await runStationPlacement(NOON);
    expect(await plans()).toMatchObject([{ status: 'blank', reason: 'no_answer' }]);
  });

  test('trees over the roof: blank and the office told, unless the visit was called off', async () => {
    const [one, two] = await homes(2);
    const [a, b] = [await visit(one), await visit(two)];
    await runStationPlacement(NOON);
    await trx('scheduled_services').where({ id: b }).update({ status: 'cancelled' });
    answered(answer({ home: 'hidden' }));
    await runStationPlacement(NOON);
    const byVisit = Object.fromEntries((await plans()).map((p) => [p.scheduled_service_id, [p.status, p.reason, p.spots]]));
    expect(byVisit).toEqual({ [a]: ['blank', 'roof_hidden', null], [b]: ['unused', null, null] });
    expect(mockAlerts.map((alert) => alert.metadata.subject.id)).toEqual([a]);
  });

  test('the quoted number: rodent places exactly it; termite places what the walls need and tells the office when that is more', async () => {
    const [{ id: rodent }] = await trx('estimates').insert({ estimate_data: JSON.stringify({ engineResult: { lineItems: [{ service: 'rodent_bait', stations: 6 }] } }) }).returning('id');
    const [{ id: termite }] = await trx('estimates').insert({ estimate_data: JSON.stringify({ engineResult: { lineItems: [{ service: 'termite_bait', stations: 9 }] } }) }).returning('id');
    const [one, two] = await homes(2);
    await visit(one, { source_estimate_id: rodent });
    await visit(two, { source_estimate_id: termite }, 'termite_bait');
    await runStationPlacement(NOON);
    answered(answer());
    await runStationPlacement(NOON);
    const byProgram = Object.fromEntries((await plans()).map((p) => [p.program, p]));
    expect(byProgram.rodent.spots).toHaveLength(6);
    expect(byProgram.termite.spots.length).toBeGreaterThan(9);
    expect(mockAlerts.map((alert) => alert.headline)).toEqual(['Schedule — Sample: more stations than quoted']);
  });

  test('termite and rodent at one home, or a visit switched between them, share one paid answer', async () => {
    const customerId = await home();
    const rodent = await visit(customerId);
    await visit(customerId, {}, 'termite_bait');
    await runStationPlacement(NOON);
    await runStationPlacement(NOON);
    answered(answer());
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(1);
    const both = await plans();
    expect(both.map((p) => [p.program, p.status, p.cost_cents]).sort()).toEqual([['rodent', 'planned', '0.525'], ['termite', 'planned', '0.000']].sort());
    await trx('station_placement_plans').where({ program: 'termite' }).del();
    await trx('scheduled_services').where({ customer_id: customerId }).whereNot({ id: rodent }).del();
    await trx('scheduled_services').where({ id: rodent }).update({ service_id: services.termite_bait.id, service_type: services.termite_bait.name });
    await runStationPlacement(NOON);
    expect(await trx('station_placement_plans').where({ program: 'termite' })).toMatchObject([{ scheduled_service_id: rodent, status: 'planned' }]);
    expect(await trx('station_placement_plans').where({ program: 'rodent' })).toMatchObject([{ status: 'unused' }]);
    expect(google.posts).toHaveLength(1);
  });

  test('an answer with missing or partial token counts, or a dearer thinking rate, keeps the most the call can cost', async () => {
    for (const usage of [{ promptTokenCount: 2000, totalTokenCount: 3000 }, { promptTokenCount: 2000, candidatesTokenCount: 500, totalTokenCount: 3000 }, { promptTokenCount: 2000, candidatesTokenCount: 1000 }]) {
      await trx('station_placement_plans').del();
      const id = await visit(await home());
      await runStationPlacement(NOON);
      answered(answer(), usage);
      await runStationPlacement(NOON);
      expect(await plans()).toMatchObject([{ status: 'planned', cost_cents: '1.950' }]);
      await trx('scheduled_services').where({ id }).update({ status: 'cancelled' });
      google.reply = null;
    }
    await trx('station_placement_plans').del();
    mockPrice.reasoning = 10;
    await visit(await home());
    await runStationPlacement(NOON);
    expect(await plans()).toMatchObject([{ status: 'submitted', cost_cents: '2.450' }]);
  });

  test('a call is priced at what it was sent at, whatever the prices are when it comes back', async () => {
    await visit(await home());
    await runStationPlacement(NOON);
    mockPrice = null;
    answered(answer());
    await runStationPlacement(NOON);
    expect(await plans()).toMatchObject([{ status: 'planned', cost_cents: '0.525' }]);
  });

  test('a rebooked visit uses the answer already paid for, and a new quoted number places the stations again', async () => {
    const planOf = async (id) => (await trx('station_placement_plans').where({ scheduled_service_id: id }))[0];
    const quote = async (stations) => (await trx('estimates').insert({ estimate_data: JSON.stringify({ engineResult: { lineItems: [{ service: 'rodent_bait', stations }] } }) }).returning('id'))[0].id;
    const customerId = await home();
    const first = await visit(customerId);
    await runStationPlacement(NOON);
    await trx('scheduled_services').where({ id: first }).update({ status: 'cancelled' });
    const second = await visit(customerId);
    answered(answer());
    await runStationPlacement(NOON);
    expect(await planOf(first)).toMatchObject({ status: 'unused' });
    expect(await planOf(second)).toMatchObject({ status: 'planned', cost_cents: '0.000' });
    // The estimate is linked, then changed.
    for (const stations of [6, 5]) {
      await trx('scheduled_services').where({ id: second }).update({ source_estimate_id: await quote(stations) });
      await runStationPlacement(NOON);
      const plan = await planOf(second);
      expect(plan).toMatchObject({ status: 'planned', quoted_count: stations });
      expect(plan.spots).toHaveLength(stations);
    }
    // Deleted and booked again.
    await trx('scheduled_services').where({ id: second }).del();
    const third = await visit(customerId);
    await runStationPlacement(NOON);
    expect(await planOf(third)).toMatchObject({ status: 'planned' });
    expect(google.posts).toHaveLength(1);
  });

  test('homes whose photo keeps failing never hold up the next one', async () => {
    const all = await homes(7);
    for (const customerId of all) await visit(customerId);
    const fetched = global.fetch;
    const bad = new Set();
    // The first six homes' photos fail; the seventh loads.
    mockSaved.mockImplementation(async (name) => { if (!name.includes('/27.50000')) { bad.add(name); throw new Error('storage down'); } });
    await runStationPlacement(NOON);
    expect(global.fetch).toBe(fetched);
    expect(bad.size).toBe(6);
    expect(google.posts).toHaveLength(1);
  });

  test('an office alert that could not be saved is sent on a later run, once', async () => {
    await visit(await home());
    await runStationPlacement(NOON);
    answered(answer({ home: 'hidden' }));
    mockAlertsDown = true;
    await runStationPlacement(NOON);
    expect(await plans()).toMatchObject([{ status: 'blank', reason: 'roof_hidden' }]);
    expect(mockAlerts).toEqual([]);
    mockAlertsDown = false;
    await runStationPlacement(NOON);
    await runStationPlacement(NOON);
    expect(mockAlerts).toHaveLength(1);
  });

  test('a visit called off, moved or fitted while its photo loaded is not paid for', async () => {
    const id = await visit(await home());
    mockSaved.mockImplementationOnce(async () => { await trx('scheduled_services').where({ id }).update({ status: 'cancelled' }); });
    await runStationPlacement(NOON);
    expect(google.posts).toEqual([]);
    expect(await plans()).toMatchObject([{ status: 'unused', cost_cents: '0.000' }]);
    await trx('scheduled_services').where({ id }).update({ status: 'confirmed' });
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(1);
  });

  test('a visit with a label of its own is found by its catalog service, as an install and as an earlier one', async () => {
    const customerId = await home();
    await visit(customerId, { service_type: 'Custom visit', status: 'completed', scheduled_date: day(-30) });
    await visit(customerId);
    await visit(await home({ latitude: 27.5 }), { service_type: 'Custom visit' });
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(1);
    expect(await plans()).toMatchObject([{ home: '27.50000,-82.46000' }]);
  });

  test('more stations than quoted and a wide gap fit in one short line for the office', async () => {
    const estimate = (await trx('estimates').insert({ customer_name: 'Sample', status: 'accepted', estimate_data: JSON.stringify({ results: { tmBait: { sta: 3 } } }) }).returning('id'))[0].id;
    await visit(await home(), { source_estimate_id: estimate }, 'termite_bait');
    await runStationPlacement(NOON);
    answered(answer({ areas: [{ kind: 'driveway', points: box(390, 600, 640, 1000) }] }));
    await runStationPlacement(NOON);
    expect(mockAlerts).toHaveLength(1);
    expect(mockAlerts[0].headline).toBe('Schedule — Sample: more stations than quoted');
    expect(mockAlerts[0].why).toMatch(/^\d+ stations planned, 3 quoted, same price; \d+ ft on the south side has no soil and may need drilling\.$/);
  });

  test('a visit whose service can\'t be read waits for the next run: its plan stands and nothing is sent', async () => {
    await visit(await home());
    await runStationPlacement(NOON);
    answered(answer());
    await runStationPlacement(NOON);
    await visit(await home({ latitude: 27.5 }));
    const down = () => { throw new Error('catalog down'); };
    mockConnection = new Proxy(trx, { get: (target, key) => (['schema', 'transaction', 'savepoint'].includes(key) ? down() : target[key]) });
    await runStationPlacement(NOON);
    expect(await plans()).toMatchObject([{ status: 'planned' }]);
    expect(google.posts).toHaveLength(1);
    mockConnection = trx;
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(2);
  });

  test('pins the technician arranged stay when the quoted number changes', async () => {
    const id = await visit(await home());
    await runStationPlacement(NOON);
    answered(answer());
    await runStationPlacement(NOON);
    const [plan] = await plans();
    const kept = [plan.spots[0]];
    process.env.GATE_STATION_AI_PLACEMENT = 'true';
    expect(await StationPlan.savePlan(trx, { visitId: id, entries: kept.map((shape) => ({ shape })), seen: plan.spots })).toBe(true);
    await trx('station_placement_plans').where({ id: plan.id }).update({ quoted_count: 99 });
    await runStationPlacement(NOON);
    expect(await plans()).toMatchObject([{ status: 'planned', quoted_count: 99, spots: [{ cx: kept[0].cx, cy: kept[0].cy }] }]);
  });

  test('a visit found in the last half hour before it starts is not paid for, and the office hears', async () => {
    const id = await visit(await home(), { scheduled_date: day(0), window_start: '12:30' });
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(0);
    expect(await plans()).toMatchObject([{ scheduled_service_id: id, status: 'blank', reason: 'no_time', cost_cents: '0.000' }]);
    expect(mockAlerts).toHaveLength(1);
    // Moved to a later day, there is time again: it is asked about, once.
    await trx('scheduled_services').where({ id }).update({ scheduled_date: day(3) });
    await runStationPlacement(NOON);
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(1);
    expect((await plans()).filter((row) => row.status !== 'unused')).toMatchObject([{ scheduled_service_id: id, status: 'submitted' }]);
  });

  test('a rebooked visit about to start while the home\'s answer is still out is blank, and the office hears', async () => {
    const customer = await home();
    const first = await visit(customer);
    await runStationPlacement(NOON);
    await trx('scheduled_services').where({ id: first }).update({ status: 'cancelled' });
    const second = await visit(customer, { scheduled_date: day(0), window_start: '12:20' });
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(1);
    expect(await trx('station_placement_plans').where({ scheduled_service_id: second })).toMatchObject([{ status: 'blank', reason: 'no_time', cost_cents: '0.000' }]);
    expect(mockAlerts).toHaveLength(1);
  });

  test('a visit of a series with no estimate of its own is planned at the number on its first visit\'s', async () => {
    const customer = await home();
    const [{ id: estimate }] = await trx('estimates').insert({ customer_name: 'Sample', estimate_data: JSON.stringify({ result: { results: { rodBait: { stations: 5 } } } }) }).returning('id');
    const parent = await visit(customer, { status: 'cancelled', source_estimate_id: estimate });
    const child = await visit(customer, { recurring_parent_id: parent });
    // Another customer's series says nothing about this one.
    const stray = await visit(await home({ latitude: 27.5 }), { recurring_parent_id: parent });
    await runStationPlacement(NOON);
    const quotedOf = async (id) => (await trx('station_placement_plans').where({ scheduled_service_id: id }).first()).quoted_count;
    expect([await quotedOf(child), await quotedOf(stray)]).toEqual([5, null]);
  });

  test('nothing is paid for while nobody on staff has the station map on', async () => {
    await visit(await home());
    await trx('user_feature_flags').where({ flag_key: 'station-map-v1' }).update({ enabled: false });
    await runStationPlacement(NOON);
    expect([google.posts.length, (await plans()).length]).toEqual([0, 0]);
  });

  test('a technician on the way: a finished plan stands, and an answer still out is set aside', async () => {
    const [first, second] = [await visit(await home()), await visit(await home({ latitude: 27.5 }))];
    await runStationPlacement(NOON);
    answered(answer());
    await trx('scheduled_services').where({ id: second }).update({ status: 'en_route' });
    await runStationPlacement(NOON);
    await trx('scheduled_services').where({ id: first }).update({ status: 'en_route' });
    await runStationPlacement(NOON);
    const statusOf = async (id) => (await trx('station_placement_plans').where({ scheduled_service_id: id }).first()).status;
    expect([await statusOf(first), await statusOf(second)]).toEqual(['planned', 'unused']);
  });

  test('nothing is paid for while the sheet that shows the plan is off', async () => {
    await visit(await home());
    delete process.env.GATE_STATION_FAST_COMPLETE;
    await runStationPlacement(NOON);
    expect(google.posts).toEqual([]);
  });

  test('an install the customer declined put nothing in: the next visit is the install', async () => {
    const customerId = await home();
    const declined = await visit(customerId, { status: 'completed', scheduled_date: day(-7) });
    const record = (await trx('service_records').insert({ customer_id: customerId, scheduled_service_id: declined, service_date: day(-7), service_type: 'x', structured_notes: JSON.stringify({ visitOutcome: 'customer_declined' }) }).returning('id'))[0].id;
    await visit(customerId);
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(1);
    // Inspection only put nothing in either.
    await trx('service_records').where({ id: record }).update({ structured_notes: JSON.stringify({ visitOutcome: 'inspection_only' }) });
    await runStationPlacement(NOON);
    expect((await plans()).map((p) => p.status)).toEqual(['submitted']);
    // Done, it was the install.
    await trx('station_placement_plans').del();
    await trx('service_records').where({ id: record }).update({ structured_notes: JSON.stringify({ visitOutcome: 'completed' }) });
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(1);
  });

  test('a wide paved stretch with no soil is flagged to the office', async () => {
    await visit(await home(), {}, 'termite_bait');
    await runStationPlacement(NOON);
    answered(answer({ areas: [{ kind: 'driveway', points: box(390, 600, 640, 1000) }] }));
    await runStationPlacement(NOON);
    expect(await plans()).toMatchObject([{ status: 'planned' }]);
    expect(mockAlerts.map((alert) => alert.headline)).toEqual(['Schedule — Sample: wide gap between stations']);
    // Water beside the house also leaves a gap, by rule: nothing to drill there.
    const { readSpots } = require('../services/station-placement-read');
    const [{ photo }] = await plans();
    expect(readSpots(answer({ areas: [{ kind: 'water', points: box(200, 200, 270, 800) }] }), { frame: photo, program: 'termite' })).toMatchObject({ gap: null });
    // Water right beside the driveway, or a longer stretch of it elsewhere, does not hide the paved one.
    const beside = [{ kind: 'driveway', points: box(300, 600, 560, 1000) }, { kind: 'water', points: box(200, 200, 270, 800) }];
    expect(readSpots(answer({ areas: beside }), { frame: photo, program: 'termite' }).gap).toMatchObject({ side: 'south' });
    const both = [{ kind: 'water', points: box(200, 200, 270, 800) }, { kind: 'driveway', points: box(390, 600, 640, 1000) }];
    expect(readSpots(answer({ areas: both }), { frame: photo, program: 'termite' }).gap).toMatchObject({ side: 'south' });
  });

  test('a visit that changed while the answer was out gets no plan and no alert', async () => {
    const changes = [
      (id) => trx('scheduled_services').where({ id }).update({ lat: 27.5, lng: -82.5 }),
      async (id) => trx('termite_stations').insert({ customer_id: (await trx('scheduled_services').where({ id }).first()).customer_id, program: 'rodent', station_number: 1, geometry_image: JSON.stringify({ type: 'circle', cx: 0.5, cy: 0.5, r: 0.035 }) }),
    ];
    for (const change of changes) {
      await trx('station_placement_plans').del();
      google.reply = null;
      const id = await visit(await home());
      await runStationPlacement(NOON);
      await change(id);
      answered(answer({ home: 'hidden' }));
      await runStationPlacement(NOON);
      expect(await trx('station_placement_plans').where({ home: '27.44000,-82.46000', program: 'rodent' })).toMatchObject([{ status: 'unused', cost_cents: '0.525' }]);
      expect(mockAlerts).toEqual([]);
      await trx('scheduled_services').where({ id }).update({ status: 'cancelled' });
    }
  });

  test('a visit on hold is not asked about, does not stand in for the install, and tells nobody', async () => {
    process.env.GATE_VISIT_HOLD = 'true';
    try {
      const customerId = await home();
      const held = await visit(customerId, { scheduled_date: day(2), held_at: new Date() });
      await runStationPlacement(NOON);
      expect(await plans()).toEqual([]);
      const next = await visit(customerId);
      await runStationPlacement(NOON);
      expect(await plans()).toMatchObject([{ scheduled_service_id: next, status: 'submitted' }]);
      await trx('scheduled_services').where({ id: next }).update({ held_at: new Date() });
      answered(answer({ home: 'hidden' }));
      await runStationPlacement(NOON);
      expect(await plans()).toMatchObject([{ status: 'unused' }]);
      expect(mockAlerts).toEqual([]);
      expect(held).toBeTruthy();
    } finally { delete process.env.GATE_VISIT_HOLD; }
  });

  test('a repriced estimate counts by its current result, not the old one kept beside it', async () => {
    const line = (stations) => ({ lineItems: [{ service: 'rodent_bait', stations, annual: 300 }] });
    const [{ id: estimate }] = await trx('estimates').insert({ pricing_authority: 'SERVER', estimate_data: JSON.stringify({ engineResult: line(8), result: line(5) }) }).returning('id');
    await visit(await home(), { source_estimate_id: estimate });
    await runStationPlacement(NOON);
    expect(await plans()).toMatchObject([{ quoted_count: 5 }]);
  });

  test('a visit that services stations already there is never an install, and does not stand in for one that is booked', async () => {
    const customerId = await home();
    for (const key of ['termite_monitoring', 'termite_cartridge_replacement', 'termite_active_annual', 'termite_active_bait_quarterly']) await visit(customerId, { scheduled_date: day(1) }, key);
    await runStationPlacement(NOON);
    expect(await plans()).toEqual([]);
    const install = await visit(customerId, {}, 'termite_bait');
    await runStationPlacement(NOON);
    expect((await plans()).map((p) => p.scheduled_service_id)).toEqual([install]);
  });

  test('two visits on one day: the earlier appointment is the install, whichever was booked first', async () => {
    const customerId = await home();
    await visit(customerId, { window_start: '14:00', created_at: new Date(NOON.getTime() - 86400000) });
    const morning = await visit(customerId, { window_start: '09:00' });
    await runStationPlacement(NOON);
    expect((await plans()).map((p) => p.scheduled_service_id)).toEqual([morning]);
  });

  test('another customer at the same point leaves the first one\'s plan alone and pays nothing', async () => {
    const mine = await visit(await home());
    await runStationPlacement(NOON);
    answered(answer());
    await runStationPlacement(NOON);
    await trx('scheduled_services').where({ id: mine }).update({ status: 'en_route' });
    const theirs = await visit(await home());
    await runStationPlacement(NOON);
    expect((await plans()).map((p) => [p.scheduled_service_id, p.status])).toEqual(expect.arrayContaining([[mine, 'planned'], [theirs, 'planned']]));
    expect(google.posts).toHaveLength(1);
  });

  test('an older estimate that keeps the count only in its mapped result, in every shape it was saved in', async () => {
    const shapes = [
      ['termite_bait', { result: { results: { tmBait: { sta: 9 } } } }], ['termite_bait', { result: { tmBait: { sta: 9 } } }],
      ['rodent_bait_quarterly', { result: { results: { rodentBait: { stations: 9 } } } }], ['rodent_bait_quarterly', { results: { rodBait: { stations: 9 } } }],
    ];
    const customers = await homes(shapes.length);
    for (const [i, [key, data]] of shapes.entries()) {
      const [{ id: estimate }] = await trx('estimates').insert({ estimate_data: JSON.stringify(data) }).returning('id');
      await visit(customers[i], { source_estimate_id: estimate }, key);
    }
    await runStationPlacement(NOON);
    expect((await plans()).map((p) => p.quoted_count)).toEqual([9, 9, 9, 9]);
  });

  test('a run that died after the call: the rebooked visit does not pay again', async () => {
    const customerId = await home();
    const first = await visit(customerId);
    await runStationPlacement(NOON);
    await trx('station_placement_plans').update({ status: 'claimed', batch_name: null });
    await trx('scheduled_services').where({ id: first }).update({ status: 'cancelled' });
    const second = await visit(customerId);
    await runStationPlacement(NOON);
    expect(google.posts).toHaveLength(1);
    expect(await plans()).toMatchObject([{ scheduled_service_id: first, status: 'claimed', cost_cents: '1.950' }]);
    await trx('station_placement_plans').update({ created_at: new Date(NOON.getTime() - 25 * 3600 * 1000) });
    await runStationPlacement(NOON);
    expect(await trx('station_placement_plans').where({ scheduled_service_id: second })).toMatchObject([{ status: 'blank', reason: 'no_answer', cost_cents: '0.000' }]);
    expect(google.posts).toHaveLength(1);
  });

  test('an answer that was cut off is paid for and leaves the map blank', async () => {
    await visit(await home());
    await runStationPlacement(NOON);
    answered(answer());
    google.reply.response.inlinedResponses.inlinedResponses[0].response.candidates[0].finishReason = 'MAX_TOKENS';
    await runStationPlacement(NOON);
    expect(await plans()).toMatchObject([{ status: 'blank', reason: 'bad_answer', cost_cents: '0.525' }]);
  });

  test('outside 7 AM to 8 PM nothing runs', async () => {
    await visit(await home());
    expect(await runStationPlacement(parseETDateTime(`${day(0)}T03:00`))).toEqual({ skipped: true });
    expect(await plans()).toEqual([]);
  });
});
