'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { readCallMove } = require('../services/call-move-agent');
const { readForMove, tellOffice } = require('../services/call-move-live');
const { runCallMoveReplay } = require('../services/call-move-replay');

const callAt = '2026-12-07T15:00:00Z';
const transcript = 'Agent: I can do Thursday at two. Caller: Thursday at two works for me.';
const context = {
  homes: ['1 Test St'], messages: [], notes: [], customerName: 'Test Person',
  visits: [
    { id: 'v1', scheduled_date: '2026-12-08', window_start: '10:00:00', status: 'confirmed', service_type: 'Pest Control', address: '1 Test St' },
    { id: 'v2', scheduled_date: '2026-12-20', window_start: '10:00:00', status: 'confirmed', service_type: 'Lawn Care', address: '1 Test St' },
  ],
};
const move = {
  verdict: 'move', visit_id: 'v1', new_date: '2026-12-10', time: 'exact', new_start: '14:00',
  staff_quote: 'I can do Thursday at two', caller_quote: 'Thursday at two works for me', day_quote: 'Thursday at two', reason: 'agreed',
};
const answers = (...list) => {
  const send = jest.fn();
  for (const answer of list) send.mockResolvedValueOnce(answer ? { ok: true, json: answer } : { ok: false, reason: 'timeout' });
  return send;
};
const read = (send) => readCallMove({ context, transcript, callAt, direction: 'inbound', now: new Date(callAt), send });

