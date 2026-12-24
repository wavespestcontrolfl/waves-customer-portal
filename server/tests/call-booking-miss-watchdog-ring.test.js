// Call booking-miss watchdog: ringing past the admin bell policy and the
// first-ring-only rule (owner rulings 2026-09-30 and 2026-10-14). Under GATE_ADMIN_BELL_POLICY the 'alert'
// category is silenced by default, which muted this pager from 2026-08-07
// while the job kept logging "alert fired". These tests pin bell:true on
// every bell, that a suppressed bell never counts as fired, and that the
// first ring stands alone (no repeat ring). All fixture identities
// are synthetic.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn((_name, fn) => fn()) }));

const mockState = { calls: [], booked: [], triage: [], customers: [], auditFindings: [], alertedKeys: new Set(), rung: [], open: [], callLogSelects: [] };

// Minimal chainable stand-in for the knex builder: resolves rows per table.
jest.mock('../models/db', () => {
  const makeBuilder = (table) => {
    const ctx = { table, rawArgs: [], validV2Only: false };
    const rows = () => {
      if (table === 'call_log') return ctx.validV2Only ? mockState.calls.filter((c) => !c.v2_extraction_status || c.v2_extraction_status === 'valid') : mockState.calls;
      if (table === 'scheduled_services') return mockState.booked;
      if (table === 'triage_items') return mockState.triage;
      if (table === 'call_audit_findings') return mockState.auditFindings;
      if (table === 'notifications') return ctx.probe ? mockState.open : mockState.rung;
      if (table === 'customers') return mockState.customers;
      return [];
    };
    const b = {
      where: (arg) => { if (arg && arg.v2_extraction_status === 'valid') ctx.validV2Only = true; return b; },
      whereRaw: (_sql, args) => { if (args) ctx.rawArgs.push(...args); return b; },
      whereNotNull: () => b,
      // The close pass reads the OPEN bells (done_at IS NULL); no open bells by default.
      whereNull: () => { ctx.probe = true; return b; },
      whereIn: () => b,
      whereNotIn: () => b,
      groupByRaw: () => b,
      orderBy: () => b,
      // The columns each call_log read asks for (the held-call test checks what the scan reads).
      select: (...cols) => { if (table === 'call_log') mockState.callLogSelects.push(cols); return b; },
      first: () => Promise.resolve(
        table === 'notifications' && ctx.rawArgs.some((k) => {
          const s = String(k);
          if (!s.includes('%')) return mockState.alertedKeys.has(s);
          const re = new RegExp(`^${s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`);
          return [...mockState.alertedKeys].some((a) => re.test(a));
        }) ? { id: 'n-old' } : undefined,
      ),
      then: (res, rej) => Promise.resolve(rows()).then(res, rej),
    };
    return b;
  };
  const db = jest.fn((table) => makeBuilder(table));
  db.raw = jest.fn((sql) => sql);
  return db;
});

const NotificationService = require('../services/notification-service');
const logger = require('../services/logger');
const {
  runCallBookingMissWatchdog,
  officeClosedCall,
} = require('../services/call-booking-miss-watchdog');

// Sat Oct 3 2026, 12:00 ET. The synthetic slot is Sun Oct 4 11:00 ET (23h out).
const NOW = new Date('2026-10-03T16:00:00Z');
const CALL_ID = 'call-miss-1';

function missCall(over = {}) {
  return {
    id: CALL_ID, twilio_call_sid: 'CAsynthetic900', customer_id: 'cust-9',
    direction: 'inbound', created_at: '2026-09-28T21:30:00Z',
    from_phone: '+19415550199', to_phone: '+19415550100',
    processing_status: 'processed',
    v2_extraction_status: 'valid',
    ai_extraction_enriched: {
      caller: { name_full: 'Robin Example' },
      service_request: { specific_service_name: 'Wasp Nest Removal' },
      scheduling: { status: 'confirmed', confirmed_start_at: '2026-10-04T11:00:00-04:00' },
    },
    ...over,
  };
}

beforeEach(() => {
  mockState.calls = [missCall()];
  mockState.booked = [];
  mockState.triage = [];
  mockState.customers = [];
  mockState.auditFindings = [];
  mockState.alertedKeys = new Set();
  mockState.rung = [];
  mockState.open = [];
  mockState.callLogSelects = [];
  NotificationService.notifyAdmin.mockReset();
  NotificationService.notifyAdmin.mockResolvedValue({ id: 'n-new', deduped: false });
  logger.warn.mockClear();
});

