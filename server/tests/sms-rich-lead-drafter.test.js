'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/messaging/validators/suppression', () => ({
  loadSuppressionState: jest.fn(async () => ({ suppressionLoaded: true })),
  checkSuppression: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../utils/recruiting-thread-scope', () => ({
  isRecruitingPhone: jest.fn(async () => false),
  excludeRecruitingSmsLog: jest.fn((q) => q),
}));
jest.mock('../services/sms-suggest-mode', () => ({
  lockSuggestThread: jest.fn(async () => {}),
  supersedeStaleDecision: jest.fn(async () => 1),
  HUMAN_REPLY_TYPES: ['manual', 'sms_reply', 'outbound'],
  SENT_STATUSES: ['sent', 'delivered', 'read'],
}));

const { loadSuppressionState, checkSuppression } = require('../services/messaging/validators/suppression');
const { isRecruitingPhone } = require('../utils/recruiting-thread-scope');
const { lockSuggestThread, supersedeStaleDecision } = require('../services/sms-suggest-mode');
const {
  WORKFLOW,
  etDayStartUtc,
  isLeadPhoneOptedOut,
  isInboundEligibleForRichLeadDraft,
  maybeScheduleRichLeadDraft,
  runRichLeadDraftForInbound,
  clearPendingLeadDraftTimers,
  excludeGatedRichLeadDrafts,
  verifyLeadDecisionForSend,
  isRichLeadDecisionUnusableAtFire,
  filterConvertedLeadDraft,
  suppressOverlappingEstimateClarify,
} = require('../services/sms-rich-lead-drafter');

function makeChain(result) {
  const q = {};
  const methods = ['leftJoin', 'where', 'whereNull', 'whereNotNull', 'whereIn', 'whereNot', 'whereRaw', 'andWhere', 'orWhere', 'orderBy', 'limit', 'select', 'modify', 'onConflict', 'ignore', 'returning'];
  for (const m of methods) {
    q[m] = jest.fn((arg) => { if (typeof arg === 'function') arg.call(q, q); return q; });
  }
  q.first = jest.fn(async () => (Array.isArray(result) ? (result[0] || null) : result));
  q.insert = jest.fn(() => q);
  q.update = jest.fn(() => q);
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(result).catch(reject);
  return q;
}

