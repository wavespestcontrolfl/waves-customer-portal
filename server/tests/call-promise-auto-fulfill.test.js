'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const gates = require('../config/feature-gates');
const callCommitments = require('../services/call-commitments');
const {
  SAFE_PROMISE_KINDS,
  AUDIT_ACTION_ATTEMPT,
  callPromiseAutoFulfillConfigFromEnv,
  isWdoOrTermiteRecord,
  isLawnServiceRecord,
  promisedReportLine,
  customerCallPhone,
  hasGroundedEvidence,
  commitmentRowEligible,
  processCallPromiseAutoFulfillBatch,
} = require('../services/call-promise-auto-fulfill');

const CUTOFF_ISO = '2026-11-28T18:00:00Z';
const CUTOFF = new Date(CUTOFF_ISO);
const NOW = new Date('2026-11-29T02:00:00Z');

function withGate(val, fn) {
  const prevGate = process.env.GATE_CALL_PROMISE_AUTO_FULFILL;
  const prevAfter = process.env.CALL_PROMISE_AUTO_FULFILL_CREATED_AFTER;
  if (val === undefined) delete process.env.GATE_CALL_PROMISE_AUTO_FULFILL;
  else process.env.GATE_CALL_PROMISE_AUTO_FULFILL = val;
  process.env.CALL_PROMISE_AUTO_FULFILL_CREATED_AFTER = CUTOFF_ISO;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prevGate === undefined) delete process.env.GATE_CALL_PROMISE_AUTO_FULFILL;
      else process.env.GATE_CALL_PROMISE_AUTO_FULFILL = prevGate;
      if (prevAfter === undefined) delete process.env.CALL_PROMISE_AUTO_FULFILL_CREATED_AFTER;
      else process.env.CALL_PROMISE_AUTO_FULFILL_CREATED_AFTER = prevAfter;
    });
}

function makeQuery(state, tableName) {
  const alias = tableName.split(/\s+as\s+/i)[0].trim();
  const q = {
    join() { return q; },
    leftJoin() { return q; },
    where(colOrFn, op, val) {
      if (typeof colOrFn === 'function') colOrFn(q);
      else if (op !== undefined) state.wherePredicates.push({ table: alias, col: colOrFn, op, val });
      else state.wherePredicates.push({ table: alias, cond: colOrFn });
      return q;
    },
    whereNull() { return q; },
    whereNotNull() { return q; },
    whereNot() { return q; },
    whereIn() { return q; },
    whereNotIn() { return q; },
    whereRaw() { return q; },
    whereNotExists() { return q; },
    modify(fn) {
      if (typeof fn === 'function') fn(q);
      return q;
    },
    orWhere() { return q; },
    orWhereRaw(sql, bindings = []) {
      state.rawQueries.push({ table: alias, sql, bindings });
      return q;
    },
    orWhereIn() { return q; },
    orWhereNotIn() { return q; },
    orderBy() { return q; },
    limit() { return q; },
    select() { return Promise.resolve(state.select(alias)); },
    first() { return Promise.resolve(state.first(alias)); },
    insert(row) {
      state.inserts.push({ table: alias, row });
      const res = Promise.resolve([{ id: `audit-${state.inserts.length}`, ...row }]);
      res.returning = () => Promise.resolve([{ id: `audit-${state.inserts.length}` }]);
      return res;
    },
    del() {
      state.deletes.push({ table: alias });
      return Promise.resolve(1);
    },
  };
  return q;
}