describe('first bell', () => {
  test('rings with bell:true so the admin bell policy cannot silence it', async () => {
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 1, alerted: 1 });
    const [category, title, why, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(category).toBe('alert');
    expect(title).toBe("Schedule — book Robin Example's Wasp Nest Removal");
    expect(why).toBe('Confirmed Sun Oct 4 at 11:00 AM on a call; nothing is on the calendar.');
    expect(opts.link).toMatch(/^\/admin\/dispatch\?tab=schedule&date=\d{4}-\d{2}-\d{2}$/);
    expect(opts.metadata).toMatchObject({ call_log_id: CALL_ID, area: 'Schedule', severity: 'needs-you', subject: { type: 'call', id: CALL_ID }, doneWhen: 'visit_booked', who: 'person' });
    expect(opts.detail).toMatch(/2026-10-04 11:00 ET/);
    expect(opts.bell).toBe(true);
    expect(opts.dedupeKey).toBe(`call-booking-miss:${CALL_ID}`);
    expect(opts.dedupeWindowMs).toBeUndefined();
  });

  test('a suppressed bell is not counted or logged as fired', async () => {
    NotificationService.notifyAdmin.mockResolvedValue({ id: null, suppressed: true, reason: 'internal_test' });
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ alerted: 0 });
    expect(logger.warn.mock.calls.some(([msg]) => /fired/.test(msg))).toBe(false);
  });

  test('a lost insert still fails the run loudly', async () => {
    NotificationService.notifyAdmin.mockResolvedValue(null);
    await expect(runCallBookingMissWatchdog({ now: NOW })).rejects.toThrow(/pager output lost/);
  });

  // GATE_CALL_AGREED_ONE_TIME_JOB: a call the AI held as an agreed one-time job already has the office's task
  // (one admin notification, open or done), so the pager never rings it again; with no such row it rings.
  test('a held one-time job that already has its office notification never rings again', async () => {
    mockState.rung = [{ dedupe_key: `agreed-one-time-job:${CALL_ID}` }];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 1, alerted: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    // Another call's task, or none: the pager rings as before.
    mockState.rung = [{ dedupe_key: 'agreed-one-time-job:another-call' }];
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ alerted: 1 });
  });

  test('a booked call-linked row clears the miss: nothing rings', async () => {
    mockState.booked = [{ customer_id: 'cust-9', sched_date: '2026-10-04', window_start: '11:00:00', source_call_log_id: CALL_ID, notes: null }];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result.misses).toBe(0);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });
});

// Owner 2026-11-18 (option A of the call booking holds scope): a visit the call agent
// held rang 1.5 to 2.5 hours after the call and never said why.
describe('a visit the call agent held', () => {
  // The call agent's live decision on the call's last pass: routing held it on the address.
  const HELD = { final_action_taken: 'triage_review', blocked_reasons: ['address_unverified'], created_at: NOW.toISOString() };
  const minutesAgo = (n) => new Date(NOW.getTime() - n * 60 * 1000).toISOString();

  test('rings 15 minutes after the call and names why; the scan reads the hold and call-end inputs', async () => {
    mockState.calls = [missCall({ created_at: minutesAgo(15), live_decision: HELD })];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 1, alerted: 1 });
    const [, title, why, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(title).toBe("Schedule — review Robin Example's Wasp Nest Removal");
    expect(why).toBe('Confirmed Sun Oct 4 at 11:00 AM on a call; held because the address is not confirmed.');
    expect(opts.bell).toBe(true);
    // callHoldReason's inputs (the pass's status and claim time) and heldWaitStart's (where a
    // held call's wait starts).
    const needed = ['processing_status', 'processing_started_at', 'metadata', 'duration_seconds', 'recording_duration_seconds', 'bridged_at'];
    const scan = mockState.callLogSelects.find((cols) => needed.every((col) => cols.includes(col)));
    expect(scan).toBeDefined();
    // Pre-push P1 (2026-11-18): the live decision comes back in the same statement as the call
    // row (one snapshot), and only an enforce-mode row for the call's own recording counts: the
    // newest rows of any mode are shadow rows, and a reprocess of a new recording keys a new row.
    const live = scan.find((col) => typeof col === 'string' && col.includes('AS live_decision'));
    expect(live).toMatch(/FROM route_decisions rd\s+WHERE rd\.call_log_id = call_log\.id AND rd\.mode = 'enforce' AND rd\.recording_sid = COALESCE\(call_log\.recording_sid, ''\)\s+ORDER BY rd\.created_at DESC LIMIT 1/);
  });

  test('an unheld call of the same age still waits out GRACE_MINUTES', async () => {
    mockState.calls = [missCall({ created_at: minutesAgo(15) })];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result.misses).toBe(0);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });
});

// Owner 2026-10-03: a spouse called from a number not on file (no customer on
// the call) and the office booked her visit on the household's account.
describe('booked under another household member', () => {
  test('a call with no customer is cleared by a visit that carries the call, under any customer', async () => {
    mockState.calls = [missCall({ customer_id: null })];
    mockState.booked = [{ customer_id: 'cust-household', status: 'confirmed', sched_date: '2026-10-04', window_start: '11:00:00', source_call_log_id: CALL_ID, notes: null }];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result.misses).toBe(0);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('the same call with no such visit still rings', async () => {
    mockState.calls = [missCall({ customer_id: null })];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 1, alerted: 1 });
  });
});

