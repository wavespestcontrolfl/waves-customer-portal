'use strict';

/**
 * Verifies on real PostgreSQL (throwaway schema, synthetic data only):
 *   1. Migration 20261204083000 up() & down() run cleanly even with pool max=1
 *      (proving no second pool connection deadlock) and down() stays scoped to
 *      current_schema() without dropping matching index names in `public`.
 *   2. Real EXPLAIN (FORMAT JSON) plans under normal planner settings
 *      (enable_seqscan = on) from exported `call-commitments.js` and
 *      `email-customer-link.js` SQL helpers select each new index on seeded rows.
 *   3. Migration 20261204083100 up() drops duplicate indexes only when a live
 *      identical twin exists, and keeps lone indexes untouched.
 */
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');

let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const hotIndexesMigration = require('../models/migrations/20261204083000_postgres_hot_query_indexes');
const dropDuplicatesMigration = require('../models/migrations/20261204083100_drop_verified_duplicate_indexes');
const {
  handedOffWithin,
  whereEstimateCustomerOwnership,
  HANDOFF_COLS,
  directEstimatesSentAfter,
} = require('../services/call-commitments');
const { personSentFilter } = require('../services/email/email-customer-link');

const EXPECTED_INDEXES = [
  'emails_person_sent_received_at_idx',
  'estimates_call_log_id_idx',
  'estimates_id_text_idx',
  'estimates_lead_id_idx',
];

const SCHEMA_TABLES = ['estimates', 'emails', 'leads', 'customers', 'customer_properties', 'invoices', 'vendors'];

jest.setTimeout(45000);

function indexNamesInPlan(node, acc = new Set()) {
  if (!node || typeof node !== 'object') return acc;
  if (node['Index Name']) acc.add(node['Index Name']);
  for (const child of node.Plans || []) indexNamesInPlan(child, acc);
  return acc;
}

async function seedSyntheticRows(database) {
  const customerId = randomUUID();
  const leadId = randomUUID();
  const callId = randomUUID();
  const anchorId = randomUUID();
  const anchorDelivery = '2026-12-03T15:00:00.000Z';
  const fillerPadding = 'x'.repeat(2500);

  await database('customers').insert({
    id: customerId,
    email: 'patron@example.invalid',
    phone: '+19415550101',
  });
  await database('leads').insert({
    id: leadId,
    customer_id: customerId,
    twilio_call_sid: 'CA_SYNTHETIC_CALL_001',
    created_at: new Date('2026-12-03T12:00:00.000Z'),
  });

  const estimates = [
    {
      id: anchorId,
      customer_id: customerId,
      status: 'sent',
      sent_at: new Date(anchorDelivery),
      token: `tok_${randomUUID()}`,
      estimate_data: JSON.stringify({
        deliveryState: { firstDeliveredAt: anchorDelivery, lastDeliveredAt: anchorDelivery },
      }),
    },
    {
      id: randomUUID(),
      customer_id: customerId,
      status: 'sent',
      sent_at: new Date('2026-12-03T15:05:00.000Z'),
      token: `tok_${randomUUID()}`,
      estimate_data: JSON.stringify({
        lead_id: leadId,
        groupPublishedByEstimateId: anchorId,
        estimatorEngine: { callLogId: callId },
        deliveryState: { firstDeliveredAt: '2026-12-03T15:05:00.000Z', lastDeliveredAt: '2026-12-03T15:05:00.000Z' },
      }),
    },
  ];
  for (let i = 0; i < 500; i += 1) {
    estimates.push({
      id: randomUUID(),
      customer_id: randomUUID(),
      status: 'sent',
      token: `tok_${randomUUID()}`,
      estimate_data: JSON.stringify({ filler: i, pad: fillerPadding }),
    });
  }
  await database('estimates').insert(estimates);

  const emails = [];
  for (let i = 0; i < 600; i += 1) {
    const isPersonSent = i < 18;
    emails.push({
      id: randomUUID(),
      gmail_id: `gm_${i}_${randomUUID()}`,
      gmail_thread_id: `thr_${i}`,
      from_address: isPersonSent ? 'office@wavespestcontrol.com' : 'sender@example.invalid',
      to_address: isPersonSent ? 'patron@example.invalid' : 'office@wavespestcontrol.com',
      subject: `Synthetic ${i}`,
      label_ids: JSON.stringify(isPersonSent ? ['SENT'] : ['INBOX']),
      received_at: new Date(Date.UTC(2026, 11, 3, 12, i % 60, 0)),
    });
  }
  await database('emails').insert(emails);
  await database.raw('ANALYZE estimates');
  await database.raw('ANALYZE emails');
  await database.raw('ANALYZE leads');

  return { customerId, leadId, callId };
}