function makeMockDb({
  candidates = [],
  dncHit = null,
  collectionsFlagHit = null,
  emailProofSequence = [],
  upcomingVisits = [],
  scheduledVisitRow = undefined,
  reminderRow = { cancelled: false, windows_preclosed: false },
  completedReports = [],
  liveCommitment = { id: 'comm-1' },
  priorAuditHit = null,
} = {}) {
  let candidateFetched = false;
  const emailQueue = [...emailProofSequence];
  const inserts = [];
  const deletes = [];
  const rawQueries = [];
  const wherePredicates = [];
  const state = {
    inserts,
    deletes,
    rawQueries,
    wherePredicates,
    select(tbl) {
      if (tbl === 'call_commitments') {
        if (!candidateFetched) {
          candidateFetched = true;
          return candidates;
        }
        return [];
      }
      if (tbl === 'scheduled_services') return upcomingVisits;
      if (tbl === 'service_records') return completedReports;
      return [];
    },
    first(tbl) {
      if (tbl === 'call_log') return dncHit;
      if (tbl === 'collections_flags') return collectionsFlagHit;
      if (tbl === 'email_messages') return emailQueue.length ? emailQueue.shift() : null;
      if (tbl === 'scheduled_services') {
        return scheduledVisitRow !== undefined ? scheduledVisitRow : (upcomingVisits[0] || null);
      }
      if (tbl === 'appointment_reminders') return reminderRow;
      if (tbl === 'call_commitments') return liveCommitment;
      if (tbl === 'audit_log') return priorAuditHit;
      return null;
    },
  };
  const dbFn = jest.fn((tbl) => makeQuery(state, tbl));
  dbFn.raw = jest.fn((sql) => ({ __raw: sql }));
  dbFn.transaction = jest.fn(async (fn) => fn(dbFn));
  return { dbFn, inserts, deletes, rawQueries, wherePredicates };
}

function baseRow(over = {}) {
  return {
    id: 'comm-1',
    call_log_id: 'call-1',
    customer_id: 'cust-1',
    party: 'waves',
    kind: 'send_appointment_confirmation',
    status: 'open',
    human_state: null,
    channel: 'email',
    evidence: [{ quote: 'I will email your appointment confirmation shortly.' }],
    due_at: null,
    due_type: null,
    created_at: '2026-11-28T20:00:00Z',
    created_at_exact: '2026-11-28T20:00:00+00',
    call_direction: 'inbound',
    call_created_at: '2026-11-28T19:59:00Z',
    customer_email: 'resident@example.com',
    customer_phone: '9415550101',
    from_phone: '9415550101',
    to_phone: '9415550199',
    ...over,
  };
}

describe('feature gate GATE_CALL_PROMISE_AUTO_FULFILL', () => {
  test('is dark by default and strict === true', () => {
    const prev = process.env.GATE_CALL_PROMISE_AUTO_FULFILL;
    delete process.env.GATE_CALL_PROMISE_AUTO_FULFILL;
    expect(gates.callPromiseAutoFulfillLive()).toBe(false);
    process.env.GATE_CALL_PROMISE_AUTO_FULFILL = '1';
    expect(gates.callPromiseAutoFulfillLive()).toBe(false);
    process.env.GATE_CALL_PROMISE_AUTO_FULFILL = 'true';
    expect(gates.callPromiseAutoFulfillLive()).toBe(true);
    if (prev === undefined) delete process.env.GATE_CALL_PROMISE_AUTO_FULFILL;
    else process.env.GATE_CALL_PROMISE_AUTO_FULFILL = prev;
  });
});

