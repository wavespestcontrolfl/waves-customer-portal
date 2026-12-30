/**
 * Promise dates and endings against live Postgres: the SQL deadline matches the one the code computes for every
 * kind, a dismissal keeps its reason, and a move sets a deadline with its record in the same write. Synthetic data.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('node:crypto');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
const HOUR = 60 * 60 * 1000;
const hours = (due, from) => (due ? Math.round((new Date(due) - from) / HOUR) : null);

maybeDescribe('promise dates and endings (live Postgres)', () => {
  let db;
  let cc;
  let withMoveRecord;
  let call;
  const promises = [];

  beforeAll(async () => {
    db = require('../models/db');
    cc = require('../services/call-commitments');
    ({ withMoveRecord } = require('../services/promise-endings'));
    [call] = await db('call_log').insert({ twilio_call_sid: `CA${randomUUID().replaceAll('-', '').slice(0, 30)}`, direction: 'inbound',
      from_phone: '+15555550142', to_phone: '+15555550100', status: 'completed', duration_seconds: 60, created_at: new Date(Date.now() - 2 * HOUR) }).returning(['id', 'created_at']);
  });
  afterAll(async () => {
    await db('audit_log').whereIn('resource_id', promises).del();
    await db('call_commitments').where({ call_log_id: call.id }).del();
    await db('call_log').where({ id: call.id }).del();
    await db.destroy();
  });

  async function promise(kind, over = {}) {
    const [row] = await db('call_commitments').insert({ call_log_id: call.id, commitment_key: `waves:${kind}:${randomUUID()}`, party: 'waves', kind,
      description: 'Fixture promise', source: 'ai', evidence: '[]', status: 'open', last_seen_generation: 1, ...over }).returning('*');
    promises.push(row.id);
    return row;
  }

  test('every kind has the same due date in SQL as in code, and only the reschedule link has none', async () => {
    const ids = {};
    for (const kind of new Set([...cc.WAVES_KINDS, 'other'])) ids[(await promise(kind)).id] = kind;
    const rows = await db('call_commitments as cc').join('call_log as cl', 'cl.id', 'cc.call_log_id').whereIn('cc.id', Object.keys(ids))
      .select('cc.*', 'cl.created_at as call_started_at', db.raw(`(${cc.effectiveDueSql('cc', 'cl')}) as sql_due`));
    const dates = Object.fromEntries(rows.map((r) => [r.kind, hours(r.sql_due, call.created_at)]));
    expect(dates).toMatchObject({ send_estimate: 24, send_report: 24, send_paperwork: 24, technician_follow_up: 24, schedule_visit: 72, other: 72, send_reschedule_link: null });
    for (const r of rows) expect(r.sql_due?.getTime() ?? null).toBe(cc.implicitDueAt(r)?.getTime() ?? null);
    const listed = (await cc.listOpenCommitments(db, { phone: '+15555550142', limit: 50 })).find((r) => r.kind === 'other');
    expect(hours(listed.effective_due_at, call.created_at)).toBe(72);
  });

  test('a dismissal keeps its reason beside the proof it carried; done keeps how; a reopen clears both', async () => {
    const hint = { kind: 'sms_sent', strength: 'association' };
    const row = await promise('other', { fulfillment: JSON.stringify(hint) });
    const dismissed = await cc.applyHumanUpdate(db, row.id, { action: 'dismiss', ending: 'settled' });
    expect([dismissed.status, dismissed.fulfillment]).toEqual(['dismissed', { kind: 'not_needed', basis: 'dismissed_by_office', reason: 'settled', prior: hint }]);
    expect((await cc.applyHumanUpdate(db, row.id, { action: 'reopen' })).fulfillment).toBeNull();
    expect((await cc.applyHumanUpdate(db, row.id, { action: 'fulfill', ending: 'visit' })).fulfillment).toMatchObject({ basis: 'marked_done_by_office', how: 'visit' });
  });

  test('a move sets the new deadline and its record together: when the record fails, the date does not change', async () => {
    const row = await promise('schedule_visit');
    const due = new Date(Date.now() + 48 * HOUR).toISOString();
    const move = (actorId) => withMoveRecord(db, { moved: true, due_at: due }, { id: row.id, actorId },
      (trx) => cc.applyHumanUpdate(trx, row.id, { action: 'edit', due_at: due, dueType: 'deadline', expectedAt: row.updated_at }));
    await expect(move('not-a-uuid')).rejects.toThrow();
    expect((await db('call_commitments').where({ id: row.id }).first()).due_at).toBeNull();
    const moved = await move(null);
    expect([new Date(moved.due_at).toISOString(), moved.due_type, moved.status]).toEqual([due, 'deadline', 'open']);
    expect((await db('audit_log').where({ resource_id: row.id, action: 'promise_moved' }).first('metadata')).metadata).toMatchObject({ due_at: due, customer_told: true });
  });
});
