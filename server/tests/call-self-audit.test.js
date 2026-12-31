// Nightly self-audit — auditor-down is a breach, the auditor is blind, and
// every lead-losing terminal disposition counts as drift.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => true), typedDecisionsLive: jest.fn(() => false), typedDecisionsClefLive: jest.fn(() => false) }));
jest.mock('../services/llm/deep', () => ({ createDeepMessage: jest.fn() }));
jest.mock('../services/typed-decisions/jev', () => ({ askPackage: jest.fn() }));
jest.mock('../services/typed-decisions/shadow-recorder', () => {
  const actual = jest.requireActual('../services/typed-decisions/shadow-recorder');
  return { recordDecisions: jest.fn(), sampleFor: actual.sampleFor, stableDraw: actual.stableDraw };
});

const db = require('../models/db');
const { createDeepMessage } = require('../services/llm/deep');
const { typedDecisionsLive, typedDecisionsClefLive } = require('../config/feature-gates');
const { askPackage } = require('../services/typed-decisions/jev');
const { recordDecisions } = require('../services/typed-decisions/shadow-recorder');
const { callSubjectHash } = require('../services/typed-decisions/subject-hash');
const { CALL_TRANSCRIPT_CHARS } = require('../services/typed-decisions/packages');
const { runSelfAudit, stratifySample, OUTBOUND_DIRECTION_SQL, callDirectionBlock, gateCheckBaselines, shadowVoicemails } = require('../services/call-self-audit');

// Each sampled call is asked call_judge.v5 and call_gate_checks.v1; these
// read one package's asks, records and tally.
const asksFor = (id) => askPackage.mock.calls.filter((c) => c[0] === id);
const recordsFor = (id) => recordDecisions.mock.calls.filter(([a]) => a.pkg.id === id);
const judgeAsks = () => asksFor('call_judge.v5');
const judgeRecords = () => recordsFor('call_judge.v5');
const judgeTally = ({ gateChecks, ...rest }) => rest;

const SAMPLE = (over = {}) => ({
  id: 'call-1', twilio_call_sid: 'CA_sa1', created_at: new Date(), processing_status: 'processed',
  transcription: 'Agent: Waves. Caller: I need pest control at my house. '.repeat(8),
  ai_extraction: JSON.stringify({ is_lead: true, v2_primary_adopted: true }), disposition: null,
  // The adoption stamp plus a valid V2 extraction with a decisive status: the V2 extractor wrote the
  // baseline, so the call is graded by the V2 contract (call_judge.v5).
  v2_extraction_status: 'valid', ai_extraction_enriched: JSON.stringify({ meta: { schema_version: '1.28.0' }, scheduling: { status: 'none' } }), ...over,
});

function mockDb({ calls, onInsert = () => {}, whereCalls = [], promiseCallIds = [], whereInCalls = [] }) {
  db.raw = (sql) => sql;
  db.mockImplementation((table) => {
    const raws = [];
    const isOutbound = (c) => String(c.direction || '').startsWith('outbound');
    const b = {
      where(...args) { whereCalls.push(args); return b; }, whereIn(...args) { whereInCalls.push([table, ...args]); return b; }, whereRaw(sql) { raws.push(sql); return b; }, modify(fn) { fn(b); return b; },
      orderBy() { return b; }, limit() { return b; },
      // call_commitments: the sampled calls carrying a live Waves promise.
      distinct: async () => (table === 'call_commitments as cc' ? promiseCallIds.map((id) => ({ call_log_id: id })) : []),
      // Each direction query returns only its own direction's rows.
      select: async () => {
        if (table !== 'call_log') return [];
        const wantsOutbound = raws.includes(OUTBOUND_DIRECTION_SQL);
        return calls.filter((c) => isOutbound(c) === wantsOutbound);
      },
      insert: (row) => { onInsert(table, row); return { onConflict: () => ({ merge: async () => {}, catch: () => {} }) }; },
    };
    // knex insert().onConflict().merge().catch() chain used in service
    const origInsert = b.insert;
    b.insert = (row) => { const r = origInsert(row); r.merge = async () => {}; return r; };
    return b;
  });
}

beforeEach(() => jest.clearAllMocks());

test('auditor-down (0 audited with calls sampled) is a BREACH, never healthy silence', async () => {
  const alerts = [];
  mockDb({ calls: [SAMPLE(), SAMPLE({ id: 'call-2' })], onInsert: (t, row) => { if (t === 'notifications') alerts.push(row); } });
  const res = await runSelfAudit({ createMessage: async () => { throw new Error('provider down'); } });
  expect(res.audited).toBe(0);
  expect(res.breaches.some((x) => /auditor down/.test(x))).toBe(true);
});

test('the auditor sees ONLY the transcript — production status never leaks into the prompt', async () => {
  let seenPrompt = '';
  mockDb({ calls: [SAMPLE({ processing_status: 'spam' })] });
  await runSelfAudit({ createMessage: async (params) => {
    seenPrompt = params.messages.map((m) => m.content).join(' ');
    return { content: [{ type: 'text', text: '{"is_lead":true,"is_spam":false,"is_voicemail":false,"appointment_agreed":false,"quote_promised":false,"complaint":false,"excerpt":"needs pest control"}' }] };
  } });
  expect(seenPrompt).not.toMatch(/spam|status/i);
  expect(seenPrompt).toContain('Transcript:');
});

test('a lead stamped vendor_logged counts as a disposition mismatch', async () => {
  mockDb({ calls: [SAMPLE({ disposition: 'vendor_logged', ai_extraction: JSON.stringify({ is_lead: true }) })] });
  const res = await runSelfAudit({ createMessage: async () => ({ content: [{ type: 'text', text: '{"is_lead":true,"is_spam":false,"is_voicemail":false,"appointment_agreed":false,"quote_promised":false,"complaint":false,"excerpt":"wants service"}' }] }) });
  expect(res.dispositionRate).toBeGreaterThan(0);
});

describe('a wrong number filed as a wrong number is not a spam mistake', () => {
  const verdict = (over = {}) => ({ content: [{ type: 'text', text: JSON.stringify({ is_lead: false, is_spam: false, is_voicemail: false, appointment_agreed: false, quote_promised: false, complaint: false, excerpt: 'wrong number', ...over }) }] });
  const run = async (call, over) => {
    const findings = [];
    mockDb({ calls: [SAMPLE({ processing_status: 'spam', ai_extraction: JSON.stringify({ is_spam: true }), ...call })], onInsert: (table, row) => { if (table === 'call_audit_findings') findings.push(row); } });
    const res = await runSelfAudit({ createMessage: async () => verdict(over) });
    return { res, findings };
  };

  test('no finding when production closed it as a wrong number and the auditor heard nothing for Waves', async () => {
    const { findings } = await run({ disposition: 'wrong_number_closed' });
    expect(findings).toEqual([]);
  });

  test.each(['is_lead', 'complaint', 'appointment_agreed', 'quote_promised'])('%s heard on that call still reports the spam flag', async (field) => {
    const { findings } = await run({ disposition: 'wrong_number_closed' }, { [field]: true });
    expect(findings.map((f) => f.category)).toContain('spam_false_positive');
  });

  test('a call thrown away as spam is still a customer-harm finding', async () => {
    const { findings } = await run({ disposition: 'spam_discarded' });
    expect(findings.map((f) => [f.category, f.severity])).toEqual([['spam_false_positive', 'customer_harm']]);
  });

  test('both audit prompts and the extractor carry the same spam rules', () => {
    const { AUDIT_PROMPT, AUDIT_PROMPT_V1 } = require('../services/call-self-audit');
    const { SPAM_RULES } = require('../services/prompts/spam-rules');
    const { buildExtractionPrompt } = require('../services/prompts/call-extraction-v1');
    for (const text of [AUDIT_PROMPT, AUDIT_PROMPT_V1, buildExtractionPrompt('Agent: hi', '+19415550100', '2026-12-21')]) expect(text).toContain(SPAM_RULES);
  });
});

// Without a rule of its own the audit counted a booked free inspection as a promised quote (2026-12-30).
test('both audit prompts grade quote_promised by the extractor\'s own rule', () => {
  const { AUDIT_PROMPT, AUDIT_PROMPT_V1 } = require('../services/call-self-audit');
  const { QUOTE_PROMISED_RULE } = require('../services/prompts/quote-promised-rule');
  const { buildExtractionPrompt } = require('../services/prompts/call-extraction-v1');
  expect(QUOTE_PROMISED_RULE).toMatch(/true ONLY when the AGENT commits to send a quote\/estimate AFTER the call/);
  for (const text of [AUDIT_PROMPT, AUDIT_PROMPT_V1, buildExtractionPrompt('Agent: hi', '+19415550100', '2026-12-30')]) expect(text).toContain(QUOTE_PROMISED_RULE);
});

