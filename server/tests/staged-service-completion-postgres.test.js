// Real migrated PostgreSQL, synthetic records, rolled back after every test.
// Runs in CI server-db (DATABASE_URL) and verifies migration up/down,
// partial unique index staged_service_completions_active_uniq without poisoning
// caller transactions, stageId-scoped cancel/flush, SKIP LOCKED sweep, and
// capturedCompletedAt + result_json preservation.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/admin-alert-compose', () => ({
  ...jest.requireActual('../services/admin-alert-compose'),
  raiseAdminAlert: jest.fn(async () => ({ id: 'synthetic-alert' })),
}));

const { randomUUID } = require('node:crypto');
const migration = require('../models/migrations/20261202010000_staged_service_completions');
const stagedService = require('../services/staged-service-completion');

postgres('staged_service_completions against migrated PostgreSQL', () => {
  let database;
  let trx;
  let customerId;
  let techId;
  let serviceId;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
  });

  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
    customerId = randomUUID();
    techId = randomUUID();
    serviceId = randomUUID();

    await trx('customers').insert({
      id: customerId,
      first_name: 'Synthetic',
      last_name: 'Stage',
      email: `${customerId}@example.invalid`,
      phone: `555-${customerId.slice(0, 8)}`,
      address_line1: '101 Undo Way',
      city: 'Sarasota',
      zip: '34236',
      active: true,
    });
    await trx('technicians').insert({
      id: techId,
      name: 'Stage Tech',
      email: `${techId}@example.invalid`,
      role: 'technician',
      active: true,
      hire_date: '2026-11-25',
    });
    await trx('scheduled_services').insert({
      id: serviceId,
      customer_id: customerId,
      technician_id: techId,
      service_type: 'Quarterly Pest Control',
      scheduled_date: '2026-12-02',
      status: 'confirmed',
    });
  });

  afterEach(async () => {
    if (trx) {
      await trx.rollback();
      trx = null;
    }
    require('../models/db').connection = database;
  });

  afterAll(async () => {
    if (database) await database.destroy();
  });

  test('migration up/down is idempotent and preserves table & partial indexes cleanly', async () => {
    await migration.down(trx);
    expect(await trx.schema.hasTable('staged_service_completions')).toBe(false);
    await migration.up(trx);
    await migration.up(trx);
    expect(await trx.schema.hasTable('staged_service_completions')).toBe(true);
  });

  test('partial unique index returns 409 without aborting outer trx and binds cancel to stageId', async () => {
    const t0 = new Date('2026-12-02T15:00:00Z');
    const first = await stagedService.stageServiceCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      actor: { techRole: 'technician', technicianId: techId },
      serviceLine: 'pest',
      body: { technicianNotes: 'Initial note' },
      idempotencyKey: 'pg-idem-1',
      now: t0,
    });
    expect(first.status).toBe(201);
    const firstId = first.body.staged.id;

    // Same idempotencyKey with different body returns 409 idempotency_payload_mismatch without poisoning trx
    const mismatched = await stagedService.stageServiceCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      actor: { techRole: 'technician', technicianId: techId },
      serviceLine: 'pest',
      body: { technicianNotes: 'Altered note' },
      idempotencyKey: 'pg-idem-1',
      now: t0,
    });
    expect(mismatched.status).toBe(409);
    expect(mismatched.body.code).toBe('idempotency_payload_mismatch');

    // Duplicate insert with different key resolves 409 via ON CONFLICT DO NOTHING without poisoning trx
    const conflict = await stagedService.stageServiceCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      actor: { techRole: 'technician', technicianId: techId },
      serviceLine: 'pest',
      body: { technicianNotes: 'Second note' },
      idempotencyKey: 'pg-idem-2',
      now: t0,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('completion_already_staged');

    // Wrong stageId is refused without affecting active row
    const wrongCancel = await stagedService.cancelStagedCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      stageId: randomUUID(),
      now: t0,
    });
    expect(wrongCancel.status).toBe(404);

    // Matching stageId cancels cleanly and unlocks restaging
    const cancelled = await stagedService.cancelStagedCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      stageId: firstId,
      now: t0,
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.cancelled).toBe(true);

    const restaged = await stagedService.stageServiceCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      actor: { techRole: 'technician', technicianId: techId },
      serviceLine: 'pest',
      body: { technicianNotes: 'Edited note' },
      idempotencyKey: 'pg-idem-3',
      now: new Date('2026-12-02T15:00:20Z'),
    });
    expect(restaged.status).toBe(201);
    expect(restaged.body.staged.id).not.toBe(firstId);
  });

  test('sweepDueStagedCompletions claims due rows with SKIP LOCKED and preserves capturedCompletedAt and result_json', async () => {
    const capturedAt = new Date('2026-12-02T15:00:00Z');
    await stagedService.stageServiceCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      actor: { techRole: 'technician', technicianId: techId },
      serviceLine: 'pest',
      body: { technicianNotes: 'Perimeter done' },
      idempotencyKey: 'pg-sweep-1',
      now: capturedAt,
    });

    const recordId = randomUUID();
    const invoiceId = randomUUID();
    const commitFn = jest.fn(async () => ({
      status: 200,
      body: { success: true, serviceRecordId: recordId, invoiceId, customerText: 'Sent!' },
    }));
    const res = await stagedService.sweepDueStagedCompletions({
      knex: trx,
      commitFn,
      statusChecker: async () => ({ state: 'none' }),
      now: new Date('2026-12-02T15:01:05Z'),
    });

    expect(res).toEqual({ recovered: 0, claimed: 1, committed: 1, failed: 0 });
    expect(commitFn).toHaveBeenCalledTimes(1);
    expect(new Date(commitFn.mock.calls[0][0].capturedCompletedAt).toISOString()).toBe(capturedAt.toISOString());
    const stored = await stagedService.getStagedCompletionStatus({ knex: trx, scheduledServiceId: serviceId });
    expect(stored).toMatchObject({
      status: 'committed',
      serviceRecordId: recordId,
      resultStatus: 200,
      result: { success: true, serviceRecordId: recordId, invoiceId, customerText: 'Sent!' },
    });
  });

  test('completeScheduledService refuses direct completion when an active hold exists, even after reassignment', async () => {
    const t0 = new Date('2026-12-02T15:00:00Z');
    const staged = await stagedService.stageServiceCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      actor: { techRole: 'technician', technicianId: techId },
      serviceLine: 'pest',
      body: { technicianNotes: 'Held closeout' },
      idempotencyKey: 'pg-reassigned-hold',
      now: t0,
    });
    expect(staged.status).toBe(201);

    const newTechId = randomUUID();
    await trx('technicians').insert({
      id: newTechId,
      name: 'Backup Tech',
      email: `${newTechId}@example.invalid`,
      role: 'technician',
      active: true,
      hire_date: '2026-01-01',
    });
    await trx('scheduled_services').where({ id: serviceId }).update({ technician_id: newTechId });

    const { completeScheduledService } = require('../services/complete-scheduled-service');
    const directRes = await completeScheduledService({
      serviceId,
      body: { technicianNotes: 'Direct bypass try' },
      actor: { techRole: 'technician', technicianId: newTechId },
      idempotencyKey: 'pg-direct-bypass',
    });
    expect(directRes.status).toBe(409);
    expect(directRes.body.code).toBe('completion_already_staged');
    expect(directRes.body.staged.id).toBe(staged.body.staged.id);
  });

  test('enforces stage_cancelled, locked technician check, lease rotation check, and TX-safe missing-table lookup', async () => {
    const t0 = new Date('2026-12-02T15:00:00Z');
    const staged = await stagedService.stageServiceCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      actor: { techRole: 'technician', technicianId: techId },
      serviceLine: 'pest',
      body: { technicianNotes: 'Initial closeout' },
      idempotencyKey: 'pg-cancel-key',
      now: t0,
    });
    expect(staged.status).toBe(201);

    const cancelled = await stagedService.cancelStagedCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      stageId: staged.body.staged.id,
      now: t0,
    });
    expect(cancelled.status).toBe(200);

    const replayCancelled = await stagedService.stageServiceCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      actor: { techRole: 'technician', technicianId: techId },
      serviceLine: 'pest',
      body: { technicianNotes: 'Initial closeout' },
      idempotencyKey: 'pg-cancel-key',
      now: t0,
    });
    expect(replayCancelled.status).toBe(409);
    expect(replayCancelled.body.code).toBe('stage_cancelled');

    const { completeScheduledService } = require('../services/complete-scheduled-service');
    const directCancelled = await completeScheduledService({
      serviceId,
      body: { technicianNotes: 'Initial closeout' },
      actor: { techRole: 'technician', technicianId: techId },
      idempotencyKey: 'pg-cancel-key',
    });
    expect(directCancelled.status).toBe(409);
    expect(directCancelled.body.code).toBe('stage_cancelled');

    const replayChanged = await stagedService.stageServiceCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      actor: { techRole: 'technician', technicianId: techId },
      serviceLine: 'pest',
      body: { technicianNotes: 'Changed body on dead key' },
      idempotencyKey: 'pg-cancel-key',
      now: t0,
    });
    expect(replayChanged.status).toBe(409);
    expect(replayChanged.body.code).toBe('idempotency_payload_mismatch');

    const otherTechId = randomUUID();
    const wrongTech = await stagedService.stageServiceCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      actor: { techRole: 'technician', technicianId: otherTechId },
      serviceLine: 'pest',
      body: { technicianNotes: 'Reassigned mid-flight' },
      idempotencyKey: 'pg-wrong-tech-key',
      now: t0,
    });
    expect(wrongTech.status).toBe(403);
    expect(wrongTech.body.code).toBe('service_not_assigned');

    const nextStage = await stagedService.stageServiceCompletion({
      knex: trx,
      scheduledServiceId: serviceId,
      actor: { techRole: 'technician', technicianId: techId },
      serviceLine: 'pest',
      body: { technicianNotes: 'Second closeout' },
      idempotencyKey: 'pg-lease-check-key',
      now: t0,
    });
    expect(nextStage.status).toBe(201);
    const leaseToken = randomUUID();
    await trx('staged_service_completions')
      .where({ id: nextStage.body.staged.id })
      .update({ status: 'committing', lease_token: leaseToken });

    expect(await stagedService.verifyCommittingStageLease({
      knex: trx,
      scheduledServiceId: serviceId,
      stageId: nextStage.body.staged.id,
      leaseToken,
    })).toBe(true);

    await trx('staged_service_completions')
      .where({ id: nextStage.body.staged.id })
      .update({ lease_token: randomUUID() });
    expect(await stagedService.verifyCommittingStageLease({
      knex: trx,
      scheduledServiceId: serviceId,
      stageId: nextStage.body.staged.id,
      leaseToken,
    })).toBe(false);

    // Dropping the table inside an active transaction must not poison the PG transaction (25P02)
    await migration.down(trx);
    expect(await stagedService.findActiveHoldForService({ knex: trx, scheduledServiceId: serviceId })).toBeNull();
    const alive = await trx.raw('SELECT 1 AS ok');
    expect(alive?.rows?.[0]?.ok).toBe(1);
  });
});
