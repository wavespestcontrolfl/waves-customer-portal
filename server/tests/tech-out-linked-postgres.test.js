// A technician is out: linked jobs go to one technician when one can take both (services/tech-out-auto-move.js, owner
// 2026-12-30). The real park, queue and mover against migrated PostgreSQL. Synthetic records, rolled back after every test.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockText = jest.fn();
jest.mock('../services/twilio', () => new Proxy({}, { get: (_t, key) => (key === '__esModule' ? false : mockText) }));

const { randomUUID } = require('node:crypto');
const { addETDays, etDateString } = require('../utils/datetime-et');

jest.setTimeout(60000);

postgres('a technician is out, and two of the jobs are linked', () => {
  const day = etDateString(addETDays(new Date(), 1));
  const GATES = { GATE_LINKED_VISITS_TOGETHER: 'true', GATE_LINKED_JOBS_ONE_INVOICE: 'true', GATE_TECH_OUT_REDISTRIBUTE: 'true', GATE_TECH_OUT_AUTO_MOVE: 'true', GATE_MULTI_TECH_CONFIRM: 'true' };
  const prior = Object.fromEntries(Object.keys(GATES).map((name) => [name, process.env[name]]));
  let database; let trx; let out; let first; let second; let lawn; let pest; let home;

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
  });
  beforeEach(async () => {
    Object.assign(process.env, GATES);
    mockText.mockClear();
    trx = await database.transaction();
    require('../models/db').connection = trx;
    await trx('technicians').update({ active: false, field_dispatchable: false, employment_status: 'inactive' });
    [out, first, second] = [await technician(), await technician(), await technician()].map((row) => row.id);
    home = await customer();
    lawn = await visit('Lawn Care', '08:00', out, home);
    pest = await visit('Pest Control', '09:00', out, home);
    // `first` has the lighter day, so each job alone goes there when it fits.
    for (const start of ['13:00', '14:00', '15:00']) await visit('Mosquito', start, second, await customer());
  });
  afterEach(async () => {
    await new Promise((resolve) => { setTimeout(resolve, 200); }); // work the mover leaves running
    await trx.rollback();
    for (const [name, value] of Object.entries(prior)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  afterAll(() => database.destroy());

  async function technician() {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Staff', email: `${id}@example.invalid`, role: 'technician', active: true, employment_status: 'active', field_dispatchable: true }).returning('*'))[0];
  }
  async function customer() {
    const id = randomUUID();
    await trx('customers').insert({ id, first_name: 'Dana', last_name: 'Synthetic', email: `${id}@example.invalid`, phone: '+19415550124', city: 'Bradenton', zip: '34205' });
    const [{ id: property }] = await trx('customer_properties').insert({ customer_id: id, address_line1: '12 Test Palm Ave', city: 'Bradenton', state: 'FL', zip: '34208', active: true, is_primary: true }).returning('id');
    return { customer_id: id, property_id: property };
  }
  async function visit(service, start, technicianId, at) {
    const end = `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`;
    return (await trx('scheduled_services').insert({ id: randomUUID(), ...at, technician_id: technicianId, scheduled_date: day, window_start: start, window_end: end, service_type: service, status: 'confirmed' }).returning('*'))[0];
  }
  const takers = async (...jobs) => Promise.all(jobs.map(async ({ id }) => (await trx('scheduled_services').where({ id }).first('technician_id')).technician_id));
  async function run() {
    await require('../services/tech-out').markTechOut({ technicianId: out, date: day, reason: 'sick', actorId: null });
    return require('../services/tech-out-auto-move').autoAssignTechDay({ technicianId: out, date: day, actorId: null });
  }

  test('a technician free for only one of them is passed over for one who can take both', async () => {
    await visit('Mosquito', '09:00', first, await customer());
    expect((await run()).moved).toHaveLength(2);
    expect(await takers(lawn, pest)).toEqual([second, second]);
    expect(mockText).not.toHaveBeenCalled();
  });

  test('with the switch off each is placed on its own', async () => {
    process.env.GATE_LINKED_VISITS_TOGETHER = 'false';
    await visit('Mosquito', '09:00', first, await customer());
    await run();
    expect(await takers(lawn, pest)).toEqual([first, second]);
  });

  test('nobody can take both: each still gets placed', async () => {
    await visit('Mosquito', '09:00', first, await customer());
    await visit('Mosquito', '08:00', second, await customer());
    expect((await run()).moved).toHaveLength(2);
    expect(await takers(lawn, pest)).toEqual([first, second]);
  });

  test('one placed earlier: the other is tried on that technician first', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ status: 'pending' }); // waits for the office
    const block = await visit('Mosquito', '08:00', first, await customer());
    await run();
    expect(await takers(lawn, pest)).toEqual([second, out]);
    await trx('scheduled_services').where({ id: block.id }).del();
    await trx('scheduled_services').where({ id: pest.id }).update({ status: 'confirmed' });
    await require('../services/tech-out-auto-move').autoAssignTechDay({ technicianId: out, date: day, actorId: null });
    expect(await takers(lawn, pest)).toEqual([second, second]);
  });

  test('two linked jobs in the same hour go to one technician', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '08:00', window_end: '09:00' });
    expect((await run()).moved).toHaveLength(2);
    const [a, b] = await takers(lawn, pest);
    expect(a).toBe(b);
  });

  test('two jobs the office unlinked are placed on their own', async () => {
    await trx('linked_day_choices').insert({ scheduled_service_id: pest.id, service_date: day, unlinked: true });
    await visit('Mosquito', '09:00', first, await customer());
    await run();
    expect(await takers(lawn, pest)).toEqual([first, second]);
  });

  test.each([
    ['unlinked since', async () => trx('linked_day_choices').insert({ scheduled_service_id: lawn.id, service_date: day, linked: false, unlinked: true })],
    ['moved to another hour', async () => trx('scheduled_services').where({ id: lawn.id }).update({ window_start: '08:30', window_end: '09:30' })],
    ['now at another home', async () => {
      const [{ id }] = await trx('customer_properties').insert({ customer_id: home.customer_id, address_line1: '90 Example Ln', city: 'Bradenton', state: 'FL', zip: '34208', active: true }).returning('id');
      await trx('scheduled_services').where({ id: lawn.id }).update({ property_id: id });
    }],
  ])('a remembered job %s counts as a clash again', async (_name, change) => {
    // Both in one hour; the lawn goes first while the other waits for the office.
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '08:00', window_end: '09:00', status: 'pending' });
    await run();
    const [taker] = await takers(lawn);
    expect([first, second]).toContain(taker);
    await trx('scheduled_services').where({ id: pest.id }).update({ status: 'confirmed' });
    await change();
    await require('../services/tech-out-auto-move').autoAssignTechDay({ technicianId: out, date: day, actorId: null });
    expect(await takers(pest)).toEqual([taker === first ? second : first]);
  });

  test('unlinked while the move was being worked out: the job is not put on top of the other', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '08:00', window_end: '09:00' });
    const rebooker = require('../services/rebooker');
    const move = rebooker.reschedule.bind(rebooker);
    let moves = 0;
    const spy = jest.spyOn(rebooker, 'reschedule').mockImplementation(async (...args) => {
      moves += 1;
      if (moves === 2) await trx('linked_day_choices').insert({ scheduled_service_id: lawn.id, service_date: day, linked: false, unlinked: true });
      return move(...args);
    });
    expect((await run()).moved).toHaveLength(1);
    spy.mockRestore();
    const [a, b] = await takers(lawn, pest);
    expect([a, b].filter((id) => id === out)).toHaveLength(1);
    await require('../services/tech-out-auto-move').autoAssignTechDay({ technicianId: out, date: day, actorId: null });
    expect(new Set(await takers(lawn, pest))).toEqual(new Set([first, second]));
  });

  test.each([
    ['two hours apart', '10:00', '11:00', async () => {}],
    ['three hours apart on one invoice', '11:00', '12:00', async () => {
      await trx('customers').where({ id: home.customer_id }).update({ billing_mode: 'per_visit' });
      await trx('scheduled_services').whereIn('id', [lawn.id, pest.id]).update({ estimated_price: 80 });
      const mates = await require('../services/linked-visits-cancel').openLinkedJobs(trx, pest.id);
      expect(mates.map(({ id }) => id).sort()).toEqual([lawn.id, pest.id].sort());
    }],
  ])('%s: the other still goes to the technician who took the first', async (_name, start, end, link) => {
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: start, window_end: end, status: 'pending' });
    await trx('scheduled_services').where({ id: lawn.id }).update({ window_end: start === '11:00' ? '11:00' : '09:00' });
    await link();
    const block = await visit('Mosquito', '08:00', first, await customer());
    await run();
    expect(await takers(lawn)).toEqual([second]);
    await trx('scheduled_services').where({ id: block.id }).del();
    await trx('scheduled_services').where({ id: pest.id }).update({ status: 'confirmed' });
    await require('../services/tech-out-auto-move').autoAssignTechDay({ technicianId: out, date: day, actorId: null });
    expect(await takers(pest)).toEqual([second]);
  });

  test('a linked job does not read the crew again', async () => {
    const reads = [];
    const note = ({ sql }) => { if (/^select "technicians"."id", "technicians"."name" from "technicians"/.test(sql)) reads.push(sql); };
    await require('../services/tech-out').markTechOut({ technicianId: out, date: day, reason: 'sick', actorId: null });
    trx.on('query', note);
    await require('../services/tech-out-auto-move').autoAssignTechDay({ technicianId: out, date: day, actorId: null });
    trx.removeListener('query', note);
    expect(reads).toHaveLength(2); // one for each of the two jobs placed
  });
});