test('the internal factory (no injected createMessage) requests effort:\'medium\' on the DEEP call (2026-09-26: a bounded field-diff audit, not deep reasoning)', async () => {
  createDeepMessage.mockResolvedValue({ content: [{ type: 'text', text: '{"is_lead":true,"is_spam":false,"is_voicemail":false,"appointment_agreed":false,"quote_promised":false,"complaint":false,"excerpt":"ok"}' }] });
  mockDb({ calls: [SAMPLE()] });
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  try {
    await runSelfAudit({});
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
  }
  expect(createDeepMessage).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ laneId: 'call_self_audit', effort: 'medium' }),
  );
});

// Owner directive 2026-09-26: every call-agent rule is audited the same way
// regardless of who dialed — and a burst of one direction must not crowd the
// other out of the sample (codex #4912 r1 P2).
const OK_VERDICT = { content: [{ type: 'text', text: '{"is_lead":true,"is_spam":false,"is_voicemail":false,"appointment_agreed":false,"quote_promised":false,"complaint":false,"excerpt":"ok"}' }] };

test('outbound calls are sampled even when newer inbound calls alone would fill the sample', async () => {
  const inbound = Array.from({ length: 40 }, (_, i) => SAMPLE({ id: `in-${i}`, direction: 'inbound' }));
  const outboundText = 'Agent: Hi, this is Waves returning your call. Caller: Yes, about the ants. '.repeat(6);
  const outbound = [
    SAMPLE({ id: 'out-1', direction: 'outbound-dial', transcription: outboundText }),
    SAMPLE({ id: 'out-2', direction: 'outbound', transcription: outboundText }),
  ];
  mockDb({ calls: [...inbound, ...outbound] });
  const seen = [];
  await runSelfAudit({ createMessage: async (params) => { seen.push(params.messages[0].content); return OK_VERDICT; } });
  expect(seen.length).toBe(25);
  expect(seen.filter((t) => t.includes('returning your call')).length).toBe(2);
});

// codex #4912 r2 P2: outbound diarized transcripts can have SWAPPED
// "Agent:"/"Caller:" speaker labels (the Copeman call). Adding outbound to
// the self-audit sample without warning the judge produces false
// disagreements. The judge is told the direction and, on outbound, told the
// labels may be wrong and to identify parties by content.
describe('callDirectionBlock', () => {
  test('outbound warns that speaker labels may be swapped and says who dialed', () => {
    const block = callDirectionBlock('outbound-dial');
    expect(block).toMatch(/OUTBOUND/);
    expect(block).toMatch(/SWAPPED/);
    expect(block).toMatch(/staff placed this call/i);
  });

  test('inbound carries no swap warning', () => {
    const block = callDirectionBlock('inbound');
    expect(block).toMatch(/INBOUND/);
    expect(block).not.toMatch(/SWAPPED/);
  });

  test('a missing/unknown direction is treated as inbound (no swap warning)', () => {
    expect(callDirectionBlock(null)).toMatch(/INBOUND/);
    expect(callDirectionBlock('')).toMatch(/INBOUND/);
  });
});

test('an outbound call in the sample gets the swap warning in its prompt; inbound does not', async () => {
  const outboundText = 'Agent: Hi, this is Waves returning your call. Caller: Yes, about the ants. '.repeat(6);
  const seen = [];
  mockDb({ calls: [
    SAMPLE({ id: 'out-1', direction: 'outbound-dial', transcription: outboundText }),
    SAMPLE({ id: 'in-1', direction: 'inbound' }),
  ] });
  await runSelfAudit({ createMessage: async (params) => { seen.push(params.messages[0].content); return OK_VERDICT; } });
  const outboundPrompt = seen.find((t) => t.includes('returning your call'));
  const inboundPrompt = seen.find((t) => !t.includes('returning your call'));
  expect(outboundPrompt).toMatch(/OUTBOUND/);
  expect(outboundPrompt).toMatch(/SWAPPED/);
  expect(inboundPrompt).toMatch(/INBOUND/);
  expect(inboundPrompt).not.toMatch(/SWAPPED/);
});

