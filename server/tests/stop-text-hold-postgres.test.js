/**
 * The finish text waits for the last job at the stop (GATE_HOLD_STOP_TEXT, owner 2026-12-30), through the real
 * completeScheduledService, hold, release and office Send against a migrated, private Postgres. The SMS send is mocked;
 * what the release sends is the sms_log row it queues. Nothing real is sent.
 *
 * Wiring copied from stop-reports-postgres.test.js.
 */
jest.mock('../models/marker-db', () => () => require('../models/db'));
jest.mock('../models/db', () => {
  const db = (table, ...args) => mockPg(table, ...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/weather-forecast', () => ({
  ...jest.requireActual('../services/weather-forecast'), getDailyRainOutlookBounded: jest.fn(async () => null),
}));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../services/service-report/application-conditions', () => ({ fetchApplicationConditions: jest.fn(async () => null) }));
jest.mock('../services/recap-visit-context', () => ({ buildRecapVisitContext: jest.fn(async () => '') }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true, channel: 'sms', providerMessageId: 'SM-fixture', sid: 'SM-fixture' })),
}));
jest.mock('../services/stripe', () => ({ chargeInvoiceWithSavedCard: jest.fn(),
  savedCardChargeSuppressesAlternateCollection: jest.fn(() => false),
  assertNoInvoiceChargeReconciliationPending: jest.fn(async () => {}),
  retrievePaymentIntent: jest.fn(async () => null),
  cancelPaymentIntent: jest.fn(async () => null),
}));
jest.mock('../services/feature-flags', () => ({ isUserFeatureEnabled: jest.fn(async () => false) }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => ({ suppressed: true })) }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUsers: jest.fn(async () => ({ sent: 0 })) }));
jest.mock('../services/admin-unread', () => ({ getUnreadCountForAdmin: jest.fn(async () => ({ count: 0, at: Date.now() })) }));
jest.mock('../services/customer-card', () => ({ ensureCardForCompletion: jest.fn(async () => {}) }));
jest.mock('../services/tree-shrub-assessment', () => ({
  ...jest.requireActual('../services/tree-shrub-assessment'),
  scoreAndStoreTreeShrubAssessment: jest.fn(async () => null),
}));
jest.mock('../services/referral-engine', () => ({ creditReferralOnFirstService: jest.fn(async () => {}) }));
jest.mock('../services/new-recurring-welcome-sms', () => ({
  isNewRecurringSignupCandidate: jest.fn(async () => false), sendNewRecurringWelcome: jest.fn(async () => {}),
}));
jest.mock('../services/account-membership-email', () => ({ sendMembershipStarted: jest.fn(async () => {}), sendMembershipRenewalReminder: jest.fn(async () => {}) }));
jest.mock('../services/tech-visit-notifications', () => ({ notifyTechVisitChange: jest.fn(async () => {}) }));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: jest.fn(), loadTemplateByKey: jest.fn(async () => null), activeSuppressionFor: jest.fn(async () => null),
}));
jest.mock('../services/review-request', () => ({ firstAskLockVisit: jest.fn(async () => null), reportTextAnchorForRecord: jest.fn(async () => null), reportTextAnchorForVisit: jest.fn(async () => null),
  enrollPostService: jest.fn(async () => ({ started: true })), completionReviewDelay: jest.fn(() => undefined),
  createInline: jest.fn(async () => ({ url: 'https://example.test/review-link', requestId: 'rr-fixture' })), markInlineDelivered: jest.fn(async () => {}),
}));


const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { etDateString } = require('../utils/datetime-et');
const { randomUUID } = require('crypto');

// Verified private clone only. The literal `const SKIP = !process.env.DATABASE_URL` line is the marker the CI
// "DB-gated suites" step greps.
const SKIP = !process.env.DATABASE_URL;
const testUrl = process.env.DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  const localHost = ['localhost', '127.0.0.1'].includes(url.hostname);
  const ownedQA = localHost && url.pathname === '/waves_invoiced_fast_test';
  const ci = localHost && process.env.CI === 'true' && url.pathname === '/waves_test';
  if (!ownedQA && !ci) {
    throw new Error('Stop-text-hold Postgres tests require their own waves_invoiced_fast_test or CI\'s waves_test.');
  }
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(90000);


