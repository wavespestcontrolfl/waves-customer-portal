/** Part C of the commands from the glasses: a text, a cancellation, a house note, three questions answered by code, and
 * the answer to Waves' own question. Made-up customers, no model, no database. */
jest.mock('../models/db', () => jest.fn(() => { throw new Error('no database here'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const VoiceFast = require('../services/intelligence-bar/voice-fast');
const World = require('./fixtures/ib-voice/world');

const empty = Object.fromEntries(Object.entries(VoiceFast.SCHEMA.properties).map(([k, v]) => [k, v.type === 'number' ? 0 : v.type === 'boolean' ? false : '']));
const check = (words, fields, { screen = '', exact, answer, customerId, visitId, technicianId = World.TECHNICIAN, find = World.find } = {}) => VoiceFast.ground({ ...empty, ...fields },
  { words, exact, answer, customerId, visitId, screen: World.screenOf(screen), now: World.NOW, find, technicianId });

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

test('a code in a house note is no gate-code card either', async () => {
  expect(await check('house note for Tom Nguyen gate code is 4419', { action: 'save_access', person: 'Tom Nguyen', gate_code: '4419' })).toMatchObject({ kind: 'full_bar', reason: 'note_or_code' });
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

test('a monthly visit is not a bi-monthly one', async () => {
  const cancel = (often) => check(`cancel Robert Fielding's ${often} lawn visit`, { action: 'cancel_visit', person: 'Robert Fielding', service: `${often} lawn` });
  expect((await cancel('monthly')).kind).not.toBe('action');
  for (const often of ['bimonthly', 'bi-monthly']) expect((await cancel(often)).toolUse.input.appointment_id).toBe('robert-lawn');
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

test('"my visit" with her, and the home he named, are the visit that is canceled', async () => {
  const cancel = (words, over, street = '') => check(words, { action: 'cancel_visit', person: 'Jane Doe', street }, { find: { ...World.find, comingVisits: async (id) => (await World.find.comingVisits(id)).map((v) => ({ ...v, ...over })) } });
  expect((await cancel("cancel my next visit with Jane Doe", {})).toolUse.input.appointment_id).toBe('jane-pest');
  expect(await cancel("cancel my next visit with Jane Doe", { technician_id: 'somebody' })).toMatchObject({ kind: 'full_bar', reason: 'not_his_visit' });
  const { address_line1: home, city } = World.customers.find((c) => c.id === 'jane');
  const words = `cancel Jane Doe on ${home} her visit`;
  expect((await cancel(words, { service_address_line1: home, service_address_city: city }, home)).kind).toBe('action');
  for (const other of ['9 Rental Row', home.replace(/ \w+$/, ' Terrace')]) expect(await cancel(words, { service_address_line1: other, service_address_city: city }, home)).toMatchObject({ kind: 'full_bar', reason: 'visit_at_another_home' });
});

test('a move that takes later visits of the plan along says how many', () => {
  const move = (occurrences) => VoiceFast.readBack({ name: 'reschedule_appointment', input: { new_date: '2026-12-24' } },
    { pinned_appointment: { customer_name: 'Jane Doe', service_type: 'Quarterly Pest Control Service', scheduled_date: '2026-12-22' }, ...(occurrences ? { series_move: { occurrences } } : {}) }, { contract: { effects: [] } });
  expect(move([{}, {}, {}])).toContain(' This also moves 2 later visits.');
  expect(move([{}])).not.toContain('later');
  expect(move()).not.toContain('later');
});

