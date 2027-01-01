'use strict';

// Real PostgreSQL proof of which calls a screen-pop card may show. One private schema, synthetic rows.
const SKIP = !process.env.DATABASE_URL;
const describePg = SKIP ? describe.skip : describe;
const connection = process.env.DATABASE_URL;
const mockConn = {};
jest.mock('../models/db', () => Object.assign((...args) => mockConn.db(...args), { raw: (...args) => mockConn.db.raw(...args) }));
jest.mock('../middleware/admin-auth', () => ({ adminAuthenticate: (_req, _res, next) => next(), requireAdmin: (_req, _res, next) => next() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const http = require('node:http');
const express = require('express');
const knexFactory = require('knex');
const { addressKey } = require('../services/property-lookup/lookup-cache');
const { onScreenCalls, listActiveScreenPopCalls, buildScreenPopForCall, findFreeBestSlots, findLeadTimes, serviceMinutes } = require('../services/call-screen-pop');

describePg('screen-pop calls (PostgreSQL)', () => {
  const schema = `screen_pop_${process.pid}_${Date.now()}`;
  const now = new Date('2035-01-02T15:05:00Z');
  const savedGate = process.env.GATE_CALL_SCREEN_POP;
  let setup; let db;

  beforeAll(async () => {
    process.env.GATE_CALL_SCREEN_POP = 'true';
    setup = knexFactory({ client: 'pg', connection, pool: { min: 0, max: 1 } });
    await setup.raw('CREATE SCHEMA ??', [schema]);
    db = knexFactory({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 2 } });
    await db.schema.createTable('call_log', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      for (const column of ['twilio_call_sid', 'from_phone', 'to_phone', 'direction', 'status', 'source', 'google_ads_call_resource_name']) t.string(column);
      t.uuid('customer_id'); t.integer('duration_seconds'); t.jsonb('metadata'); t.jsonb('transcription_metadata'); t.text('invalid_reason'); t.text('call_summary'); t.string('disposition'); t.string('v2_extraction_status'); t.jsonb('ai_extraction_enriched');
      t.timestamp('created_at', { useTz: true }); t.timestamp('updated_at', { useTz: true });
    });
    await db.schema.createTable('lsa_leads', (t) => { t.uuid('call_log_id').unique(); });
    mockConn.db = db;
    const call = (sid, over = {}) => ({
      twilio_call_sid: sid, from_phone: '+19415550101', to_phone: '+19413840224', direction: 'inbound', status: 'completed',
      created_at: '2035-01-02T15:00:00Z', invalid_reason: null,
      metadata: JSON.stringify({ ended_at: '2035-01-02T15:03:00Z', forward_acceptance: { accepted_at: '2035-01-02T15:00:10Z' } }), ...over,
    });
    await db('call_log').insert([
      call('real'), call('out-of-area', { invalid_reason: 'out_of_area' }),
      ...['spam', 'solicitor', 'wrong_number'].map((reason) => call(reason, { invalid_reason: reason, created_at: '2035-01-02T15:01:00Z' })),
      call('outbound', { direction: 'outbound' }),
    ]);
  });

  afterAll(async () => {
    if (savedGate === undefined) delete process.env.GATE_CALL_SCREEN_POP;
    else process.env.GATE_CALL_SCREEN_POP = savedGate;
    await db?.destroy();
    await setup?.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await setup?.destroy();
  });

  test('labeled spam, sales and wrong number calls are left out; unlabeled and out of area calls stay', async () => {
    const rows = await onScreenCalls(db).orderBy('twilio_call_sid').select('twilio_call_sid');
    expect(rows.map((row) => row.twilio_call_sid)).toEqual(['out-of-area', 'real']);
  });

  test('a card opened later names Local Services once Google matched the call, and a labeled call is gone', async () => {
    const app = express().use('/pop', require('../routes/admin-call-screen-pop'));
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
    const read = async (sid) => {
      const { id } = await db('call_log').where({ twilio_call_sid: sid }).first('id');
      const res = await fetch(`http://127.0.0.1:${server.address().port}/pop/${id}`);
      return { status: res.status, source: (await res.json()).call?.source };
    };
    try {
      await db('call_log').where({ twilio_call_sid: 'out-of-area' }).update({ to_phone: '+19413187612' });
      expect((await read('out-of-area')).source).toEqual({ kind: 'unknown', label: 'Bradenton line' });
      await db('lsa_leads').insert(db('call_log').where({ twilio_call_sid: 'out-of-area' }).select('id as call_log_id'));
      expect((await read('out-of-area')).source).toEqual({ kind: 'google_ads', label: 'Google LSA' });
      expect((await read('wrong_number')).status).toBe(404);
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });

  test('three newer spam calls do not push a real caller off the list', async () => {
    const { calls } = await listActiveScreenPopCalls({ now, db });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ state: 'ended', source: { kind: 'google_business', label: 'Google Business, Parrish' } });
  });

  test('a caller with no customer record sees their own last call and texts, never a row that is on a customer', async () => {
    const other = '33333333-3333-4333-8333-333333333333';
    await db.schema.createTable('sms_log', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()')); t.uuid('customer_id'); t.jsonb('metadata');
      for (const column of ['from_phone', 'to_phone', 'direction', 'status', 'message_type', 'twilio_sid']) t.string(column);
      t.text('message_body'); t.timestamp('created_at', { useTz: true });
    });
    await db.schema.createTable('job_applications', (t) => { t.uuid('id'); t.string('status'); t.jsonb('contact_snapshot'); t.jsonb('comms_history'); });
    const text = (message_body, minute, over = {}) => ({ message_body, direction: 'inbound', from_phone: '+19415550199', to_phone: '+19413840224', status: 'received', created_at: `2035-01-01T15:0${minute}:00Z`, ...over });
    await db('sms_log').insert([
      text('Can you come before Friday?', 1), text('Whose is this?', 2, { customer_id: other }), text('From someone else', 3, { from_phone: '+19415550198' }),
      text('About the job', 4, { message_type: 'recruiting_reply', from_phone: '+19415550197' }),
    ]);
    const row = (sid, over) => ({ twilio_call_sid: sid, direction: 'inbound', from_phone: '+19415550199', to_phone: '+19413840224', status: 'completed', created_at: '2035-01-01T14:00:00Z', ...over });
    const [live] = await db('call_log').insert([
      row('now', { created_at: '2035-01-02T15:04:00Z', call_summary: 'This call' }), row('before', { call_summary: 'Asked what ants cost' }),
      row('customers', { call_summary: 'Another person', customer_id: other }),
      row('hiring', { call_summary: 'Asked about a job', v2_extraction_status: 'valid', ai_extraction_enriched: JSON.stringify({ call_nature: 'job_applicant' }) }),
      row('vendor', { call_summary: 'Sells software', disposition: 'vendor_logged' }),
    ]).returning('*');
    const card = await buildScreenPopForCall(live, { now, db });
    expect(card.caller_type).toBe('new');
    expect(card.previous_context.recent_calls.map((c) => c.summary)).toEqual(['Asked what ants cost']);
    expect(card.previous_context.recent_texts.map((t) => t.text)).toEqual(['Can you come before Friday?']);
    expect(card.open_questions.map((q) => q.kind)).toEqual(['unanswered_text', 'checklist']);

    // A number that ever applied shows none of it, even when it was turned down and never sent a text.
    await db('job_applications').insert({ status: 'rejected', contact_snapshot: JSON.stringify({ phone: '9415550199' }), comms_history: '[]' });
    const applicant = await buildScreenPopForCall(live, { now, db });
    expect(applicant.previous_context).toMatchObject({ recent_calls: [], recent_texts: [] });
    expect(applicant.open_questions.map((q) => q.kind)).toEqual(['checklist']);
  });

  test("an open lead's times use the saved point for its address, and none is made up", async () => {
    const leadId = '44444444-4444-4444-8444-444444444444';
    await db.schema.createTable('leads', (t) => { t.uuid('id'); t.text('address'); t.string('city'); t.string('zip'); t.timestamp('deleted_at'); });
    await db.schema.createTable('property_lookups', (t) => { t.string('address_hash'); t.decimal('lat', 10, 7); t.decimal('lng', 10, 7); t.timestamp('updated_at'); });
    await db('leads').insert({ id: leadId, address: '100 Example Ct, Parrish, FL 34219', city: 'Parrish', zip: '34219' });
    const findSlotsFn = jest.fn(async () => ({ slots: [{ date: '2035-01-03', start_time: '09:00', end_time: '10:00', detour_minutes: 4 }] }));
    const guardSlotsFn = async (slots) => ({ every: slots });
    const read = () => findLeadTimes(leadId, { conn: db, now, findSlotsFn, guardSlotsFn });
    expect(await read()).toEqual({ address: null, best_slots: [] });
    expect(findSlotsFn).not.toHaveBeenCalled();
    await db('property_lookups').insert({ address_hash: addressKey('100 Example Ct, Parrish, FL 34219').hash, lat: 27.58, lng: -82.42, updated_at: now });
    const found = await read();
    expect(found.address).toEqual({ line1: '100 Example Ct', city: 'Parrish', state: 'FL', zip: '34219', lat: 27.58, lng: -82.42 });
    expect(found.best_slots).toHaveLength(1);
    expect(findSlotsFn).toHaveBeenCalledWith(expect.objectContaining({ lat: 27.58, lng: -82.42, providerTravel: false }));
  });

  test('a picked service is given its own length, and never less than the one-hour window', async () => {
    const [long, short] = ['77777777-7777-4777-8777-777777777777', '88888888-8888-4888-8888-888888888888'];
    await db.schema.createTable('services', (t) => {
      t.uuid('id'); t.string('name'); t.string('service_key'); t.jsonb('scheduling_duration_policy');
      for (const column of ['default_duration_minutes', 'min_duration_minutes', 'max_duration_minutes']) t.integer(column);
    });
    await db('services').insert([{ id: long, default_duration_minutes: 270 }, { id: short, default_duration_minutes: 30 }]);
    expect(await Promise.all([long, short, undefined].map((id) => serviceMinutes(id, db)))).toEqual([270, 60, 60]);
    // The catalog's own rule decides, as in New Appointment: a live policy's length counts only while its switch is on.
    const planned = '99999999-9999-4999-8999-999999999999';
    await db('services').insert({ id: planned, default_duration_minutes: 60, scheduling_duration_policy: JSON.stringify({ version: 1, source: 'sample', default_duration_minutes: 90 }) });
    const was = process.env.GATE_SCHEDULING_CAPACITY;
    try {
      process.env.GATE_SCHEDULING_CAPACITY = 'true';
      expect(await serviceMinutes(planned, db)).toBe(90);
      process.env.GATE_SCHEDULING_CAPACITY = 'false';
      expect(await serviceMinutes(planned, db)).toBe(60);
    } finally { if (was === undefined) delete process.env.GATE_SCHEDULING_CAPACITY; else process.env.GATE_SCHEDULING_CAPACITY = was; }
    const findSlotsFn = jest.fn(async () => ({ slots: [{ date: '2035-01-03', start_time: '09:00', end_time: '13:30' }] }));
    const guardSlotsFn = jest.fn(async (slots) => ({ every: slots }));
    await findFreeBestSlots({ lat: 27.58, lng: -82.42 }, { now, findSlotsFn, guardSlotsFn, durationMinutes: 270 });
    expect(findSlotsFn).toHaveBeenCalledWith(expect.objectContaining({ durationMinutes: 270 }));
    expect(guardSlotsFn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ spanMin: 270 }));
  });

  test("an open lead's quote shows from either side of its link, and a closed or archived one does not", async () => {
    const leadId = '55555555-5555-4555-8555-555555555555';
    const direct = '66666666-6666-4666-8666-666666666666';
    await db.schema.createTable('lead_sources', (t) => { t.uuid('id'); t.string('name'); });
    await db.schema.alterTable('leads', (t) => {
      for (const column of ['first_name', 'last_name', 'phone', 'email', 'service_interest', 'status']) t.string(column);
      t.text('transcript_summary'); t.uuid('estimate_id'); t.uuid('lead_source_id'); t.uuid('customer_id'); t.string('twilio_call_sid'); t.timestamp('converted_at'); t.timestamp('created_at', { useTz: true });
    });
    await db.schema.createTable('estimates', (t) => {
      t.uuid('id').defaultTo(db.raw('gen_random_uuid()')); t.string('status'); t.string('service_interest'); t.jsonb('estimate_data');
      for (const column of ['onetime_total', 'monthly_total', 'annual_total']) t.decimal(column);
      t.timestamp('archived_at'); t.timestamp('created_at', { useTz: true });
    });
    await db('leads').insert({ id: leadId, first_name: 'Sample', phone: '+19415550196', status: 'new', estimate_id: direct, created_at: now });
    const quote = (service_interest, over = {}) => ({ service_interest, status: 'draft', onetime_total: 149, estimate_data: JSON.stringify({ lead_id: leadId }), created_at: now, ...over });
    await db('estimates').insert([
      quote('Website quote'), quote('Linked quote', { id: direct, estimate_data: '{}', status: 'sent', created_at: '2035-01-01T00:00:00Z' }),
      quote('Declined', { status: 'declined' }), quote('Archived', { archived_at: now }), quote('Another lead', { estimate_data: JSON.stringify({ lead_id: direct }) }),
    ]);
    const [live] = await db('call_log').insert({ twilio_call_sid: 'lead-now', direction: 'inbound', from_phone: '+19415550196', to_phone: '+19413840224', status: 'completed', created_at: '2035-01-02T15:04:00Z' }).returning('*');
    const card = await buildScreenPopForCall(live, { now, db });
    expect(card.caller_type).toBe('lead');
    expect(card.previous_context.open_estimates.map((e) => e.service)).toEqual(['Website quote', 'Linked quote']);
  });
});