const { sendCustomerMessage } = require('../services/messaging/send-customer-message');

const today = etDateString(new Date());

async function catalogId(key, name) {
  const row = await mockPg('services').where({ service_key: key }).first('id')
    || (await mockPg('services').insert({ id: randomUUID(), name, service_key: key, is_active: true }).returning('id'))[0];
  return row.id;
}


const KINDS = {
  pest: ['pest_general_quarterly', 'Quarterly Pest Control Service'], lawn: ['lawn_care_quarterly', 'Quarterly Lawn Care Service'],
  shrub: ['tree_shrub_quarterly', 'Quarterly Tree & Shrub Care Service'], mosquito: ['mosquito_monthly', 'Monthly Mosquito Control Service'],
  rodent: ['rodent_bait_quarterly', 'Quarterly Rodent Bait Station Service'], wdo: ['wdo_inspection', 'WDO Inspection Service'],
};

async function seedStop(kinds, over = {}) {
  const f = { customerId: randomUUID(), techs: [randomUUID(), randomUUID()], ids: {} };
  await mockPg('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Stop', phone: testPhone(),
    email: `${f.customerId}@example.invalid`, property_type: 'residential', autopay_enabled: false });
  const homes = [];
  for (const line of ['100 Fixture Street', '200 Fixture Street']) {
    homes.push((await mockPg('customer_properties').insert({ customer_id: f.customerId, address_line1: line, city: 'Fixture City', zip: '34201', is_primary: line.startsWith('100') }).returning('id'))[0].id);
  }
  for (const id of f.techs) await mockPg('technicians').insert({ id, name: 'Fixture Technician', role: 'technician', active: true });
  for (const [i, kind] of kinds.entries()) {
    const { tech = 0, home = 0, price = 0, ...row } = over[kind] || {};
    f.ids[kind] = randomUUID();
    await mockPg('scheduled_services').insert({ id: f.ids[kind], customer_id: f.customerId, property_id: homes[home], technician_id: f.techs[tech],
      service_id: await catalogId(...KINDS[kind]), service_type: KINDS[kind][1], scheduled_date: today, window_start: `${String(9 + i).padStart(2, '0')}:00`, window_end: `${10 + i}:00`,
      status: 'confirmed', estimated_duration_minutes: 30, estimated_price: price, create_invoice_on_complete: price > 0, ...row });
  }
  return f;
}

async function cleanup(f) {
  const mine = { customer_id: f.customerId };
  const records = await mockPg('service_records').where(mine).pluck('id');
  const drop = (query) => query.del().catch(() => {});
  await drop(mockPg('service_report_deliveries').whereIn('service_record_id', records));
  await drop(mockPg('service_activity_scores').where(mine));
  await drop(mockPg('service_products').whereIn('service_record_id', records));
  await drop(mockPg('service_completion_attempts').whereIn('service_id', Object.values(f.ids)));
  await drop(mockPg('sms_log').where(mine));
  await drop(mockPg('notifications').whereRaw("metadata->'subject'->>'id' = ?", [f.customerId]));
  for (const table of ['notification_prefs', 'invoices', 'service_records', 'scheduled_services', 'customer_properties']) await drop(mockPg(table).where(mine));
  await drop(mockPg('technicians').whereIn('id', f.techs));
  await drop(mockPg('customers').where({ id: f.customerId }));
}

const complete = (serviceId, techId, body) => require('../services/complete-scheduled-service').completeScheduledService({
  serviceId, idempotencyKey: randomUUID(), actor: { techRole: 'admin', technicianId: techId, technician: null },
  body: { visitOutcome: 'completed', products: [], areasServiced: ['Outside'], sendCompletionSms: true, requestReview: false, ...body },
});
const recordOf = (visitId) => mockPg('service_records').where({ scheduled_service_id: visitId }).first();
const texts = () => sendCustomerMessage.mock.calls.filter(([m]) => m.purpose === 'service_completion').map(([m]) => m.appointmentId);

