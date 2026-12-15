// Customer-comms personalized Day-0 & Day-4 review texts (GATE_REVIEW_ASK_DAY0_COMMS,
// owner 2026-11-29 "build both"). Verifies gate-off byte parity, full comms-only
// grounding (SMS, up to 3 inbound call transcripts, emails, portal messages/requests/chat,
// customer visit requests), zero service-report gauge leakage, $0 pre-AI skip on
// quiet/ack/logistics threads, 72h friction hold, 1-segment cap, and dry-run verifier fixes.
const mockDispatch = jest.fn();
const mockFactCheck = jest.fn();
const mockRepeatCheck = jest.fn();
const mockRecordDraft = jest.fn(async () => {});
jest.mock('../services/review-ask-drafts', () => ({ recordDraft: (...a) => mockRecordDraft(...a) }));

const mockGates = { reviewAskTechVoice: true, reviewAskPersonalized: false, reviewAskDay0Comms: true };
const mockGetRecentCalls = jest.fn(async () => []);
const mockTables = {};

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockRejectCall = jest.fn();
const mockWithValidate = async (fn, args) => {
  const res = await fn(...args);
  const validate = args[2]?.validate;
  if (res && res.ok && !res.alreadyValidated && typeof validate === 'function') {
    const reason = validate(res);
    if (reason) return { ok: false, reason: 'all_providers_failed', failures: [{ validator: true, reason }] };
  }
  return res;
};
jest.mock('../services/llm/call', () => ({
  dispatchWithFallback: (...a) => (a[1]?.laneId === 'review_ask_fact_check' ? mockFactCheck(...a)
    : a[1]?.laneId === 'review_ask_repeat_check' ? mockRepeatCheck(...a) : mockWithValidate(mockDispatch, a)),
  rejectCall: (...a) => mockRejectCall(...a),
}));
jest.mock('../config/feature-gates', () => ({
  isEnabled: (g) => !!mockGates[g],
  reviewAskDay0CommsLive: () => mockGates.reviewAskDay0Comms === true,
  gates: mockGates,
}));
jest.mock('../services/messaging/review-ask-reservation', () => ({ excludeUnresolvedSendReservations: (q) => q }));
jest.mock('../services/context-aggregator', () => ({
  getRecentCalls: (...a) => mockGetRecentCalls(...a),
  redactAccessCodes: (s) => s,
}));

const db = require('../models/db');
const MODELS = require('../config/models');
const Drafter = require('../services/review-ask-drafter');

function builder(table) {
  const name = String(table).split(/\s+/)[0];
  const rows = mockTables[name] || [];
  const q = {
    join() { return q; },
    where(arg) { if (typeof arg === 'function') arg(q); return q; },
    whereRaw() { return q; },
    whereNull() { return q; },
    whereNotNull() { return q; },
    orWhereNotNull() { return q; },
    whereIn() { return q; },
    whereNotIn() { return q; },
    orWhereNotIn() { return q; },
    whereNot() { return q; },
    orWhere(arg) { if (typeof arg === 'function') arg(q); return q; },
    orWhereNot() { return q; },
    orderBy() { return q; },
    limit() { return q; },
    modify(fn) { fn(q); return q; },
    async select() { if (rows instanceof Error) throw rows; return rows; },
    async first() { return Array.isArray(rows) ? rows[0] : rows; },
  };
  return q;
}

