// The call move agent's look-up (services/call-move-context.js) and its saved row (services/call-move-agent.js) against
// real PostgreSQL, one rolled-back transaction per test. The replay's worth rests on putting an old calendar back from
// reschedule_log and job_status_history, which a mocked knex cannot show. The readers are fakes: no network, no spend.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { loadCallMoveContext } = require('../services/call-move-context');
const { runCallMoveAgent } = require('../services/call-move-agent');

const CALL_AT = new Date('2026-06-01T15:00:00Z');
const later = (hours) => new Date(CALL_AT.getTime() + hours * 3600000);
const TRANSCRIPT = 'Agent: I can do Thursday at two if that is better for you. Caller: Thursday at two works for me.';

postgres('call move look-up', () => {
  let knex; let trx; let customer; let call; let visit;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => knex.destroy());
  beforeEach(async () => {
    trx = await knex.transaction();
    [customer] = await trx('customers').insert({ id: randomUUID(), first_name: 'Test', last_name: 'Person', phone: '+15005550101',
      address_line1: '1 Test St', city: 'Testville', zip: '00000', crm_notes: 'Moved to Thursday after the call' }).returning('*');
    [call] = await trx('call_log').insert({ customer_id: customer.id, direction: 'inbound', from_phone: '+15005550101', to_phone: '+15005550102',
      twilio_call_sid: `CA${randomUUID().slice(0, 8)}`, transcription: TRANSCRIPT, created_at: CALL_AT }).returning('*');
    // On the books today: Thursday at two, finished. At the call: Tuesday at ten, confirmed.
    visit = await addVisit({ scheduled_date: '2026-06-04', window_start: '14:00', window_end: '15:00', status: 'completed' });
    await trx('reschedule_log').insert({ scheduled_service_id: visit.id, customer_id: customer.id, original_date: '2026-06-02', new_date: '2026-06-04',
      original_window: '10:00:00-11:00:00', new_window: '14:00-15:00', reason_code: 'customer_request', initiated_by: 'admin', created_at: later(1) });
    await trx('job_status_history').where({ job_id: visit.id }).del();
    await trx('job_status_history').insert({ job_id: visit.id, from_status: 'confirmed', to_status: 'completed', transitioned_at: later(80) });
  });
  afterEach(() => trx.rollback());

  async function addVisit(fields) {
    const [row] = await trx('scheduled_services').insert({ customer_id: customer.id, service_type: 'Pest Control', created_at: later(-500), ...fields }).returning('*');
    return row;
  }
  const load = (asOf) => loadCallMoveContext(trx, { call, callAt: CALL_AT, asOf });

  test('an old call sees the calendar as it stood, not as it ended up', async () => {
    await addVisit({ scheduled_date: '2026-06-20', status: 'confirmed', created_at: later(5) });
    const { visits } = await load(CALL_AT);
    expect(visits).toHaveLength(1);
    expect(visits[0]).toMatchObject({ id: visit.id, window_start: '10:00:00', status: 'confirmed' });
    expect(require('../utils/date-only').dateOnlyString(visits[0].scheduled_date)).toBe('2026-06-02');
  });

  test('an old call is not shown undated notes or anything said after it', async () => {
    const text = { customer_id: customer.id, direction: 'inbound', from_phone: '+15005550101', to_phone: '+15005550102' };
    await trx('sms_log').insert([{ ...text, message_body: 'see you soon', created_at: later(-24) }, { ...text, message_body: 'thanks for moving me', created_at: later(2) }]);
    const context = await load(CALL_AT);
    expect(context.notes).toEqual([]);
    expect(context.messages).toEqual(['2026-05-31 customer: see you soon']);
  });

  test('a visit cancelled after the call, with no history row, was still open', async () => {
    const closed = await addVisit({ scheduled_date: '2026-06-12', status: 'cancelled', cancelled_at: later(3) });
    const gone = await addVisit({ scheduled_date: '2026-06-13', status: 'cancelled', cancelled_at: later(-3) });
    await trx('job_status_history').whereIn('job_id', [closed.id, gone.id]).del();
    const { visits } = await load(CALL_AT);
    expect(visits.map((row) => [row.id, row.status])).toEqual([[visit.id, 'confirmed'], [closed.id, 'confirmed']]);
  });

  test('two spellings of one address are one home', async () => {
    await addVisit({ scheduled_date: '2026-06-10', status: 'confirmed', service_address_line1: '1 Test Street', service_address_city: 'Testville', service_address_zip: '00000' });
    const { visits } = await load(CALL_AT);
    expect(new Set(visits.map((row) => row.address)).size).toBe(1);
  });

  test('a replay saves one row per call and leaves the visit alone', async () => {
    const answer = { verdict: 'move', visit_id: visit.id, new_date: '2026-06-04', time: 'exact', new_start: '14:00', staff_quote: 'I can do Thursday at two',
      caller_quote: 'Thursday at two works for me', day_quote: 'Thursday at two', reason: 'agreed' };
    const send = jest.fn().mockResolvedValue({ ok: true, json: answer, usage: { input_tokens: 10, output_tokens: 5 } });
    const before = await trx('scheduled_services').where({ id: visit.id }).first();
    for (let pass = 0; pass < 2; pass += 1) await runCallMoveAgent({ conn: trx, call, mode: 'replay', send });
    const rows = await trx('call_move_reads').where({ call_log_id: call.id });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'move', decision: { visitId: visit.id, newDate: '2026-06-04', newStart: '14:00' }, first_read: { provider: 'anthropic' }, second_read: { provider: 'openai' } });
    expect(await trx('scheduled_services').where({ id: visit.id }).first()).toEqual(before);
  });

  test('a phone number in a quote is masked before it is kept', async () => {
    const answer = { verdict: 'none', visit_id: null, new_date: null, time: null, new_start: null, staff_quote: null, caller_quote: 'call me at 941-555-0123', day_quote: null, reason: 'no change' };
    await runCallMoveAgent({ conn: trx, call, mode: 'replay', send: async () => ({ ok: true, json: answer }) });
    const row = await trx('call_move_reads').where({ call_log_id: call.id }).first();
    expect(JSON.stringify(row.first_read)).not.toContain('555-0123');
  });

  test('live, "the afternoon": the route picks the start and the visit keeps its technician', async () => {
    const [tech] = await trx('technicians').insert({ name: 'Test Tech' }).returning('*');
    const open = await addVisit({ scheduled_date: '2026-06-09', window_start: '10:00', window_end: '11:00', status: 'confirmed', technician_id: tech.id });
    const answer = { verdict: 'move', visit_id: open.id, new_date: '2026-06-11', time: 'afternoon', new_start: null, staff_quote: 'I can do Thursday at two',
      caller_quote: 'Thursday at two works for me', day_quote: 'Thursday at two', reason: 'agreed' };
    const pick = jest.spyOn(require('../services/call-flex-time-booking'), 'selectAutoDispatchSlotForFlexCall');
    const run = () => runCallMoveAgent({ conn: trx, call, mode: 'live', now: later(1), send: async () => ({ ok: true, json: answer }) });
    pick.mockResolvedValueOnce({ slot: { windowStart: '12:00' } });
    expect(await run()).toMatchObject({ action: 'move', newStart: '12:00' });
    const asked = pick.mock.calls[0][0];
    expect(asked).toMatchObject({ dateFrom: '2026-06-11', dateTo: '2026-06-11', preferredTimeOfDay: 'afternoon' });
    expect(await asked.lineTechnicianFn()).toEqual({ mapped: true, technicianId: tech.id });
    pick.mockResolvedValueOnce({ slot: null, reason: 'no_eligible_slot' });
    expect(await run()).toMatchObject({ action: 'person', reason: 'no_open_time_no_eligible_slot' });
  });

  test('a call with no open visit is not read', async () => {
    const send = jest.fn();
    expect(await runCallMoveAgent({ conn: trx, call, mode: 'shadow', now: later(200), send })).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
});
