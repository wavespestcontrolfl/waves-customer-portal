'use strict';

// Real PostgreSQL proof of which calls a screen-pop card may show. One private schema, synthetic rows.
const SKIP = !process.env.DATABASE_URL;
const describePg = SKIP ? describe.skip : describe;
const connection = process.env.DATABASE_URL;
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
      t.increments('id');
      for (const column of ['twilio_call_sid', 'from_phone', 'to_phone', 'direction', 'status', 'source']) t.string(column);
      t.uuid('customer_id'); t.integer('duration_seconds'); t.jsonb('metadata'); t.jsonb('transcription_metadata'); t.text('invalid_reason');
      t.timestamp('created_at', { useTz: true });
    });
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

  test('three newer spam calls do not push a real caller off the list', async () => {
    const { calls } = await listActiveScreenPopCalls({ now, db });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ state: 'ended', source: { kind: 'google_business', label: 'Google Business, Parrish' } });
  });
});
