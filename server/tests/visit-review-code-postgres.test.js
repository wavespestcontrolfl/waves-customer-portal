// Real PostgreSQL transactions (rolled back): the review code a finished visit shows by itself. The real link maker,
// opt-out checks and technician scope; the text provider is faked and must never be called. Synthetic names and numbers.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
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
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { etDateString, addETDays } = require('../utils/datetime-et');
const Review = require('../services/review-request');
const { visitReviewCode } = require('../services/visit-review-code');

jest.setTimeout(60000);
const day = (n) => etDateString(addETDays(new Date(), n));
const NONE = { url: null };

postgres('the review code of a finished visit', () => {
  let database; let trx; let tech; let customerId; let visitId;
  const add = async (table, row) => (await trx(table).insert(row).returning('id'))[0].id;
  const asTech = (id = tech) => ({ techRole: 'technician', technicianId: id });
  const newTech = (name) => add('technicians', { name, role: 'technician', active: true });
  const notes = (patch) => trx('service_records').where({ scheduled_service_id: visitId })
    .update({ structured_notes: JSON.stringify({ requestReview: true, visitOutcome: 'completed', ...patch }) });

  beforeAll(() => { database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(async () => { await database.destroy(); });
  beforeEach(async () => {
    trx = await database.transaction();
    mockHandle.trx = trx;
    sendCustomerMessage.mockReset();
    tech = await newTech('Test Tech');
    customerId = await add('customers', { first_name: 'Sample', last_name: 'Customer', phone: '+19415550142', address_line1: '12 Heron Way', city: 'Parrish', zip: '34219' });
    visitId = await add('scheduled_services', { customer_id: customerId, technician_id: tech, scheduled_date: day(0), status: 'completed', service_type: 'Pest Control' });
    await add('service_records', { customer_id: customerId, scheduled_service_id: visitId, technician_id: tech, service_date: day(0), service_type: 'Pest Control' });
    await notes({});
  });
  afterEach(async () => { await trx.rollback(); });

  it('shows the customer their own link, sends nothing and does not count as asking', async () => {
    const { url } = await visitReviewCode(asTech(), visitId);
    expect(url).toMatch(/^https?:\/\/|^[a-z.]+\//);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect((await Review.getDeliveredAskStatsBatch([customerId]))[customerId]?.count || 0).toBe(0);
    expect(await trx('review_requests').where({ customer_id: customerId }).whereNotNull('scheduled_for')).toEqual([]);
    expect((await visitReviewCode({ techRole: 'admin', technicianId: randomUUID() }, visitId)).url).toBeTruthy();
  });

  it('leaves the visit\'s automatic review text in place', async () => {
    const sequence = await add('review_sequences', {
      customer_id: customerId, scheduled_service_id: visitId, status: 'active', current_step: 0, touches_sent: 0,
      plan: JSON.stringify([{ channel: 'sms', templateKey: 'day0_ask', dayOffset: 0 }]),
      started_by: 'post_service', started_at: new Date(), next_run_at: new Date(Date.now() + 3600000),
    });
    expect((await visitReviewCode(asTech(), visitId)).url).toBeTruthy();
    expect(await trx('review_sequences').where({ id: sequence }).first('status', 'touches_sent')).toEqual({ status: 'active', touches_sent: 0 });
  });

  it('another technician, an open visit and an unknown id get no code', async () => {
    expect(await visitReviewCode(asTech(await newTech('Other Tech')), visitId)).toEqual(NONE);
    expect(await visitReviewCode(asTech(), randomUUID())).toEqual(NONE);
    expect(await visitReviewCode(asTech(), 'x')).toEqual(NONE);
    await trx('scheduled_services').where({ id: visitId }).update({ status: 'on_site' });
    expect(await visitReviewCode(asTech(), visitId)).toEqual(NONE);
  });

  it.each([
    ['turned off in the Wrap-up', { requestReview: false }],
    ['never offered', { requestReview: undefined }],
    ['held back', { reviewSuppression: 'callback' }],
    ['kept to email', { reviewChannel: 'email_disabled' }],
    ['on a report kept from the customer', { typedReportDelivery: 'internal_only' }],
    ['on a visit for the office only', { internalOnlyCompletion: true }],
    ['on a visit that was not done', { visitOutcome: 'customer_declined' }],
  ])('no code when the review ask was %s', async (_label, patch) => {
    await notes(patch);
    expect(await visitReviewCode(asTech(), visitId)).toEqual(NONE);
    expect(await trx('review_requests').where({ customer_id: customerId })).toEqual([]);
  });

  it('a recurring lawn plan shows no code before its third visit, when that rule is on', async () => {
    const lawn = { service_type: 'Lawn Care', is_recurring: true };
    await trx('scheduled_services').where({ id: visitId }).update(lawn);
    const earlier = (n) => add('scheduled_services', { customer_id: customerId, technician_id: tech, scheduled_date: day(-n), status: 'completed', ...lawn });
    expect((await visitReviewCode(asTech(), visitId)).url).toBeTruthy(); // the rule is off
    process.env.GATE_REVIEW_ASK_RESULTS_VISIT = 'true';
    try {
      await earlier(30);
      expect(await visitReviewCode(asTech(), visitId)).toEqual(NONE);
      await earlier(60);
      expect((await visitReviewCode(asTech(), visitId)).url).toBeTruthy();
    } finally { delete process.env.GATE_REVIEW_ASK_RESULTS_VISIT; }
  });

  it('reads the record the finish saved, not a newer one on the same visit', async () => {
    const saved = await trx('service_records').where({ scheduled_service_id: visitId }).first('id');
    await trx('service_records').insert({ customer_id: customerId, scheduled_service_id: visitId, technician_id: tech, service_date: day(0), service_type: 'Pest Control', created_at: new Date(Date.now() + 60000), structured_notes: JSON.stringify({ requestReview: false }) });
    expect(await visitReviewCode(asTech(), visitId)).toEqual(NONE); // no finish on file: the newest
    const finish = jest.spyOn(require('../services/completion-attempts'), 'completionStatusForService').mockResolvedValue({ serviceRecordId: saved.id });
    try { expect((await visitReviewCode(asTech(), visitId)).url).toBeTruthy(); } finally { finish.mockRestore(); }
  });

  it('no code for a customer who already reviewed or turned review texts off', async () => {
    await trx('customers').where({ id: customerId }).update({ has_left_google_review: true });
    expect(await visitReviewCode(asTech(), visitId)).toEqual(NONE);
    await trx('customers').where({ id: customerId }).update({ has_left_google_review: false });
    await trx('notification_prefs').insert({ customer_id: customerId, review_request: false }).onConflict('customer_id').merge();
    expect(await visitReviewCode(asTech(), visitId)).toEqual(NONE);
  });

  it('no code for a customer whose Google review is matched to them', async () => {
    await trx('google_reviews').insert({ customer_id: customerId, google_review_id: `t-${randomUUID()}`, star_rating: 5, reviewer_name: 'S', location_id: 'parrish' });
    expect(await visitReviewCode(asTech(), visitId)).toEqual(NONE);
  });

  it('no code for a customer who just wrote in to cancel', async () => {
    await trx('sms_log').insert({
      customer_id: customerId, direction: 'inbound', from_phone: '+19415550142', to_phone: '+19415550100', status: 'received',
      message_body: 'Please cancel my service, I am very unhappy with the last visit.',
    });
    expect(await visitReviewCode(asTech(), visitId)).toEqual(NONE);
  });
});