postgres('the finish text of a stop with two or more jobs', () => {
  const { releaseDue } = require('../services/stop-text-hold');
  const { readBox, requestSend } = require('../services/linked-day-jobs');
  beforeAll(() => {
    process.env.DATA_HYGIENE_VAULT_KEY = 'synthetic-visit-summary-test-key';
    mockPg = knex({ client: 'pg', connection: testUrl, pool: { min: 0, max: 6 } });
  });
  beforeEach(() => { process.env.GATE_ONE_TEXT_PER_STOP = 'true'; process.env.GATE_HOLD_STOP_TEXT = 'true'; sendCustomerMessage.mockClear(); });
  afterAll(async () => { delete process.env.GATE_ONE_TEXT_PER_STOP; delete process.env.GATE_HOLD_STOP_TEXT; if (mockPg) await mockPg.destroy(); });

  async function withStop(kinds, over, fn) {
    const f = await seedStop(kinds, over);
    try { return await fn(f); } finally { await cleanup(f); }
  }
  const finish = async (f, kind, body = {}) => {
    const out = await complete(f.ids[kind], f.techs[0], { technicianNotes: `Finished the ${kind} visit.`, ...(kind === 'mosquito' ? { areasServiced: [] } : {}), ...body });
    expect({ kind, status: out.status, error: out.status === 200 ? undefined : out.body }).toEqual({ kind, status: 200, error: undefined });
    return out.body;
  };
  const visit = (f, kind) => mockPg('scheduled_services').where({ id: f.ids[kind] });
  const holds = (f) => mockPg('stop_text_holds').whereIn('scheduled_service_id', Object.values(f.ids));
  const look = async (f) => { await holds(f).whereNotNull('next_check_at').update({ next_check_at: new Date(0) }); await releaseDue(); };
  const queued = (f) => mockPg('sms_log').where({ customer_id: f.customerId, status: 'scheduled' }).orderBy('created_at');
  const smsOf = async (f, kind) => (await recordOf(f.ids[kind])).structured_notes;
  // The words count on ten more minutes for the text rail, so just before midnight they name the date.
  const dayNow = () => require('../services/linked-day-messages').dayWords(today, etDateString(new Date(Date.now() + 10 * 60000)));
  const twoDaysAgo = etDateString(new Date(Date.now() - 2 * 86400000));
  // The day of these visits is over: everything about it moves two days back.
  const dayOver = async (f) => {
    await mockPg('scheduled_services').whereIn('id', Object.values(f.ids)).update({ scheduled_date: twoDaysAgo });
    await holds(f).update({ created_at: new Date(Date.now() - 50 * 3600000) });
  };
  const alerts = (f) => mockPg('notifications').whereRaw("metadata->'subject'->>'id' = ?", [f.customerId]);

  test('no text while a job is open, exactly one after the last, for all of them', () => withStop(['lawn', 'pest', 'mosquito'], {}, async (f) => {
    expect((await finish(f, 'lawn')).completionSmsStatus).toBe('waiting_stop_jobs');
    await look(f);
    await finish(f, 'pest');
    await look(f);
    expect(texts()).toEqual([]);
    expect(await queued(f)).toEqual([]);
    await finish(f, 'mosquito');
    expect(texts()).toEqual([]);
    await look(f);
    await look(f);
    const [text, ...more] = await queued(f);
    expect(more).toEqual([]);
    expect(text.message_body).toMatch(new RegExp(`^Hi Fixture, your 3 Waves services ${dayNow()} are done\\.\\n\\nReports: \\S+$`));
    expect(text.scheduled_for.getTime()).toBeLessThanOrEqual(Date.now());
    const lawn = await recordOf(f.ids.lawn);
    expect(text.metadata).toMatchObject({ entry_point: 'dispatch_completion_deferred', service_record_id: lawn.id, scheduled_service_id: f.ids.lawn, template_key: 'linked_jobs_complete' });
    expect(lawn.structured_notes).toMatchObject({ completionSmsStatus: 'deferred', completionSmsWaitsForStop: false });
    for (const kind of ['pest', 'mosquito']) {
      expect(await smsOf(f, kind)).toMatchObject({ completionSmsStatus: 'skipped_recap_sms_already_sent', stopTextOnServiceRecordId: lawn.id, completionSmsWaitsForStop: false });
    }
    expect(await holds(f)).toEqual([]);
    expect(texts()).toEqual([]);
  }));

  test.each([
    ['cancelled', { status: 'cancelled' }], ['skipped', { status: 'skipped' }], ['a no-show', { status: 'no_show' }], ['waiting for a new day', { status: 'rescheduled' }],
    ['waiting for a time to be picked', { window_start: null, window_end: null, customer_pick_by: new Date(Date.now() + 86400000) }],
    ['moved to another day', { scheduled_date: etDateString(new Date(Date.now() + 3 * 86400000)) }],
  ])('the other job is %s: the finished one\'s own text goes', (_label, change) => withStop(['lawn', 'pest'], {}, async (f) => {
    await finish(f, 'lawn');
    const { completionSmsBody } = await smsOf(f, 'lawn');
    await visit(f, 'pest').update(change);
    await look(f);
    expect((await queued(f)).map((row) => row.message_body)).toEqual([completionSmsBody]);
  }));

  test('a job closed a moment ago whose close-out is still running is waited for', () => withStop(['lawn', 'pest'], {}, async (f) => {
    await finish(f, 'lawn');
    await finish(f, 'pest', { sendCompletionSms: false });
    const attempt = () => mockPg('service_completion_attempts').where({ service_id: f.ids.pest });
    await attempt().update({ status: 'side_effects_running', updated_at: new Date() });
    await look(f);
    expect(await queued(f)).toEqual([]);
    await attempt().update({ status: 'succeeded' });
    await look(f);
    expect((await queued(f)).map((row) => row.message_body)).toEqual([expect.stringContaining(`your 2 Waves services ${dayNow()} are done`)]);
    expect(await smsOf(f, 'pest')).toMatchObject({ stopTextOnServiceRecordId: (await recordOf(f.ids.lawn)).id });
  }));

  test('the office presses Send while another job is being closed: still one text', () => withStop(['lawn', 'pest', 'mosquito'], {}, async (f) => {
    await finish(f, 'lawn');
    await finish(f, 'pest', { sendCompletionSms: false });
    const attempt = () => mockPg('service_completion_attempts').where({ service_id: f.ids.pest });
    await attempt().update({ status: 'side_effects_running', updated_at: new Date() });
    await holds(f).update({ send_requested_at: new Date() });
    await look(f);
    expect(await queued(f)).toEqual([]);
    await attempt().update({ status: 'succeeded' });
    await look(f);
    expect(await queued(f)).toHaveLength(1);
  }));

  test('a job left open overnight: nothing goes by the clock, the office is told once, and its Send lets the finished one go', () => withStop(['lawn', 'pest'], {}, async (f) => {
    await finish(f, 'lawn');
    const office = { techRole: 'admin', technicianId: f.techs[0] };
    expect((await readBox(office, f.ids.pest, mockPg)).box.send).toMatchObject({ textOnly: true, jobs: [KINDS.lawn[1]], left: [KINDS.pest[1]] });
    expect((await readBox({ techRole: 'technician', technicianId: f.techs[0] }, f.ids.pest, mockPg)).box.send).toBeUndefined();
    await dayOver(f);
    await look(f);
    await look(f);
    expect(await queued(f)).toEqual([]);
    expect((await alerts(f)).map((row) => row.title)).toEqual(['Comms — Send Fixture Stop the finish text']);
    const { box } = await readBox(office, f.ids.lawn, mockPg);
    await requestSend(office, f.ids.lawn, { stamp: box.stamp }, mockPg);
    await releaseDue();
    expect(await queued(f)).toHaveLength(1);
    expect((await alerts(f)).filter((row) => !row.read_at)).toEqual([]);
    // The last job, finished after that text, is on its report and sends none.
    await finish(f, 'pest');
    await look(f);
    expect(await queued(f)).toHaveLength(1);
    expect(texts()).toEqual([]);
  }));

  test('the last job is finished a day later: one text for both then', () => withStop(['lawn', 'pest'], {}, async (f) => {
    await finish(f, 'lawn');
    await dayOver(f);
    await look(f);
    await finish(f, 'pest');
    await look(f);
    expect((await queued(f)).map((row) => row.message_body)).toEqual([expect.stringMatching(/your 2 Waves services on \w+, \w+ \d+ are done/)]);
    expect((await alerts(f)).filter((row) => !row.read_at)).toEqual([]);
  }));

  test('the open job is cancelled a day later: the finished one\'s text goes then', () => withStop(['lawn', 'pest'], {}, async (f) => {
    await finish(f, 'lawn');
    await dayOver(f);
    await look(f);
    expect(await queued(f)).toEqual([]);
    await visit(f, 'pest').update({ status: 'cancelled' });
    await look(f);
    expect(await queued(f)).toHaveLength(1);
  }));

  test('one stop\'s text goes: the office alert stays while another stop of that day still waits', () => withStop(['lawn', 'pest', 'mosquito', 'shrub'], { mosquito: { home: 1 }, shrub: { home: 1 } }, async (f) => {
    await finish(f, 'lawn');
    await finish(f, 'mosquito');
    await dayOver(f);
    await look(f);
    const open = async () => (await alerts(f)).filter((row) => !row.read_at).length;
    expect(await open()).toBe(1);
    await visit(f, 'pest').update({ status: 'cancelled' });
    await look(f);
    expect(await queued(f)).toHaveLength(1);
    expect(await open()).toBe(1);
    await visit(f, 'shrub').update({ status: 'cancelled' });
    await look(f);
    expect(await queued(f)).toHaveLength(2);
    expect(await open()).toBe(0);
  }));

  test('a text that arrives the next morning names the date, not "today"', () => withStop(['lawn', 'pest'], {}, async (f) => {
    const window = jest.spyOn(require('../services/messaging/validators/send-window'), 'checkSendWindow')
      .mockReturnValue({ ok: false, nextAllowedAt: new Date(Date.now() + 86400000).toISOString() });
    await finish(f, 'lawn');
    await finish(f, 'pest');
    try { await look(f); } finally { window.mockRestore(); }
    expect((await queued(f)).map((row) => row.message_body)).toEqual([expect.stringMatching(/your 2 Waves services on \w+, \w+ \d+ are done/)]);
  }));

  test('a yes to only the finish text is refused once Send would bill too', () => withStop(['lawn', 'pest', 'mosquito'], { mosquito: { home: 1, price: 60 } }, async (f) => {
    const office = { techRole: 'admin', technicianId: f.techs[0] };
    await finish(f, 'lawn');
    await dayOver(f);
    await visit(f, 'mosquito').update({ status: 'completed' });
    const [group] = await mockPg('linked_day_groups').insert({ customer_id: f.customerId, service_date: twoDaysAgo, send_requested_at: new Date(), next_check_at: null }).returning('id');
    await mockPg('linked_day_jobs').insert({ scheduled_service_id: f.ids.mosquito, group_id: group.id, idempotency_key: 'fixture', request_hash: 'fixture', submission: '{}' });
    const { box } = await readBox(office, f.ids.lawn, mockPg);
    expect(box.send).toMatchObject({ textOnly: true });
    // The linked jobs' release asks the office again (askAgain).
    await mockPg('linked_day_groups').where({ id: group.id }).update({ send_requested_at: null });
    expect((await readBox(office, f.ids.lawn, mockPg)).box.send).toMatchObject({ invoices: 1 });
    await expect(requestSend(office, f.ids.lawn, { stamp: box.stamp }, mockPg)).rejects.toMatchObject({ status: 409, code: 'jobs_changed' });
    expect(await mockPg('linked_day_groups').where({ id: group.id }).first('send_requested_at')).toEqual({ send_requested_at: null });
  }));

  test('a bill that needs its pay link goes at once, and the text already waiting is dropped for it', () => withStop(['lawn', 'pest'], { pest: { price: 89 } }, async (f) => {
    await finish(f, 'lawn');
    await finish(f, 'pest');
    expect(texts()).toEqual([f.ids.pest]);
    await look(f);
    expect(await queued(f)).toEqual([]);
    expect(await smsOf(f, 'lawn')).toMatchObject({ completionSmsStatus: 'skipped_recap_sms_already_sent', stopTextOnServiceRecordId: (await recordOf(f.ids.pest)).id });
  }));

  test('the shared text is switched off in Settings: the first job\'s own text goes', () => withStop(['lawn', 'pest'], {}, async (f) => {
    const shared = () => mockPg('sms_templates').where({ template_key: 'linked_jobs_complete' });
    await finish(f, 'lawn');
    const { completionSmsBody } = await smsOf(f, 'lawn');
    await finish(f, 'pest');
    await shared().update({ is_active: false });
    try { await look(f); } finally { await shared().update({ is_active: true }); }
    expect((await queued(f)).map((row) => row.message_body)).toEqual([completionSmsBody]);
  }));

  test('a customer who takes no finish texts is refused by the send as before, not held', () => withStop(['lawn', 'pest'], {}, async (f) => {
    await mockPg('notification_prefs').insert({ customer_id: f.customerId, service_completed: false }).onConflict('customer_id').merge();
    await finish(f, 'lawn');
    expect(texts()).toEqual([f.ids.lawn]);
    expect(await holds(f)).toEqual([]);
  }));

  test('the finished visit is handed to another customer while its text waits: that customer never gets the report', () => withStop(['lawn', 'pest'], {}, (f) => withStop([], {}, async (other) => {
    await finish(f, 'lawn');
    await visit(f, 'pest').update({ status: 'cancelled' });
    await visit(f, 'lawn').update({ customer_id: other.customerId });
    await look(f);
    expect([...await queued(other), ...await queued(f)]).toEqual([]);
    expect(await holds(f)).toEqual([]);
    // The office's list of texts to send by hand reads this.
    expect(await smsOf(f, 'lawn')).toMatchObject({ completionSmsStatus: 'failed', completionSmsWaitsForStop: false });
    await visit(f, 'lawn').update({ customer_id: f.customerId });
  })));

  test('the stop changes while the shared text is being made: the words are made again', () => withStop(['lawn', 'pest'], {}, async (f) => {
    await finish(f, 'lawn');
    const { completionSmsBody } = await smsOf(f, 'lawn');
    await finish(f, 'pest');
    const renderer = require('../services/sms-template-renderer');
    const render = renderer.renderSmsTemplate;
    const slow = jest.spyOn(renderer, 'renderSmsTemplate').mockImplementationOnce(async (...args) => {
      await visit(f, 'pest').update({ status: 'cancelled' });
      return render(...args);
    });
    try { await look(f); } finally { slow.mockRestore(); }
    expect((await queued(f)).map((row) => row.message_body)).toEqual([completionSmsBody]);
  }));

  test('a job already told by its linked invoice\'s text is not counted again', () => withStop(['lawn', 'pest'], {}, async (f) => {
    await finish(f, 'lawn');
    const { completionSmsBody } = await smsOf(f, 'lawn');
    await finish(f, 'pest', { sendCompletionSms: false });
    const [group] = await mockPg('linked_day_groups').insert({ customer_id: f.customerId, service_date: today, status: 'sent', next_check_at: null }).returning('id');
    await mockPg('linked_day_jobs').insert({ scheduled_service_id: f.ids.pest, group_id: group.id, state: 'sent', idempotency_key: 'fixture', request_hash: 'fixture' });
    await look(f);
    expect((await queued(f)).map((row) => row.message_body)).toEqual([completionSmsBody]);
  }));

  test('a visit the customer put on hold is off the route: the finished one\'s text does not wait for it', () => withStop(['lawn', 'pest'], {}, async (f) => {
    await finish(f, 'lawn');
    process.env.GATE_VISIT_HOLD = 'true';
    try {
      await look(f);
      expect(await queued(f)).toEqual([]);
      await visit(f, 'pest').update({ held_at: new Date() });
      await look(f);
    } finally { delete process.env.GATE_VISIT_HOLD; }
    expect(await queued(f)).toHaveLength(1);
  }));

  test('a finished visit put back to work: the office\'s Send does not call it done', () => withStop(['lawn', 'pest', 'mosquito'], {}, async (f) => {
    const office = { techRole: 'admin', technicianId: f.techs[0] };
    await finish(f, 'lawn');
    const { completionSmsBody } = await smsOf(f, 'lawn');
    await finish(f, 'pest');
    await visit(f, 'pest').update({ status: 'on_site' });
    const { box } = await readBox(office, f.ids.lawn, mockPg);
    expect(box.send).toMatchObject({ textOnly: true, jobs: [KINDS.lawn[1]] });
    await requestSend(office, f.ids.lawn, { stamp: box.stamp }, mockPg);
    await look(f);
    expect((await queued(f)).map((row) => row.message_body)).toEqual([completionSmsBody]);
  }));

  test('invoice linking is off: a waiting text links no jobs in the box', () => withStop(['lawn', 'pest', 'mosquito'], { pest: { price: 60 }, mosquito: { price: 60 } }, async (f) => {
    await mockPg('customers').where({ id: f.customerId }).update({ billing_mode: 'per_visit' });
    await finish(f, 'lawn');
    const box = async () => (await readBox({ techRole: 'admin', technicianId: f.techs[0] }, f.ids.lawn, mockPg)).box;
    expect(await box()).toMatchObject({ count: 0 });
    process.env.GATE_LINKED_JOBS_ONE_INVOICE = 'true';
    try { expect(await box()).toMatchObject({ count: 2 }); } finally { delete process.env.GATE_LINKED_JOBS_ONE_INVOICE; }
  }));

  test('texts are off but the App is chosen: it waits like any other', () => withStop(['lawn', 'pest'], {}, async (f) => {
    await mockPg('notification_prefs').insert({ customer_id: f.customerId, sms_enabled: false }).onConflict('customer_id').merge();
    const app = jest.spyOn(require('../services/messaging/push-channel-routing'), 'wantsAppFirst').mockResolvedValue(true);
    try { await finish(f, 'lawn'); } finally { app.mockRestore(); }
    expect(texts()).toEqual([]);
    expect(await holds(f)).toHaveLength(1);
  }));

  test('the customer is merged into another profile while the text waits: it goes to the one that stays', () => withStop(['lawn', 'pest'], {}, (f) => withStop([], {}, async (kept) => {
    await finish(f, 'lawn');
    const move = (to) => Promise.all(['scheduled_services', 'service_records', 'customer_properties'].map((table) => mockPg(table).where({ customer_id: to === kept ? f.customerId : kept.customerId })
      .whereIn(table === 'service_records' ? 'scheduled_service_id' : 'id', table === 'customer_properties' ? homes : Object.values(f.ids)).update({ customer_id: to.customerId })));
    const homes = await mockPg('scheduled_services').whereIn('id', Object.values(f.ids)).distinct('property_id').pluck('property_id');
    await mockPg('customer_properties').whereIn('id', homes).update({ is_primary: false });
    await move(kept);
    await visit(f, 'pest').update({ status: 'cancelled' });
    await look(f);
    expect(await queued(kept)).toHaveLength(1);
    expect(await queued(f)).toEqual([]);
    await move(f);
  })));

  test('a bill told the customer and a third job stays open: the waiting text is dropped, the office is not asked', () => withStop(['lawn', 'pest', 'mosquito'], { pest: { price: 89 } }, async (f) => {
    await finish(f, 'lawn');
    await finish(f, 'pest');
    expect(texts()).toEqual([f.ids.pest]);
    await dayOver(f);
    await look(f);
    expect(await holds(f)).toEqual([]);
    expect(await queued(f)).toEqual([]);
    expect(await alerts(f)).toEqual([]);
  }));

  test('a job at another address, and a job alone, send at once', () => withStop(['lawn', 'pest'], { pest: { home: 1 } }, async (f) => {
    await finish(f, 'lawn');
    expect(texts()).toEqual([f.ids.lawn]);
  }));

  test('gate off: the first job sends as before, and a text already waiting still goes out', () => withStop(['lawn', 'pest', 'mosquito'], {}, async (f) => {
    await finish(f, 'lawn');
    delete process.env.GATE_HOLD_STOP_TEXT;
    await finish(f, 'pest');
    expect(texts()).toEqual([f.ids.pest]);
    await finish(f, 'mosquito');
    await look(f);
    // Pest told the customer already, so the waiting one joins it.
    expect(await queued(f)).toEqual([]);
    expect(await holds(f)).toEqual([]);
    expect(texts()).toEqual([f.ids.pest]);
  }));
});
