// Runs with the existing CI PostgreSQL pass; never a production connection.
// Tech Rewards Plan D5-3: the visits a protocol check looks at, and the owner's old hand marks (tech-protocol-audit.js), against real
// Postgres with the real tech_protocol_audits migration. The tables the reads join are minimal copies
// in a private schema, so CI's migrated tables stay untouched. Synthetic names and ids only.
const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('crypto');

const mockSchema = `tech_protocol_audit_${randomUUID().replaceAll('-', '')}`;
jest.mock('../models/db', () => {
  const knex = require('knex');
  return knex({
    client: 'pg',
    connection: process.env.DATABASE_URL,
    searchPath: [mockSchema],
    pool: { min: 0, max: 4 },
  });
});
jest.mock('../services/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

// the first read loads the report module that holds the protocol-version reader: slow once
jest.setTimeout(60000);

const MONTH_START = '2026-04-01';
const APRIL = { from: '2026-04-01', to: '2026-04-30' };

(SKIP ? describe.skip : describe)('tech protocol audit (live Postgres)', () => {
  let db;
  let audit;
  let scores;
  let tech;
  let other;
  let customerId;

  // One completed visit (scheduled service + its completed record) for a technician.
  async function visit(technicianId, fields = {}) {
    const { status = 'completed', service_date = '2026-04-10', withVisit = true, ...rest } = fields;
    const svc = withVisit ? (await db('scheduled_services').insert({ technician_id: technicianId }).returning('*'))[0] : null;
    const [record] = await db('service_records').insert({
      technician_id: technicianId, customer_id: customerId, scheduled_service_id: svc?.id || null, status, service_date,
      service_type: 'Lawn Care Treatment', service_line: 'lawn', ...rest,
    }).returning('*');
    return { svc, record };
  }
  // The mark the Audit tab stored for the visit's record as it is now.
  const evidenceOf = async (visitId) => {
    const [row] = (await audit.eligibleVisits(APRIL)).filter((v) => v.scheduled_service_id === visitId);
    return { row, evidence: (await audit._private.loadEvidence([row])).get(visitId) };
  };
  const save = async (visitId, result, fields = {}) => {
    const { row, evidence } = await evidenceOf(visitId);
    return db('tech_protocol_audits').insert({ technician_id: row.technician_id, scheduled_service_id: visitId, audit_month: row.month, result,
      reviewed_record_id: row.record_id, evidence_fingerprint: audit._private.evidenceFingerprintV2(evidence), ...fields });
  };
  const newerRecord = (visitId, fields = {}) => db('service_records').insert({ technician_id: tech, customer_id: customerId, scheduled_service_id: visitId, status: 'completed',
    service_date: '2026-04-11', service_type: 'Lawn Care Treatment', service_line: 'lawn', created_at: new Date(Date.now() + 60000), ...fields });
  const score = (technicianId = tech) => scores.readAudit(technicianId, APRIL);

  beforeAll(async () => {
    db = require('../models/db');
    await db.raw('CREATE SCHEMA ??', [mockSchema]);
    await db.schema.withSchema(mockSchema).createTable('technicians', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.string('name').notNullable();
    });
    await db.schema.withSchema(mockSchema).createTable('scheduled_services', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.uuid('technician_id');
      t.text('lawn_protocol_version');
      t.text('lawn_protocol_window_key');
      t.text('lawn_protocol_window_title');
    });
    await db.schema.withSchema(mockSchema).createTable('lawn_protocol_service_completions', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.uuid('service_record_id').notNullable().unique();
      t.text('protocol_version');
      t.text('window_key');
      t.text('window_title');
    });
    await db.schema.withSchema(mockSchema).createTable('customers', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.text('first_name');
      t.text('last_name');
    });
    await db.schema.withSchema(mockSchema).createTable('service_records', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.uuid('technician_id');
      t.uuid('customer_id');
      t.uuid('scheduled_service_id');
      t.text('status');
      t.text('service_type');
      t.text('service_line');
      t.text('protocol_name');
      t.integer('area_serviced_sqft');
      t.date('service_date').notNullable();
      t.boolean('is_callback');
      t.jsonb('structured_notes');
      t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
    });
    await db.schema.withSchema(mockSchema).createTable('service_products', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.uuid('service_record_id').notNullable();
      t.text('product_name');
      t.decimal('application_rate', 8, 3);
      t.text('rate_unit');
      t.decimal('total_amount', 8, 3);
      t.text('amount_unit');
      t.text('application_area');
      t.decimal('area_value', 10, 2);
      t.text('area_unit');
      t.specificType('targets', 'text[]').notNullable().defaultTo('{}');
      t.timestamp('applied_at', { useTz: true }).defaultTo(db.fn.now());
    });
    await db.schema.withSchema(mockSchema).createTable('service_photos', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.uuid('service_record_id').notNullable();
      t.text('photo_type').notNullable();
      t.text('s3_key');
      t.text('caption');
      t.integer('sort_order').defaultTo(0);
      t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
    });
    await db.schema.withSchema(mockSchema).createTable('audit_log', (t) => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.string('actor_type', 32).notNullable();
      t.uuid('actor_id');
      t.string('action', 96).notNullable();
      t.string('resource_type', 48);
      t.uuid('resource_id');
      t.jsonb('metadata').defaultTo('{}');
      t.string('ip_address', 64);
      t.text('user_agent');
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
    });
    await require('../models/migrations/20261120150000_tech_rewards_scores').up(db);
    await require('../models/migrations/20261120190000_tech_protocol_audit_evidence').up(db);
    audit = require('../services/tech-protocol-audit');
    scores = require('../services/tech-rewards-scores');
    [{ id: tech }, { id: other }] = await db('technicians').insert([{ name: 'Fixture One' }, { name: 'Fixture Two' }]).returning('id');
    [{ id: customerId }] = await db('customers').insert({ first_name: 'Sample', last_name: 'Customer' }).returning('id');
  });

  afterAll(async () => {
    if (!db) return;
    await db.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [mockSchema]);
    await db.destroy();
  });

  beforeEach(async () => {
    await db('audit_log').del();
    await db('tech_protocol_audits').del();
    await db('service_products').del();
    await db('service_photos').del();
    await db('lawn_protocol_service_completions').del();
    await db('service_records').del();
    await db('scheduled_services').del();
  });

  test('only completed, performed, non-callback lawn and tree & shrub visits of the month are eligible', async () => {
    const good = [
      await visit(tech),
      await visit(tech, { service_line: 'tree_shrub', service_type: 'Tree & Shrub Treatment' }),
      await visit(tech, { service_line: null, service_type: 'Tree & Shrub Treatment' }), // legacy record: the report classifier decides
      await visit(tech, { structured_notes: { visitOutcome: 'completed' } }),
    ];
    await visit(tech, { service_line: 'pest', service_type: 'Quarterly Pest Control' });
    await visit(tech, { structured_notes: { visitOutcome: 'inspection_only' } });
    await visit(tech, { structured_notes: { visitOutcome: 'customer_declined' } });
    await visit(tech, { is_callback: true });
    await visit(tech, { status: 'incomplete' });
    await visit(tech, { service_date: '2026-05-02' });
    await visit(tech, { withVisit: false });
    const eligible = await audit.eligibleVisits(APRIL);
    expect(eligible.map((r) => r.scheduled_service_id).sort()).toEqual(good.map((g) => g.svc.id).sort());
    expect(eligible.every((r) => r.month === MONTH_START)).toBe(true);
  });

  test('a visit with a callback sibling record is no regular visit', async () => {
    const { svc } = await visit(tech);
    await db('service_records').insert({ technician_id: tech, customer_id: customerId, scheduled_service_id: svc.id, status: 'completed',
      service_date: '2026-04-11', service_type: 'Lawn Care Treatment', service_line: 'lawn', is_callback: true });
    expect(await audit.eligibleVisits(APRIL)).toHaveLength(0);
  });

  test("a visit's newest record decides its month and technician", async () => {
    const { svc } = await visit(tech, { service_date: '2026-04-28', created_at: new Date('2026-04-28T15:00:00Z') });
    await newerRecord(svc.id, { technician_id: other, service_date: '2026-05-02', created_at: new Date('2026-05-02T15:00:00Z') });
    expect(await audit.eligibleVisits(APRIL)).toEqual([]);
    expect(await audit.eligibleVisits({ from: '2026-05-01', to: '2026-05-31' })).toEqual([expect.objectContaining({ scheduled_service_id: svc.id, technician_id: other })]);
  });

  test('a newest record with no technician makes the visit unauditable; an older assigned sibling does not win', async () => {
    const { svc } = await visit(tech);
    await newerRecord(svc.id, { technician_id: null });
    expect(await audit.eligibleVisits(APRIL)).toHaveLength(0);
  });

  test("a mark leaves the score when its visit moves to another technician, gets a new record, or its photos or service line change", async () => {
    const changes = [
      ({ record }) => db('service_records').where({ id: record.id }).update({ technician_id: other }),
      ({ svc }) => newerRecord(svc.id),
      ({ record }) => db('service_photos').insert({ service_record_id: record.id, photo_type: 'after', s3_key: 'k/late.jpg' }),
      ({ record }) => db('service_records').where({ id: record.id }).update({ service_line: 'tree_shrub' }),
      ({ record }) => db('lawn_protocol_service_completions').insert({ service_record_id: record.id, protocol_version: '2026.11' }),
    ];
    for (const change of changes) {
      const made = await visit(tech);
      await save(made.svc.id, 'match');
      expect(await score()).toBe(100);
      await change(made);
      expect(await score()).toBeNull();
      expect(await score(other)).toBeNull();
    }
  });

  test('at most five marks of a month count, always the same five', async () => {
    for (let i = 0; i < 7; i += 1) await save((await visit(tech)).svc.id, i % 2 ? 'match' : 'mismatch');
    const read = () => audit.countedMarks(tech, { fromMonth: MONTH_START, toMonth: MONTH_START });
    const first = await read();
    expect(first).toHaveLength(5);
    expect((await read()).map((m) => m.id)).toEqual(first.map((m) => m.id));
    expect(await score()).toBe(first.filter((m) => m.result === 'match').length * 20);
  });

  test('an older record never inherits the mark made on a newer one that stopped being completed', async () => {
    const { svc } = await visit(tech);
    await newerRecord(svc.id);
    await save(svc.id, 'match');
    expect(await score()).toBe(100);
    await db('service_records').where({ service_date: '2026-04-11' }).update({ status: 'incomplete' });
    expect(await score()).toBeNull();
  });

  test('the photo order the board showed is part of the evidence: a 13th photo moving into view ends the mark', async () => {
    const { svc, record } = await visit(tech);
    await db('service_photos').insert(Array.from({ length: 13 }, (_, i) => ({ service_record_id: record.id, photo_type: 'progress', s3_key: `k/${i}.jpg`, sort_order: i })));
    await save(svc.id, 'match');
    expect(await score()).toBe(100);
    await db('service_photos').where({ s3_key: 'k/12.jpg' }).update({ sort_order: -1 });
    expect(await score()).toBeNull();
  });

  test('a mark stored with the v1 digest (no prefix) counts on unchanged evidence only', async () => {
    const { svc, record } = await visit(tech);
    const v1 = audit._private.evidenceFingerprintV1((await evidenceOf(svc.id)).evidence);
    expect(v1).toMatch(/^[0-9a-f]{64}$/);
    await save(svc.id, 'match', { evidence_fingerprint: v1 });
    expect(await score()).toBe(100);
    await db('service_photos').insert({ service_record_id: record.id, photo_type: 'after', s3_key: 'k/changed.jpg' });
    expect(await score()).toBeNull();
  });

  test('a legacy row with no stored record or fingerprint counts, and drops when a newer record follows it', async () => {
    const { svc } = await visit(tech);
    await save(svc.id, 'match', { reviewed_record_id: null, evidence_fingerprint: null });
    expect(await score()).toBe(100);
    await newerRecord(svc.id);
    expect(await score()).toBeNull();
  });

  test('the evidence migration is additive: two nullable columns, repeatable, constraints untouched, down drops only them', async () => {
    const migration = require('../models/migrations/20261120190000_tech_protocol_audit_evidence');
    await migration.up(db);
    const columns = await db.raw("SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema = ? AND table_name = 'tech_protocol_audits' AND column_name IN ('reviewed_record_id', 'evidence_fingerprint') ORDER BY 1", [mockSchema]);
    expect(columns.rows).toEqual([{ column_name: 'evidence_fingerprint', is_nullable: 'YES' }, { column_name: 'reviewed_record_id', is_nullable: 'YES' }]);
    const svc = (await db('scheduled_services').insert({ technician_id: tech }).returning('*'))[0];
    await expect(db('tech_protocol_audits').insert({ technician_id: tech, scheduled_service_id: svc.id, audit_month: MONTH_START, result: 'maybe' })).rejects.toThrow(/result_check/);
    await migration.down(db);
    expect(await db.schema.hasColumn('tech_protocol_audits', 'reviewed_record_id')).toBe(false);
    expect(await db.schema.hasColumn('tech_protocol_audits', 'result')).toBe(true);
    await migration.up(db);
    expect(await db.schema.hasColumn('tech_protocol_audits', 'evidence_fingerprint')).toBe(true);
  });
});
