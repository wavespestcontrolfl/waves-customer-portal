const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('messaging_audit_log entry_point varchar(80) migration (Postgres)', () => {
  const db = require('../models/db');
  const { persistAudit, ENTRY_POINT_MAX_LEN } = require('../services/messaging/audit');
  const migration = require('../models/migrations/20261215140000_widen_messaging_audit_entry_point');
  const createdIds = [];

  beforeAll(async () => {
    await migration.up(db);
  });

  afterAll(async () => {
    if (createdIds.length) {
      await db('messaging_audit_log').whereIn('id', createdIds).del().catch(() => {});
    }
    await db.destroy();
  });

  test('widens entry_point to varchar(80) and persists 42-char and >80-char entry points without 22001 failure', async () => {
    const col = await db('information_schema.columns')
      .where({ table_name: 'messaging_audit_log', column_name: 'entry_point' })
      .first('character_maximum_length');
    expect(Number(col?.character_maximum_length)).toBeGreaterThanOrEqual(ENTRY_POINT_MAX_LEN);

    const known42 = 'call_booking_contact_confirmation_deferred';
    const r1 = await persistAudit({
      input: {
        to: '+19415550198',
        body: 'Postgres audit width verification',
        audience: 'customer',
        purpose: 'appointment_reminder_24h',
        channel: 'sms',
        entryPoint: known42,
      },
      validatorsPassed: [],
      validatorsFailed: [],
      blockedBy: null,
      providerOutcome: null,
    });
    expect(r1.id).toBeTruthy();
    createdIds.push(r1.id);

    const overMax = `${'deferred_entry_point_'.repeat(5)}tail`;
    const r2 = await persistAudit({
      input: {
        to: '+19415550198',
        body: 'Postgres audit clamp verification',
        audience: 'customer',
        purpose: 'appointment_reminder_24h',
        channel: 'sms',
        entryPoint: overMax,
      },
      validatorsPassed: [],
      validatorsFailed: [],
      blockedBy: null,
      providerOutcome: null,
    });
    expect(r2.id).toBeTruthy();
    createdIds.push(r2.id);

    const rows = await db('messaging_audit_log')
      .whereIn('id', [r1.id, r2.id])
      .select('id', 'entry_point');
    const byId = new Map(rows.map((r) => [r.id, r.entry_point]));
    expect(byId.get(r1.id)).toBe(known42);
    expect(byId.get(r2.id)).toBe(overMax.slice(0, ENTRY_POINT_MAX_LEN));
  });
});
