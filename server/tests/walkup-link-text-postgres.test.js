// Real PostgreSQL (GATE_WALKUP_LINK_TEXT): a person asks for the quote link on a staff phone. The real claim, limits,
// form-reply check and email-only check; only the text provider is faked. All names and numbers are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const mockHandle = { db: null };
jest.mock('../models/db', () => {
  const call = (...args) => mockHandle.db(...args);
  return new Proxy(call, { get: (_t, key) => { const v = mockHandle.db?.[key]; return typeof v === 'function' ? v.bind(mockHandle.db) : v; } });
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/messaging/send-window', () => ({ ...jest.requireActual('../services/messaging/send-window'), isWithinSendWindowET: jest.fn(() => true) }));

const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { isWithinSendWindowET } = require('../services/messaging/send-window');
const { checkWalkupEmailOnlySms } = require('../services/messaging/validators/walkup-email-only');
const { countSegments } = require('../services/messaging/segment-counter');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const { hasRecentVoicemailText } = require('../services/lead-auto-reply');
const { sendLink, BODY, CONSENT_TEXT, STAFF_DAILY_LIMIT } = require('../services/walkup-link-text');

jest.setTimeout(60000);
const NEUTRAL = 'We could not text that number. Scan the code instead.';
const PHONE = '+19415550177';
const DAY = 24 * 60 * 60 * 1000;

postgres('text me the quote link', () => {
  let database; let made;
  const add = async (table, row) => { const [{ id }] = await database(table).insert(row).returning('id'); made.push([table, id]); return id; };
  const staff = async (role = 'technician') => ({ techRole: role, technicianId: await add('technicians', { name: `Test ${role}`, role, active: true }) });
  const rows = () => database('walkup_link_texts').where({ phone: PHONE }).orderBy('created_at');
  const age = (days) => database('walkup_link_texts').where({ phone: PHONE }).update({ created_at: new Date(Date.now() - days * DAY) });

  beforeAll(() => { database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } }); mockHandle.db = database; });
  afterAll(async () => { await database.destroy(); });
  beforeEach(() => {
    made = [];
    isWithinSendWindowET.mockReturnValue(true);
    sendCustomerMessage.mockReset().mockResolvedValue({ sent: true, providerMessageId: 'SM1', deliveryOutcome: 'accepted' });
  });
  afterEach(async () => {
    const ids = (wanted) => made.filter(([table]) => table === wanted).map(([, id]) => id);
    await database('walkup_link_texts').whereIn('requested_by', ids('technicians')).del();
    for (const table of ['notification_prefs', 'current_customer_quote_texts']) await database(table).whereIn('customer_id', ids('customers')).del();
    for (const [table, id] of made.reverse()) await database(table).where({ id }).del();
  });

  it('sends one fixed text and keeps who showed the screen and what was agreed to', async () => {
    const tech = await staff();
    await expect(sendLink(tech, { phone: '(941) 555-0177' })).resolves.toEqual({ sent: true });
    const [row] = await rows();
    expect(row).toMatchObject({ outcome: 'sent', technician_id: tech.technicianId, requested_by: tech.technicianId, consent_text: CONSENT_TEXT });
    expect(row.sent_at).toBeTruthy();
    expect(sendCustomerMessage.mock.calls[0][0]).toMatchObject({ to: PHONE, body: BODY, audience: 'lead' });
    expect(BODY).not.toContain(tech.technicianId);
    expect(BODY).not.toMatch(/[?&]t=/);
    expect(countSegments(BODY).segmentCount).toBe(1);
  });

  it('an admin is recorded, but the row names no technician', async () => {
    const admin = await staff('admin');
    await sendLink(admin, { phone: PHONE });
    expect((await rows())[0]).toMatchObject({ requested_by: admin.technicianId, technician_id: null });
  });

  it('two taps at the same moment send one text; the next day works again', async () => {
    const [a, b] = [await staff(), await staff()];
    // Hold the number's text lock, so both taps are really waiting on it at once.
    const holder = await database.transaction();
    await lockSmsPhone(holder, PHONE);
    const waiting = Promise.allSettled([sendLink(a, { phone: PHONE }), sendLink(b, { phone: PHONE })]);
    await new Promise((resolve) => { setTimeout(resolve, 400); });
    const sentWhileHeld = sendCustomerMessage.mock.calls.length;
    await holder.commit();
    const both = await waiting;
    expect(sentWhileHeld).toBe(0);
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(both.find((r) => r.status === 'rejected').reason.message).toBe(NEUTRAL);
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    await age(1.01);
    await expect(sendLink(a, { phone: PHONE })).resolves.toEqual({ sent: true });
  });

  it('stops at the daily limit of one staff member, refused tries included', async () => {
    const tech = await staff();
    await database('walkup_link_texts').insert(Array.from({ length: STAFF_DAILY_LIMIT }, (_, i) => (
      { phone: `+19415551${String(i).padStart(3, '0')}`, requested_by: tech.technicianId, consent_text: 'x', outcome: i % 2 ? 'sent' : 'failed' })));
    await expect(sendLink(tech, { phone: PHONE })).rejects.toMatchObject({ status: 409, message: NEUTRAL });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  it('after hours: no claim, no send, nothing left to go out later', async () => {
    isWithinSendWindowET.mockReturnValue(false);
    await expect(sendLink(await staff(), { phone: PHONE })).rejects.toMatchObject({ status: 409, message: NEUTRAL });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it.each(['', '555-0177', '1234567890', '94155501771', '(941) 555-01777', null])('a wrong number (%s) says so and claims nothing', async (phone) => {
    await expect(sendLink(await staff(), { phone })).rejects.toMatchObject({ status: 422 });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['opted out', { sent: false, blocked: true, code: 'SUPPRESSED_OPT_OUT', deliveryOutcome: 'not_sent' }],
    ['texting switched off', { sent: true, providerMessageId: 'gate-blocked', deliveryOutcome: 'not_sent' }],
  ])('%s: the same neutral line, and the number may try again', async (_label, answer) => {
    const tech = await staff();
    sendCustomerMessage.mockResolvedValueOnce(answer);
    await expect(sendLink(tech, { phone: PHONE })).rejects.toMatchObject({ status: 409, message: NEUTRAL });
    expect((await rows())[0]).toMatchObject({ outcome: 'failed', sent_at: null });
    expect(await hasRecentVoicemailText(PHONE)).toBe(false);
    await expect(sendLink(tech, { phone: PHONE })).resolves.toEqual({ sent: true });
  });

  it.each([
    ['an unclear answer', () => Promise.resolve({ sent: false, deliveryOutcome: 'uncertain' })],
    ['an unclear answer that says sent', () => Promise.resolve({ sent: true, deliveryOutcome: 'uncertain' })],
    ['a crash', () => Promise.reject(new Error('socket hang up'))],
  ])('%s is never sent twice', async (_label, answer) => {
    const tech = await staff();
    sendCustomerMessage.mockImplementationOnce(answer);
    await expect(sendLink(tech, { phone: PHONE })).rejects.toMatchObject({ status: 502 }); // the screen says it may have gone
    await expect(sendLink(tech, { phone: PHONE })).rejects.toMatchObject({ message: NEUTRAL });
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect((await rows())[0]).toMatchObject({ outcome: 'claimed', sent_at: null });
  });

  it('a proved failure that arrives as a crash may be tried again; an accepted one counts as sent', async () => {
    const tech = await staff();
    const crash = (providerOutcome) => () => Promise.reject(Object.assign(new Error('late'), { providerOutcome }));
    sendCustomerMessage.mockImplementationOnce(crash({ sent: false, deliveryOutcome: 'not_sent' }));
    await expect(sendLink(tech, { phone: PHONE })).rejects.toMatchObject({ message: NEUTRAL });
    expect((await rows())[0].outcome).toBe('failed');
    sendCustomerMessage.mockImplementationOnce(crash({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM2' }));
    await expect(sendLink(tech, { phone: PHONE })).resolves.toEqual({ sent: true });
  });

  it('a customer with texts off is not texted, however the number is stored', async () => {
    const customerId = await add('customers', { first_name: 'Sample', last_name: 'Neighbor', phone: '(941) 555-0177', address_line1: '12 Heron Way', city: 'Parrish', zip: '34219' });
    await database('notification_prefs').insert({ customer_id: customerId, sms_enabled: false }).onConflict('customer_id').merge();
    await expect(sendLink(await staff(), { phone: PHONE })).rejects.toMatchObject({ status: 409, message: NEUTRAL });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect((await rows())[0].outcome).toBe('failed');
  });

  it('looks once more just before each text goes', async () => {
    const { sendCurrentCustomerQuoteText } = require('../services/lead-auto-reply');
    const customerId = await add('customers', { first_name: 'Sample', last_name: 'Neighbor', phone: '(941) 555-0177', address_line1: '12 Heron Way', city: 'Parrish', zip: '34219' });
    // The known customer's form text is being made when the link is asked for.
    const first = await sendCurrentCustomerQuoteText({ customer: { id: customerId, first_name: 'Sample' }, phoneFormatted: PHONE, location: { id: 'parrish' }, leadSource: { source: 'x' } });
    expect(first).toMatchObject({ sent: true });
    const formCheck = sendCustomerMessage.mock.calls[0][0].preDispatchCheck;
    expect(await formCheck()).toEqual({ ok: true });
    await sendLink(await staff(), { phone: PHONE });
    expect(await formCheck()).toMatchObject({ ok: false, code: 'QUOTE_LINK_TEXTED' });
    const linkCheck = sendCustomerMessage.mock.calls[1][0].preDispatchCheck;
    expect(await linkCheck()).toEqual({ ok: true });
    await database('notification_prefs').insert({ customer_id: customerId, sms_enabled: false }).onConflict('customer_id').merge();
    expect(await linkCheck()).toMatchObject({ ok: false, code: 'SMS_OPTED_OUT' });
  });

  it('a repeat for the same number counts as a try', async () => {
    const tech = await staff();
    await sendLink(tech, { phone: PHONE });
    await expect(sendLink(tech, { phone: PHONE })).rejects.toMatchObject({ message: NEUTRAL });
    expect((await rows()).map((row) => row.outcome)).toEqual(['sent', 'failed']);
  });

  it('the daily limit holds when one staff member sends to many numbers at once', async () => {
    const tech = await staff();
    await database('walkup_link_texts').insert(Array.from({ length: STAFF_DAILY_LIMIT - 1 }, (_, i) => (
      { phone: `+19415551${String(i).padStart(3, '0')}`, requested_by: tech.technicianId, consent_text: 'x', outcome: 'sent' })));
    const all = await Promise.allSettled(['+19415550171', '+19415550172', '+19415550173', '+19415550174'].map((phone) => sendLink(tech, { phone })));
    expect(all.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  it('a known customer who sends the form after the link gets no second automatic text', async () => {
    const { sendCurrentCustomerQuoteText } = require('../services/lead-auto-reply');
    await sendLink(await staff(), { phone: PHONE });
    sendCustomerMessage.mockClear();
    const customerId = await add('customers', { first_name: 'Sample', last_name: 'Neighbor', phone: PHONE, address_line1: '12 Heron Way', city: 'Parrish', zip: '34219' });
    await expect(sendCurrentCustomerQuoteText({ customer: { id: customerId, first_name: 'Sample' }, phoneFormatted: PHONE, location: { id: 'parrish' }, leadSource: { source: 'x' } }))
      .resolves.toEqual({ sent: false, reason: 'quote_link_texted' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  it('the form reply stays quiet for 14 days after the link, then works again', async () => {
    expect(await hasRecentVoicemailText(PHONE)).toBe(false);
    await sendLink(await staff(), { phone: PHONE });
    expect(await hasRecentVoicemailText(PHONE)).toBe(true);
    await age(13.9);
    expect(await hasRecentVoicemailText(PHONE)).toBe(true);
    await age(14.1);
    expect(await hasRecentVoicemailText(PHONE)).toBe(false);
  });

  it.each([['a new customer', true], ['someone who was already a customer', false]])('a number a technician typed on an estimate stays email only: %s', async (_label, created) => {
    const tech = await staff();
    const customerId = await add('customers', { first_name: 'Sample', last_name: 'Neighbor', phone: PHONE, address_line1: '12 Heron Way', city: 'Parrish', zip: '34219' });
    await sendLink(tech, { phone: PHONE });
    const message = sendCustomerMessage.mock.calls[0][0];
    expect((await checkWalkupEmailOnlySms(message, null, null, database)).ok).toBe(true);
    await add('tech_walkup_intakes', {
      technician_id: tech.technicianId, customer_id: customerId, customer_was_created: created, typed_by_tech: true,
      submitted_first_name: 'Sample', submitted_last_name: 'Neighbor', submitted_phone_raw: PHONE, submitted_address: '12 Heron Way',
      consent_text_version: 'x', consent_text: 'x', consent_phone_normalized: PHONE, consent_at: new Date(),
      idempotency_key: `link-text-${created}-${Date.now()}`, expires_at: new Date(Date.now() + DAY),
    });
    expect(await checkWalkupEmailOnlySms(message, null, null, database)).toMatchObject({ ok: false, code: 'EMAIL_ONLY_TYPED_BY_TECH' });
  });
});
