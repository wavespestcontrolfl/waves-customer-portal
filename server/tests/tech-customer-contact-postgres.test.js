// Real migrated PostgreSQL, synthetic committed records removed afterwards. A technician corrects the name, phone, email or address of a
// customer on their route through the real route and the office's real save (owner 2026-12-26).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const express = require('express');
const { etDateString } = require('../utils/datetime-et');

jest.setTimeout(60000);

postgres('a technician corrects a customer record against migrated PostgreSQL', () => {
  let db;
  const made = { customers: [], technicians: [], accounts: [] };

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    db = require('../models/db');
  });
  afterAll(async () => {
    await db('notifications').whereRaw("metadata->'subject'->>'id' = ANY(?)", [made.customers]).del();
    await db('scheduled_services').whereIn('customer_id', made.customers).del();
    await db('customers').whereIn('id', made.customers).del();
    await db('customer_accounts').whereIn('id', made.accounts).del();
    await db('technicians').whereIn('id', made.technicians).del();
    await db.destroy();
  });

  const number = () => testPhone();
  async function customer(fields = {}) {
    const id = randomUUID();
    made.customers.push(id);
    return (await db('customers').insert({ id, first_name: 'Synthetic', last_name: 'Contact', phone: number(), email: `${id}@example.invalid`, address_line1: '1 Test Way', ...fields }).returning('*'))[0];
  }
  async function onRoute(row) {
    const id = randomUUID();
    [mockStaff] = await db('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role: 'technician' }).returning('*');
    made.technicians.push(id);
    await db('scheduled_services').insert({ customer_id: row.id, technician_id: id, scheduled_date: etDateString(), service_type: 'Pest Control', status: 'confirmed' });
  }
  async function put(path, body) {
    const app = express();
    app.use(express.json());
    app.use('/customers', require('../routes/admin-customers'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/customers${path}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    } finally { await new Promise((resolve) => { server.close(resolve); }); }
  }
  const stored = (id) => db('customers').where({ id }).first();
  const bells = (id) => db('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->'subject'->>'id' = ?", [id]);
  async function bell(id) {
    for (let tries = 0; tries < 200; tries += 1) {
      const rows = await bells(id);
      if (rows.length) return rows;
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    return [];
  }

  test('saves the phone and email the way the office does, nothing else, and tells the admins both values', async () => {
    const row = await customer();
    await onRoute(row);
    const phone = number();
    const email = `new-${row.id}@example.invalid`;
    const saved = await put(`/${row.id}/contact`, {
      phone: `(${phone.slice(2, 5)}) ${phone.slice(5, 8)}-${phone.slice(8)}`, email: email.toUpperCase(), monthlyRate: 1, active: false, state: 'GA', waveguardTier: 'Gold', payerId: 1,
    });
    expect(saved).toEqual({ status: 200, body: { success: true } });
    expect(await stored(row.id)).toMatchObject({ phone, email, first_name: 'Synthetic', active: row.active, address_line1: '1 Test Way', state: row.state, waveguard_tier: row.waveguard_tier, payer_id: row.payer_id, monthly_rate: row.monthly_rate });
    const [note, ...more] = await bell(row.id);
    expect(more).toEqual([]);
    expect(note.title).toBe("Customers — check Synthetic Contact's new phone and email");
    expect(note.detail).toContain(`Phone: ${row.phone} to ${phone}.`);
  });

  test('saves a corrected name and address, on the main home too, and tells the admins each change', async () => {
    const row = await customer({ address_line2: 'Apt 4', city: 'Bradenton', state: 'FL', zip: '34205' });
    await db('customer_properties').insert({ customer_id: row.id, is_primary: true, active: true, address_line1: '1 Test Way', address_line2: 'Apt 4', city: 'Bradenton', state: 'FL', zip: '34205' });
    await onRoute(row);
    expect(await put(`/${row.id}/contact`, { lastName: 'Married', addressLine1: '22 New Rd', addressLine2: '', city: 'Venice', zip: '34285' })).toEqual({ status: 200, body: { success: true } });
    const home = { address_line1: '22 New Rd', address_line2: null, city: 'Venice', zip: '34285' };
    expect(await stored(row.id)).toMatchObject({ first_name: 'Synthetic', last_name: 'Married', phone: row.phone, ...home });
    expect(await db('customer_properties').where({ customer_id: row.id, is_primary: true }).first()).toMatchObject(home);
    const [note] = await bell(row.id);
    expect(note.title).toBe("Customers — check Synthetic Married's new name and address");
    expect(note.detail).toContain('Last name: Contact to Married. Address: 1 Test Way to 22 New Rd. Unit: Apt 4 to none. City: Bradenton to Venice. ZIP code: 34205 to 34285.');
  });

  test('the bell reports what this save changed, not another save that landed at the same moment', async () => {
    const row = await customer();
    await onRoute(row);
    const req = { params: { id: row.id }, body: { phone: number() }, technician: mockStaff, technicianId: mockStaff.id, techRole: 'technician' };
    const { phone } = req.body;
    // The office saves another number right after this save commits and before the bell is written.
    const save = async (request, res) => {
      request.committedSave = { before: row, after: { ...row, phone } };
      await db('customers').where({ id: row.id }).update({ phone: number() });
      res.json({ success: true });
    };
    await require('../services/tech-customer-contact').saveContact(req, { json: () => {} }, null, { save, isEmailLike: () => true });
    expect((await bell(row.id))[0].detail).toContain(`Phone: ${row.phone} to ${phone}.`);
  });

  test('a customer off their route is refused, and the full edit stays with the office', async () => {
    const mine = await customer();
    const other = await customer();
    await onRoute(mine);
    expect((await put(`/${other.id}/contact`, { phone: number() })).status).toBe(403);
    expect((await put(`/${mine.id}`, { phone: number() })).status).toBe(403);
    expect([(await stored(other.id)).phone, (await stored(mine.id)).phone]).toEqual([other.phone, mine.phone]);
  });

  test("another customer's number is refused without naming that customer", async () => {
    const mine = await customer();
    const other = await customer({ first_name: 'Private', last_name: 'Neighbor' });
    await onRoute(mine);
    expect(await put(`/${mine.id}/contact`, { phone: other.phone })).toEqual({ status: 409, body: { error: 'Another customer has that phone. Ask the office.' } });
    expect((await stored(mine.id)).phone).toBe(mine.phone);
  });

  test('with a second active home on the account, only the office changes the phone; the email stays open', async () => {
    const accountId = randomUUID();
    made.accounts.push(accountId);
    await db('customer_accounts').insert({ id: accountId, first_name: 'Synthetic' });
    const mine = await customer({ account_id: accountId, active: true });
    const second = await customer({ account_id: accountId, active: true, address_line1: '2 Test Way' });
    await onRoute(mine);
    const refusal = { status: 409, body: { error: 'This customer has more than one home. Ask the office to change the phone.' } };
    expect(await put(`/${mine.id}/contact`, { phone: number() })).toEqual(refusal);
    // Digits in front of the number they have are not the same number.
    expect(await put(`/${mine.id}/contact`, { phone: `44${mine.phone.slice(2)}` })).toEqual(refusal);
    // The number as it will be saved is what counts: this one, sent back as stored, would be saved as another.
    await db('customers').where({ id: mine.id }).update({ phone: '+4740000000' });
    expect(await put(`/${mine.id}/contact`, { phone: '+4740000000' })).toEqual(refusal);
    await db('customers').where({ id: mine.id }).update({ phone: mine.phone });
    // Nothing of a refused save is kept, the email in it included.
    expect(await put(`/${mine.id}/contact`, { phone: number(), email: `both-${mine.id}@example.invalid` })).toEqual(refusal);
    expect(await stored(mine.id)).toMatchObject({ phone: mine.phone, email: mine.email });
    expect(await bells(mine.id)).toEqual([]);

    // The email alone, also beside the number they already have, however it is typed.
    const email = `new-${mine.id}@example.invalid`;
    const typed = `(${mine.phone.slice(2, 5)}) ${mine.phone.slice(5, 8)}-${mine.phone.slice(8)}`;
    expect(await put(`/${mine.id}/contact`, { phone: typed, email })).toEqual({ status: 200, body: { success: true } });
    expect(await stored(mine.id)).toMatchObject({ phone: mine.phone, email });

    // The office still changes it.
    mockStaff = { ...mockStaff, role: 'admin' };
    const byOffice = number();
    expect((await put(`/${mine.id}`, { phone: byOffice })).status).toBe(200);
    expect((await stored(mine.id)).phone).toBe(byOffice);

    // A closed or deleted second home does not count.
    mockStaff = { ...mockStaff, role: 'technician' };
    for (const gone of [{ active: false }, { active: true, deleted_at: new Date() }]) {
      await db('customers').where({ id: second.id }).update(gone);
      expect((await put(`/${mine.id}/contact`, { phone: number() })).status).toBe(200);
    }

    // Two homes kept on one profile count the same.
    const home = (line, primary) => db('customer_properties').insert({ customer_id: mine.id, address_line1: line, city: 'Bradenton', zip: '34211', is_primary: primary, address_key: randomUUID() });
    await db('customer_properties').where({ customer_id: mine.id }).del();
    await home('1 Test Way', true);
    expect((await put(`/${mine.id}/contact`, { phone: number() })).status).toBe(200);
    await home('3 Test Way', false);
    expect(await put(`/${mine.id}/contact`, { phone: number() })).toEqual(refusal);
  });

  test('two homes count when the first one carries no account id of its own', async () => {
    const mine = await customer({ account_id: null, active: true });
    made.accounts.push(mine.id);
    await db('customer_accounts').insert({ id: mine.id, first_name: 'Synthetic' });
    const second = await customer({ account_id: mine.id, active: true, address_line1: '2 Test Way' });
    for (const home of [mine, second]) {
      await onRoute(home);
      expect((await put(`/${home.id}/contact`, { phone: number() })).body.error).toMatch(/more than one home/);
      expect((await stored(home.id)).phone).toBe(home.phone);
    }
  });

  test('a phone is not saved while a second home is being added', async () => {
    const accountId = randomUUID();
    made.accounts.push(accountId);
    await db('customer_accounts').insert({ id: accountId, first_name: 'Synthetic' });
    const mine = await customer({ account_id: accountId, active: true });
    await onRoute(mine);
    const adding = await db.transaction();
    try {
      // The lock a new home takes on the customer its phone matched.
      await require('../utils/customer-comms-lock').lockCustomerComms(adding, mine.id);
      expect(await put(`/${mine.id}/contact`, { phone: number() })).toEqual({ status: 409, body: { error: 'This customer is being updated. Try again in a moment.' } });
      const id = randomUUID();
      made.customers.push(id);
      await adding('customers').insert({ id, account_id: accountId, active: true, first_name: 'Synthetic', last_name: 'Contact', phone: mine.phone, address_line1: '2 Test Way' });
    } finally { await adding.commit(); }
    expect((await put(`/${mine.id}/contact`, { phone: number() })).body.error).toMatch(/more than one home/);
    expect((await stored(mine.id)).phone).toBe(mine.phone);
  });

  test.each([[{}], [{ phone: '' }], [{ email: ' ' }], [{ email: 'nobody' }], [{ phone: '12' }], [{ phone: { a: 1 } }],
    [{ firstName: ' ' }], [{ addressLine1: '' }], [{ addressLine2: null }], [{ zip: '3428' }], [{ city: 'x'.repeat(201) }]])('refuses %j and changes nothing', async (body) => {
    const row = await customer();
    await onRoute(row);
    expect((await put(`/${row.id}/contact`, body)).status).toBe(400);
    expect(await stored(row.id)).toMatchObject({ phone: row.phone, email: row.email });
    expect(await bells(row.id)).toEqual([]);
  });
});
