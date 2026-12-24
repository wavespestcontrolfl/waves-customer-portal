/** Part C of the commands from the glasses: a text, a cancellation, a house note, three questions answered by code, and
 * the answer to Waves' own question. Made-up customers, no model, no database. */
jest.mock('../models/db', () => jest.fn(() => { throw new Error('no database here'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const VoiceFast = require('../services/intelligence-bar/voice-fast');
const Question = require('../services/intelligence-bar/voice-question');
const World = require('./fixtures/ib-voice/world');

const empty = Object.fromEntries(Object.entries(VoiceFast.SCHEMA.properties).map(([k, v]) => [k, v.type === 'number' ? 0 : v.type === 'boolean' ? false : '']));
const check = (words, fields, { screen = '', exact, answer, customerId, visitId, technicianId = World.TECHNICIAN, find = World.find } = {}) => VoiceFast.ground({ ...empty, ...fields },
  { words, exact, answer, customerId, visitId, screen: World.screenOf(screen), now: World.NOW, find, technicianId });

describe('a text: his own words, cut from what he said', () => {
  const text = (message, person = 'Jane Doe') => ({ action: 'text_customer', person, message });
  test.each([
    ["text Jane Doe I'm running ten minutes late", "I'm running ten minutes late", "I'm running ten minutes late"],
    ['please tell Jane Doe that the gate was open when I left.', 'the gate was open when i left', 'The gate was open when I left.'],
    ['okay send Jane Doe a message saying we fixed it, thank you', 'we fixed it', 'We fixed it'],
    ["text Jane Doe in Venice I'm at the door", "I'm at the door", "I'm at the door"],
    ["text Jane Doe in Venice I'm at the door", "in Venice I'm at the door", "I'm at the door"],
    ['text Jane Doe something came up at the shop', 'something came up at the shop', 'Something came up at the shop'],
    ["Drop Jane Doe a text that says see you at 8", "see you at 8", "See you at 8"],
    ["I need Jane Doe texted that we're done", "we're done", "We're done"],
    ["we're ten minutes out, send that as a text to Jane Doe", "we're ten minutes out", "We're ten minutes out"],
    ['Jane Doe needs a heads up, text her please unlock the gate', 'unlock the gate', 'Please unlock the gate'],
    ["please text Jane Doe please, we're late", "we're late", "We're late"],
    ['text Jane Doe Hi José!', 'Hi José!', 'Hi José!'], ['text Jane Doe your discount is 10%', 'your discount is 10%', 'Your discount is 10%'], ['text Jane Doe see you at gate #4', 'see you at gate 4', 'See you at gate #4'],
    ["text Jane Doe That's not the price we quoted", "That's not the price we quoted", "That's not the price we quoted"],
    ["tell Jane Doe by text that we're close", "we're close", "We're close"], ["can you text Jane Doe that we're close", "we're close", "We're close"],
    ["text Jane Doe that we're on the way", "that we're on the way", "We're on the way"],
    ['tell Jane Doe that was a wasp nest', 'that was a wasp nest', 'That was a wasp nest'],
    ['let Jane Doe know we are 3.5 miles out', 'We are 3.5 miles out.', 'We are 3.5 miles out'],
  ])('%s', async (words, message, sent) => {
    expect((await check(words, text(message))).toolUse).toEqual({ name: 'send_sms', input: { customer_id: 'jane', message: sent } });
  });
  test.each([
    ['a corrected word', "text Jane Doe I'm running late", "I am running late"],
    ['a word added', "text Jane Doe I'm late", "Hi Jane, I'm late"],
    ['a word lost before it', "text Jane Doe tomorrow that I'm late", "I'm late"],
    ['words lost after it', "text Jane Doe I'm late and move her to Friday", "I'm late"],
    ['the words twice', 'text Jane Doe late late', 'late'],
    ['nothing to say', 'text Jane Doe', ''],
    ['a thing to send', 'text Jane Doe her gate code', 'her gate code'],
    ['a thing to send', 'text Jane Doe the invoice', 'the invoice'],
    ['a time to send it', "text Jane Doe at one that we'll be late", "we'll be late"],
    ['a time to send it', "we'll be late, text Jane Doe at one", "we'll be late"],
    ['his own "I can" lost', 'text Jane Doe I can be there at 3', 'be there at 3'],
    ['"you need to" lost', 'text Jane Doe you need to let the dog in', 'let the dog in'],
    ['a request to Waves', 'text Jane Doe and ask her if the dog is inside', 'ask her if the dog is inside'],
    ['a request to Waves', 'text Jane Doe to see if she is home', 'see if she is home'],
    ['a condition', 'text Jane Doe when I am done', 'when I am done'],
    ['a text to write', 'text Jane Doe something nice about the visit', 'something nice about the visit'],
    ['words on both sides', "text Jane Doe we're late, send that to Tom", "we're late"],
  ])("%s is today's path", async (_why, words, message) => {
    expect(await check(words, text(message))).toMatchObject({ kind: 'full_bar', reason: 'message_not_exact' });
  });
  test('two people with that name: a question, and the answer picks one; no stored address goes to the model', async () => {
    const first = "text Mary Smith I'm on my way to you";
    const fields = text("I'm on my way to you", 'Mary Smith');
    const asked = await check(first, fields);
    expect(asked).toMatchObject({ kind: 'ask', reason: 'two_people', people: ['mary1', 'mary2'] });
    const next = Question.together({ words: first, ...asked }, 'the second one');
    expect(next).toEqual({ words: first, customerId: 'mary2' });
    expect((await check(next.words, fields, { exact: first, customerId: 'mary2' })).toolUse.input).toEqual({ customer_id: 'mary2', message: "I'm on my way to you" });
  });
  test.each([
    ['text Mary Smith we are in Bradenton and running late', 'we are in Bradenton and running late', ''],
    ["text Mary Smith we're in Bradenton and running late", 'were in Bradenton and running late', ''],
    ["text Mary Smith we're at 88 Lake Drive now", "we're at 88 Lake Drive now", '88 Lake Drive'],
  ])('a place in the message does not say which customer: %s', async (words, message, street) => {
    expect((await check(words, { ...text(message, 'Mary Smith'), street })).kind).not.toBe('action');
  });
  test('the last s is dropped only where it says whose visit it is', async () => {
    const one = { ...World.customers.find((c) => c.id === 'jane'), id: 'alex', first_name: 'Alex', last_name: 'Adam' };
    const find = { ...World.find, allCustomers: async () => [...World.customers, one] };
    expect(await check("text Alex Adams I'm outside", text("I'm outside", 'Alex Adams'), { find })).toMatchObject({ kind: 'full_bar', reason: 'person_not_found' });
    const both = { ...World.find, allCustomers: async () => [...World.customers, one, { ...one, id: 'alexs', last_name: 'Adams' }] };
    expect(await check("text Alex Adams I'm outside", text("I'm outside", 'Alex Adam'), { find: both })).toMatchObject({ reason: 'person_not_in_words' });
    expect((await check('cancel Jane Does visit', { action: 'cancel_visit', person: 'Jane Does' })).toolUse.input.appointment_id).toBe('jane-pest');
  });
  test('more people than he can be asked about: no question about only some of them', async () => {
    const more = [1, 2, 3].map((n) => ({ ...World.customers.find((c) => c.id === 'mary1'), id: `mary-${n}`, address_line1: `${n} Test St` }));
    expect(await check("text Mary Smith I'm late", text("I'm late", 'Mary Smith'), { find: { ...World.find, allCustomers: async () => [...World.customers, ...more] } })).toMatchObject({ reason: 'too_many_people' });
  });
  test('two records that read the same are no question he can answer', async () => {
    const twin = { ...World.customers.find((c) => c.id === 'mary1'), id: 'mary3' };
    const find = { ...World.find, allCustomers: async () => [...World.customers, twin] };
    expect(await check("text Mary Smith I'm late", text("I'm late", 'Mary Smith'), { find })).toMatchObject({ kind: 'full_bar', reason: 'people_look_the_same' });
  });
});

test('a name he said that the model missed: never the customer on the screen', async () => {
  const code = { action: 'save_access', open_record: true, gate_code: '3108' };
  expect(await check('for Denise Okafor set the front gate code to 3108', code, { screen: 'tom' })).toMatchObject({ kind: 'full_bar', reason: 'another_person_named' });
  expect((await check('set the front gate code to 3108', code, { screen: 'tom' })).toolUse.input).toEqual({ customer_id: 'tom', property_gate_code: '3108' });
  expect((await check('set Tom Nguyen front gate code to 3108', code, { screen: 'tom' })).toolUse.input.customer_id).toBe('tom');
});

test.each(['go up fifteen dollars on', 'raise', 'bump up fifteen on', 'knock fifteen dollars down on'])('a change by an amount is no new price: %s', async (words) => {
  expect((await check(`${words} Tom Nguyen's pest rate fifteen dollars`, { action: 'visit_price', person: 'Tom Nguyen', service: 'pest', amount: 15 })).kind).not.toBe('action');
  expect((await check("bump Tom Nguyen's pest rate up to 85 dollars", { action: 'visit_price', person: 'Tom Nguyen', service: 'pest', amount: 85 })).toolUse.input).toMatchObject({ customer_id: 'tom', new_price: 85 });
});

test('the "that" before a house note is not part of it', async () => {
  const note = (words, message) => check(words, { action: 'house_note', person: 'Robert Fielding', message });
  expect((await note('house note for Robert Fielding that he wants a call from the driveway', 'that he wants a call from the driveway')).toolUse.input.note).toBe('He wants a call from the driveway');
  expect((await note('house note for Robert Fielding that was a wasp nest by the door', 'that was a wasp nest by the door')).toolUse.input.note).toBe('That was a wasp nest by the door');
});

test('a name with an s and no apostrophe, as speech to text writes it', async () => {
  for (const person of ['karen whitlocks', 'Karen Whitlock']) {
    expect((await check('house note for karen whitlocks house the dog bites', { action: 'house_note', person, message: 'the dog bites' })).toolUse.input).toEqual({ customer_id: 'karen', note: 'The dog bites' });
  }
  expect(await check('text karen whit we are here', { action: 'text_customer', person: 'Karen Whitlock', message: 'we are here' })).toMatchObject({ reason: 'person_not_in_words' });
});

test('whose note it is does not go into the note', async () => {
  const note = (words, message, street = '') => check(words, { action: 'house_note', person: 'Robert Fielding', street, message });
  expect((await note('new home note, Robert Fielding, elderly owner, ring twice', 'Robert Fielding, elderly owner, ring twice')).toolUse.input.note).toBe('Elderly owner, ring twice');
  expect((await note('house note, Robert Fielding has two dogs', 'Robert Fielding has two dogs')).toolUse.input.note).toBe('Robert Fielding has two dogs');
  expect((await note('house note Robert Fielding: Robert, the son, is deaf', 'Robert, the son, is deaf')).toolUse.input.note).toBe('Robert, the son, is deaf');
  expect(await note('house note Robert Fielding elderly owner', 'Robert Fielding elderly owner')).toMatchObject({ reason: 'note_not_exact' }); // no way to tell
  expect((await note("add a home note on Robert Fielding's place: beehives by the fence", 'beehives by the fence')).toolUse.input.note).toBe('Beehives by the fence');
});

test('a code in a house note is no gate-code card either', async () => {
  expect(await check('house note for Tom Nguyen gate code is 4419', { action: 'save_access', person: 'Tom Nguyen', gate_code: '4419' })).toMatchObject({ kind: 'full_bar', reason: 'note_or_code' });
});

test('words left over that say nothing new', async () => {
  const code = (words) => check(words, { action: 'save_access', person: 'Jane Doe', garage_code: '2580', left_over: words });
  expect((await code("Jane Doe's garage code changed, it's now 2580")).toolUse.input).toEqual({ customer_id: 'jane', garage_code: '2580' });
  expect(await code("Jane Doe's garage code changed, it's now 2580, text her that")).toMatchObject({ reason: 'words_left_over' });
  expect((await check('house note for this customer the dog bites', { action: 'house_note', person: '`', open_record: true, message: 'the dog bites' }, { screen: 'robert' })).toolUse.input.customer_id).toBe('robert');
  const day = (words, left) => check(words, { action: 'my_schedule', day: '2026-12-21', left_over: left });
  expect((await day('anything on my route today', 'anything on my route today')).kind).toBe('answer');
  expect(await day('anything on my route today and cancel it', 'cancel it')).toMatchObject({ reason: 'words_left_over' });
});

describe('a house note', () => {
  const note = (message, over = {}) => ({ action: 'house_note', person: 'Jane Doe', message, ...over });
  test('his words, for the person named or on screen', async () => {
    expect((await check('house note for Jane Doe: the pump is on the left side', note('the pump is on the left side'))).toolUse)
      .toEqual({ name: 'add_house_note', input: { customer_id: 'jane', note: 'The pump is on the left side' } });
    expect((await check('add a house note the dog is friendly', note('the dog is friendly', { person: '', open_record: true }), { screen: 'tom' })).toolUse.input.customer_id).toBe('tom');
  });
  test('a pet or a day the model also heard in the note changes nothing', async () => {
    expect((await check('house note for Jane Doe: the plumber comes Tuesday, dog is loose', note('the plumber comes Tuesday, dog is loose', { pets: 'dog is loose', day: '2026-12-22', street: '",' }))).toolUse.input)
      .toEqual({ customer_id: 'jane', note: 'The plumber comes Tuesday, dog is loose' });
    expect((await check('tomorrow put a house note on Jane Doe dog is loose', note('dog is loose', { day: '2026-12-22' }))).kind).toBe('full_bar');
  });
  test('a word of the note that the model took for the street is not lost', async () => {
    const park = (over) => check('stick a house note on John Carver in Venice park on the street not the driveway', note('on the street not the driveway', { person: 'John Carver', ...over }));
    expect((await park({ street: 'Venice park' })).kind).toBe('full_bar');
    expect((await park({ street: 'Venice', message: 'park on the street not the driveway' })).toolUse.input).toEqual({ customer_id: 'john', note: 'Park on the street not the driveway' });
  });
  test('a code is never put in the note', async () => {
    expect((await check('house note for Jane Doe the gate code is 4512', note('the gate code is 4512'))).kind).toBe('full_bar');
  });
  test('only when he said house note: a note can also mean the visit or the way in', async () => {
    expect((await check('note for Jane Doe the dog is friendly', note('the dog is friendly'))).kind).toBe('full_bar');
  });
});

describe('a cancellation is one visit', () => {
  const cancel = (over = {}) => ({ action: 'cancel_visit', person: 'Jane Doe', ...over });
  test.each([
    ["cancel Jane Doe's visit", {}, 'jane-pest'],
    ['cancel Jane Doe tomorrow', { day: '2026-12-22' }, 'jane-pest'],
    ["call off Jane Doe's March visit", {}, 'jane-pest-2'],
    ["take Jane Doe's visit off the schedule", {}, 'jane-pest'], ["Jane Doe's visit, call it off", {}, 'jane-pest'], ["okay so go ahead and just cancel Jane Doe's visit for me please, thanks", {}, 'jane-pest'], ["Jane Doe's not happening tomorrow, cancel it", { current_day: '2026-12-22' }, 'jane-pest'],
    ['cancel the Jon Carver Ellenton visit', { person: 'Jon Carver', street: 'Ellenton' }, 'jon-pest'],
    ["cancel Robert Fielding's lawn visit", { person: 'Robert Fielding', service: 'lawn' }, 'robert-lawn'],
  ])('%s', async (words, over, id) => {
    expect((await check(words, cancel(over))).toolUse).toEqual({ name: 'cancel_appointment', input: { appointment_id: id } });
  });
  test('"this visit" is the open one', async () => {
    expect((await check('cancel this visit', cancel({ person: '', open_record: true }), { screen: 'jane-pest-2' })).toolUse.input.appointment_id).toBe('jane-pest-2');
  });
  test('"her next appointment" is the next one, whichever is open', async () => {
    const her = (words) => check(words, cancel({ person: '', open_record: true }), { screen: 'jane-pest-2' });
    expect((await her('cancel her next appointment')).toolUse.input.appointment_id).toBe('jane-pest');
    expect((await her('cancel her appointment')).toolUse.input.appointment_id).toBe('jane-pest-2');
    expect((await check('cancel her appointment', cancel({ person: 'her' }), { screen: 'jane-pest-2' })).toolUse.input.appointment_id).toBe('jane-pest-2');
  });
  test.each([
    ['cancel Jane Doe', {}], ["cancel Jane Doe's service", { service: 'service' }], ["cancel Jane Doe's plan visit", {}], ["cancel all of Jane Doe's visits", {}],
    ["cancel Jane Doe's visit and don't text her", {}], ["cancel Jane Doe's visit and charge the fee", {}], ["cancel Jane Doe's visit because she moved", {}],
    ["don't lose Jane Doe's visit", {}], ["Do not cancel Jane Doe's appointment tomorrow", { day: '2026-12-22' }], ["don't cancel Jane Doe's visit", {}], ["never cancel Jane Doe's visit tomorrow", { day: '2026-12-22' }],
    ["cancel Jane Doe's visit without sending her an SMS", {}], ["cancel Jane Doe's visit quietly", {}], ["cancel Jane Doe's pest and lawn visit", { service: 'pest and lawn' }], ["cancel Jane Doe's visit", { service: 'lawn' }], ["have we canceled Jane Doe's visit tomorrow", { current_day: '2026-12-22' }], ["cancel Jane Doe's lawn visit", {}], ["cancel Jane Doe's visit and call her", {}],
    ["cancel Jane Doe's visit tomorrow if it rains", { day: '2026-12-22' }], ["cancel Jane Doe's visit unless she calls", {}], ["did we cancel Jane Doe's visit tomorrow", { day: '2026-12-22' }],
    ["should I cancel Jane Doe's visit tomorrow", { day: '2026-12-22' }], ["I don't want you to go ahead and cancel Jane Doe's visit tomorrow", { day: '2026-12-22' }],
  ])("today's path: %s", async (words, over) => { expect((await check(words, cancel(over))).kind).toBe('full_bar'); });
  test('her monthly visit is not the quarterly one', async () => {
    expect(await check("cancel Jane Doe's monthly pest visit", cancel({ service: 'monthly pest' }))).toMatchObject({ kind: 'ask', reason: 'no_visit_fits' });
  });
  test('words left over that only say which customer must be right about that customer', async () => {
    const jon = (left_over) => check("I gotta cancel Jon Carver's appointment, the Ellenton one on River Road", cancel({ person: 'Jon Carver', left_over }));
    expect((await jon('the Ellenton one on River Road')).toolUse?.input).toEqual({ appointment_id: 'jon-pest' });
    expect((await jon('the Venice one')).kind).toBe('full_bar');
  });
  test('what is really booked: a visit that was moved away is not the next one', async () => {
    const find = { ...World.find, comingVisits: async () => (await World.find.openVisits('jane')).slice(1) };
    expect((await check("cancel Jane Doe's visit", cancel(), { find })).toolUse.input.appointment_id).toBe('jane-pest-2');
  });
  test('two kinds of visit: which one?', async () => {
    expect(await check("cancel Robert Fielding's visit", cancel({ person: 'Robert Fielding' }))).toMatchObject({ kind: 'ask', reason: 'two_visits' });
  });
});

test.each([
  ["don't move Jane Doe to Wednesday at 2", { action: 'move_visit', day: '2026-12-23', time: '14:00' }], ["please do not book Jane Doe for pest Wednesday at 2", { action: 'book_visit', service: 'pest', day: '2026-12-23', time: '14:00' }],
  ["never text Jane Doe we're late", { action: 'text_customer', message: "we're late" }], ["don't put Adam on Jane Doe tomorrow", { action: 'assign_technician', technician: 'Adam', day: '2026-12-22' }],
  ['move Jane Doe to Wednesday at 2 if it rains', { action: 'move_visit', day: '2026-12-23', time: '14:00' }],
])('told not to, or only if: no card. %s', async (words, fields) => {
  expect((await check(words, { person: 'Jane Doe', ...fields })).kind).toBe('full_bar');
});
test('"see if you can" is a plain request, and a "don\'t" of his own words is theirs', async () => {
  expect((await check('see if you can move Jane Doe to Wednesday at 2', { action: 'move_visit', person: 'Jane Doe', day: '2026-12-23', time: '14:00' })).toolUse.name).toBe('reschedule_appointment');
  expect((await check("text Jane Doe don't move the car, we're coming", { action: 'text_customer', person: 'Jane Doe', message: "don't move the car, we're coming" })).toolUse.input.message).toBe("Don't move the car, we're coming");
  expect((await check("house note for Jane Doe don't move the planters", { action: 'house_note', person: 'Jane Doe', message: "don't move the planters" })).toolUse.input.note).toBe("Don't move the planters");
});

describe('three questions answered by code', () => {
  test('the next stop is the first one he has not reached', async () => {
    expect((await check("what's my next stop", { action: 'next_stop' })).reply).toBe('Your next stop is Sam Porter at 2 PM, 18 Cedar Ct, Nokomis. Seasonal Mosquito Control Service.');
    const stops = await World.find.dayStops(World.TECHNICIAN, '2026-12-21');
    const left = (list) => ({ find: { ...World.find, dayStops: async () => list } });
    expect((await check("what's next", { action: 'next_stop' }, left(stops.slice(0, 1)))).reply).toBe('Olivia Park is your last stop today.');
    expect((await check("what's next", { action: 'next_stop' }, left([]))).reply).toBe('You have no more stops today.');
  });
  test('"after this" is after the stop he is at; on the road it is a question for the usual path', async () => {
    const [here, ...rest] = await World.find.dayStops(World.TECHNICIAN, '2026-12-21');
    const said = (words, list) => check(words, { action: 'next_stop' }, { find: { ...World.find, dayStops: async () => list } });
    for (const words of ['Where am I headed after this?', 'who do I have after this one', "After I wrap up here, who's the next customer?", "once I'm done here where to"]) {
      expect((await said(words, [here, ...rest])).reply).toMatch(/^Your next stop is Sam Porter/);
      expect((await said(words, rest)).kind).toBe('full_bar');
    }
    expect((await said('who do I have after this one and the next', [here, ...rest])).kind).toBe('full_bar');
  });
  test.each([['Am I working Christmas Eve?', '2026-12-24', 'You have 1 stop on Thursday, December 24'], ['do i have anything on christmas day', '2026-12-25', 'You have no stops on Friday, December 25'],
    ["what's on my schedule for New Year's Day", '2027-01-01', 'You have no stops on Friday, January 1']])('%s', async (words, day, said) => {
    expect((await check(words, { action: 'my_schedule', day })).reply).toContain(said);
    expect((await check(words.replace(/christmas|new year/i, 'the day after $&'), { action: 'my_schedule', day })).kind).not.toBe('answer');
  });
  test('his schedule on a day', async () => {
    const schedule = (words, over = {}) => check(words, { action: 'my_schedule', ...over });
    expect((await schedule("what's on my schedule Wednesday", { day: '2026-12-23' })).reply).toBe('You have 2 stops on Wednesday, December 23: 10 AM Mary Smith, Sarasota; 10 AM Robert Fielding, Venice.');
    expect((await schedule("what's left today", { day: '2026-12-21' })).reply).toMatch(/^You have 3 stops left today: 8 AM Olivia Park, Osprey;/);
    expect((await schedule('what do I have Friday', { day: '2026-12-25' })).reply).toBe('You have no stops on Friday, December 25.');
    expect((await schedule('what do I have Friday', { day: '2026-12-24' })).kind).toBe('ask'); // the model and the words differ
    expect((await schedule("what's on Adam's schedule Wednesday", { day: '2026-12-23', technician: 'Adam' })).kind).toBe('full_bar');
    expect((await check('what do I have Friday', { action: 'my_schedule', day: '2026-12-25' }, { technicianId: null })).kind).toBe('full_bar');
  });
  test.each([
    ['my_schedule', 'what does my week look like'], ['my_schedule', 'how many stops do I have in Venice today'], ['my_schedule', 'what does Miguels route look like today'], ['my_schedule', 'how many lawn visits do I have today'], ['my_schedule', 'who am I working with today'], ['my_schedule', "what's Miguel's schedule"], ['my_schedule', 'what did I do yesterday'], ['my_schedule', 'how much do I make today'],
    ['next_stop', "who's after my next stop"], ['next_stop', "what's my first stop tomorrow"], ['next_stop', "what's my next stop on December 30th"], ['next_stop', "what's my next stop at 4 PM"], ['next_stop', "what's Miguel's next stop"], ['next_stop', 'how far is my next stop'],
    ['next_visit', 'when is the March visit for Jane Doe'], ['next_visit', "when is Jane Doe's next pest visit"], ['next_visit', "when is Jane Doe's next visit at 1 PM"], ['next_visit', 'when is Jane Doe next and what does she owe'], ['next_visit', 'is Jane Doe booked on Tuesday'], ['next_visit', "when was Jane Doe's last visit"], ['next_visit', "who's doing Jane Doe's next visit"], ['next_visit', "how much is Jane Doe's next visit"],
  ])("another question, whatever the model made of it: %s, %s", async (action, words) => {
    expect((await check(words, { action, ...(action === 'next_visit' ? { person: 'Jane Doe' } : {}) })).kind).toBe('full_bar');
  });
  test.each(["what's today's schedule", "what's left today", 'what do I have today', "read me today's stops"])('%s', async (words) => {
    expect((await check(words, { action: 'my_schedule', day: '2026-12-21' })).reply).toMatch(/^You have 3 stops left today/);
  });
  test('more stops than an ear can hold are counted, not read', async () => {
    const stops = await World.find.dayStops(World.TECHNICIAN, '2026-12-22');
    const find = { ...World.find, dayStops: async () => Array(8).fill(stops[0]) };
    expect((await check("what's my schedule tomorrow", { action: 'my_schedule', day: '2026-12-22' }, { find })).reply).toMatch(/^You have 8 stops on Tuesday, December 22: .*; and 3 more\.$/);
  });
  test("a customer's next visit", async () => {
    const next = (person, over = {}) => check(`when is ${person} booked next`, { action: 'next_visit', person, ...over });
    expect((await next('Jane Doe')).reply).toBe("Jane Doe's next visit is Tuesday, December 22 at 9 AM. Quarterly Pest Control Service.");
    expect((await next('Denise Okafor')).reply).toBe('Denise Okafor has no visit booked.');
    expect((await check('when is Jane Doe booked next for lawn', { action: 'next_visit', person: 'Jane Doe', service: 'lawn' })).reply)
      .toBe("Jane Doe has no lawn visit booked. The next visit is Tuesday, December 22 at 9 AM. Quarterly Pest Control Service.");
    const find = { ...World.find, comingVisits: async () => [] }; // on the calendar, but held, moved away or done
    expect((await check('when is Jane Doe booked next', { action: 'next_visit', person: 'Jane Doe' }, { find })).reply).toBe('Jane Doe has no visit booked.');
    expect((await next('Mary Smith')).kind).toBe('ask');
  });
});

test('a street type he said must be the right one', async () => {
  const late = (words, street, left_over = '') => check(words, { action: 'text_customer', person: 'Mary Smith', message: "I'm late", street, left_over });
  expect((await late("text Mary Smith on Palm Avenue I'm late", 'Palm Avenue')).toolUse.input.customer_id).toBe('mary1');
  for (const street of ['Palm Drive', 'Palm']) expect(await late("text Mary Smith on Palm Drive I'm late", street)).toMatchObject({ kind: 'full_bar', reason: 'street_not_matched' });
  expect((await check('cancel Jane Doe on Bay Boulevard her visit', { action: 'cancel_visit', person: 'Jane Doe' })).kind).toBe('full_bar');
});

test('a monthly visit is not a bi-monthly one', async () => {
  const cancel = (often) => check(`cancel Robert Fielding's ${often} lawn visit`, { action: 'cancel_visit', person: 'Robert Fielding', service: `${often} lawn` });
  expect((await cancel('monthly')).kind).not.toBe('action');
  for (const often of ['bimonthly', 'bi-monthly']) expect((await cancel(often)).toolUse.input.appointment_id).toBe('robert-lawn');
});

test.each([["that won't work", "That won't work"], ["won't work", null], ['that needs to be fixed', 'That needs to be fixed'], ['that spray smells', null]])('the "that" of his own sentence stays: %s', async (message, said) => {
  expect((await check(`text Jane Doe that ${message.replace(/^that /, '')}`, { action: 'text_customer', person: 'Jane Doe', message })).toolUse?.input.message ?? null).toBe(said);
});

test('a visit that is under way, or at another home than the street he said, is not canceled', async () => {
  const cancel = (words, over) => check(words, { action: 'cancel_visit', person: 'Jane Doe' }, { find: { ...World.find, comingVisits: async (id) => (await World.find.comingVisits(id)).map((v, i) => (i ? v : { ...v, ...over })) } });
  expect(await cancel("cancel Jane Doe's next appointment", { here: true })).toMatchObject({ kind: 'full_bar', reason: 'visit_under_way' });
  expect(await cancel("cancel Jane Doe's visit on Oak Street", { service_address_line1: '9 Rental Road' })).toMatchObject({ kind: 'full_bar', reason: 'visit_at_another_home' });
  expect((await cancel("cancel Jane Doe's visit on Oak Street", {})).kind).toBe('action');
});

test('a callback is not the regular visit', async () => {
  const cancel = (service, find = World.find) => check(`cancel Jane Doe's ${service} visit`, { action: 'cancel_visit', person: 'Jane Doe', service }, { find });
  expect((await cancel('pest callback')).kind).not.toBe('action');
  const callback = { ...World.find, comingVisits: async (id) => (await World.find.comingVisits(id)).slice(0, 1).map((v) => ({ ...v, service_type: 'Pest Control Re-Service' })) };
  expect((await cancel('pest callback', callback)).toolUse.input.appointment_id).toBe('jane-pest');
  for (const other of ['regular pest', 'ant callback', 'monthly pest callback']) expect((await cancel(other, callback)).kind).not.toBe('action');
});

test('"next" with a long name of the service is the next one, whichever is open; a question cancels nothing', async () => {
  const words = 'cancel her next quarterly pest control visit';
  const screen = 'jane-pest-2';
  const over = { screen, find: World.find };
  expect((await check(words, { action: 'cancel_visit', open_record: true, service: 'quarterly pest control' }, over)).toolUse?.input.appointment_id).toBe('jane-pest');
  for (const asked of ['Jane Doe, is her appointment canceled?', "Jane Doe's visit canceled?", "Jane Doe's visit is canceled?"]) expect((await check(asked, { action: 'cancel_visit', person: 'Jane Doe' })).kind).toBe('full_bar');
  expect((await check("I need Jane Doe's visit canceled", { action: 'cancel_visit', person: 'Jane Doe' })).toolUse.input.appointment_id).toBe('jane-pest');
  for (const asked of ['what time is this appointment', 'what time is that appointment']) expect(await check(asked, { action: 'next_visit', open_record: true }, over)).toMatchObject({ kind: 'full_bar', reason: 'another_question' });
});

test('a name inside the message is not who gets it', async () => {
  expect((await check('text this customer, Jane Doe is on the way', { action: 'text_customer', person: 'Jane Doe', message: 'Jane Doe is on the way' }, { screen: 'tom' })).kind).toBe('full_bar');
  for (const message of ['Jane Doe is on the way', 'is on the way']) expect(await check('text him that Jane Doe is on the way', { action: 'text_customer', person: 'Jane Doe', message }, { screen: 'tom' })).toMatchObject({ kind: 'full_bar', reason: 'message_not_exact' });
});

test('a time to send it is not part of the message, even when the model says so', async () => {
  for (const message of ["at 5 tonight that we're confirmed for tomorrow", "at 5 tonight saying we're on our way"]) expect(await check(`text Jane Doe ${message}`, { action: 'text_customer', person: 'Jane Doe', message })).toMatchObject({ kind: 'full_bar', reason: 'message_not_exact' });
});

test('a last word the model left out is not lost', async () => {
  const late = (message) => check("text Jane Doe we'll call you", { action: 'text_customer', person: 'Jane Doe', message });
  expect(await late("we'll call")).toMatchObject({ kind: 'full_bar', reason: 'message_not_exact' });
  expect((await late("we'll call you")).toolUse.input.message).toBe("We'll call you");
});

test('off his route is not canceled', async () => {
  for (const words of ['take Jane Doe off my route tomorrow', 'take Jane Doe off the route tomorrow', 'remove Jane Doe from my schedule tomorrow']) {
    expect((await check(words, { action: 'cancel_visit', person: 'Jane Doe', current_day: '2026-12-22' })).kind).toBe('full_bar');
  }
});

test('a termite inspection when he asks for the termite visit is no "none booked"', async () => {
  const find = { ...World.find, comingVisits: async (id) => (await World.find.comingVisits(id)).map((v) => ({ ...v, service_type: 'Annual Termite Inspection' })) };
  expect(await check("when is Jane Doe's next termite visit", { action: 'next_visit', person: 'Jane Doe', service: 'termite' }, { find })).toMatchObject({ kind: expect.stringMatching(/^(?:full_bar|answer)$/) });
  expect((await check("when is Jane Doe's next termite visit", { action: 'next_visit', person: 'Jane Doe', service: 'termite' }, { find })).reply || '').not.toContain('has no');
});

test('the open customer lives where he says, or it is somebody else', async () => {
  const cancel = (street) => check(`cancel her visit in ${street}`, { action: 'cancel_visit', open_record: true, street }, { screen: 'mary1' });
  expect(await cancel('Bradenton')).toMatchObject({ kind: 'full_bar', reason: 'street_not_matched' });
  expect((await cancel('Sarasota')).toolUse.input.appointment_id).toBe('mary1-pest');
});

test('a service he names must be the booked one', async () => {
  const cancel = (service) => check(`cancel Robert Fielding's ${service} visit`, { action: 'cancel_visit', person: 'Robert Fielding', service });
  expect((await cancel('lawn aeration')).kind).not.toBe('action');
  for (const service of ['lawn', 'lawn care', 'lawn treatment']) expect((await cancel(service)).toolUse.input.appointment_id).toBe('robert-lawn');
});

test('Alex Adam or Alex Adams: a question, whichever the model wrote', async () => {
  const jane = World.customers.find((c) => c.id === 'jane');
  const both = [{ ...jane, id: 'alex', first_name: 'Alex', last_name: 'Adam', address_line1: '1 Test St' }, { ...jane, id: 'alexs', first_name: 'Alex', last_name: 'Adams', address_line1: '2 Test St' }];
  const find = { ...World.find, allCustomers: async () => [...World.customers, ...both] };
  for (const person of ['Alex Adam', 'Alex Adams']) expect(await check('cancel Alex Adams visit', { action: 'cancel_visit', person }, { find })).toMatchObject({ kind: 'ask', reason: 'two_people' });
});

test('a message keeps the point of a number', async () => {
  expect((await check('text Jane Doe .5 inches of water is enough', { action: 'text_customer', person: 'Jane Doe', message: '.5 inches of water is enough' })).toolUse.input.message).toBe('.5 inches of water is enough');
});

test.each(['the spray is safe for pets', 'keep the dog inside for 30 minutes', 'stay off the lawn for an hour', 'the dog can go out after thirty minutes', 'the kids can play in 2 hours', 'you can reenter the treated area in 30 minutes', 'pets can go outside in 30 minutes', 'the spray is pet safe once it dries', 'You can return indoors 30 minutes after treatment', "it's safe once it dries", 'the spray is EPA-approved', 'the spray will be safe an hour out', 'the treatment is non-toxic', "we're ten minutes out, the dog can go out in an hour"])('what the label decides goes to the usual path: %s', async (message) => {
  expect(await check(`text Jane Doe ${message}`, { action: 'text_customer', person: 'Jane Doe', message })).toMatchObject({ kind: 'full_bar', reason: 'label_facts_first' });
});

test('"my visit" with her, and the home he named, are the visit that is canceled', async () => {
  const cancel = (words, over, street = '') => check(words, { action: 'cancel_visit', person: 'Jane Doe', street }, { find: { ...World.find, comingVisits: async (id) => (await World.find.comingVisits(id)).map((v) => ({ ...v, ...over })) } });
  expect((await cancel("cancel my next visit with Jane Doe", {})).toolUse.input.appointment_id).toBe('jane-pest');
  expect(await cancel("cancel my next visit with Jane Doe", { technician_id: 'somebody' })).toMatchObject({ kind: 'full_bar', reason: 'not_his_visit' });
  const { address_line1: home, city } = World.customers.find((c) => c.id === 'jane');
  const words = `cancel Jane Doe on ${home} her visit`;
  expect((await cancel(words, { service_address_line1: home, service_address_city: city }, home)).kind).toBe('action');
  for (const other of ['9 Rental Row', home.replace(/ \w+$/, ' Terrace')]) expect(await cancel(words, { service_address_line1: other, service_address_city: city }, home)).toMatchObject({ kind: 'full_bar', reason: 'visit_at_another_home' });
});

test('"please tell him" after the name is for the customer: never cut off', async () => {
  const late = (words) => check(words, { action: 'text_customer', person: 'Jane Doe', message: 'the gate is locked' });
  expect(await late('text Jane Doe please tell him the gate is locked')).toMatchObject({ kind: 'full_bar', reason: 'message_not_exact' });
  expect((await late('text Jane Doe and tell her the gate is locked')).toolUse.input.message).toBe('The gate is locked');
});

test.each(["I'll be there in 20 minutes, please keep the dog inside", "we're running an hour late", "Adam is fifteen minutes out", 'please keep the dog inside', 'I will be at your gate in ten minutes'])('an arrival time is no label matter: %s', async (message) => {
  expect((await check(`text Jane Doe ${message}`, { action: 'text_customer', person: 'Jane Doe', message })).kind).toBe('action');
});

test('"my next stop at Tom\'s" is no visit of another technician', async () => {
  const find = { ...World.find, comingVisits: async (id) => (await World.find.comingVisits(id)).map((v) => ({ ...v, technician_id: 'somebody' })) };
  const next = (words, over) => check(words, { action: 'next_visit', person: 'Tom Nguyen' }, over);
  expect((await next("When's my next stop at Tom Nguyen's?")).kind).toBe('answer');
  expect(await next("When's my next stop at Tom Nguyen's?", { find })).toMatchObject({ kind: 'full_bar', reason: 'another_question' });
  expect((await next('When is Tom Nguyen booked next?', { find })).kind).toBe('answer');
});

describe("the answer to Waves' own question", () => {
  test('a text has no place for a time in the answer to "which customer?"', async () => {
    const answered = (answer) => check(`text I'm running late, ${answer}`, { action: 'text_customer', person: 'Jane Doe', message: "I'm running late" }, { exact: "text I'm running late", answer });
    expect((await answered('Jane Doe')).toolUse.input).toEqual({ customer_id: 'jane', message: "I'm running late" });
    expect(await answered('Jane Doe tomorrow morning')).toMatchObject({ kind: 'full_bar', reason: 'more_than_who' });
  });
  test('the visit he was asked about is the one that moves, or none', async () => {
    const asked = await check('move Jane Doe', { action: 'move_visit', person: 'Jane Doe' });
    expect(asked).toMatchObject({ kind: 'ask', reason: 'no_day', visitId: 'jane-pest' });
    const answered = (visitId) => check('move Jane Doe, Friday at 3', { action: 'move_visit', person: 'Jane Doe', day: '2026-12-25', time: '15:00' }, { visitId });
    expect((await answered('jane-pest')).toolUse.input.appointment_id).toBe('jane-pest');
    expect(await answered('closed-meanwhile')).toMatchObject({ kind: 'full_bar', reason: 'visit_changed' });
  });
  test('the customer he picked by address has a visit at another home: today\'s path', async () => {
    const find = { ...World.find, openVisits: async (id) => (await World.find.openVisits(id)).map((v) => ({ ...v, service_address_line1: '9 Rental Row' })) };
    expect(await check('move Mary Smith to Friday at 3', { action: 'move_visit', person: 'Mary Smith', day: '2026-12-25', time: '15:00' }, { customerId: 'mary2', find })).toMatchObject({ kind: 'full_bar', reason: 'visit_at_another_home' });
  });
  test('a customer picked before does not cover somebody else he names now', async () => {
    const move = (words, person) => check(words, { action: 'move_visit', person, day: '2026-12-25', time: '15:00' }, { customerId: 'mary2' });
    expect(await move('move Mary Smith to Friday at 3, Jane Doe', 'Mary Smith')).toMatchObject({ kind: 'full_bar', reason: 'another_person_named' });
    expect(await move('move Mary Smith, Jane to Friday at 3', 'Jane')).toMatchObject({ kind: 'full_bar', reason: 'another_person_named' });
    expect(Question.together({ reason: 'no_day', words: 'move Mary Smith', choices: [], customerId: 'mary2' }, 'move Jane Doe to Friday')).toBeNull();
  });
  const question = (reason, over = {}) => ({ words: 'move Mary Smith to Tuesday at 2', action: 'move_visit', reason, choices: [], people: [], ...over });
  const twins = { choices: ['Mary Smith, 4 Palm Ave, Sarasota', 'Mary Smith, 88 Lake Dr, Bradenton'], people: ['mary1', 'mary2'] };
  test.each([
    ['the one on Palm', 'mary1'], ['Bradenton', 'mary2'], ['the second one', 'mary2'], ['um the Bradenton one please', 'mary2'], ['Mary Smith on Lake Drive', 'mary2'], ['Palm Avenue in Sarasota', 'mary1'],
  ])('"%s" is one of the two', (answer, customerId) => {
    expect(Question.together(question('two_people', twins), answer)).toEqual({ words: 'move Mary Smith to Tuesday at 2', customerId });
  });
  test.each([['Mary Smith'], ['the third one'], ['Sarasota or Bradenton'], ['never mind'], ['no, Tom Nguyen'], ["cancel that, what's my next stop"],
    ['Bradenton but wait until tomorrow'], ['the Bradenton one and make it 3'], ['Bradenton at 3'], ['the second one if she is home']])('"%s" picks none', (answer) => {
    expect(Question.together(question('two_people', twins), answer)).toBeNull();
  });
  test('a day or a yes completes the command; an answer that replaces something is read by today\'s path', () => {
    expect(Question.together(question('no_day', { words: 'move Jane Doe' }), 'Thursday at three')).toEqual({ words: 'move Jane Doe, Thursday at three' });
    const onScreen = question('no_person', { words: 'move to Thursday', choices: ['Yes, Tom Nguyen'], people: ['tom'] });
    expect(Question.together(onScreen, 'yes please')).toEqual({ words: 'move to Thursday', customerId: 'tom' });
    expect(Question.together(onScreen, 'Jane Doe')).toEqual({ words: 'move to Thursday, Jane Doe' });
    expect(Question.together(question('no_day', { customerId: 'mary2' }), 'Thursday')).toEqual({ words: 'move Mary Smith to Tuesday at 2, Thursday', customerId: 'mary2' }); // picked one question earlier
    const four = question('two_people', { people: ['a', 'b', 'c', 'd'], choices: ['Mary Smith, 1 Oak Street', 'Mary Smith, 2 Elm Street', 'Mary Smith, 3 Fig Street', 'Mary Smith, 4 Bay Street'] });
    expect(Question.together(four, 'the second one')).toBeNull(); // four are not read aloud, so there is no second
    expect(Question.together(four, 'Elm Street')).toMatchObject({ customerId: 'b' });
    expect(Question.together(question('day_unclear'), 'Wednesday')).toBeNull();
    expect(Question.together(question('already_booked'), 'book another')).toBeNull();
  });
});

test('a move that takes later visits of the plan along says how many', () => {
  const move = (occurrences) => VoiceFast.readBack({ name: 'reschedule_appointment', input: { new_date: '2026-12-24' } },
    { pinned_appointment: { customer_name: 'Jane Doe', service_type: 'Quarterly Pest Control Service', scheduled_date: '2026-12-22' }, ...(occurrences ? { series_move: { occurrences } } : {}) }, { contract: { effects: [] } });
  expect(move([{}, {}, {}])).toContain(' This also moves 2 later visits.');
  expect(move([{}])).not.toContain('later');
  expect(move()).not.toContain('later');
});

test('what is said with the new cards comes from the card', () => {
  const card = (over) => ({ contract: { effects: [], ...over } });
  expect(VoiceFast.readBack({ name: 'send_sms', input: { message: "I'm late" } }, { pinned_recipient: { name: 'Jane Doe' } }, card({ effects: [{ kind: 'comms', label: 'x' }] })))
    .toBe('Text Jane Doe: "I\'m late" Nothing changes until you confirm.');
  const cancellation = { appointment: { customer_name: 'Jane Doe', service_type: 'Quarterly Pest Control Service', scheduled_date: '2026-12-22' }, linked_visits: [{}] };
  expect(VoiceFast.readBack({ name: 'cancel_appointment', input: {} }, { cancellation }, card({ notifies_customer: true, effects: [{ kind: 'comms', label: 'x' }, { kind: 'billing', label: 'y' }] })))
    .toBe('Cancel Jane Doe, Quarterly Pest Control Service, Tuesday, December 22. 1 linked visit is canceled too. The card says what happens to the bill. The card says whether the customer gets a message. Nothing changes until you confirm.');
});
