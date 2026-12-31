// Real PostgreSQL transactions (rolled back): a staff member texts a review link (GATE_STAFF_REVIEW_TEXT). The real
// review sender, limits and cadence runner; only the text provider is faked. All names and numbers are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET ||= 'test-only-secret';
process.env.GATE_REVIEW_SEQUENCES = 'true'; // read once, when the module loads
const mockHandle = { trx: null };
jest.mock('../models/db', () => {
  const call = (...args) => mockHandle.trx(...args);
  return new Proxy(call, { get: (_t, key) => { const v = mockHandle.trx?.[key]; return typeof v === 'function' ? v.bind(mockHandle.trx) : v; } });
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ ...jest.requireActual('../utils/cron-lock'), runExclusive: jest.fn(async (_name, work) => work()) }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { withoutIds } = require('./helpers/without-ids');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { etDateString, addETDays } = require('../utils/datetime-et');
const Review = require('../services/review-request');
const staffText = require('../services/staff-review-text');

jest.setTimeout(60000);
const day = (n) => etDateString(addETDays(new Date(), n));

postgres('review text from the app', () => {
  let database; let trx; let matt; let other; let office;
  const asTech = (id) => ({ techRole: 'technician', technicianId: id });
  const add = async (table, row) => (await trx(table).insert(row).returning('id'))[0].id;
  const tech = (name) => add('technicians', { name, role: 'technician', active: true });
  const customer = (patch = {}) => add('customers', {
    first_name: 'Sample', last_name: 'Customer', phone: '+19415550142', address_line1: '12 Heron Way', city: 'Parrish', zip: '34219', ...patch,
  });
  const visit = (customerId, technicianId, patch = {}) => add('scheduled_services', {
    customer_id: customerId, technician_id: technicianId, scheduled_date: day(0), status: 'completed', service_type: 'Pest Control', ...patch,
  });
  const cadence = (customerId, scheduledServiceId) => add('review_sequences', {
    customer_id: customerId, scheduled_service_id: scheduledServiceId, status: 'active', current_step: 0, touches_sent: 0,
    plan: JSON.stringify([{ channel: 'sms', templateKey: 'day0_ask', dayOffset: 0 }]),
    // The first text after today's report: the only automatic one the 5 PM stop lets through, so this holds at any hour.
    started_by: 'post_service', decision: JSON.stringify({ reason: 'after_report' }), started_at: new Date(), next_run_at: new Date(Date.now() - 1000),
  });
  const sendIt = async (req, ids, patch = {}) => {
    const shown = await staffText.prepare(req, ids);
    return staffText.send(req, { ...ids, middle: shown.middle, numberKey: shown.numberKey, lastAskedAt: shown.lastAskedAt, ...patch });
  };
  const refusal = (promise) => promise.then(() => { throw new Error('expected a refusal'); }, (err) => err);
  const texts = () => sendCustomerMessage.mock.calls.length;

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use an isolated local/CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    mockHandle.trx = trx;
    sendCustomerMessage.mockReset().mockImplementation(async () => ({ sent: true, deliveryOutcome: 'accepted', providerMessageId: `SM${randomUUID().replace(/-/g, '')}` }));
    matt = await tech('Sample Alpha');
    other = await tech('Sample Bravo');
    office = { techRole: 'admin', technicianId: await tech('Sample Office') };
  });
  afterEach(() => { jest.restoreAllMocks(); return trx.rollback(); });
  afterAll(() => database?.destroy());

  test('a technician texts his own visit: one text, one link, his name on the request, no Day-3 reminder', async () => {
    const id = await customer();
    const visitId = await visit(id, matt);
    await expect(sendIt(asTech(matt), { visitId })).resolves.toEqual({ sent: true });
    expect(texts()).toBe(1);
    const [message] = sendCustomerMessage.mock.calls[0];
    expect(message).toMatchObject({ to: expect.stringContaining('9415550142'), purpose: 'review_request', customerId: id });
    expect(message.body).toMatch(/^Hi Sample, it's Sample from Waves\. Thanks for having us out\. Mind dropping a quick review\? \S+$/);
    expect(message.body).not.toContain('{review_url}');
    const [row] = await trx('review_requests').where({ customer_id: id });
    expect(row).toMatchObject({ technician_id: matt, triggered_by: 'staff_review_text', followup_sent: true });
    expect(row.sms_sent_at).toBeTruthy();
  });

  test.each([
    ["another technician's customer", () => ({ technician_id: other })],
    ['a visit 61 days ago', () => ({ scheduled_date: day(-61) })],
    ['a visit still to come', () => ({ scheduled_date: day(1), status: 'pending' })],
    ['a cancelled visit', () => ({ status: 'cancelled' })],
  ])('a technician cannot search, open or text %s', async (_label, patch) => {
    const id = await customer({ first_name: 'Morgan' });
    const visitId = await visit(id, matt, patch());
    expect((await staffText.searchCustomers(asTech(matt), { q: 'morgan' })).customers).toEqual([]);
    const err = await refusal(staffText.prepare(asTech(matt), { visitId }));
    const unknown = await refusal(staffText.prepare(asTech(matt), { visitId: randomUUID() }));
    expect([err.status, err.message]).toEqual([404, unknown.message]);
    expect((await refusal(staffText.send(asTech(matt), { visitId, middle: 'Thanks for having us out.', numberKey: 'x' }))).status).toBe(404);
    expect(texts()).toBe(0);
  });

  test('a customer id from a technician is never used', async () => {
    const mine = await visit(await customer(), matt);
    const stranger = await customer({ first_name: 'Riley', phone: '+19415550199' });
    expect((await refusal(staffText.prepare(asTech(matt), { customerId: stranger }))).status).toBe(404);
    expect((await staffText.prepare(asTech(matt), { visitId: mine, customerId: stranger })).lastFour).toBe('0142');
  });

  test('60 days back still works, and an answer to a technician has no phone, house number or customer id', async () => {
    const id = await customer({ first_name: 'Morgan', last_name: 'Palm' });
    const visitId = await visit(id, matt, { scheduled_date: day(-60) });
    const { customers } = await staffText.searchCustomers(asTech(matt), { q: 'gan pa' });
    expect(customers).toEqual([{ visitId, name: 'Morgan P.', street: 'Heron Way', city: 'Parrish', visitedOn: day(-60), alreadyReviewed: false }]);
    expect(withoutIds([customers, await staffText.prepare(asTech(matt), { visitId })])).not.toMatch(/941555|12 Heron|Palm\b/);
  });

  test('a later visit by another technician keeps the credit with that technician; the office can still send', async () => {
    const id = await customer();
    const visitId = await visit(id, matt, { scheduled_date: day(-20) });
    await visit(id, other, { scheduled_date: day(-3) });
    expect((await staffText.prepare(asTech(matt), { visitId })).cannotSend).toMatch(/Another technician/);
    expect((await refusal(sendIt(asTech(matt), { visitId }))).status).toBe(409);
    await sendIt(office, { customerId: id });
    expect(texts()).toBe(1);
    expect((await trx('review_requests').where({ customer_id: id }).first()).technician_id).toBe(other);
  });

  test('two technicians on one day: only the one who finished last can text, or the one still there', async () => {
    const id = await customer();
    const at = (hour) => new Date(Date.now() - (24 - hour) * 3600000);
    // The earlier visit has the highest id, so only the finish time can put the other one first.
    const early = await visit(id, matt, { id: 'ffffffff-ffff-4fff-bfff-ffffffffffff', scheduled_date: day(-1), completed_at: at(9) });
    const late = await visit(id, other, { scheduled_date: day(-1), completed_at: at(14) });
    expect((await staffText.prepare(asTech(matt), { visitId: early })).cannotSend).toMatch(/Another technician/);
    expect((await staffText.prepare(asTech(other), { visitId: late })).cannotSend).toBeNull();
    const open = await visit(id, matt, { scheduled_date: day(-1), status: 'on_site' });
    expect((await staffText.prepare(asTech(matt), { visitId: open })).cannotSend).toBeNull();
  });

  test('a review text the office typed since the visit counts for the technician; the office sees when', async () => {
    const id = await customer();
    const visitId = await visit(id, matt, { scheduled_date: day(-3) });
    const typed = (daysAgo) => trx('sms_log').where({ customer_id: id }).del().then(() => add('sms_log', {
      customer_id: id, direction: 'outbound', from_phone: '+19415550100', to_phone: '+19415550142', status: 'delivered',
      message_body: 'Would you leave us a Google review?', created_at: addETDays(new Date(), -daysAgo), updated_at: addETDays(new Date(), -daysAgo),
    }));
    await typed(1);
    expect((await staffText.prepare(asTech(matt), { visitId })).cannotSend).toMatch(/already went out/);
    expect(await staffText.prepare(office, { visitId })).toMatchObject({ cannotSend: null, lastAsked: expect.any(String) });
    await typed(5); // before this visit
    expect((await staffText.prepare(asTech(matt), { visitId })).cannotSend).toBeNull();
  });

  test('the earlier read of the recipient must match too', async () => {
    const id = await customer();
    const optin = require('../services/recipient-optin');
    const real = optin.resolveServiceContactSmsRecipient;
    const visitId = await visit(id, matt);
    const { middle, numberKey } = await staffText.prepare(office, { visitId });
    let reads = 0;
    const spy = jest.spyOn(optin, 'resolveServiceContactSmsRecipient').mockImplementation(async (...args) => {
      const contact = await real(...args);
      reads += 1;
      return reads === 3 ? { ...contact, phone: '+18135550142' } : contact; // the read the text would go out on
    });
    const err = await refusal(staffText.send(office, { visitId, middle, numberKey, lastAskedAt: null }));
    spy.mockRestore();
    expect(err.message).toMatch(/number on file changed/);
    expect(texts()).toBe(0);
  });

  test('a visit moved to another technician while the screen loads is refused', async () => {
    const id = await customer();
    const visitId = await visit(id, matt);
    const optin = require('../services/recipient-optin');
    const real = optin.resolveServiceContactSmsRecipient;
    const spy = jest.spyOn(optin, 'resolveServiceContactSmsRecipient').mockImplementationOnce(async (...args) => {
      await trx('scheduled_services').where({ id: visitId }).update({ technician_id: other });
      return real(...args);
    });
    expect((await staffText.prepare(asTech(matt), { visitId })).cannotSend).toMatch(/Another technician/);
    spy.mockRestore();
  });

  test('Write with AI never passes on a sentence that Send would refuse', async () => {
    process.env.GATE_VISIT_FOLLOWUP_AI_REWRITE = 'true';
    const model = jest.spyOn(require('../services/review-wrapup-ai'), 'generateReviewMiddleOptions').mockResolvedValue({ options: ['Glad we got those ants.'] });
    try {
      const visitId = await visit(await customer(), matt);
      for (const cue of ['Call me at 941-555-0142.', 'The gate code is 4482.']) {
        expect((await refusal(staffText.aiOptions(asTech(matt), { visitId, cue }))).status).toBe(422);
      }
      expect(model).not.toHaveBeenCalled();
      expect((await staffText.aiOptions(asTech(matt), { visitId, cue: 'We treated the ants.' })).options).toHaveLength(1);
    } finally {
      delete process.env.GATE_VISIT_FOLLOWUP_AI_REWRITE;
      model.mockRestore();
    }
  });

  test.each(['customer_declined', 'incomplete'])('a visit closed as %s is not one to text about, and hides no earlier one', async (visitOutcome) => {
    const id = await customer();
    const done = await visit(id, matt, { scheduled_date: day(-9) });
    const closed = await visit(id, other, { scheduled_date: day(-1) });
    await add('service_records', { customer_id: id, scheduled_service_id: closed, technician_id: other, service_date: day(-1), service_type: 'Pest Control', structured_notes: JSON.stringify({ visitOutcome }) });
    expect((await refusal(staffText.prepare(asTech(other), { visitId: closed }))).status).toBe(404);
    expect((await staffText.prepare(asTech(matt), { visitId: done })).cannotSend).toBeNull();
  });

  test('a text typed by hand after the screen opened stops the send', async () => {
    const id = await customer();
    const ids = { visitId: await visit(id, matt) };
    const shown = await staffText.prepare(office, ids);
    await add('sms_log', { customer_id: id, direction: 'outbound', from_phone: '+19415550100', to_phone: '+19415550142', status: 'delivered', message_body: 'Would you leave us a Google review?' });
    expect((await refusal(staffText.send(office, { ...ids, middle: shown.middle, numberKey: shown.numberKey, lastAskedAt: null }))).message).toMatch(/A review text went out/);
    expect(texts()).toBe(0);
  });

  test('a number corrected while the text is being sent is not texted at the old one', async () => {
    const id = await customer();
    const visitId = await visit(id, matt);
    require('../utils/cron-lock').runExclusive.mockImplementationOnce(async (_name, work) => {
      await trx('customers').where({ id }).update({ phone: '+18135550142' });
      return work();
    });
    expect((await refusal(sendIt(office, { visitId }))).message).toMatch(/number on file changed/);
    expect(texts()).toBe(0);
  });

  test('an older visit of his own is refused; the newer one goes', async () => {
    const id = await customer();
    const older = await visit(id, matt, { scheduled_date: day(-20) });
    const newer = await visit(id, matt, { scheduled_date: day(-2) });
    expect((await staffText.prepare(asTech(matt), { visitId: older })).cannotSend).toMatch(/newer visit/);
    expect((await refusal(sendIt(asTech(matt), { visitId: older }))).status).toBe(409);
    await sendIt(asTech(matt), { visitId: newer });
    expect(texts()).toBe(1);
  });

  test.each([
    ['12 Heron Way', 'Heron Way'], ['12B Heron Way Apt 4', 'Heron Way'], ['1234 14th St W', '14th St W'], ['12 1/2 Heron Way #7', 'Heron Way'],
    ['Unit 4 12 Heron Way', null], ['12 Heron Way 4B', null], ['12 Heron Way B', null], ['Heron Way 12', null], ['PO Box 12', null], ['', null],
  ])('the list shows a street name only: "%s"', async (line, street) => {
    const id = await customer({ first_name: 'Morgan', last_name: 'Palm', address_line1: line });
    await visit(id, matt);
    expect((await staffText.searchCustomers(asTech(matt), { q: 'Morgan Palm' })).customers[0].street).toBe(street);
  });

  test('a text stranded mid-send is never sent later by the cleanup', async () => {
    const id = await customer();
    await add('review_requests', {
      customer_id: id, token: randomUUID().replace(/-/g, ''), channel: 'sms', status: 'sending', triggered_by: 'staff_review_text',
      custom_body: 'Thanks for having us out.', claimed_at: new Date(Date.now() - 24 * 3600000),
    });
    const proven = jest.spyOn(Review, '_inlineSendEvidence').mockResolvedValue({ found: false });
    await Review.processScheduled();
    await Review.processScheduled();
    expect(proven).toHaveBeenCalled();
    proven.mockRestore();
    expect(texts()).toBe(0);
    expect((await trx('review_requests').where({ customer_id: id }).first()).status).toBe('suppressed');
  });

  test('the credit follows the record the finish saved, not a newer one', async () => {
    const id = await customer();
    const visitId = await visit(id, matt);
    const record = (technicianId, minutesAgo) => add('service_records', {
      customer_id: id, scheduled_service_id: visitId, technician_id: technicianId, service_date: day(0), service_type: 'Pest Control', created_at: new Date(Date.now() - minutesAgo * 60000),
    });
    const finished = await record(matt, 60);
    await record(other, 5);
    await trx('service_completion_attempts').insert({ service_id: visitId, idempotency_key: randomUUID(), status: 'succeeded', service_record_id: finished });
    await sendIt(office, { visitId });
    expect(await trx('review_requests').where({ customer_id: id }).first()).toMatchObject({ technician_id: matt, service_record_id: finished });
  });

  test('two people at once: the second sees the first text and stops', async () => {
    const id = await customer();
    const ids = { visitId: await visit(id, matt) };
    const shown = await staffText.prepare(office, ids);
    const body = { ...ids, middle: shown.middle, numberKey: shown.numberKey, lastAskedAt: shown.lastAskedAt };
    await staffText.send(office, body);
    expect((await refusal(staffText.send(office, body))).message).toMatch(/A review text went out .* Close this and open it again/);
    expect((await refusal(staffText.send(office, { ...body, lastAskedAt: 'not a date' }))).status).toBe(409);
    expect(texts()).toBe(1);
  });

  test.each([
    ['held back for now', { sent: false, deliveryOutcome: 'not_sent', deferred: true, nextAllowedAt: new Date(Date.now() + 3600000).toISOString() }, /was not sent/],
    ['a passing provider fault', { sent: false, deliveryOutcome: 'not_sent', retryable: true, code: 'PROVIDER_FAILURE' }, /was not sent/],
    ['no clear answer', { sent: false, code: 'PROVIDER_FAILURE' }, /may have gone out/],
    ['an unknown outcome', { sent: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_FAILURE' }, /may have gone out/],
  ])('%s: the sender is told, and nothing waits to go later', async (_label, outcome, words) => {
    sendCustomerMessage.mockResolvedValue(outcome);
    const id = await customer();
    expect((await refusal(sendIt(asTech(matt), { visitId: await visit(id, matt) }))).message).toMatch(words);
    expect(await trx('review_requests').where({ customer_id: id, status: 'pending' })).toEqual([]);
    expect(await trx('review_requests').where({ customer_id: id }).whereNotNull('scheduled_for')).toEqual([]);
    await Review.processScheduled();
    expect(texts()).toBe(1);
  });

  test.each(['VISIT_SUMMARY_UNCERTAIN', 'VISIT_SUMMARY_STATE_UNAVAILABLE'])('%s: the row left waiting is closed', async (code) => {
    sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, code, deliveryOutcome: 'not_sent' });
    const id = await customer();
    await refusal(sendIt(office, { visitId: await visit(id, matt) }));
    expect(await trx('review_requests').where({ customer_id: id }).first()).toMatchObject({ status: 'suppressed', scheduled_for: null });
  });

  test('a refused second sender never closes the row of the text going out', async () => {
    const id = await customer();
    const visitId = await visit(id, matt);
    const going = await add('review_requests', { customer_id: id, token: randomUUID().replace(/-/g, ''), status: 'pending', triggered_by: 'staff_review_text' });
    require('../utils/cron-lock').runExclusive.mockResolvedValueOnce({ skipped: true, reason: 'lease_held' });
    await refusal(sendIt(office, { visitId }));
    expect((await trx('review_requests').where({ id: going }).first()).status).toBe('pending');
  });

  test('the recipient is checked in full right before the text', async () => {
    const id = await customer();
    const optin = require('../services/recipient-optin');
    const real = optin.resolveServiceContactSmsRecipient;
    const visitId = await visit(id, matt);
    const shown = await staffText.prepare(office, { visitId });
    let reads = 0;
    // The last four digits match; the number does not. It changes after the first check.
    const spy = jest.spyOn(optin, 'resolveServiceContactSmsRecipient').mockImplementation(async (...args) => {
      reads += 1;
      const contact = await real(...args);
      return reads > 1 ? { ...contact, phone: '+18135550142' } : contact;
    });
    const err = await refusal(staffText.send(office, { visitId, middle: shown.middle, numberKey: shown.numberKey, lastAskedAt: null }));
    spy.mockRestore();
    expect(err.message).toMatch(/number on file changed/);
    expect(texts()).toBe(0);
  });

  test('one text per visit for a technician, on day 40 too; the office may send again', async () => {
    const id = await customer();
    const visitId = await visit(id, matt, { scheduled_date: day(-45) });
    await sendIt(asTech(matt), { visitId });
    await trx('review_requests').where({ customer_id: id }).update({ sms_sent_at: addETDays(new Date(), -40), sent_at: addETDays(new Date(), -40) });
    await trx('sms_log').where({ customer_id: id }).del();
    const err = await refusal(sendIt(asTech(matt), { visitId }));
    expect(err.message).toMatch(/already went out/);
    expect(texts()).toBe(1);
    await sendIt(office, { visitId });
    expect(texts()).toBe(2);
  });

  test('a text for an earlier visit, even yesterday, does not hold a technician on a new visit (owner 2026-12-26)', async () => {
    const id = await customer();
    await add('review_requests', { customer_id: id, token: randomUUID(), status: 'sent', sms_sent_at: addETDays(new Date(), -1), sent_at: addETDays(new Date(), -1) });
    const visitId = await visit(id, matt);
    await sendIt(asTech(matt), { visitId });
    expect(texts()).toBe(1);
  });

  test('a second tap after a slow answer does not text twice, for the office either', async () => {
    const id = await customer();
    const ids = { visitId: await visit(id, matt) };
    const shown = await staffText.prepare(office, ids);
    const body = { ...ids, middle: shown.middle, numberKey: shown.numberKey, lastAskedAt: shown.lastAskedAt };
    await staffText.send(office, body);
    expect((await refusal(staffText.send(office, body))).message).toMatch(/open it again/);
    expect(texts()).toBe(1);
  });

  test.each([['a technician', () => asTech(matt)], ['the office', () => office]])(
    'after the visit is finished: %s texts, and the waiting automatic text stands down', async (_label, who) => {
      const id = await customer();
      const visitId = await visit(id, matt);
      const sequenceId = await cadence(id, visitId);
      await sendIt(who(), { visitId });
      await Review._runSequenceStep(sequenceId);
      expect(texts()).toBe(1);
      expect(await trx('review_sequences').where({ id: sequenceId }).first()).toMatchObject({ status: 'stopped', stop_reason: 'superseded' });
    });

  test('without a staff text the same automatic text goes out (the check above is not empty)', async () => {
    const id = await customer();
    const visitId = await visit(id, matt);
    await Review._runSequenceStep(await cadence(id, visitId));
    expect(texts()).toBe(1);
  });

  test.each([['cadences on', true], ['cadences off', false]])('before the visit is finished: the text goes, and completion starts no automatic text (%s)', async (_label, on) => {
    jest.replaceProperty(require('../config/feature-gates').gates, 'reviewSequences', on);
    const id = await customer();
    const visitId = await visit(id, matt, { status: 'on_site' });
    await sendIt(asTech(matt), { visitId });
    const started = await Review.enrollPostService({ customerId: id, scheduledServiceId: visitId, serviceType: 'Pest Control', techName: 'Sample Alpha', technicianId: matt });
    expect(started).toMatchObject({ started: false, reason: 'staff_texted_this_visit' });
    expect(await trx('review_sequences').where({ customer_id: id })).toEqual([]);
    expect(await trx('review_requests').where({ customer_id: id })).toHaveLength(1);
    expect(texts()).toBe(1);
  });

  describe('an open Quick Links draft', () => {
    const hoursAgo = (h) => new Date(Date.now() - h * 3600000);
    const draftFor = (id, patch) => add('review_requests', { customer_id: id, token: randomUUID().replace(/-/g, ''), status: 'pending', triggered_by: 'auto_inline', ...patch });
    const mint = (id) => Review.createInline({ customerId: id, armSafetyNet: false, allowReviewed: true });

    test('older than the "left a review" mark is closed, and the new link is newer than the mark', async () => {
      const id = await customer({ has_left_google_review: true, review_marked_at: hoursAgo(1) });
      const old = await draftFor(id, { created_at: hoursAgo(2) });
      const { requestId } = await mint(id);
      expect(requestId).not.toBe(old);
      expect((await trx('review_requests').where({ id: old }).first()).status).toBe('suppressed');
      expect((await mint(id)).requestId).toBe(requestId);
    });

    test.each([
      ['made after the mark', { created_at: hoursAgo(0.5) }],
      ['being sent right now', { created_at: hoursAgo(2), status: 'sending', claimed_at: new Date() }],
    ])('%s is reused', async (_label, patch) => {
      const id = await customer({ has_left_google_review: true, review_marked_at: hoursAgo(1) });
      const draft = await draftFor(id, patch);
      expect((await mint(id)).requestId).toBe(draft);
      expect((await trx('review_requests').where({ id: draft }).first()).status).toBe(patch.status || 'pending');
    });
  });

  test('a staff text for an earlier visit does not stop the next visit\'s automatic text', async () => {
    const id = await customer();
    await sendIt(asTech(matt), { visitId: await visit(id, matt, { scheduled_date: day(-1) }) });
    const visitId = await visit(id, matt);
    const started = await Review.enrollPostService({ customerId: id, scheduledServiceId: visitId, serviceType: 'Pest Control', techName: 'Sample Alpha', technicianId: matt });
    expect(started).toMatchObject({ started: true });
  });

  test.each([['a technician', () => asTech(matt)], ['the office', () => office]])(
    'a customer marked as already reviewed can still be texted by %s (owner 2026-12-26)', async (_label, who) => {
      const visitId = await visit(await customer({ has_left_google_review: true }), matt);
      await sendIt(who(), { visitId });
      expect(texts()).toBe(1);
    });

  test.each([
    ['no number', { phone: '' }, null, /no mobile number/],
    ['review texts off', {}, { review_request: false }, /turned off review texts/],
  ])('nobody is texted: %s', async (_label, patch, prefs, reason) => {
    const id = await customer(patch);
    if (prefs) await trx('notification_prefs').insert({ customer_id: id, ...prefs }).onConflict('customer_id').merge();
    const visitId = await visit(id, matt);
    for (const who of [asTech(matt), office]) {
      expect((await staffText.prepare(who, { visitId })).cannotSend).toMatch(reason);
      expect((await refusal(staffText.send(who, { visitId, middle: 'Thanks for having us out.', numberKey: 'x' }))).status).toBe(409);
    }
    expect(texts()).toBe(0);
  });

  test('a review text sent by hand carries the staff marker, so it goes at any hour (owner 2026-12-26)', async () => {
    await sendIt(asTech(matt), { visitId: await visit(await customer(), matt) });
    expect(sendCustomerMessage.mock.calls[0][0].operatorInitiated).toBe(true);
  });

  test('a number that changed after the screen opened is not texted', async () => {
    const id = await customer();
    const ids = { visitId: await visit(id, matt) };
    const shown = await staffText.prepare(asTech(matt), ids);
    await trx('customers').where({ id }).update({ phone: '+18135550142' }); // the same last four digits
    expect((await refusal(staffText.send(asTech(matt), { ...ids, middle: shown.middle, numberKey: shown.numberKey }))).message).toMatch(/number on file changed/);
    expect(texts()).toBe(0);
  });

  test.each(['See www.example.com for more.', 'We gave you a $20 discount.', 'Leave us a 5-star review.', 'Leave a review if you are happy.', ''])(
    'the edited sentence is refused: "%s"', async (middle) => {
      const visitId = await visit(await customer(), matt);
      expect((await refusal(sendIt(asTech(matt), { visitId }, { middle }))).status).toBe(422);
      expect(texts()).toBe(0);
    });
});
