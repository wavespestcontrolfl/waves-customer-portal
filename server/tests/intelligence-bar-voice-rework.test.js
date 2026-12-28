/** The short path for spoken words takes any wording, unless a word changes what he wants. Made-up customers, no model, no database. */
jest.mock('../models/db', () => jest.fn(() => { throw new Error('no database here'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const VoiceFast = require('../services/intelligence-bar/voice-fast');
const World = require('./fixtures/ib-voice/world');

const empty = Object.fromEntries(Object.entries(VoiceFast.SCHEMA.properties).map(([k, v]) => [k, v.type === 'number' ? 0 : v.type === 'boolean' ? false : '']));
const check = (words, fields, { screen = '', exact, answer, customerId, visitId, technicianId = World.TECHNICIAN, find = World.find } = {}) => VoiceFast.ground({ ...empty, ...fields },
  { words, exact, answer, customerId, visitId, screen: World.screenOf(screen), now: World.NOW, find, technicianId });

// Ways to say it that no list of words holds. Only words that change what he wants send a command to today's path.
describe('any wording, when nothing in it changes what he wants', () => {
  test('the day of the visit he cancels, when only code read it', async () => {
    expect((await check("scratch tomorrow's stop at Jane Doe's", { action: 'cancel_visit', person: 'Jane Doe' })).toolUse.input).toEqual({ appointment_id: 'jane-pest' });
  });
});

describe('a word that changes what he wants', () => {
  test.each([
    ["a condition inside the message", "text Jane Doe I'm at the curb if she hasn't called yet", "I'm at the curb if she hasn't called yet"],
    ['a condition before it', 'when I leave text Jane Doe we are done', 'we are done'],
    ['a send time before it', 'tomorrow at 7 AM: text Jane Doe we are on the way', 'we are on the way'],
    ['the first word of his message lost', 'text Jane Doe sorry I am late', 'I am late'],
    ['somebody else too', 'text Miguel and Jane Doe the gate is open', 'the gate is open'],
    ['a second request', 'cancel Tom Nguyen, text Jane Doe we are late', 'we are late'],
    ['a dry time that sounds like an arrival', 'text Jane Doe the spray is ten minutes away from being dry', 'the spray is ten minutes away from being dry'],
  ])('text: %s', async (why, words, message) => {
    expect((await check(words, { action: 'text_customer', person: 'Jane Doe', message })).kind).toBe('full_bar');
  });
  test.each([
    ['next_stop', 'where is miguel headed next'], ['next_stop', 'skip my next stop'], ['next_stop', "what's the gate code at my next stop"],
    ['my_schedule', 'what does miguel have tomorrow'], ['my_schedule', 'clear my schedule tomorrow'], ['my_schedule', 'how much money am I making tomorrow'],
    ['next_visit', 'when is payment due for Jane Doe'], ['next_visit', 'when does Jane Doe renew'], ['next_visit', 'when does Miguel go to Jane Doe next'],
  ])('%s: %s', async (action, words) => {
    expect((await check(words, { action, ...(action === 'next_visit' ? { person: 'Jane Doe' } : {}), ...(action === 'my_schedule' ? { day: '2026-12-22' } : {}) })).kind).toBe('full_bar');
  });
  test('off his route is no move to that day', async () => {
    expect((await check('pull John Carver in Venice off my route for the 29th', { action: 'move_visit', person: 'John Carver', day: '2026-12-29' })).kind).toBe('full_bar');
  });
  test('a move to the day it is already on is no card', async () => {
    expect((await check('move Tom Nguyen to tomorrow', { action: 'move_visit', person: 'Tom Nguyen', day: '2026-12-22' })).kind).toBe('full_bar');
  });
  test('a stray note beside a code is no card', async () => {
    expect((await check("Karen Whitlock texted over her gate code, it's 4829", { action: 'save_access', person: 'Karen Whitlock', gate_code: '4829', access_note: 'texted over her gate code' })).kind).toBe('full_bar');
  });
  test('ounces he said are not saved as fluid ounces', async () => {
    expect((await check('check in 32 ounces of Demand CS', { action: 'stock_add', product: 'Demand CS', amount: 32, unit: 'fl_oz' })).toolUse.input.unit).toBe('oz');
  });
});

describe('a fresh set, 2026-12-26', () => {
  const cancel = (over) => ({ action: 'cancel_visit', ...over });
  test('"tomorrow morning" fits a visit at 8 AM, and no visit in the afternoon', async () => {
    const heard = cancel({ person: 'Tom Nguyen', current_day: '2026-12-22', current_time: 'morning' });
    expect((await check('take Tom Nguyen off tomorrow morning', heard)).toolUse).toEqual({ name: 'cancel_appointment', input: { appointment_id: 'tom-pest' } });
    expect((await check('take Tom Nguyen off tomorrow afternoon', { ...heard, current_time: 'afternoon' })).kind).toBe('ask');
  });
  test('a day the model put in the year that is over is the coming one; a wrong day stays a question', async () => {
    const heard = cancel({ person: 'Jane Doe', current_day: '2026-03-22' });
    expect((await check("Cancel Jane Doe's March 22 appointment, please.", heard)).toolUse.input).toEqual({ appointment_id: 'jane-pest-2' });
    expect((await check("Cancel Jane Doe's March 22 appointment, please.", { ...heard, current_day: '2026-03-23' })).kind).not.toBe('action');
  });
  test('"cancel this" is the visit open on his screen, and nothing without one', async () => {
    expect((await check('Go ahead and cancel this.', cancel({ open_record: true }), { screen: 'karen-mosquito' })).toolUse.input).toEqual({ appointment_id: 'karen-mosquito' });
    expect((await check('Uh, scratch this stop on my screen.', cancel({ open_record: true }), { screen: 'jon-pest' })).toolUse.input).toEqual({ appointment_id: 'jon-pest' });
    expect((await check('Go ahead and cancel this.', cancel({ open_record: true }), { screen: 'karen' })).kind).not.toBe('action');
  });
  test('off the schedule is a cancellation, off my route is not', async () => {
    const heard = cancel({ person: 'Alice Brandt', service: 'lawn', current_day: '2027-01-06' });
    expect((await check("Pull Alice Brandt's January 6th lawn visit from the schedule.", heard)).toolUse.input).toEqual({ appointment_id: 'alice-lawn' });
    expect((await check("Pull Alice Brandt's January 6th lawn visit from my schedule.", heard)).kind).toBe('full_bar');
  });
  test('the day before "visit" names the visit, also when the model gave only the new day', async () => {
    const heard = { action: 'move_visit', person: 'Jane Doe', day: '2026-12-28', time: '13:00' };
    expect((await check("bump Jane Doe's Tuesday visit over to Monday December 28 at 1 PM", heard)).toolUse.input).toEqual({ appointment_id: 'jane-pest', new_date: '2026-12-28', new_time_window: '1 PM' });
    expect((await check('move Jane Doe Tuesday or Monday December 28 at 1 PM', heard)).kind).not.toBe('action');
  });
  test('"asking whether" leaves the words to be written: no text goes out like that', async () => {
    const text = (words, message) => check(words, { action: 'text_customer', person: 'Karen Whitlock', message });
    expect((await text('text Karen Whitlock asking whether the backyard gate is open', 'asking whether the backyard gate is open')).kind).toBe('full_bar');
    expect((await text('text Karen Whitlock asking whether the backyard gate is open', 'the backyard gate is open')).kind).toBe('full_bar');
  });
  test('the city before the name says which one; another city finds nobody', async () => {
    const cancel3 = (city) => check(`scratch ${city} Mary Smith's Wednesday visit.`, cancel({ person: `${city} Mary Smith`, current_day: '2026-12-23' }));
    expect((await cancel3('Sarasota')).toolUse.input).toEqual({ appointment_id: 'mary1-pest' });
    expect((await cancel3('Venice')).kind).not.toBe('action');
  });
  test('"nix her next visit" gets no answer about when it is', async () => {
    expect((await check('hey nix her next visit', { action: 'next_visit', open_record: true }, { screen: 'jane' })).kind).toBe('full_bar');
  });
  test('the model a week off on a weekday: the day code read, and only a visit on it', async () => {
    const heard = cancel({ person: 'Karen Whitlock', current_day: '2026-12-31' });
    expect((await check("wipe Karen Whitlock's Thursday stop", heard)).toolUse.input).toEqual({ appointment_id: 'karen-mosquito' });
    expect((await check("wipe Karen Whitlock's December 24th stop", heard)).kind).not.toBe('action');
  });
  test('"how long a drive" is another question', async () => {
    expect((await check('how long do I have to drive to my next stop', { action: 'next_stop' })).kind).toBe('full_bar');
  });
});

describe('words that limit what he asks are never lost', () => {
  const cancel = { action: 'cancel_visit', person: 'Jane Doe' };
  const price = { action: 'visit_price', person: 'Jane Doe', service: 'pest', amount: 95 };
  test.each([
    ["No SMS, cancel Jane Doe's visit", { ...cancel, left_over: 'No SMS' }],
    ["No SMS, cancel Jane Doe's visit", cancel],
    ['No SMS, move Jane Doe to Wednesday', { action: 'move_visit', person: 'Jane Doe', day: '2026-12-23', left_over: 'No SMS' }],
    ["For a single visit, set Jane Doe's pest price to 95 dollars", { ...price, left_over: 'For a single visit' }],
    ["For a single visit, set Jane Doe's pest price to 95 dollars", price],
    ["Cancel Jane Doe's appointment on Oak Grove Drive", { ...cancel, street: 'Oak Grove Drive' }],
    ["Cancel Jane Doe's appointment on Oak Grove Drive", { ...cancel, street: 'Oak' }],
    ["cancel jane doe's visit with miguel", cancel],
    ["what's miguel's schedule tomorrow", { action: 'my_schedule', day: '2026-12-22' }],
    ["what's on miguels schedule tomorrow", { action: 'my_schedule', day: '2026-12-22' }],
    ["what's on my schedule in venice tomorrow", { action: 'my_schedule', day: '2026-12-22' }],
    ["what's miguel's next stop", { action: 'next_stop' }],
    ["what's my next venice stop", { action: 'next_stop' }],
    ["when is jane doe's next visit with miguel", { action: 'next_visit', person: 'jane doe' }],
    ["Per month, set Jane Doe's pest rate to 95 dollars", { ...price, left_over: 'Per month' }],
    ["Avoid contacting the customer, cancel Jane Doe's visit", { ...cancel, left_over: 'Avoid contacting the customer' }],
    ["cancel Jane Doe's visit at 123 Oak Street", { ...cancel, street: 'Oak Street' }],
    ["cancel Jane Doe's visit at 123 Oak Street", { ...cancel, street: '123 Oak' }],
    ["cancel Jane Doe's visit at 123 Oak Street", cancel],
    ['how many stops are left after this one', { action: 'my_schedule' }],
    ["cancel Jane Doe's visit at 123 oak", cancel],
    ["cancel jane doe's visit in sarasota", cancel],
    ["I was gonna push Jane Doe's stop tomorrow to Thursday, actually just move it to 1 PM", { action: 'move_visit', person: 'Jane Doe', current_day: '2026-12-22', day: '2026-12-24', time: '13:00' }],
    ["take me off Jane Doe's visit tomorrow", { ...cancel, current_day: '2026-12-22' }],
    ["take him off Jane Doe's appointment tomorrow", { ...cancel, current_day: '2026-12-22' }],
    ['take him off Jane Doe tomorrow', { ...cancel, current_day: '2026-12-22' }],
    ["Jane Doe's visit tomorrow, take him off", { ...cancel, current_day: '2026-12-22' }],
    ["I have canceled Jane Doe's visit", cancel],
    ['will Jane Doe cancel her visit tomorrow', { ...cancel, current_day: '2026-12-22' }],
    ["will I have to cancel Jane Doe's visit tomorrow", { ...cancel, current_day: '2026-12-22' }],
    ['will Jane Doe move her visit to Thursday', { action: 'move_visit', person: 'Jane Doe', day: '2026-12-24' }],
    ["set Jane Doe's pest price to $95 for the one at 9:00 AM", { action: 'visit_price', person: 'Jane Doe', service: 'pest', amount: 95 }],
    ["cancel Robert Fielding's pest and turf visit", { action: 'cancel_visit', person: 'Robert Fielding', service: 'pest and turf' }],
    ["set Jane Doe's price for the one pest visit to $95", { action: 'visit_price', person: 'Jane Doe', service: 'pest', amount: 95, left_over: 'the one' }],
    ["cancel Jane Doe's visit, book her for March 22", { ...cancel, current_day: '2027-03-22' }],
    ["set Jane Doe's pest price to 95 dollars for the one visit", { action: 'visit_price', person: 'Jane Doe', service: 'pest', amount: 95, left_over: 'the one visit' }],
    ["cancel Jane Doe's visit and book her for March 22", { ...cancel, current_day: '2027-03-22' }],
    ["what do I need to do to cancel Jane Doe's visit", cancel],
    ["what do I need to do to move Jane Doe's visit to Thursday", { action: 'move_visit', person: 'Jane Doe', day: '2026-12-24' }],
    ["cancel Jane Doe's appointment on my screen", cancel],
    ["set Jane Doe's pest price to $95 per week", { action: 'visit_price', person: 'Jane Doe', service: 'pest', amount: 95 }],
    ["set Jane Doe's pest visits to $95 and credit the last one", { action: 'visit_price', person: 'Jane Doe', service: 'pest', amount: 95 }],
    ["move Jane Doe's visit to Thursday and waive the fee", { action: 'move_visit', person: 'Jane Doe', day: '2026-12-24' }],
    ["please do not delete Jane Doe's visit", cancel],
    ["cancel Jane Doe's appointment, not the March visit", cancel],
    ["set Jane Doe's monthly price to $95", { action: 'visit_price', person: 'Jane Doe', amount: 95 }],
    ['do not add 32 ounces of Demand CS', { action: 'stock_add', product: 'Demand CS', amount: 32, unit: 'fl_oz' }],
    ["Move Jane Doe's pest appointment in Sarasota to Thursday December 31", { action: 'move_visit', person: 'Jane Doe', service: 'pest', day: '2026-12-31' }],
    ['when is Jane Doe due for a chinch bug follow up', { action: 'next_visit', person: 'Jane Doe', service: 'chinch bug follow up' }],
    ["I really should have pushed Jane Doe's visit to Thursday", { action: 'move_visit', person: 'Jane Doe', day: '2026-12-24' }],
    ['once the truck pulls in add 4 gallons of Talstar P', { action: 'stock_add', product: 'Talstar P', amount: 4, unit: 'gal' }],
    ['we burned through 32 ounces of Termidor SC, take it off', { action: 'stock_lost', product: 'Termidor SC', amount: 32, unit: 'oz' }],
    ['once I wrap up here how many stops do I have left today', { action: 'my_schedule' }],
    ["Cancel Jane Doe's visit, no customer communication", cancel],
    ["Monthly pricing so set Jane Doe's pest price to 95 dollars", { ...price, left_over: 'Monthly pricing' }],
    ["set Jane Doe's pest price to 95 dollars a month", price],
    ["cancel Jane Doe's visit, no need to contact her", cancel],
    ["cancel Jane Doe's visit, she'll hear from the office", cancel],
    ['move Jane Doe to Wednesday and let her know', { action: 'move_visit', person: 'Jane Doe', day: '2026-12-23' }],
  ])('%s', async (words, fields) => { expect((await check(words, fields)).kind).toBe('full_bar'); });
  test('the right street still finds her', async () => {
    expect((await check("Cancel Jane Doe's visit on Oak Street", { ...cancel, street: 'Oak Street' })).toolUse.input).toEqual({ appointment_id: 'jane-pest' });
  });
  test('a price for her quarterly visits never reaches her monthly ones', async () => {
    const openVisits = async (id) => ['Quarterly Pest Control Service', 'Monthly Pest Control Service'].map((service_type, i) => ({ id: `v${i}`, customer_id: id, date: `2027-01-0${i + 4}`, time: '09:00', service_type, technician_id: World.TECHNICIAN }));
    const words = "set Jane Doe's quarterly pest visits to 95 dollars";
    expect(await check(words, { ...price, service: 'quarterly pest' }, { find: { ...World.find, openVisits } })).toMatchObject({ kind: 'full_bar' });
    expect((await check("set Jane Doe's pest visits to 95 dollars", price)).toolUse.input).toMatchObject({ service: 'pest', new_price: 95 });
  });
  test('the open visit, how often and "with me" say which visit', async () => {
    expect((await check('cancel this pest appointment for Jane Doe', { ...cancel, service: 'pest', open_record: true }, { screen: 'jane-pest-2' })).toolUse.input).toEqual({ appointment_id: 'jane-pest-2' });
    expect((await check("Cancel Jane Doe's monthly pest visit", { ...cancel, service: 'pest' })).kind).not.toBe('action');
    const theirs = async () => [{ id: 'x', date: '2026-12-22', time: '09:00', service_type: 'Quarterly Pest Control Service', technician_id: 'miguel' }];
    expect((await check('when is my next visit with Jane Doe', { action: 'next_visit', person: 'Jane Doe' }, { find: { ...World.find, comingVisits: theirs } })).kind).toBe('full_bar');
    expect((await check('when is the next visit with me at Jane Doe', { action: 'next_visit', person: 'Jane Doe' }, { find: { ...World.find, comingVisits: theirs } })).kind).toBe('full_bar');
  });
  test('a bed bug treatment that is booked is not booked twice', async () => {
    const openVisits = async (id) => [{ id: 'bb', customer_id: id, date: '2026-12-29', time: '09:00', service_type: 'Bed Bug Treatment', technician_id: World.TECHNICIAN }];
    const words = 'schedule Jane Doe for a bed bug treatment Wednesday at 2 PM';
    expect(await check(words, { action: 'book_visit', person: 'Jane Doe', service: 'bed bug treatment', day: '2026-12-23', time: '14:00' }, { find: { ...World.find, openVisits } })).toMatchObject({ kind: 'ask', reason: 'already_booked' });
  });
  test('turf is lawn, and "none booked" is said only when nothing is near it', async () => {
    const turf = await check("When is Robert Fielding's next turf visit?", { action: 'next_visit', person: 'Robert Fielding', service: 'turf' });
    expect(JSON.stringify(turf)).not.toContain('has no');
    expect((await check("When is Robert Fielding's next bee visit?", { action: 'next_visit', person: 'Robert Fielding', service: 'bee' })).kind).toBe('full_bar');
  });
  test('two visits in one morning: which one?', async () => {
    const comingVisits = async (id) => ['09:00', '10:00'].map((time) => ({ id: `at-${time}`, customer_id: id, date: '2026-12-22', time, service_type: 'Quarterly Pest Control Service', technician_id: World.TECHNICIAN }));
    const asked = await check("cancel Jane Doe's visit tomorrow morning", { ...cancel, current_day: '2026-12-22', current_time: 'morning' }, { find: { ...World.find, comingVisits } });
    expect(asked).toMatchObject({ kind: 'ask', reason: 'two_visits' });
    expect(asked.choices).toHaveLength(2);
  });

  test('"Jane Doe, cancel this" is the visit that is open, and no other one of hers', async () => {
    const all = await World.find.comingVisits('jane');
    const later = all[all.length - 1];
    for (const [words, over] of [['Jane Doe, cancel this', cancel], ['Jane Doe, move this to Tuesday', { action: 'move_visit', person: 'Jane Doe', day: '2026-12-29' }]]) {
      const got = await check(words, over, { screen: later.id });
      if (got.kind === 'action') expect(got.toolUse.input.appointment_id).toBe(later.id);
    }
    expect(await check('Jane Doe, cancel this', cancel)).toMatchObject({ kind: 'full_bar' });
  });

  test('two visits at the same hour are never one', async () => {
    const comingVisits = async (id) => ['a', 'b'].map((visit) => ({ id: visit, customer_id: id, date: '2026-12-22', time: '09:00', service_type: 'Quarterly Pest Control Service', technician_id: 'adam', service_address_line1: `${visit} Rental Rd` }));
    for (const words of ["cancel Jane Doe's visit", "cancel Jane Doe's next visit"]) expect(await check(words, cancel, { find: { ...World.find, comingVisits } })).toMatchObject({ kind: 'full_bar' });
  });

  test('a visit that was moved away is not the next one to move', async () => {
    const comingVisits = async (id) => (await World.find.openVisits(id)).slice(1);
    const got = await check("move Jane Doe's next visit to December 29", { action: 'move_visit', person: 'Jane Doe', day: '2026-12-29' }, { find: { ...World.find, comingVisits } });
    expect(got.toolUse.input.appointment_id).toBe((await comingVisits('jane'))[0].id);
  });

  test('"a quarterly pest control service" is the one she has already', async () => {
    expect(await check('schedule Jane Doe for a quarterly pest control service Wednesday at 2 PM', { action: 'book_visit', person: 'Jane Doe', service: 'a quarterly pest control service', day: '2026-12-23', time: '14:00' }))
      .toMatchObject({ kind: 'ask', reason: 'already_booked' });
  });

  test('"that appointment for Jane Doe" is the open one, not an earlier one', async () => {
    const visits = await World.find.comingVisits('jane');
    const got = await check('cancel that appointment for Jane Doe', { ...cancel, open_record: true }, { screen: visits[visits.length - 1].id });
    expect(got).toMatchObject({ kind: 'full_bar', reason: 'visit_not_followed' });
  });

  test.each(['quarterly tree and shrub care', 'quarterly tree and shrubs care'])('%s is the Tree & Shrub she has already', async (service) => {
    const openVisits = async (id) => [{ id: 'tree', customer_id: id, date: '2026-12-29', time: '09:00', service_type: 'Quarterly Tree & Shrub Care Service', technician_id: 'adam' }];
    expect(await check(`schedule Jane Doe for ${service} Wednesday at 2 PM`, { action: 'book_visit', person: 'Jane Doe', service, day: '2026-12-23', time: '14:00' }, { find: { ...World.find, openVisits } }))
      .toMatchObject({ kind: 'ask', reason: 'already_booked' });
  });

  test('a price that is billed by the month is no price per visit', async () => {
    const openVisits = async (id) => [{ id: 'm', customer_id: id, date: '2026-12-29', time: '09:00', service_type: 'Monthly Pest Control Service', technician_id: 'adam' }];
    const price = (words, service = '') => check(words, { action: 'visit_price', person: 'Jane Doe', service, amount: 95 }, { find: { ...World.find, openVisits } });
    expect(await price("set Jane Doe's price to $95 billed monthly")).toMatchObject({ kind: 'full_bar', reason: 'price_of_a_period' });
    expect(await price("set Jane Doe's price to $95 monthly", 'pest')).toMatchObject({ kind: 'full_bar', reason: 'price_of_a_period' });
    expect((await price("set Jane Doe's monthly pest visits to $95", 'monthly pest')).kind).toBe('action');
  });

  test('"her next 9 AM visit" is the next one, also when a later one is open', async () => {
    const [first, later] = await World.find.comingVisits('jane');
    expect((await check('cancel her next 9 AM visit', { action: 'cancel_visit', open_record: true, current_time: '09:00' }, { screen: later.id })).toolUse.input.appointment_id).toBe(first.id);
  });

  test('a visit starts on the hour: another time is a question, and no card', async () => {
    expect(await check("move Jane Doe's visit to Thursday at 1:30 PM", { action: 'move_visit', person: 'Jane Doe', day: '2026-12-24', time: '13:30' }))
      .toEqual({ kind: 'ask', reason: 'off_the_hour', question: 'Visits start on the hour. 1:00 PM or 2:00 PM?', choices: ['1:00 PM', '2:00 PM'] });
    expect(await check('book Tom Nguyen for lawn care Thursday at 2:15 PM', { action: 'book_visit', person: 'Tom Nguyen', service: 'lawn care', day: '2026-12-24', time: '14:15' })).toMatchObject({ kind: 'ask', reason: 'off_the_hour' });
  });
});

// Owner 2026-12-28: "Cancel a visit, yes." and "Yes, 7 a.m. to 6 p.m., that's fine."
describe('a plain reason first, and shorter ways to say it', () => {
  const cancel = (over) => ({ action: 'cancel_visit', ...over });
  const move = (over) => ({ action: 'move_visit', person: 'Tom Nguyen', day: '2026-12-24', ...over });
  test.each([
    ["He's sick. Cancel his visit.", cancel({ open_record: true, left_over: "He's sick." }), 'tom-pest', 'tom-pest'],
    ["she's got family in town so go ahead and cancel Jane Doe's visit", cancel({ person: 'Jane Doe', left_over: "she's got family in town so go ahead" }), '', 'jane-pest'],
    ['yeah cancel it', cancel({ open_record: true }), 'karen-mosquito', 'karen-mosquito'],
    ['traffic is a mess move Tom Nguyen to Thursday', move({ left_over: 'traffic is a mess' }), '', 'tom-pest'],
    ["move the march one for Jane Doe to March 24th", move({ person: 'Jane Doe', day: '2027-03-24' }), '', 'jane-pest-2'],
    ['move Jon Carver from Ellenton to January 7th', move({ person: 'Jon Carver', day: '2027-01-07' }), '', 'jon-pest'],
  ])('%s', async (words, fields, screen, visit) => {
    expect((await check(words, fields, { screen })).toolUse.input.appointment_id).toBe(visit);
  });
  test.each([
    ["she's quitting, cancel Jane Doe's visit", cancel({ person: 'Jane Doe', left_over: "she's quitting" })],
    ["she won't pay the fee, cancel Jane Doe's visit", cancel({ person: 'Jane Doe', left_over: "she won't pay the fee" })],
    ["we should text her first, cancel Jane Doe's visit", cancel({ person: 'Jane Doe' })],
    ["I'm not sure, cancel Jane Doe's visit", cancel({ person: 'Jane Doe', left_over: "I'm not sure" })],
    ['it might rain so move Tom Nguyen to Thursday if it does', move()],
    ["he's sick, cancel Tom Nguyen's visit and waive the fee", cancel({ person: 'Tom Nguyen', left_over: 'and waive the fee' })],
    ["he's sick, cancel Tom Nguyen's visit without telling him", cancel({ person: 'Tom Nguyen' })],
    ['Karen canceled, move Tom Nguyen to Thursday', move({ left_over: 'Karen canceled' })],
  ])('no card: %s', async (words, fields) => {
    expect((await check(words, fields)).kind).toBe('full_bar');
  });
  test('"cancel him" can mean everything he has, also with a visit open', async () => {
    expect((await check('just cancel him', cancel({ open_record: true }), { screen: 'tom-pest' })).kind).toBe('full_bar');
  });
  test('"cancel it" with no visit open is no card', async () => {
    expect((await check('cancel it', cancel({ open_record: true }), { screen: 'karen' })).kind).not.toBe('action');
  });
  test('a move to 7 AM or 6 PM gets its card', async () => {
    expect((await check('move Tom Nguyen to Thursday at 7 AM', move({ time: '07:00' }))).toolUse.input.new_time_window).toBe('7 AM');
    expect((await check('move Tom Nguyen to Thursday at 6 PM', move({ time: '18:00' }))).toolUse.input.new_time_window).toBe('6 PM');
  });
});

describe('general ways of speaking, 2026-12-28', () => {
  const move = (over) => ({ action: 'move_visit', ...over });
  const cancel = (over) => ({ action: 'cancel_visit', ...over });
  const lost = { action: 'stock_lost', product: 'Taurus SC', amount: 1, unit: 'gal' };
  test.each([
    ['a reason about somebody he names', 'Alice Brandt is out of town, cancel her visit', cancel({ person: 'Alice Brandt', left_over: 'she is out of town' }), { appointment_id: 'alice-lawn' }],
    ['no apostrophe and no comma', 'tom nguyen cant make it so cancel tomorrows visit', cancel({ person: 'tom nguyen', current_day: '2026-12-22', left_over: 'cant make it' }), { appointment_id: 'tom-pest' }],
    ['a reason in the middle', "robert's pest visit, he's out of town, january 6th", move({ person: 'robert', service: 'pest', day: '2027-01-06', left_over: "he's out of town" }), { appointment_id: 'robert-pest', new_date: '2027-01-06' }],
    ['the month names the visit', "cancel Jane Doe's March appointment", cancel({ person: 'Jane Doe', left_over: 'March appointment' }), { appointment_id: 'jane-pest-2' }],
    ['only an address', 'hey move the 62 River Road appointment to Thursday January 7 at three', move({ street: '62 River Road', day: '2027-01-07', time: '15:00' }), { appointment_id: 'jon-pest', new_date: '2027-01-07', new_time_window: '3 PM' }],
    ['six in the evening', 'Fielding pest visit to six in the evening', move({ person: 'Fielding', service: 'pest', time: '18:00' }), { appointment_id: 'robert-pest', new_date: '2026-12-30', new_time_window: '6 PM' }],
    ['Monday next week', "Tom Nguyen's visit needs to move to Monday next week", move({ person: 'Tom Nguyen', day: '2026-12-28' }), { appointment_id: 'tom-pest', new_date: '2026-12-28' }],
    ['the sixth of January is a day, not the January visit', "Alice Brandt's January sixth visit needs to be canceled", cancel({ person: 'Alice Brandt', current_day: '2027-01-06' }), { appointment_id: 'alice-lawn' }],
    ['the city after the name', 'please cancel jon carver ellenton january 5th', cancel({ person: 'jon carver ellenton', current_day: '2027-01-05' }), { appointment_id: 'jon-pest' }],
    ['today instead of tomorrow', 'put tom nguyen today at 1 instead of tomorrow', move({ person: 'tom nguyen', current_day: '2026-12-22', day: '2026-12-21', time: '13:00' }), { appointment_id: 'tom-pest', new_date: '2026-12-21', new_time_window: '1 PM' }],
    ['a name with its s and no apostrophe', 'alice brandts property gate code is 1243', { action: 'save_access', person: 'alice brandts', gate_code: '1243' }, { customer_id: 'alice', property_gate_code: '1243' }],
    ['the property gate is his own', 'Property gate at Jane Doe\'s, the code is zero three six nine', { action: 'save_access', person: 'Jane Doe', community_gate_code: '0369' }, { customer_id: 'jane', property_gate_code: '0369' }],
    ['the neighborhood gate stays that', 'Jane Doe\'s neighborhood gate code is 0369', { action: 'save_access', person: 'Jane Doe', community_gate_code: '0369' }, { customer_id: 'jane', neighborhood_gate_code: '0369' }],
    ['a gallon', 'I dropped a jug and lost a gallon of Taurus SC', lost, { product_name: 'Taurus SC', movement_type: 'damaged_lost', quantity: 1, unit: 'gal' }],
  ])('a card: %s', async (why, words, heard, input) => {
    expect((await check(words, heard)).toolUse?.input).toEqual(input);
  });
  test.each([
    ['the reason says when it suits', 'Jane Doe, she hates mornings, move her to January 11th', move({ person: 'Jane Doe', day: '2027-01-11' })],
    ['the reason names a technician', 'Jane Doe, he wants Marcus, move her to January 11th', move({ person: 'Jane Doe', day: '2027-01-11' })],
    ['the reason names another kind of visit', "it's for the lawn, cancel Robert's visit on December 30th", cancel({ person: 'Robert', current_day: '2026-12-30' })],
    ['the house is sold', 'Alice Brandt is selling the house, cancel her visit', cancel({ person: 'Alice Brandt', left_over: 'is selling the house' })],
    ['the fee, after a plain reason', 'Alice Brandt is out of town, cancel her visit and waive the fee', cancel({ person: 'Alice Brandt', left_over: 'waive the fee' })],
    ['an address where nobody lives', 'cancel the visit at 14 Oak Street', cancel({ street: '14 Oak Street' })],
    ['Oak Avenue is not Oak Street', 'cancel the visit at 12 Oak Avenue', cancel({ street: '12 Oak Avenue' })],
    ['next week, no day', 'move Jane Doe to next week', move({ person: 'Jane Doe', day: '2026-12-28' })],
    ['a visit too late in the day', 'move Jane Doe to 8 PM', move({ person: 'Jane Doe', time: '20:00' })],
    ['he only might', 'I might need to move Jane Doe to Thursday at nine', move({ person: 'Jane Doe', day: '2026-12-24', time: '09:00' })],
    ['the customer hopes for a price', 'Tom Nguyen is hoping for pest at $60 a visit', { action: 'visit_price', person: 'Tom Nguyen', service: 'pest', amount: 60 }],
    ['later, and no time', "move Jane Doe's visit later", move({ person: 'Jane Doe' })],
    ['later than a time', 'move Jane Doe no later than 3 PM', move({ person: 'Jane Doe', time: '15:00' })],
    ['stock that is here already is no order', "restock celsius wg by 10 ounces, it's on the shelf", { action: 'restock_request', product: 'celsius wg', amount: 10, unit: 'oz' }],
    ['almost a gallon', 'lost almost a gallon of Taurus SC', lost],
    ['two amounts', 'lost a gallon and a quart of Taurus SC', lost],
  ])('no card: %s', async (why, words, heard) => {
    expect((await check(words, heard)).kind).not.toBe('action');
  });
});
