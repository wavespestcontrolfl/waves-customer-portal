/** The checks behind a spoken command (services/intelligence-bar/voice-fast.js): recorded model answers replayed
 * against made-up customers, and the values code reads for itself. No model, no database. */
jest.mock('../models/db', () => jest.fn(() => { throw new Error('no database here'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const VoiceFast = require('../services/intelligence-bar/voice-fast');
const World = require('./fixtures/ib-voice/world');

const empty = Object.fromEntries(Object.entries(VoiceFast.SCHEMA.properties).map(([k, v]) => [k, v.type === 'number' ? 0 : v.type === 'boolean' ? false : '']));
const check = (words, fields, screen = '') => VoiceFast.ground({ ...empty, ...fields }, { words, screen: World.screenOf(screen), now: World.NOW, find: World.find, technicianId: World.TECHNICIAN });
const move = (over = {}) => ({ action: 'move_visit', person: 'Jane Doe', day: '2026-12-24', time: '15:00', ...over });

describe('a card needs the words and the model to agree', () => {
  test('they agree: the bar gets the tool call', async () => {
    expect(await check('Move Jane Doe to Thursday at three', move())).toEqual({ kind: 'action',
      toolUse: { name: 'reschedule_appointment', input: { appointment_id: 'jane-pest', new_date: '2026-12-24', new_time_window: '3 PM' } } });
  });
  test.each([
    ['another day', 'Move Jane Doe to Thursday at three', move({ day: '2026-12-25' })],
    ['another time', 'Move Jane Doe to Thursday at three', move({ time: '14:00' })],
    ['a time nobody said', 'Move Jane Doe to Thursday', move()],
    ['a time the model left out', 'Move Jane Doe to Thursday at three', move({ time: '' })],
    ['a weekday and a date that differ', 'Move Jane Doe to Friday the 24th', move({ time: '' })],
    ['next Thursday while one is still ahead', 'Move Jane Doe to next Thursday', move({ time: '' })],
    ['seven with no AM or PM', 'Move Jane Doe to Thursday at seven', move({ time: '07:00' })],
    ['a changed mind', 'Move Jane Doe to Wednesday no Thursday at three', move()],
    ['15 against 50', 'add 15 ounces of Bifen', { action: 'stock_add', product: 'Bifen', amount: 50, unit: 'oz' }],
    ['a changed amount', 'add 15 no 50 ounces of Bifen', { action: 'stock_add', product: 'Bifen', amount: 50, unit: 'oz' }],
    ['another price', "change Jane Doe's price to 49 dollars", { action: 'visit_price', person: 'Jane Doe', amount: 94 }],
    ['another code', 'gate code for Jane Doe is 4 5 1 2', { action: 'save_access', person: 'Jane Doe', gate_code: '4521' }],
    ['a twin name', 'Move Mary Smith to Thursday at three', move({ person: 'Mary Smith' })],
    ['a name that sounds like another', 'Move John Carver to Thursday at three', move({ person: 'John Carver' })],
    ['two kinds of visit', 'Move Robert Fielding to Thursday at three', move({ person: 'Robert Fielding' })],
  ])('%s: one question, no card', async (_why, words, fields) => {
    const result = await check(words, fields);
    expect(result.kind).toBe('ask');
    expect(result.question).toMatch(/\?$/);
  });
  test.each([
    ['Move the last visit for Jane Doe to Thursday at three', move()],
    ["Move Jane Doe's second visit to Thursday at three", move()],
    ["Move both of Jane Doe's visits to Thursday at three", move()],
    ["change Jane Doe's March visit to 60 dollars", { action: 'visit_price', person: 'Jane Doe', amount: 60 }],
    ["change just the next visit for Jane Doe to 60 dollars", { action: 'visit_price', person: 'Jane Doe', amount: 60 }],
    ['Move Jane Doe to Thursday at three and text her', move({ left_over: 'text her' })],
    ['Move Brenda Miller to Thursday at three', move({ person: 'Brenda Miller' })],
    ['Move her to Thursday at three', move({ person: 'Jane Doe' })],
    ['gate code for Jane Doe is pound 4 5 1 2', { action: 'save_access', person: 'Jane Doe', gate_code: '4512' }],
    ['gate code for Jane Doe oh oh 7 1', { action: 'save_access', person: 'Jane Doe', gate_code: '71' }],
    ['Move Jane Doe to Thursday after 3', move()],
    ['Jane Doe has no dogs', { action: 'save_access', person: 'Jane Doe', pets: 'dogs' }],
    ['Move Jane Doe to Thursday and put Miguel on it', { action: 'assign_technician', person: 'Jane Doe', technician: 'Miguel', day: '2026-12-24' }],
  ])("today's path: %s", async (words, fields) => {
    expect((await check(words, fields)).kind).toBe('full_bar');
  });
});

test.each([
  ['Book Jane Doe for lawn with Adam on Thursday at three', { action: 'book_visit', person: 'Jane Doe', service: 'lawn', technician: 'Adam', day: '2026-12-24', time: '15:00' }],
  ['Move Jane Doe to Thursday at three with Adam', move({ technician: 'Adam' })],
  ['gate code for Jane Doe is 4 5 1 2 at three', { action: 'save_access', person: 'Jane Doe', gate_code: '4512', time: '15:00' }],
  ['add 15 ounces of Bifen for Jane Doe', { action: 'stock_add', product: 'Bifen', amount: 15, unit: 'oz', person: 'Jane Doe' }],
])("a detail the card would lose is today's path: %s", async (words, fields) => {
  expect(await check(words, fields)).toMatchObject({ kind: 'full_bar', reason: 'field_not_used' });
});

describe('a visit with no time on file', () => {
  const visit = (id, date, time) => ({ id, customer_id: 'jane', date, time, service_type: 'Quarterly Pest Control Service', property_id: null });
  const said = 'Move Jane Doe\'s three o\'clock visit to Thursday at four';
  const fields = move({ current_time: '15:00', time: '16:00' });
  const withVisits = (...visits) => VoiceFast.ground({ ...empty, ...fields }, { words: said, screen: {}, now: World.NOW, find: { ...World.find, comingVisits: async () => visits } });
  test('is not the three o\'clock one', async () => {
    const result = await withVisits(visit('no-time', '2026-12-22', ''), visit('at-three', '2026-12-23', '15:00'));
    expect(result.toolUse.input.appointment_id).toBe('at-three');
  });
  test('alone is a question', async () => { expect((await withVisits(visit('no-time', '2026-12-22', ''))).kind).toBe('ask'); });
});

test('a day said with a technician picks the visit on that day', async () => {
  const result = await check('assign Adam to Robert Fielding on December 30th', { action: 'assign_technician', person: 'Robert Fielding', technician: 'Adam', day: '2026-12-30' });
  expect(result.toolUse).toEqual({ name: 'assign_technician', input: { service_ids: ['robert-pest'], technician_name: 'Adam' } });
});

describe('which visit, which person, which price', () => {
  test('a month names the visit, not the new day', async () => {
    const moved = await check("Move Jane Doe's March visit to March 26th", move({ day: '2027-03-26', time: '' }));
    expect(moved.toolUse.input).toEqual({ appointment_id: 'jane-pest-2', new_date: '2027-03-26' });
    const priced = await check("change Jane Doe's March visit to 60 dollars", { action: 'visit_price', person: 'Jane Doe', amount: 60 });
    expect(priced.kind).toBe('full_bar');
  });
  test('a street picks between twins, only when it was said and matches one of them', async () => {
    const words = 'Mary Smith at 88 Lake Drive needs to go to Thursday at three';
    expect((await check(words, move({ person: 'Mary Smith', street: '88 Lake Drive' }))).toolUse.input.appointment_id).toBe('mary2-pest');
    expect((await check('Mary Smith to Thursday at three', move({ person: 'Mary Smith', street: '88 Lake Drive' }))).kind).toBe('full_bar');
    expect((await check('Mary Smith at 90 Lake Drive to Thursday at three', move({ person: 'Mary Smith', street: '90 Lake Drive' }))).kind).toBe('full_bar');
  });
  test('"this visit" is one price; "starting this visit" is every coming one', async () => {
    const price = { action: 'visit_price', open_record: true, amount: 80 };
    expect((await check('make this visit 80 dollars', price, 'jane-pest')).toolUse.input).toMatchObject({ appointment_id: 'jane-pest' });
    expect((await check('make it 80 dollars starting with this visit', price, 'jane-pest')).toolUse.input).not.toHaveProperty('appointment_id');
    expect((await check('make it 80 dollars starting with this visit', price, 'jane-pest-2')).kind).toBe('full_bar');
  });
  test('a code is saved as a code and never copied into the note', async () => {
    const code = { action: 'save_access', person: 'Jane Doe', gate_code: '4829' };
    const words = "Jane Doe's driveway gate code is four eight two nine";
    const saved = { customer_id: 'jane', property_gate_code: '4829' };
    expect((await check(words, { ...code, access_note: 'Driveway gate code' })).toolUse.input).toEqual(saved);
    expect((await check(words, { ...code, access_note: 'driveway gate code is four eight two nine' })).toolUse.input).toEqual(saved);
    const gate = { action: 'save_access', person: 'Alice Brandt', community_gate_code: '0625' };
    expect((await check("to get into Alice Brandt's neighborhood the gate code is zero six two five", { ...gate, access_note: "to get into Alice Brandt's neighborhood" })).toolUse.input).toEqual({ customer_id: 'alice', neighborhood_gate_code: '0625' });
    expect((await check("the HOA changed Alice Brandt's neighborhood gate code to 0625", { ...gate, access_note: 'The HOA changed the neighborhood gate code.' })).toolUse.input).toEqual({ customer_id: 'alice', neighborhood_gate_code: '0625' });
    expect((await check(`${words} beware of the goose`, { ...code, access_note: 'four eight two nine beware of the goose' })).kind).toBe('full_bar');
  });
  test('a visit like it is already booked: ask, unless the words clearly book one more', async () => {
    const book = { action: 'book_visit', person: 'Tom Nguyen', service: 'pest service', day: '2026-12-23', time: '10:00' };
    expect(await check('can we do Tom Nguyen pest service at 10 on Wednesday', book)).toMatchObject({ kind: 'ask', reason: 'already_booked', choices: ['Move that one', 'Book another'] });
    expect((await check('book another pest service for Tom Nguyen at 10 on Wednesday', book)).toolUse.name).toBe('create_appointment');
    expect((await check('schedule Tom Nguyen for lawn care at 10 on Wednesday', { ...book, service: 'lawn care' })).toolUse.name).toBe('create_appointment');
  });
  test('stock: a remark is ignored, a second request is not', async () => {
    const lost = { action: 'stock_lost', product: 'Demand', amount: 6, unit: 'oz' };
    expect((await check('we lost 6 ounces of Demand, tube busted open', { ...lost, left_over: 'tube busted open' })).kind).toBe('action');
    expect((await check('we lost 6 ounces of Demand and order more', { ...lost, left_over: 'and order more' })).kind).toBe('full_bar');
  });
});

test('the screen names a person only when the words point at it, and a name said wins over the screen', async () => {
  const said = await check('Move Jane Doe to Thursday at three', move(), 'tom-pest');
  expect(said.toolUse.input.appointment_id).toBe('jane-pest');
  const pointed = await check('Move this to Thursday at three', move({ person: '', open_record: true }), 'tom-pest');
  expect(pointed.toolUse.input.appointment_id).toBe('tom-pest');
  expect(await check('Move to Thursday at three', move({ person: '' }), 'tom-pest')).toMatchObject({ kind: 'ask', reason: 'no_person' });
});

test('the model is sent the words, a calendar and the kind of record on screen, never who it is', () => {
  const input = VoiceFast.modelInput('move her to Friday', { screen: 'one customer', now: World.NOW });
  expect(input).toContain('2026-12-25 Friday');
  expect(input).toContain('Open on screen: one customer');
  expect(input).not.toMatch(/Jane|Oak St/);
});

test('the read-back is made from the card', () => {
  const said = VoiceFast.readBack({ name: 'reschedule_appointment', input: { new_date: '2026-12-24', new_time_window: '3 PM' } },
    { pinned_appointment: { customer_name: 'Jane Doe', service_type: 'Pest Control', scheduled_date: '2026-12-22', window_start: '09:00' } },
    { contract: { effects: [{ kind: 'comms', label: 'Texts the customer' }] } });
  expect(said).toBe('Move Jane Doe, Pest Control, from Tuesday, December 22 at 9 AM to Thursday, December 24 at 3 PM. The customer gets a message, as the card says. Nothing changes until you confirm.');
});

test.each([
  ['Jane Doe\'s nine o\'clock tomorrow, make it two PM', 'action'],
  ['Jane Doe\'s nine o\'clock tomorrow should be at two PM', 'action'],
  ['Jane Doe at two PM tomorrow instead of nine o\'clock', 'action'],
  ['Jane Doe at nine o\'clock tomorrow instead of two PM', 'ask'],
  ['Jane Doe at two PM tomorrow, nine o\'clock', 'ask'],
])('the new time is the one after "make it" or "should be", or before "instead of": %s', async (words, kind) => {
  expect(await check(words, move({ day: '', current_day: '2026-12-22', current_time: '09:00', time: '14:00' }))).toMatchObject({ kind });
});

describe('"this visit" is the open one, also when its customer is named', () => {
  const price = { action: 'visit_price', person: 'Jane Doe', amount: 80 };
  test('a price for this visit never becomes a price for every visit', async () => {
    const result = await check("Make Jane Doe's price for this visit 80 dollars", price, 'jane-pest');
    expect(result.toolUse.input).toMatchObject({ customer_id: 'jane', new_price: 80, appointment_id: 'jane-pest' });
  });
  test.each(['from 40 dollars to 80 dollars', 'from forty to eighty dollars'])('the old price said first does not make it every visit: %s', async (change) => {
    const result = await check(`Change Jane Doe's price for this visit ${change}`, price, 'jane-pest');
    expect(result.toolUse.input).toMatchObject({ new_price: 80, appointment_id: 'jane-pest' });
  });
  test('"from this visit on" still means every visit', async () => {
    const result = await check("Change Jane Doe's price from this visit on to 80 dollars", price, 'jane-pest');
    expect(result.toolUse.input.appointment_id).toBeUndefined();
  });
  test('a move takes the open visit, not the next one', async () => {
    const result = await check("Move Jane Doe's visit, this one, to March 25th", move({ day: '2027-03-25', time: '' }), 'jane-pest-2');
    expect(result.toolUse.input).toMatchObject({ appointment_id: 'jane-pest-2', new_date: '2027-03-25' });
  });
  test.each([
    ['a price from a later visit on', "Make Jane Doe's price 80 dollars starting with this visit", price, 'jane-pest-2'],
    ["another customer's visit is open", "Make Jane Doe's price for this visit 80 dollars", price, 'tom-pest'],
    ['no visit is open', "Make Jane Doe's price for this visit 80 dollars", price, 'jane'],
  ])("today's path: %s", async (_why, words, fields, screen) => {
    expect((await check(words, fields, screen)).kind).toBe('full_bar');
  });
});

test('a day that can mean two days, with a visit on each, is a question', async () => {
  const visits = ['2026-12-24', '2026-12-31'].map((date) => ({ id: date, customer_id: 'jane', date, time: '09:00', service_type: 'Quarterly Pest Control Service', property_id: null }));
  const fields = { ...empty, ...move({ current_day: '2026-12-31', day: '2026-12-25', time: '' }) };
  const heard = (openVisits) => VoiceFast.ground(fields, { words: "Move Jane Doe's next Thursday visit to Friday", screen: {}, now: World.NOW, find: { ...World.find, comingVisits: async () => openVisits } });
  expect(await heard(visits)).toMatchObject({ kind: 'ask', reason: 'two_visits', choices: [expect.stringContaining('December 24'), expect.stringContaining('December 31')] });
  expect((await heard(visits.slice(1))).toolUse.input.appointment_id).toBe('2026-12-31');
});

describe('where a customer lives', () => {
  const pets = { action: 'save_access', person: 'Mary Smith', pets: 'outdoor cat' };
  test('the city picks one of two people with the same name', async () => {
    expect(await check('Mary Smith in Bradenton has an outdoor cat', { ...pets, left_over: 'in Bradenton' })).toMatchObject({ kind: 'action', toolUse: { input: { customer_id: 'mary2' } } });
  });
  test('a city that is not theirs, or is only mentioned, picks nobody', async () => {
    expect(await check('Mary Smith in Venice has an outdoor cat', { ...pets, left_over: 'in Venice' })).toMatchObject({ kind: 'ask', reason: 'two_people' });
    expect(await check('Jane Doe in Sarasota has an outdoor cat', { ...pets, person: 'Jane Doe', left_over: 'in Sarasota' })).toMatchObject({ kind: 'full_bar', reason: 'words_left_over' });
    expect(await check('Mary Smith has an outdoor cat near Bradenton', pets)).toMatchObject({ kind: 'ask', reason: 'two_people' });
  });
});

test.each([
  ['Two gallons of Talstar P came in today', 'stock_add', 'action'],
  ['Two gallons of Talstar P came in yesterday', 'stock_add', 'full_bar'],
  ['Two gallons of Talstar P came in Friday', 'stock_add', 'full_bar'],
  ['We need two gallons of Talstar P today', 'restock_request', 'full_bar'],
])('a day with stock: %s', async (words, action, kind) => {
  expect(await check(words, { action, product: 'Talstar P', amount: 2, unit: 'gal' })).toMatchObject({ kind });
});

test.each([
  ['Raise Jane Doe\'s pest visits by ten dollars', { action: 'visit_price', person: 'Jane Doe', service: 'pest', amount: 10 }, 'price_not_read'],
  ['We got two thousand ounces of Talstar P', { action: 'stock_add', product: 'Talstar P', amount: 2, unit: 'oz' }, 'amount_not_read'],
])('a number the code does not read whole is no card, even when the model agrees with the part it read: %s', async (words, fields, reason) => {
  expect(await check(words, fields)).toMatchObject({ kind: 'full_bar', reason });
});

// The model's own answers to every test command, recorded by ops/agents/ib-voice-eval.js and replayed here: a change to
// the checks can never bring back a wrong card. "unseen" is the set the model and the code passed
// without having seen it. "commands" is what the three newer sets hold of this part; their questions, texts and house notes come with those parts.
describe('recorded commands', () => {
  const { score } = require('./fixtures/ib-voice/score');
  const recorded = require('./fixtures/ib-voice/recorded.json');
  test.each(Object.keys(recorded))('%s: no wrong card, and 9 of 10 right', async (set) => {
    const wrong = [];
    let right = 0;
    for (const { case: [words, open, want, input], fields } of recorded[set]) {
      const verdict = score(await check(words, fields, open), want === 'answer' ? { kind: want, says: input } : input ? { tool: want, input } : { kind: want });
      if (verdict === 'right') right += 1;
      if (verdict === 'wrong') wrong.push(words);
    }
    expect(wrong).toEqual([]);
    expect(right).toBeGreaterThanOrEqual(Math.ceil(recorded[set].length * 0.9));
  });
});

describe('off the route is no move', () => {
  const World = require('./fixtures/ib-voice/world');
  const { ground } = require('../services/intelligence-bar/voice-fast');
  const check = (words, fields) => ground({ action: 'move_visit', person: 'John Carver', ...fields }, { words, screen: World.screenOf(''), now: World.NOW, find: World.find, technicianId: World.TECHNICIAN });

  test.each([
    'pull John Carver in Venice off my route for the 29th',
    'take John Carver in Venice off the schedule for the 29th',
    'remove John Carver in Venice from my calendar on the 29th',
    'take John Carver in Venice off my pest control route for the 29th',
  ])('%s', async (words) => {
    expect(await check(words, { day: '2026-12-29' })).toMatchObject({ kind: 'full_bar', reason: 'off_the_route' });
  });

  test('also when the day is another one than the visit is on', async () => {
    for (const words of ['take John Carver in Venice off my pest control route for the 30th', 'remove John Carver in Venice from my Venice pest control route on the 30th', 'on my route for the 30th, take John Carver in Venice off']) {
      expect(await check(words, { day: '2026-12-30' })).toMatchObject({ kind: 'full_bar', reason: 'off_the_route' });
    }
  });

  test('a move to the day it is on already changes nothing, so it is no card', async () => {
    expect(await check('pull John Carver in Venice for the 29th', { day: '2026-12-29' })).toMatchObject({ kind: 'full_bar', reason: 'already_then' });
    expect(await check('move John Carver in Venice to the 29th at 3 PM', { day: '2026-12-29', time: '15:00' })).toMatchObject({ kind: 'full_bar', reason: 'already_then' });
    expect((await check('move John Carver in Venice to the 29th at 4 PM', { day: '2026-12-29', time: '16:00' })).toolUse.input).toEqual({ appointment_id: 'john-pest', new_date: '2026-12-29', new_time_window: '4 PM' });
  });

  test('a real move still gets its card', async () => {
    expect(await check('move John Carver in Venice to the 30th', { day: '2026-12-30' })).toMatchObject({ kind: 'action', toolUse: { name: 'reschedule_appointment', input: { appointment_id: 'john-pest', new_date: '2026-12-30' } } });
  });
});

test('"her garage code changed" beside the new code is no note', async () => {
  const words = "Tom Nguyen's garage code changed, it's 9035 now";
  const heard = { action: 'save_access', person: 'Tom Nguyen', garage_code: '9035', access_note: "Tom Nguyen's garage code changed" };
  expect((await check(words, heard)).toolUse.input).toEqual({ customer_id: 'tom', garage_code: '9035' });
});

test('how to get in stays a note beside a code', async () => {
  const words = "Tom Nguyen's lockbox code is 4402, for entry it's the side gate";
  const heard = { action: 'save_access', person: 'Tom Nguyen', lockbox_code: '4402', access_note: "for entry it's the side gate" };
  expect((await check(words, heard)).toolUse.input).toEqual({ customer_id: 'tom', lockbox_code: '4402', access_notes: "for entry it's the side gate" });
  const door = { ...heard, access_note: "Tom Nguyen's main entry is the back door" };
  expect((await check("Tom Nguyen's lockbox code is 4402, Tom Nguyen's main entry is the back door", door)).toolUse.input.access_notes).toContain('back door');
  // The whole note stays when the words after the code say more than that it changed.
  const garage = { action: 'save_access', person: 'Tom Nguyen', garage_code: '9035' };
  for (const note of ["Tom Nguyen's garage code changed, main entry is the back door", "Tom Nguyen's garage code changed, back door entry"]) {
    expect((await check(`${note}, it's 9035`, { ...garage, access_note: note })).toolUse.input.access_notes).toBe(note);
  }
  const unnamed = 'garage code changed, main entry is the back door';
  expect((await check(`Tom Nguyen's ${unnamed}, it's 9035`, { ...garage, access_note: unnamed })).toolUse.input.access_notes).toBe(unnamed);
  const both = { ...heard, access_note: "lockbox code is new, for entry it's the side gate" };
  expect((await check("Tom Nguyen's lockbox code is new, 4402, for entry it's the side gate", both)).toolUse.input.access_notes).toContain('the side gate');
});
