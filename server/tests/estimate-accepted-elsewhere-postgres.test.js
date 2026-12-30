/**
 * PR D — Real migrated Postgres tests for free Waves Assessment exclusion in
 * estimate-conversion-guard.js (owner ruling 2026-12-21).
 *
 * Covers:
 *   1. assessment -> quote -> paid job = won (open archive sweep AND expired reclaim)
 *   2. assessment only (booked + completed + service_record) = NOT won
 *   3. existing plan customer + add-on quote = untouched
 *   4. pending assessment does NOT hold expiration via excludePendingFirstBookings,
 *      while a pending paid first booking DOES hold expiration
 */
jest.setTimeout(60000);

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
if (!SKIP && !['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) {
  throw new Error('estimate-accepted-elsewhere-postgres requires a local database.');
}

let mockTransaction;
jest.mock('../models/db', () => {
  const database = (...args) => mockTransaction(...args);
  database.transaction = (...args) => mockTransaction.transaction(...args);
  database.raw = (...args) => mockTransaction.raw(...args);
  database.fn = { now: () => new Date() };
  Object.defineProperty(database, 'schema', { get: () => mockTransaction.schema });
  return database;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { randomUUID } = require('crypto');

const DAY = 24 * 60 * 60 * 1000;
const dateOnly = (d) => d.toISOString().slice(0, 10);

postgres('PR D: free Waves Assessment is never conversion evidence', () => {
  let db;
  let guard;
  let assessmentServiceId;
  let paidServiceId;

  beforeAll(async () => {
    db = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    if (!await db.schema.hasTable('knex_migrations')) throw new Error('Run development migrations first');
    guard = require('../services/estimate-conversion-guard');
  });

  beforeEach(async () => {
    mockTransaction = await db.transaction();
    const existingAssess = await mockTransaction('services').where({ service_key: 'lawn_inspection' }).first('id');
    if (existingAssess) {
      assessmentServiceId = existingAssess.id;
    } else {
      assessmentServiceId = randomUUID();
      await mockTransaction('services').insert({
        id: assessmentServiceId,
        service_key: 'lawn_inspection',
        name: 'Waves Assessment',
        category: 'lawn',
      });
    }
    const existingPaid = await mockTransaction('services').where({ service_key: 'pest_general_quarterly' }).first('id');
    if (existingPaid) {
      paidServiceId = existingPaid.id;
    } else {
      paidServiceId = randomUUID();
      await mockTransaction('services').insert({
        id: paidServiceId,
        service_key: 'pest_general_quarterly',
        name: 'Quarterly Pest Control Service',
        category: 'pest',
      });
    }
  });

  afterEach(async () => {
    await mockTransaction?.rollback();
    mockTransaction = null;
  });

  afterAll(async () => {
    await db?.destroy();
    await require('../models/db').destroy?.();
  });

  async function seedCustomer(overrides = {}) {
    const id = randomUUID();
    const tag = id.slice(0, 8);
    await mockTransaction('customers').insert({
      id,
      first_name: 'Synthetic',
      last_name: `Assess${tag}`,
      phone: testPhone(),
      email: `qa-${tag}@example.test`,
      pipeline_stage: 'lead',
      ...overrides,
    });
    return id;
  }

  async function seedEstimate(customerId, overrides = {}) {
    const id = randomUUID();
    const createdAt = overrides.created_at || new Date('2026-11-29T15:00:00Z');
    await mockTransaction('estimates').insert({
      id,
      customer_id: customerId,
      customer_name: 'Synthetic Prospect',
      status: 'viewed',
      token: randomUUID().replace(/-/g, ''),
      created_at: createdAt,
      sent_at: createdAt,
      viewed_at: createdAt,
      estimate_data: JSON.stringify({ deliveryState: { firstDeliveredAt: createdAt.toISOString() } }),
      ...overrides,
    });
    return id;
  }

  async function seedAssessmentVisit(customerId, at, { completed = true } = {}) {
    const visitId = randomUUID();
    await mockTransaction('scheduled_services').insert({
      id: visitId,
      customer_id: customerId,
      service_id: assessmentServiceId,
      service_type: 'Waves Assessment',
      status: completed ? 'completed' : 'pending',
      scheduled_date: dateOnly(at),
      created_at: new Date(at.getTime() - DAY),
      completed_at: completed ? at : null,
    });
    if (completed) {
      await mockTransaction('service_records').insert({
        id: randomUUID(),
        customer_id: customerId,
        scheduled_service_id: visitId,
        service_type: 'Waves Assessment',
        service_date: dateOnly(at),
        status: 'completed',
      });
    }
    return visitId;
  }

  test('assessment -> quote -> paid job marks open quote won (archived + converted_other_path)', async () => {
    const custId = await seedCustomer({ pipeline_stage: 'won', member_since: '2026-12-14' });
    // Free assessment BEFORE quote (booked + completed + service_record)
    await seedAssessmentVisit(custId, new Date('2026-11-28T16:00:00Z'), { completed: true });
    const estId = await seedEstimate(custId, { created_at: new Date('2026-11-29T15:00:00Z') });
    // Paid job AFTER quote
    await mockTransaction('scheduled_services').insert({
      id: randomUUID(),
      customer_id: custId,
      service_id: paidServiceId,
      service_type: 'Quarterly Pest Control Service',
      status: 'completed',
      scheduled_date: '2026-12-18',
      created_at: new Date('2026-12-14T15:00:00Z'),
      completed_at: new Date('2026-12-19T15:00:00Z'),
    });

    const matches = await guard.convertedOpenEstimatesQuery().where('estimates.id', estId).select('estimates.id');
    expect(matches.map((r) => r.id)).toEqual([estId]);

    const res = await guard.archiveConvertedOpenEstimates();
    expect(res.rows.map((r) => r.id)).toContain(estId);
    const updated = await mockTransaction('estimates').where({ id: estId }).first('archived_at', 'disposition');
    expect(updated.archived_at).not.toBeNull();
    expect(updated.disposition).toBe('converted_other_path');
  });

  test('assessment -> expired quote -> paid job reclaims expired quote as won', async () => {
    const custId = await seedCustomer({ pipeline_stage: 'won', member_since: '2026-12-14' });
    await seedAssessmentVisit(custId, new Date('2026-11-28T16:00:00Z'), { completed: true });
    const estId = await seedEstimate(custId, {
      status: 'expired',
      disposition: 'expired_viewed',
      disposition_source: 'system',
      created_at: new Date('2026-11-29T15:00:00Z'),
    });
    await mockTransaction('scheduled_services').insert({
      id: randomUUID(),
      customer_id: custId,
      service_id: paidServiceId,
      service_type: 'Quarterly Pest Control Service',
      status: 'completed',
      scheduled_date: '2026-12-18',
      created_at: new Date('2026-12-14T15:00:00Z'),
      completed_at: new Date('2026-12-19T15:00:00Z'),
    });

    const reclaimed = await guard.reclaimExpiredConvertedEstimates();
    expect(reclaimed.rows.map((r) => r.id)).toContain(estId);
    const updated = await mockTransaction('estimates').where({ id: estId }).first('disposition');
    expect(updated.disposition).toBe('converted_other_path');
  });

  test('assessment alone (before or after quote) NEVER marks a quote won', async () => {
    const custId = await seedCustomer({ pipeline_stage: 'lead' });
    await seedAssessmentVisit(custId, new Date('2026-11-28T16:00:00Z'), { completed: true });
    const estId = await seedEstimate(custId, { created_at: new Date('2026-11-29T15:00:00Z') });
    await seedAssessmentVisit(custId, new Date('2026-12-03T16:00:00Z'), { completed: true });

    const matches = await guard.convertedOpenEstimatesQuery().where('estimates.id', estId).select('estimates.id');
    expect(matches).toEqual([]);
  });

  test('existing plan customer + add-on quote stays untouched', async () => {
    const custId = await seedCustomer({ pipeline_stage: 'active_customer', member_since: '2026-05-01' });
    await mockTransaction('scheduled_services').insert({
      id: randomUUID(),
      customer_id: custId,
      service_id: paidServiceId,
      service_type: 'Quarterly Pest Control Service',
      status: 'completed',
      scheduled_date: '2026-08-13',
      created_at: new Date('2026-05-13T15:00:00Z'),
      completed_at: new Date('2026-08-13T15:00:00Z'),
    });
    const estId = await seedEstimate(custId, { created_at: new Date('2026-11-29T15:00:00Z') });
    await mockTransaction('scheduled_services').insert({
      id: randomUUID(),
      customer_id: custId,
      service_id: paidServiceId,
      service_type: 'Quarterly Pest Control Service',
      status: 'completed',
      scheduled_date: '2026-12-10',
      created_at: new Date('2026-12-02T15:00:00Z'),
      completed_at: new Date('2026-12-10T15:00:00Z'),
    });

    const matches = await guard.convertedOpenEstimatesQuery().where('estimates.id', estId).select('estimates.id');
    expect(matches).toEqual([]);
  });

  test('excludePendingFirstBookings ignores pending assessments but still holds for a pending paid job after an assessment', async () => {
    // Customer A: only a pending free assessment after quote -> NOT held out of expiration
    const custA = await seedCustomer({ pipeline_stage: 'lead' });
    const estA = await seedEstimate(custA, { created_at: new Date('2026-11-29T15:00:00Z') });
    await seedAssessmentVisit(custA, new Date('2026-12-02T16:00:00Z'), { completed: false });

    const eligibleA = await mockTransaction('estimates')
      .where('estimates.id', estA)
      .modify(guard.excludePendingFirstBookings)
      .select('estimates.id');
    expect(eligibleA.map((r) => r.id)).toEqual([estA]);

    // Customer B: completed assessment before quote + pending paid job after quote -> HELD out of expiration
    const custB = await seedCustomer({ pipeline_stage: 'lead' });
    await seedAssessmentVisit(custB, new Date('2026-11-28T16:00:00Z'), { completed: true });
    const estB = await seedEstimate(custB, { created_at: new Date('2026-11-29T15:00:00Z') });
    await mockTransaction('scheduled_services').insert({
      id: randomUUID(),
      customer_id: custB,
      service_id: paidServiceId,
      service_type: 'Quarterly Pest Control Service',
      status: 'pending',
      scheduled_date: '2026-12-20',
      created_at: new Date('2026-12-05T15:00:00Z'),
    });

    const eligibleB = await mockTransaction('estimates')
      .where('estimates.id', estB)
      .modify(guard.excludePendingFirstBookings)
      .select('estimates.id');
    expect(eligibleB).toEqual([]);
  });
});
