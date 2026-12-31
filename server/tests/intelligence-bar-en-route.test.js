/**
 * IB mark_en_route (owner ruling 2026-12-24): the Schedule page's En route behind a card, office logins, dark behind
 * GATE_IB_EN_ROUTE. The page handler is mocked here; intelligence-bar-en-route-postgres.test.js runs the real one.
 * Synthetic data only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockRun = jest.fn();
jest.mock('../routes/admin-schedule', () => ({ markEnRouteFromBar: (...a) => mockRun(...a) }));
const mockPrefs = jest.fn();
const mockChannel = jest.fn();
jest.mock('../services/appointment-reminders', () => ({ resolveChannelPrefsRow: async () => ({ en_route_channel: mockChannel() }), apptChannel: (value) => value || 'sms' }));
jest.mock('../services/twilio', () => ({ _visitPrefsFor: (...a) => mockPrefs(...a) }));
const mockIntro = jest.fn();
jest.mock('../services/recurring-app-intro-email', () => ({ isEnabled: () => process.env.GATE_APP_INTRO_EMAIL === 'true', appIntroEligibility: (...a) => mockIntro(...a) }));
const mockAddressHold = jest.fn();
const mockHeld = jest.fn();
jest.mock('../services/street-level-hold', () => ({ isStreetLevelHoldVisit: (...a) => mockAddressHold(...a) }));
jest.mock('../services/visit-hold', () => ({ ...jest.requireActual('../services/visit-hold'), isVisitHeld: (...a) => mockHeld(...a) }));

const db = require('../models/db');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { executeEnRouteTool } = require('../services/intelligence-bar/en-route-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');
const { plainCard } = require('../services/intelligence-bar/plain-card');

const ID = '00000000-0000-4000-8000-00000000e001';
const INPUT = { appointment_id: ID };
const OFFICE = { isAdmin: true, fullAccess: false, technicianId: 'staff-1' };
let visit; let siblings; let onSite;

function fakeDb(table) {
  const q = {};
  for (const m of ['where', 'whereNot', 'whereIn', 'whereNull', 'whereNotIn', 'whereRaw', 'leftJoin', 'orderBy']) q[m] = (...args) => { if (m === 'where' && args[0]?.['s.status'] === 'on_site') q.open = true; return q; };
  q.first = async () => ({ ...visit });
  q.select = async () => (q.open ? onSite : siblings.map((row) => ({ ...row })));
  if (!String(table).startsWith('scheduled_services')) throw new Error(`unexpected table ${table}`);
  return q;
}
const preview = (context = OFFICE) => executeEnRouteTool('mark_en_route', INPUT, context);
const confirm = (card, context = OFFICE) => executeEnRouteTool('mark_en_route', { ...INPUT, confirmed: true, _verified_en_route_version: card._version }, context);
const contract = (card) => buildContract({ toolName: 'mark_en_route', params: INPUT, preview: card });
const cardText = (card) => contract(card).effects.map((e) => e.label).join('\n');
const marked = (after = {}, messageOutcome = 'sent', followers = 'en_route') => mockRun.mockImplementation(async () => {
  visit = { ...visit, status: 'en_route', track_state: 'en_route', track_sms_sent_at: new Date(), ...after };
  siblings = siblings.map((row) => ({ ...row, status: followers }));
  return { status: 200, json: { success: true }, messageOutcome };
});

const mate = (over = {}) => ({ id: 's2', service_type: 'Lawn Care', status: 'confirmed', technician_id: 't1', customer_id: 'c1', property_id: 'p1', scheduled_date: etDateString(), ...over });

beforeEach(() => {
  jest.clearAllMocks();
  mockChannel.mockReturnValue('sms');
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_EN_ROUTE = 'true';
  visit = { id: ID, customer_id: 'c1', property_id: 'p1', technician_id: 't1', visit_id: null, status: 'confirmed', track_state: 'scheduled', scheduled_date: etDateString(), window_start: '09:00:00', service_type: 'Pest Control', track_sms_sent_at: null, first_name: 'Pat', last_name: 'Tester', tech_name: 'Sam Sample' };
  siblings = []; onSite = [];
  db.mockImplementation(fakeDb);
  mockPrefs.mockResolvedValue({ tech_en_route: true, sms_enabled: true });
  mockIntro.mockResolvedValue({ eligible: true });
  delete process.env.GATE_APP_INTRO_EMAIL;
  mockAddressHold.mockResolvedValue(false);
  mockHeld.mockResolvedValue(false);
  marked();
});
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_EN_ROUTE; });

test('any office login, never a technician, only while its gate is on, never without a card', async () => {
  const action = registry.actions.get('mark_en_route');
  expect(registry.allowed(action, { role: 'admin', context: 'schedule', fullAccess: false })).toBe(true);
  expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('mark_en_route')).toBe(true);
  const card = await preview();
  expect(OwnerDirect.executesWithoutCard('mark_en_route', INPUT, card, OwnerDirect.newRequestTaint([]), null)).toBe(false);
  expect(await executeEnRouteTool('mark_en_route', { ...INPUT, confirmed: true }, OFFICE)).toMatchObject({ code: 'approval_required' });
  expect(await confirm(card, { isAdmin: false })).toMatchObject({ code: 'permission_denied' });
  expect(await confirm(card, {})).toMatchObject({ code: 'permission_denied' });
  expect(await preview({ isAdmin: false })).toMatchObject({ code: 'permission_denied' });
  process.env.GATE_IB_EN_ROUTE = 'false';
  expect(registry.allowed(action, { role: 'admin', context: 'schedule', fullAccess: true })).toBe(false);
  expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
  expect(mockRun).not.toHaveBeenCalled();
});

test('the card says the customer is told, and names the visit and technician', async () => {
  const card = await preview();
  expect(cardText(card)).toMatch(/Tells Pat Tester now that Sam Sample is on the way, with a live tracking link\. It can’t be unsent/);
  expect(cardText(card)).toMatch(/today’s Pest Control for Pat Tester En route \(starts 09:00\)/);
  expect(contract(card)).toMatchObject({ notifies_customer: true, irreversible: true });
  expect(mockRun).not.toHaveBeenCalled();
});

describe('the card for the ear', () => {
  const plainOf = (card) => plainCard({ toolName: 'mark_en_route', params: INPUT, preview: card, contract: contract(card) });
  const aloud = async (over = {}) => { Object.assign(visit, over); return plainOf(await preview()); };
  test('the card on the phone keeps the common words', async () => {
    const card = await preview();
    const { aloud: _ear, ...shown } = plainOf(card);
    expect(shown).toEqual(plainCard({ toolName: 'a_tool_without_words', params: INPUT, preview: card, contract: contract(card) }));
  });
  test('names the customer, the street of this visit and who is told, and asks for two presses', async () => {
    expect((await aloud({ address_line1: '12 Palm Street' })).aloud).toBe('On the way to Pat Tester, 12 Palm Street, Pest Control. Pat Tester is told now that Sam Sample is on the way. Press twice to confirm.');
    expect((await aloud({ service_address_line1: '9 Rental Road' })).aloud).toMatch(/^On the way to Pat Tester, 9 Rental Road,/);
  });
  test('says when nobody is told, no technician is on it, and another customer is still on site', async () => {
    mockPrefs.mockResolvedValue({ tech_en_route: false });
    onSite = [{ id: 'x', customer_id: 'c9', property_id: 'p9', first_name: 'Ola', last_name: 'Other' }];
    siblings = [mate(), mate({ id: 's3', service_type: 'Rodent', technician_id: 't2' })];
    const words = (await aloud({ visit_id: 'v1' })).aloud;
    for (const part of ['Pat Tester has these messages turned off and is not told.', 'Also for Lawn Care.', 'Not for Rodent.', 'Ola Other is still marked on site.']) expect(words).toContain(part);
    onSite = []; siblings = [];
    expect((await aloud({ track_sms_sent_at: new Date(), technician_id: null, tech_name: null })).aloud).toMatch(/told today already and is not told again\. No technician is on this visit\./);
  });
  test('a street that changed after he heard it stops the message', async () => {
    const card = await preview();
    visit.service_address_line1 = '1 New Road';
    expect(await confirm(card)).toMatchObject({ code: 'preview_changed' });
    expect(mockRun).not.toHaveBeenCalled();
  });
  test('after the presses he hears whether the customer was told', async () => {
    expect(await confirm(await preview())).toMatchObject({ success: true, said: 'Done. Pat Tester was told.' });
    visit = { ...visit, status: 'confirmed', track_state: 'scheduled', track_sms_sent_at: null };
    marked({}, 'suppressed');
    const stopped = await confirm(await preview());
    expect(stopped.aloud).toMatch(/Pat Tester was not told/);
    expect(stopped).not.toHaveProperty('said');
  });
});

test('the card is honest when messages are off, already sent, or no technician is assigned', async () => {
  mockPrefs.mockResolvedValue({ tech_en_route: false });
  expect(cardText(await preview())).toMatch(/turned off, so the usual message won’t go/);
  visit.track_sms_sent_at = new Date();
  visit.technician_id = null; visit.tech_name = null;
  const text = cardText(await preview());
  expect(text).toMatch(/already got today’s on-the-way message/);
  expect(text).toMatch(/No technician is assigned/);
});

test('the card lists the other visits at the stop and another customer still marked On site', async () => {
  visit.visit_id = 'v1';
  siblings = [mate()];
  onSite = [{ id: 'o1', customer_id: 'c1', property_id: 'p1', first_name: 'Pat' }, { id: 'o2', customer_id: 'c9', property_id: 'p9', first_name: 'Lee', last_name: 'Other' }];
  const text = cardText(await preview());
  expect(text).toMatch(/other visits at this stop: Lawn Care/);
  expect(text).toMatch(/Lee Other is still marked On site/);
});

test.each([
  ['another day', () => { visit.scheduled_date = etDateString(addETDays(new Date(), 1)); }, 'not_today'],
  ['already en route', () => { visit.status = 'en_route'; }, 'already_started'],
  ['a tracker already started', () => { visit.track_state = 'on_property'; }, 'already_started'],
  ['cancelled', () => { visit.status = 'cancelled'; }, 'already_started'],
  ['waiting on an address check', () => mockAddressHold.mockResolvedValue(true), 'street_level_hold'],
  ['on hold', () => mockHeld.mockResolvedValue(true), 'visit_on_hold'],
])('refuses a visit %s, also when it became so after the card', async (_name, change, code) => {
  const card = await preview();
  change();
  expect(await preview()).toMatchObject({ code });
  expect(await confirm(card)).toMatchObject({ code, preview_changed: true });
  expect(mockRun).not.toHaveBeenCalled();
});

test.each([
  ['the technician', () => { visit.technician_id = 't2'; }],
  ['the message setting', () => mockPrefs.mockResolvedValue({ tech_en_route: false })],
  ['the visits at the stop', () => { visit.visit_id = 'v1'; siblings = [mate({ id: 's9' })]; }],
  ['the start time', () => { visit.window_start = '13:00:00'; }],
])('refuses when %s changed after the card', async (_name, change) => {
  const card = await preview();
  change();
  expect(await confirm(card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
  expect(mockRun).not.toHaveBeenCalled();
});

test('confirm runs the page’s handler once as the office login and says the customer was told', async () => {
  expect(await confirm(await preview())).toMatchObject({ success: true, message_sent: true, note: expect.stringMatching(/Pat Tester was told/) });
  expect(mockRun.mock.calls).toEqual([[{ visitId: ID, actor: 'staff-1', approvedSiblingIds: [], approved: { customer_id: 'c1', technician_id: 't1', visit_id: null, scheduled_date: etDateString(), window_start: '09:00:00', service_type: 'Pest Control' } }]]);
});

test('a message that did not go out, or a tracker that did not start, is a warning, not a clean success', async () => {
  marked({}, 'retry');
  expect(await confirm(await preview())).toMatchObject({ success: true, message_sent: false, warning: expect.stringMatching(/not confirmed as sent/) });
  visit.status = 'confirmed'; visit.track_state = 'scheduled';
  visit.track_sms_sent_at = null;
  marked({ track_state: 'scheduled' }, null);
  expect(await confirm(await preview())).toMatchObject({ success: true, message_sent: false, warning: expect.stringMatching(/customer was not told/) });
});

test('a refusal is a failure; an error is judged by what the visit says afterwards', async () => {
  const card = await preview();
  mockRun.mockResolvedValueOnce({ status: 409, json: { error: 'Refresh and try again.' } });
  expect(await confirm(card)).toMatchObject({ failed: true, error: expect.stringMatching(/Refresh and try again/) });
  mockRun.mockRejectedValueOnce(new Error('before the change'));
  expect(await confirm(card)).toMatchObject({ failed: true, code: 'not_marked' });
  mockRun.mockImplementationOnce(async () => { visit = { ...visit, status: 'en_route', track_state: 'en_route', track_sms_sent_at: new Date() }; throw new Error('after it'); });
  expect(await confirm(card)).toMatchObject({ success: true, message_sent: false, warning: expect.stringMatching(/not confirmed as sent/) });
});

test('a visit that cannot be read back is unknown, never failed', async () => {
  const card = await preview();
  mockRun.mockImplementationOnce(async () => { db.mockImplementation(() => { throw new Error('gone'); }); return { status: 200, json: {} }; });
  expect(await confirm(card)).toMatchObject({ outcome_unknown: true });
});

test('with texts off, only a customer who chose email or the app is said to be told', async () => {
  mockPrefs.mockResolvedValue({ tech_en_route: true, sms_enabled: false });
  expect(await preview()).toMatchObject({ message: 'off' });
  mockChannel.mockReturnValue('email');
  expect(await preview()).toMatchObject({ message: 'on' });
});

test('a message the settings stopped is never reported as sent, though the visit is stamped', async () => {
  visit.visit_id = 'v1';
  marked({}, 'suppressed');
  const result = await confirm(await preview());
  expect(visit.track_sms_sent_at).toBeTruthy();
  expect(result).toMatchObject({ success: true, message_sent: false, warning: expect.stringMatching(/was not told/) });
});

test.each([
  ['waiting for the office’s approval', { status: 'pending', source_action: require('../services/call-booking-source-actions').VOICE_AGENT_BOOKING_SOURCE_ACTION, customer_confirmed: false }],
  ['with another technician', { technician_id: 't2' }],
])('a visit at the stop %s is shown as staying, not promised to move', async (_name, over) => {
  visit.visit_id = 'v1';
  siblings = [mate(over)];
  const text = cardText(await preview());
  expect(text).toMatch(/Not moved.*Lawn Care/);
  expect(text).not.toMatch(/Also marks/);
});

test('a visit the card said would move but that stayed is reported', async () => {
  visit.visit_id = 'v1';
  siblings = [mate()];
  marked({}, 'sent', 'confirmed');
  expect(await confirm(await preview())).toMatchObject({ success: true, message_sent: true, warning: 'Not moved with it: Lawn Care.' });
});

test('the one-time app introduction email is on the card only when its switch is on and it would go', async () => {
  expect(cardText(await preview())).not.toMatch(/introducing the app/);
  process.env.GATE_APP_INTRO_EMAIL = 'true';
  expect(cardText(await preview())).toMatch(/one-time email introducing the app/);
  mockIntro.mockResolvedValue({ eligible: false });
  expect(cardText(await preview())).not.toMatch(/introducing the app/);
});
