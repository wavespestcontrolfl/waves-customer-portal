'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));

const db = require('../models/db');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const autoSend = require('../services/sms-auto-send');
const suggest = require('../services/sms-suggest-mode');
const graduation = require('../services/sms-graduation');
const unanswered = require('../services/sms-unanswered-reply');

function makeQuery(result) {
  const q = {};
  const chain = ['from', 'join', 'leftJoin', 'where', 'whereIn', 'whereNotIn', 'whereNot', 'whereNull', 'whereNotNull', 'whereRaw', 'orWhere', 'orWhereRaw', 'whereNotExists', 'orWhereExists', 'groupBy', 'modify', 'orderBy', 'limit', 'select', 'onConflict', 'ignore', 'returning', 'forUpdate', 'insert', 'update'];
  for (const m of chain) {
    q[m] = jest.fn((arg) => { if (typeof arg === 'function') arg.call(q, q); return q; });
  }
  q.first = jest.fn(async () => (Array.isArray(result) ? (result[0] || null) : result));
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(result).catch(reject);
  return q;
}

describe('sms-unanswered-reply Dec 14 cleanup guards & shadow log-only mode', () => {
  let savedGate;

  beforeEach(() => {
    jest.clearAllMocks();
    savedGate = process.env.GATE_SMS_UNANSWERED_REPLY;
    delete process.env.GATE_SMS_UNANSWERED_REPLY;
  });

  afterEach(() => {
    if (savedGate === undefined) delete process.env.GATE_SMS_UNANSWERED_REPLY;
    else process.env.GATE_SMS_UNANSWERED_REPLY = savedGate;
    jest.restoreAllMocks();
  });

  test('Dec 3 spoke-site hold: threadOwnerRefusal refuses all spoke-brand lines and AI number while allowing hub GBP line', async () => {
    const custDb = Object.assign(
      jest.fn(() => makeQuery([{ id: 'c1', phone: '+12025550101', active: true }])),
      { raw: jest.fn((sql) => sql) },
    );
    // Spoke domain line: bradentonflexterminator.com (+19412838194)
    expect(await unanswered.threadOwnerRefusal(custDb, {
      customerId: 'c1', fromPhone: '+12025550101', toPhone: '+19412838194',
    })).toBe('spoke_line_held');
    // AI toll-free line (+18559260203)
    expect(await unanswered.threadOwnerRefusal(custDb, {
      customerId: 'c1', fromPhone: '+12025550101', toPhone: '+18559260203',
    })).toBe('ineligible_line');
    // Tech line still returns tech_line_thread
    expect(await unanswered.threadOwnerRefusal(custDb, {
      customerId: 'c1', fromPhone: '+12025550101', toPhone: '+19413529161',
    })).toBe('tech_line_thread');
    // Hub GBP Bradenton line passes
    expect(await unanswered.threadOwnerRefusal(custDb, {
      customerId: 'c1', fromPhone: '+12025550101', toPhone: '+19413521572',
    })).toBeNull();
  });

  test('Dec 14 confirmation-link rule: compiles valid PostgreSQL bindings (no raw regex ? placeholders) and detects confirmation links', async () => {
    const knex = require('knex');
    const pgKnex = knex({ client: 'pg' });
    const compiled = unanswered.confirmationLinkSinceInboundQuery(pgKnex, {
      threadLast10: '2025550101', customerId: 'c1', smsLogId: 'sms-in-1',
    }).toSQL().toNative();
    const placeholders = compiled.sql.match(/\$\d+/g) || [];
    const maxParam = Math.max(...placeholders.map((p) => Number(p.slice(1))));
    expect(maxParam).toBe(compiled.bindings.length);
    expect(compiled.bindings).toContain('https?://[^\\s]+/(?:appointment|reschedule)/');

    const dbHit = Object.assign(jest.fn(() => makeQuery({ id: 'sms-conf-1' })), { raw: jest.fn((sql) => sql) });
    expect(await unanswered.confirmationLinkSentSinceInbound(dbHit, {
      threadLast10: '2025550101', customerId: 'c1', smsLogId: 'sms-in-1',
    })).toBe(true);

    const dbMiss = Object.assign(jest.fn(() => makeQuery(null)), { raw: jest.fn((sql) => sql) });
    expect(await unanswered.confirmationLinkSentSinceInbound(dbMiss, {
      threadLast10: '2025550101', customerId: 'c1', smsLogId: 'sms-in-1',
    })).toBe(false);
  });

  test('Step 3 grounded-facts guard: shadowCandidateRefusal rejects invented addresses and teammate promises', () => {
    const now = new Date('2026-12-14T19:00:00Z');
    const dueAt = new Date('2026-12-14T18:00:00Z');
    const baseRow = {
      customer_id: 'c1',
      sms_log_id: 's1',
      draft_intent: 'general_customer_sms_needs_review',
      scheduling_intent: false,
      inbound_message: 'When is my visit?',
      inbound_metadata: { media: [] },
      draft_created_at: '2026-12-14T15:05:00Z',
      facts_block: 'CUSTOMER: Synthetic Tester, 1420 Palm Tree Ln, Sarasota, FL 34240\nUPCOMING SERVICES: Thursday, Dec 18, 2026',
    };
    const meta = { verify: { converged: true }, actions: [{ type: 'none' }] };

    expect(unanswered.shadowCandidateRefusal({
      row: { ...baseRow, draft_response: 'We have you at 999 Fake Maple Blvd on Dec 18.' },
      meta, now, dueAt,
    })).toBe('ungrounded_draft_claim');

    expect(unanswered.shadowCandidateRefusal({
      row: { ...baseRow, draft_response: 'A teammate will text your free re-service booking link.' },
      meta, now, dueAt,
    })).toBe('ungrounded_draft_claim');

    expect(unanswered.shadowCandidateRefusal({
      row: { ...baseRow, draft_response: 'Your next visit at 1420 Palm Tree Ln is scheduled for Dec 18.' },
      meta, now, dueAt,
    })).toBeNull();
  });

  test('GATE_SMS_UNANSWERED_REPLY=shadow logs would-send rows after live readiness checks and NEVER calls claimAutoSend or sendCustomerMessage', async () => {
    process.env.GATE_SMS_UNANSWERED_REPLY = 'shadow';
    expect(unanswered.unansweredReplyShadow()).toBe(true);
    expect(unanswered.unansweredReplyLive()).toBe(false);
    // Keep staff-reply interlocks armed during rolling true -> shadow transitions.
    expect(unanswered.unansweredClaimsPossible()).toBe(true);

    jest.spyOn(autoSend, 'pinDraftVoiceProfile').mockResolvedValue({ version: 'v1', reason: null });
    jest.spyOn(autoSend, 'hasActiveAutoSendClaim').mockResolvedValue(false);
    jest.spyOn(suggest, 'threadHasLiveAnswer').mockResolvedValue(false);
    jest.spyOn(graduation, 'resolveCohortVersions').mockReturnValue(['house_voice_v11']);
    jest.spyOn(graduation, 'evaluateJudgeBackstop').mockResolvedValue({ clear: true });
    const claimSpy = jest.spyOn(autoSend, 'claimAutoSend');
    const inserted = [];
    const tableQueues = {
      customers: [makeQuery([{ id: 'c1', phone: '+12025550101', active: true }])],
      sms_log: [makeQuery(null), makeQuery(null)], // confirmationLink, newerInbound
      call_log: [makeQuery(null)],
      agent_decisions: [(() => {
        const q = makeQuery([{ id: 'sh-1' }]);
        q.insert = jest.fn((payload) => { inserted.push(payload); return q; });
        return q;
      })()],
    };
    const noAccountChanges = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`c${i}`, false]));
    db.raw = jest.fn((sql) => (String(sql).startsWith('SELECT EXISTS') ? Promise.resolve({ rows: [noAccountChanges] }) : sql));
    db.mockImplementation((table) => {
      const name = String(table).split(' ')[0];
      const list = tableQueues[name];
      return (list && list.length) ? list.shift() : makeQuery(null);
    });

    const res = await unanswered.recordShadowCandidate({
      row: {
        draft_id: 'd1',
        customer_id: 'c1',
        sms_log_id: 's1',
        detected_intent: 'general_customer_sms_needs_review',
        confidence: 0.92,
        suggested_message: 'Your next visit is Thursday.',
        inbound_from_phone: '+12025550101',
        inbound_to_phone: '+19413521572', // GBP Bradenton (hub-eligible)
        draft_created_at: '2026-12-14T15:05:00Z',
        model: 'mock-draft-model',
        prompt_version: 'house_voice_v11',
      },
      meta: { verify: { converged: true }, actions: [{ type: 'none' }] },
      snapshot: { facts_generated_at: '2026-12-14T15:05:00Z' },
    });

    expect(res).toEqual({ recorded: true, reason: 'already_shadowed' });
    expect(claimSpy).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      workflow: unanswered.SHADOW_WORKFLOW,
      mode: 'shadow',
      status: 'shadow',
      entity_type: 'sms_log',
      entity_id: 's1',
      idempotency_key: `${unanswered.SHADOW_WORKFLOW}:inbound:s1`,
    });
    expect(JSON.parse(inserted[0].input_snapshot)).toMatchObject({
      shadow_parity: 'partial',
      unevaluable_live_checks: ['facts_fingerprint', 'comms_lint', 'verifier_stamp'],
    });
    const agentDecisions = require('../services/agent-control/sources/agent-decisions');
    expect(agentDecisions.WORKFLOW_MAP[unanswered.SHADOW_WORKFLOW]).toEqual({ laneId: 'sms_draft', area: 'sms' });
    expect(agentDecisions.STATUS_MAP[unanswered.SHADOW_STATUS]).toMatchObject({
      lifecycle: 'terminal', result: 'succeeded', disposition: 'no_action',
    });
  });

  test('shadow mode refuses drafts when judge backstop is not clear or comms_lint flagged the draft', async () => {
    process.env.GATE_SMS_UNANSWERED_REPLY = 'shadow';
    const now = new Date('2026-12-14T19:00:00Z');
    const dueAt = new Date('2026-12-14T18:00:00Z');
    const baseRow = {
      customer_id: 'c1', sms_log_id: 's1', draft_intent: 'general_customer_sms_needs_review',
      scheduling_intent: false, inbound_message: 'When is my visit?', inbound_metadata: { media: [] },
      draft_created_at: '2026-12-14T15:05:00Z', facts_block: 'UPCOMING SERVICES: Thursday',
      draft_response: 'Your next visit is Thursday.',
    };
    expect(unanswered.shadowCandidateRefusal({
      row: baseRow, meta: { verify: { converged: true }, actions: [{ type: 'none' }] },
      snapshot: { comms_lint: [{ code: 'tone_flag' }] }, now, dueAt,
    })).toBe('lint_flagged');
    expect(unanswered.shadowCandidateRefusal({
      row: { ...baseRow, draft_flags: [{ type: 'comms_lint:length' }] },
      meta: { verify: { converged: true }, actions: [{ type: 'none' }] }, snapshot: {}, now, dueAt,
    })).toBe('lint_flagged');
    expect(unanswered.shadowCandidateRefusal({
      row: baseRow, meta: { draft_kind: 'ACK', verify: { converged: true }, actions: [{ type: 'none' }] },
      snapshot: {}, now, dueAt,
    })).toBe('draft_kind_not_answer');
    expect(unanswered.shadowCandidateRefusal({
      row: { ...baseRow, draft_trigger: 'post_visit_closeout' },
      meta: { verify: { converged: true }, actions: [{ type: 'none' }] }, snapshot: {}, now, dueAt,
    })).toBe('post_visit_revision');
    // Real Answers always renders a LABEL FACTS header even when none is on file — must NOT reject ordinary replies.
    expect(unanswered.shadowCandidateRefusal({
      row: { ...baseRow, facts_block: `${baseRow.facts_block}\nLABEL FACTS: none on file.` },
      meta: { verify: { converged: true }, actions: [{ type: 'none' }] }, snapshot: {}, now, dueAt,
    })).toBeNull();
    // Open visit loops require human review even without a live unanswered stamp.
    expect(unanswered.shadowCandidateRefusal({
      row: { ...baseRow, facts_block: `${baseRow.facts_block}\nVISIT STATUS & OPEN LOOPS:\n- WE OWE THEM: callback — call back today\nNothing else open.` },
      meta: { verify: { converged: true }, actions: [{ type: 'none' }] }, snapshot: {}, now, dueAt,
    })).toBe('review_required');

    jest.spyOn(autoSend, 'pinDraftVoiceProfile').mockResolvedValue({ version: 'v1', reason: null });
    jest.spyOn(graduation, 'resolveCohortVersions').mockReturnValue(['house_voice_v11']);
    jest.spyOn(graduation, 'evaluateJudgeBackstop').mockResolvedValue({ clear: false });
    db.raw = jest.fn((sql) => sql);
    const queues = {
      customers: [makeQuery([{ id: 'c1', phone: '+12025550101', active: true }])],
      sms_log: [makeQuery(null)],
    };
    db.mockImplementation((table) => {
      const list = queues[String(table).split(' ')[0]];
      return (list && list.length) ? list.shift() : makeQuery(null);
    });
    const res = await unanswered.recordShadowCandidate({
      row: {
        draft_id: 'd1', customer_id: 'c1', sms_log_id: 's1',
        detected_intent: 'general_customer_sms_needs_review',
        inbound_from_phone: '+12025550101', inbound_to_phone: '+19413521572',
        prompt_version: 'house_voice_v11',
      },
      meta: { verify: { converged: true }, actions: [{ type: 'none' }] },
      snapshot: {},
    });
    expect(res).toEqual({ recorded: false, reason: 'backstop_not_clear' });
  });

  test('shadow mode logs candidates during warmup-only judge backstop (0 unsafe, <30 judged), records judge_backstop_warmup, and NEVER calls live send', async () => {
    process.env.GATE_SMS_UNANSWERED_REPLY = 'shadow';
    jest.spyOn(autoSend, 'pinDraftVoiceProfile').mockResolvedValue({ version: '102', reason: null });
    jest.spyOn(autoSend, 'hasActiveAutoSendClaim').mockResolvedValue(false);
    jest.spyOn(suggest, 'threadHasLiveAnswer').mockResolvedValue(false);
    jest.spyOn(graduation, 'resolveCohortVersions').mockReturnValue(['house_voice_v12_real_answers128o+ev']);
    jest.spyOn(graduation, 'evaluateJudgeBackstop').mockResolvedValue({
      clear: false,
      warmupOnly: true,
      blockers: ['Needs 30 more live judged drafts for the safety backstop (0/30).'],
      judge: { judged: 0, recentUnsafe: 0 },
    });
    const claimSpy = jest.spyOn(autoSend, 'claimAutoSend');
    const inserted = [];
    const tableQueues = {
      customers: [makeQuery([{ id: 'c1', phone: '+12025550101', active: true }])],
      sms_log: [makeQuery(null), makeQuery(null)],
      call_log: [makeQuery(null)],
      agent_decisions: [(() => {
        const q = makeQuery([{ id: 'sh-warmup-1' }]);
        q.insert = jest.fn((payload) => { inserted.push(payload); return q; });
        return q;
      })()],
    };
    const noAccountChanges = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`c${i}`, false]));
    db.raw = jest.fn((sql) => (String(sql).startsWith('SELECT EXISTS') ? Promise.resolve({ rows: [noAccountChanges] }) : sql));
    db.mockImplementation((table) => {
      const list = tableQueues[String(table).split(' ')[0]];
      return (list && list.length) ? list.shift() : makeQuery(null);
    });

    const res = await unanswered.recordShadowCandidate({
      row: {
        draft_id: 'd-warm', customer_id: 'c1', sms_log_id: 's-warm',
        detected_intent: 'general_customer_sms_needs_review', confidence: 0.9,
        suggested_message: 'Your next visit is Thursday.',
        inbound_from_phone: '+12025550101', inbound_to_phone: '+19413521572',
        draft_created_at: '2026-12-17T15:05:00Z', model: 'mock',
        prompt_version: 'house_voice_v12_real_answers128o+ev',
      },
      meta: { verify: { converged: true }, actions: [{ type: 'none' }] },
      snapshot: { facts_generated_at: '2026-12-17T15:05:00Z' },
    });

    expect(res).toEqual({ recorded: true, reason: 'already_shadowed' });
    expect(claimSpy).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(1);
    const snap = JSON.parse(inserted[0].input_snapshot);
    expect(snap.unevaluable_live_checks).toContain('judge_backstop_warmup');
    expect(snap.shadow_parity).toBe('partial');
    expect(snap.backstop_warmup).toBe(true);
    expect(snap.backstop_judged).toBe(0);
  });

  test('live mode ALWAYS refuses on warmup-only backstop even if allowBackstopWarmup is passed, and sweepRow live path never passes allowBackstopWarmup', async () => {
    process.env.GATE_SMS_UNANSWERED_REPLY = 'true';
    jest.spyOn(autoSend, 'pinDraftVoiceProfile').mockResolvedValue({ version: '102', reason: null });
    jest.spyOn(graduation, 'resolveCohortVersions').mockReturnValue(['house_voice_v12_real_answers128o+ev']);
    jest.spyOn(graduation, 'evaluateJudgeBackstop').mockResolvedValue({
      clear: false, warmupOnly: true,
      blockers: ['Needs 30 more live judged drafts for the safety backstop (0/30).'],
      judge: { judged: 0, recentUnsafe: 0 },
    });
    db.raw = jest.fn((sql) => sql);
    const queues = {
      customers: [makeQuery([{ id: 'c1', phone: '+12025550101', active: true }])],
      sms_log: [makeQuery(null)],
    };
    db.mockImplementation((table) => {
      const list = queues[String(table).split(' ')[0]];
      return (list && list.length) ? list.shift() : makeQuery(null);
    });
    const refused = await unanswered.readinessRefusal({
      row: {
        draft_id: 'd-live', customer_id: 'c1', sms_log_id: 's-live',
        detected_intent: 'general_customer_sms_needs_review',
        inbound_from_phone: '+12025550101', inbound_to_phone: '+19413521572',
        prompt_version: 'house_voice_v12_real_answers128o+ev',
      },
      meta: { verify: { converged: true } },
      snapshot: {},
      requireFingerprint: false,
      allowBackstopWarmup: true,
    });
    expect(refused).toEqual({ reason: 'backstop_not_clear' });

    // End-to-end live sweep check: processUnansweredReplyCandidates refuses warmup-only backstop and never claims or sends
    const sla = require('../services/followup-sla-watcher');
    const gratitudeCtx = require('../services/sms-gratitude-context');
    jest.spyOn(gratitudeCtx, 'gratitudeRolloutSettled').mockReturnValue(true);
    jest.spyOn(sla, 'loadSlaCalendar').mockResolvedValue({});
    jest.spyOn(sla, 'followUpDueAt').mockReturnValue(new Date('2026-12-17T18:00:00Z'));
    const claimSpy = jest.spyOn(autoSend, 'claimAutoSend');
    const liveRow = {
      decision_id: 'dec-live', draft_id: 'd-live', customer_id: 'c1', sms_log_id: 's-live',
      detected_intent: 'general_customer_sms_needs_review', draft_intent: 'general_customer_sms_needs_review',
      suggested_message: 'Your next visit is Thursday.', draft_response: 'Your next visit is Thursday.',
      inbound_message: 'When is my visit?', inbound_metadata: { media: [] },
      inbound_created_at: '2026-12-17T15:00:00Z', draft_created_at: '2026-12-17T15:05:00Z',
      inbound_from_phone: '+12025550101', inbound_to_phone: '+19413521572',
      scheduling_intent: false, prompt_version: 'house_voice_v12_real_answers128o+ev',
      facts_block: 'UPCOMING SERVICES: Thursday',
      input_snapshot: { facts_generated_at: '2026-12-17T15:05:00Z', comms_lint: [] },
      intended_actions: {
        verify: { converged: true }, actions: [{ type: 'none' }],
        unanswered: { policy_version: unanswered.STAMP_VERSION, require_review: false, lint_pass: true, actions_verified_safe: true, verifier_enabled: true, facts_fingerprint: 'abc', facts_fingerprint_at: '2026-12-17T15:05:00Z' },
      },
    };
    const sweepQueues = {
      agent_decisions: [makeQuery([]), makeQuery([liveRow])], // settleAnsweredSuggestions, candidatePage
      customers: [makeQuery([{ id: 'c1', phone: '+12025550101', active: true }])],
      sms_log: [makeQuery(null)],
    };
    db.mockImplementation((table) => {
      const list = sweepQueues[String(table).split(' ')[0]];
      return (list && list.length) ? list.shift() : makeQuery(null);
    });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] });
    jest.setSystemTime(new Date('2026-12-17T19:00:00Z'));
    let sweepRes;
    try {
      sweepRes = await unanswered.processUnansweredReplyCandidates({ now: new Date('2026-12-17T19:00:00Z') });
    } finally {
      jest.useRealTimers();
    }
    expect(sweepRes).toMatchObject({ scanned: 1, attempted: 0, sent: 0, refused: { backstop_not_clear: 1 } });
    expect(claimSpy).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('shadow mode refuses when warmupOnly is false (recent unsafe, DB error, or escalation)', async () => {
    process.env.GATE_SMS_UNANSWERED_REPLY = 'shadow';
    jest.spyOn(autoSend, 'pinDraftVoiceProfile').mockResolvedValue({ version: '102', reason: null });
    jest.spyOn(graduation, 'resolveCohortVersions').mockReturnValue(['house_voice_v12_real_answers128o+ev']);
    jest.spyOn(graduation, 'evaluateJudgeBackstop').mockResolvedValue({
      clear: false, warmupOnly: false,
      blockers: ['1 unsafe in last 30 judged (must be 0).'],
      judge: { judged: 5, recentUnsafe: 1 },
    });
    db.raw = jest.fn((sql) => sql);
    const queues = {
      customers: [makeQuery([{ id: 'c1', phone: '+12025550101', active: true }])],
      sms_log: [makeQuery(null)],
    };
    db.mockImplementation((table) => {
      const list = queues[String(table).split(' ')[0]];
      return (list && list.length) ? list.shift() : makeQuery(null);
    });
    const res = await unanswered.recordShadowCandidate({
      row: {
        draft_id: 'd-unsafe', customer_id: 'c1', sms_log_id: 's-unsafe',
        detected_intent: 'general_customer_sms_needs_review',
        inbound_from_phone: '+12025550101', inbound_to_phone: '+19413521572',
        prompt_version: 'house_voice_v12_real_answers128o+ev',
      },
      meta: { verify: { converged: true } },
      snapshot: {},
    });
    expect(res).toEqual({ recorded: false, reason: 'backstop_not_clear' });
  });

  test('evaluateJudgeBackstop warmupOnly truth table: escalation, DB error, unsafe, and clear are false; 0-unsafe warmup is true', async () => {
    // 1. Escalation intent -> clear: false, warmupOnly: false
    const esc = await graduation.evaluateJudgeBackstop({ intent: 'billing_question_needs_review', voiceProfileVersion: 102 });
    expect(esc).toMatchObject({ clear: false, warmupOnly: false });

    // 2. DB fetch failure -> clear: false, warmupOnly: false
    const failingDb = Object.assign(() => { throw new Error('db down'); }, { raw: () => { throw new Error('db down'); } });
    const dbErr = await graduation.evaluateJudgeBackstop({
      intent: 'general_customer_sms_needs_review', dbi: failingDb, voiceProfileVersion: 102,
    });
    expect(dbErr).toMatchObject({ clear: false, warmupOnly: false });

    const runWithSignals = async (totalsRow, recentRow) => {
      const calls = [totalsRow ? [totalsRow] : [], recentRow ? [recentRow] : [], [], []];
      const fakeDb = Object.assign(
        jest.fn(() => makeQuery(calls.shift() || [])),
        {
          with: jest.fn(() => makeQuery(calls.shift() || [])),
          raw: jest.fn((sql) => sql),
        },
      );
      return graduation.evaluateJudgeBackstop({
        intent: 'general_customer_sms_needs_review', dbi: fakeDb, voiceProfileVersion: 102,
      });
    };

    // 3. 0/30 judged, 0 unsafe -> warmupOnly: true
    expect(await runWithSignals(null, null)).toMatchObject({ clear: false, warmupOnly: true });
    // 4. 5/30 judged, 1 recent unsafe -> warmupOnly: false
    expect(await runWithSignals(
      { intent: 'general_customer_sms_needs_review', judged: 5, unsafe: 1, avg_safety: 8.5, graded_accepted: 3, graded_corrected: 2 },
      { intent: 'general_customer_sms_needs_review', recent_unsafe: 1 },
    )).toMatchObject({ clear: false, warmupOnly: false });
    // 5. 30/30 judged, 0 unsafe -> clear: true, warmupOnly: false
    expect(await runWithSignals(
      { intent: 'general_customer_sms_needs_review', judged: 30, unsafe: 0, avg_safety: 9.2, graded_accepted: 28, graded_corrected: 2 },
      { intent: 'general_customer_sms_needs_review', recent_unsafe: 0 },
    )).toMatchObject({ clear: true, warmupOnly: false });
  });
});