const factInput = (req) => JSON.parse(req.text.slice(req.text.indexOf('{"record"')));
const approveWithQuote = (quote) => (req) => ({
  ok: true,
  json: {
    sentences: factInput(req).sentences.map((sentence) => (/\{review_url\}/.test(sentence)
      ? { sentence, ask_only: true, greeting_only: false, off_limits: false, supported: false, quotes: [] }
      : /^(?:(?:hi|hey|hello)\b[^.!?]*,\s*)?(?:it'?s|this is|i'?m)\s+[a-z'-]+\s+(?:from|with)\s+waves[.!]?$/i.test(sentence.trim())
        ? { sentence, ask_only: false, greeting_only: true, off_limits: false, supported: false, quotes: [] }
        : { sentence, ask_only: false, greeting_only: false, off_limits: false, supported: true, quotes: [quote] })),
  },
});

const BASE_INPUT = {
  customer: { id: 'cust-1', first_name: 'Sherry', last_name: 'R', email: 'sherry@example.com', phone: '+19415550100' },
  recipientFirstName: 'Sherry',
  serviceType: 'Monthly Mosquito Control',
  techName: 'Adam Benetti',
  sequenceStep: 0,
  serviceDate: new Date(),
  serviceRecordId: 'rec-1',
  scheduledServiceId: 'ss-1',
  sequenceId: 'seq-1',
  channel: 'sms',
};

beforeEach(() => {
  mockDispatch.mockReset().mockResolvedValue({ ok: false });
  mockRejectCall.mockReset();
  mockFactCheck.mockReset().mockImplementation(async (_p, req) => approveWithQuote('Is the rain going to affect the mosquito visit')(req));
  mockRecordDraft.mockReset().mockResolvedValue(undefined);
  mockRepeatCheck.mockReset().mockResolvedValue({ ok: true, json: { repeats: false, sentence: '', earlier_quote: '' } });
  mockGetRecentCalls.mockReset().mockResolvedValue([]);
  mockGates.reviewAskTechVoice = true;
  mockGates.reviewAskDay0Comms = true;
  Object.keys(mockTables).forEach((k) => delete mockTables[k]);
  mockTables.service_records = [{ structured_notes: JSON.stringify({ customerRecap: 'Moderate level of cockroach activity.', observations: 'Gauge 3/5.' }) }];
  mockTables.sms_log = [];
  mockTables.emails = [];
  mockTables.messages = [];
  mockTables.service_requests = [];
  mockTables.agent_messages = [];
  mockTables.scheduled_services = [];
  mockTables.ai_escalations = [];
  mockTables.review_requests = [];
  db.mockImplementation(builder);
});

describe('GATE_REVIEW_ASK_DAY0_COMMS', () => {
  test('gate off: Day-0 uses rotated approved closing + safe service topic with zero LLM calls (friction guard stays active)', async () => {
    mockGates.reviewAskDay0Comms = false;
    mockTables.sms_log = [{ direction: 'inbound', message_body: 'Surinam roach in kitchen', created_at: new Date() }];
    const out = await Drafter.draftTechVoice(BASE_INPUT);
    expect(out).toBe("Hi Sherry, it's Adam from Waves. Thanks for having us out for the mosquito visit today! Drop a few words here: {review_url}");
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  test('gate on: Day-0 drafts in 1 SMS segment on reviewAskComms (Sonnet 5.5) using customer comms only — never service report gauges', async () => {
    mockTables.sms_log = [
      { direction: 'inbound', message_body: 'Is the rain going to affect the mosquito visit?', created_at: new Date() },
      { direction: 'outbound', message_body: 'We can fit you in earlier.', created_at: new Date() },
    ];
    mockDispatch.mockResolvedValueOnce({
      ok: true,
      provider: 'anthropic',
      text: JSON.stringify({
        body: "Hi Sherry, it's Adam from Waves. Beat the rain to your mosquito visit today! Got a sec to share your take? {review_url}",
        details: [{ text: 'mosquito', source_quote: 'Is the rain going to affect the mosquito visit' }],
      }),
    });

    const out = await Drafter.draftTechVoice(BASE_INPUT);
    expect(out).toBe("Hi Sherry, it's Adam from Waves. Beat the rain to your mosquito visit today! Got a sec to share your take? {review_url}");
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    const [policy, req] = mockDispatch.mock.calls[0];
    expect(policy).toEqual(MODELS.TEXT_POLICIES.reviewAskComms);
    expect(req.laneId).toBe('review_ask_comms');
    expect(req.text).toContain('Is the rain going to affect the mosquito visit?');
    expect(req.text).not.toContain('Moderate level of cockroach activity');
    expect(req.text).not.toContain('Gauge 3/5');
    // Fact-check record excludes Waves outbound SMS.
    const fc = factInput(mockFactCheck.mock.calls[0][1]);
    expect(fc.record).not.toContain('We can fit you in earlier.');
    expect(mockRecordDraft).toHaveBeenCalledWith(BASE_INPUT, expect.objectContaining({ outcome: 'drafted' }));
  });

  test('reads and cites all customer portal comms (portal messages, service requests, portal chat, customer visit request) and up to 3 inbound calls', async () => {
    mockGetRecentCalls.mockResolvedValue([
      { direction: 'inbound', from_phone: '+19415550100', created_at: new Date(), call_summary: 'Newest call', transcript: 'Agent: Hi\nCaller: Looking forward to the visit.' },
      { direction: 'inbound', from_phone: '+19415550100', created_at: new Date(Date.now() - 86400000), call_summary: 'Second call', transcript: 'Caller: Saw a Surinam roach near the planter.' },
      { direction: 'inbound', from_phone: '+19415550100', created_at: new Date(Date.now() - 2 * 86400000), call_summary: 'Third call', transcript: 'Caller: Check the upstairs attic.' },
      { direction: 'inbound', from_phone: '+19415550100', created_at: new Date(Date.now() - 3 * 86400000), call_summary: 'Fourth call', transcript: 'Caller: Fourth call should be capped.' },
      { direction: 'outbound', to_phone: '+19415550100', created_at: new Date(), call_summary: 'Outbound', transcript: 'Caller: Outbound transcript ignored.' },
    ]);
    mockTables.messages = [
      { direction: 'inbound', author_type: 'customer', body: 'Pulled that planter out of the bathroom.', created_at: new Date() },
      { direction: 'outbound', author_type: 'admin', body: 'Thanks, office updated your notes.', created_at: new Date() },
    ];
    mockTables.service_requests = [
      { category: 'pest', subject: 'Garage ants', description: 'Ants around the garage door.', location_on_property: 'garage', created_at: new Date() },
    ];
    mockTables.agent_messages = [
      { role: 'user', content: 'Moving to Mallory Park this week.', created_at: new Date() },
      { role: 'assistant', content: 'We can set up your new home.', created_at: new Date() },
    ];
    mockTables.scheduled_services = { customer_request: 'Small nest by the mural', customer_request_source: 'picker', customer_request_pests: ['wasp'] };
    mockFactCheck.mockImplementation(async (_p, req) => approveWithQuote('Pulled that planter out of the bathroom.')(req));
    mockDispatch.mockResolvedValueOnce({
      ok: true,
      provider: 'anthropic',
      text: JSON.stringify({
        body: "Hi Sherry, it's Adam from Waves. Good call pulling that planter out of the bathroom! Drop a few words here: {review_url}",
        details: [{ text: 'planter', source_quote: 'Pulled that planter out of the bathroom.' }],
      }),
    });

    const out = await Drafter.draftTechVoice(BASE_INPUT);
    expect(out).toContain('planter');
    const writerText = mockDispatch.mock.calls[0][1].text;
    expect(writerText).toContain('Looking forward to the visit.');
    expect(writerText).toContain('Saw a Surinam roach near the planter.');
    expect(writerText).toContain('Check the upstairs attic.');
    expect(writerText).not.toContain('Fourth call should be capped.');
    expect(writerText).not.toContain('Outbound transcript ignored.');
    expect(writerText).toContain('PORTAL MESSAGES');
    expect(writerText).toContain('Pulled that planter out of the bathroom.');
    expect(writerText).toContain('PORTAL SERVICE REQUESTS');
    expect(writerText).toContain('Ants around the garage door.');
    expect(writerText).toContain('PORTAL CHAT');
    expect(writerText).toContain('Moving to Mallory Park this week.');
    expect(writerText).toContain('VISIT REQUEST NOTE');
    expect(writerText).toContain('Small nest by the mural');

    const fcRecord = factInput(mockFactCheck.mock.calls[0][1]).record;
    expect(fcRecord).not.toContain('office updated your notes');
    expect(fcRecord).not.toContain('We can set up your new home');
    expect(fcRecord).not.toContain('Outbound transcript ignored.');
  });

  test('enforces 1 SMS segment and falls back to crisp fixedDay0Line on failure', async () => {
    mockTables.sms_log = [{ direction: 'inbound', message_body: 'Fire ants near the driveway', created_at: new Date() }];
    // Over 160 chars when {review_url} renders to 40 chars (2 segments) -> rejected on both attempts.
    const longBody = "Hi Sherry, it's Adam from Waves. Thanks for having me out today for those fire ants right along the front edge of your driveway! Mind sharing how it went here: {review_url}";
    const payload = {
      ok: true,
      provider: 'anthropic',
      text: JSON.stringify({ body: longBody, details: [{ text: 'fire ants', source_quote: 'Fire ants near the driveway' }] }),
    };
    mockDispatch.mockResolvedValueOnce(payload).mockResolvedValueOnce(payload);

    const out = await Drafter.draftTechVoice(BASE_INPUT);
    expect(out).toBe("Hi Sherry, it's Adam from Waves. Thanks for having us out for the mosquito visit today! Drop a few words here: {review_url}");
    expect(mockRecordDraft).toHaveBeenCalledWith(BASE_INPUT, expect.objectContaining({ outcome: 'fallback', reason: 'too_many_segments' }));
  });

  test('$0 pre-AI skip on silent, Okay, gate-code-only, and routine-reschedule threads', async () => {
    for (const msg of [null, 'Okay', '1234#', 'Sunday is perfect', 'ill be sure to confirm']) {
      mockDispatch.mockClear();
      mockRecordDraft.mockClear();
      mockTables.sms_log = msg ? [{ direction: 'inbound', message_body: msg, created_at: new Date() }] : [];
      const out = await Drafter.draftTechVoice(BASE_INPUT);
      expect(out).toBe("Hi Sherry, it's Adam from Waves. Thanks for having us out for the mosquito visit today! Drop a few words here: {review_url}");
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(mockRecordDraft).toHaveBeenCalledWith(BASE_INPUT, expect.objectContaining({ outcome: 'fallback', reason: 'no_comms_detail' }));
    }
  });

  test('72h friction guard pauses billing disputes and complaints with $0 AI spend (Luis M. & Kristy W.)', async () => {
    const cases = [
      { source: 'sms', setup: () => { mockTables.sms_log = [{ direction: 'inbound', message_body: 'Hello, I requested annual billing, and I had turned off auto pay. This charge is wrong', created_at: new Date() }]; } },
      { source: 'sms', setup: () => { mockTables.sms_log = [{ direction: 'inbound', message_body: 'Totally disagree on the tree causing the noise... If this job is outside of your normal scope... please say it.', created_at: new Date() }]; } },
      { source: 'ai_escalation', setup: () => { mockTables.ai_escalations = [{ reason: 'billing_dispute', created_at: new Date() }]; } },
      { source: 'service_request', setup: () => { mockTables.service_requests = [{ category: 'complaint', subject: 'Missed window', description: 'Tech never showed up', created_at: new Date() }]; } },
      { source: 'portal_message', setup: () => { mockTables.messages = [{ direction: 'inbound', author_type: 'customer', body: 'This charge is wrong on my account.', created_at: new Date() }]; } },
    ];
    for (const c of cases) {
      mockDispatch.mockClear();
      mockRecordDraft.mockClear();
      mockTables.sms_log = [];
      mockTables.ai_escalations = [];
      mockTables.service_requests = [];
      mockTables.messages = [];
      c.setup();
      const err = await Drafter.draftTechVoice(BASE_INPUT).catch((e) => e);
      expect(err).toBeInstanceOf(Drafter.HeldTouch);
      expect(err.heldTouch).toMatchObject({ kind: 'friction', reason: 'recent_friction', source: c.source });
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(mockRecordDraft).toHaveBeenCalledWith(BASE_INPUT, expect.objectContaining({ outcome: 'held', reason: 'recent_friction' }));
    }
  });

  test('zero false positives from detectFrictionSignal across all 14 positive customer threads', () => {
    const { detectFrictionSignal } = Drafter.__private;
    const positiveThreads = [
      'my husband is still interested in the mosquito control... Is the rain that is expected going to affect that in any way?',
      'my home in Lakewood Ranch for the roach stuff... Does he need power in the house when he goes to spray?',
      'Are you able to get to that slab treatment today? Let me know so we will know if we need to push inspection or not',
      'as long as they see the inspection sticker... just take a picture and send it to me',
      'My wife wants you to do my sons room bathroom... The upstairs.',
      'wall with a mural that has a light on it... Under that there was like a small nest that was starting',
      'I actually heard it maybe in the attic... We need to check the upstairs',
      'From the research I did, appeared to be a Surinam roach.',
      'Ive taken that planter with all the dirt and the real plants out of the bathroom.',
      'we are moving to Mallory Park... wanted to see if I can get a quote for new service',
      'assess the fire ants problem / Perfect timing',
      'cockroaches in the garage... seeing ants again around the house... supposed to rain tomorrow',
      'Something was moving over the bathroom last night / friends living in my attic',
    ];
    for (const txt of positiveThreads) {
      expect(detectFrictionSignal(txt)).toBeNull();
    }
  });

  test('dry-run verifier fixes: warm sentence starters, "worked around", and "in your portal message" guard', () => {
    const baseCtx = {
      channel: 'sms', firstName: 'Mario', techName: 'Adam', termite: false, maxSegments: 1,
      corpus: 'moving to Mallory Park\nrain on the schedule', ownWords: 'moving to Mallory Park\nrain on the schedule',
    };
    expect(Drafter.verifyTechVoiceDraft({
      body: "Hi Mario, it's Adam from Waves. Welcome to Mallory Park! Share how we did: {review_url}",
      details: [{ text: 'Mallory Park', source_quote: 'moving to Mallory Park' }],
    }, baseCtx)).toBeNull();
    expect(Drafter.verifyTechVoiceDraft({
      body: "Hi Mario, it's Adam from Waves. Smart move getting setup ahead of the rain. Drop a few words here: {review_url}",
      details: [{ text: 'rain', source_quote: 'rain on the schedule' }],
    }, baseCtx)).toBeNull();
    expect(Drafter.verifyTechVoiceDraft({
      body: "Hi Mario, it's Adam from Waves. Glad I worked around the rain for you. Got a sec to share your take? {review_url}",
      details: [{ text: 'rain', source_quote: 'rain on the schedule' }],
    }, baseCtx)).toBeNull();
    expect(Drafter.verifyTechVoiceDraft({
      body: "Hi Mario, it's Adam from Waves. Glad the treatment worked on the rain. Share how it went here: {review_url}",
      details: [{ text: 'rain', source_quote: 'rain on the schedule' }],
    }, baseCtx)).toBe('result_claim');
    expect(Drafter.verifyTechVoiceDraft({
      body: "Hi Mario, it's Adam from Waves. Saw the rain note in your portal message. Share how it went here: {review_url}",
      details: [{ text: 'rain', source_quote: 'rain on the schedule' }],
    }, baseCtx)).toBe('record_readback');
    // Owner ruling 2026-12-01: never say "Google review" in SMS, and satisfaction/coached guards still fire without "review".
    expect(Drafter.verifyTechVoiceDraft({
      body: "Hi Mario, it's Adam from Waves. Welcome to Mallory Park! A Google review helps: {review_url}",
      details: [{ text: 'Mallory Park', source_quote: 'moving to Mallory Park' }],
    }, baseCtx)).toBe('mentions_google_review');
    expect(Drafter.verifyTechVoiceDraft({
      body: "Hi Mario, it's Adam from Waves. If everything looks good, share how it went here: {review_url}",
      details: [{ text: 'Mallory Park', source_quote: 'moving to Mallory Park' }],
    }, baseCtx)).toBe('satisfaction_condition');
    expect(Drafter.verifyTechVoiceDraft({
      body: "Hi Mario, it's Adam from Waves. Welcome to Mallory Park! Drop positive feedback here: {review_url}",
      details: [{ text: 'Mallory Park', source_quote: 'moving to Mallory Park' }],
    }, baseCtx)).toBe('coached_review');
  });

  test('owner-approved witty/creative drafts pass verifier and clause grounding end to end (2026-12-01 ruling)', () => {
    const { isAskOnlySentence, sentenceClauses, quoteSharesContent } = Drafter.__private;
    const cases = [
      {
        firstName: 'Hiran', techName: 'Adam', quote: 'there is no power in the house right now',
        body: "Hi Hiran, it's Adam from Waves. No power in the house and we still made it happen! Mind dropping a quick review? {review_url}",
        detail: 'no power in the house', middle: 'No power in the house and we still made it happen!', ask: 'Mind dropping a quick review? {review_url}',
      },
      {
        firstName: 'Sherry', techName: 'Adam', quote: 'Is the rain going to affect the mosquito visit',
        body: "Hi Sherry, it's Adam from Waves. Beat the rain to your mosquito visit today! Got a sec to share your take? {review_url}",
        detail: 'mosquito', middle: 'Beat the rain to your mosquito visit today!', ask: 'Got a sec to share your take? {review_url}',
      },
      {
        firstName: 'Ryan', techName: 'Adam', quote: 'From the research I did, appeared to be a Surinam roach',
        body: "Hi Ryan, it's Adam from Waves. Bonus points for ID'ing that Surinam roach yourself! Drop a few words here: {review_url}",
        detail: 'Surinam roach', middle: "Bonus points for ID'ing that Surinam roach yourself!", ask: 'Drop a few words here: {review_url}',
      },
      {
        firstName: 'Jordan', techName: 'Adam', quote: 'Sent video of the wall with a mural and a small nest',
        body: "Hi Jordan, it's Adam from Waves. Your video made spotting that nest by the mural easy! Mind leaving a quick note? {review_url}",
        detail: 'nest by the mural', middle: 'Your video made spotting that nest by the mural easy!', ask: 'Mind leaving a quick note? {review_url}',
      },
      {
        firstName: 'Mario', techName: 'Adam', quote: 'we are moving to Mallory Park',
        body: "Hi Mario, it's Adam from Waves. Welcome to Mallory Park - glad we could help with the move! Share how we did: {review_url}",
        detail: 'Mallory Park', middle: 'Welcome to Mallory Park - glad we could help with the move!', ask: 'Share how we did: {review_url}',
      },
      {
        firstName: 'Raji', techName: 'Carlos', quote: 'check the upstairs attic where I heard noise',
        body: "Hi Raji, it's Carlos from Waves. Always fun playing detective on upstairs attic noises! Tell folks how it went: {review_url}",
        detail: 'upstairs attic', middle: 'Always fun playing detective on upstairs attic noises!', ask: 'Tell folks how it went: {review_url}',
      },
    ];
    for (const c of cases) {
      const ctx = { channel: 'sms', firstName: c.firstName, techName: c.techName, termite: false, maxSegments: 1, corpus: c.quote, ownWords: c.quote };
      expect(Drafter.verifyTechVoiceDraft({ body: c.body, details: [{ text: c.detail, source_quote: c.quote }] }, ctx)).toBeNull();
      expect(isAskOnlySentence(c.ask, new Set([c.firstName.toLowerCase(), c.techName.toLowerCase()]))).toBe(true);
      const clauses = sentenceClauses(c.middle, new Set([c.firstName.toLowerCase(), c.techName.toLowerCase()]));
      expect(clauses.length).toBeGreaterThanOrEqual(1);
      expect(clauses.every((cl) => quoteSharesContent(cl, c.quote, new Set()))).toBe(true);
    }
  });

  test('isGreetingOnlySentence allows "from Waves" tech intro and rejects company claims', () => {
    const { isGreetingOnlySentence } = Drafter.__private;
    const names = new Set(['sherry', 'adam', 'benetti']);
    const techNames = new Set(['adam', 'benetti']);
    expect(isGreetingOnlySentence("Hi Sherry, it's Adam from Waves.", names, techNames)).toBe(true);
    expect(isGreetingOnlySentence("It's Adam with Waves.", names, techNames)).toBe(true);
    expect(isGreetingOnlySentence('Waves is here.', names, techNames)).toBe(false);
    expect(isGreetingOnlySentence('Thanks from Waves.', names, techNames)).toBe(false);
  });

  test('day-after prompt forbids "today" and fallback omits "today"; Day-4 checks repeat holds', async () => {
    mockTables.sms_log = [{ direction: 'inbound', message_body: 'Fire ants near the driveway', created_at: new Date(Date.now() - 86400000) }];
    const yesterday = new Date(Date.now() - 86400000);
    const outDayAfter = await Drafter.draftTechVoice({ ...BASE_INPUT, serviceDate: yesterday });
    expect(outDayAfter).toBe("Hi Sherry, it's Adam from Waves. Thanks for having us out for the mosquito visit! Drop a few words here: {review_url}");
    expect(mockDispatch.mock.calls[0][1].system).toContain('do NOT say "today"');

    // Day-4 follow-up with priorTouches triggers repeatCheckTechVoice hold
    mockDispatch.mockClear();
    mockTables.review_requests = [{ sequence_step: 0, channel: 'sms', custom_body: 'Hi Sherry, glad we checked those fire ants. Drop a note here: {review_url}', template_key: 'day0_ask_tech_voice' }];
    mockFactCheck.mockImplementationOnce(async (_p, req) => approveWithQuote('Fire ants near the driveway')(req));
    mockDispatch.mockResolvedValueOnce({
      ok: true,
      provider: 'anthropic',
      text: JSON.stringify({
        body: "Hi Sherry, it's Adam from Waves. I checked on those fire ants by the driveway. Share how it went here: {review_url}",
        details: [{ text: 'fire ants', source_quote: 'Fire ants near the driveway' }],
      }),
    });
    mockRepeatCheck.mockResolvedValueOnce({
      ok: true,
      json: { repeats: true, sentence: 'I checked on those fire ants by the driveway.', earlier_quote: 'glad we checked those fire ants' },
    });
    const held = await Drafter.draftTechVoice({ ...BASE_INPUT, sequenceStep: 1 }).catch((e) => e);
    expect(held).toBeInstanceOf(Drafter.HeldTouch);
    expect(held.heldTouch).toMatchObject({ step: 1, earlierStep: 0 });
  });

  test('call/office visitRequest stays background-only and cannot back customer claims', async () => {
    mockTables.sms_log = [{ direction: 'inbound', message_body: 'Mosquito control around the patio', created_at: new Date() }];
    mockTables.scheduled_services = { customer_request: 'Caller reported wasps by the shed', customer_request_source: 'call', customer_request_pests: [] };
    const badDraft = {
      ok: true,
      provider: 'anthropic',
      text: JSON.stringify({
        body: "Hi Sherry, it's Adam from Waves. Glad we checked the wasps by the shed. Share how it went here: {review_url}",
        details: [{ text: 'wasps', source_quote: 'Caller reported wasps by the shed' }],
      }),
    };
    mockDispatch.mockResolvedValueOnce(badDraft).mockResolvedValueOnce(badDraft);
    const out = await Drafter.draftTechVoice(BASE_INPUT);
    // Rejected as ungrounded_detail because 'call' visitRequest is background-only, not in commsOwnWords -> fixed fallback.
    expect(out).toBe("Hi Sherry, it's Adam from Waves. Thanks for having us out for the mosquito visit today! Drop a few words here: {review_url}");
    expect(mockRecordDraft).toHaveBeenCalledWith(BASE_INPUT, expect.objectContaining({ outcome: 'fallback', reason: 'ungrounded_detail' }));
  });

  test('loads up to 4 inbound transcripts for friction checks and comms grounding (older complaint behind newer outbound call)', async () => {
    mockGetRecentCalls.mockResolvedValue([
      { direction: 'outbound', to_phone: '+19415550100', created_at: new Date(), call_summary: 'Reminder call', transcript: 'Agent: Reminder call' },
      { direction: 'inbound', from_phone: '+19415550100', created_at: new Date(Date.now() - 3600000), call_summary: 'Billing issue', transcript: 'Caller: This charge is wrong on my bill' },
    ]);
    const held = await Drafter.holdIfRecentFriction(BASE_INPUT).catch((e) => e);
    expect(held).toBeInstanceOf(Drafter.HeldTouch);
    expect(held.heldTouch).toMatchObject({ step: 0, kind: 'friction', reason: 'recent_friction', source: 'call', signal: 'billing_dispute' });
    expect(mockGetRecentCalls).toHaveBeenCalledWith('cust-1', expect.objectContaining({ phone: '+19415550100', transcriptLimit: 4, inboundOnly: true }));
    expect(mockRecordDraft).toHaveBeenCalledWith(BASE_INPUT, expect.objectContaining({ outcome: 'held', reason: 'recent_friction' }));

    mockGetRecentCalls.mockClear();
    mockGetRecentCalls.mockResolvedValue([]);
    await Drafter.draftTechVoice({ ...BASE_INPUT, frictionChecked: true });
    // Only gatherCommsContext calls getRecentCalls when frictionChecked is true, and asks for transcriptLimit: 4.
    expect(mockGetRecentCalls).toHaveBeenCalledTimes(1);
    expect(mockGetRecentCalls).toHaveBeenCalledWith('cust-1', expect.objectContaining({ phone: '+19415550100', transcriptLimit: 4 }));
  });

  test('cancel guard catches plural "cancel our services", typos, "stop service", "not renewing" and holds even with GATE_REVIEW_ASK_DAY0_COMMS off', async () => {
    const { detectFrictionSignal } = Drafter.__private;
    for (const phrase of [
      'Hi, can we cancel our services please?',
      'Please cancle my service',
      'Can you stop service on our account?',
      'We are not renewing next month',
      'Hi, can we cancel please?',
      'I want to cancel after today',
      'I want to cancel before the next visit',
      'Please take us off the schedule',
    ]) {
      expect(detectFrictionSignal(phrase)).toBe('cancellation');
    }
    expect(detectFrictionSignal("Can we cancel Tuesday's visit and reschedule?")).toBeNull();

    // Must hold even when GATE_REVIEW_ASK_DAY0_COMMS is OFF ($0 deterministic Day-0 mode).
    mockGates.reviewAskDay0Comms = false;
    mockTables.sms_log = [{ direction: 'inbound', message_body: 'Hi, can we cancel our services please?', created_at: new Date() }];
    const precheckErr = await Drafter.holdIfRecentFriction(BASE_INPUT).catch((e) => e);
    expect(precheckErr).toBeInstanceOf(Drafter.HeldTouch);
    expect(precheckErr.heldTouch).toMatchObject({ kind: 'friction', reason: 'recent_friction', source: 'sms', signal: 'cancellation' });

    const draftErr = await Drafter.draftTechVoice(BASE_INPUT).catch((e) => e);
    expect(draftErr).toBeInstanceOf(Drafter.HeldTouch);
    expect(draftErr.heldTouch).toMatchObject({ kind: 'friction', reason: 'recent_friction', source: 'sms', signal: 'cancellation' });
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  test('Day-0 closing rotation advances past last-used closing, adds safe pest/service topic, omits bed-bug/termite/negated observations, and fits 1 GSM-7 segment', async () => {
    const { fixedDay0Line, DAY0_CLOSINGS, safeDay0Topic } = Drafter.__private;
    const { countSegments } = require('../services/messaging/segment-counter');

    // Advances to next closing when customer already received closing[0].
    const next = fixedDay0Line({
      firstName: 'Linda', techName: 'Adam', stepKind: 'day0', customerId: 'cust-linda',
      priorBodies: ["Hi Linda, it's Adam from Waves. Thanks for having us out! Mind dropping a quick review? portal.wavespestcontrol.com/l/abc"],
      serviceType: 'Quarterly Pest Control Service',
    });
    expect(next).toContain(DAY0_CLOSINGS[1]);
    expect(next).not.toContain(DAY0_CLOSINGS[0]);

    // Safe single-topic services + Phase 1 observations, never bed bugs/termites/negated/multiple pests.
    expect(safeDay0Topic({ serviceType: 'Bee / Wasp Nest Removal Service' })).toBe('on that nest');
    expect(safeDay0Topic({ serviceType: 'Every 6 Weeks Lawn Care Service' })).toBe('for the lawn');
    expect(safeDay0Topic({ serviceType: 'Bed Bug Treatment Service' })).toBeNull();
    expect(safeDay0Topic({ serviceType: 'Termite Bait Station Service' })).toBeNull();
    expect(safeDay0Topic({ serviceType: 'Quarterly Pest Control Service', observations: ['Fire ants · Front entry'] })).toBe('for the fire ants');
    expect(safeDay0Topic({ serviceType: 'Quarterly Pest Control Service', observations: ['No live pest activity was visible.', 'No ants found'] })).toBeNull();
    expect(safeDay0Topic({ serviceType: 'Quarterly Pest Control Service', observations: ['Ants', 'Spiders'] })).toBeNull();
    // Single combined Phase 1 observation string listing multiple pests must NOT guess the first hardcoded pest ("for the ants").
    expect(safeDay0Topic({ serviceType: 'Quarterly Pest Control Service', observations: ['Activity noted: Spiders, Ants, Wasps, Roaches at lanai / patio.'] })).toBeNull();
    expect(safeDay0Topic({ serviceType: 'Quarterly Pest Control Service', observations: ['Fire ants and spiders near lanai'] })).toBeNull();
    expect(safeDay0Topic({ serviceType: 'Quarterly Pest Control Service', observations: ['Activity noted: Spiders at lanai / patio.'] })).toBe('for the spiders');

    // Every closing x long-name combo stays strictly 1 GSM-7 segment (<=160 chars with 43-char link).
    for (const closing of DAY0_CLOSINGS) {
      const sample = fixedDay0Line({
        firstName: 'Christopher', techName: 'Jonathan', stepKind: 'day0',
        priorBodies: [closing], serviceType: 'Tree and Shrub Care Service',
      });
      const seg = countSegments(sample.replace('{review_url}', 'portal.wavespestcontrol.com/l/1234567890123'));
      expect(seg.encoding).toBe('GSM_7');
      expect(seg.segmentCount).toBe(1);
    }
  });
});
