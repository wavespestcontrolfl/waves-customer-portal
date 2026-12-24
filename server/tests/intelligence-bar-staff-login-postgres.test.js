/**
 * IB staff_login through the real bar routes, card store and Staff page handlers on a real Postgres (owner ruling
 * 2026-12-24). Self-skips without DATABASE_URL. Only the model is scripted. Synthetic staff, deleted afterwards.
 */
const crypto = require('crypto');
const mockModel = jest.fn();
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create: mockModel } })));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const suite = process.env.DATABASE_URL ? describe : describe.skip;
jest.setTimeout(60000);

suite('staff_login on real Postgres', () => {
  const originalEnv = { ...process.env };
  const tag = crypto.randomUUID().slice(0, 8);
  const at = (name) => `${name}.${tag}@staff.example.test`;
  const made = [];
  let db; let server; let origin; let owner; let office;

  const person = async (name, extra = {}) => {
    const [row] = await db('technicians').insert({ name: `${name} T${tag}`, email: at(name.toLowerCase()), role: 'technician', employment_status: 'active', active: true, auth_token_version: 1, ...extra }).returning('*');
    made.push(row.id);
    return row;
  };
  const row = (id) => db('technicians').where({ id }).first();
  const tokenFor = (staff) => require('jsonwebtoken').sign({ type: 'access', tokenVersion: 1, technicianId: staff.id }, process.env.JWT_SECRET, { expiresIn: '1h' });
  async function api(path, body, staff = owner) {
    const response = await fetch(`${origin}/api/admin/intelligence-bar${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${tokenFor(staff)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  // The operator says `prompt`; the scripted model answers it with one staff_login call. { card, told }: the card, and what the model was told.
  async function ask(input, prompt, { staff = owner, ...extra } = {}) {
    mockModel.mockReset();
    mockModel.mockResolvedValueOnce({ content: [{ type: 'tool_use', name: 'discover_capabilities', input: { query: 'staff login turn off add technician change email' }, id: 'find' }], usage: {} })
      .mockResolvedValueOnce({ content: [{ type: 'tool_use', name: 'staff_login', input, id: 'call' }], usage: {} })
      .mockResolvedValue({ content: [{ type: 'text', text: 'Done.' }], usage: {} });
    const { status, body } = await api('/query', { prompt, context: 'dashboard', session_id: crypto.randomUUID(), request_key: crypto.randomUUID(), pageData: { route: '/admin' }, ...extra }, staff);
    expect(status).toBe(200);
    return { card: body.pendingActions?.[0] || null, told: JSON.stringify(mockModel.mock.calls.at(-1)[0].messages) };
  }
  const confirm = (card, staff) => api('/confirm-action', { pending_action_id: card.id, contract_hash: card.contract_hash }, staff);
  const today = () => require('../utils/datetime-et').etDateString(new Date());
  const periods = async (id) => (await db('technician_employment_periods').where({ technician_id: id }).orderBy('started_on')
    .select(db.raw("to_char(started_on, 'YYYY-MM-DD') as s"), db.raw("to_char(ended_on, 'YYYY-MM-DD') as e"))).map((r) => [r.s, r.e]);
  // Until some request on this database is held up behind an open change.
  const untilBlocked = async () => {
    for (let i = 0; i < 100; i++) {
      const { rows } = await db.raw("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      if (rows.length) return;
      await new Promise((done) => { setTimeout(done, 50); });
    }
    throw new Error('Nothing waited');
  };
  const words = (card) => card.contract.effects.map((effect) => effect.label).join('\n');

  beforeAll(async () => {
    Object.assign(process.env, {
      NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ANTHROPIC_API_KEY: 'scripted-model-only', GATE_IB_PLATFORM: 'true',
      GATE_IB_STAFF_LOGINS: 'true', GATE_IB_THREADS: 'false', GATE_IB_WRITES_DISABLED: 'false', GATE_IB_OWNER_DIRECT: 'true', IB_FULL_ACCESS_EMAILS: at('owner'),
    });
    db = require('../models/db');
    owner = await person('Owner', { role: 'admin' });
    office = await person('Office', { role: 'admin' });
    const app = require('express')();
    app.use(require('express').json());
    app.use('/api/admin/intelligence-bar', require('../routes/admin-intelligence-bar'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = await new Promise((done) => { const running = app.listen(0, '127.0.0.1', () => done(running)); });
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise((done) => { server.close(done); });
    if (db) {
      made.push(...(await db('technicians').where('email', 'like', `%${tag}%`).select('id')).map((r) => r.id));
      await db('technician_employment_periods').whereIn('technician_id', made).del();
      await db('scheduled_services').whereIn('technician_id', made).del();
      await db('customers').where({ email: at('customer') }).del();
      await db('technicians').whereIn('id', made).del();
      await db.destroy();
    }
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  });

  test('a typed address makes a card, and Confirm changes the login; a spoken or altered one makes none', async () => {
    const sam = await person('Sam', { password_hash: 'x' });
    const next = at('sam.new');
    const input = { action: 'change_email', staff_id: sam.id, email: next };
    // Spoken; typed without the address; typed with a different one; an address that only contains the typed one.
    for (const [prompt, extra, email] of [
      [`Change Sam's email to ${next}`, { dictation_used: true }, next],
      ['Change Sam’s email to the new one', {}, next],
      [`Change Sam's email to ${at('sam.now')}`, {}, next],
      [`Change Sam's email to x${next}`, {}, next],
    ]) {
      const { card, told } = await ask({ ...input, email }, prompt, extra);
      expect(card).toBeNull();
      expect(told).toContain('email_not_typed');
    }
    expect((await row(sam.id)).email).toBe(sam.email);

    const { card } = await ask(input, `Change Sam's email to ${next.toUpperCase()}.`);
    expect(words(card)).toContain(`Signs in with: ${next}`);
    expect(words(card)).toContain(`Instead of: ${sam.email}`);
    expect(words(card)).toContain('Their password stays the same');
    expect((await row(sam.id)).email).toBe(sam.email); // A card, never owner-direct.
    expect((await confirm(card)).body).toMatchObject({ success: true, outcome: 'completed' });
    expect(await row(sam.id)).toMatchObject({ email: next, auth_token_version: 2, password_hash: 'x', role: 'technician' });
  });

  test('adds a technician with no office access, once', async () => {
    const email = at('new.hire');
    const { card } = await ask({ action: 'add', new_name: `Robin T${tag}`, email }, `Add a technician Robin T${tag}, ${email}`);
    expect(words(card)).toContain('They are added as a technician, not an office admin');
    expect(await db('technicians').where({ email }).first()).toBeUndefined();
    expect((await confirm(card)).body).toMatchObject({ success: true });
    expect(await db('technicians').where({ email })).toEqual([expect.objectContaining({ name: `Robin T${tag}`, role: 'technician', employment_status: 'active', field_dispatchable: false, can_move_visits: false, can_manage_billing: false, password_hash: null })]);
    expect((await ask({ action: 'add', new_name: `robin  t${tag}`, email: at('other') }, `Add Robin T${tag} ${at('other')}`)).told).toContain('already_on_staff');
    expect((await ask({ action: 'add', new_name: `Other T${tag}`, email }, `Add Other T${tag} ${email}`)).told).toContain('email_in_use');
  });

  test('turns a login off and back on, saying what goes with it; the words may be spoken', async () => {
    const lee = await person('Lee', { field_dispatchable: true });
    const [customer] = await db('customers').insert({ first_name: 'Pat', last_name: 'Tester', phone: '+19415550188', email: at('customer') }).returning('id');
    await db('scheduled_services').insert({ customer_id: customer.id, technician_id: lee.id, scheduled_date: '2099-01-05', service_type: 'Pest Control', status: 'pending' });
    const off = await ask({ action: 'turn_off', person: lee.name }, `Turn off ${lee.name}'s login`, { dictation_used: true });
    expect(words(off.card)).toContain(`Records ${today()} as their last day of employment`);
    expect(words(off.card)).toContain('1 visit from 2099-01-05 on stays assigned to them');
    expect((await confirm(off.card)).body).toMatchObject({ success: true });
    expect(await row(lee.id)).toMatchObject({ active: false, employment_status: 'inactive', auth_token_version: 2 });
    expect(await db('scheduled_services').where({ technician_id: lee.id })).toHaveLength(1);
    expect((await ask({ action: 'turn_off', staff_id: lee.id }, 'Turn it off')).told).toContain('no_change');

    const on = await ask({ action: 'turn_on', staff_id: lee.id }, 'Turn Lee back on');
    expect(words(on.card)).toContain(`Records ${today()} as the start of a new period of employment`);
    expect(await periods(lee.id)).toEqual([[today(), today()]]); // The card's own look at the dates saved nothing.
    expect((await confirm(on.card)).body).toMatchObject({ success: true });
    expect(await row(lee.id)).toMatchObject({ active: true, employment_status: 'active' });
  });

  test('a login that changed after the card was shown is left alone', async () => {
    const kim = await person('Kim');
    const { card } = await ask({ action: 'turn_off', staff_id: kim.id }, 'Turn off Kim');
    await db('technicians').where({ id: kim.id }).update({ role: 'admin' });
    expect((await confirm(card)).status).toBe(409);
    expect(await row(kim.id)).toMatchObject({ active: true });
  });

  test('the card names the employment dates payroll will record, and a change to them stops it', async () => {
    const mo = await person('Mo', { hire_date: '2026-01-05', paid_week_minimum_last_day: '2026-12-11' });
    await db('technician_employment_periods').insert({ technician_id: mo.id, started_on: '2026-01-05' });
    const old = await ask({ action: 'turn_off', staff_id: mo.id }, 'Turn off Mo');
    expect(words(old.card)).toContain('Records 2026-12-11 as their last day of employment');
    expect(await periods(mo.id)).toEqual([['2026-01-05', null]]);
    await db('technicians').where({ id: mo.id }).update({ paid_week_minimum_last_day: '2026-12-18' });
    expect((await confirm(old.card)).status).toBe(409);
    const { card } = await ask({ action: 'turn_off', staff_id: mo.id }, 'Turn off Mo');
    expect((await confirm(card)).body).toMatchObject({ success: true });
    expect(await periods(mo.id)).toEqual([['2026-01-05', '2026-12-18']]);

    await db('technicians').where({ id: mo.id }).update({ hire_date: '2099-02-01' });
    const on = await ask({ action: 'turn_on', staff_id: mo.id }, 'Turn on Mo');
    expect(words(on.card)).toContain('Records 2099-02-01 as the start of a new period of employment');
    expect((await confirm(on.card)).body).toMatchObject({ success: true });
    expect(words((await ask({ action: 'turn_off', staff_id: mo.id }, 'Turn off Mo')).card)).toContain('Cancels their start date, which has not come yet');
  });

  test('a Staff page change still being saved when Confirm is pressed is not overwritten', async () => {
    const vi = await person('Vi', { active: false, employment_status: 'inactive' });
    const { card } = await ask({ action: 'turn_on', staff_id: vi.id }, 'Turn on Vi');
    const other = await db.transaction();
    await other('technicians').where({ id: vi.id }).update({ role: 'admin' });
    const pressed = confirm(card);
    await untilBlocked();
    await other.commit();
    expect((await pressed).body.success).not.toBe(true);
    expect(await row(vi.id)).toMatchObject({ active: false, role: 'admin' });
  });

  test('preparing a card waits for a Staff page save instead of deadlocking with it', async () => {
    const al = await person('Al', { hire_date: '2026-01-05' });
    await db('technician_employment_periods').insert({ technician_id: al.id, started_on: '2026-01-05' });
    const save = await db.transaction();
    await require('../services/payroll-lock').lockPayrollMutations(save);
    await require('../utils/staff-identity').lockStaffIdentityWrites(save);
    const asked = ask({ action: 'turn_off', staff_id: al.id }, 'Turn off Al');
    await untilBlocked();
    // The card holds nothing the save needs, so the save goes through.
    await save('technician_employment_periods').where({ technician_id: al.id }).update({ started_on: '2026-01-06' });
    await save.commit();
    expect(words((await asked).card)).toContain(`Records ${today()} as their last day of employment`);
    expect(await periods(al.id)).toEqual([['2026-01-06', null]]);
  });

  test('the owner login, an owner address, your own login, a clocked-in person and a future hire are refused', async () => {
    const jo = await person('Jo');
    const soon = await person('Soon', { employment_status: 'prospective', active: false });
    await db('time_entries').insert({ technician_id: jo.id, status: 'active', entry_type: 'shift', staff_write_generation: 2, clock_in: new Date() });
    for (const [input, code] of [
      [{ action: 'turn_off', staff_id: owner.id }, 'owner_login'],
      [{ action: 'change_email', staff_id: jo.id, email: at('owner') }, 'owner_login'],
      [{ action: 'turn_off', staff_id: jo.id }, 'clocked_in'],
      [{ action: 'turn_on', staff_id: soon.id }, 'not_hired'],
      [{ action: 'turn_off', person: `T${tag}` }, 'choose_person'],
      [{ action: 'turn_off', person: 'Nobody' }, 'choose_person'],
    ]) {
      const { card, told } = await ask(input, `Do it ${at('owner')}`);
      expect(card).toBeNull();
      expect(told).toContain(code);
    }
    await db('time_entries').where({ technician_id: jo.id }).del();
  });

  test('another admin login never gets the tool, and cannot press the owner’s card', async () => {
    const ray = await person('Ray');
    const { card } = await ask({ action: 'turn_off', staff_id: ray.id }, 'Turn off Ray', { staff: office });
    expect(card).toBeNull();
    const mine = await ask({ action: 'turn_off', staff_id: ray.id }, 'Turn off Ray');
    expect((await confirm(mine.card, office)).body.success).not.toBe(true);
    expect(await row(ray.id)).toMatchObject({ active: true });
  });
});