// 2026-10-10 call audit: a caller on a number no account carried got a second
// customer record; the office booked the agreed visit on the account she
// already had and the pager rang four times for a booked visit.
describe('booked on another account with the same name', () => {
  const CALL_AT = '2026-09-28T21:30:00Z';
  const afterCall = '2026-09-28T22:15:00Z';
  const namesakeVisit = (over = {}) => ({
    customer_id: 'cust-first', status: 'pending', sched_date: '2026-10-04', window_start: '11:00:00',
    created_at: afterCall, source_call_log_id: null, notes: null, ...over,
  });
  const twoRecords = () => [
    { id: 'cust-9', first_name: 'Robin', last_name: 'Example', city: 'Sampleton', pipeline_stage: 'new_lead' },
    // The first record is still at new_lead: the booking path does not promote the stage.
    { id: 'cust-first', first_name: ' robin ', last_name: 'EXAMPLE', city: 'Sampleton', pipeline_stage: 'new_lead' },
  ];

  test('a visit booked after the call on the namesake account clears the miss', async () => {
    mockState.customers = twoRecords();
    mockState.booked = [namesakeVisit()];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result.misses).toBe(0);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('it still rings when the namesake visit predates the call, is cancelled, is on another day, or is far from the agreed time', async () => {
    mockState.customers = twoRecords();
    const notEvidence = [
      namesakeVisit({ created_at: '2026-09-27T15:00:00Z' }),
      namesakeVisit({ created_at: CALL_AT }),
      namesakeVisit({ status: 'cancelled' }),
      namesakeVisit({ status: 'rescheduled' }),
      namesakeVisit({ status: 'skipped' }),
      namesakeVisit({ status: 'no_show' }),
      namesakeVisit({ status: undefined }),
      namesakeVisit({ sched_date: '2026-10-05' }),
      namesakeVisit({ window_start: '15:00:00' }),
      namesakeVisit({ created_at: null }),
    ];
    for (const row of notEvidence) {
      mockState.booked = [row];
      NotificationService.notifyAdmin.mockClear();
      const result = await runCallBookingMissWatchdog({ now: NOW });
      expect(result).toMatchObject({ misses: 1, alerted: 1 });
    }
  });

  test('a same-slot visit on an account with a different name never clears', async () => {
    mockState.customers = [
      { id: 'cust-9', first_name: 'Robin', last_name: 'Example' },
      { id: 'cust-other', first_name: 'Robin', last_name: 'Otherwise' },
    ];
    mockState.booked = [namesakeVisit({ customer_id: 'cust-other' })];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 1, alerted: 1 });
  });

  // Codex r2: "Mary Jane" + "Sample" and "Mary" + "Jane Sample" are two people.
  test('the first/last boundary is kept: the same words split differently are not a namesake', async () => {
    mockState.customers = [
      { id: 'cust-9', first_name: 'Mary Jane', last_name: 'Sample', pipeline_stage: 'active_customer' },
      { id: 'cust-first', first_name: 'Mary', last_name: 'Jane Sample', pipeline_stage: 'active_customer' },
    ];
    mockState.booked = [namesakeVisit()];
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 1 });
    const split = { first_name: 'Mary Jane', last_name: 'Sample', name_full: 'Mary Jane Sample' };
    mockState.calls = [missCall({ customer_id: null, ai_extraction_enriched: { ...missCall().ai_extraction_enriched, caller: split } })];
    mockState.customers = [mockState.customers[1]];
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1 });
  });

  test('an unlinked call is cleared by the same rule, through the name the caller gave', async () => {
    mockState.calls = [missCall({ customer_id: null, ai_extraction_enriched: { ...missCall().ai_extraction_enriched, caller: { name_full: 'Robin Example', first_name: 'Robin', last_name: 'Example' } } })];
    mockState.customers = [{ id: 'cust-first', first_name: 'Robin', last_name: 'Example', city: 'Sampleton', pipeline_stage: 'active_customer' }];
    mockState.booked = [namesakeVisit()];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result.misses).toBe(0);
  });

  test('a caller with only name_full (a split part missing) is matched on the whole name; one word matches nothing', async () => {
    const withCaller = (caller) => [missCall({ customer_id: null, ai_extraction_enriched: { ...missCall().ai_extraction_enriched, caller } })];
    mockState.customers = [{ id: 'cust-first', first_name: 'Robin', last_name: 'Example', city: 'Sampleton', pipeline_stage: 'active_customer' }];
    mockState.booked = [namesakeVisit()];
    for (const caller of [{ name_full: 'Robin  Example' }, { name_full: 'robin example', first_name: 'Robin', last_name: null }]) {
      mockState.calls = withCaller(caller);
      expect((await runCallBookingMissWatchdog({ now: NOW })).misses).toBe(0);
    }
    mockState.calls = withCaller({ name_full: 'Robin' });
    expect((await runCallBookingMissWatchdog({ now: NOW })).misses).toBe(1);
  });

  test('the bell for an unlinked call names the one account that carries the caller\'s name', async () => {
    mockState.calls = [missCall({ customer_id: null, ai_extraction_enriched: { ...missCall().ai_extraction_enriched, caller: { name_full: 'Robin Example', first_name: 'Robin', last_name: 'Example' } } })];
    // A lead row with the same name is not an account: it is not named and does not make the name ambiguous.
    mockState.customers = [
      { id: 'cust-first', first_name: 'Robin', last_name: 'Example', city: 'Sampleton', pipeline_stage: 'active_customer' },
      { id: 'lead-row', first_name: 'Robin', last_name: 'Example', city: 'Elsewhere', pipeline_stage: 'new_lead' },
    ];
    await runCallBookingMissWatchdog({ now: NOW });
    const opts = NotificationService.notifyAdmin.mock.calls[0][3];
    expect(opts.detail).toMatch(/not linked to any customer\. One account carries this name: Robin Example \(Sampleton\)\. Confirm it is the same person, then link the call\./);
  });

  test('no account is named when two live customers carry the name, when only a lead row does, when the caller gave no last name, or when the call is linked', async () => {
    const unlinked = (caller) => missCall({ customer_id: null, ai_extraction_enriched: { ...missCall().ai_extraction_enriched, caller } });
    const cases = [
      { calls: [unlinked({ first_name: 'Robin', last_name: 'Example' })], customers: [{ id: 'a', first_name: 'Robin', last_name: 'Example', pipeline_stage: 'active_customer' }, { id: 'b', first_name: 'Robin', last_name: 'Example', pipeline_stage: 'won' }] },
      { calls: [unlinked({ first_name: 'Robin', last_name: 'Example' })], customers: [{ id: 'a', first_name: 'Robin', last_name: 'Example', pipeline_stage: 'new_lead' }] },
      { calls: [unlinked({ first_name: 'Robin' })], customers: [{ id: 'a', first_name: 'Robin', last_name: 'Example', pipeline_stage: 'active_customer' }] },
      { calls: [missCall()], customers: twoRecords() },
    ];
    for (const c of cases) {
      mockState.calls = c.calls;
      mockState.customers = c.customers;
      NotificationService.notifyAdmin.mockClear();
      await runCallBookingMissWatchdog({ now: NOW });
      expect(NotificationService.notifyAdmin.mock.calls[0][3].detail).not.toMatch(/One account carries this name/);
    }
  });
});

