// The check engine bell end to end on real PostgreSQL: a Bouncie post in, the admin bell rows out.
// Synthetic tracker, VIN and truck only; every row is made here and removed after.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const express = require('express');

postgres('check engine light on PostgreSQL', () => {
  const tag = randomUUID().slice(0, 8);
  const IMEI = `imei-${tag}`;
  const VIN = `VINSYNTH${tag}`.toUpperCase();
  const SECRET = 'synthetic-secret';
  const saved = { secret: process.env.BOUNCIE_WEBHOOK_SECRET, mode: process.env.BOUNCIE_WEBHOOK_VERIFICATION };
  let db;
  let server;
  let truckId;
  let compose;
  let note;
  let minute = 0;

  beforeAll(async () => {
    process.env.BOUNCIE_WEBHOOK_SECRET = SECRET;
    db = require('../models/db');
    compose = require('../services/admin-alert-compose');
    const app = express().use(express.json()).use('/hook', require('../routes/webhooks-bouncie'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    [{ id: truckId }] = await db('equipment')
      .insert({ name: 'Synthetic Van', category: 'vehicle', status: 'active', vin: VIN }).returning('id');
  });
  const clean = async () => {
    await db('notifications').whereRaw("starts_with(metadata->>'dedupeKey', ?)", [`check-engine:${IMEI}`]).del();
    await db('bouncie_webhook_log').where('vehicle_imei', 'like', `${IMEI}%`).del();
  };
  beforeEach(async () => { process.env.BOUNCIE_WEBHOOK_VERIFICATION = 'enforce'; note = jest.spyOn(require('../services/check-engine-alert'), 'noteCheckEngineLight'); await clean(); });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await new Promise((resolve) => { server.close(resolve); });
    await clean();
    await db('equipment').where({ id: truckId }).del();
    for (const [key, value] of [['BOUNCIE_WEBHOOK_SECRET', saved.secret], ['BOUNCIE_WEBHOOK_VERIFICATION', saved.mode]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await db.destroy();
  });

  // One post, then the work the receiver itself started (it answers without waiting for it).
  async function post(value, codes, { secret = SECRET, imei = IMEI, vin = VIN, at } = {}) {
    minute += 1;
    const timestamp = at === undefined ? new Date(Date.UTC(2026, 11, 26, 12, minute)).toISOString() : at;
    const payload = { mil: { value, timestamp, ...(codes === undefined ? {} : { codes }) }, vin, imei, eventType: 'mil' };
    const res = await fetch(`http://127.0.0.1:${server.address().port}/hook`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: secret, connection: 'close' }, body: JSON.stringify(payload),
    });
    for (let i = 0; i < 1000; i += 1) {
      if (await db('bouncie_webhook_log').where({ processed: true }).whereRaw('payload = ?::jsonb', [JSON.stringify(payload)]).first('id')) break;
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    await new Promise((resolve) => { setImmediate(resolve); });
    await Promise.all(note.mock.results.map((call) => call.value));
    return res;
  }
  const bells = (imei = IMEI) => db('notifications').where({ recipient_type: 'admin' })
    .whereRaw("starts_with(metadata->>'dedupeKey', ?)", [`check-engine:${imei}:`]).orderBy('created_at');
  const read = () => db('notifications').whereRaw("starts_with(metadata->>'dedupeKey', ?)", [`check-engine:${IMEI}:`]).update({ read_at: new Date() });

  test('OFF rings nothing', async () => {
    await post('OFF', '');
    expect(await bells()).toHaveLength(0);
  });

  test('ON rings once with the vehicle, the code and the Equipment page; a repeat is silent', async () => {
    await post('OFF', '');
    await post('ON', 'P0420');
    const [bell] = await bells();
    expect(bell).toMatchObject({
      title: 'Inventory — check engine light is on in Synthetic Van', body: 'The tracker sent code P0420',
      link: '/admin/equipment?tab=maintenance', read_at: null, done_at: null,
    });
    await read();
    await post('ON', 'P0420');
    const after = await bells();
    expect(after).toHaveLength(1);
    expect(after[0].read_at).not.toBeNull();
  });

  test('a new code rings the same bell again; a code already told, or fewer codes, does not', async () => {
    await post('ON', ['P0420']);
    await read();
    await post('ON', ['P0420', 'P0301']);
    let [bell, ...others] = await bells();
    expect(others).toHaveLength(0);
    expect(bell).toMatchObject({ body: 'The tracker sent codes P0301, P0420', read_at: null });
    await read();
    await post('ON', ['P0301']);
    [bell, ...others] = await bells();
    expect(others).toHaveLength(0);
    expect(bell.read_at).not.toBeNull();
  });

  test('OFF closes the bell and the next ON rings a new one', async () => {
    await post('ON', 'P0420');
    await post('OFF', '');
    expect((await bells())[0].done_at).not.toBeNull();
    await post('ON', 'P0420');
    const all = await bells();
    expect(all).toHaveLength(2);
    expect(all.filter((row) => !row.done_at)).toHaveLength(1);
  });

  test.each([['missing', undefined], ['empty', ''], ['null', null], ['a word', 'unknown'], ['a number', 7], ['objects', [{ id: 1 }]]])(
    'codes that are %s still ring', async (_name, codes) => {
      await post('ON', codes);
      const all = await bells();
      expect(all).toHaveLength(1);
      expect(all[0].body).toBe('The tracker sent no trouble code we could read');
    },
  );

  test('codes are found inside objects', async () => {
    await post('ON', [{ code: 'p0420', name: 'synthetic' }]);
    expect((await bells())[0].body).toBe('The tracker sent code P0420');
  });

  test('a vehicle not on the Equipment page still rings', async () => {
    const imei = `${IMEI}-b`;
    await post('ON', '', { imei, vin: 'VINNOTONFILE0009' });
    expect((await bells(imei))[0].title).toContain('vehicle VIN …0009');
  });

  test('a bell that failed to save is answered 200 and raised by the next ON', async () => {
    const raise = jest.spyOn(compose, 'raiseAdminAlert').mockRejectedValue(new Error('synthetic'));
    expect((await post('ON', 'P0420')).status).toBe(200);
    expect(await bells()).toHaveLength(0);
    raise.mockRestore();
    await post('ON', 'P0420');
    expect(await bells()).toHaveLength(1);
  });

  const T = (hhmm) => `2026-12-26T${hhmm}:00.000Z`;
  const open = async () => (await bells()).filter((row) => !row.done_at);

  test('events that arrive late never undo newer ones', async () => {
    await post('ON', 'P0420', { at: T('10:00') });
    await post('OFF', '', { at: T('09:00') });
    await post('ON', 'P0420', { at: T('08:00') });
    expect(await bells()).toHaveLength(1);
    expect(await open()).toHaveLength(1);
    await post('OFF', '', { at: T('11:00') });
    await post('ON', 'P0420', { at: T('10:30') });
    expect(await bells()).toHaveLength(1);
    expect(await open()).toHaveLength(0);
  });

  test('a time that is missing, unreadable or in the future falls back to the receipt', async () => {
    await post('ON', 'P0420', { at: null });
    await post('OFF', '', { at: '2099-99-99T99:99:99Z' });
    expect(await open()).toHaveLength(0);
    await post('ON', 'P0420', { at: 'soon' });
    expect(await open()).toHaveLength(1);
  });

  test('overlapping events end where the newest one says', async () => {
    await Promise.all([post('ON', 'P0420', { at: T('10:00') }), post('ON', ['P0420', 'P0301'], { at: T('10:01') }), post('ON', 'P0420', { at: T('10:02') })]);
    expect(await bells()).toHaveLength(1);
    expect((await open())[0].body).toBe('The tracker sent codes P0301, P0420');
    await Promise.all([post('ON', 'P0420', { at: T('10:03') }), post('OFF', '', { at: T('10:04') })]);
    expect(await open()).toHaveLength(0);
  });

  test('with no tracker number, each VIN is its own vehicle', async () => {
    const [{ id: blank }] = await db('equipment').insert({ name: 'Synthetic Sprayer', category: 'other', status: 'active', serial_number: '' }).returning('id');
    const [one, two] = [`${VIN}A`, `${VIN}B`];
    try {
      await post('ON', '', { imei: '', vin: one });
      await post('OFF', '', { imei: '', vin: two });
      expect((await bells(one)).map((row) => row.done_at)).toEqual([null]);
      expect((await bells(one))[0].title).not.toContain('Sprayer');
      expect(await bells(two)).toHaveLength(0);
    } finally {
      await db('equipment').where({ id: blank }).del();
      await db('notifications').whereRaw("starts_with(metadata->>'dedupeKey', ?)", [`check-engine:${VIN}`]).del();
      await db('bouncie_webhook_log').where({ vehicle_imei: '' }).whereRaw("payload->>'vin' IN (?, ?)", [one, two]).del();
    }
  });

  test('times with and without fractions of a second compare correctly', async () => {
    await post('ON', 'P0420', { at: '2026-12-26T10:00:00Z' });
    await post('OFF', '', { at: '2026-12-26T10:00:00.500Z' });
    expect(await open()).toHaveLength(0);
  });

  test('the same post delivered again raises a bell that failed the first time, once', async () => {
    const raise = jest.spyOn(compose, 'raiseAdminAlert').mockRejectedValue(new Error('synthetic'));
    await post('ON', 'P0420', { at: T('10:00') });
    expect(await bells()).toHaveLength(0);
    raise.mockRestore();
    await post('ON', 'P0420', { at: T('10:00') });
    await post('ON', 'P0420', { at: T('10:00') });
    expect(await bells()).toHaveLength(1);
  });

  test('an unverified post rings nothing, closes nothing and starts no episode', async () => {
    process.env.BOUNCIE_WEBHOOK_VERIFICATION = 'log';
    expect((await post('ON', 'P0420', { secret: 'wrong' })).status).toBe(200);
    expect(await bells()).toHaveLength(0);
    process.env.BOUNCIE_WEBHOOK_VERIFICATION = 'enforce';
    expect((await post('ON', 'P0420')).status).toBe(200);
    process.env.BOUNCIE_WEBHOOK_VERIFICATION = 'log';
    await post('OFF', '', { secret: 'wrong' });
    const all = await bells();
    expect(all).toHaveLength(1);
    expect(all[0].done_at).toBeNull();
    // Nor did that OFF end the episode: the next verified ON is a repeat.
    process.env.BOUNCIE_WEBHOOK_VERIFICATION = 'enforce';
    await post('ON', 'P0420');
    expect(await bells()).toHaveLength(1);
  });
});
