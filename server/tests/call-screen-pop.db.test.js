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
const { onScreenCalls, listActiveScreenPopCalls } = require('../services/call-screen-pop');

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
      t.uuid('customer_id'); t.integer('duration_seconds'); t.jsonb('metadata'); t.jsonb('transcription_metadata'); t.text('invalid_reason');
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
});
