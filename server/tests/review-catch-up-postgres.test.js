// Real PostgreSQL transactions (rolled back): the owner's list of customers never asked for a review. Synthetic names.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const mockHandle = { trx: null };
jest.mock('../models/db', () => {
  const call = (...args) => mockHandle.trx(...args);
  return new Proxy(call, { get: (_t, key) => { const v = mockHandle.trx?.[key]; return typeof v === 'function' ? v.bind(mockHandle.trx) : v; } });
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { randomUUID } = require('node:crypto');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { reviewCatchUpList } = require('../services/review-catch-up');

jest.setTimeout(60000);
const day = (n) => etDateString(addETDays(new Date(), n));

postgres('never asked for a review', () => {
  let database; let trx; let ids; let count;
  const add = async (table, row) => (await trx(table).insert(row).returning('id'))[0].id;
  const customer = async (patch = {}, visitedDaysAgo = 10) => {
    count += 1;
    const id = await add('customers', {
      first_name: 'Sample', last_name: `Person ${count}`, phone: `+194155502${String(count).padStart(2, '0')}`,
      address_line1: '12 Heron Way', city: 'Parrish', zip: '34219', active: true, ...patch,
    });
    await add('scheduled_services', { customer_id: id, scheduled_date: day(-visitedDaysAgo), status: 'completed', service_type: 'Pest Control' });
    ids.push(id);
    return id;
  };
  const notDone = async (customerId, visitOutcome, notes = {}) => {
    const visit = await trx('scheduled_services').where({ customer_id: customerId }).orderBy('scheduled_date', 'desc').first('id');
    return trx('service_records').insert({ customer_id: customerId, scheduled_service_id: visit.id, service_date: day(-3), service_type: 'Pest Control', structured_notes: JSON.stringify({ visitOutcome, ...notes }) });
  };
  const listed = async () => (await reviewCatchUpList()).customers.filter((row) => ids.includes(row.customerId));

  beforeAll(() => { database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(async () => { await database.destroy(); });
  beforeEach(async () => { trx = await database.transaction(); mockHandle.trx = trx; ids = []; count = 0; });
  afterEach(async () => { await trx.rollback(); });

  it('lists each customer once, newest visit first, without a phone or email', async () => {
    const older = await customer({}, 170);
    const newer = await customer({}, 40);
    const lawn = await add('scheduled_services', { customer_id: newer, scheduled_date: day(-3), status: 'completed', service_type: 'Lawn Care' });
    const rows = await listed();
    expect(rows.map((row) => row.customerId)).toEqual([newer, older]);
    expect(rows[0]).toEqual({ customerId: newer, visitId: lawn, name: 'Sample Person 2', city: 'Parrish', service: 'Lawn Care', visitedOn: day(-3) });
  });

  it('a code that was only shown keeps the customer on the list, and a declined visit is not their last service', async () => {
    const id = await customer({}, 20);
    await trx('review_requests').insert({ customer_id: id, token: randomUUID().replace(/-/g, ''), status: 'pending' });
    await add('scheduled_services', { customer_id: id, scheduled_date: day(-3), status: 'completed', service_type: 'Lawn Care' });
    await notDone(id, 'customer_declined');
    expect(await listed()).toEqual([expect.objectContaining({ customerId: id, service: 'Pest Control', visitedOn: day(-20) })]);
  });

  it('goes by the number the text would go to: an agreed contact without an account phone is listed, unless they said STOP', async () => {
    const contact = '+19415550299';
    const id = await customer({ phone: '', service_contact_name: 'Sam Contact', service_contact_phone: contact, service_contacts_consent_at: new Date() });
    expect((await listed()).map((row) => row.customerId)).toEqual([id]);
    await trx('messaging_suppression').insert({ phone: contact, reason: 'opted_out', active: true });
    expect(await listed()).toEqual([]);
  });

  it('two visits on one day: the one finished last', async () => {
    const id = await customer({}, 3);
    const at = (hours) => new Date(Date.now() - hours * 3600000);
    await trx('scheduled_services').where({ customer_id: id }).update({ completed_at: at(5) });
    const last = await add('scheduled_services', { customer_id: id, scheduled_date: day(-3), status: 'completed', completed_at: at(1), service_type: 'Lawn Care' });
    await trx('scheduled_services').insert([1, 2, 3, 4].map((n) => ({ customer_id: id, scheduled_date: day(-3), status: 'completed', completed_at: at(5 + n), service_type: 'Pest Control' })));
    expect(await listed()).toEqual([expect.objectContaining({ customerId: id, visitId: last })]);
  });

  it('people already asked by hand do not use up the list', async () => {
    // Newer than everyone else, so they come first; more of them than the list shows.
    const many = await trx('customers').insert(Array.from({ length: 301 }, (_, i) => ({
      first_name: 'Asked', last_name: `Before ${i}`, phone: `+1941556${String(i).padStart(4, '0')}`, address_line1: '1 Heron Way', city: 'Parrish', zip: '34219', active: true,
    }))).returning(['id', 'phone']);
    await trx('scheduled_services').insert(many.map((row) => ({ customer_id: row.id, scheduled_date: day(0), status: 'completed', service_type: 'Pest Control' })));
    await trx('sms_log').insert(many.map((row) => ({ customer_id: row.id, direction: 'outbound', from_phone: '+19415550100', to_phone: row.phone, status: 'delivered', twilio_sid: `SM${randomUUID().replace(/-/g, '')}`, message_type: 'manual', message_body: 'Could you leave us a Google review? https://g.page/r/sample/review' })));
    const id = await customer({}, 40);
    expect((await listed()).map((row) => row.customerId)).toEqual([id]);
  });

  it.each([
    ['served longer ago', () => customer({}, 181)],
    ['already marked as reviewed', () => customer({ has_left_google_review: true })],
    ['no longer a customer', () => customer({ active: false })],
    ['removed', () => customer({ deleted_at: new Date() })],
    ['no phone', () => customer({ phone: '' })],
    ['a number that said STOP', async () => trx('messaging_suppression').insert({ phone: (await trx('customers').where({ id: await customer() }).first('phone')).phone, reason: 'opted_out', active: true })],
    ['a matched Google review', async () => trx('google_reviews').insert({ customer_id: await customer(), google_review_id: `t-${randomUUID()}`, star_rating: 5, reviewer_name: 'S', location_id: 'parrish' })],
    ['asked before, even years ago', async () => trx('review_requests').insert({ customer_id: await customer(), token: randomUUID().replace(/-/g, ''), status: 'sent', sms_sent_at: new Date('2024-01-05T15:00:00Z') })],
    ['an ask waiting to go out', async () => trx('review_requests').insert({ customer_id: await customer(), token: randomUUID().replace(/-/g, ''), status: 'pending', scheduled_for: new Date(Date.now() + 3600000) })],
    ['an ask going out now', async () => trx('review_requests').insert({ customer_id: await customer(), token: randomUUID().replace(/-/g, ''), status: 'sending' })],
    ['scanned a review code', async () => trx('review_requests').insert({ customer_id: await customer(), token: randomUUID().replace(/-/g, ''), status: 'pending', redirected_at: new Date() })],
    ['only a visit the customer declined', async () => notDone(await customer(), 'customer_declined')],
    ['only a visit for the office', async () => notDone(await customer(), 'completed', { internalOnlyCompletion: true })],
    ['only a visit left unfinished', async () => notDone(await customer(), 'incomplete')],
    ['asked in a text typed by hand', async () => trx('sms_log').insert({ customer_id: await customer(), direction: 'outbound', from_phone: '+19415550100', to_phone: '+19415550201', status: 'delivered', twilio_sid: `SM${randomUUID().replace(/-/g, '')}`, message_type: 'manual', message_body: 'Could you leave us a Google review? https://g.page/r/sample/review' })],
    ['a review plan running', async () => trx('review_sequences').insert({ customer_id: await customer(), status: 'active', current_step: 0, touches_sent: 0, plan: '[]', started_by: 'post_service', started_at: new Date(), next_run_at: new Date() })],
    ['a review plan parked until its report arrives', async () => trx('review_sequences').insert({ customer_id: await customer(), status: 'stopped', stop_reason: 'visit_summary_bounced', current_step: 0, touches_sent: 0, plan: '[]', started_by: 'post_service', started_at: new Date() })],
    ['review texts off', async () => trx('notification_prefs').insert({ customer_id: await customer(), review_request: false }).onConflict('customer_id').merge()],
    ['all texts off', async () => trx('notification_prefs').insert({ customer_id: await customer(), sms_enabled: false }).onConflict('customer_id').merge()],
  ])('leaves out: %s', async (_label, arrange) => {
    const kept = await customer();
    await arrange();
    expect((await listed()).map((row) => row.customerId)).toEqual([kept]);
  });
});