describe('pure helpers: hasGroundedEvidence, commitmentRowEligible, isWdoOrTermiteRecord, isLawnServiceRecord, customerCallPhone', () => {
  test('hasGroundedEvidence accepts array or JSON string with non-blank quote and rejects empty', () => {
    expect(hasGroundedEvidence([])).toBe(false);
    expect(hasGroundedEvidence([{ quote: '   ' }])).toBe(false);
    expect(hasGroundedEvidence('not json')).toBe(false);
    expect(hasGroundedEvidence([{ quote: 'Emailing confirmation now.' }])).toBe(true);
    expect(hasGroundedEvidence(JSON.stringify([{ quote: 'Sending report by email' }]))).toBe(true);
  });

  test('commitmentRowEligible enforces strict eligibility rules including non-deadline delivery floors', () => {
    expect(commitmentRowEligible(baseRow(), CUTOFF, NOW)).toEqual({ eligible: true, reason: null });
    expect(commitmentRowEligible(baseRow({ channel: 'unknown' }), CUTOFF, NOW).eligible).toBe(true);
    expect(commitmentRowEligible(baseRow({ channel: null }), CUTOFF, NOW).eligible).toBe(true);
    expect(commitmentRowEligible(baseRow({ channel: 'sms' }), CUTOFF, NOW)).toEqual({
      eligible: false, reason: 'non_email_channel_promised',
    });
    expect(commitmentRowEligible(baseRow({ channel: 'call' }), CUTOFF, NOW)).toEqual({
      eligible: false, reason: 'non_email_channel_promised',
    });
    expect(commitmentRowEligible(baseRow({ kind: 'send_estimate' }), CUTOFF, NOW)).toEqual({
      eligible: false, reason: 'unsupported_kind',
    });
    expect(commitmentRowEligible(baseRow({ human_state: 'acknowledged' }), CUTOFF, NOW).eligible).toBe(false);
    expect(commitmentRowEligible(baseRow({ created_at: '2026-11-28T17:59:59Z' }), CUTOFF, NOW)).toEqual({
      eligible: false, reason: 'predates_cutoff',
    });
    expect(commitmentRowEligible(baseRow({ evidence: [] }), CUTOFF, NOW)).toEqual({
      eligible: false, reason: 'ungrounded_commitment',
    });
    // Future non-deadline delivery floor defers without stamping attempt
    expect(commitmentRowEligible(baseRow({ due_at: '2026-11-29T14:00:00Z', due_type: 'floor' }), CUTOFF, NOW)).toEqual({
      eligible: false, reason: 'before_promised_floor',
    });
    expect(commitmentRowEligible(baseRow({ due_at: '2026-11-29T14:00:00Z', due_type: null }), CUTOFF, NOW)).toEqual({
      eligible: false, reason: 'before_promised_floor',
    });
    // Future deadline ("send by 2 PM") or elapsed floor is eligible now
    expect(commitmentRowEligible(baseRow({ due_at: '2026-11-29T14:00:00Z', due_type: 'deadline' }), CUTOFF, NOW).eligible).toBe(true);
    expect(commitmentRowEligible(baseRow({ due_at: '2026-11-29T01:00:00Z', due_type: 'floor' }), CUTOFF, NOW).eligible).toBe(true);
  });

  test('isWdoOrTermiteRecord & isLawnServiceRecord detect excluded service lines', () => {
    expect(SAFE_PROMISE_KINDS).toEqual(['send_appointment_confirmation', 'send_report']);
    expect(isWdoOrTermiteRecord({ service_line: 'termite' })).toBe(true);
    expect(isWdoOrTermiteRecord({ service_type: 'WDO Inspection' })).toBe(true);
    expect(isWdoOrTermiteRecord({ visit_service_type: 'Sentricon Monitoring' })).toBe(true);
    expect(isWdoOrTermiteRecord({ structured_notes: { wdoReport: true } })).toBe(true);
    expect(isWdoOrTermiteRecord({ service_type: 'Quarterly Pest Control', service_line: 'pest' })).toBe(false);

    expect(isLawnServiceRecord({ service_line: 'lawn' })).toBe(true);
    expect(isLawnServiceRecord({ service_type: 'Lawn Care Program' })).toBe(true);
    expect(isLawnServiceRecord({ visit_service_type: 'Turf Fertilization' })).toBe(true);
    expect(isLawnServiceRecord({ service_type: 'Quarterly Pest Control', service_line: 'pest' })).toBe(false);
    expect(promisedReportLine({ description: 'Email WDO inspection report', evidence: [] })).toBe('termite');
    expect(promisedReportLine({ subject: 'Lawn treatment summary', evidence: [] })).toBe('lawn');
    expect(promisedReportLine({ description: 'Send mosquito report', evidence: [] })).toBe('mosquito');
    expect(promisedReportLine({ description: 'Send copy of last report', evidence: [] })).toBeNull();
  });

  test('customerCallPhone selects customer-side endpoint and never company line', () => {
    expect(customerCallPhone({ call_direction: 'inbound', from_phone: '+19415550101', to_phone: '+19415550199' })).toBe('+19415550101');
    expect(customerCallPhone({ call_direction: 'outbound-api', from_phone: '+19415550199', to_phone: '+19415550202' })).toBe('+19415550202');
  });

  test('callPromiseAutoFulfillConfigFromEnv rejects zone-less timestamps', () => {
    expect(callPromiseAutoFulfillConfigFromEnv({
      CALL_PROMISE_AUTO_FULFILL_CREATED_AFTER: '2026-11-28T18:00:00',
    }).createdAfter).toBeNull();
    expect(callPromiseAutoFulfillConfigFromEnv({
      CALL_PROMISE_AUTO_FULFILL_CREATED_AFTER: CUTOFF_ISO,
    }).createdAfter).toEqual(CUTOFF);
  });
});