(SKIP ? describe.skip : describe)('postgres cost indexes on PostgreSQL', () => {
  let database;
  const schema = `cost_idx_${randomUUID().replaceAll('-', '')}`;

  const schemaIndexes = async (targetSchema, names) => (await database.raw(
    `SELECT c.relname, i.indisvalid
     FROM pg_class c
     JOIN pg_index i ON i.indexrelid = c.oid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ? AND c.relname = ANY(?)
     ORDER BY c.relname`,
    [targetSchema, names],
  )).rows;

  // Normal planner settings (enable_seqscan = on) prove Postgres naturally chooses each index.
  const explainJson = (sql, bindings = []) => database.transaction(async (trx) => {
    const res = await trx.raw(`EXPLAIN (FORMAT JSON) ${sql}`, bindings);
    return res.rows[0]['QUERY PLAN'][0].Plan;
  });

  const captureSql = async (fn) => {
    const captured = [];
    const onQuery = (q) => captured.push(q);
    database.on('query', onQuery);
    try {
      await fn();
    } finally {
      database.removeListener('query', onQuery);
    }
    return captured;
  };

  beforeAll(async () => {
    database = knex({
      client: 'pg',
      connection: process.env.DATABASE_URL,
      searchPath: [schema],
      pool: { min: 1, max: 1 },
    });
    await database.raw('CREATE SCHEMA ??', [schema]);
    for (const table of SCHEMA_TABLES) {
      await database.raw('CREATE TABLE ??.?? AS SELECT * FROM public.?? WITH NO DATA', [schema, table, table]);
    }
    await database.raw('ALTER TABLE ??.?? ADD PRIMARY KEY (id)', [schema, 'estimates']);
    mockConn = database;
  });

  afterAll(async () => {
    if (database) {
      await database.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
      await database.destroy();
    }
  });

  test('up() builds all 4 indexes validly on a 1-conn pool, and schema-qualified down() spares public', async () => {
    const publicBefore = await schemaIndexes('public', EXPECTED_INDEXES);

    await hotIndexesMigration.up(database);
    await hotIndexesMigration.up(database);
    expect(await schemaIndexes(schema, EXPECTED_INDEXES)).toEqual(
      EXPECTED_INDEXES.map((relname) => ({ relname, indisvalid: true })),
    );

    const twoSchemaDb = knex({
      client: 'pg',
      connection: process.env.DATABASE_URL,
      searchPath: [schema, 'public'],
      pool: { min: 1, max: 1 },
    });
    try {
      await hotIndexesMigration.down(twoSchemaDb);
      await hotIndexesMigration.down(twoSchemaDb);
      expect(await schemaIndexes(schema, EXPECTED_INDEXES)).toEqual([]);
      expect(await schemaIndexes('public', EXPECTED_INDEXES)).toEqual(publicBefore);
      await hotIndexesMigration.up(twoSchemaDb);
      expect(await schemaIndexes(schema, EXPECTED_INDEXES)).toEqual(
        EXPECTED_INDEXES.map((relname) => ({ relname, indisvalid: true })),
      );
    } finally {
      await twoSchemaDb.destroy();
    }

    const missingSchemaDb = knex({
      client: 'pg',
      connection: process.env.DATABASE_URL,
      searchPath: ['nonexistent_schema_xyz'],
      pool: { min: 1, max: 1 },
    });
    try {
      await expect(hotIndexesMigration.down(missingSchemaDb)).rejects.toThrow('current_schema');
      expect(await schemaIndexes('public', EXPECTED_INDEXES)).toEqual(publicBefore);
    } finally {
      await missingSchemaDb.destroy();
    }
  });

  test('real call-commitments.js and personSentFilter SQL queries hit every new index with enable_seqscan = on', async () => {
    await hotIndexesMigration.up(database);
    const { customerId, callId } = await seedSyntheticRows(database);
    const after = new Date('2026-12-03T12:00:00.000Z');

    const ownershipCaptured = await captureSql(() => (
      whereEstimateCustomerOwnership(handedOffWithin(database('estimates'), after), customerId)
        .select(...HANDOFF_COLS(database))
    ));
    const ownershipQuery = ownershipCaptured.find((q) => q.sql.includes('groupPublishedByEstimateId'));
    expect(ownershipQuery).toBeDefined();
    const anchorPlan = await explainJson(ownershipQuery.sql.replace(/\$\d+/g, '?'), ownershipQuery.bindings);
    expect(indexNamesInPlan(anchorPlan).has('estimates_id_text_idx')).toBe(true);

    const directCaptured = await captureSql(() => directEstimatesSentAfter(database, [{
      key: 'probe_1',
      callId,
      twilioCallSid: 'CA_SYNTHETIC_CALL_001',
      callStartedAt: '2026-12-03T11:55:00.000Z',
      customerId,
      phone: '+19415550101',
      after,
    }]));

    const stampedQuery = directCaptured.find((q) => q.sql.includes('estimatorEngine,callLogId'));
    const linkedQuery = directCaptured.find((q) => q.sql.includes("estimate_data ->> 'lead_id' IN"));
    expect(stampedQuery).toBeDefined();
    expect(linkedQuery).toBeDefined();

    const stampedPlan = await explainJson(stampedQuery.sql.replace(/\$\d+/g, '?'), stampedQuery.bindings);
    const linkedPlan = await explainJson(linkedQuery.sql.replace(/\$\d+/g, '?'), linkedQuery.bindings);
    expect(indexNamesInPlan(stampedPlan).has('estimates_call_log_id_idx')).toBe(true);
    expect(indexNamesInPlan(linkedPlan).has('estimates_lead_id_idx')).toBe(true);

    const sentCaptured = await captureSql(() => (
      database('emails as er')
        .whereRaw(personSentFilter('er'))
        .where('er.received_at', '>', after)
        .orderBy('er.received_at', 'desc')
        .limit(1)
        .select('er.id')
    ));
    const sentQuery = sentCaptured[0];
    expect(sentQuery).toBeDefined();
    const sentPlan = await explainJson(sentQuery.sql.replace(/\$\d+/g, '?'), sentQuery.bindings);
    expect(indexNamesInPlan(sentPlan).has('emails_person_sent_received_at_idx')).toBe(true);
  });

  test('duplicate-drop migration drops only when an identical twin exists and leaves lone indexes intact', async () => {
    await database.raw('CREATE UNIQUE INDEX invoices_token_unique ON invoices (token)');
    await database.raw('CREATE INDEX invoices_token_index ON invoices (token)');
    await database.raw('CREATE INDEX vendors_code_index ON vendors (code)');

    await dropDuplicatesMigration.up(database);
    await dropDuplicatesMigration.up(database);

    const remaining = await schemaIndexes(schema, ['invoices_token_index', 'invoices_token_unique', 'vendors_code_index']);
    expect(remaining).toEqual([
      { relname: 'invoices_token_unique', indisvalid: true },
      { relname: 'vendors_code_index', indisvalid: true },
    ]);
  });
});