describe('two readers, one move', () => {
  test('both name the same move: it is a move', async () => {
    const send = answers(move, { ...move, reason: 'other words', staff_quote: 'do Thursday at two' });
    expect((await read(send)).decision).toMatchObject({ action: 'move', visitId: 'v1', newDate: '2026-12-10', newStart: '14:00' });
  });

  test('the two readers are from two companies, and the second is told nothing about the first', async () => {
    const send = answers(move, move);
    await read(send);
    const [[routeA, askA], [routeB, askB]] = send.mock.calls;
    expect(routeA.provider).toBe('anthropic');
    expect(routeB.provider).toBe('openai');
    expect({ system: askB.system, text: askB.text }).toEqual({ system: askA.system, text: askA.text });
  });

  test.each([
    ['another day', { ...move, new_date: '2026-12-11' }, 'readers_picked_different_moves'],
    ['another hour', { ...move, new_start: '15:00' }, 'readers_picked_different_moves'],
    ['another visit', { ...move, visit_id: 'v2' }, 'readers_picked_different_moves'],
    ['no exact time', { ...move, time: 'afternoon', new_start: null }, 'readers_picked_different_moves'],
    ['not sure', { ...move, verdict: 'person' }, 'second_reader_disagrees'],
    ['no change asked', { ...move, verdict: 'none' }, 'second_reader_disagrees'],
    ['words nobody said', { ...move, caller_quote: 'yes please move it' }, 'second_reader_disagrees'],
    ['no answer', null, 'second_reader_failed'],
  ])('second reader says %s: a person decides', async (_name, second, reason) => {
    expect((await read(answers(move, second))).decision).toEqual({ action: 'person', reason });
  });

  test('the second reader is asked only about a move', async () => {
    const send = answers({ ...move, verdict: 'none' });
    expect((await read(send)).decision).toEqual({ action: 'none' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('no answer from the first reader is a failure, never a move', async () => {
    expect((await read(answers(null))).decision.action).toBe('failed');
  });
});

// A query that answers `first()` per table and records nothing else.
const tables = (rows) => {
  const conn = (name) => {
    const query = new Proxy({}, { get: (_t, key) => {
      if (key === 'first') return async () => rows[name];
      if (key === 'then') return (resolve) => resolve([...(rows[name] || [])]);
      return () => query;
    } });
    return query;
  };
  return conn;
};

describe('off, shadow and live', () => {
  const conn = tables({ call_log: { id: 'c1' } });
  const decide = (decision) => jest.fn().mockResolvedValue(decision);
  afterEach(() => { delete process.env.GATE_CALL_MOVE_AGENT; });

  test.each([undefined, '', 'true', 'on'])('gate %p: the call is not read', async (value) => {
    if (value !== undefined) process.env.GATE_CALL_MOVE_AGENT = value;
    const run = decide({ action: 'move' });
    expect(await readForMove({ conn, callId: 'c1', run })).toEqual({});
    expect(run).not.toHaveBeenCalled();
  });

  test('shadow reads the call and hands the mover nothing', async () => {
    process.env.GATE_CALL_MOVE_AGENT = 'shadow';
    const run = decide({ action: 'move', visitId: 'v1' });
    expect(await readForMove({ conn, callId: 'c1', run })).toEqual({});
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ mode: 'shadow' }));
  });

  test.each([
    [{ action: 'move', visitId: 'v1' }, { agentMove: { action: 'move', visitId: 'v1' } }],
    [{ action: 'person', reason: 'x' }, { agentMove: { action: 'person', reason: 'x' } }],
    [{ action: 'none' }, {}],
    [{ action: 'failed' }, {}],
    [null, {}],
  ])('live: %j gives the mover %j', async (decision, expected) => {
    process.env.GATE_CALL_MOVE_AGENT = 'live';
    expect(await readForMove({ conn, callId: 'c1', run: decide(decision) })).toEqual(expected);
  });

  test('a call that already moved a visit is not read again', async () => {
    process.env.GATE_CALL_MOVE_AGENT = 'live';
    const run = decide({ action: 'none' });
    expect(await readForMove({ conn: tables({ call_log: { id: 'c1' }, activity_log: { id: 'a1' } }), callId: 'c1', run })).toEqual({});
    expect(run).not.toHaveBeenCalled();
  });

  test('an error leaves the fixed rules in charge', async () => {
    process.env.GATE_CALL_MOVE_AGENT = 'live';
    expect(await readForMove({ conn, callId: 'c1', run: jest.fn().mockRejectedValue(new Error('down')) })).toEqual({});
  });
});

describe('what the mover still checks when the agent decides', () => {
  const { agentMoveRules } = require('../services/call-reschedule-apply');
  const visit = { id: 'v1', customer_id: 'cust', scheduled_date: '2026-12-01', window_start: '10:00', window_end: '11:00', status: 'confirmed' };
  const agreed = { action: 'move', visitId: 'v1', newDate: '2026-12-10', newStart: '14:00' };
  const plan = (over = {}, agentMove = agreed) => agentMoveRules(agentMove).plan({
    v2: {}, call: { customer_id: 'cust', direction: 'inbound', from_phone: '+15005550101' }, customer: { id: 'cust', phone: '+15005550101' },
    candidates: [visit], now: new Date(callAt), ...over,
  });

  test('a missed visit moves to the agreed day and keeps its length', () => {
    expect(plan()).toMatchObject({ action: 'apply', visitId: 'v1', newDate: '2026-12-10', newWindow: { start: '14:00', end: '15:00' } });
  });

  test.each([
    ['a phone not on file', { customer: { id: 'cust', phone: '+15005550109' } }, 'caller_phone_not_on_file'],
    ['a phone on two accounts', { sharedPhoneAmbiguous: true }, 'phone_on_two_accounts'],
    ['a caller who may not decide', { v2: { caller: { decision_maker_present: false } } }, 'caller_not_decision_maker'],
    ['a booking this call already made', { appointmentCreated: true }, 'pipeline_created_appointment'],
    ['a visit that is gone', { candidates: [] }, 'no_visit_on_books'],
    ['a grouped visit', { candidates: [{ ...visit, visit_id: 'g1' }] }, 'grouped_visit'],
    ['a start that has passed', { now: new Date('2026-12-10T19:30:00Z') }, 'confirmed_start_in_past'],
  ])('%s holds', (_name, over, reason) => {
    expect(plan(over)).toMatchObject({ action: 'skip', reason });
  });

  test('a call for a person never moves', () => {
    expect(plan({}, { action: 'person', reason: 'reader_not_sure' })).toMatchObject({ action: 'skip', reason: 'agent_reader_not_sure' });
  });
});

describe('the office is told', () => {
  const rows = { call_log: { customer_id: 'cust', first_name: 'Test', last_name: 'Person' }, call_move_reads: { first_read: { answer: move } } };
  const agentMove = { action: 'move', from: { date: '2026-12-08', start: '10:00' } };
  const tell = async (result, extra = {}) => {
    const raise = jest.fn().mockResolvedValue({ id: 1 });
    await tellOffice({ conn: tables({ ...rows, ...extra }), callId: 'c1', agentMove, result, raise });
    return raise.mock.calls[0];
  };

  test('a move: old time, new time and the words from the call, in a bell the rules accept', async () => {
    const [, spec, opts] = await tell({ outcome: 'applied', visitId: 'v1', newDate: '2026-12-10', newWindow: { start: '14:00' } });
    expect(spec.why).toBe('A phone call moved it from Tue, Dec 8 at 10 AM to Thu, Dec 10 at 2 PM.');
    expect(opts.detail).toContain('Thursday at two works for me');
    expect(() => require('../services/admin-alert-compose').composeAdminAlert(spec)).not.toThrow();
  });

  test('a call for a person rings, unless a card for it is already open', async () => {
    const skipped = { outcome: 'skipped', reason: 'agent_reader_not_sure' };
    const [, spec] = await tell(skipped);
    expect(() => require('../services/admin-alert-compose').composeAdminAlert(spec)).not.toThrow();
    expect(await tell(skipped, { triage_items: { id: 't1' } })).toBeUndefined();
  });

  test('the schedule refuses the agreed slot: the office hears, and the error still reaches the pipeline', async () => {
    process.env.GATE_CALL_MOVE_AGENT = 'live';
    const mover = require('../services/call-reschedule-apply');
    const apply = jest.spyOn(mover, 'applyCallReschedule').mockRejectedValue(new Error('SLOT_TAKEN'));
    const raise = jest.spyOn(require('../services/admin-alert-compose'), 'raiseAdminAlert').mockResolvedValue({ id: 1 });
    const { applyCallMove } = require('../services/call-move-live');
    const run = jest.fn().mockResolvedValue({ ...agentMove, visitId: 'v1', newDate: '2026-12-10', newStart: '14:00' });
    await expect(applyCallMove({ conn: tables(rows), call: { id: 'c1' }, run })).rejects.toThrow('SLOT_TAKEN');
    expect(raise.mock.calls[0][1].action).toContain('visit change');
    apply.mockRestore();
    raise.mockRestore();
    delete process.env.GATE_CALL_MOVE_AGENT;
  });

  test('a call someone already handled stays quiet', async () => {
    expect(await tell({ outcome: 'skipped', reason: 'handled_after_call' })).toBeUndefined();
  });
});

describe('the paid test on old calls', () => {
  jest.spyOn(require('../services/llm-cost'), 'loadPrices').mockResolvedValue({ map: new Map([['m', {}]]) });
  const cost = jest.spyOn(require('../services/llm-cost'), 'rowCost');
  const spent = [{ first_read: { usage: { input_tokens: 1, output_tokens: 1 } }, second_read: null }];
  const conn = tables({ call_log: [{ id: 'c1' }, { id: 'c2' }], call_move_reads: spent });
  conn.raw = jest.fn();

  test('stops while the dearest next batch would still go over $20', async () => {
    cost.mockReturnValue({ usd: 17.01, unpricedCalls: 0 });
    const run = jest.fn();
    expect((await runCallMoveReplay({ conn, run })).stopped).toBe('budget');
    expect(run).not.toHaveBeenCalled();
  });

  test('a model with no price stops it: the cost cannot be counted', async () => {
    cost.mockReturnValue({ usd: 0, unpricedCalls: 1 });
    const run = jest.fn();
    expect((await runCallMoveReplay({ conn, run })).stopped).toBe('budget');
    expect(run).not.toHaveBeenCalled();
  });

  test('reads with no token count are charged, not free', async () => {
    const run = jest.fn();
    const uncounted = Array.from({ length: 80 }, () => ({ first_read: { usage: null }, second_read: null }));
    const many = tables({ call_log: [{ id: 'c1' }], call_move_reads: uncounted });
    many.raw = jest.fn();
    expect((await runCallMoveReplay({ conn: many, run })).stopped).toBe('budget');
    expect(run).not.toHaveBeenCalled();
  });

  test('no price table: nothing is read at all', async () => {
    require('../services/llm-cost').loadPrices.mockResolvedValueOnce({ map: new Map() });
    const run = jest.fn();
    expect((await runCallMoveReplay({ conn, run })).stopped).toBe('no_prices');
    expect(run).not.toHaveBeenCalled();
  });

  test('under budget it reads each call as a replay', async () => {
    cost.mockReturnValue({ usd: 1, unpricedCalls: 0 });
    const run = jest.fn().mockResolvedValue({ action: 'none' });
    expect((await runCallMoveReplay({ conn, run })).stopped).toBeNull();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ mode: 'replay' }));
  });
});