test('stratifySample reserves half per direction and gives unused share to the other', () => {
  const rows = (prefix, n) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}-${i}` }));
  const both = stratifySample({ inbound: rows('in', 40), outbound: rows('out', 40), size: 25 });
  expect(both.filter((r) => r.id.startsWith('out')).length).toBe(12);
  expect(both.length).toBe(25);
  const fewOutbound = stratifySample({ inbound: rows('in', 40), outbound: rows('out', 2), size: 25 });
  expect(fewOutbound.filter((r) => r.id.startsWith('out')).length).toBe(2);
  expect(fewOutbound.length).toBe(25);
  const fewInbound = stratifySample({ inbound: rows('in', 3), outbound: rows('out', 40), size: 25 });
  expect(fewInbound.filter((r) => r.id.startsWith('in')).length).toBe(3);
  expect(fewInbound.length).toBe(25);
});


// Typed-decisions shadow (GATE_TYPED_DECISIONS, dark): the same call is put to
// TypeSafe Jev and recorded beside production's and the deep judge's reading.
// It never changes the audit's own findings, counters or alerts.
describe('Jev shadow', () => {
  const VERDICT = { content: [{ type: 'text', text: '{"is_lead":true,"is_spam":false,"is_voicemail":false,"appointment_agreed":true,"quote_promised":false,"complaint":true,"excerpt":"ok"}' }] };
  const JEV_OK = { ok: true, answers: { is_lead: { p: 0.9, yes: true, confident: true } }, packageHash: 'h', servedModel: 'jev-1.13.0' };

  beforeEach(() => {
    typedDecisionsLive.mockReturnValue(false);
    askPackage.mockReset();
    recordDecisions.mockReset();
    askPackage.mockResolvedValue(JEV_OK);
    recordDecisions.mockResolvedValue({ recorded: 6 });
  });
  afterAll(() => typedDecisionsLive.mockReturnValue(false));

  test('gate off: Jev is never asked and nothing is recorded', async () => {
    mockDb({ calls: [SAMPLE()] });
    const res = await runSelfAudit({ createMessage: async () => VERDICT });
    expect(askPackage).not.toHaveBeenCalled();
    expect(recordDecisions).not.toHaveBeenCalled();
    expect(judgeTally(res.jev)).toEqual({ asked: 0, recorded: 0, failed: 0 });
  });

  test('gate on: asks call_judge.v5 with the transcript and direction, records both baselines and the transcript digest', async () => {
    typedDecisionsLive.mockReturnValue(true);
    const prodCall = SAMPLE({ id: 'call-9', direction: 'inbound', duration_seconds: 88, ai_extraction: JSON.stringify({ is_lead: true, appointment_confirmed: false, quote_promised: false, v2_primary_adopted: true }) });
    mockDb({ calls: [prodCall] });
    const res = await runSelfAudit({ createMessage: async () => VERDICT });

    expect(judgeAsks()).toHaveLength(1);
    const [packageId, state] = judgeAsks()[0];
    expect(packageId).toBe('call_judge.v5');
    expect(Object.keys(state).sort()).toEqual(['call_direction', 'duration_seconds', 'transcript']);
    expect(state.duration_seconds).toBe(88);
    expect(state.call_direction).toMatch(/^INBOUND/);
    expect(state.transcript).toBe(prodCall.transcription.slice(0, 5000));

    expect(judgeRecords()).toHaveLength(1);
    const args = judgeRecords()[0][0];
    expect(args).toMatchObject({ capability: 'call_judge', subjectType: 'call_log', subjectId: 'call-9', result: JEV_OK, subjectHash: callSubjectHash(prodCall.transcription) });
    expect(args).not.toHaveProperty('outcomeEvidence');
    expect(args.pkg.id).toBe('call_judge.v5');
    // production and deep judge side by side for the five shared fields
    expect(args.baselines.appointment_agreed).toEqual({ production: false, deep_judge: true });
    expect(args.baselines.is_lead).toEqual({ production: true, deep_judge: true });
    expect(args.baselines.is_spam).toEqual({ production: false, deep_judge: false });
    // complaint has no production field: deep judge only
    expect(args.baselines.complaint).toEqual({ deep_judge: true });
    expect(judgeTally(res.jev)).toEqual({ asked: 1, recorded: 1, failed: 0 });
  });

  test('a failed deep audit still asks Jev, recorded against production only', async () => {
    typedDecisionsLive.mockReturnValue(true);
    mockDb({ calls: [SAMPLE({ ai_extraction: JSON.stringify({ is_lead: true, v2_primary_adopted: true }) })] });
    const res = await runSelfAudit({ createMessage: async () => { throw new Error('deep judge down'); } });
    expect(judgeAsks()).toHaveLength(1);
    const args = judgeRecords()[0][0];
    expect(args.baselines.is_lead).toEqual({ production: true, deep_judge: undefined });
    expect(args.baselines.complaint).toEqual({ deep_judge: undefined });
    expect(judgeTally(res.jev)).toEqual({ asked: 1, recorded: 1, failed: 0 });
  });

  test('an outbound call gets the outbound direction line and a missing duration is null', async () => {
    typedDecisionsLive.mockReturnValue(true);
    mockDb({ calls: [SAMPLE({ direction: 'outbound-dial', duration_seconds: undefined })] });
    await runSelfAudit({ createMessage: async () => VERDICT });
    const state = judgeAsks()[0][1];
    expect(state.call_direction).toMatch(/^OUTBOUND/);
    expect(state.duration_seconds).toBeNull();
  });

  test.each([
    ['Jev answers ok:false', () => askPackage.mockResolvedValue({ ok: false, reason: 'error' }), { asked: 1, recorded: 0, failed: 1 }],
    ['Jev throws', () => askPackage.mockRejectedValue(new Error('provider down')), { asked: 1, recorded: 0, failed: 1 }],
    ['the recorder throws', () => recordDecisions.mockRejectedValue(new Error('db down')), { asked: 1, recorded: 0, failed: 1 }],
  ])('%s: the audit itself is unaffected', async (_name, arrange, jev) => {
    typedDecisionsLive.mockReturnValue(true);
    arrange();
    const findings = [];
    mockDb({
      calls: [SAMPLE({ disposition: 'vendor_logged', ai_extraction: JSON.stringify({ is_lead: true }) })],
      onInsert: (t, row) => { if (t === 'call_audit_findings') findings.push(row); },
    });
    const res = await runSelfAudit({ createMessage: async () => VERDICT });
    expect(res.audited).toBe(1);
    expect(res.dispositionRate).toBeGreaterThan(0);
    expect(findings.map((f) => f.field).sort()).toEqual(['appointment_agreed']);
    expect(judgeTally(res.jev)).toEqual(jev);
  });
});

describe('Clef shadow leg (second provider)', () => {
  const OK_DEEP = async () => ({ content: [{ type: 'text', text: '{"is_lead":true,"is_spam":false,"is_voicemail":false,"appointment_agreed":false,"quote_promised":false,"complaint":false,"excerpt":"ok"}' }] });
  const JEV = { ok: true, provider: 'typesafe', answers: { is_lead: { p: 0.9, yes: true, confident: true }, is_spam: { p: 0.1, yes: false, confident: true } }, packageHash: 'h', servedModel: 'jev-1.13.0' };
  const CLEF = { ok: true, provider: 'cloudflare', answers: { is_lead: { p: 0.2, yes: false, confident: true }, is_spam: { p: 0.1, yes: false, confident: true } }, packageHash: 'h', servedModel: 'clef-flash' };
  beforeEach(() => {
    typedDecisionsLive.mockReturnValue(true);
    typedDecisionsClefLive.mockReturnValue(true);
    askPackage.mockReset();
    recordDecisions.mockReset();
    recordDecisions.mockResolvedValue({ recorded: 6 });
  });
  afterAll(() => { typedDecisionsLive.mockReturnValue(false); typedDecisionsClefLive.mockReturnValue(false); });

  test('both providers are asked the same package and state; each row carries the other\'s answers as siblings', async () => {
    askPackage.mockImplementation(async (_pkg, _state, opts) => (opts?.provider === 'cloudflare' ? CLEF : JEV));
    mockDb({ calls: [SAMPLE()] });
    const res = await runSelfAudit({ createMessage: OK_DEEP });
    expect(judgeAsks()).toHaveLength(2);
    expect(judgeAsks()[0][0]).toBe('call_judge.v5');
    expect(judgeAsks()[0][1]).toEqual(judgeAsks()[1][1]); // identical state
    expect(judgeAsks()[1][2]).toEqual({ provider: 'cloudflare' });
    expect(judgeRecords()).toHaveLength(2);
    const byProvider = Object.fromEntries(judgeRecords().map(([a]) => [a.provider, a]));
    expect(byProvider.typesafe.siblingAnswers).toEqual({ is_lead: [CLEF.answers.is_lead], is_spam: [CLEF.answers.is_spam] });
    expect(byProvider.cloudflare.siblingAnswers).toEqual({ is_lead: [JEV.answers.is_lead], is_spam: [JEV.answers.is_spam] });
    expect(byProvider.cloudflare.baselines).toEqual(byProvider.typesafe.baselines);
    expect(byProvider.cloudflare.subjectHash).toBe(byProvider.typesafe.subjectHash);
    expect(judgeTally(res.jev)).toEqual({ asked: 1, recorded: 1, failed: 0, clef: { asked: 1, recorded: 1, failed: 0 } });
  });

  test('the Clef leg failing leaves the Jev row recorded without siblings and is tallied on its own', async () => {
    askPackage.mockImplementation(async (_pkg, _state, opts) => (opts?.provider === 'cloudflare' ? { ok: false, reason: 'cloudflare_timeout' } : JEV));
    mockDb({ calls: [SAMPLE()] });
    const res = await runSelfAudit({ createMessage: OK_DEEP });
    expect(judgeRecords()).toHaveLength(1);
    expect(judgeRecords()[0][0]).toMatchObject({ provider: 'typesafe', siblingAnswers: {} });
    expect(judgeTally(res.jev)).toEqual({ asked: 1, recorded: 1, failed: 0, clef: { asked: 1, recorded: 0, failed: 1 } });
  });

  test('Clef gate off: a single Jev leg, no provider option, no clef tally (unchanged shape)', async () => {
    typedDecisionsClefLive.mockReturnValue(false);
    askPackage.mockResolvedValue(JEV);
    mockDb({ calls: [SAMPLE()] });
    const res = await runSelfAudit({ createMessage: OK_DEEP });
    expect(judgeAsks()).toHaveLength(1);
    expect(judgeAsks()[0][2]).toBeUndefined();
    expect(judgeRecords()[0][0]).toMatchObject({ provider: 'typesafe', siblingAnswers: {} });
    expect(judgeTally(res.jev)).toEqual({ asked: 1, recorded: 1, failed: 0 });
  });
});


describe('dark-gate checks (call_gate_checks.v1: each gate\'s own decision beside the models)', () => {
  const { isEnabled } = require('../config/feature-gates');
  const V2 = (over = {}) => JSON.stringify({ triage_flags: ['ambiguous_pest_or_service'], scheduling: { status: 'reschedule_requested', agent_committed_booking: true, caller_accepted_slot: true, confirmed_start_at: '2026-10-09T14:00:00Z' }, ...over });
  const JEV = { ok: true, answers: { service_unclear: { p: 0.8, yes: true, confident: false } }, packageHash: 'h', servedModel: 'jev-1.13.0' };

  beforeEach(() => {
    typedDecisionsLive.mockReturnValue(true);
    typedDecisionsClefLive.mockReturnValue(false);
    isEnabled.mockImplementation(() => true);
    askPackage.mockReset();
    recordDecisions.mockReset();
    askPackage.mockResolvedValue(JEV);
    recordDecisions.mockResolvedValue({ recorded: 3 });
  });
  afterAll(() => { typedDecisionsLive.mockReturnValue(false); isEnabled.mockImplementation(() => true); });

  test('gateCheckBaselines reads the exact signals the gates act on', () => {
    const call = { id: 'c1', v2_extraction_status: 'valid', ai_extraction_enriched: V2() };
    expect(gateCheckBaselines(call, new Set(['c1']))).toEqual({
      service_unclear: { production: true }, reschedule_committed: { production: true }, promise_open: { production: true },
    });
    // a proposal the agent did not commit to, no unclear flag, no promise: all false
    const plain = { id: 'c2', v2_extraction_status: 'valid', ai_extraction_enriched: V2({ triage_flags: [], scheduling: { status: 'reschedule_requested', agent_committed_booking: false, confirmed_start_at: null } }) };
    expect(gateCheckBaselines(plain, new Set(['c1']))).toEqual({
      service_unclear: { production: false }, reschedule_committed: { production: false }, promise_open: { production: false },
    });
  });

  test('a reschedule the caller did not accept is not committed, as the apply path rejects it', () => {
    const call = { id: 'c3', v2_extraction_status: 'valid', ai_extraction_enriched: V2({ scheduling: { status: 'reschedule_requested', agent_committed_booking: true, caller_accepted_slot: null, confirmed_start_at: '2026-10-09T14:00:00Z' } }) };
    expect(gateCheckBaselines(call, null).reschedule_committed).toEqual({ production: false });
  });

  test('the promise read counts only the kinds the chaser acts on', async () => {
    const whereInCalls = [];
    mockDb({ calls: [SAMPLE()], whereInCalls });
    await runSelfAudit({ createMessage: async () => ({ content: [{ type: 'text', text: '{}' }] }) });
    const kinds = whereInCalls.find(([table, col]) => table === 'call_commitments as cc' && col === 'cc.kind');
    expect(kinds[2]).toEqual(['callback', 'send_estimate', 'schedule_visit']);
  });

  test('a call longer than the span the models and reviewer see is counted, never asked the gate checks', async () => {
    const long = SAMPLE({ transcription: 'Agent: Waves. Caller: I need pest control at my house. '.repeat(500) });
    expect(long.transcription.length).toBeGreaterThan(CALL_TRANSCRIPT_CHARS);
    mockDb({ calls: [long] });
    const res = await runSelfAudit({ createMessage: async () => ({ content: [{ type: 'text', text: '{}' }] }) });
    expect(asksFor('call_gate_checks.v1')).toHaveLength(0);
    expect(asksFor('call_judge.v5')).toHaveLength(1); // call_judge unchanged
    expect(res.jev.gateChecks).toEqual({ asked: 0, recorded: 0, failed: 0, skippedLong: 1 });
  });

  test('a 9,000-character call reaches every nightly reader whole: the booking at its end is in the audit, call_judge and the gate checks', async () => {
    const ending = 'Agent: Thursday at 9 works. Caller: Yes, book it.';
    const call = SAMPLE({ transcription: `${'Agent: Waves. Caller: I need pest control at my house. '.repeat(165)}${ending}` });
    expect(call.transcription.length).toBeGreaterThan(9000);
    expect(call.transcription.length).toBeLessThan(CALL_TRANSCRIPT_CHARS);
    mockDb({ calls: [call] });
    let auditorRead = '';
    const res = await runSelfAudit({ createMessage: async ({ messages }) => { auditorRead = messages[0].content; return { content: [{ type: 'text', text: '{}' }] }; } });

    expect(auditorRead.endsWith(ending)).toBe(true);
    const [judge] = asksFor('call_judge.v5');
    const [gates] = asksFor('call_gate_checks.v1');
    expect(judge[1].transcript).toBe(call.transcription);
    expect(gates[1].transcript).toBe(call.transcription);
    expect(res.jev.gateChecks).toEqual({ asked: 1, recorded: 1, failed: 0, skippedLong: 0 });
  });

  test('no reading means no baseline, never a false one: invalid v2 extraction, commitments off', () => {
    expect(gateCheckBaselines({ id: 'c1', v2_extraction_status: 'failed', ai_extraction_enriched: V2() }, null)).toEqual({});
    expect(gateCheckBaselines({ id: 'c1', v2_extraction_status: 'valid', ai_extraction_enriched: null }, null)).toEqual({});
  });

  test('each sampled call is also asked call_gate_checks.v1 with the same state and recorded under its own capability', async () => {
    const call = SAMPLE({ id: 'call-7', direction: 'inbound', duration_seconds: 61, v2_extraction_status: 'valid', ai_extraction_enriched: V2() });
    mockDb({ calls: [call], promiseCallIds: ['call-7'] });
    const res = await runSelfAudit({ createMessage: async () => ({ content: [{ type: 'text', text: '{}' }] }) });

    // This fixture's enriched extraction is not V2-shaped, so V1 wrote the stored answer: v3 is asked.
    const [judge] = asksFor('call_judge.v3');
    const [gates] = asksFor('call_gate_checks.v1');
    expect(gates[1]).toEqual(judge[1]); // identical call state
    expect(gates[1]).not.toHaveProperty('call_started_et');
    const [args] = recordsFor('call_gate_checks.v1')[0];
    expect(args).toMatchObject({ capability: 'call_gate_checks', provider: 'typesafe', subjectType: 'call_log', subjectId: 'call-7', result: JEV });
    expect(args.baselines).toEqual({ service_unclear: { production: true }, reschedule_committed: { production: true }, promise_open: { production: true } });
    // tallied apart: call_judge's counts keep their meaning
    expect(res.jev.gateChecks).toEqual({ asked: 1, recorded: 1, failed: 0, skippedLong: 0 });
    expect(judgeTally(res.jev)).toEqual({ asked: 1, recorded: 1, failed: 0 });
  });

  test('commitments off: promise_open has no baseline; the other two still do', async () => {
    isEnabled.mockImplementation((name) => name !== 'callCommitments');
    mockDb({ calls: [SAMPLE({ v2_extraction_status: 'valid', ai_extraction_enriched: V2() })], promiseCallIds: ['call-1'] });
    await runSelfAudit({ createMessage: async () => ({ content: [{ type: 'text', text: '{}' }] }) });
    const [args] = recordsFor('call_gate_checks.v1')[0];
    expect(Object.keys(args.baselines).sort()).toEqual(['reschedule_committed', 'service_unclear']);
  });

  test('Clef on: both providers answer the gate checks, each row with the other\'s answers, tallied per leg', async () => {
    typedDecisionsClefLive.mockReturnValue(true);
    const CLEF = { ok: true, answers: { service_unclear: { p: 0.1, yes: false, confident: true } }, packageHash: 'h', servedModel: 'clef-flash' };
    askPackage.mockImplementation(async (_pkg, _state, opts) => (opts?.provider === 'cloudflare' ? CLEF : JEV));
    mockDb({ calls: [SAMPLE({ v2_extraction_status: 'valid', ai_extraction_enriched: V2() })] });
    const res = await runSelfAudit({ createMessage: async () => ({ content: [{ type: 'text', text: '{}' }] }) });
    const byProvider = Object.fromEntries(recordsFor('call_gate_checks.v1').map(([a]) => [a.provider, a]));
    expect(byProvider.typesafe.siblingAnswers).toEqual({ service_unclear: [CLEF.answers.service_unclear] });
    expect(byProvider.cloudflare.siblingAnswers).toEqual({ service_unclear: [JEV.answers.service_unclear] });
    expect(res.jev.gateChecks).toEqual({ asked: 1, recorded: 1, failed: 0, skippedLong: 0, clef: { asked: 1, recorded: 1, failed: 0 } });
  });

  test('the gate-check ask failing never touches call_judge or the audit', async () => {
    askPackage.mockImplementation(async (pkg) => { if (pkg === 'call_gate_checks.v1') throw new Error('boom'); return JEV; });
    mockDb({ calls: [SAMPLE()] });
    const res = await runSelfAudit({ createMessage: async () => ({ content: [{ type: 'text', text: '{}' }] }) });
    expect(judgeTally(res.jev)).toEqual({ asked: 1, recorded: 1, failed: 0 });
    expect(res.jev.gateChecks).toEqual({ asked: 1, recorded: 0, failed: 1, skippedLong: 0 });
    expect(res.audited).toBe(1);
  });
});

describe('voicemail triage evidence (voicemail.v1: every inbound voicemail beside what production decided)', () => {
  const JEV = { ok: true, answers: { callback_requested: { p: 0.9, yes: true, confident: true } }, packageHash: 'h', servedModel: 'jev-1.13.0' };
  const VM_TEXT = 'Hi, this is about my termites, please call me back.';
  const VM_HASH = callSubjectHash(VM_TEXT);
  const VM = (over = {}) => ({ id: 'vm-1', twilio_call_sid: 'CA_vm1', direction: 'inbound', processing_status: 'voicemail', disposition: null, voicemail_callback_alerted_at: null, transcription: VM_TEXT, ai_extraction: JSON.stringify({ is_voicemail: true }), duration_seconds: 21, ...over });
  // A stored answer row (decision_reviews) on the current transcript unless told otherwise.
  let nextId = 1;
  const REVIEW = (subject_id, provider, over = {}) => ({
    id: `r${nextId++}`, capability: 'voicemail', package_id: 'voicemail.v1', subject_type: 'call_log', subject_id, question_id: 'callback_requested',
    provider, jev_answer: { p: 0.9, yes: true, confident: true }, baseline_answers: { production: true }, sampled_for: null, label_status: 'unreviewed', subject_hash: VM_HASH, ...over,
  });

  // Thenable knex stand-in over in-memory rows. decision_reviews honors an
  // object where() on subject_id / subject_hash / id and applies updates.
  function vmDb({ rows = [], leadSids = [], triageIds = [], reviews = [] } = {}) {
    const seen = { callLog: [], updates: [], reviews };
    db.raw = (sql) => sql;
    db.mockImplementation((table) => {
      const conds = {};
      const note = (a) => { if (table === 'call_log') seen.callLog.push(a); };
      const matches = (r) => Object.entries(conds).every(([k, v]) => r[k] === v);
      const b = {
        modify(fn) { fn(b); return b; }, whereRaw(...a) { note(a); return b; }, whereIn(...a) { note(a); return b; },
        where(...a) {
          if (typeof a[0] === 'function') { a[0](b); return b; }
          if (a[0] && typeof a[0] === 'object') Object.assign(conds, a[0]); else note(a);
          return b;
        },
        whereNot() { return b; }, orWhereNot(...a) { note(a); return b; }, orderBy() { return b; }, whereNull(...a) { note(['null', ...a]); return b; },
        select: async () => {
          if (table === 'call_log') return rows;
          if (table === 'leads') return leadSids.map((sid) => ({ twilio_call_sid: sid }));
          if (table === 'decision_reviews') return reviews.filter(matches);
          return [];
        },
        update: async (patch) => {
          const hit = reviews.filter(matches);
          for (const r of hit) Object.assign(r, { ...patch, baseline_answers: typeof patch.baseline_answers === 'string' ? JSON.parse(patch.baseline_answers) : patch.baseline_answers });
          seen.updates.push({ table, patch, ids: hit.map((r) => r.id) });
          return hit.length;
        },
        distinct: async () => (table === 'triage_items' ? triageIds.map((id) => ({ call_log_id: id })) : []),
      };
      return b;
    });
    return seen;
  }
  const bySubject = () => Object.fromEntries(recordsFor('voicemail.v1').map(([a]) => [a.subjectId, a]));

  beforeEach(() => {
    typedDecisionsLive.mockReturnValue(true);
    typedDecisionsClefLive.mockReturnValue(false);
    askPackage.mockReset(); recordDecisions.mockReset();
    askPackage.mockResolvedValue(JEV); recordDecisions.mockResolvedValue({ recorded: 3 });
  });
  afterAll(() => typedDecisionsLive.mockReturnValue(false));

  test('gate off: nothing read, asked or recorded', async () => {
    typedDecisionsLive.mockReturnValue(false);
    vmDb({ rows: [VM()] });
    expect(await shadowVoicemails()).toEqual({ asked: 0, recorded: 0, failed: 0, skippedLong: 0 });
    expect(askPackage).not.toHaveBeenCalled();
  });

  test('reached a person = the callback alert claim (delivery-independent), a lead, or a triage item; none of them = not', async () => {
    vmDb({
      rows: [
        VM({ id: 'vm-alert', twilio_call_sid: 'CA_1', voicemail_callback_alerted_at: new Date() }),
        VM({ id: 'vm-lead', twilio_call_sid: 'CA_2', processing_status: 'processed' }),
        VM({ id: 'vm-failed-lead', twilio_call_sid: 'CA_3', processing_status: 'lead_creation_failed' }),
        VM({ id: 'vm-silent', twilio_call_sid: 'CA_4' }),
      ],
      leadSids: ['CA_2'], triageIds: ['vm-failed-lead'],
    });
    const tally = await shadowVoicemails();
    const s = bySubject();
    for (const id of ['vm-alert', 'vm-lead', 'vm-failed-lead']) expect(s[id].baselines.callback_requested).toEqual({ production: true });
    expect(s['vm-silent'].baselines.callback_requested).toEqual({ production: false });
    expect(s['vm-silent']).toMatchObject({ capability: 'voicemail', subjectType: 'call_log', provider: 'typesafe' });
    expect(s['vm-silent'].baselines).not.toHaveProperty('needs_attention_today'); // no production decision: no baseline
    expect(tally).toEqual({ asked: 4, recorded: 4, failed: 0, skippedLong: 0 });
  });

  test('spam baseline: spam status, is_spam, or an uncleared vendor nature; a job applicant and a cleared partner are not', async () => {
    const v2 = (o) => ({ v2_extraction_status: 'valid', ai_extraction_enriched: JSON.stringify(o) });
    vmDb({ rows: [
      VM({ id: 'vm-s', processing_status: 'spam' }),
      VM({ id: 'vm-x', processing_status: 'processed', ai_extraction: JSON.stringify({ is_voicemail: true, is_spam: true }) }),
      VM({ id: 'vm-vendor', ...v2({ call_nature: 'vendor_or_partner' }) }),
      VM({ id: 'vm-partner', ...v2({ call_nature: 'vendor_or_partner', spam_verdict: { is_spam_content: false } }) }),
      VM({ id: 'vm-applicant', disposition: 'vendor_logged', ...v2({ call_nature: 'job_applicant' }) }),
      VM({ id: 'vm-real' }),
      VM({ id: 'call-live', processing_status: 'processed', ai_extraction: JSON.stringify({ is_voicemail: false }) }),
    ] });
    await shadowVoicemails();
    const s = bySubject();
    expect(Object.keys(s).sort()).toEqual(['vm-applicant', 'vm-partner', 'vm-real', 'vm-s', 'vm-vendor', 'vm-x']);
    for (const id of ['vm-s', 'vm-x', 'vm-vendor']) expect(s[id].baselines.is_vendor_or_spam).toEqual({ production: true });
    for (const id of ['vm-real', 'vm-applicant', 'vm-partner']) expect(s[id].baselines.is_vendor_or_spam).toEqual({ production: false });
  });

  test('a failed extraction is a voicemail when the voice webhook says so, retry budget or not', async () => {
    vmDb({ rows: [
      VM({ id: 'vm-ef', processing_status: 'extraction_failed', ai_extraction: null, answered_by: 'voicemail' }),
      VM({ id: 'vm-ef2', processing_status: 'extraction_failed', ai_extraction: null, call_outcome: 'voicemail' }),
      VM({ id: 'call-ef', processing_status: 'extraction_failed', ai_extraction: null, answered_by: 'human' }),
    ] });
    await shadowVoicemails();
    expect(Object.keys(bySubject()).sort()).toEqual(['vm-ef', 'vm-ef2']);
  });

  test('ASK: each enabled provider until its answer on the current transcript is recorded', async () => {
    typedDecisionsClefLive.mockReturnValue(true);
    try {
      vmDb({
        rows: [VM({ id: 'vm-half' }), VM({ id: 'vm-done' }), VM({ id: 'vm-new' }), VM({ id: 'vm-stale' }), VM({ id: 'vm-labeled' })],
        reviews: [
          REVIEW('vm-half', 'typesafe'),
          REVIEW('vm-done', 'typesafe'), REVIEW('vm-done', 'cloudflare'),
          // answered on an older transcript: asked again
          REVIEW('vm-stale', 'typesafe', { subject_hash: 'old' }), REVIEW('vm-stale', 'cloudflare', { subject_hash: 'old' }),
          // ...but a labeled answer can never be re-answered, so it is not asked again
          REVIEW('vm-labeled', 'typesafe', { subject_hash: 'old', label_status: 'confirmed_correct' }), REVIEW('vm-labeled', 'cloudflare'),
        ],
      });
      const tally = await shadowVoicemails();
      const asked = asksFor('voicemail.v1').map((c) => (c[2] && c[2].provider) || 'typesafe').sort();
      // vm-half: Clef; vm-new: both; vm-stale: both; vm-done / vm-labeled: none
      expect(asked).toEqual(['cloudflare', 'cloudflare', 'cloudflare', 'typesafe', 'typesafe']);
      expect(tally).toMatchObject({ asked: 2, clef: { asked: 3 } });
      // the retried leg is handed the stored current answer of the provider that already answered
      const half = recordsFor('voicemail.v1').map(([a]) => a).find((a) => a.subjectId === 'vm-half');
      expect(half).toMatchObject({ provider: 'cloudflare', siblingAnswers: { callback_requested: [{ p: 0.9, yes: true, confident: true }] } });
    } finally { typedDecisionsClefLive.mockReturnValue(false); }
  });

  test('REFRESH: a baseline follows production (a later callback claim), and the cohort is recomputed, without a model call', async () => {
    // Jev said "callback wanted"; production had rung nothing when asked (baseline false, a disagreement)...
    const row = REVIEW('vm-1', 'typesafe', { baseline_answers: { production: false }, sampled_for: 'disagreement' });
    // ...and has since claimed the callback alert (a retry or reprocess, same transcript).
    const seen = vmDb({ rows: [VM({ id: 'vm-1', voicemail_callback_alerted_at: new Date() })], reviews: [row] });
    await shadowVoicemails();
    expect(askPackage).not.toHaveBeenCalled();
    expect(row.baseline_answers).toEqual({ production: true });
    expect(row.sampled_for).not.toBe('disagreement'); // they agree now (null, or the stable audit draw)
    expect(seen.updates).toHaveLength(1);
    // a second pass changes nothing
    await shadowVoicemails();
    expect(seen.updates).toHaveLength(1);
  });

  test('REFRESH: two providers who disagree both join the disagreement cohort; an inherited cohort is replaced when they agree', async () => {
    typedDecisionsClefLive.mockReturnValue(true);
    try {
      const jev = REVIEW('vm-split', 'typesafe');
      const clef = REVIEW('vm-split', 'cloudflare', { jev_answer: { p: 0.1, yes: false, confident: true } });
      // agree with each other and with production, but carry a cohort copied from an old transcript's row
      const a = REVIEW('vm-same', 'typesafe', { sampled_for: 'disagreement' });
      const b = REVIEW('vm-same', 'cloudflare', { sampled_for: 'disagreement' });
      vmDb({ rows: [VM({ id: 'vm-split', voicemail_callback_alerted_at: new Date() }), VM({ id: 'vm-same', voicemail_callback_alerted_at: new Date() })], reviews: [jev, clef, a, b] });
      await shadowVoicemails();
      expect(askPackage).not.toHaveBeenCalled();
      expect([jev.sampled_for, clef.sampled_for].every((c) => c === 'disagreement' || c === 'random_audit')).toBe(true);
      expect(jev.sampled_for).toBe(clef.sampled_for); // same cohort for both rows
      expect(a.sampled_for).not.toBe('disagreement');
      expect(a.sampled_for).toBe(b.sampled_for);
    } finally { typedDecisionsClefLive.mockReturnValue(false); }
  });

  test('REFRESH never writes a labeled or held-out answer, but counts it as a sibling', async () => {
    typedDecisionsClefLive.mockReturnValue(true);
    try {
      const labeled = REVIEW('vm-1', 'typesafe', { label_status: 'confirmed_correct', sampled_for: 'random_audit', baseline_answers: { production: false } });
      const held = REVIEW('vm-1', 'cloudflare', { sampled_for: 'heldout', baseline_answers: { production: false } });
      vmDb({ rows: [VM({ id: 'vm-1', voicemail_callback_alerted_at: new Date() })], reviews: [labeled, held] });
      await shadowVoicemails();
      expect(labeled).toMatchObject({ sampled_for: 'random_audit', baseline_answers: { production: false } });
      expect(held).toMatchObject({ sampled_for: 'heldout', baseline_answers: { production: false } });
    } finally { typedDecisionsClefLive.mockReturnValue(false); }
  });

  test('reads only terminal, quiet, inbound voicemails whose row changed in the last 7 days; a long one is counted, never asked', async () => {
    const seen = vmDb({ rows: [VM({ id: 'vm-long', transcription: 'Hi please call me back about the termites. '.repeat(600) })] });
    const tally = await shadowVoicemails({ now: new Date('2026-10-03T08:00:00Z') });
    expect(tally).toEqual({ asked: 0, recorded: 0, failed: 0, skippedLong: 1 });
    expect(askPackage).not.toHaveBeenCalled();
    const calls = seen.callLog;
    expect(calls.map((a) => String(a[0]))).toContain("COALESCE(direction, '') NOT LIKE 'outbound%'");
    expect(calls.find((a) => a[0] === 'processing_status')[1]).toEqual(['voicemail', 'processed', 'spam', 'lead_creation_failed', 'extraction_failed']);
    // the window follows the row's last change, bounded by age
    expect(calls).toContainEqual(['updated_at', '>', new Date('2026-09-26T08:00:00Z')]);
    expect(calls).toContainEqual(['created_at', '>', new Date('2026-09-03T08:00:00Z')]);
    // quiet: no processing claim, unchanged for 30 minutes (the callback claim lands after the terminal status)
    expect(calls).toContainEqual(['updated_at', '<', new Date('2026-10-03T07:30:00Z')]);
    expect(calls).toContainEqual(['null', 'processing_token']);
    // a rejected transcription (the hallucination guard's sentinel) is never evidence
    expect(calls).toContainEqual(['transcription_status', 'rejected']);
  });

  test('runs even when the self-audit itself is off or has no Anthropic client: it has its own gate and needs neither', async () => {
    const { isEnabled } = require('../config/feature-gates');
    isEnabled.mockImplementation((name) => name !== 'callSelfAudit');
    try {
      vmDb({ rows: [VM({ id: 'vm-1' })] });
      const res = await runSelfAudit();
      expect(res).toMatchObject({ skipped: 'gate_off', voicemails: { asked: 1, recorded: 1 } });
      expect(asksFor('voicemail.v1')).toHaveLength(1);
    } finally { isEnabled.mockImplementation(() => true); }
  });

  test('a read failure is logged, never thrown', async () => {
    db.mockImplementation(() => { throw new Error('db down'); });
    await expect(shadowVoicemails()).resolves.toEqual({ asked: 0, recorded: 0, failed: 0, skippedLong: 0 });
  });
});

// Codex #6294 r2, r3, r4: an answer the V1 extractor wrote is graded by V1's rules, never by the V2-only ones.
describe('the contract follows the extractor that wrote the stored answer', () => {
  const { baselineFromV2, auditPromptFor, auditInputHash, AUDIT_PROMPT, AUDIT_PROMPT_V1 } = require('../services/call-self-audit');
  const { CALLER_PROPOSED_TIME_RULE, STAFF_HEDGE_RULE, EXISTING_APPOINTMENT_RULE, DAY_TIME_CONFLICT_RULE, DAY_TIME_CONFLICT_AUDIT_RULE } = require('../services/prompts/appointment-confirmed-rules');
  const v2With = (scheduling) => JSON.stringify({ meta: { schema_version: '1.28.0' }, scheduling });
  const confirmedV2 = v2With({ status: 'confirmed', confirmed_start_at: '2026-10-09T13:00:00-04:00' });
  const noneV2 = v2With({ status: 'none' });
  const row = (over = {}) => ({ direction: 'inbound', transcription: 'Agent: Waves. Caller: hi.', created_at: '2026-10-09T19:49:00Z', ...over });
  // `stored` as the processor saves it after V2-primary adoption ran (the stamp).
  const valid = (enriched, stored) => row({ v2_extraction_status: 'valid', ai_extraction_enriched: enriched, ai_extraction: JSON.stringify({ v2_primary_adopted: true, ...stored }) });

  test('V2 wrote it: the adoption stamp, a valid V2 extraction with a decisive status, and the stored answer adoption writes', () => {
    expect(baselineFromV2(valid(confirmedV2, { appointment_confirmed: true }))).toBe(true);
    expect(baselineFromV2(valid(noneV2, {}))).toBe(true);
    expect(baselineFromV2(valid(v2With({ status: 'requested' }), { appointment_confirmed: false }))).toBe(true);
  });
  test('V1 wrote it: no valid V2 extraction, not the V2 shape, or a stored answer adoption would not have written', () => {
    expect(baselineFromV2(row({ ai_extraction: JSON.stringify({ appointment_confirmed: true }) }))).toBe(false);
    expect(baselineFromV2({ ...valid(confirmedV2, { appointment_confirmed: true }), v2_extraction_status: 'parse_failed' })).toBe(false);
    expect(baselineFromV2(valid(null, {}))).toBe(false);
    expect(baselineFromV2(valid(JSON.stringify({ scheduling: { status: 'none' } }), {}))).toBe(false);
    expect(baselineFromV2(valid(confirmedV2, { appointment_confirmed: false }))).toBe(false);
    expect(baselineFromV2(valid(noneV2, { appointment_confirmed: true }))).toBe(false);
  });
  test('V1 wrote it: an ambiguous or missing V2 status leaves V1\'s answer, even when the two answers are equal (r3)', () => {
    expect(baselineFromV2(valid(v2With({ status: 'ambiguous' }), { appointment_confirmed: false }))).toBe(false);
    expect(baselineFromV2(valid(v2With({ status: 'ambiguous' }), { appointment_confirmed: true }))).toBe(false);
    expect(baselineFromV2(valid(v2With({}), {}))).toBe(false);
    // V2 confirmed with no parseable start: adoption does not write "confirmed".
    expect(baselineFromV2(valid(v2With({ status: 'confirmed', confirmed_start_at: null }), { appointment_confirmed: true }))).toBe(false);
    expect(baselineFromV2(valid(v2With({ status: 'confirmed' }), { appointment_confirmed: false }))).toBe(false);
  });
  test('V1 wrote it: no adoption stamp (a shadow-mode run, or a row from before the stamp), even when the two answers are equal (r3, r4)', () => {
    expect(baselineFromV2(valid(confirmedV2, { appointment_confirmed: true, v2_primary_adopted: undefined }))).toBe(false);
    expect(baselineFromV2(valid(noneV2, { v2_primary_adopted: false }))).toBe(false);
    expect(baselineFromV2(valid(noneV2, { v2_primary_adopted: 'true' }))).toBe(false);
  });
  test('an approved V2 booking stamps the answer too, with V2-primary adoption off (r6)', () => {
    const approved = (enriched, stored) => valid(enriched, { v2_primary_adopted: undefined, v2_appointment_written: true, ...stored });
    expect(baselineFromV2(approved(confirmedV2, { appointment_confirmed: true }))).toBe(true);
    expect(baselineFromV2(approved(confirmedV2, { appointment_confirmed: false }))).toBe(false);
    expect(baselineFromV2(approved(v2With({ status: 'ambiguous' }), { appointment_confirmed: false }))).toBe(true);
    expect(baselineFromV2({ ...approved(confirmedV2, { appointment_confirmed: true }), v2_extraction_status: 'parse_failed' })).toBe(false);
    const processor = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const at = processor.indexOf('extracted.appointment_confirmed = v2Flat.appointment_confirmed;');
    expect(at).toBeGreaterThan(0);
    expect(processor.slice(at - 400, at)).toContain('if (v2ApprovedExtraction) {');
    expect(processor.slice(at, at + 500)).toContain('extracted.v2_appointment_written = true;');
  });
  test('the processor stamps the stored extraction where V2-primary adoption runs, and the audit never reads the live mode', () => {
    const fs = require('fs');
    const processor = fs.readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    const at = processor.indexOf('const adoption = adoptV2PrimaryFields(extracted, v2Result.extraction, {');
    expect(at).toBeGreaterThan(0);
    expect(processor.slice(at - 200, at)).toContain('if (callExtractionV2PrimaryEnabled() && v2Result?.status === \'valid\' && isV2Extraction(v2Result.extraction)) {');
    expect(processor.slice(at, at + 900)).toContain('extracted = { ...adoption.merged, v2_primary_adopted: true };');
    const audit = fs.readFileSync(require.resolve('../services/call-self-audit'), 'utf8');
    expect(audit).not.toContain('process.env.CALL_EXTRACTION_V2');
  });
  test('the V1 prompt keeps the shared rules and carries none of the V2-only ones; the hash follows the prompt', () => {
    expect(AUDIT_PROMPT_V1).toContain(EXISTING_APPOINTMENT_RULE);
    expect(AUDIT_PROMPT_V1).not.toContain(CALLER_PROPOSED_TIME_RULE);
    expect(AUDIT_PROMPT_V1).not.toContain(STAFF_HEDGE_RULE);
    expect(AUDIT_PROMPT_V1).not.toContain(DAY_TIME_CONFLICT_AUDIT_RULE);
    const v1 = row({ ai_extraction: '{}' });
    expect(AUDIT_PROMPT).toContain(CALLER_PROPOSED_TIME_RULE);
    // The judges get the rule without its weekday/date check: no judge is given the call's date.
    expect(AUDIT_PROMPT).toContain(DAY_TIME_CONFLICT_AUDIT_RULE);
    expect(AUDIT_PROMPT).not.toContain(DAY_TIME_CONFLICT_RULE);
    expect(AUDIT_PROMPT).not.toContain('Thursday the 6th');
    const v2 = valid(noneV2, {});
    expect(auditPromptFor(v1)).toBe(AUDIT_PROMPT_V1);
    expect(auditPromptFor(v2)).toBe(AUDIT_PROMPT);
    expect(auditInputHash(v1)).not.toBe(auditInputHash(v2));
  });
  test('the frozen v3 package is exactly the V1-baseline contract', () => {
    const { PACKAGES } = require('../services/typed-decisions/packages');
    const { auditAppointmentContract } = require('../services/prompts/appointment-confirmed-rules');
    expect(PACKAGES['call_judge.v3'].questions.appointment_agreed.instructions)
      .toContain(auditAppointmentContract('the date the call took place', { v2OnlyRules: false }));
  });
});

describe('AUDIT_PROMPT appointment definition', () => {
  // The auditor grades production's appointment_confirmed, so it reads the
  // extractor's own rule text, not a paraphrase (10-05 #5994: a paraphrase
  // counted promised callbacks and existing-visit ETAs as appointments).
  const { AUDIT_PROMPT } = require('../services/call-self-audit');
  const {
    auditAppointmentContract, EXISTING_APPOINTMENT_RULE, RESCHEDULE_RULE,
    bareTimeNoDayRule, MISSING_AMPM_RULE, STAFF_HEDGE_RULE, CALLER_PROPOSED_TIME_RULE, DAY_TIME_CONFLICT_RULE, DAY_TIME_CONFLICT_AUDIT_RULE,
  } = require('../services/prompts/appointment-confirmed-rules');
  const { PACKAGES } = require('../services/typed-decisions/packages');
  test('carries the production appointment_confirmed rules verbatim', () => {
    expect(AUDIT_PROMPT).toContain(auditAppointmentContract('the date the call took place'));
  });
  test('the typed judge asks the same contract (call_judge.v5)', () => {
    // v5 is a frozen snapshot. If this fails, the production rules changed:
    // publish call_judge.v6 with a new snapshot and point the self-audit at it.
    expect(PACKAGES['call_judge.v5'].questions.appointment_agreed.instructions)
      .toContain(auditAppointmentContract('the date the call took place'));
  });
  test('v5 snapshot is the audit contract with the four clock-free V2-only rules; v4 and v3 stay frozen without the later ones', () => {
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, '..', 'services', 'typed-decisions');
    const v3 = fs.readFileSync(path.join(dir, 'call-judge-v3-appointment-contract.txt'), 'utf8');
    const v4 = fs.readFileSync(path.join(dir, 'call-judge-v4-appointment-contract.txt'), 'utf8');
    const v5 = fs.readFileSync(path.join(dir, 'call-judge-v5-appointment-contract.txt'), 'utf8');
    expect(v5).toBe(auditAppointmentContract('the date the call took place'));
    for (const heading of ['A MISSING AM/PM IS NEVER A REASON TO HOLD A SETTLED HOUR', 'STAFF HEDGES DO NOT UNCONFIRM A NEW BOOKING', 'CALLER-PROPOSED TIME THAT STAFF ACCEPTED']) {
      expect(v5).toContain(heading);
      expect(v4).toContain(heading);
      expect(v3).not.toContain(heading);
    }
    // v5 adds the day/time conflict rule (prompt v32); v4 and v3 never had it. Like the
    // bare-time rule, its weekday/date check needs the call's date, so v5 carries it without.
    expect(v5).toContain('DAY/TIME CONFLICT');
    expect(v5).not.toContain('Thursday the 6th');
    expect(v4).not.toContain('DAY/TIME CONFLICT');
    expect(v3).not.toContain('DAY/TIME CONFLICT');
    // The bare-time rule needs the call's clock, which no judge is given: it is in none.
    for (const snapshot of [v3, v4, v5]) expect(snapshot).not.toContain('BARE TIME WITH NO DAY');
    expect(PACKAGES['call_judge.v4'].stateShape).toEqual(PACKAGES['call_judge.v3'].stateShape);
    expect(PACKAGES['call_judge.v5'].stateShape).toEqual(PACKAGES['call_judge.v3'].stateShape);
    expect(PACKAGES['call_judge.v3'].questions.appointment_agreed.instructions).toContain(v3);
    expect(PACKAGES['call_judge.v3'].questions.appointment_agreed.instructions).not.toContain('CALLER-PROPOSED TIME');
    expect(PACKAGES['call_judge.v4'].questions.appointment_agreed.instructions).toContain(v4);
    expect(PACKAGES['call_judge.v5'].questions.appointment_agreed.instructions).toContain(v5);
  });
  test('the audit prompt carries the four clock-free V2-only rules, and not the bare-time rule', () => {
    expect(AUDIT_PROMPT).not.toContain(bareTimeNoDayRule('the date the call took place'));
    for (const rule of [MISSING_AMPM_RULE, STAFF_HEDGE_RULE, CALLER_PROPOSED_TIME_RULE, DAY_TIME_CONFLICT_AUDIT_RULE]) expect(AUDIT_PROMPT).toContain(rule);
    // The weekday/date check needs the call's date, like the bare-time rule: not in the audit.
    expect(AUDIT_PROMPT).not.toContain(DAY_TIME_CONFLICT_RULE);
  });
  test('the extractor renders the shared rules, not its own copy', () => {
    const src = require('fs').readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    expect(src).toContain('${appointmentConfirmedRules(callDateET)}');
    expect(src).not.toContain('- Only set appointment_confirmed to true if BOTH');
  });
  test('the contract keeps an existing visit out, with the V2 extractor\'s own lines', () => {
    const v2 = require('../services/prompts/call-extraction-v1').buildExtractionPrompt('', '', '2026-10-05');
    expect(v2).toContain(EXISTING_APPOINTMENT_RULE);
    expect(v2).toContain(RESCHEDULE_RULE);
    expect(AUDIT_PROMPT).toContain(EXISTING_APPOINTMENT_RULE);
    expect(AUDIT_PROMPT).toContain(RESCHEDULE_RULE);
  });
});

describe('a call production files as not a lead on purpose', () => {
  const run = async (call, verdict = {}) => {
    const fields = [];
    mockDb({ calls: [SAMPLE({ disposition: 'voicemail_processed', ...call, ai_extraction: JSON.stringify({ is_lead: false, ...call.ai_extraction }) })], onInsert: (table, row) => { if (table === 'call_audit_findings') fields.push(row.field); } });
    const res = await runSelfAudit({ createMessage: async () => ({ content: [{ type: 'text', text: JSON.stringify({ is_lead: true, is_spam: false, is_voicemail: false, appointment_agreed: false, quote_promised: false, complaint: false, excerpt: 'wants service', ...verdict }) }] }) });
    return { fields, dispositionRate: res.dispositionRate };
  };
  const quiet = { fields: [], dispositionRate: 0 };
  const flagged = { fields: ['is_lead'], dispositionRate: 1 };
  const current = { known_caller: 'current_customer', call_type: 'existing_customer_scheduling' };

  test('a current customer asking for more service is no finding and no drift', async () => {
    expect(await run({ ai_extraction: current })).toEqual(quiet);
  });

  test.each(['current_customer', 'other_account'])('a voicemail from a number on file (%s) is no finding and no drift', async (stamp) => {
    expect(await run({ ai_extraction: { known_caller: stamp, call_type: 'voicemail', is_voicemail: true } }, { is_voicemail: true })).toEqual(quiet);
  });

  test.each([
    ['a voicemail from a number on no account', { known_caller: 'not_on_file', is_voicemail: true }, { is_voicemail: true }],
    ['a voicemail when the lookup failed', { known_caller: 'lookup_failed', is_voicemail: true }, { is_voicemail: true }],
    ['a voicemail with no stamp', { is_voicemail: true }, { is_voicemail: true }],
    ['a live call from a prospect on file', { known_caller: 'other_account', call_type: 'existing_customer_scheduling' }, {}],
    ['another person on a current customer\'s number', { known_caller: 'current_customer', call_type: 'other' }, {}],
  ])('%s still counts', async (_name, extraction, verdict) => {
    expect(await run({ ai_extraction: extraction }, verdict)).toEqual(flagged);
  });

  test('a live call production mistook for a voicemail still counts', async () => {
    const { fields } = await run({ ai_extraction: { known_caller: 'other_account', is_voicemail: true } });
    expect(fields.sort()).toEqual(['is_lead', 'is_voicemail']);
  });

  test('only the lead field goes quiet', async () => {
    const { fields } = await run({ ai_extraction: current }, { quote_promised: true });
    expect(fields).toEqual(['quote_promised']);
  });

  test('a lead production made from a current customer is still a finding', async () => {
    const { fields } = await run({ ai_extraction: { ...current, is_lead: true } }, { is_lead: false });
    expect(fields).toEqual(['is_lead']);
  });
});

describe('caller on file and the lead rule (owner ruling 2026-11-04, D1 A)', () => {
  const { AUDIT_PROMPT, AUDIT_PROMPT_V1, callerOnFileBlock, auditUserContent, auditInputHash } = require('../services/call-self-audit');
  const call = (stamp) => ({
    direction: 'inbound',
    transcription: 'Caller: how much would it be to treat my trees and shrubs too?',
    ai_extraction: JSON.stringify(stamp === undefined ? { is_lead: false } : { is_lead: false, known_caller: stamp }),
  });

  test('both audit prompts carry production\'s lead meaning', () => {
    for (const prompt of [AUDIT_PROMPT, AUDIT_PROMPT_V1]) {
      expect(prompt).toContain('A current Waves customer is never a new lead, even when asking about another or additional service');
      expect(prompt).toContain('A CALLER ON FILE line, when present');
      expect(prompt).not.toContain('an existing customer coordinating a visit is not a new lead');
    }
  });

  // Fix proposal 52a648ce (11-15): the auditor flagged prospects already on file
  // (known_caller other_account) who called to check a visit already booked,
  // while production filed those calls as scheduling. Both readers (the audit and
  // the call-incidents second reader) read auditPromptFor, so the rule sits in both prompts.
  test('a call about a visit set before the call is not a new lead, also from a prospect', () => {
    for (const prompt of [AUDIT_PROMPT, AUDIT_PROMPT_V1]) {
      expect(prompt).toContain('A call about a visit set before this call is not a new lead either, even from a caller who is not yet a customer');
      expect(prompt).toContain('a visit already booked or promised for a stated day or time, or asking why no one came for it, is scheduling for that visit');
      expect(prompt).toContain('such a caller is a new lead only when they also ask for service beyond that visit.');
      // A first ask stays a lead: service, prices, a first booking, a quote callback,
      // and a prospect promised only a callback who books the first visit on the call.
      expect(prompt).toContain('asks about service, prices or a first booking (a prospect calling back about an earlier quote still counts)');
      expect(prompt).toContain('A prospect who was only promised a callback and gets a first visit set on this call is still a new lead.');
      expect(prompt).toContain('Someone checking on an estimate Waves is already handling for another person');
      expect(prompt).toContain('someone asking for new service, a price or a visit for another person still is');
    }
  });

  test('renders the caller stamp the call processor stored', () => {
    expect(callerOnFileBlock(call('current_customer'))).toMatch(/^CALLER ON FILE: .*CURRENT Waves customer\.\n$/);
    expect(callerOnFileBlock(call('other_account'))).toMatch(/not a current customer/);
    expect(callerOnFileBlock(call('not_on_file'))).toMatch(/matched no Waves account/);
  });

  test('adds no line without a usable stamp', () => {
    const noStamp = [call(undefined), call('lookup_failed'), call('toString'), call(7),
      { direction: 'inbound', transcription: 'x', ai_extraction: 'null' }, { direction: 'inbound', transcription: 'x' }];
    for (const c of noStamp) expect(callerOnFileBlock(c)).toBe('');
  });

  test('the line sits between the direction block and the transcript, and is part of the input hash', () => {
    const content = auditUserContent(call('current_customer'));
    expect(content.indexOf('CALL DIRECTION')).toBeLessThan(content.indexOf('CALLER ON FILE'));
    expect(content.indexOf('CALLER ON FILE')).toBeLessThan(content.indexOf('Transcript:'));
    expect(auditUserContent(call(undefined))).not.toContain('CALLER ON FILE');
    expect(auditInputHash(call('current_customer'))).not.toBe(auditInputHash(call(undefined)));
  });
});
