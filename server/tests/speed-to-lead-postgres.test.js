// Real migrated PostgreSQL, made-up people, rolled back after every test.
// Speed to lead: an answer is what the call, text, email and estimate records show a person did, one person counts once,
// and everyone who asked since the start date counts.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const START = '2003-06-01';
const priorStart = process.env.SPEED_TO_LEAD_FRESH_START;
process.env.SPEED_TO_LEAD_FRESH_START = START;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { answersBetween, bucketOf, speedSummary, stillWaiting } = require('../services/speed-to-lead');

afterAll(() => {
  if (priorStart === undefined) delete process.env.SPEED_TO_LEAD_FRESH_START;
  else process.env.SPEED_TO_LEAD_FRESH_START = priorStart;
});

postgres('Speed to lead against migrated PostgreSQL', () => {
  const NOW = new Date('2003-06-20T16:00:00Z');
  const ASKED = '2003-06-10T15:00:00Z'; // a Tuesday, 11 AM Eastern
  let database;
  let trx;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    if (!local || !(url.pathname === '/waves_test' || /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname))) throw new Error('Use the disposable CI database or a dedicated waves_qa_<32 hex> database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { trx = await database.transaction(); require('../models/db').connection = trx; });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  let phones = 1000;
  const after = (minutes, from = ASKED) => new Date(new Date(from).getTime() + minutes * 60000);
  const ask = async (fields = {}) => {
    const row = {
      id: randomUUID(), first_name: 'Synthetic', last_name: 'Fixture', phone: `+1202555${phones++}`, first_contact_at: ASKED, status: 'new',
      lead_type: 'form_submission', response_time_minutes: 1, ...fields, // the stamp always says one minute: nothing may read it
    };
    await trx('leads').insert(row);
    return row;
  };
  const text = (to, minutes, fields = {}) => trx('sms_log').insert({
    direction: 'outbound', to_phone: to.phone, from_phone: '+12025550999', message_type: 'manual', status: 'delivered', message_body: 'Synthetic',
    metadata: JSON.stringify({ human_authored: true }), created_at: after(minutes), ...fields,
  });
  const call = (to, minutes, fields = {}) => {
    const seconds = fields.duration_seconds ?? 60;
    return trx('call_log').insert({
      direction: 'outbound', source: 'admin-click', to_phone: to.phone, from_phone: '+12025550999', status: 'completed', twilio_call_sid: `CA${randomUUID()}`,
      created_at: after(minutes), duration_seconds: seconds, recording_duration_seconds: seconds, v2_extraction_status: 'valid',
      ai_extraction_enriched: JSON.stringify({ meta: { is_voicemail: false } }),
      metadata: JSON.stringify({ ended_at: new Date(after(minutes).getTime() + seconds * 1000).toISOString() }), ...fields,
    });
  };
  const email = (to, minutes, labels) => trx('emails').insert({
    gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'office@example.invalid', to_address: to.email, cc_address: '', bcc_address: '',
    label_ids: JSON.stringify(labels), received_at: after(minutes),
  });
  const answers = () => answersBetween(new Date('2003-01-01T05:00:00Z'), NOW);
  const buckets = async () => (await answers()).map((a) => bucketOf(a));

  test('only an automatic text, a status click and the stamp: not answered', async () => {
    const lead = await ask({ status: 'contacted' });
    await text(lead, 1, { message_type: 'auto_reply', metadata: '{}' });
    await trx('lead_activities').insert({ lead_id: lead.id, activity_type: 'status_change', description: 'Status: new → contacted' });
    expect(await buckets()).toEqual(['none']);
  });

  test('a typed text and a connected call count from when they asked', async () => {
    await text(await ask(), 4);
    await call(await ask({ first_contact_at: after(1) }), 30);
    expect(await buckets()).toEqual(['five', 'hour']);
  });

  test('a voicemail counts only when we left a message', async () => {
    const greeting = { answered_by: 'voicemail', call_outcome: 'voicemail', duration_seconds: 30, recording_duration_seconds: 5, transcription: "Caller: You've reached the voicemail of Synthetic Fixture." };
    await call(await ask(), 10, greeting); // the extraction calls it a conversation; it was the greeting
    await call(await ask({ first_contact_at: after(1) }), 10, {
      ...greeting, recording_duration_seconds: 28, transcription: 'Caller: Please leave a message.\nAgent: Hey, this is Sam with Waves, calling about the quote you asked for. Call us back any time.',
    });
    expect(await buckets()).toEqual(['none', 'hour']);
  });

  test('a call whose reading failed still counts when a person was heard', async () => {
    const unread = { v2_extraction_status: null, ai_extraction_enriched: null, duration_seconds: 200 };
    const heard = (by) => ({ ...unread, metadata: JSON.stringify({ ended_at: after(6).toISOString(), amd: { answered_by: by } }) });
    await call(await ask(), 2, heard('human'));
    await call(await ask({ first_contact_at: after(1) }), 2, heard('machine_start'));
    expect((await buckets())[0]).not.toBe('none');
    expect((await buckets())[1]).toBe('none');
  });

  test('a sent email counts and a draft that never went out does not', async () => {
    const [sent, draft] = [await ask({ email: 'sent@example.invalid' }), await ask({ email: 'draft@example.invalid', first_contact_at: after(1) })];
    await email(sent, 7, ['SENT']);
    await email(draft, 7, ['DRAFT']);
    expect(await buckets()).toEqual(['hour', 'none']);
  });

  test('someone we picked up for as they called is live, and someone whose call went to voicemail is not', async () => {
    const inbound = (lead, by) => call(lead, 0, { direction: 'inbound', source: null, from_phone: lead.phone, to_phone: '+12025550999', twilio_call_sid: lead.twilio_call_sid, answered_by: by });
    const [caught, missed] = [await ask({ twilio_call_sid: 'CAsynthetic1', lead_type: 'inbound_call' }), await ask({ twilio_call_sid: 'CAsynthetic2', lead_type: 'voicemail', first_contact_at: after(1) })];
    await inbound(caught, 'human');
    await inbound(missed, 'voicemail');
    expect(await buckets()).toEqual(['live', 'none']);
  });

  test('a person who asks twice counts once, from the first time, and the answer is not lost between the two requests', async () => {
    const first = await ask();
    await ask({ phone: first.phone, lead_type: 'quote_wizard', first_contact_at: after(5) });
    await text(first, 20);
    const [only, ...rest] = await answers();
    expect(rest).toEqual([]);
    expect([Math.round(only.minutes), only.leads.length]).toEqual([20, 2]);
  });

  test('a call settled on another person is theirs alone; one settled on their own other request still counts', async () => {
    const [first, other] = [await ask({ twilio_call_sid: 'CAsynthetic3', lead_type: 'inbound_call' }), await ask({ first_contact_at: after(1) })];
    const stamped = (lead) => ({ direction: 'inbound', source: null, from_phone: first.phone, to_phone: '+12025550999', twilio_call_sid: 'CAsynthetic3', answered_by: 'human', metadata: JSON.stringify({ lead_id: lead.id, ended_at: after(3).toISOString() }) });
    await call(first, 2, stamped(other));
    expect((await buckets()).map((b) => b === 'none')).toEqual([true, false]);
    // The same call settled on this person's own request, one that left the count as a duplicate.
    const twin = await ask({ phone: first.phone, status: 'duplicate' });
    await trx('call_log').where({ twilio_call_sid: 'CAsynthetic3' }).update({ metadata: stamped(twin).metadata });
    expect((await buckets()).map((b) => b === 'none')).toEqual([false, true]);
  });

  test('a plan adding its next visit is not a booking: they still wait', async () => {
    const customer = randomUUID();
    const parent = randomUUID();
    await trx('customers').insert({ id: customer, first_name: 'Plan', last_name: 'Fixture', phone: '+12025550778' });
    const visit = { customer_id: customer, scheduled_date: '2003-07-15', service_type: 'Synthetic', status: 'confirmed' };
    await trx('scheduled_services').insert({ ...visit, id: parent, created_at: '2003-01-10T15:00:00Z' });
    await trx('scheduled_services').insert({ ...visit, id: randomUUID(), scheduled_date: '2003-08-15', recurring_parent_id: parent, created_at: after(60) });
    await ask({ first_name: 'Plan', customer_id: customer });
    expect(await buckets()).toEqual(['none']);
    expect((await stillWaiting({ now: NOW })).map(({ name }) => name)).toEqual(['Plan Fixture']);
  });

  test('everyone since the start counts, on both clocks, and nobody from before it', async () => {
    await ask({ first_contact_at: '2003-05-31T15:00:00Z' });
    await ask();
    const night = await ask({ first_contact_at: '2003-06-11T03:00:00Z' }); // Tuesday 11 PM Eastern, answered 8:03 AM Wednesday
    await text(night, 0, { created_at: '2003-06-11T12:03:00Z' });
    const summary = await speedSummary(await answers(), { now: NOW });
    expect(summary).toMatchObject({ since: START, people: 2, usualMinutes: 543 });
    expect(summary.real).toMatchObject({ later: 1, none: 1, five: 0 });
    expect(summary.office).toMatchObject({ later: 0, none: 1, five: 1 });
  });

  test('who still waits, by name: the week before the start stays, an older, answered, booked or closed one does not', async () => {
    await ask({ first_name: 'Before', first_contact_at: '2003-05-27T15:00:00Z' });
    await ask({ first_name: 'Older', first_contact_at: '2003-05-20T15:00:00Z' });
    await ask({ first_name: 'Since' });
    await ask({ first_name: 'Closed', status: 'lost' });
    await text(await ask({ first_name: 'Answered' }), 9);
    const customer = randomUUID();
    await trx('customers').insert({ id: customer, first_name: 'Booked', last_name: 'Fixture', phone: '+12025550777' });
    await trx('scheduled_services').insert({ id: randomUUID(), customer_id: customer, scheduled_date: '2003-06-15', service_type: 'Synthetic', status: 'confirmed', created_at: after(7) });
    await ask({ first_name: 'Booked', customer_id: customer });
    expect((await stillWaiting({ now: NOW })).map(({ name }) => name)).toEqual(['Before Fixture', 'Since Fixture']);
    expect(await buckets()).toEqual(expect.arrayContaining(['booked']));
  });

  test('someone we closed or answered before who asks again waits from the new request; an answer after it settles it', async () => {
    const again = (first, fields) => ask({ first_name: first.first_name, phone: first.phone, first_contact_at: '2003-06-12T15:00:00Z', ...fields });
    await again(await ask({ first_name: 'Lost', status: 'lost' }));
    const answered = await ask({ first_name: 'Answered', status: 'contacted' });
    await text(answered, 9);
    await again(answered);
    const settled = await ask({ first_name: 'Settled' });
    await text(await again(settled), 9, { created_at: '2003-06-13T15:00:00Z' });
    await again(await ask({ first_name: 'Won later' }), { status: 'won' });
    expect((await stillWaiting({ now: NOW })).map(({ name, askedAt }) => [name, askedAt])).toEqual([['Lost Fixture', '2003-06-12T15:00:00.000Z'], ['Answered Fixture', '2003-06-12T15:00:00.000Z']]);
  });
});