describe('processCallPromiseAutoFulfillBatch', () => {
  test('returns gateOff with zero DB calls when gate is off', async () => {
    const { dbFn } = makeMockDb();
    const res = await withGate('false', () => processCallPromiseAutoFulfillBatch({ database: dbFn, now: NOW }));
    expect(res).toMatchObject({ gateOff: true, scanned: 0 });
    expect(dbFn).not.toHaveBeenCalled();
  });

  test('rejects missing or zone-less cutoff with zero DB calls', async () => {
    const { dbFn } = makeMockDb();
    const res = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: dbFn,
      now: NOW,
      config: callPromiseAutoFulfillConfigFromEnv({}),
    }));
    expect(res.cutoffProblem).toBeTruthy();
    expect(dbFn).not.toHaveBeenCalled();
  });

  test('excludes company phone numbers from DNC matching and holds true customer DNC / collections flags', async () => {
    const dncMock = makeMockDb({ candidates: [baseRow()], dncHit: { id: 'call-dnc' } });
    const sendConf = jest.fn();
    const r1 = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: dncMock.dbFn, now: NOW, sendConfirmationEmail: sendConf,
    }));
    expect(r1).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendConf).not.toHaveBeenCalled();
    const queriedDigits = dncMock.rawQueries.flatMap((q) => q.bindings);
    expect(queriedDigits).toContain('9415550101');
    expect(queriedDigits).not.toContain('9415550199');
    expect(dncMock.rawQueries[0].sql).toMatch(/CASE WHEN COALESCE\(direction, ''\) LIKE 'outbound%' THEN to_phone ELSE from_phone END/);

    const flagMock = makeMockDb({ candidates: [baseRow()], collectionsFlagHit: { id: 'flag-1' } });
    const r2 = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: flagMock.dbFn, now: NOW, sendConfirmationEmail: sendConf,
    }));
    expect(r2).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendConf).not.toHaveBeenCalled();
  });

  test('defers future floor commitment without claiming audit_log attempt', async () => {
    const { dbFn, inserts } = makeMockDb({
      candidates: [baseRow({ due_at: '2026-11-29T14:00:00Z', due_type: 'floor' })],
      upcomingVisits: [{ id: 'visit-1', scheduled_date: '2026-12-03', window_start: '09:00:00', service_type: 'Pest' }],
    });
    const sendConf = jest.fn();
    const res = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: dbFn, now: NOW, sendConfirmationEmail: sendConf,
    }));
    expect(res).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendConf).not.toHaveBeenCalled();
    expect(inserts).toHaveLength(0);
  });

  test('holds ambiguous multi-visit, WDO report, and lawn reports (preserving delivery-queue lawn fences)', async () => {
    const multiVisit = makeMockDb({
      candidates: [baseRow()],
      upcomingVisits: [
        { id: 'v1', scheduled_date: '2026-12-01', window_start: '09:00:00', service_type: 'Pest' },
        { id: 'v2', scheduled_date: '2026-12-05', window_start: '09:00:00', service_type: 'Lawn' },
      ],
    });
    const sendConf = jest.fn();
    const r1 = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: multiVisit.dbFn, now: NOW, sendConfirmationEmail: sendConf,
    }));
    expect(r1).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendConf).not.toHaveBeenCalled();

    const wdoReport = makeMockDb({
      candidates: [baseRow({ kind: 'send_report' })],
      completedReports: [{
        id: 'rep-wdo', customer_id: 'cust-1', report_view_token: 'tok-1', service_type: 'Termite Baiting',
      }],
    });
    const sendRep = jest.fn();
    const r2 = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: wdoReport.dbFn, now: NOW, sendServiceReportEmail: sendRep,
    }));
    expect(r2).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendRep).not.toHaveBeenCalled();

    const lawnReport = makeMockDb({
      candidates: [baseRow({ id: 'comm-lawn', kind: 'send_report' })],
      completedReports: [{
        id: 'rep-lawn', customer_id: 'cust-1', report_view_token: 'tok-2', service_type: 'Lawn Care', service_line: 'lawn',
      }],
    });
    const r3 = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: lawnReport.dbFn, now: NOW, sendServiceReportEmail: sendRep,
    }));
    expect(r3).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendRep).not.toHaveBeenCalled();
  });

  test('default refreshFulfillment adapter passes (database, callLogId) in canonical order', async () => {
    const spy = jest.spyOn(callCommitments, 'refreshFulfillment').mockResolvedValue({ checked: 1, fulfilled: 1 });
    try {
      const { dbFn } = makeMockDb({
        candidates: [baseRow()],
        emailProofSequence: [{ id: 'em-existing', sent_at: '2026-11-28T20:05:00Z' }],
      });
      const sendConf = jest.fn();
      const res = await withGate('true', () => processCallPromiseAutoFulfillBatch({
        database: dbFn, now: NOW, sendConfirmationEmail: sendConf,
      }));
      expect(res).toMatchObject({ scanned: 1, alreadyFulfilled: 1, fulfilled: 0 });
      expect(sendConf).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith(dbFn, 'call-1');
    } finally {
      spy.mockRestore();
    }
  });

  test('releases audit_log attempt claim when send returns temporary hold, enabling later retry', async () => {
    const { dbFn, inserts, deletes } = makeMockDb({
      candidates: [baseRow()],
      emailProofSequence: [null],
      upcomingVisits: [{ id: 'visit-99', scheduled_date: '2026-12-03', window_start: '10:00:00', service_type: 'Pest' }],
    });
    const sendConf = jest.fn(async () => ({ ok: false, held: true, reason: 'visit_on_hold' }));
    const res = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: dbFn,
      now: NOW,
      sendConfirmationEmail: sendConf,
      resolveAppointmentDayOnly: async () => ({ dayOnly: false, held: false }),
    }));
    expect(res).toMatchObject({ scanned: 1, skipped: 1, failed: 0, fulfilled: 0 });
    expect(inserts).toHaveLength(1);
    expect(deletes).toContainEqual({ table: 'audit_log' });

    const repMock = makeMockDb({
      candidates: [baseRow({ id: 'comm-rep-transient', kind: 'send_report' })],
      emailProofSequence: [null],
      completedReports: [{
        id: 'sr-99', customer_id: 'cust-1', report_view_token: 'tok-99', service_type: 'Pest', service_line: 'pest',
      }],
    });
    const sendRep = jest.fn(async () => ({ ok: false, transient: true, reason: 'prefs_unavailable' }));
    const resRep = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: repMock.dbFn, now: NOW, sendServiceReportEmail: sendRep,
    }));
    expect(resRep).toMatchObject({ scanned: 1, skipped: 1, failed: 0, fulfilled: 0 });
    expect(repMock.inserts).toHaveLength(1);
    expect(repMock.deletes).toContainEqual({ table: 'audit_log' });
  });

  test('passes dayOnly: true when confirmation qualifies for day-only promise and matches existing proof against floor & window', async () => {
    const { dbFn, wherePredicates } = makeMockDb({
      candidates: [baseRow({ due_at: '2026-11-29T01:00:00Z', due_type: 'floor' })],
      emailProofSequence: [null, { id: 'em-day-1', sent_at: '2026-11-29T02:00:05Z' }],
      upcomingVisits: [{ id: 'visit-99', scheduled_date: '2026-12-03', window_start: '10:00:00', service_type: 'Pest' }],
    });
    const sendConf = jest.fn(async () => ({ ok: true, messageId: 'em-day-1' }));
    const refreshCall = jest.fn(async () => ({}));
    const res = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: dbFn,
      now: NOW,
      sendConfirmationEmail: sendConf,
      resolveAppointmentDayOnly: async () => ({ dayOnly: true, held: false }),
      refreshCallCommitments: refreshCall,
    }));
    expect(res).toMatchObject({ scanned: 1, fulfilled: 1, failed: 0 });
    expect(sendConf).toHaveBeenCalledWith(expect.objectContaining({ dayOnly: true }));
    const emailAfter = wherePredicates.find((p) => p.table === 'email_messages' && p.col === 'sent_at' && p.op === '>');
    expect(emailAfter.val.toISOString()).toBe('2026-11-29T01:00:00.000Z');
    const emailUntil = wherePredicates.find((p) => p.table === 'email_messages' && p.col === 'sent_at' && p.op === '<=');
    expect(emailUntil.val).toBeInstanceOf(Date);
  });

  test('fulfills unique appointment confirmation via email only after logged proof', async () => {
    const { dbFn, inserts } = makeMockDb({
      candidates: [baseRow()],
      emailProofSequence: [null, { id: 'em-new-1', sent_at: '2026-11-29T02:00:05Z' }],
      upcomingVisits: [{
        id: 'visit-99',
        scheduled_date: '2026-12-03',
        window_start: '10:00:00',
        service_type: 'Quarterly Pest Control',
        status: 'confirmed',
      }],
    });
    const sendConf = jest.fn(async () => ({ ok: true, messageId: 'em-new-1' }));
    const refreshCall = jest.fn(async () => ({}));
    const res = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: dbFn,
      now: NOW,
      sendConfirmationEmail: sendConf,
      resolveAppointmentDayOnly: async () => ({ dayOnly: false, held: false }),
      refreshCallCommitments: refreshCall,
    }));
    expect(res).toMatchObject({ scanned: 1, fulfilled: 1, failed: 0 });
    expect(inserts).toContainEqual(expect.objectContaining({
      table: 'audit_log',
      row: expect.objectContaining({ action: AUDIT_ACTION_ATTEMPT, resource_id: 'comm-1' }),
    }));
    expect(sendConf).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-1',
      scheduledServiceId: 'visit-99',
      idempotencyKey: expect.stringMatching(/^appointment\.confirmation:visit-99:\d+:call_promise_comm-1$/),
      stillCurrent: expect.any(Function),
    }));
    expect(refreshCall).toHaveBeenCalledWith(dbFn, 'call-1');
  });

  test('holds WDO report promise even when only completed pest report exists, and blocks service-line mismatch or cancelled confirmation', async () => {
    const wdoPromisePestRecord = makeMockDb({
      candidates: [baseRow({
        id: 'comm-wdo-mismatch',
        kind: 'send_report',
        description: 'Send WDO inspection report',
        evidence: [{ quote: 'I will email your WDO report shortly.' }],
      })],
      completedReports: [{
        id: 'sr-pest-only',
        customer_id: 'cust-1',
        report_view_token: 'tok-pest',
        service_type: 'Quarterly Pest Control',
        service_line: 'pest',
      }],
    });
    const sendRep = jest.fn();
    const r1 = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: wdoPromisePestRecord.dbFn, now: NOW, sendServiceReportEmail: sendRep,
    }));
    expect(r1).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendRep).not.toHaveBeenCalled();

    const lineMismatch = makeMockDb({
      candidates: [baseRow({
        id: 'comm-mosq-mismatch',
        kind: 'send_report',
        description: 'Email mosquito treatment report',
        evidence: [{ quote: 'We will email your mosquito report.' }],
      })],
      completedReports: [{
        id: 'sr-pest-only',
        customer_id: 'cust-1',
        report_view_token: 'tok-pest',
        service_type: 'Quarterly Pest Control',
        service_line: 'pest',
      }],
    });
    const r2 = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: lineMismatch.dbFn, now: NOW, sendServiceReportEmail: sendRep,
    }));
    expect(r2).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendRep).not.toHaveBeenCalled();

    const cancelledReminder = makeMockDb({
      candidates: [baseRow()],
      upcomingVisits: [{ id: 'visit-cancelled', scheduled_date: '2026-12-03', window_start: '10:00:00', service_type: 'Pest', status: 'confirmed' }],
      reminderRow: { cancelled: true },
    });
    const sendConf = jest.fn();
    const r3 = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: cancelledReminder.dbFn,
      now: NOW,
      sendConfirmationEmail: sendConf,
      resolveAppointmentDayOnly: async () => ({ dayOnly: false, held: false }),
    }));
    expect(r3).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendConf).not.toHaveBeenCalled();
    expect(cancelledReminder.inserts).toHaveLength(0);
  });

  test('skips windowless visits and expired 14-day canonical windows without sending or claiming', async () => {
    const windowless = makeMockDb({
      candidates: [baseRow()],
      upcomingVisits: [{
        id: 'visit-windowless', scheduled_date: '2026-12-03', window_start: null, service_type: 'Pest',
      }],
    });
    const sendConf = jest.fn();
    const r1 = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: windowless.dbFn, now: NOW, sendConfirmationEmail: sendConf,
    }));
    expect(r1).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendConf).not.toHaveBeenCalled();
    expect(windowless.inserts).toHaveLength(0);

    const expiredMock = makeMockDb({
      candidates: [baseRow({
        created_at: '2026-11-28T20:00:00Z',
        call_created_at: '2026-11-01T15:00:00Z',
      })],
      upcomingVisits: [{
        id: 'visit-late', scheduled_date: '2026-12-03', window_start: '10:00:00', service_type: 'Pest',
      }],
    });
    const r2 = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: expiredMock.dbFn, now: NOW, sendConfirmationEmail: sendConf,
    }));
    expect(r2).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendConf).not.toHaveBeenCalled();
    expect(expiredMock.inserts).toHaveLength(0);

    // Same-day visit whose window_start (08:00 ET = 13:00Z) has already passed at now = 19:00Z
    const afternoonNow = new Date('2026-11-29T19:00:00Z');
    const pastStartMock = makeMockDb({
      candidates: [baseRow()],
      upcomingVisits: [{
        id: 'visit-morning-missed', scheduled_date: '2026-11-29', window_start: '08:00:00', service_type: 'Pest',
      }],
    });
    const r3 = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: pastStartMock.dbFn, now: afternoonNow, sendConfirmationEmail: sendConf,
    }));
    expect(r3).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0 });
    expect(sendConf).not.toHaveBeenCalled();
    expect(pastStartMock.inserts).toHaveLength(0);
  });

  test('passes direction and bridged_at into callEndedAt so mid-call email is NOT miscounted as alreadyFulfilled', async () => {
    const endSpy = jest.spyOn(callCommitments, 'callEndedAt');
    try {
      const { dbFn, wherePredicates } = makeMockDb({
        candidates: [baseRow({
          call_direction: 'inbound',
          call_created_at: '2026-11-28T19:50:00Z',
          call_bridged_at: '2026-11-28T19:51:00Z',
          call_duration_seconds: 300,
        })],
        emailProofSequence: [null],
      });
      await withGate('true', () => processCallPromiseAutoFulfillBatch({ database: dbFn, now: NOW }));
      expect(endSpy).toHaveBeenCalledWith(expect.objectContaining({
        direction: 'inbound',
        bridged_at: '2026-11-28T19:51:00Z',
        duration_seconds: 300,
      }));
      const afterPred = wherePredicates.find((p) => p.table === 'email_messages' && p.col === 'sent_at' && p.op === '>');
      expect(afterPred.val.toISOString()).toBe('2026-11-28T19:56:00.000Z');
    } finally {
      endSpy.mockRestore();
    }
  });

  test('honors appointment_confirmation / email_enabled opt-out before claiming or sending confirmation', async () => {
    const reminders = require('../services/appointment-reminders');
    const spy = jest.spyOn(reminders, 'getReminderPrefs').mockResolvedValue({
      unavailable: false,
      emailEnabled: true,
      appointmentConfirmation: false,
    });
    try {
      const { dbFn, inserts } = makeMockDb({
        candidates: [baseRow()],
        emailProofSequence: [null],
        upcomingVisits: [{ id: 'visit-optout', scheduled_date: '2026-12-03', window_start: '10:00:00', service_type: 'Pest' }],
      });
      const sendConf = jest.fn();
      const res = await withGate('true', () => processCallPromiseAutoFulfillBatch({
        database: dbFn, now: NOW, sendConfirmationEmail: sendConf,
      }));
      expect(res).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0, failed: 0 });
      expect(sendConf).not.toHaveBeenCalled();
      expect(inserts).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  test('fulfills unique non-WDO non-lawn service report via email with fresh PDF & call-scoped key suffix', async () => {
    const { dbFn } = makeMockDb({
      candidates: [baseRow({ id: 'comm-rep', kind: 'send_report' })],
      emailProofSequence: [null, { id: 'em-rep-1', sent_at: '2026-11-29T02:00:05Z' }],
      completedReports: [{
        id: 'sr-42',
        customer_id: 'cust-1',
        report_view_token: 'view-tok-42',
        service_type: 'Quarterly Pest Control',
        service_line: 'pest',
        structured_notes: {},
      }],
    });
    const sendRep = jest.fn(async () => ({ ok: true, messageId: 'em-rep-1' }));
    const refreshCall = jest.fn(async () => ({}));
    const res = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: dbFn, now: NOW, sendServiceReportEmail: sendRep, refreshCallCommitments: refreshCall,
    }));
    expect(res).toMatchObject({ scanned: 1, fulfilled: 1, failed: 0 });
    expect(sendRep).toHaveBeenCalledWith('sr-42', {
      token: 'view-tok-42',
      forceFreshPdf: true,
      idempotencyKeySuffix: 'call_promise_comm-rep',
    });
    expect(refreshCall).toHaveBeenCalledWith(dbFn, 'call-1');
  });

  test('does NOT close commitment when email send lacks logged email_messages proof', async () => {
    const { dbFn } = makeMockDb({
      candidates: [baseRow()],
      emailProofSequence: [null, null],
      upcomingVisits: [{
        id: 'visit-99', scheduled_date: '2026-12-03', window_start: '10:00:00', service_type: 'Pest',
      }],
    });
    const sendConf = jest.fn(async () => ({ ok: true, messageId: 'unlogged' }));
    const refreshCall = jest.fn(async () => ({}));
    const res = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: dbFn,
      now: NOW,
      sendConfirmationEmail: sendConf,
      resolveAppointmentDayOnly: async () => ({ dayOnly: false, held: false }),
      refreshCallCommitments: refreshCall,
    }));
    expect(res).toMatchObject({ scanned: 1, fulfilled: 0, failed: 1 });
    expect(refreshCall).not.toHaveBeenCalled();
  });

  test('holds confirmation send without claiming when day-only preference lookup is unavailable', async () => {
    const { dbFn, inserts } = makeMockDb({
      candidates: [baseRow()],
      emailProofSequence: [null],
      upcomingVisits: [{ id: 'visit-99', scheduled_date: '2026-12-03', window_start: '10:00:00', service_type: 'Pest' }],
    });
    const sendConf = jest.fn();
    const res = await withGate('true', () => processCallPromiseAutoFulfillBatch({
      database: dbFn,
      now: NOW,
      sendConfirmationEmail: sendConf,
      resolveAppointmentDayOnly: async () => ({ dayOnly: false, held: true, reason: 'preferences_unavailable' }),
    }));
    expect(res).toMatchObject({ scanned: 1, skipped: 1, fulfilled: 0, failed: 0 });
    expect(sendConf).not.toHaveBeenCalled();
    expect(inserts).toHaveLength(0);
  });
});

