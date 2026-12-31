const SKIP = !process.env.DATABASE_URL;
// The day's visit list reads the homes, saved preferences and stored codes once for all stops. On the real migrated schema,
// inside one transaction that is rolled back; names and codes are synthetic.
const { randomUUID } = require('crypto');

process.env.JWT_SECRET ||= 'test-secret-test-secret-test-secret-1';
let mockDb;
let mockReads = [];
let mockUnreadable = null;
// A read that fails, whatever is chained on it.
function mockFailedRead() {
  const failed = Promise.reject(new Error('unreadable'));
  failed.catch(() => {});
  return new Proxy({}, { get: (_t, prop) => (prop in failed ? failed[prop].bind(failed) : () => mockFailedRead()) });
}
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_t, _this, args) => {
    mockReads.push(args[0]);
    return args[0] === mockUnreadable ? mockFailedRead() : mockDb(...args);
  },
  get: (_t, prop) => mockDb?.[prop],
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../models/db');
const config = require('../config');
const { etDateString, addETDays } = require('../utils/datetime-et');
const store = require('../services/property-preferences-store');
const { loadPrefsForVisit } = require('../services/call-notes-by-house');

const TABLES = ['customer_properties', 'property_preferences', 'property_preference_overrides'];
// Plain words, so only the stored list can hide them in a note.
const CODES = { neighborhood_gate_code: 'MAPLE', property_gate_code: 'OSPREY', garage_code: 'HERON', lockbox_code: 'PELICAN' };
const SECOND_HOME_CODE = 'MANATEE';
const NOTE = `Say ${Object.values(CODES).join(' or ')} or ${SECOND_HOME_CODE} at the desk`;
const ANY_CODE = new RegExp([...Object.values(CODES), SECOND_HOME_CODE].join('|'));

