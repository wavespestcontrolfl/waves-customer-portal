/** Answers about a stop said aloud in the glasses (services/glasses-answers.js): what is said, and what never is. No database. */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockTool = jest.fn();
jest.mock('../services/intelligence-bar/tech-tools', () => ({ ...jest.requireActual('../services/intelligence-bar/tech-tools'), executeTechTool: (...args) => mockTool(...args) }));
const { answerAloud, spokenLookups, lookupNote } = require('../services/glasses-answers');
const { actions } = require('../services/intelligence-bar/action-registry');
const { etDateString } = require('../utils/datetime-et');

const holder = { tech: { id: 't1', name: 'Pat', role: 'admin' } };
const body = (tool, structuredData, over = {}) => ({ response: 'The code is 4821.', toolActivity: [{ tool, status: 'done' }], pendingActions: [], structuredData, ...over });
const hear = (tool, data, over, status = 200) => answerAloud(holder, { status, body: body(tool, data, over) });
const stopOf = (property, over = {}) => ({ customer: { name: 'Ada Fixture' }, property, todays_service: { service_type: 'Lawn Care', time_window: '13:30:00' }, upcoming_visits: [], ...over });
const past = (over) => ({ customer: 'Ada Fixture', services: [{ date: '2026-11-30', type: 'Lawn Care', tech: null, notes: null, products: [], ...over }] });

beforeEach(() => { Object.assign(process.env, { GATE_IB_PLATFORM: 'true', GATE_GLASSES_COMMANDS: 'true', GATE_GLASSES_ANSWERS: 'true' }); delete process.env.GATE_GLASSES_READING; mockTool.mockReset(); });
afterAll(() => { for (const gate of ['GATE_IB_PLATFORM', 'GATE_GLASSES_COMMANDS', 'GATE_GLASSES_ANSWERS', 'GATE_GLASSES_READING']) delete process.env[gate]; });

test('only three lookups have a sentence, reads all: a new one is a decision, so it is added here too', () => {
  expect(spokenLookups({ spokenBudget: () => {} })).toEqual(['get_my_route', 'get_stop_details', 'get_service_history']);
  expect(spokenLookups({ spokenBudget: () => {} }).every((name) => actions.get(name).kind === 'read')).toBe(true);
  expect([spokenLookups({}), lookupNote({})]).toEqual([[], '']);
  process.env.GATE_GLASSES_ANSWERS = 'false';
  expect(spokenLookups({ spokenBudget: () => {} })).toEqual([]);
});

describe('what stays on the phone', () => {
  test.each([
    ['a code in its own field', { property_gate_code: '4821' }],
    ['a code in a note', { access_notes: 'Side gate 4821' }],
    ['a short code said as one', { access_notes: 'keypad #42' }],
    ['a code with gaps', { side_gate_access: 'press 4 8 2 1' }],
    ['a code that is an ordinary word', { property_gate_code: 'SPRING', access_notes: 'Use spring' }],
    ['a word of a code, in a pet note', { codes: { garage: 'Blue Heron' }, pets: 'Dog named Heron' }],
    ['a code spelled out', { lockbox_code: 'OAK', access_notes: 'O-A-K' }],
    ['a code in words', { access_notes: 'four eight two one' }],
    ['where the key is', { access_notes: 'Key under the mat' }],
    ['that nobody is home', { special_instructions: null, access_notes: 'Away until Friday' }],
    ['a phone number', { parking_notes: 'call 941-555-0100' }],
    ['money', { pet_details: 'owes $12' }],
    ['money without a dollar sign', { access_notes: 'Balance due 80 dollars' }],
    ['a bill', { pet_details: 'Dog. Not paid yet' }],
    ['the visit facts\' own shape', { codes: { garage: '4821' }, accessNotes: 'use 4821' }],
    ['special instructions', { special_instructions: 'Do not mention the divorce' }],
  ])('%s', async (_label, property) => {
    const { say, ends } = await hear('get_stop_details', stopOf(property));
    expect(say).toMatch(/^Ada Fixture, Lawn Care today at 1:30 PM\. On your phone: (a gate or door code|notes|a gate or door code and notes)\.$/);
    expect(ends).toBe('phone');
  });
  test('staff notes of the customer, the visit and the last visit', async () => {
    const stop = await hear('get_stop_details', stopOf(null, { customer: { name: 'Ada Fixture', notes: 'Rude' }, todays_service: { service_type: 'Lawn Care', time_window: null, notes: 'Rude' } }));
    expect(stop).toMatchObject({ say: 'Ada Fixture, Lawn Care today. On your phone: notes.', ends: 'phone' });
    expect(await hear('get_service_history', past({ notes: 'Rude' }))).toMatchObject({ say: expect.not.stringContaining('Rude'), ends: 'phone' });
  });
  test('a chemical sensitivity is told of, without its words, before anything that may be cut', async () => {
    const { say } = await hear('get_stop_details', stopOf({ chemicalSensitivities: 'Asthma', pets: 'dog '.repeat(80) }));
    expect(say).toBe('Ada Fixture, Lawn Care today at 1:30 PM. There is a chemical sensitivity on file, look at your phone.');
  });
});