// Owner 2026-10-24: the office booked the visit on the wrong week. The bell
// must say the dates differ, not "nothing is on the calendar"; a visit already
// done on another day needs no bell at all.
describe('a later visit on another day', () => {
  const afterCall = '2026-09-28T22:15:00Z';
  const otherDay = (over = {}) => ({
    id: 'visit-7', customer_id: 'cust-9', status: 'confirmed', service_type: 'Wasp Nest Removal', sched_date: '2026-10-11', window_start: '16:00:00',
    created_at: afterCall, source_call_log_id: null, notes: null, ...over,
  });

  test('a live visit on another day rings the date check, not "nothing is on the calendar"', async () => {
    mockState.booked = [otherDay()];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 1, alerted: 1 });
    const [, title, why, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(title).toBe("Schedule — check Robin Example's visit date");
    expect(why).toBe('Booked Sun Oct 11 at 4:00 PM; the call agreed Sun Oct 4 at 11:00 AM.');
    expect(opts.link).toBe('/admin/dispatch?tab=schedule&date=2026-10-11');
    expect(opts.detail).toMatch(/agreed Wasp Nest Removal for Sun Oct 4 at 11:00 AM on a inbound call at .* ET\. The visit on the calendar is Sun Oct 11 at 4:00 PM\. Move it to the agreed day, or confirm the new day with the customer, then tap Done\./);
    expect(opts.dedupeKey).toBe(`call-booking-miss:${CALL_ID}`);
    expect(opts.metadata).toMatchObject({ doneWhen: 'visit_booked', subject: { type: 'call', id: CALL_ID }, mismatch: { visit_id: 'visit-7', date: '2026-10-11', time: '16:00' } });
  });

  // Pre-push P1 (2026-11-18): a held call's first date check says why the call agent held it and
  // asks staff to check the call before they move the visit or contact anyone.
  test('a held call\'s date check names the hold and asks to check the call first', async () => {
    mockState.calls = [missCall({ live_decision: { final_action_taken: 'triage_review', blocked_reasons: ['do_not_contact_requested'], created_at: NOW.toISOString() } })];
    mockState.booked = [otherDay()];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 1, alerted: 1 });
    const [, title, why, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(title).toBe("Schedule — check Robin Example's visit date");
    expect(why).toBe('Booked Sun Oct 11 at 4:00 PM; the call agreed Sun Oct 4 at 11:00 AM.');
    expect(opts.detail).toMatch(/The visit on the calendar is Sun Oct 11 at 4:00 PM\. The call agent held this visit and did not book it, because the caller asked not to be contacted\. Review the call before you move the visit or contact the caller\.$/);
  });

  test('the same-day visit outside the window tolerance also rings the date check', async () => {
    mockState.booked = [otherDay({ sched_date: '2026-10-04', window_start: '15:00:00' })];
    await runCallBookingMissWatchdog({ now: NOW });
    expect(NotificationService.notifyAdmin.mock.calls[0][1]).toBe("Schedule — check Robin Example's visit date");
  });

  test('a visit done on another day by the call\'s own customer does not ring', async () => {
    mockState.booked = [otherDay({ status: 'completed' })];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 0, alerted: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('a visit done on another day by a namesake account still rings the usual bell', async () => {
    mockState.customers = [
      { id: 'cust-9', first_name: 'Robin', last_name: 'Example', pipeline_stage: 'active_customer' },
      { id: 'cust-first', first_name: 'Robin', last_name: 'Example', pipeline_stage: 'active_customer' },
    ];
    mockState.booked = [otherDay({ customer_id: 'cust-first', status: 'completed' })];
    await runCallBookingMissWatchdog({ now: NOW });
    expect(NotificationService.notifyAdmin.mock.calls[0][1]).toBe("Schedule — book Robin Example's Wasp Nest Removal");
  });

  test('a later visit for another service is not the answer: the usual bell rings, done or live', async () => {
    for (const status of ['completed', 'confirmed']) {
      NotificationService.notifyAdmin.mockClear();
      mockState.booked = [otherDay({ status, service_type: 'Every 6 Weeks Lawn Care Service' })];
      await runCallBookingMissWatchdog({ now: NOW });
      expect(NotificationService.notifyAdmin.mock.calls[0][1]).toBe("Schedule — book Robin Example's Wasp Nest Removal");
    }
  });

  test('a visit created before the call is not a later visit: the usual bell rings', async () => {
    mockState.booked = [otherDay({ created_at: '2026-09-27T15:00:00Z' })];
    await runCallBookingMissWatchdog({ now: NOW });
    expect(NotificationService.notifyAdmin.mock.calls[0][1]).toBe("Schedule — book Robin Example's Wasp Nest Removal");
  });
});

describe('booked then cancelled by the office', () => {
  const afterCall = '2026-09-28T21:50:00Z';

  test('first ring is suppressed for a visit booked FROM the call that was later cancelled', async () => {
    mockState.booked = [{ customer_id: 'cust-9', status: 'cancelled', sched_date: '2026-10-04', window_start: '12:00:00', created_at: afterCall, source_call_log_id: CALL_ID, notes: null }];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result.misses).toBe(0);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test.each(['08:00:00', '11:00:00'])('a cancelled row WITHOUT call provenance (window %s vs the 11 AM slot) does not suppress the ring', async (window_start) => {
    mockState.booked = [{ customer_id: 'cust-9', status: 'cancelled', sched_date: '2026-10-04', window_start, created_at: afterCall, source_call_log_id: null, notes: null }];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 1, alerted: 1 });
  });

  test('a visit booked from the call and cancelled clears a miss whose bell already rang', async () => {
    mockState.alertedKeys = new Set([`call-booking-miss:${CALL_ID}`]);
    mockState.booked = [{ customer_id: 'cust-9', status: 'cancelled', sched_date: '2026-10-04', window_start: '12:00:00', created_at: afterCall, source_call_log_id: CALL_ID, notes: null }];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });
});