describe('call-commitments resolveAppointmentConfirmation channel awareness', () => {
  test('matches provider-accepted appointment.confirmation% email when channel permits email, and ignores email when channel is sms', async () => {
    const makeFakeConn = () => jest.fn((table) => {
      const q = {
        where() { return q; },
        whereIn() { return q; },
        whereNotIn() { return q; },
        modify(fn) { fn(q); return q; },
        orderBy() { return q; },
        first() {
          if (table === 'email_messages') {
            return Promise.resolve({ id: 'em-conf-77', sent_at: '2026-11-28T21:00:00Z' });
          }
          return Promise.resolve(null);
        },
      };
      return q;
    });

    const call = {
      id: 'call-77',
      created_at: '2026-11-28T19:59:00Z',
      ended_at: '2026-11-28T20:00:00Z',
      customer_id: 'cust-77',
      direction: 'inbound',
      from_phone: null,
    };

    const emailProof = await callCommitments.resolveFulfillment(
      makeFakeConn(),
      { id: 'comm-email', kind: 'send_appointment_confirmation', source: 'ai', party: 'waves', channel: 'email' },
      call,
    );
    expect(emailProof).toMatchObject({
      kind: 'email_sent',
      record_type: 'email_message',
      record_id: 'em-conf-77',
      matched_at: '2026-11-28T21:00:00Z',
    });

    const smsOnlyConn = makeFakeConn();
    const smsOnlyProof = await callCommitments.resolveFulfillment(
      smsOnlyConn,
      { id: 'comm-sms', kind: 'send_appointment_confirmation', source: 'ai', party: 'waves', channel: 'sms' },
      call,
    );
    expect(smsOnlyProof).toBeNull();
    expect(smsOnlyConn.mock.calls.map((c) => c[0])).not.toContain('email_messages');
  });
});