test('pets and the way in are said', async () => {
  expect(await hear('get_stop_details', stopOf({ pet_details: 'Two dogs.', side_gate_access: 'Left side' }))).toEqual({
    outcome: 'answered', asksAloud: false, action: 'get_stop_details', ends: null, say: 'Ada Fixture, Lawn Care today at 1:30 PM. Pets: Two dogs. Access: Left side.' });
});
test('a customer without a last name', async () => {
  expect((await hear('get_stop_details', stopOf(null, { customer: { name: 'Ada null' } }))).say).toBe('Ada, Lawn Care today at 1:30 PM.');
});
test('the next visit when there is none today', async () => {
  expect((await hear('get_stop_details', stopOf(null, { todays_service: null, upcoming_visits: [{ date: '2027-01-04', service_type: 'Lawn Care', time_window: '09:00' }] }))).say).toBe('Ada Fixture, Lawn Care on Monday, January 4 at 9 AM.');
});
test('notes of the next visit are told of, never said', async () => {
  const later = [{ date: '2027-01-04', service_type: 'Lawn Care', time_window: null, notes: 'Rude' }];
  expect(await hear('get_stop_details', stopOf(null, { todays_service: null, upcoming_visits: later }))).toMatchObject({ say: 'Ada Fixture, Lawn Care on Monday, January 4. On your phone: notes.', ends: 'phone' });
  expect((await hear('get_stop_details', stopOf(null, { upcoming_visits: later }))).ends).toBeNull();
});
test('three products are said, the rest counted; an amount in a unit not for the ear is left out', async () => {
  const products = [{ name: 'A', amount: '6 fl_oz' }, { name: 'B', amount: '20 ml' }, { name: 'C', amount: null }, { name: 'D', amount: '1 lb' }];
  expect(await hear('get_service_history', past({ products }))).toMatchObject({ ends: 'phone', say: 'The last report for Ada Fixture is from Monday, November 30, Lawn Care. Used 6 fluid ounces of A, B, C and 1 more.' });
});

test('the next stop is the one after the stop he is at; another day is on the phone', async () => {
  const stops = [{ status: 'completed', customer: 'A' }, { status: 'on_site', customer: 'B' }, { status: 'confirmed', customer: 'Cy Fixture', service_type: 'Lawn Care', time_window: '10:15', address: '1 Oak St, Bradenton' }];
  mockTool.mockResolvedValue({ stops });
  expect((await hear('get_my_route', { date: etDateString() })).say).toBe('Your next stop is Cy Fixture at 10:15 AM, Lawn Care, 1 Oak St. 2 stops are open today.');
  expect(mockTool).toHaveBeenCalledWith('get_my_route', { date: etDateString() }, { techId: 't1', techName: 'Pat', techRole: 'technician' });
  mockTool.mockResolvedValue({ stops: stops.slice(0, 2) });
  expect((await hear('get_my_route', { date: etDateString() })).say).toBe('This is your last stop today.');
  expect(await hear('get_my_route', { date: '2020-01-01' })).toBeNull();
});