jest.setTimeout(60000);
(SKIP ? describe.skip : describe)('the day list reads preferences once, on PostgreSQL', () => {
  let database;
  let server;
  let techId;
  let adminId;
  const realFetch = global.fetch;
  // Outside the visit window (yesterday to tomorrow) a technician sees no codes.
  const day = etDateString(addETDays(new Date(), 3));

  const insertId = async (table, fields) => (await mockDb(table).insert(fields).returning('id'))[0].id;
  const addCustomer = (name) => insertId('customers', {
    first_name: 'Pat', last_name: name, phone: '+15555550100', address_line1: `1 ${name} St`, city: 'Bradenton', state: 'FL', zip: '34205',
  });
  const addHome = (customerId, line1, fields = {}) => insertId('customer_properties', {
    customer_id: customerId, address_line1: line1, address_key: line1, city: 'Bradenton', state: 'FL', zip: '34205', active: true, ...fields,
  });
  const addPrefs = (customerId, fields = {}) => mockDb('property_preferences').insert({ customer_id: customerId, ...CODES, ...fields })
    .onConflict('customer_id').merge();
  const addVisit = (customerId, propertyId, technicianId = techId) => insertId('scheduled_services', {
    customer_id: customerId, property_id: propertyId, technician_id: technicianId, scheduled_date: day, service_type: 'Lawn Care Service', status: 'confirmed', notes: NOTE,
  });
  // One customer with a second home that keeps its own code, and a stop at each.
  const addTwoHomes = async (name, technicianId) => {
    const customerId = await addCustomer(name);
    const first = await addHome(customerId, `1 ${name} St`, { is_primary: true });
    const second = await addHome(customerId, `2 ${name} St`);
    await addPrefs(customerId, { access_notes: 'Side gate sticks\n[call 2026-08-05] key under the pot' });
    await mockDb('property_preference_overrides').insert({ customer_id: customerId, property_id: second, overrides: JSON.stringify({ garage_code: SECOND_HOME_CODE }) });
    await addVisit(customerId, first, technicianId);
    await addVisit(customerId, second, technicianId);
    return customerId;
  };
  const list = async (staffId, role, headers = {}) => {
    const token = jwt.sign({ type: 'access', tokenVersion: 1, technicianId: staffId, role }, config.jwt.secret, { expiresIn: '1h' });
    mockReads = [];
    const res = await realFetch(`http://127.0.0.1:${server.address().port}/?date=${day}`, { headers: { authorization: `Bearer ${token}`, ...headers } });
    return { status: res.status, text: await res.text() };
  };
  const readsOf = (table) => mockReads.filter((name) => name === table).length;

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    global.fetch = async () => { throw new Error('no outside calls'); };
    const app = express();
    app.use(require('../routes/admin-schedule'));
    app.use((err, req, res, next) => res.status(500).json({ error: 'failed' }));
    server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  });
  afterAll(async () => {
    global.fetch = realFetch;
    await new Promise((ok) => { server.close(ok); });
    await database.destroy();
  });
  beforeEach(async () => {
    mockUnreadable = null;
    mockDb = await database.transaction();
    const staff = { employment_status: 'active', auth_token_version: 1 };
    techId = await insertId('technicians', { name: 'Ada Example', role: 'technician', email: `${randomUUID()}@example.invalid`, ...staff });
    adminId = await insertId('technicians', { name: 'Bo Example', role: 'admin', email: `${randomUUID()}@example.invalid`, ...staff });
  });
  afterEach(() => mockDb.rollback());

  test('each stop gets what the one-visit readers answer', async () => {
    const twoHomes = await addTwoHomes('Alder');
    const plainHome = await addCustomer('Birch');
    await addHome(plainHome, '1 Birch St', { is_primary: true });
    await addPrefs(plainHome, { access_notes: '[call 2026-08-05] key under the pot' });
    const nothingSaved = await addCustomer('Cedar');
    const bareSecond = await addHome(nothingSaved, '2 Cedar St');
    await addHome(nothingSaved, '1 Cedar St', { is_primary: true });
    const goneHome = await addHome(plainHome, '9 Birch St', { active: false });
    for (const [customerId, propertyId] of [[plainHome, null], [plainHome, goneHome], [nothingSaved, null], [nothingSaved, bareSecond], [twoHomes, null], [null, null]]) {
      await addVisit(customerId, propertyId);
    }
    const visits = await mockDb('scheduled_services').where({ scheduled_date: day, technician_id: techId });
    expect(visits).toHaveLength(8);
    const answers = await store.readDayPreferences(db, visits, { withCodeSources: true });
    for (const visit of visits) {
      const effective = await store.readEffectivePreferences(db, visit.customer_id, visit.property_id);
      const sources = await store.readAllCustomerAccessCodeSources(db, visit.customer_id);
      const answer = answers.get(visit.id);
      expect(answer.effective).toEqual(effective);
      expect(answer.prefs).toEqual(await loadPrefsForVisit(db, effective.prefs || null));
      const codesOf = (rows) => rows.map((row) => Object.keys(CODES).map((field) => row[field] ?? null));
      expect(codesOf(answer.codeSources)).toEqual(codesOf(sources));
    }
  });

  test('a technician never gets a stored code in a note, and neither does an admin in Field view', async () => {
    await addTwoHomes('Alder');
    await addTwoHomes('Birch', adminId);
    for (const answer of [await list(techId, 'technician'), await list(adminId, 'admin', { 'x-waves-field-view': 'technician' })]) {
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text).services).toHaveLength(2);
      expect(answer.text).toContain('[redacted]');
      expect(answer.text).not.toMatch(ANY_CODE);
    }
    const office = await list(adminId, 'admin');
    expect(JSON.parse(office.text).services[0].notes).toBe(NOTE);
  });

  test.each(TABLES)('%s unreadable: a technician gets no list, never a note with its codes showing', async (table) => {
    await addTwoHomes('Alder');
    mockUnreadable = table;
    const answer = await list(techId, 'technician');
    expect(answer.text).not.toMatch(ANY_CODE);
    expect(answer.status).toBe(500);
  });

  test('more stops add no reads', async () => {
    await addTwoHomes('Alder');
    const countsFor = async (...who) => { expect((await list(...who)).status).toBe(200); return TABLES.map(readsOf); };
    const [techBefore, officeBefore] = [await countsFor(techId, 'technician'), await countsFor(adminId, 'admin')];
    expect(techBefore.slice(1)).toEqual([1, 1]);
    for (const name of ['Birch', 'Cedar', 'Dogwood']) await addTwoHomes(name);
    expect(await countsFor(techId, 'technician')).toEqual(techBefore);
    expect(await countsFor(adminId, 'admin')).toEqual(officeBefore);
  });

  test('the office reads second-home overrides only when a stop is at a second home', async () => {
    const customerId = await addCustomer('Alder');
    await addVisit(customerId, await addHome(customerId, '1 Alder St', { is_primary: true }));
    mockUnreadable = 'property_preference_overrides';
    expect((await list(adminId, 'admin')).status).toBe(200);
    expect(readsOf('property_preference_overrides')).toBe(0);
  });
});
