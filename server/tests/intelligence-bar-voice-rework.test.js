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
  test.each([
    ["Jane Doe needs a text from me, I'm bringing the smaller spreader.", 'Jane Doe', "I'm bringing the smaller spreader.", "I'm bringing the smaller spreader."],
    ['fire up a quick text for Jane Doe saying the side yard came out nice', 'Jane Doe', 'the side yard came out nice', 'The side yard came out nice'],
    ['send a text saying I can get around the trailer to Jane Doe', 'Jane Doe', 'I can get around the trailer', 'I can get around the trailer'],
  ])('text: %s', async (words, person, message, sent) => {
    expect((await check(words, { action: 'text_customer', person, message })).toolUse).toEqual({ name: 'send_sms', input: { customer_id: 'jane', message: sent } });
  });
  test.each([['who am I rolling to after this'], ["who's the very next name on my sheet"], ['where do I point the truck next'], ["all right who's up next on my run"]])('next stop: %s', async (words) => {
    expect((await check(words, { action: 'next_stop' })).reply).toMatch(/Sam Porter at 2 PM/);
  });
  test.each([['run me through tomorrow real quick'], ['how many places do I have to hit tomorrow'], ['what kind of a day am I looking at tomorrow']])('my schedule: %s', async (words) => {
    expect((await check(words, { action: 'my_schedule', day: '2026-12-22' })).reply).toMatch(/^You have 2 stops on Tuesday/);
  });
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
  test('one day said twice is one day', async () => {
    expect((await check("Do I have any jobs sitting on New Year's Eve, December 31?", { action: 'my_schedule', day: '2026-12-31' })).reply).toContain('no stops on Thursday, December 31');
  });
  test('"heads up" before his words is his, "a heads up" is the request', async () => {
    const heard = { action: 'text_customer', open_record: true, message: "I'm pulling into the driveway right now" };
    expect((await check("text her heads up I'm pulling into the driveway right now", heard, { screen: 'jane' })).toolUse.input.message).toBe("Heads up I'm pulling into the driveway right now");
    expect((await check("give her a heads up I'm pulling into the driveway right now", heard, { screen: 'jane' })).toolUse.input.message).toBe("I'm pulling into the driveway right now");
  });
  test('people who sound alike come in one order, whichever name was heard', async () => {
    const heard = (person) => ({ action: 'house_note', person, message: 'meter box is behind the shed' });
    const [a, b] = [await check('house note on Jon Carver, meter box is behind the shed', heard('Jon Carver')), await check('house note on John Carver, meter box is behind the shed', heard('John Carver'))];
    expect(a.kind).toBe('ask');
    expect(a.people).toEqual(b.people);
  });
  test('the day before "visit" names the visit, also when the model gave only the new day', async () => {
    const heard = { action: 'move_visit', person: 'Jane Doe', day: '2026-12-28', time: '13:30' };
    expect((await check("bump Jane Doe's Tuesday visit over to Monday December 28 at 1:30 PM", heard)).toolUse.input).toEqual({ appointment_id: 'jane-pest', new_date: '2026-12-28', new_time_window: '1:30 PM' });
    expect((await check('move Jane Doe Tuesday or Monday December 28 at 1:30 PM', heard)).kind).not.toBe('action');
  });
  test('how far out he is needs no label; how long to stay off the lawn does', async () => {
    const text = (words, message) => check(words, { action: 'text_customer', person: 'Tom Nguyen', message });
    expect((await text('Quick text for Tom Nguyen, heading over now and about ten minutes out', 'heading over now and about ten minutes out')).kind).toBe('action');
    expect((await text('text Tom Nguyen the lawn needs about thirty minutes to dry', 'the lawn needs about thirty minutes to dry')).reason).toBe('label_facts_first');
    expect((await text('text Tom Nguyen keep the dogs off the grass for thirty minutes', 'keep the dogs off the grass for thirty minutes')).reason).toBe('label_facts_first');
  });
  test('"pull his next visit" may take it off: no answer, and no card', async () => {
    expect((await check("Hey, can you pull Robert Fielding's next visit?", { action: 'next_visit', person: 'Robert Fielding' })).kind).toBe('full_bar');
    expect((await check("pull up Robert Fielding's next visit", { action: 'next_visit', person: 'Robert Fielding' })).kind).toBe('answer');
  });
  test('"next stop today" is his next stop, "next stop tomorrow" is another question', async () => {
    expect((await check('gimme the next stop I got today', { action: 'next_stop', day: '2026-12-21' })).reply).toMatch(/Sam Porter at 2 PM/);
    expect((await check('gimme the next stop I got tomorrow', { action: 'next_stop', day: '2026-12-22' })).kind).toBe('full_bar');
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
  test('"Mary Smith\'s next stop" is hers, and "my next stop" is his', async () => {
    expect((await check("Mary Smith's next stop?", { action: 'next_stop', person: 'Mary Smith' })).reason).toBe('two_people');
    expect((await check("what's my next stop after Jane Doe", { action: 'next_stop', person: 'Jane Doe' })).kind).toBe('full_bar');
  });
  test('"nix her next visit" gets no answer about when it is', async () => {
    expect((await check('hey nix her next visit', { action: 'next_visit', open_record: true }, { screen: 'jane' })).kind).toBe('full_bar');
  });
  test('the model a week off on a weekday: the day code read, and only a visit on it', async () => {
    const heard = cancel({ person: 'Karen Whitlock', current_day: '2026-12-31' });
    expect((await check("wipe Karen Whitlock's Thursday stop", heard)).toolUse.input).toEqual({ appointment_id: 'karen-mosquito' });
    expect((await check("wipe Karen Whitlock's December 24th stop", heard)).kind).not.toBe('action');
  });
  test('the request after the name; a verb after the request is for the customer', async () => {
    const text = (words, message) => check(words, { action: 'text_customer', person: 'Jane Doe', message });
    expect((await text('Jane Doe yeah fire off a quick text to her saying the side yard is all done', 'the side yard is all done')).toolUse.input.message).toBe('The side yard is all done');
    expect((await text('text Jane Doe drop the key in the box', 'the key in the box')).kind).toBe('full_bar');
  });
  test.each([['Where am I headed after I pull out of here?'], ['after this lawn whos waiting on me'], ['Alright, tell me where I gotta drive next.']])('next stop: %s', async (words) => {
    expect((await check(words, { action: 'next_stop' })).reply).toMatch(/Sam Porter at 2 PM/);
  });
  test('"how long a drive" is another question', async () => {
    expect((await check('how long do I have to drive to my next stop', { action: 'next_stop' })).kind).toBe('full_bar');
  });
  test.each([
    ["Before I lose my voice, send Karen Whitlock a message that my sprayer pump quit so I'm running behind", "my sprayer pump quit so I'm running behind", true],
    ['One last thing, drop Karen Whitlock a line by text: the gate is latched', 'the gate is latched', true],
    ['before she calls, text Karen Whitlock that the gate is latched', 'the gate is latched', false],
    ['before I text Tom Nguyen, text Karen Whitlock that the gate is latched', 'the gate is latched', false],
    ['once I leave, text Karen Whitlock that the gate is latched', 'the gate is latched', false],
  ])('what he says before the request: %s', async (words, message, sent) => {
    expect((await check(words, { action: 'text_customer', person: 'Karen Whitlock', message })).kind === 'action').toBe(sent);
  });
});
