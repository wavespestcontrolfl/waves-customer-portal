/** The second look at a card held back by a word code does not know (voice-cover.js). Made-up customers, no model, no database. */
jest.mock('../models/db', () => jest.fn(() => { throw new Error('no database here'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm/call', () => ({ callAnthropic: jest.fn() }));
jest.mock('../services/intelligence-bar/voice-spend', () => ({ reserve: jest.fn(), settle: jest.fn(), finish: jest.fn() }));

const { callAnthropic } = require('../services/llm/call');
const Spend = require('../services/intelligence-bar/voice-spend');
const VoiceFast = require('../services/intelligence-bar/voice-fast');
const Cover = require('../services/intelligence-bar/voice-cover');
const World = require('./fixtures/ib-voice/world');

const empty = Object.fromEntries(Object.entries(VoiceFast.SCHEMA.properties).map(([k, v]) => [k, v.type === 'number' ? 0 : v.type === 'boolean' ? false : '']));
const check = (words, fields, covers) => VoiceFast.ground({ ...empty, ...fields }, { words, screen: {}, now: World.NOW, find: World.find, technicianId: World.TECHNICIAN, covers });
const WORDS = "let's kick Jane Doe's visit tomorrow down the road to the 30th";
const HEARD = { action: 'move_visit', person: 'Jane Doe', current_day: '2026-12-22', day: '2026-12-30' };
const CARD = { appointment_id: 'jane-pest', new_date: '2026-12-30' };

describe('a card in doubt', () => {
  test('a yes makes the card, a no or nobody to ask is the usual path', async () => {
    expect(await check(WORDS, HEARD, async () => true)).toEqual({ kind: 'action', toolUse: { name: 'reschedule_appointment', input: CARD } });
    expect(await check(WORDS, HEARD, async () => false)).toEqual({ kind: 'full_bar', reason: 'word_not_known' });
    expect(await check(WORDS, HEARD)).toEqual({ kind: 'full_bar', reason: 'word_not_known' });
  });
  test('words the model could not place are asked about too', async () => {
    const heard = { action: 'cancel_visit', person: 'Alice Brandt', left_over: "Nobody's gonna be home" };
    expect((await check("Nobody's gonna be home at Alice Brandt's, just cancel the appointment", heard, async () => true)).toolUse.input).toEqual({ appointment_id: 'alice-lawn' });
  });
  test('"one hour later, so 2 o\'clock" is asked about', async () => {
    const heard = { action: 'move_visit', person: 'Robert Fielding', service: 'pest control', time: '14:00' };
    const words = "I want Robert Fielding's pest control one hour later, so 2 o'clock";
    expect((await check(words, heard, async () => true)).toolUse?.input).toEqual({ appointment_id: 'robert-pest', new_date: '2026-12-30', new_time_window: '2 PM' });
    expect((await check(words, heard)).kind).toBe('full_bar');
  });
  test('a card with no doubt costs no second call', async () => {
    const covers = jest.fn();
    expect((await check("move Jane Doe's visit to the 30th", { ...HEARD, current_day: '' }, covers)).kind).toBe('action');
    expect(covers).not.toHaveBeenCalled();
  });
  test.each([
    ['a new provider', "scrub Tom Nguyen's visit tomorrow, he's switching to Orkin", { action: 'cancel_visit', person: 'Tom Nguyen', current_day: '2026-12-22', left_over: "he's switching to Orkin" }],
    ['when it suits', 'Jane Doe is swamped mornings, move her to the 30th', { action: 'move_visit', person: 'Jane Doe', day: '2026-12-30', left_over: 'is swamped mornings' }],
    ['done already', 'I moved Jane Doe to Wednesday at nine already', { action: 'move_visit', person: 'Jane Doe', day: '2026-12-23', time: '09:00' }],
    ['only asked about', 'Alice Brandt was asking about moving to January eighth at eleven', { action: 'move_visit', person: 'Alice Brandt', day: '2027-01-08', time: '11:00' }],
    ['how long it takes', 'Move Karen Whitlock to Saturday at two, that yard is a three hour job', { action: 'move_visit', person: 'Karen Whitlock', day: '2026-12-26', time: '14:00', left_over: 'that yard is a three hour job' }],
    ['another address', "Move Karen Whitlock to the thirtieth at two, she'll be unpacked at the other address by then", { action: 'move_visit', person: 'Karen Whitlock', day: '2026-12-30', time: '14:00', left_over: "she'll be unpacked at the other address by then" }],
    ['the house is sold', 'Cancel Tom Nguyen tomorrow, he sold the place on Bay Road', { action: 'cancel_visit', person: 'Tom Nguyen', current_day: '2026-12-22', left_over: 'he sold the place on Bay Road' }],
    ['the fee', "cancel Alice Brandt's visit and waive the fee", { action: 'cancel_visit', person: 'Alice Brandt', left_over: 'waive the fee' }],
    ['a new house', 'Alice Brandt has a new house, move her to January 7th', { action: 'move_visit', person: 'Alice Brandt', day: '2027-01-07', left_over: 'has a new house' }],
  ])('never left to a model: %s', async (why, words, heard) => {
    const covers = jest.fn(async () => true);
    expect((await check(words, heard, covers)).kind).toBe('full_bar');
    expect(covers).not.toHaveBeenCalled();
  });
  test('a yes cannot make a card out of what code refuses: stock, a code, or "cancel him"', async () => {
    const yes = async () => true;
    expect((await check('Jane Doe gate code 4821, whatever that means for Tuesday folks', { action: 'save_access', person: 'Jane Doe', gate_code: '4821', left_over: 'whatever that means' }, yes)).kind).toBe('full_bar');
    expect((await check('Tom Nguyen is a headache, cancel him', { action: 'cancel_visit', person: 'Tom Nguyen', left_over: 'is a headache' }, yes)).kind).toBe('full_bar');
  });
  test('no name or address from the customer record reaches the model', async () => {
    let sent;
    await check(WORDS.replace('Jane Doe', 'Doe'), { ...HEARD, person: 'Doe' }, async (words, card) => { sent = Cover.input(words, card, World.NOW); return true; });
    expect(sent).toContain('visit now: Quarterly Pest Control Service, Tuesday, December 22');
    expect(sent).not.toMatch(/Jane|Oak|Venice|jane-pest/);
  });
});

describe('the paid call of the second look', () => {
  const run = () => VoiceFast.run({ words: WORDS, now: World.NOW, technicianId: World.TECHNICIAN });
  beforeEach(() => {
    Object.assign(VoiceFast.LOOKUPS, World.find);
    Spend.reserve.mockReset().mockResolvedValueOnce({ id: 'first' }).mockResolvedValueOnce({ id: 'second' });
    callAnthropic.mockReset().mockResolvedValueOnce({ ok: true, json: { ...empty, ...HEARD }, usage: {} });
  });
  test('it reserves its own money first, and the command keeps the first row', async () => {
    callAnthropic.mockResolvedValueOnce({ ok: true, json: { missing: '', covers: true }, usage: {} });
    expect(await run()).toMatchObject({ kind: 'action', id: 'first', toolUse: { input: CARD } });
    expect(Spend.reserve.mock.calls.map(([call]) => call.lane)).toEqual(['ib_voice_fast', 'ib_voice_check']);
  });
  test.each([
    ['a no', () => callAnthropic.mockResolvedValueOnce({ ok: true, json: { missing: 'x', covers: false }, usage: {} })],
    ['an answer that is not a plain yes', () => callAnthropic.mockResolvedValueOnce({ ok: true, json: { covers: 'true' }, usage: {} })],
    ['a failed call', () => callAnthropic.mockResolvedValueOnce({ ok: false, reason: 'anthropic_timeout' })],
    ['a crash', () => callAnthropic.mockRejectedValueOnce(new Error('down'))],
  ])('%s is the usual path', async (why, answer) => {
    answer();
    expect((await run()).kind).toBe('full_bar');
  });
  test('at the monthly limit no second call is made', async () => {
    Spend.reserve.mockReset().mockResolvedValueOnce({ id: 'first' }).mockResolvedValueOnce({ refused: 'limit' });
    expect((await run()).kind).toBe('full_bar');
    expect(callAnthropic).toHaveBeenCalledTimes(1);
  });
});
