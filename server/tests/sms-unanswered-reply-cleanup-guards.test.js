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
  const chain = ['from', 'join', 'leftJoin', 'where', 'whereIn', 'whereNot', 'whereNull', 'whereNotNull', 'whereRaw', 'orWhere', 'orWhereRaw', 'whereNotExists', 'orWhereExists', 'modify', 'orderBy', 'limit', 'select', 'onConflict', 'ignore', 'returning', 'forUpdate', 'insert', 'update'];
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
});