test.each([
  ['the switch off', () => { process.env.GATE_GLASSES_ANSWERS = 'false'; }, {}],
  ['a failed answer', () => {}, {}, 500],
  ['a card beside it', () => {}, { pendingActions: [{ id: 'c' }] }],
  ['the money used up', () => {}, { spokenLimit: true }],
  ['a lookup that failed', () => {}, { toolActivity: [{ tool: 'get_stop_details', status: 'error' }] }],
  ['another lookup after it', () => {}, { toolActivity: [{ tool: 'get_stop_details', status: 'done' }, { tool: 'get_customer_billing', status: 'done' }] }],
  ['a change before it', () => {}, { toolActivity: [{ tool: 'cancel_appointment', status: 'error' }, { tool: 'get_stop_details', status: 'done' }] }],
  ['two customers of that name', () => {}, { structuredData: { choices: [{}, {}] } }],
  ['nobody found', () => {}, { structuredData: { error: 'Customer not found' } }],
])('%s: no sentence of its own', async (_label, change, ...answer) => {
  change();
  expect(await hear('get_stop_details', stopOf(null), ...answer)).toBeNull();
});
test('no report on file is not called "never"', async () => {
  expect(await hear('get_service_history', { customer: 'Ada Fixture', services: [] })).toBeNull();
});

describe('reading aloud has its own switch', () => {
  const read = (tool, data, words, before) => answerAloud(holder, { status: 200, body: body(tool, data) }, words, before);
  const rate = { name: 'Fixture SC', uses: [{ use: 'Ants', rates: [{ rate: '10 g per gallon of water' }] }] };
  test('off: nothing is said; on: a code-made sentence, also with the stop answers off', async () => {
    expect(await read('get_product_info', rate, 'rate for ants')).toBeNull();
    Object.assign(process.env, { GATE_GLASSES_READING: 'true', GATE_GLASSES_ANSWERS: 'false' });
    expect(await read('get_product_info', rate, 'rate for ants')).toEqual({ outcome: 'answered', asksAloud: false, action: 'get_product_info', say: 'Fixture SC, Ants: 10 grams per gallon of water.', ends: null });
    expect(await hear('get_stop_details', stopOf(null))).toBeNull();
    const req = { spokenBudget: () => {} };
    expect(spokenLookups(req)).toEqual(['get_product_info', 'get_protocol', 'search_knowledge_base']);
    expect(lookupNote(req)).toContain('get_protocol (the steps or safety rules of a visit)');
  });
  test('a question back is marked as one, so his next words answer it', async () => {
    process.env.GATE_GLASSES_READING = 'true';
    const two = { ...rate, uses: [...rate.uses, { use: 'Fleas', rates: [{ rate: '20 g per gallon of water' }] }] };
    expect(await read('get_product_info', two, 'mix rate')).toMatchObject({ outcome: 'answered', asksAloud: true, say: 'Fixture SC has 2 rates. Which one? Ants. Fleas.' });
    expect(await read('get_product_info', two, 'fleas')).toMatchObject({ asksAloud: false });
  });
  test('his earlier words come along', async () => {
    process.env.GATE_GLASSES_READING = 'true';
    const uses = ['outside', 'lawn'].map((place) => ({ use: `Ants, ${place}`, rates: [{ rate: '10 g per gallon of water' }] }));
    expect(await read('get_product_info', { ...rate, uses }, 'outside', ['rate for ants'])).toMatchObject({ say: 'Fixture SC, Ants, outside: 10 grams per gallon of water.' });
  });
  test('a staff document and a product nobody found stay on the phone', async () => {
    process.env.GATE_GLASSES_READING = 'true';
    expect(await read('search_staff_documents', { results: [{ text: 'Rule' }] }, 'heat rule')).toBeNull();
    expect(await read('get_product_info', { error: 'Not found' }, 'rate')).toBeNull();
  });
});