describe('the first ring stands alone', () => {
  const longAgo = () => new Date(NOW.getTime() - 130 * 60000).toISOString();

  test('no second ring even when the slot is under a day away and the last bell is old', async () => {
    mockState.alertedKeys = new Set([`call-booking-miss:${CALL_ID}`]);
    mockState.rung = [{ call_log_id: CALL_ID, last_at: longAgo() }];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ alerted: 0 });
    expect(result.repeated).toBeUndefined();
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('the first ring still goes out', async () => {
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ alerted: 1 });
    expect(NotificationService.notifyAdmin.mock.calls[0][3].dedupeKey).toBe(`call-booking-miss:${CALL_ID}`);
  });

  test('a call with a standing date check never rings again as "nothing is on the calendar"', async () => {
    mockState.alertedKeys = new Set([`call-booking-miss:${CALL_ID}`]);
    mockState.rung = [{ call_log_id: CALL_ID, last_at: longAgo() }];
    mockState.booked = [{
      id: 'visit-far', customer_id: 'cust-9', status: 'confirmed', service_type: 'Wasp Nest Removal', sched_date: '2026-11-20',
      window_start: '11:00:00', created_at: '2026-09-28T22:15:00Z', source_call_log_id: null, notes: null,
    }];
    mockState.open = [{
      id: 'd1', title: "Schedule — check Robin Example's visit date", created_at: '2026-10-01T15:00:00Z', call_log_id: CALL_ID,
      confirmed_date_et: '2026-10-04', confirmed_time_et: '11:00', confirmed_service: 'Wasp Nest Removal',
      mismatch_visit_id: 'visit-far', mismatch_date: '2026-11-20', mismatch_time: '11:00',
    }];
    try {
      const result = await runCallBookingMissWatchdog({ now: NOW });
      expect(result).toMatchObject({ alerted: 0, raised: 0 });
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    } finally {
      mockState.open = [];
    }
  });

  test('a call older than the first-ring lookback still rings once, when its slot is under a day away', async () => {
    // Called Sunday 9/27 for Sunday 10/4: six days old at the Saturday 10/3 tick.
    mockState.calls = [missCall({ created_at: '2026-09-27T14:00:00Z' })];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 1, alerted: 1 });
  });

  test('an old call whose slot is outside the scan range is not scanned at all', async () => {
    mockState.calls = [missCall({
      created_at: '2026-09-20T14:00:00Z',
      ai_extraction_enriched: {
        caller: { name_full: 'Robin Example' },
        scheduling: { status: 'confirmed', confirmed_start_at: '2026-10-09T11:00:00-04:00' },
      },
    })];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ scanned: 0, misses: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });
});

describe('officeClosedCall', () => {
  test('Confirm on the address box settles the address, not the call', () => {
    const confirmed = { status: 'resolved', resolution_source: 'human', resolution_rule: 'address_confirmed' };
    expect(officeClosedCall([confirmed])).toBe(false);
    expect(officeClosedCall([confirmed, { status: 'resolved', resolution_source: 'human' }])).toBe(true);
  });
  test('no cards is not closed', () => {
    expect(officeClosedCall([])).toBe(false);
  });
  test('a person closing the cards is closed', () => {
    expect(officeClosedCall([{ status: 'dismissed', resolution_source: 'human' }, { status: 'resolved', resolution_source: 'auto' }])).toBe(true);
  });
  test('only automated closures is not closed', () => {
    expect(officeClosedCall([{ status: 'resolved', resolution_source: 'auto' }, { status: 'dismissed', resolution_source: null }])).toBe(false);
  });
  test('any open or in-progress card keeps it open', () => {
    expect(officeClosedCall([{ status: 'dismissed', resolution_source: 'human' }, { status: 'in_progress' }])).toBe(false);
  });
  // The quiet_aged sweep proves nothing: its dismissal counts as still open.
  test('a human-closed card plus a quiet_aged dismissal is not closed', () => {
    expect(officeClosedCall([
      { status: 'dismissed', resolution_source: 'human', resolution_rule: null },
      { status: 'dismissed', resolution_source: 'auto', resolution_rule: 'quiet_aged' },
    ])).toBe(false);
  });
  test('only quiet_aged dismissals is not closed', () => {
    expect(officeClosedCall([
      { status: 'dismissed', resolution_source: 'auto', resolution_rule: 'quiet_aged' },
      { status: 'dismissed', resolution_source: 'auto', resolution_rule: 'quiet_aged' },
    ])).toBe(false);
  });
  test('a human-closed card plus an advisory_aged dismissal is still closed', () => {
    expect(officeClosedCall([
      { status: 'dismissed', resolution_source: 'human', resolution_rule: null },
      { status: 'dismissed', resolution_source: 'auto', resolution_rule: 'advisory_aged' },
    ])).toBe(true);
  });
  // A person later settling a newer card of the same reason on the call supersedes the quiet dismissal.
  describe('a quiet dismissal superseded by a newer card of the same reason', () => {
    const human = { id: 'h0', reason_code: 'voicemail', status: 'dismissed', resolution_source: 'human', resolution_rule: null, created_at: '2026-11-02T00:00:00Z' };
    const quiet = { id: 'q1', reason_code: 'rental_or_tenant_occupied', status: 'dismissed', resolution_source: 'auto', resolution_rule: 'quiet_aged', created_at: '2026-11-01T00:00:00Z' };
    const newer = (over) => ({ id: 'n2', reason_code: 'rental_or_tenant_occupied', status: 'resolved', resolution_source: 'human', resolution_rule: null, created_at: '2026-11-05T00:00:00Z', ...over });
    test('a newer human-resolved card of the same reason closes the call', () => {
      expect(officeClosedCall([human, quiet, newer()])).toBe(true);
      expect(officeClosedCall([quiet, newer({ status: 'dismissed' })])).toBe(true);
    });
    test('a newer card closed by auto does not', () => {
      expect(officeClosedCall([human, quiet, newer({ resolution_source: 'auto' })])).toBe(false);
    });
    test('a newer human card of ANOTHER reason does not', () => {
      expect(officeClosedCall([human, quiet, newer({ reason_code: 'voicemail' })])).toBe(false);
    });
    test('an OLDER human card of the same reason does not', () => {
      expect(officeClosedCall([human, quiet, newer({ created_at: '2026-10-20T00:00:00Z' })])).toBe(false);
    });
    test('rows without created_at or id fail closed', () => {
      expect(officeClosedCall([human, quiet, newer({ created_at: undefined })])).toBe(false);
      expect(officeClosedCall([human, { ...quiet, created_at: undefined }, newer()])).toBe(false);
      expect(officeClosedCall([human, quiet, newer({ id: undefined })])).toBe(false);
    });
    test('an equal created_at orders by id; a still-open card keeps the call open', () => {
      expect(officeClosedCall([human, quiet, newer({ created_at: quiet.created_at, id: 'q9' })])).toBe(true);
      expect(officeClosedCall([human, quiet, newer({ created_at: quiet.created_at, id: 'q0' })])).toBe(false);
      expect(officeClosedCall([human, quiet, newer(), { id: 'o', reason_code: 'voicemail', status: 'open' }])).toBe(false);
    });
  });
  test('the rule name is the one the sweep stamps', () => {
    expect(require('../services/triage-auto-resolve').QUIET_AGED_RULE).toBe('quiet_aged');
  });
});