describe('sms-rich-lead-drafter', () => {
  let savedGate;
  let savedDebounce;

  beforeEach(() => {
    jest.clearAllMocks();
    savedGate = process.env.GATE_SMS_RICH_LEAD_DRAFTS;
    savedDebounce = process.env.SMS_RICH_LEAD_DEBOUNCE_MS;
    process.env.GATE_SMS_RICH_LEAD_DRAFTS = 'true';
    loadSuppressionState.mockResolvedValue({ suppressionLoaded: true });
    checkSuppression.mockResolvedValue({ ok: true });
    isRecruitingPhone.mockResolvedValue(false);
  });

  afterEach(() => {
    clearPendingLeadDraftTimers();
    if (savedGate === undefined) delete process.env.GATE_SMS_RICH_LEAD_DRAFTS;
    else process.env.GATE_SMS_RICH_LEAD_DRAFTS = savedGate;
    if (savedDebounce === undefined) delete process.env.SMS_RICH_LEAD_DEBOUNCE_MS;
    else process.env.SMS_RICH_LEAD_DEBOUNCE_MS = savedDebounce;
  });

  test('etDayStartUtc anchors quotas to Eastern midnight across both EST (-05:00) and EDT (-04:00)', () => {
    // 2026-12-08T01:30Z is Dec 7 8:30 PM EST -> midnight Dec 7 EST = 2026-12-07T05:00:00.000Z
    expect(etDayStartUtc(new Date('2026-12-08T01:30:00Z')).toISOString()).toBe('2026-12-07T05:00:00.000Z');
    // 2026-07-08T01:30Z is Jul 7 9:30 PM EDT -> midnight Jul 7 EDT = 2026-07-07T04:00:00.000Z
    expect(etDayStartUtc(new Date('2026-07-08T01:30:00Z')).toISOString()).toBe('2026-07-07T04:00:00.000Z');
  });

  test('isLeadPhoneOptedOut uses production suppression validators and fails closed when unavailable', async () => {
    expect(await isLeadPhoneOptedOut('+19415550142')).toBe(false);
    checkSuppression.mockResolvedValueOnce({ ok: false, code: 'OPTED_OUT' });
    expect(await isLeadPhoneOptedOut('+19415550142')).toBe(true);
    loadSuppressionState.mockResolvedValueOnce({ suppressionLoaded: false });
    expect(await isLeadPhoneOptedOut('+19415550142')).toBe(true);
  });

  test('isInboundEligibleForRichLeadDraft gates strictly on flag, lead-only, eligible hub/GBP line, and non-noise inbound', () => {
    const base = {
      customer: null, staffSender: false, smsReaction: false, courtesyOnly: false, isAiNumber: false,
      From: '+19415550142', To: '+19414910407', Body: 'We just bought a house in Sarasota and have ants.',
      smsLogEntry: { id: '11111111-1111-4111-8111-111111111111' },
    };
    expect(isInboundEligibleForRichLeadDraft(base)).toBe(true);
    expect(isInboundEligibleForRichLeadDraft({ ...base, customer: { id: 'c1' } })).toBe(false);
    expect(isInboundEligibleForRichLeadDraft({ ...base, To: '+19412838194' })).toBe(false);
    expect(isInboundEligibleForRichLeadDraft({ ...base, To: '+18559260203', isAiNumber: true })).toBe(false);
    expect(isInboundEligibleForRichLeadDraft({ ...base, smsReaction: true })).toBe(false);
    delete process.env.GATE_SMS_RICH_LEAD_DRAFTS;
    expect(isInboundEligibleForRichLeadDraft(base)).toBe(false);
  });

  test('maybeScheduleRichLeadDraft collapses rapid bursts and refuses out-of-order older callbacks', () => {
    jest.useFakeTimers();
    process.env.SMS_RICH_LEAD_DEBOUNCE_MS = '5000';
    const newer = { customer: null, From: '+19415550142', To: '+19414910407', Body: 'Ants in kitchen', smsLogEntry: { id: '22222222-2222-4222-8222-222222222222', created_at: '2026-12-08T01:00:05Z' } };
    const older = { customer: null, From: '+19415550142', To: '+19414910407', Body: 'Hi', smsLogEntry: { id: '11111111-1111-4111-8111-111111111111', created_at: '2026-12-08T01:00:01Z' } };
    expect(maybeScheduleRichLeadDraft(newer)).toBe(true);
    expect(maybeScheduleRichLeadDraft(older)).toBe(false); // out-of-order older callback MUST NOT replace newer timer
    expect(jest.getTimerCount()).toBe(1);
    clearPendingLeadDraftTimers();
    jest.useRealTimers();
  });

  test('runRichLeadDraftForInbound reserves capacity before dispatch, preserves duplicate retries, enforces caps, and never retires newer drafts on late failure', async () => {
    const smsLogId = '11111111-1111-4111-8111-111111111111';
    const leadId = '22222222-2222-4222-8222-222222222222';
    const insertedRows = [];
    const updatedPatches = [];
    const supersededIds = [];

    const makeMockDb = ({ todayRows = [], existingByKey = null, pendingRows = [], anchorAt = '2026-12-08T01:00:00Z' } = {}) => {
      let smsCall = 0;
      let adCall = 0;
      const fn = jest.fn((table) => {
        if (table === 'customers') return makeChain(null);
        if (table === 'sms_log') {
          smsCall += 1;
          const phase = ((smsCall - 1) % 3);
          if (phase === 0) return makeChain({ id: smsLogId, created_at: anchorAt });
          return makeChain(null);
        }
        if (table === 'agent_decisions as ad') return makeChain(pendingRows);
        if (table === 'agent_decisions') {
          adCall += 1;
          const ch = makeChain(adCall === 1 ? existingByKey : todayRows);
          ch.first = jest.fn(async () => existingByKey);
          ch.insert = jest.fn((row) => { insertedRows.push(row); return makeChain([{ id: 'dec-reserved-1' }]); });
          ch.whereIn = jest.fn((col, ids) => { if (col === 'id') supersededIds.push(...ids); return ch; });
          ch.update = jest.fn((patch) => { updatedPatches.push(patch); return makeChain(1); });
          return ch;
        }
        return makeChain([]);
      });
      fn.raw = jest.fn((s) => s);
      fn.transaction = jest.fn(async (cb) => cb(fn));
      return fn;
    };

    const mockBuildCtx = jest.fn(async () => ({
      blocked: false, ambiguousSharedPhone: false,
      identity: { status: 'lead', customerId: null },
      activeLine: { number: '+19414910407', label: 'GBP — Sarasota', brand: 'Waves' },
      inboundText: 'Just closed on our home in Sarasota and seeing ants.',
      primaryLeadId: leadId,
      factsBlock: 'HUGE RAW FACTS BLOB THAT MUST NOT BE STORED',
    }));
    const mockDraftFn = jest.fn(async (_ctx, opts) => {
      expect(opts.laneId).toBe('sms_rich_lead_draft');
      return {
        ok: true, draft: 'Hi, this is Waves. Congrats on the new home in Sarasota!',
        ownerContext: ['Line: GBP — Sarasota'], mismatchWarning: null,
        suggestedActions: [], sourcesUsed: ['sms', 'leads'], model: 'mock-sms-model',
      };
    });

    // Happy path: reserves drafting slot BEFORE model call, promotes to pending_review after
    const okDb = makeMockDb();
    const res = await runRichLeadDraftForInbound({
      from: '+19415550142', to: '+19414910407', smsLogId, body: 'Ants in kitchen',
      db: okDb, now: new Date('2026-12-08T01:30:00Z'),
      deps: { buildRichSmsContext: mockBuildCtx, draftRichSmsReply: mockDraftFn },
    });
    expect(res).toEqual({ published: true, decisionId: 'dec-reserved-1' });
    expect(lockSuggestThread).toHaveBeenCalledWith(okDb, '9415550142');
    expect(insertedRows[0]).toMatchObject({ workflow: WORKFLOW, status: 'drafting', customer_id: null, lead_id: leadId, idempotency_key: `${WORKFLOW}:${smsLogId}` });
    expect(insertedRows[0].input_snapshot).not.toContain('HUGE RAW FACTS BLOB');
    expect(updatedPatches.some((p) => p.status === 'pending_review' && p.model === 'mock-sms-model')).toBe(true);

    // Duplicate retry of the same inbound preserves existing draft without calling LLM or superseding
    mockDraftFn.mockClear();
    updatedPatches.length = 0;
    const retry = await runRichLeadDraftForInbound({
      from: '+19415550142', to: '+19414910407', smsLogId, body: 'Ants in kitchen',
      db: makeMockDb({ existingByKey: { id: 'dec-existing' } }), now: new Date('2026-12-08T01:30:00Z'),
      deps: { buildRichSmsContext: mockBuildCtx, draftRichSmsReply: mockDraftFn },
    });
    expect(retry).toEqual({ published: false, reason: 'already_attempted' });
    expect(mockDraftFn).not.toHaveBeenCalled();
    expect(updatedPatches).toEqual([]);

    // Per-phone cap (3 attempts/day) blocks before LLM dispatch
    const phoneCapped = await runRichLeadDraftForInbound({
      from: '+19415550142', to: '+19414910407', smsLogId, body: 'Another text',
      db: makeMockDb({ todayRows: [{ phone_key: '9415550142' }, { phone_key: '9415550142' }, { phone_key: '9415550142' }] }),
      now: new Date('2026-12-08T01:30:00Z'),
      deps: { buildRichSmsContext: mockBuildCtx, draftRichSmsReply: mockDraftFn },
    });
    expect(phoneCapped).toEqual({ published: false, reason: 'phone_daily_cap' });
    expect(mockDraftFn).not.toHaveBeenCalled();

    // Late validation failure marks reservation withheld (retaining cap usage) and MUST NOT retire a NEWER published draft
    supersededIds.length = 0;
    updatedPatches.length = 0;
    const lateFail = await runRichLeadDraftForInbound({
      from: '+19415550142', to: '+19414910407', smsLogId, body: 'Old text',
      db: makeMockDb({
        anchorAt: '2026-12-08T01:00:00Z',
        pendingRows: [
          { id: 'dec-older', inbound_at: '2026-12-08T00:50:00Z' },
          { id: 'dec-newer', inbound_at: '2026-12-08T01:05:00Z' },
        ],
      }),
      now: new Date('2026-12-08T01:30:00Z'),
      deps: { buildRichSmsContext: mockBuildCtx, draftRichSmsReply: jest.fn(async () => ({ ok: false, draft: '' })) },
    });
    expect(lateFail).toEqual({ published: false, reason: 'draft_held' });
    expect(updatedPatches.some((p) => p.status === 'withheld')).toBe(true);
    expect(supersededIds).toContain('dec-older');
    expect(supersededIds).not.toContain('dec-newer');
  });

  test('verifyLeadDecisionForSend enforces rollback, sender line match, customer conversion, intl phone mismatch, and opt-out', async () => {
    const decision = {
      id: 'dec-1', workflow: WORKFLOW, customer_id: null,
      sms_from_phone: '+19415550142', sms_to_phone: '+19414910407',
      input_snapshot: JSON.stringify({ phone_key: '9415550142', from_number: '+19414910407' }),
    };
    const noCustDb = jest.fn(() => makeChain(null));
    expect(await verifyLeadDecisionForSend({ decision, to: '+19415550142', fromNumber: '+19414910407', trustedCustomerId: null, dbi: noCustDb })).toBe(true);

    // Mismatched outbound Waves line MUST refuse
    expect(await verifyLeadDecisionForSend({ decision, to: '+19415550142', fromNumber: '+19412975749', trustedCustomerId: null, dbi: noCustDb })).toBe(false);

    // International phone sharing last 10 digits MUST fail closed
    expect(await verifyLeadDecisionForSend({ decision, to: '+529415550142', fromNumber: '+19414910407', trustedCustomerId: null, dbi: noCustDb })).toBe(false);

    // Opted-out or recruiting phone MUST fail closed
    checkSuppression.mockResolvedValueOnce({ ok: false });
    expect(await verifyLeadDecisionForSend({ decision, to: '+19415550142', fromNumber: '+19414910407', trustedCustomerId: null, dbi: noCustDb })).toBe(false);
    isRecruitingPhone.mockResolvedValueOnce(true);
    expect(await verifyLeadDecisionForSend({ decision, to: '+19415550142', fromNumber: '+19414910407', trustedCustomerId: null, dbi: noCustDb })).toBe(false);

    // Lead converted to active customer -> fail closed AND supersede stale decision
    const convertedDb = jest.fn(() => makeChain({ id: 'cust-new' }));
    expect(await verifyLeadDecisionForSend({ decision, to: '+19415550142', fromNumber: '+19414910407', trustedCustomerId: null, dbi: convertedDb })).toBe(false);
    expect(supersedeStaleDecision).toHaveBeenCalledWith(expect.objectContaining({ decisionId: 'dec-1' }));

    // Gate rollback -> fail closed immediately
    delete process.env.GATE_SMS_RICH_LEAD_DRAFTS;
    expect(await verifyLeadDecisionForSend({ decision, to: '+19415550142', fromNumber: '+19414910407', trustedCustomerId: null, dbi: noCustDb })).toBe(false);
  });

  test('isRichLeadDecisionUnusableAtFire blocks queued sends on rollback, deleted anchor, conversion, recruiting, or sender mismatch', async () => {
    const row = { workflow: WORKFLOW, sms_log_id: 's1', inbound_at: '2026-12-08T01:00:00Z', from_phone: '+19415550142', to_phone: '+19414910407', input_snapshot: JSON.stringify({ phone_key: '9415550142', from_number: '+19414910407' }) };
    const cleanDb = jest.fn((t) => (t === 'sms_log' ? makeChain({ from_phone: '+19414910407', to_phone: '+19415550142' }) : makeChain(null)));
    expect(await isRichLeadDecisionUnusableAtFire({ row, queuedSmsLogId: 'sched-1', dbi: cleanDb })).toBe(false);

    // Deleted inbound anchor (sms_log_id null) -> unusable
    expect(await isRichLeadDecisionUnusableAtFire({ row: { ...row, sms_log_id: null, inbound_at: null }, queuedSmsLogId: 'sched-1', dbi: cleanDb })).toBe(true);

    // Sender line changed on queued row -> unusable
    const wrongLineDb = jest.fn((t) => (t === 'sms_log' ? makeChain({ from_phone: '+19412975749', to_phone: '+19415550142' }) : makeChain(null)));
    expect(await isRichLeadDecisionUnusableAtFire({ row, queuedSmsLogId: 'sched-1', dbi: wrongLineDb })).toBe(true);

    // Converted customer -> unusable
    const convDb = jest.fn((t) => (t === 'customers' ? makeChain({ id: 'c1' }) : makeChain({ from_phone: '+19414910407', to_phone: '+19415550142' })));
    expect(await isRichLeadDecisionUnusableAtFire({ row, queuedSmsLogId: 'sched-1', dbi: convDb })).toBe(true);

    // Gate rolled back -> unusable
    delete process.env.GATE_SMS_RICH_LEAD_DRAFTS;
    expect(await isRichLeadDecisionUnusableAtFire({ row, queuedSmsLogId: 'sched-1', dbi: cleanDb })).toBe(true);
  });

  test('excludeGatedRichLeadDrafts, filterConvertedLeadDraft, and suppressOverlappingEstimateClarify enforce rollback and visual dedupe', async () => {
    const qOff = makeChain([]);
    delete process.env.GATE_SMS_RICH_LEAD_DRAFTS;
    excludeGatedRichLeadDrafts(qOff, 'ad');
    expect(qOff.whereRaw).toHaveBeenCalledWith('ad.workflow <> ?', [WORKFLOW]);

    process.env.GATE_SMS_RICH_LEAD_DRAFTS = 'true';
    const qOn = makeChain([]);
    excludeGatedRichLeadDrafts(qOn, 'ad');
    expect(qOn.whereRaw).not.toHaveBeenCalled();

    const row = { id: 'dec-2', workflow: WORKFLOW, input_snapshot: JSON.stringify({ phone_key: '9415550142' }) };
    const convertedDb = jest.fn(() => makeChain({ id: 'cust-1' }));
    expect(await filterConvertedLeadDraft(row, { phone: '+19415550142', customerId: '', dbi: convertedDb })).toBeNull();
    expect(supersedeStaleDecision).toHaveBeenCalledWith(expect.objectContaining({ decisionId: 'dec-2' }));

    const pending = [
      { id: 'md-1', intent: 'estimate_clarify', draftResponse: 'What is your address?' },
      { id: 'md-2', intent: 'reschedule', draftResponse: 'Happy to move Tuesday.' },
    ];
    expect(suppressOverlappingEstimateClarify(pending, { workflow: WORKFLOW }).map((d) => d.id)).toEqual(['md-2']);
    expect(suppressOverlappingEstimateClarify(pending, { workflow: 'sms_inbound_suggest' }).map((d) => d.id)).toEqual(['md-1', 'md-2']);
  });

  test('withholds dollar-bearing lead drafts and surfaces mismatchWarning into comms_lint for Agent Review card', async () => {
    const updates = [];
    let smsCall = 0;
    const makeTrx = () => {
      const fn = jest.fn((t) => {
        if (t === 'customers') return makeChain(null);
        if (t === 'sms_log') {
          smsCall += 1;
          return (smsCall % 3 === 1) ? makeChain({ id: 's-price', created_at: '2026-12-08T01:00:00Z' }) : makeChain(null);
        }
        if (t === 'agent_decisions' || t === 'agent_decisions as ad') {
          const ch = makeChain([]);
          ch.first = jest.fn(async () => null);
          ch.insert = jest.fn(() => ({ returning: jest.fn(async () => [{ id: 'dec-p' }]) }));
          ch.update = jest.fn((u) => { updates.push(u); return Promise.resolve(1); });
          return ch;
        }
        return makeChain([]);
      });
      fn.raw = jest.fn(async () => ({}));
      return fn;
    };
    const trx = makeTrx();
    const mockDb = Object.assign(jest.fn((t) => trx(t)), { transaction: jest.fn(async (cb) => cb(trx)) });
    const leadCtx = {
      blocked: false, ambiguousSharedPhone: false, identity: { status: 'lead' }, primaryLeadId: null,
      activeLine: { number: '+19414910407', label: 'Sarasota' }, inboundText: 'How much is it?', ownerContext: [],
    };
    const draftSpy = jest.fn(async () => ({
      ok: true, draft: 'Your one-time estimate is $250.00.', model: 'mock-sms-model', sourcesUsed: ['calendar', 'sms'],
    }));
    const priced = await runRichLeadDraftForInbound({
      from: '+19415550142', to: '+19414910407', smsLogId: 's-price', body: 'How much?', db: mockDb,
      deps: {
        buildRichSmsContext: jest.fn(async () => leadCtx),
        draftRichSmsReply: draftSpy,
      },
    });
    expect(priced).toEqual({ published: false, reason: 'draft_held' });
    expect(draftSpy).toHaveBeenCalledWith(leadCtx, expect.objectContaining({ laneId: 'sms_rich_lead_draft', leadAutoDraft: true }));
    const withheldPatch = updates.find((u) => u.status === 'withheld');
    expect(withheldPatch).toBeTruthy();
    expect(JSON.parse(withheldPatch.safety_flags)).toEqual(['lead_dollar_amount']);
    expect(withheldPatch.model).toBe('mock-sms-model');
    expect(withheldPatch.correction_note).toContain('lead_dollar_amount');
    expect(JSON.parse(withheldPatch.input_snapshot).sources_used).toEqual(['calendar', 'sms']);

    updates.length = 0;
    const mismatchRes = await runRichLeadDraftForInbound({
      from: '+19415550142', to: '+19414910407', smsLogId: 's-mis', body: 'Add mosquitoes too', db: mockDb,
      deps: {
        buildRichSmsContext: jest.fn(async () => leadCtx),
        draftRichSmsReply: jest.fn(async () => ({
          ok: true, draft: 'Hi, this is Waves. We can check mosquito pricing for you too.',
          mismatchWarning: 'Asked about mosquito; open quote covers pest only.', model: 'mock-sms-model',
        })),
      },
    });
    expect(mismatchRes).toEqual({ published: true, decisionId: 'dec-p' });
    const pub = updates.find((u) => u.status === 'pending_review');
    expect(JSON.parse(pub.input_snapshot).comms_lint).toEqual([
      { rule: 'service_mismatch', reason: 'Asked about mosquito; open quote covers pest only.' },
    ]);
  });
});
