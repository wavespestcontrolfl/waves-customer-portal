// A technician's add / mark-wrong on a visit's neighborhood gate codes
// (owner ruling 2026-10-03), over real PostgreSQL transactions (rolled back).
// Auth is a stub that sets the role under test. All names, addresses and codes
// are synthetic.
const postgres = process.env.DATABASE_URL ? describe : describe.skip;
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
  adminAuthenticate: (req, _res, next) => {
    req.techRole = mockStaff.role;
    req.technicianId = mockStaff.id;
    next();
  },
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const mockEmit = jest.fn(async () => null);
jest.mock('../services/dispatch-assignment', () => ({ emitDispatchJobUpdate: (...args) => mockEmit(...args) }));

const { randomUUID } = require('node:crypto');
const express = require('express');
const router = require('../routes/admin-neighborhood-access');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { compilePropertyAlerts } = require('../services/nextstop-alerts');
const { neighborhoodGateEntriesForVisits, gateActionVisitIds } = require('../services/neighborhood-access');
const { withoutIds } = require('./helpers/without-ids');

jest.setTimeout(30000);
postgres('neighborhood gate codes from a visit', () => {
  let database;
  let trx;
  let server;
  let baseUrl;
  let tech;
  let otherTech;
  let admin;
  const TODAY = etDateString(new Date());
  const UUID = /^[0-9a-f-]{36}$/i;

  const call = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const staff = async (name, role) => {
    const [row] = await trx('technicians')
      .insert({ name, role, employment_status: 'active', auth_token_version: 1 }).returning('id');
    return { id: row.id, role };
  };
  const neighborhood = async (name, { active = true } = {}) => {
    const [row] = await trx('neighborhoods').insert({
      name, county: 'Manatee', match_key: `manatee|${name.toLowerCase()} ${randomUUID()}`, source: 'office',
      active, subdivision_names: JSON.stringify([]),
    }).returning('id');
    return row.id;
  };
  const entry = async (neighborhoodId, fields = {}) => {
    const [row] = await trx('neighborhood_access').insert({
      neighborhood_id: neighborhoodId, gate_label: 'Main gate', access_type: 'keypad', code: '1234',
      status: 'active', source: 'office', last_confirmed_at: new Date(), ...fields,
    }).returning('id');
    return row.id;
  };
  // A visit at a property in the neighborhood (null = a property with none).
  const visit = async (neighborhoodId, fields = {}) => {
    const customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Sample', last_name: 'Owner', phone: '+12025550177', email: `${customerId}@example.invalid`,
    });
    const propertyId = randomUUID();
    await trx('customer_properties').insert({
      id: propertyId, customer_id: customerId, label: 'Synthetic', occupancy_type: 'owner_occupied', is_primary: true,
      address_line1: '100 Synthetic Way', city: 'Lakewood Ranch', zip: '34202', active: true, address_key: randomUUID(),
      neighborhood_id: neighborhoodId, neighborhood_source: neighborhoodId ? 'office' : null,
    });
    const [row] = await trx('scheduled_services').insert({
      customer_id: customerId, property_id: propertyId, technician_id: tech.id, scheduled_date: TODAY,
      service_type: 'Quarterly Pest Control', status: 'confirmed', ...fields,
    }).returning('*');
    return row;
  };
  // Report an entry wrong as the screen does: with the code it showed.
  const wrong = async (visitId, entryId, code) => call('POST', `/visits/${visitId}/entries/${entryId}/wrong`, {
    code: code !== undefined ? code : ((UUID.test(entryId) && (await trx('neighborhood_access').where({ id: entryId }).first('code'))?.code) || '0000'),
  });
  const rows = (neighborhoodId) => trx('neighborhood_access').where({ neighborhood_id: neighborhoodId }).orderBy('code');

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test'
      && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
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
    tech = await staff('Synthetic Tech', 'technician');
    otherTech = await staff('Synthetic Other', 'technician');
    admin = await staff('Synthetic Admin', 'admin');
    mockStaff = tech;
  });
  afterEach(async () => {
    await trx.rollback();
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await database.destroy();
  });

  test('a technician adds a code on their own visit: live at once, recorded as theirs, the other code needs confirming', async () => {
    const n = await neighborhood('Alder Run');
    await entry(n, { code: '1111' });
    const v = await visit(n);
    const r = await call('POST', `/visits/${v.id}/entries`, { code: ' #2222 ' });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('active');
    const all = await rows(n);
    const old = all.find((e) => e.code === '1111');
    const added = all.find((e) => e.code === '#2222');
    expect(old.status).toBe('needs_confirm');
    expect(added).toMatchObject({
      id: r.body.id, code: '#2222', status: 'active', source: 'tech', source_technician_id: tech.id,
      access_type: 'keypad', gate_label: 'Main gate',
    });
    expect(added.last_confirmed_at).not.toBeNull();
    // Other open route screens are told to refetch; a refused write tells no one.
    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit.mock.calls[0][0]).toMatchObject({ jobId: v.id, actorId: tech.id });
    await call('POST', `/visits/${v.id}/entries`, { code: 'nope' });
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  test('adding a code already on file confirms it and clears a wrong report, keeping who filed it', async () => {
    const n = await neighborhood('Birch Hollow');
    const reported = await entry(n, {
      code: '3333', status: 'needs_confirm', source: 'customer_sms', flagged_wrong_at: new Date(), flagged_wrong_by: otherTech.id,
    });
    await entry(n, { code: '4444' });
    const v = await visit(n);
    const r = await call('POST', `/visits/${v.id}/entries`, { code: '3333' });
    expect(r).toEqual({ status: 200, body: { id: reported, status: 'active' } });
    const [kept, other] = await rows(n);
    expect(kept).toMatchObject({ code: '3333', status: 'active', source: 'customer_sms', flagged_wrong_at: null, flagged_wrong_by: null, source_technician_id: null });
    expect([other.code, other.status]).toEqual(['4444', 'needs_confirm']);
  });

  test('marking a code wrong flags it for the office and never retires it', async () => {
    const n = await neighborhood('Cedar Point');
    const id = await entry(n, { code: '5555' });
    const v = await visit(n);
    expect(await wrong(v.id, id)).toEqual({ status: 200, body: { id, status: 'needs_confirm' } });
    const [row] = await rows(n);
    expect(row).toMatchObject({ code: '5555', status: 'needs_confirm', flagged_wrong_by: tech.id });
    expect(row.flagged_wrong_at).not.toBeNull();
    // The schedule still shows it, tagged confirm on site and already reported.
    const feed = await neighborhoodGateEntriesForVisits(trx, [v]);
    const alerts = compilePropertyAlerts({ neighborhoodGate: feed.get(v.id), neighborhoodActions: true });
    expect(alerts).toEqual([{
      type: 'gate', text: 'Gate: 5555 (neighborhood, confirm on site)', neighborhoodEntryId: id, neighborhoodEntryCode: '5555', reportedWrong: true, failedHere: true,
    }]);
    // The office sees who reported it, and confirming clears the report.
    mockStaff = admin;
    const listed = (await call('GET', '/')).body.neighborhoods.find((h) => h.id === n).entries[0];
    expect(listed).toMatchObject({ markedWrongBy: 'Synthetic Tech', addedBy: null });
    expect(listed.markedWrongAt).toEqual(expect.any(String));
    expect((await call('PATCH', `/entries/${id}`, { action: 'confirm' })).status).toBe(200);
    expect((await rows(n))[0]).toMatchObject({ status: 'active', flagged_wrong_at: null, flagged_wrong_by: null });
    // A code the office edited after the screen loaded was never tested: refused.
    mockStaff = tech;
    expect(await wrong(v.id, id, '9090')).toEqual({ status: 409, body: { error: 'That code was changed. Check your route for the new one.', code: 'entry_changed' } });
    expect((await call('POST', `/visits/${v.id}/entries/${id}/wrong`, {})).status).toBe(400);
    expect((await rows(n))[0]).toMatchObject({ status: 'active', flagged_wrong_at: null });
    // Retiring a reported code answers the report too.
    mockStaff = tech;
    expect((await wrong(v.id, id)).status).toBe(200);
    mockStaff = admin;
    expect((await call('PATCH', `/entries/${id}`, { action: 'retire' })).status).toBe(200);
    expect((await rows(n))[0]).toMatchObject({ status: 'retired', flagged_wrong_at: null, flagged_wrong_by: null });
  });

  describe('Worked, where a neighborhood has two codes', () => {
    const { loadFailingCodes } = require('../services/gate-code-results');
    const worked = (visitId, entryId, code) => call('POST', `/visits/${visitId}/entries/${entryId}/worked`, { code });
    const shown = async (v) => (await neighborhoodGateEntriesForVisits(trx, [v])).get(v.id).map((e) => e.code);
    // One transaction has one clock: put the answers so far a day back.
    const nextDay = async () => {
      await trx('gate_code_results').update({ tried_at: trx.raw("tried_at - interval '1 day'") });
      await trx('neighborhood_access').update({ last_confirmed_at: trx.raw("last_confirmed_at - interval '1 day'") });
    };

    test('confirms that code, shows it first, and leaves the other one as it was', async () => {
      const n = await neighborhood('Maple Court');
      const [resident, vendor] = [await entry(n, { code: '1111' }), await entry(n, { code: '2222', gate_label: 'Service gate' })];
      const v = await visit(n);
      expect(await shown(v)).toEqual(['1111', '2222']);
      expect(await worked(v.id, vendor, '2222')).toEqual({ status: 200, body: { id: vendor, status: 'active' } });
      expect(await shown(v)).toEqual(['2222', '1111']);
      expect((await rows(n)).map((r) => [r.code, r.status])).toEqual([['1111', 'active'], ['2222', 'active']]);
      expect(await trx('gate_code_results').first()).toMatchObject({ neighborhood_access_id: vendor, scheduled_service_id: v.id, technician_id: tech.id, code: '2222', worked: true });
      // The other gate's code works on the next visit: it moves up, and neither is lost.
      await nextDay();
      await worked((await visit(n)).id, resident, '1111');
      expect(await shown(v)).toEqual(['1111', '2222']);
    });

    test('every screen gets when a code last worked: the day feed, the office and the technician', async () => {
      const n = await neighborhood('Poplar Green');
      const [used, untried] = [await entry(n, { code: '6161' }), await entry(n, { code: '7272', gate_label: 'Service gate' })];
      const v = await visit(n);
      const feed = async () => Object.fromEntries(compilePropertyAlerts({ neighborhoodGate: (await neighborhoodGateEntriesForVisits(trx, [v])).get(v.id), neighborhoodActions: true })
        .map((alert) => [alert.neighborhoodEntryId, alert]));
      const listed = async (who, path) => {
        mockStaff = who;
        const { entries } = (await call('GET', path)).body.neighborhoods.find((h) => h.id === n);
        mockStaff = tech;
        return entries.map((e) => [e.code, e.lastWorkedAt]);
      };
      const everywhere = async (time) => {
        const alerts = await feed();
        expect(alerts[used].neighborhoodLastWorkedAt?.toISOString()).toBe(time);
        expect(alerts[untried].neighborhoodLastWorkedAt).toBeUndefined();
        expect(await listed(admin, `/?neighborhood=${n}`)).toEqual([['6161', time || null], ['7272', null]]);
        expect(await listed(tech, `/mine?neighborhood=${n}`)).toEqual([['6161', time || null], ['7272', null]]);
      };
      // Confirmed by the office is not "worked".
      await everywhere(undefined);
      await worked(v.id, used, '6161');
      await nextDay();
      const time = (await trx('gate_code_results').first('tried_at')).tried_at.toISOString();
      await everywhere(time);
      // It failed at a later stop: when it last worked still stands.
      await wrong((await visit(n)).id, used);
      await everywhere(time);
      // Another code in its place has not worked yet.
      await trx('neighborhood_access').where({ id: used }).update({ code: '6262' });
      expect((await feed())[used].neighborhoodLastWorkedAt).toBeUndefined();
      expect(await listed(admin, `/?neighborhood=${n}`)).toEqual([['6262', null], ['7272', null]]);
    });

    test('takes back a wrong report, and a second tap on one visit is one answer', async () => {
      const n = await neighborhood('Oak Bend');
      const id = await entry(n, { code: '3131' });
      const v = await visit(n);
      await wrong(v.id, id);
      await worked(v.id, id, '3131');
      expect((await rows(n))[0]).toMatchObject({ status: 'active', flagged_wrong_at: null, flagged_wrong_by: null });
      expect((await trx('gate_code_results').where({ neighborhood_access_id: id })).map((r) => r.worked)).toEqual([true]);
    });

    test('refuses a code that changed, no code, and a stop that is not theirs', async () => {
      const n = await neighborhood('Pine Walk');
      const id = await entry(n, { code: '4141' });
      const v = await visit(n);
      expect((await worked(v.id, id, '9999')).status).toBe(409);
      expect((await worked(v.id, id)).status).toBe(400);
      expect((await worked((await visit(n, { technician_id: otherTech.id })).id, id, '4141')).status).toBe(404);
      expect((await call('POST', `/visits/${v.id}/entries/${id}/maybe`, { code: '4141' })).status).toBe(403);
      expect(await trx('gate_code_results')).toEqual([]);
    });

    test('a code typed at the gate is one that worked: listed first, and its old failures no longer count', async () => {
      const n = await neighborhood('Elm Crossing');
      const older = await entry(n, { code: '7171' });
      const v = await visit(n);
      await worked(v.id, older, '7171');
      await nextDay();
      await wrong(v.id, older);
      await call('POST', `/visits/${v.id}/entries`, { code: '8181' });
      expect(await shown(v)).toEqual(['8181', '7171']);
      await nextDay();
      await call('POST', `/visits/${(await visit(n)).id}/entries`, { code: '7171' });
      expect(await shown(v)).toEqual(['7171', '8181']);
      await wrong((await visit(n)).id, older);
      expect((await loadFailingCodes(trx)).map((bell) => bell.id)).not.toContain(older);
    });

    test('a report from one stop leaves the next stop free to report the same code', async () => {
      const n = await neighborhood('Ash Landing');
      const id = await entry(n, { code: '9191' });
      const [first, second] = [await visit(n), await visit(n)];
      await wrong(first.id, id);
      const feed = await neighborhoodGateEntriesForVisits(trx, [first, second]);
      const [here, next] = [first, second].map((v) => compilePropertyAlerts({ neighborhoodGate: feed.get(v.id), neighborhoodActions: true })[0]);
      expect([here.reportedWrong, here.failedHere]).toEqual([true, true]);
      expect([next.reportedWrong, next.failedHere]).toEqual([true, undefined]);
    });

    test("a technician's login reaches both answers and nothing else on a code", () => {
      const { technicianMayReach } = require('../middleware/technician-scope');
      const at = (answer) => `/api/admin/neighborhood-access/visits/${randomUUID()}/entries/${randomUUID()}/${answer}`;
      expect(['worked', 'wrong', 'retire'].map((answer) => Boolean(technicianMayReach('POST', at(answer))))).toEqual([true, true, false]);
    });

    test('two visits in a row that could not get in ring the office, by neighborhood and never with the code', async () => {
      const n = await neighborhood('Willow Bay');
      const id = await entry(n, { code: '5151#' });
      const [first, second] = [await visit(n), await visit(n)];
      const ringing = async () => (await loadFailingCodes(trx)).filter((bell) => bell.id === id);
      await wrong(first.id, id);
      await wrong(first.id, id);
      expect(await ringing()).toEqual([]);
      await wrong(second.id, id);
      const [bell] = await ringing();
      expect(bell.spec).toMatchObject({ action: 'check a gate code at Willow Bay', why: 'It did not work on two visits in a row.' });
      expect(JSON.stringify(bell)).not.toContain('5151#');
      // It worked since: quiet, and one more failure alone does not ring again.
      await nextDay();
      await worked((await visit(n)).id, id, '5151#');
      expect(await ringing()).toEqual([]);
      await nextDay();
      await wrong((await visit(n)).id, id);
      expect(await ringing()).toEqual([]);
    });

    test.each([
      ['confirms it', { action: 'confirm' }], ['types a new code', { code: '6262' }], ['retires it', { action: 'retire' }],
    ])('the office %s: the bell clears', async (_what, change) => {
      const n = await neighborhood('Birch Hollow');
      const id = await entry(n, { code: '6161' });
      await wrong((await visit(n)).id, id);
      await wrong((await visit(n)).id, id);
      expect((await loadFailingCodes(trx)).map((bell) => bell.id)).toContain(id);
      mockStaff = admin;
      expect((await call('PATCH', `/entries/${id}`, change)).status).toBe(200);
      expect((await loadFailingCodes(trx)).map((bell) => bell.id)).not.toContain(id);
    });

    test('two services for one customer on one day are one stop: one answer, and no alert, though one is moved later; another home that day is its own stop', async () => {
      const n = await neighborhood('Cypress Row');
      const id = await entry(n, { code: '6565' });
      const first = await visit(n);
      const [second] = await trx('scheduled_services').insert({
        customer_id: first.customer_id, property_id: null, technician_id: tech.id, scheduled_date: TODAY, service_type: 'Lawn Care', status: 'confirmed',
      }).returning('*');
      await wrong(first.id, id);
      expect((await neighborhoodGateEntriesForVisits(trx, [second])).get(second.id)[0].failed_here).toBe(true);
      await wrong(second.id, id);
      expect((await loadFailingCodes(trx)).map((bell) => bell.id)).not.toContain(id);
      await trx('scheduled_services').where({ id: first.id }).update({ scheduled_date: etDateString(addETDays(new Date(), -1)) });
      expect((await loadFailingCodes(trx)).map((bell) => bell.id)).not.toContain(id);
      const otherHome = randomUUID();
      await trx('customer_properties').insert({
        id: otherHome, customer_id: first.customer_id, label: 'Synthetic two', occupancy_type: 'owner_occupied', address_line1: '102 Synthetic Way',
        city: 'Lakewood Ranch', zip: '34202', active: true, address_key: randomUUID(), neighborhood_id: n, neighborhood_source: 'office',
      });
      const [third] = await trx('scheduled_services').insert({
        customer_id: first.customer_id, property_id: otherHome, technician_id: tech.id, scheduled_date: TODAY, service_type: 'Pest Control', status: 'confirmed',
      }).returning('*');
      expect((await neighborhoodGateEntriesForVisits(trx, [third])).get(third.id)[0].failed_here).toBeUndefined();
      await wrong(third.id, id);
      expect((await loadFailingCodes(trx)).map((bell) => bell.id)).toContain(id);
    });

    test('one failure after the office confirmed a code does not ring again', async () => {
      const n = await neighborhood('Hazel Glen');
      const id = await entry(n, { code: '6464' });
      await wrong((await visit(n)).id, id);
      await wrong((await visit(n)).id, id);
      await nextDay();
      mockStaff = admin;
      await call('PATCH', `/entries/${id}`, { action: 'confirm' });
      mockStaff = tech;
      await wrong((await visit(n)).id, id);
      expect((await loadFailingCodes(trx)).map((bell) => bell.id)).not.toContain(id);
      await wrong((await visit(n)).id, id);
      expect((await loadFailingCodes(trx)).map((bell) => bell.id)).toContain(id);
    });
  });

  test('a technician reaches only a visit on their own route', async () => {
    const n = await neighborhood('Dune Walk');
    const id = await entry(n, { code: '6666' });
    const notMine = await visit(n, { technician_id: otherTech.id });
    const cancelled = await visit(n, { status: 'cancelled' });
    const old = await visit(n, { scheduled_date: etDateString(addETDays(new Date(), -30)), status: 'completed' });
    for (const v of [notMine, cancelled, old]) {
      expect(await call('POST', `/visits/${v.id}/entries`, { code: '7777' })).toEqual({ status: 404, body: { error: 'Visit not found' } });
      expect(await wrong(v.id, id)).toEqual({ status: 404, body: { error: 'Visit not found' } });
    }
    expect((await rows(n)).map((r) => [r.code, r.status])).toEqual([['6666', 'active']]);
    // A visit completed this week is still theirs to report from.
    const done = await visit(n, { status: 'completed' });
    expect((await wrong(done.id, id)).status).toBe(200);
    // An admin is not tied to the assignment.
    mockStaff = admin;
    const r = await call('POST', `/visits/${notMine.id}/entries`, { code: '7777' });
    expect(r.status).toBe(201);
    expect(await trx('neighborhood_access').where({ id: r.body.id }).first('source', 'source_technician_id'))
      .toEqual({ source: 'office', source_technician_id: admin.id });
  });

  test('the rest of the directory stays admin-only for a technician', async () => {
    const n = await neighborhood('Elm Court');
    const id = await entry(n);
    expect((await call('GET', '/')).status).toBe(403);
    expect((await call('POST', `/${n}/entries`, { access_type: 'keypad', code: '8888' })).status).toBe(403);
    expect((await call('PATCH', `/entries/${id}`, { action: 'retire' })).status).toBe(403);
    expect((await rows(n)).map((r) => [r.code, r.status])).toEqual([['1234', 'active']]);
  });

  test('only a code of the visit\'s own neighborhood can be marked wrong, and never an instruction or a retired one', async () => {
    const mine = await neighborhood('Fern Ridge');
    const elsewhere = await neighborhood('Glade Park');
    const foreign = await entry(elsewhere, { code: '9999' });
    const retired = await entry(mine, { code: '1010', status: 'retired' });
    const guard = await entry(mine, { access_type: 'guard', code: null, instructions: 'Give the stop name at the gatehouse' });
    const v = await visit(mine);
    for (const id of [foreign, retired, guard, randomUUID(), 'not-an-id']) {
      expect(await wrong(v.id, id)).toEqual({ status: 404, body: { error: 'Gate code not found' } });
    }
    expect(await trx('neighborhood_access').whereIn('id', [foreign, retired, guard]).whereNotNull('flagged_wrong_at')).toEqual([]);
  });

  // Owner 2026-12-20: "save the code to the home, but also let admin know that you need to add the neighborhood".
  const homeCodes = (propertyId) => trx('customer_access_codes')
    .where({ property_id: propertyId, kind: 'neighborhood_gate', status: 'active', life: 'standing' }).pluck('code');
  const placeBells = (propertyId) => trx('notifications')
    .whereRaw("metadata->>'dedupeKey' = ?", [`home-gate-code-unplaced:${propertyId}`]);

  test('a stop with no neighborhood, or a switched-off one, saves the code to its home and rings the office to place it', async () => {
    const off = await neighborhood('Heron Bay', { active: false });
    const offEntry = await entry(off, { code: '2020' });
    const none = await visit(null);
    const inOff = await visit(off);
    const on = await visit(await neighborhood('Ibis Landing'));
    for (const v of [none, inOff]) {
      const r = await call('POST', `/visits/${v.id}/entries`, { code: '3030' });
      expect([r.status, r.body]).toEqual([201, { status: 'active', scope: 'home' }]);
      expect(await homeCodes(v.property_id)).toEqual(['3030']);
      // A one-home account's stop card reads the profile field.
      expect((await trx('property_preferences').where({ customer_id: v.customer_id }).first()).neighborhood_gate_code).toBe('3030');
    }
    // One bell for the home nobody placed, without the code; the office already decided the other's (a switched-off) neighborhood.
    const [bell, ...more] = await placeBells(none.property_id);
    expect(more).toEqual([]);
    expect(bell).toMatchObject({ recipient_type: 'admin', category: 'access_codes', title: "Customers — add Sample Owner's neighborhood", link: `/admin/customers?customerId=${none.customer_id}` });
    expect(withoutIds(bell)).not.toContain('3030');
    expect(await placeBells(inOff.property_id)).toEqual([]);
    // No directory entry is written, and a switched-off neighborhood's code still cannot be flagged.
    expect((await wrong(inOff.id, offEntry)).status).toBe(409);
    expect(await trx('neighborhood_access').where({ code: '3030' })).toEqual([]);
    // The same code again is on the stop already: a success, and no second bell.
    expect((await call('POST', `/visits/${none.id}/entries`, { code: '3030' })).status).toBe(200);
    expect(await placeBells(none.property_id)).toHaveLength(1);
    // A dead row is never offered (the routes refuse it), even beside a live sibling.
    const hood = (await trx('customer_properties').where({ id: on.property_id }).first('neighborhood_id')).neighborhood_id;
    const dead = await Promise.all(['skipped', 'no_show', 'cancelled'].map((status) => visit(hood, { status })));
    expect([...(await gateActionVisitIds(trx, [none, inOff, ...dead, on]))]).toEqual([none.id, inOff.id, on.id]);
    expect((await call('POST', `/visits/${dead[0].id}/entries`, { code: '3030' })).status).toBe(404);
  });

  test('the office placing the home closes its bell; a home the office already decided never rings', async () => {
    const v = await visit(null);
    // A second home: the code stays on the visit's home alone, never the customer-wide profile.
    await trx('customer_properties').insert({
      id: randomUUID(), customer_id: v.customer_id, label: 'Second', occupancy_type: 'owner_occupied', is_primary: false,
      address_line1: '200 Synthetic Way', city: 'Lakewood Ranch', zip: '34202', active: true, address_key: randomUUID(),
    });
    expect((await call('POST', `/visits/${v.id}/entries`, { code: '4040' })).status).toBe(201);
    expect(await homeCodes(v.property_id)).toEqual(['4040']);
    expect((await placeBells(v.property_id))[0].metadata.autoCleared).toBeUndefined();
    mockStaff = admin;
    // The office finds the home under Homes not placed, marked as holding a saved code.
    const unplaced = (await call('GET', '/unplaced')).body.homes.filter((h) => h.customerId === v.customer_id);
    expect(unplaced.map((h) => [h.propertyId, h.savedCode])).toEqual([[v.property_id, true]]);
    const n = await neighborhood('Jay Hollow');
    expect((await call('PUT', `/properties/${v.property_id}/neighborhood`, { neighborhoodId: n })).status).toBe(200);
    expect((await placeBells(v.property_id))[0].metadata.autoCleared).toBe(true);

    mockStaff = tech;
    const decided = await visit(null);
    await trx('customer_properties').where({ id: decided.property_id }).update({ neighborhood_source: 'office' });
    expect((await call('POST', `/visits/${decided.id}/entries`, { code: '5050' })).status).toBe(201);
    expect(await homeCodes(decided.property_id)).toEqual(['5050']);
    expect(await placeBells(decided.property_id)).toEqual([]);
  });

  test('a technician cannot save a home code through another route\'s visit, and a visit with no known home takes none', async () => {
    const theirs = await visit(null, { technician_id: otherTech.id });
    expect((await call('POST', `/visits/${theirs.id}/entries`, { code: '6060' })).status).toBe(404);
    expect(await homeCodes(theirs.property_id)).toEqual([]);
    // Two homes and a visit stamped with neither: which home the code opens is unknown.
    const v = await visit(null);
    await trx('customer_properties').insert({
      id: randomUUID(), customer_id: v.customer_id, label: 'Second', occupancy_type: 'owner_occupied', is_primary: false,
      address_line1: '200 Synthetic Way', city: 'Lakewood Ranch', zip: '34202', active: true, address_key: randomUUID(),
    });
    await trx('scheduled_services').where({ id: v.id }).update({ property_id: null });
    const r = await call('POST', `/visits/${v.id}/entries`, { code: '6060' });
    expect([r.status, r.body.code]).toEqual([409, 'no_neighborhood']);
    expect((await gateActionVisitIds(trx, [{ ...v, property_id: null }])).size).toBe(0);
  });

  test('a gate write gives way to another writer: it retries a lock wait, then answers busy', async () => {
    const n = await neighborhood('Kestrel Cove');
    const v = await visit(n);
    // The connection the route sees, with its first transactions refused the
    // way Postgres refuses a lock wait past lock_timeout.
    const refuseFirst = (count) => {
      const real = trx;
      let left = count;
      const flaky = (...args) => real(...args);
      flaky.raw = (...args) => real.raw(...args);
      flaky.transaction = (...args) => {
        if (left > 0) {
          left -= 1;
          return Promise.reject(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }));
        }
        return real.transaction(...args);
      };
      mockConnection = flaky;
    };
    refuseFirst(2);
    expect((await call('POST', `/visits/${v.id}/entries`, { code: '6060' })).status).toBe(201);
    expect(mockEmit).toHaveBeenCalledTimes(1);
    refuseFirst(3);
    expect(await call('POST', `/visits/${v.id}/entries`, { code: '7070' }))
      .toEqual({ status: 503, body: { error: 'That stop is busy right now. Try again in a moment.', code: 'busy' } });
    mockConnection = trx;
    expect((await rows(n)).map((r) => r.code)).toEqual(['6060']);
    expect(mockEmit).toHaveBeenCalledTimes(1);
  });

  test('a code must be a keypad code', async () => {
    const n = await neighborhood('Jasmine Key');
    const v = await visit(n);
    for (const body of [{}, { code: '' }, { code: 'call the guard' }, { code: '12' }, { code: 123456 }, { code: '4040', gateLabel: 7 }]) {
      expect((await call('POST', `/visits/${v.id}/entries`, body)).status).toBe(400);
    }
    expect(await rows(n)).toEqual([]);
    const r = await call('POST', `/visits/${v.id}/entries`, { code: '4040', gateLabel: ' Back gate ' });
    expect(r.status).toBe(201);
    expect((await rows(n))[0]).toMatchObject({ code: '4040', gate_label: 'Back gate' });
  });

  // A home linked from the customer's own words (neighborhood_source 'caller')
  // is kept out of the shared directory until the county or the office confirms it.
  describe('a caller-linked home', () => {
    const callerVisit = async (n) => {
      const v = await visit(n);
      await trx('customer_properties').where({ id: v.property_id }).update({ neighborhood_source: 'caller' });
      return v;
    };

    test('its visit gets no directory entries, and a code a tech adds there stays on the home, never in the directory', async () => {
      const n = await neighborhood('Caller Glen');
      const id = await entry(n, { code: '1111' });
      const v = await callerVisit(n);
      expect((await neighborhoodGateEntriesForVisits(trx, [v])).size).toBe(0);
      const add = await call('POST', `/visits/${v.id}/entries`, { code: '2222' });
      expect([add.status, add.body.scope]).toEqual([201, 'home']);
      expect((await wrong(v.id, id)).status).toBeGreaterThanOrEqual(400);
      expect((await rows(n)).map((e) => [e.code, e.status])).toEqual([['1111', 'active']]);
    });

    test('after the office confirms the link (the existing pick), the same visit reads and writes the directory', async () => {
      const n = await neighborhood('Confirmed Glen');
      await entry(n, { code: '1111' });
      const v = await callerVisit(n);
      mockStaff = admin;
      const confirmed = await call('PUT', `/properties/${v.property_id}/neighborhood`, { neighborhoodId: n });
      expect(confirmed.status).toBe(200);
      expect(await trx('customer_properties').where({ id: v.property_id }).first()).toMatchObject({ neighborhood_id: n, neighborhood_source: 'office' });
      mockStaff = tech;
      expect((await neighborhoodGateEntriesForVisits(trx, [v])).get(v.id).map((e) => e.code)).toEqual(['1111']);
      expect([...(await gateActionVisitIds(trx, [v]))]).toEqual([v.id]);
      expect((await call('POST', `/visits/${v.id}/entries`, { code: '2222' })).status).toBe(201);
    });

    test('the office view of a caller-linked property names the neighborhood but lists none of its entries', async () => {
      const n = await neighborhood('View Glen');
      await entry(n, { code: '1111' });
      const v = await callerVisit(n);
      mockStaff = admin;
      const view = await call('GET', `/customers/${v.customer_id}/properties`);
      expect(view.status).toBe(200);
      expect(view.body.properties[0]).toMatchObject({ neighborhood: { name: 'View Glen' }, neighborhoodSource: 'caller', entries: [] });
    });
  });

  // ---- a technician's Gates tab (owner 2026-12-27) ----
  const mine = async (query = '') => (await call('GET', `/mine${query}`)).body.neighborhoods;
  const bells = (entryId) => trx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`gate-code-by-tech:${entryId}`]);

  test('Gates lists the neighborhoods of their stops they may read codes for now, and no homes', async () => {
    const here = await neighborhood('Alder Run');
    await entry(here);
    await entry(here, { code: null, access_type: 'instructions', instructions: 'Synthetic unconfirmed words', status: 'needs_confirm', gate_label: 'Side' });
    await entry(here, { code: '9999', status: 'retired', gate_label: 'Old' });
    await visit(here);
    const elsewhere = await neighborhood('Birch Hollow');
    await visit(elsewhere, { technician_id: otherTech.id });
    const later = await neighborhood('Cedar Later');
    await visit(later, { scheduled_date: etDateString(addETDays(new Date(), 3)) });
    const done = await neighborhood('Dogwood Done');
    await visit(done, { status: 'completed' });

    const list = await mine();
    expect(list.map((n) => n.name)).toEqual(['Alder Run']);
    expect(list[0].entries.map((e) => e.code)).toEqual(['1234']);
    expect(list[0]).not.toHaveProperty('properties');
    expect(await mine('?q=birch')).toEqual([]);
    expect(await mine(`?neighborhood=${elsewhere}`)).toEqual([]);
  });

  test('a code corrected on Gates is live, is theirs, and rings the office each time without the code', async () => {
    const n = await neighborhood('Alder Run');
    const id = await entry(n, { status: 'needs_confirm', flagged_wrong_at: new Date(), flagged_wrong_by: tech.id });
    await visit(n);
    expect((await call('PATCH', `/mine/entries/${id}`, { code: '5678', gateLabel: 'Main gate', shown: '0000' })).body.code).toBe('entry_changed');
    expect((await call('PATCH', `/mine/entries/${id}`, { code: '5678', gateLabel: 'North gate', shown: '1234' })).status).toBe(200);
    expect(await trx('neighborhood_access').where({ id }).first()).toMatchObject({
      code: '5678', gate_label: 'North gate', status: 'active', source: 'tech', source_technician_id: tech.id, flagged_wrong_at: null,
    });
    const [bell] = await bells(id);
    expect(bell).toMatchObject({ title: 'Schedule — check the gate code at Alder Run', body: 'Synthetic Tech changed a gate code.', read_at: null });
    // Its ids are random and can hold those four digits. Everything else, the link and the metadata included, must not.
    expect(withoutIds(bell)).not.toContain('5678');

    // Read, then changed again: it rings again on the same row. The office's own answer closes it.
    await bells(id).update({ read_at: new Date() });
    await call('PATCH', `/mine/entries/${id}`, { code: '6789', gateLabel: 'North gate', shown: '5678' });
    expect(await bells(id)).toEqual([expect.objectContaining({ read_at: null })]);
    mockStaff = admin;
    await call('PATCH', `/entries/${id}`, { action: 'confirm' });
    expect((await bells(id))[0].metadata.autoCleared).toBe(true);
  });

  test('a new name alone keeps the standing of the code', async () => {
    const n = await neighborhood('Alder Run');
    const id = await entry(n, { status: 'needs_confirm', last_confirmed_at: null });
    await visit(n);
    await call('PATCH', `/mine/entries/${id}`, { code: '1234', gateLabel: 'Back gate', shown: '1234' });
    expect(await trx('neighborhood_access').where({ id }).first()).toMatchObject({ gate_label: 'Back gate', status: 'needs_confirm', source: 'office', last_confirmed_at: null });
  });

  test('a correction that sends no name, or an empty one, keeps the name of the entrance', async () => {
    const n = await neighborhood('Alder Run');
    const id = await entry(n, { gate_label: 'North gate' });
    await visit(n);
    expect((await call('PATCH', `/mine/entries/${id}`, { code: '5678', shown: '1234' })).status).toBe(200);
    expect((await trx('neighborhood_access').where({ id }).first()).gate_label).toBe('North gate');
    expect((await call('PATCH', `/mine/entries/${id}`, { code: '6789', gateLabel: '  ', shown: '5678' })).status).toBe(200);
    expect(await trx('neighborhood_access').where({ id }).first()).toMatchObject({ code: '6789', gate_label: 'North gate' });
  });

  test('a code changed on Gates reaches the other open routes, and one refused does not', async () => {
    const n = await neighborhood('Cedar Run');
    const id = await entry(n);
    const { id: visitId } = await visit(n);
    mockEmit.mockClear();
    await call('PATCH', `/mine/entries/${id}`, { code: '5678', gateLabel: 'Main gate', shown: '0000' });
    expect(mockEmit).not.toHaveBeenCalled();
    await call('PATCH', `/mine/entries/${id}`, { code: '5678', gateLabel: 'Main gate', shown: '1234' });
    expect(mockEmit).toHaveBeenCalledWith(expect.objectContaining({ jobId: visitId }));
  });

  test.each([
    ['put on hold', { held_at: new Date() }],
    ['finished', { status: 'completed' }],
    ['moved to next week', { scheduled_date: new Date(Date.now() + 7 * 86400000) }],
  ])('a stop %s before the save takes its lock no longer opens the neighborhood', async (_what, change) => {
    const scope = require('../services/technician-visit-scope');
    const n = await neighborhood('Birch Run');
    const id = await entry(n);
    const { id: visitId } = await visit(n);
    const read = scope.loadTechPrimaryAccessIds;
    const holds = jest.replaceProperty(process, 'env', { ...process.env, GATE_VISIT_HOLD: 'true' });
    const race = jest.spyOn(scope, 'loadTechPrimaryAccessIds').mockImplementationOnce(async (conn, ...rest) => {
      const answer = await read(conn, ...rest);
      await conn('scheduled_services').where({ id: visitId }).update(change);
      return answer;
    });
    try {
      expect((await call('PATCH', `/mine/entries/${id}`, { code: '5678', gateLabel: 'Main gate', shown: '1234' })).status).toBe(404);
      expect((await trx('neighborhood_access').where({ id }).first()).code).toBe('1234');
    } finally { race.mockRestore(); holds.restore(); }
  });

  test('a code added on Gates: confirmed puts the others to confirm, one not seen to work does not', async () => {
    const n = await neighborhood('Alder Run');
    const old = await entry(n);
    await visit(n);
    expect((await call('POST', `/mine/${n}/entries`, { code: '1234', gateLabel: 'Copy' })).status).toBe(409);
    expect((await call('POST', `/mine/${n}/entries`, { code: '2468', gateLabel: 'Back', unconfirmed: true })).body.status).toBe('needs_confirm');
    expect((await trx('neighborhood_access').where({ id: old }).first()).status).toBe('active');
    const added = await call('POST', `/mine/${n}/entries`, { code: '1357', gateLabel: 'Front' });
    expect(added.status).toBe(201);
    expect((await trx('neighborhood_access').where({ id: old }).first()).status).toBe('needs_confirm');
    expect((await bells(added.body.id))[0].body).toBe('Synthetic Tech added a gate code.');
  });

  test('no write reaches a neighborhood off their route, or an entrance that is not a keypad', async () => {
    const theirs = await neighborhood('Alder Run');
    await visit(theirs);
    const guard = await entry(theirs, { access_type: 'guard', code: null, instructions: 'Say Waves' });
    const other = await neighborhood('Birch Hollow');
    await visit(other, { technician_id: otherTech.id });
    const id = await entry(other);
    const before = await trx('neighborhood_access').orderBy('id');
    const answers = [
      await call('PATCH', `/mine/entries/${id}`, { code: '5678', shown: '1234' }),
      await call('PATCH', `/mine/entries/${guard}`, { code: '5678', shown: '' }),
      await call('PATCH', `/mine/entries/${randomUUID()}`, { code: '5678', shown: '1234' }),
      await call('POST', `/mine/${other}/entries`, { code: '5678' }),
      await call('POST', '/mine/nonsense/entries', { code: '5678' }),
    ];
    expect(answers.map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
    expect((await call('POST', `/mine/${theirs}/entries`, { code: 'say hello' })).status).toBe(400);
    expect((await call('PATCH', `/entries/${id}`, { action: 'retire' })).status).toBe(403);
    expect(await trx('neighborhood_access').orderBy('id')).toEqual(before);
  });
});