// 2026-12-18 call audit: V2 marked a booked call "offered" so the primary confirmed-slot pass
// skipped it, while the nightly self-audit recorded appointment_agreed false -> true in
// call_audit_findings. The watchdog now rings one deduped bell when no visit exists.
describe('audit-caught booking misses (self_audit appointment_agreed false -> true)', () => {
  const { auditInputHash } = require('../services/call-self-audit');
  const { auditMediaKey } = require('../services/call-audit-booking-miss');
  const AUDIT_CALL_ID = 'call-audit-miss-1';
  const offeredCall = (over = {}) => ({
    id: AUDIT_CALL_ID,
    twilio_call_sid: 'CAsyntheticAudit1',
    customer_id: 'cust-audit-1',
    direction: 'inbound',
    created_at: '2026-10-02T20:09:00Z',
    from_phone: '+19415550142',
    to_phone: '+19415550100',
    processing_status: 'processed',
    v2_extraction_status: 'valid',
    transcription: 'Agent: I will see you 10 a.m. on Sunday. Caller: That would be fine.',
    ai_extraction: JSON.stringify({ appointment_confirmed: false }),
    ai_extraction_enriched: {
      caller: { name_full: 'Alex Sample', first_name: 'Alex', last_name: 'Sample' },
      service_request: { specific_service_name: 'Waves Assessment' },
      scheduling: { status: 'offered', confirmed_start_at: null },
    },
    ...over,
  });
  const finding = (over = {}, forCall = offeredCall()) => ({
    id: 'finding-1',
    call_log_id: AUDIT_CALL_ID,
    audit_source: 'self_audit',
    field: 'appointment_agreed',
    old_value: 'false',
    new_value: 'true',
    call_created_at: '2026-10-02T20:09:00Z',
    transcript_excerpt: 'Agent: I will see you 10 a.m. on Sunday. Caller: That would be fine.',
    detail: JSON.stringify({ verdict: { appointment_agreed: true }, audit_input_hash: auditInputHash(forCall) }),
    created_at: '2026-10-03T07:40:00Z',
    ...over,
  });

  test('rings one bell:true alert even when primary confirmed-slot misses are zero', async () => {
    mockState.calls = [offeredCall()];
    mockState.auditFindings = [finding()];
    const result = await runCallBookingMissWatchdog({ now: NOW });
    expect(result).toMatchObject({ misses: 1, alerted: 1 });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, title, why, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(category).toBe('alert');
    expect(title).toBe("Schedule — review Alex Sample's call");
    expect(why).toBe('Nightly audit flagged an agreed visit; nothing is on the calendar.');
    expect(opts.bell).toBe(true);
    expect(opts.dedupeKey).toBe(`call-booking-miss:audit:${AUDIT_CALL_ID}:${auditMediaKey(offeredCall())}`);
    expect(opts.link).toBe(`/admin/communications#tab=calls&call=${AUDIT_CALL_ID}`);
    expect(opts.metadata).toMatchObject({ call_log_id: AUDIT_CALL_ID, audit_miss: true, audit_finding_id: 'finding-1', audit_media_key: auditMediaKey(offeredCall()), doneWhen: 'visit_booked', who: 'person' });
    expect(opts.detail).toContain('Auditor noted: "Agent: I will see you 10 a.m. on Sunday. Caller: That would be fine."');
  });

  test('held audit-flagged call (e.g. do_not_contact) names the hold and gives review-only instructions', async () => {
    const heldCall = offeredCall({
      live_decision: { final_action_taken: 'triage_review', blocked_reasons: ['do_not_contact_requested'], created_at: '2026-10-02T20:10:00Z' },
    });
    mockState.calls = [heldCall];
    mockState.auditFindings = [finding({}, heldCall)];
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 1 });
    const [, , why, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(why).toBe('Nightly audit flagged a visit; held because the caller asked not to be contacted.');
    expect(opts.detail).toContain('Review the call before booking it or contacting the caller.');
    expect(opts.detail).not.toContain('book the visit if a time was agreed');
  });

  test('does not ring when a visit carries call provenance (even if later cancelled) or a post-call matching live visit exists', async () => {
    mockState.calls = [offeredCall()];
    mockState.auditFindings = [finding()];
    for (const booked of [
      [{ customer_id: 'cust-other', status: 'cancelled', sched_date: '2026-10-04', source_call_log_id: AUDIT_CALL_ID }],
      [{ customer_id: 'cust-audit-1', status: 'confirmed', service_type: 'Waves Assessment', sched_date: '2026-10-04', created_at: '2026-10-02T21:00:00Z', recurring_parent_id: null }],
    ]) {
      mockState.booked = booked;
      NotificationService.notifyAdmin.mockClear();
      expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 0, alerted: 0 });
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    }
  });

  test('ignores findings whose stored auditor verdict is not boolean true, whose hash is stale, or whose transcript is truncated', async () => {
    const { AUDIT_TRANSCRIPT_CHARS } = require('../services/call-self-audit');
    const c = offeredCall();
    mockState.calls = [c];
    for (const detail of [
      JSON.stringify({ verdict: { appointment_agreed: 'false' }, audit_input_hash: auditInputHash(c) }),
      JSON.stringify({ verdict: {}, audit_input_hash: auditInputHash(c) }),
      JSON.stringify({ verdict: { appointment_agreed: true }, audit_input_hash: 'stale-hash-from-old-recording' }),
      JSON.stringify({ verdict: { appointment_agreed: true } }),
      null,
    ]) {
      mockState.auditFindings = [finding({ detail }, c)];
      NotificationService.notifyAdmin.mockClear();
      expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 0, alerted: 0 });
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    }
    const longCall = offeredCall({ transcription: 'x'.repeat(AUDIT_TRANSCRIPT_CHARS + 1) });
    mockState.calls = [longCall];
    mockState.auditFindings = [finding({}, longCall)];
    NotificationService.notifyAdmin.mockClear();
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 0, alerted: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('unlinked call stays open without direct provenance (and hints the likely account); provenance clears under any customer', async () => {
    const unlinked = offeredCall({ customer_id: null, ai_extraction_enriched: { caller: { name_full: 'Alex Sample', first_name: 'Alex', last_name: 'Sample' }, service_request: { specific_service_name: 'Waves Assessment' }, scheduling: { status: 'offered' } } });
    mockState.calls = [unlinked];
    mockState.auditFindings = [finding()];
    mockState.customers = [{ id: 'cust-phone', first_name: 'Alex', last_name: 'Sample', city: 'Sampleton', phone: '(941) 555-0142', pipeline_stage: 'active_customer' }];
    mockState.booked = [{ customer_id: 'cust-phone', status: 'confirmed', service_type: 'Waves Assessment', sched_date: '2026-10-04', created_at: '2026-10-02T21:00:00Z' }];
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 1 });
    expect(NotificationService.notifyAdmin.mock.calls[0][3].detail).toContain('One account carries this name: Alex Sample (Sampleton).');

    // Direct call provenance clears the unlinked call under any customer.
    NotificationService.notifyAdmin.mockClear();
    mockState.booked = [{ customer_id: 'cust-phone', status: 'confirmed', service_type: 'Waves Assessment', sched_date: '2026-10-04', source_call_log_id: AUDIT_CALL_ID }];
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 0, alerted: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('still rings for child visits (recurring/package/follow-up), unrelated services, conflicting call provenance, or another account', async () => {
    mockState.calls = [offeredCall()];
    mockState.auditFindings = [finding()];
    for (const row of [
      { customer_id: 'cust-audit-1', status: 'confirmed', service_type: 'Waves Assessment', sched_date: '2026-10-04', created_at: '2026-10-02T21:00:00Z', recurring_parent_id: 'parent-9' },
      { customer_id: 'cust-audit-1', status: 'confirmed', service_type: 'Waves Assessment', sched_date: '2026-10-04', created_at: '2026-10-02T21:00:00Z', parent_service_id: 'pkg-1' },
      { customer_id: 'cust-audit-1', status: 'confirmed', service_type: 'Waves Assessment', sched_date: '2026-10-04', created_at: '2026-10-02T21:00:00Z', followup_source_service_id: 'done-1' },
      { customer_id: 'cust-audit-1', status: 'confirmed', service_type: 'Every 6 Weeks Lawn Care Service', sched_date: '2026-10-04', created_at: '2026-10-02T21:00:00Z' },
      { customer_id: 'cust-audit-1', status: 'confirmed', service_type: 'Waves Assessment', sched_date: '2026-10-04', created_at: '2026-10-02T21:00:00Z', source_call_log_id: 'call-other' },
      { customer_id: 'cust-other', status: 'confirmed', service_type: 'Waves Assessment', sched_date: '2026-10-04', created_at: '2026-10-02T21:00:00Z' },
    ]) {
      mockState.booked = [row];
      NotificationService.notifyAdmin.mockClear();
      expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 1 });
    }
  });

  test('unheld audit candidates wait full GRACE_MINUTES while proven holds ring after HELD_GRACE_MINUTES', async () => {
    const minutesAgo = (n) => new Date(NOW.getTime() - n * 60 * 1000).toISOString();
    const unheldRecent = offeredCall({ created_at: minutesAgo(15) });
    mockState.calls = [unheldRecent];
    mockState.auditFindings = [finding({ call_created_at: minutesAgo(15) }, unheldRecent)];
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 0, alerted: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();

    const heldRecent = offeredCall({
      created_at: minutesAgo(15),
      live_decision: { final_action_taken: 'triage_review', blocked_reasons: ['address_unverified'], created_at: minutesAgo(14) },
    });
    mockState.calls = [heldRecent];
    mockState.auditFindings = [finding({ call_created_at: minutesAgo(15) }, heldRecent)];
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 1 });
  });

  test('dedupes in both directions, allows a fresh alert on a new recording mediaKey, and scopes date-check dedupe to the exact mismatch', async () => {
    const c = offeredCall();
    const mediaKey = auditMediaKey(c);
    mockState.calls = [c];
    mockState.auditFindings = [finding({}, c)];
    for (const key of [`call-booking-miss:audit:${AUDIT_CALL_ID}:${mediaKey}`, `call-booking-miss:${AUDIT_CALL_ID}`]) {
      mockState.alertedKeys = new Set([key]);
      NotificationService.notifyAdmin.mockClear();
      expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 0 });
      expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
    }
    // A prior audit alert under an OLD mediaKey (replaced recording) does NOT suppress a fresh finding on the new transcript.
    mockState.alertedKeys = new Set([`call-booking-miss:audit:${AUDIT_CALL_ID}:old-media-key`]);
    NotificationService.notifyAdmin.mockClear();
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 1 });
    expect(NotificationService.notifyAdmin.mock.calls[0][3].dedupeKey).toBe(`call-booking-miss:audit:${AUDIT_CALL_ID}:${mediaKey}`);

    // Primary pass honors an audit bell for the SAME mediaKey when no wrong-day visit exists,
    // even if known_caller or prompt classification changed, and rings fresh when mediaKey changed.
    mockState.auditFindings = [];
    const confirmedSameMedia = missCall({ id: AUDIT_CALL_ID, v2_extraction_status: 'valid', transcription: c.transcription, ai_extraction: JSON.stringify({ known_caller: 'current_customer' }) });
    mockState.calls = [confirmedSameMedia];
    mockState.alertedKeys = new Set([`call-booking-miss:audit:${AUDIT_CALL_ID}:${mediaKey}`]);
    NotificationService.notifyAdmin.mockClear();
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();

    // Replacement recording (different mediaKey) rings fresh even if an old audit bell existed.
    mockState.alertedKeys = new Set([`call-booking-miss:audit:${AUDIT_CALL_ID}:older-recording-key`]);
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 1 });
    expect(NotificationService.notifyAdmin.mock.calls[0][3].dedupeKey).toBe(`call-booking-miss:${AUDIT_CALL_ID}`);

    // Wrong-day booking after a closed audit alert rings once; a historical date check for a DIFFERENT
    // mismatch does not block it, while an existing date check for THIS exact mismatch does.
    NotificationService.notifyAdmin.mockClear();
    mockState.alertedKeys = new Set([`call-booking-miss:audit:${AUDIT_CALL_ID}:${mediaKey}`, `call-booking-miss-date:${AUDIT_CALL_ID}:a0:visit-old:2026-10-09:09:00`]);
    mockState.booked = [{
      id: 'visit-wrong-day', customer_id: 'cust-9', status: 'confirmed', service_type: 'Wasp Nest Removal',
      sched_date: '2026-10-11', window_start: '11:00:00', created_at: '2026-09-28T22:15:00Z',
    }];
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 1 });
    expect(NotificationService.notifyAdmin.mock.calls[0][1]).toBe("Schedule — check Robin Example's visit date");
    expect(NotificationService.notifyAdmin.mock.calls[0][3].dedupeKey).toBe(`call-booking-miss:${AUDIT_CALL_ID}`);

    mockState.alertedKeys = new Set([`call-booking-miss:audit:${AUDIT_CALL_ID}:${mediaKey}`, `call-booking-miss-date:${AUDIT_CALL_ID}:a1:visit-wrong-day:2026-10-11:11:00`]);
    NotificationService.notifyAdmin.mockClear();
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 0 });
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('defers to primary only when v2_extraction_status is valid; schema_failed confirmed slots still ring via audit', async () => {
    mockState.auditFindings = [finding()];
    mockState.calls = [offeredCall({ held_visit_dismissed_at: '2026-10-03T09:00:00Z' })];
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 0, alerted: 0 });
    // Valid confirmed slot is owned by primary pass.
    mockState.calls = [missCall({ id: AUDIT_CALL_ID, v2_extraction_status: 'valid' })];
    mockState.alertedKeys = new Set([`call-booking-miss:${AUDIT_CALL_ID}`]);
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ misses: 1, alerted: 0 });
    // Invalid extraction (schema_failed) is skipped by primary SQL, so audit pass rings it.
    mockState.alertedKeys = new Set();
    NotificationService.notifyAdmin.mockClear();
    const schemaFailedCall = offeredCall({
      v2_extraction_status: 'schema_failed',
      ai_extraction_enriched: {
        caller: { name_full: 'Alex Sample' },
        scheduling: { status: 'confirmed', confirmed_start_at: '2026-10-04T10:00:00-04:00' },
      },
    });
    mockState.calls = [schemaFailedCall];
    mockState.auditFindings = [finding({}, schemaFailedCall)];
    expect(await runCallBookingMissWatchdog({ now: NOW })).toMatchObject({ alerted: 1 });
    expect(NotificationService.notifyAdmin.mock.calls[0][3].dedupeKey).toBe(`call-booking-miss:audit:${AUDIT_CALL_ID}:${auditMediaKey(schemaFailedCall)}`);
  });
});
