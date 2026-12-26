const SKIP = !process.env.DATABASE_URL;
// The Intelligence Bar's add_house_note against PostgreSQL, in its own schema that is dropped after the suite.
const knex = require('knex');
const { randomUUID } = require('crypto');

const mockHolder = {};
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_t, _this, args) => mockHolder.db(...args),
  get: (_t, prop) => mockHolder.db[prop],
}));
const mockLogged = [];
const mockLog = (...args) => { mockLogged.push(JSON.stringify(args)); };
jest.mock('../services/logger', () => ({ info: mockLog, warn: mockLog, error: mockLog, debug: mockLog }));

const migration = require('../models/migrations/20261127134200_home_notes');
const { executeHouseNoteTool, cardLines } = require('../services/intelligence-bar/house-note-tools');
const HomeNote = require('../services/home-note');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('add_house_note on PostgreSQL', () => {
  const schema = `ib_house_note_${randomUUID().replaceAll('-', '')}`;
  const STORED = 'Key under the third pot.';
  let database; let customerId; let techId;
  const run = (note, confirmed) => executeHouseNoteTool('add_house_note', { customer_id: customerId, note, ...(confirmed ? { confirmed: true } : {}) }, { isAdmin: true, technicianId: techId });
  const stored = async () => (await database('home_notes').first('body'))?.body;
  const already = (body) => HomeNote.saveHomeNote({ customer_id: customerId }, { body, expectedCustomerId: customerId, actor: { type: 'technician', id: techId } });

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 4 } });
    mockHolder.db = database;
    await database.raw('CREATE SCHEMA ??', [schema]);
    await database.raw('CREATE TABLE customers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), first_name text, last_name text, deleted_at timestamptz)');
    await database.raw('CREATE TABLE customer_properties (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE, active boolean NOT NULL DEFAULT true)');
    await database.raw('CREATE TABLE technicians (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text)');
    await database.raw(`CREATE TABLE audit_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_type varchar(32) NOT NULL, actor_id uuid, action varchar(96) NOT NULL,
      resource_type varchar(48), resource_id uuid, metadata jsonb DEFAULT '{}', ip_address varchar(64), user_agent text, created_at timestamptz DEFAULT now())`);
    await migration.up(database);
  });
  beforeEach(async () => {
    mockLogged.length = 0;
    [{ id: customerId }] = await database('customers').insert({ first_name: 'Jane', last_name: 'Doe' }).returning('id');
    [{ id: techId }] = await database('technicians').insert({ name: 'Ada Example' }).returning('id');
  });
  afterEach(async () => { for (const table of ['audit_log', 'home_notes', 'customers', 'technicians']) await database(table).del(); });
  afterAll(async () => { await database.raw('DROP SCHEMA ?? CASCADE', [schema]); await database.destroy(); });

  test('the preview saves nothing; the tap adds the words under the note, as whoever tapped', async () => {
    await already(STORED);
    const preview = await run('Dog is friendly');
    expect(preview).toMatchObject({ preview: true, customer_name: 'Jane Doe', adds: 'Dog is friendly' });
    expect(cardLines(preview)[0]).toEqual({ kind: 'customer', text: 'Adds to the house note of Jane Doe: "Dog is friendly"' });
    expect(await stored()).toBe(STORED);
    expect(await run('Dog is friendly', true)).toMatchObject({ success: true, added: 'Dog is friendly' });
    expect(await stored()).toBe(`${STORED}\nDog is friendly`);
    expect(await database('home_notes').first('updated_by_id', 'updated_by_type')).toEqual({ updated_by_id: techId, updated_by_type: 'admin' });
  });

  test('the stored note never leaves: not in a preview, a result, a refusal or the log', async () => {
    await already(STORED);
    const answers = [await run('Dog is friendly'), await run('Dog is friendly'), await run('x'.repeat(HomeNote.MAX_LENGTH)), await run('Dog is friendly', true)];
    expect(answers[2].code).toBe('too_long');
    expect(JSON.stringify([answers, cardLines(answers[0]), mockLogged])).not.toContain('third pot');
  });

  test('words that are there already: the preview does not say so, and the tap does not add them twice', async () => {
    await already('Dog is friendly');
    const strip = ({ adds, ...rest }) => rest;
    expect(strip(await run('Dog is friendly'))).toEqual(strip(await run('Ring the bell')));
    expect(await run('Dog is friendly', true)).toMatchObject({ success: true });
    expect(await stored()).toBe('Dog is friendly');
    await run('Use the front door', true);
    await run('Dog is friendly', true); // said again after something newer
    expect(await stored()).toBe('Dog is friendly\nUse the front door\nDog is friendly');
  });

  test('a note changed between the card and the tap is kept', async () => {
    await run('Dog is friendly');
    await already('Written on a visit meanwhile.');
    await run('Dog is friendly', true);
    expect(await stored()).toBe('Written on a visit meanwhile.\nDog is friendly');
  });

  test.each(['The gate code is 4512', 'gate is four five one two', 'Lockbox 0099 by the door', 'garage 7 7 1 2', 'the password is bluebird', 'Use 1234 to get in', 'gate is A1234', 'The gate is 12#34', 'gate is one two pound three four', 'garage 12*', '*4821', '4821#', '4821', '4 8 2 1', 'four eight two one', 'four eight two one pound', 'star four eight two one', 'Gate is double five double two', 'garage triple seven one', 'Padlock 4821', 'Press four then eight then two then one', 'double five double two', 'The box takes 4 8 2 1', 'pool shed 0099', 'The box is between 4821 and 5930', 'The shed is 4821 or 100 feet', 'Side box 4821 and 100 feet of hose', 'It is 4821 to 10 pm', 'the keypad is 5 twice then 2 twice', 'lock box is four eight two one', 'side door 12B4', 'Press 0 4 1 9 at the front door'])('a code has its own field: %s', async (words) => {
    expect([(await run(words)).code, (await run(words, true)).code]).toEqual(['a_code', 'a_code']);
    expect(await stored()).toBeUndefined();
  });
  test.each(['The lockbox is on the left side', 'No code needed, the gate is open', 'Two dogs, one bites', 'Knock at the side door after 10', 'Use the 2nd door after 10am', 'Gate #4 is ours', 'The gate is 3.5 feet wide', 'A 100 pound dog, friendly', 'Double gate on the left', 'Knock twice at the front door', 'No code is needed, the gate is open', 'The gate code is not needed', '1200 square feet of lawn, built in 1998', 'Home between 10 and 12', 'The gate is 100 feet from the street', 'The yard is 100 percent shaded', 'The house is 120 years old', 'Come after 10:30 am, 2 dogs and 3 cats', 'The gate sticks on the 12th post'])('no code: %s', async (words) => {
    expect((await run(words)).preview).toBe(true);
  });

  test('no customer, a deleted one, or no words: refused, nothing saved', async () => {
    expect((await run('   ')).code).toBe('no_words');
    await database('customers').where({ id: customerId }).update({ deleted_at: new Date() });
    expect((await run('Dog is friendly', true)).code).toBe('not_found');
    expect(await stored()).toBeUndefined();
  });
});
