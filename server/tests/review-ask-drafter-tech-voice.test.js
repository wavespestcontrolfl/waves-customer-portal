// Tech-voice review asks (GATE_REVIEW_ASK_TECH_VOICE, owner rulings
// 2026-09-30 / 10-01): every touch drafted from the visit's record in the
// technician's voice. These drafts AUTO-SEND, so each deterministic check
// that stands between a bad draft and a customer gets a case, plus the
// redraft-then-fallback contract.
const mockDispatch = jest.fn();
const mockFactCheck = jest.fn();
const mockRepeatCheck = jest.fn();
const mockRecordDraft = jest.fn(async () => {});
jest.mock('../services/review-ask-drafts', () => ({ recordDraft: (...a) => mockRecordDraft(...a) }));
const mockGates = { reviewAskTechVoice: true, reviewAskPersonalized: false };
const mockGetRecentCalls = jest.fn(async () => []);
const mockTables = {};

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The writer and the fact check share the dispatcher; route by lane.
const mockRejectCall = jest.fn();
// Like dispatchWithFallback: the caller's validate hook judges each answer; a
// rejection fails that leg (here the only leg) with a validator failure.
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
jest.mock('../config/feature-gates', () => ({ isEnabled: (g) => !!mockGates[g], gates: mockGates }));
jest.mock('../services/messaging/review-ask-reservation', () => ({ excludeUnresolvedSendReservations: (q) => q }));
jest.mock('../services/context-aggregator', () => {
  const mod = { getRecentCalls: (...a) => mockGetRecentCalls(...a) };
  mod.redactAccessCodes = (s) => s;
  return mod;
});

const db = require('../models/db');
const Drafter = require('../services/review-ask-drafter');

const REPORT = {
  customerRecap: 'German cockroaches in the kitchen, first of two treatments.',
  observations: 'Moisture under the kitchen sink that may lead to mildew; suggested raising it with the property group.',
  inventoryDeductions: [{ product: 'Secret product' }],
};
const SMS = [
  // 8:00 AM ET today: the fixture draft says "this morning", which is proved by the hour.
  { direction: 'inbound', message_body: "Are you coming? I can't wait too long, I need to go to work",
    created_at: require('../utils/datetime-et').parseETDateTime(`${require('../utils/datetime-et').etCalendarDayOf(new Date())}T08:00`) },
];

function builder(table) {
  const rows = mockTables[table] || [];
  const q = {
    where() { return q; },
    whereRaw() { return q; },
    whereNotNull() { return q; },
    orWhereNotNull() { return q; },
    whereNot() { return q; },
    orWhere(arg) { if (typeof arg === 'function') arg(q); return q; },
    orderBy() { return q; },
    limit() { return q; },
    modify(fn) { fn(q); return q; },
    async select() { if (rows instanceof Error) throw rows; return rows; },
    async first() { return rows[0]; },
  };
  q.where = jest.fn((arg) => { if (typeof arg === 'function') arg(q); return q; });
  return q;
}

beforeEach(() => {
  mockDispatch.mockReset();
  mockRejectCall.mockReset();
  mockFactCheck.mockReset().mockImplementation(async (_p, req) => approveAll(req));
  mockRecordDraft.mockReset().mockResolvedValue(undefined);
  mockRepeatCheck.mockReset().mockResolvedValue({ ok: true, json: { repeats: false, sentence: '', earlier_quote: '' } });
  mockGetRecentCalls.mockReset().mockResolvedValue([]);
  mockGates.reviewAskTechVoice = true;
  Object.keys(mockTables).forEach((k) => delete mockTables[k]);
  mockTables.service_records = [{ structured_notes: JSON.stringify(REPORT) }];
  mockTables.sms_log = SMS;
  mockTables.emails = [];
  mockTables.review_requests = [];
  db.mockImplementation(builder);
});

const INPUT = {
  customer: { id: 'cust-1', first_name: 'Marta', email: 'marta@example.com', phone: '+19415550100' },
  recipientFirstName: 'Marta',
  serviceType: 'Cockroach Treatment Service',
  techName: 'Adam Benetti',
  // A follow-up touch: the same-day and day-after texts are the fixed line, never the writer.
  sequenceStep: 1,
  serviceDate: new Date(),
  serviceRecordId: 'rec-1',
  sequenceId: 'seq-1',
  channel: 'sms',
};
const GOOD = {
  body: "It's Adam, thanks for waiting on me this morning when you had to get to work. I flagged moisture under the kitchen sink for your property group. Mind dropping a quick review? {review_url}",
  details: [
    { text: 'had to get to work', source_quote: 'I need to go to work' },
    { text: 'moisture under the kitchen sink', source_quote: 'Moisture under the kitchen sink' },
  ],
};
const reply = (draft) => ({ ok: true, text: JSON.stringify(draft) });
// What the fact check was given: the record and the sentences it judged.
const factInput = (req) => JSON.parse(req.text.slice(req.text.indexOf('{"record"')));
// Default checker: every sentence backed by a line that IS in the record.
const approveAll = (req) => ({
  ok: true,
  json: {
    sentences: factInput(req).sentences.map((sentence) => ((/google review/i.test(sentence) || /\{review_url\}/.test(sentence)) && !/work|sink/i.test(sentence)
      ? { sentence, ask_only: true, off_limits: false, supported: false, quotes: [] }
      : { sentence, ask_only: false, off_limits: false, supported: true, quotes: [/sink/i.test(sentence) ? 'Moisture under the kitchen sink' : "Are you coming? I can't wait too long, I need to go to work"] })),
  },
});

describe('draftTechVoice', () => {
  test('gate off: no model call, null (the fixed template sends)', async () => {
    mockGates.reviewAskTechVoice = false;
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  test('a grounded draft is accepted; the report, texts and series history reach the model, products never do', async () => {
    mockTables.review_requests = [{ sequence_step: 0, channel: 'sms', custom_body: 'Earlier touch about the sink', template_key: 'day0_ask_tech_voice' }];
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    expect(await Drafter.draftTechVoice({ ...INPUT, sequenceStep: 1 })).toBe(GOOD.body);
    const call = mockDispatch.mock.calls[0][1];
    expect(call.jsonMode).toBe(true);
    expect(call.laneId).toBe('review_ask');
    expect(call.text).toContain('Moisture under the kitchen sink');
    expect(call.text).toContain('I need to go to work');
    expect(call.text).toContain('Earlier touch about the sink');
    expect(call.text).not.toContain('Secret product');
    // Rules ride the system channel, never the data.
    expect(call.system).toContain('Google review');
    expect(call.text).not.toContain('RULES');
  });

  test('a later touch that repeats an earlier one is HELD (never redrafted); the model\'s quotes are confirmed by code', async () => {
    mockTables.review_requests = [{ sequence_step: 0, channel: 'sms', custom_body: 'Hi Marta, I flagged moisture under the kitchen sink. Drop a quick review here: {review_url}', template_key: 'day0_ask_tech_voice' }];
    const sinkSentence = 'I flagged moisture under the kitchen sink for your property group.';
    mockRepeatCheck.mockResolvedValueOnce({ ok: true, json: { repeats: true, sentence: sinkSentence, earlier_quote: 'I flagged moisture under the kitchen sink' } });
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    const held = await Drafter.draftTechVoice({ ...INPUT, sequenceStep: 1 }).catch((e) => e);
    expect(held).toBeInstanceOf(Drafter.HeldTouch);
    expect(held.heldTouch).toEqual({
      step: 1, heldBody: GOOD.body, sentence: sinkSentence, earlierQuote: 'I flagged moisture under the kitchen sink', earlierStep: 0,
    });
    // one draft only: a repeat is held, not reworded
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    const data = mockRepeatCheck.mock.calls[0][1];
    expect(data.text).toContain('I flagged moisture under the kitchen sink');
    expect(data.text).not.toContain('{review_url}');
    expect(data.system).toContain('same subject');
  });

  test('a repeat verdict whose quotes are not in the draft and the earlier touch, or an unavailable check, sends nothing drafted', async () => {
    mockTables.review_requests = [{ sequence_step: 0, channel: 'sms', custom_body: 'Earlier touch about the sink', template_key: 'day0_ask_tech_voice' }];
    mockRepeatCheck.mockResolvedValueOnce({ ok: true, json: { repeats: true, sentence: 'A sentence that is not in the draft.', earlier_quote: 'about the sink' } });
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    expect(await Drafter.draftTechVoice({ ...INPUT, sequenceStep: 1 })).toBeNull();
    mockRepeatCheck.mockResolvedValueOnce({ ok: false });
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    expect(await Drafter.draftTechVoice({ ...INPUT, sequenceStep: 1 })).toBeNull();
  });

  test('an unreadable touch history is not "nothing sent before": no draft, the fixed template sends', async () => {
    mockTables.review_requests = new Error('db down');
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    expect(await Drafter.draftTechVoice({ ...INPUT, sequenceStep: 1 })).toBeNull();
    expect(mockRepeatCheck).not.toHaveBeenCalled();
  });

  test('every outcome is recorded for the review page: the draft with the record lines cited per sentence, a held repeat, a fallback with its reason', async () => {
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    expect(await Drafter.draftTechVoice(INPUT)).toBe(GOOD.body);
    const [args, drafted] = mockRecordDraft.mock.calls[0];
    expect(args).toMatchObject({ sequenceId: 'seq-1', sequenceStep: 1, channel: 'sms' });
    expect(drafted).toMatchObject({ outcome: 'drafted', body: GOOD.body });
    expect(drafted.sentences.find((x) => /sink/.test(x.sentence)).quotes).toEqual(['Moisture under the kitchen sink']);
    expect(drafted.sentences.find((x) => /\{review_url\}/.test(x.sentence))).toMatchObject({ ask_only: true });

    mockTables.review_requests = [{ sequence_step: 0, channel: 'sms', custom_body: 'Hi Marta, I flagged moisture under the kitchen sink. Drop a quick review here: {review_url}', template_key: 'day0_ask_tech_voice' }];
    mockRepeatCheck.mockResolvedValueOnce({ ok: true, json: { repeats: true, sentence: 'I flagged moisture under the kitchen sink for your property group.', earlier_quote: 'I flagged moisture under the kitchen sink' } });
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await expect(Drafter.draftTechVoice({ ...INPUT, sequenceStep: 1 })).rejects.toBeInstanceOf(Drafter.HeldTouch);
    expect(mockRecordDraft.mock.calls[1][1]).toMatchObject({ outcome: 'held', body: GOOD.body, repeat: { earlierStep: 0 } });

    mockDispatch.mockResolvedValueOnce({ ok: false, failures: [] });
    expect(await Drafter.draftTechVoice({ ...INPUT, sequenceStep: 1 })).toBeNull();
    expect(mockRecordDraft.mock.calls[2][1]).toEqual({ outcome: 'fallback', reason: 'provider_unavailable', rejected: [] });
  });

  test('the first touch has nothing to repeat: no repeat check is asked', async () => {
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    expect(await Drafter.draftTechVoice(INPUT)).toBe(GOOD.body);
    expect(mockRepeatCheck).not.toHaveBeenCalled();
  });

  test('a rejected draft gets ONE redraft with the reason; a second rejection falls back to the template', async () => {
    const ungrounded = { ...GOOD, details: [{ text: 'had to get to work', source_quote: 'words nobody said' }] };
    mockDispatch.mockResolvedValueOnce(reply(ungrounded)).mockResolvedValueOnce(reply(GOOD));
    expect(await Drafter.draftTechVoice(INPUT)).toBe(GOOD.body);
    expect(mockDispatch.mock.calls[1][1].system).toContain('REJECTED (ungrounded detail: ');

    mockDispatch.mockReset().mockResolvedValue(reply(ungrounded));
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    expect(mockDispatch).toHaveBeenCalledTimes(2);
  });

  test('provider outage or unparseable output falls back to the template', async () => {
    mockDispatch.mockResolvedValueOnce({ ok: false });
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    mockDispatch.mockReset().mockResolvedValue({ ok: true, text: 'not json at all' });
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
  });

  test('terminal pass 2: the company check reads the full contact name, not the first word a caller cut it to', async () => {
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice({ ...INPUT, recipientFirstName: 'Sunset', recipientName: 'Sunset Vacation Rentals' });
    expect(mockDispatch.mock.calls[0][1].text).toContain('Customer first name: (unknown - do not use a name)');
  });

  test('terminal pass 4: a company split across first/last name is caught even when the contact name is cut to its first word', async () => {
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice({ ...INPUT, recipientFirstName: 'Sunset', recipientName: 'Sunset', customer: { id: 'cust-1', first_name: 'Sunset', last_name: 'Vacation Rentals' } });
    expect(mockDispatch.mock.calls[0][1].text).toContain('Customer first name: (unknown - do not use a name)');
  });

  test('a company stored as the first name is never used as a greeting', async () => {
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice({ ...INPUT, recipientFirstName: 'Sunset Vacation Rentals', customer: { id: 'cust-1', first_name: 'Sunset Vacation Rentals' } });
    expect(mockDispatch.mock.calls[0][1].text).toContain('Customer first name: (unknown - do not use a name)');
  });

  test('the email touch returns a paragraph with no link', async () => {
    const email = {
      body: 'Marta, it has been a week since the first treatment, and the moisture under the kitchen sink I flagged is still worth raising with your property group. Sorry again about the wait that morning when you had to get to work. A Google review would help us a lot.',
      details: [
        { text: 'had to get to work', source_quote: 'I need to go to work' },
        { text: 'moisture under the kitchen sink', source_quote: 'Moisture under the kitchen sink' },
      ],
    };
    mockDispatch.mockResolvedValueOnce(reply(email));
    // A quote per claim: the treatment (report recap) and the sink (observations).
    mockFactCheck.mockImplementation(async (_p, req) => ({
      ok: true,
      json: { sentences: factInput(req).sentences.map((sentence) => (/sink/i.test(sentence)
        ? { sentence, ask_only: false, greeting_only: false, off_limits: false, supported: true, quotes: ['first of two treatments', 'Moisture under the kitchen sink that may lead to mildew; suggested raising it with the property group'] }
        : /work/i.test(sentence)
          ? { sentence, ask_only: false, greeting_only: false, off_limits: false, supported: true, quotes: ["I can't wait too long, I need to go to work"] }
          : { sentence, ask_only: true, greeting_only: false, off_limits: false, supported: false, quotes: [] })) },
    }));
    // The visit was a week ago, at 08:00 ET like the base texts, so "a week
    // since the first treatment" and "that morning" (proved by the cited
    // text's ET clock time) hold whatever time of day the suite runs; a
    // fixture stamped at now minus 7 days failed every run after noon ET.
    const { parseETDateTime, etCalendarDayOf } = require('../utils/datetime-et');
    const weekAgo = parseETDateTime(`${etCalendarDayOf(new Date(Date.now() - 7 * 86400000))}T08:00`);
    mockTables.sms_log = SMS.map((m) => ({ ...m, created_at: weekAgo }));
    expect(await Drafter.draftTechVoice({ ...INPUT, sequenceStep: 2, channel: 'email', serviceDate: weekAgo })).toBe(email.body);
  });
});

// Owner 2026-10-22 ("fixed line for all"): the writer recited the activity
// gauge ("a moderate level of cockroach activity") and booking talk.
describe('the same-day text is one fixed line', () => {
  const DAY0 = { ...INPUT, sequenceStep: 0 };
  const yesterday = () => new Date(Date.now() - 36 * 3600 * 1000);

  test('day 0: the fixed line, no model call, recorded as drafted', async () => {
    const body = await Drafter.draftTechVoice(DAY0);
    expect(body).toBe("Hi Marta, it's Adam from Waves. Thanks for having us out for the roach visit today! Drop a few words here: {review_url}");
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockRecordDraft.mock.calls[0][1]).toEqual({ outcome: 'drafted', body, sentences: [], reason: 'fixed_day0' });
  });

  test('the day after drops "today"; no first name or tech reads plainly', async () => {
    expect(await Drafter.draftTechVoice({ ...DAY0, serviceDate: yesterday() }))
      .toBe("Hi Marta, it's Adam from Waves. Thanks for having us out for the roach visit! Drop a few words here: {review_url}");
    expect(await Drafter.draftTechVoice({ ...DAY0, customer: { ...INPUT.customer, first_name: 'Sunset Vacation Rentals' }, recipientFirstName: 'Sunset', techName: null }))
      .toBe("Hi, it's Waves. Thanks for having us out for the roach visit today! Drop a few words here: {review_url}");
  });

  // Owner 2026-10-27: a late close hands the drafter the visit's scheduled day (YYYY-MM-DD) when it
  // had no arrival stamp (review-visit-day.js); a day string reads as that ET day.
  test('a visit worked on an earlier day, given as its scheduled day string, drops "today"', async () => {
    const { etCalendarDayOf } = require('../utils/datetime-et');
    expect(await Drafter.draftTechVoice({ ...DAY0, serviceDate: etCalendarDayOf(new Date(Date.now() - 3 * 86400000)) }))
      .toBe("Hi Marta, it's Adam from Waves. Thanks for having us out for the roach visit! Drop a few words here: {review_url}");
  });

  test('follow-up texts keep the writer', async () => {
    mockDispatch.mockResolvedValue(reply(GOOD));
    expect(await Drafter.draftTechVoice({ ...INPUT, sequenceStep: 1 })).toBe(GOOD.body);
    expect(mockDispatch).toHaveBeenCalled();
  });

  test('names outside the GSM table are folded so the line stays GSM-7 (two segments at most)', () => {
    const { countSegments } = require('../services/messaging/segment-counter');
    const body = Drafter.__private.fixedDay0Line({ firstName: 'Álvaro', techName: 'Zoë Ćirić', stepKind: 'day0' });
    expect(body.startsWith("Hi Alvaro, it's Zoe from Waves.")).toBe(true);
    expect(countSegments(body.replace('{review_url}', 'portal.wavespestcontrol.com/l/abcdefghij'))).toMatchObject({ encoding: 'GSM_7' });
  });

  test('a name past the cap is dropped, so the line stays within two segments', () => {
    const { countSegments } = require('../services/messaging/segment-counter');
    const long = 'A'.repeat(180);
    const body = Drafter.__private.fixedDay0Line({ firstName: long, techName: long, stepKind: 'day0' });
    expect(body).toBe("Hi, it's Waves. Thanks for having us out today! Mind dropping a quick review? {review_url}");
    const atCap = Drafter.__private.fixedDay0Line({ firstName: 'B'.repeat(20), techName: 'C'.repeat(20), stepKind: 'day0' });
    expect(atCap.startsWith(`Hi ${'B'.repeat(20)}, it's ${'C'.repeat(20)} from Waves.`)).toBe(true);
    expect(countSegments(atCap.replace('{review_url}', 'portal.wavespestcontrol.com/l/abcdefghij')).segmentCount).toBeLessThanOrEqual(2);
  });
});

describe('fact check — every sentence backed by the record (owner ruling 2026-10-01)', () => {
  const judge = (verdicts) => mockFactCheck.mockImplementation(async (_p, req) => ({
    ok: true,
    json: { sentences: factInput(req).sentences.map((sentence, i) => ({ sentence, off_limits: false, ...verdicts[i] })) },
  }));

  test('runs on the fast verifier lane, sees the record but not what Waves already sent', async () => {
    mockTables.review_requests = [{ sequence_step: 0, channel: 'sms', custom_body: 'Earlier touch about the sink', template_key: 'day0_ask_tech_voice' }];
    mockTables.sms_log = [...SMS, { direction: 'outbound', message_body: 'Thanks again for having me out. A Google review would help: x', created_at: new Date() }];
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    expect(await Drafter.draftTechVoice({ ...INPUT, sequenceStep: 1 })).toBe(GOOD.body);
    const req = mockFactCheck.mock.calls[0][1];
    expect(req.jsonSchema).toBeDefined();
    const { record, sentences } = factInput(req);
    expect(record).toContain('I need to go to work');
    expect(record).not.toContain('Earlier touch about the sink');
    // Nothing Waves texted either: an earlier review ask in sms_log cannot back a claim.
    expect(record).not.toContain('Thanks again for having me out');
    expect(sentences).toHaveLength(3);
  });

  test("a customer who shares the technician's first name gets the draft", async () => {
    const body = "Hi Adam, it's Adam from Waves. I flagged moisture under the kitchen sink for your property group. Mind dropping a quick review? {review_url}";
    mockDispatch.mockResolvedValue(reply({ body, details: GOOD.details.slice(1) }));
    judge([{ greeting_only: true }, { supported: true, quotes: ['Moisture under the kitchen sink', 'raising it with the property group'] }, { ask_only: true }]);
    const input = { ...INPUT, customer: { ...INPUT.customer, first_name: 'Adam' }, recipientFirstName: 'Adam' };
    expect(await Drafter.draftTechVoice(input)).toBe(body);
    // Only the customer's own name: another customer is never greeted by it.
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    // Talking about the technician by name is still refused.
    mockDispatch.mockResolvedValue(reply({ body: body.replace('I flagged', 'Adam flagged'), details: GOOD.details.slice(1) }));
    expect(await Drafter.draftTechVoice(input)).toBeNull();
    expect(mockRecordDraft.mock.calls.at(-1)[1].reason).toBe('not_tech_voice');
  });

  test('every refused draft is kept with its reason and what the fact check said', async () => {
    const emoji = { ...GOOD, body: `${GOOD.body} \u{1F600}` };
    mockDispatch.mockResolvedValueOnce(reply(emoji)).mockResolvedValueOnce(reply(GOOD));
    judge([{ supported: false, quotes: [] }, { supported: true, quotes: ['Moisture under the kitchen sink'] }, { ask_only: true }]);
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    const { rejected } = mockRecordDraft.mock.calls[0][1];
    expect(rejected.map((d) => d.reason)).toEqual(['emoji', 'unsupported_sentence']);
    expect(rejected[1]).toMatchObject({ body: GOOD.body, factCheck: [{ supported: false }, { supported: true }, { ask_only: true }] });
  });

  test('an invented personal detail is refused: redraft once, then the template', async () => {
    const baby = { body: "It's Adam, I know you had to get to work. So happy about your new baby! Mind dropping a quick review? {review_url}", details: GOOD.details.slice(0, 1) };
    mockDispatch.mockResolvedValue(reply(baby));
    judge([{ ask_only: false, supported: true, quotes: ['I need to go to work'] }, { ask_only: false, supported: false, quotes: [] }, { ask_only: true, supported: false, quotes: [] }]);
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    expect(mockDispatch).toHaveBeenCalledTimes(2);
    expect(mockDispatch.mock.calls[1][1].system).toContain('REJECTED (unsupported sentence: ');
  });

  test('the checker cannot vouch with a quote that is not in the record', async () => {
    mockDispatch.mockResolvedValue(reply(GOOD));
    judge([{ ask_only: false, supported: true, quotes: ['she just had a baby'] }, { ask_only: false, supported: true, quotes: ['Moisture under the kitchen sink'] }, { ask_only: true, supported: false, quotes: [] }]);
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
  });

  test('a sentence with content can never pass as a bare review request', async () => {
    const sneaky = { ...GOOD, body: "It's Adam, I know you had to get to work. Congrats on the baby, mind dropping a quick review? {review_url}", details: GOOD.details.slice(0, 1) };
    mockDispatch.mockResolvedValue(reply(sneaky));
    judge([{ ask_only: false, supported: true, quotes: ['I need to go to work'] }, { ask_only: true, supported: false, quotes: [] }]);
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    const { isAskOnlySentence } = Drafter.__private;
    expect(isAskOnlySentence('Marta, a Google review would really help: {review_url}', new Set(['marta']))).toBe(true);
    expect(isAskOnlySentence('A Google review would help us a lot.', new Set())).toBe(true);
    expect(isAskOnlySentence('Congrats on the baby, a Google review would help: {review_url}', new Set())).toBe(false);
    // Terminal pass 3: ordinary request wording is still a bare request.
    expect(isAskOnlySentence('Could you leave a Google review? {review_url}', new Set())).toBe(true);
    expect(isAskOnlySentence('Can you please share a Google review? {review_url}', new Set())).toBe(true);
  });

  test('every verdict must judge the sentence actually being sent', async () => {
    mockDispatch.mockResolvedValue(reply(GOOD));
    mockFactCheck.mockImplementation(async (_p, req) => ({
      ok: true,
      json: { sentences: factInput(req).sentences.map((sentence, i) => (i === 1
        ? { sentence: 'I need to go to work.', ask_only: false, off_limits: false, supported: true, quotes: ['I need to go to work'] }
        : approveAll(req).json.sentences[i])) },
    }));
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
  });

  test('Codex r2: a record-backed but off-limits sentence (household, health, product) is refused by the checker verdict', async () => {
    mockDispatch.mockResolvedValue(reply(GOOD));
    judge([{ ask_only: false, off_limits: true, supported: true, quotes: ['I need to go to work'] }, { ask_only: false, supported: true, quotes: ['Moisture under the kitchen sink'] }, { ask_only: true, supported: false, quotes: [] }]);
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    expect(mockDispatch.mock.calls[1][1].system).toContain('REJECTED (off limits topic)');
    // A missing off_limits verdict counts as off limits (fail closed).
    mockDispatch.mockReset().mockResolvedValue(reply(GOOD));
    mockFactCheck.mockReset().mockImplementation(async (_p, req) => ({ ok: true, json: { sentences: approveAll(req).json.sentences.map(({ off_limits: _o, ...rest }) => rest) } }));
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
  });

  test('Codex r3: one time budget covers write, check and redraft; each call gets only what is left', async () => {
    let now = 1_000_000;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const ungrounded = { ...GOOD, details: [{ text: 'had to get to work', source_quote: 'words nobody said' }] };
      // The first write takes 57 s and is rejected: no time is left for a redraft.
      mockDispatch.mockImplementation(async () => { now += 57_000; return reply(ungrounded); });
      expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
      expect(mockDispatch).toHaveBeenCalledTimes(1);
      const [, req, opts] = mockDispatch.mock.calls[0];
      expect(req.timeoutMs).toBeLessThanOrEqual(60_000);
      expect(opts).toMatchObject({ hardDeadline: true });
    } finally {
      spy.mockRestore();
    }
  });

  test('Codex r1: the checker rules ride the system channel; the user message is data only', async () => {
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice(INPUT);
    const req = mockFactCheck.mock.calls[0][1];
    expect(req.system).toContain('ask_only');
    expect(req.text).not.toContain('ask_only');
    expect(req.text.startsWith('FACT CHECK DATA')).toBe(true);
  });

  test('terminal pass 5: a bare thanks needs no quote, but a thanks with a claim still does', async () => {
    const thanks = { ...GOOD, body: "It's Adam, I know you had to get to work. Thanks again. Mind dropping a quick review? {review_url}", details: GOOD.details.slice(0, 1) };
    mockDispatch.mockResolvedValue(reply(thanks));
    judge([{ ask_only: false, supported: true, quotes: ['I need to go to work'] }, { ask_only: false, greeting_only: true, supported: true, quotes: [] }, { ask_only: true, supported: false, quotes: [] }]);
    expect(await Drafter.draftTechVoice(INPUT)).toBe(thanks.body);
    const { isGreetingOnlySentence } = Drafter.__private;
    expect(isGreetingOnlySentence('Thanks again.', new Set())).toBe(true);
    expect(isGreetingOnlySentence("It's Adam.", new Set(['adam']))).toBe(true);
    expect(isGreetingOnlySentence('Thanks for the new deck.', new Set())).toBe(false);
    // Terminal pass 6: first-person requests are bare requests too.
    const { isAskOnlySentence } = Drafter.__private;
    expect(isAskOnlySentence('Would you leave me a Google review? {review_url}', new Set())).toBe(true);
    expect(isAskOnlySentence('A Google review would mean a lot to me.', new Set())).toBe(true);
  });

  test('terminal pass 5: every record line carries its date, and today is stated', async () => {
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    mockTables.sms_log = [{ direction: 'inbound', message_body: 'I saw ants today', created_at: new Date('2026-09-10T15:00:00Z') }];
    // A fixed visit date: the message must sit inside the visit window whatever day the suite runs.
    await Drafter.draftTechVoice({ ...INPUT, serviceDate: '2026-09-15' });
    const text = mockDispatch.mock.calls[0][1].text;
    expect(text).toMatch(/\[customer, 2026-09-10 \d{2}:\d{2} ET\] I saw ants today/);
    expect(text).toMatch(/Today: \d{4}-\d{2}-\d{2}/);
  });

  test('terminal pass 6: a hyphenated name passes the greeting check end to end', async () => {
    const hi = { ...GOOD, body: "Hi Mary-Jane. I know you had to get to work. Mind dropping a quick review? {review_url}", details: GOOD.details.slice(0, 1) };
    mockDispatch.mockResolvedValue(reply(hi));
    judge([{ ask_only: false, greeting_only: true, supported: true, quotes: [] }, { ask_only: false, supported: true, quotes: ['I need to go to work'] }, { ask_only: true, supported: false, quotes: [] }]);
    expect(await Drafter.draftTechVoice({ ...INPUT, recipientFirstName: 'Mary-Jane', customer: { id: 'cust-1', first_name: 'Mary-Jane', phone: '+19415550100' } })).toBe(hi.body);
  });

  test('GitHub r1: the fact check starts on the provider the writer did not use', async () => {
    mockDispatch.mockResolvedValueOnce({ ...reply(GOOD), provider: 'anthropic' });
    await Drafter.draftTechVoice(INPUT);
    expect(mockFactCheck.mock.calls[0][0].primary.provider).toBe('openai');
    mockFactCheck.mockClear();
    mockDispatch.mockResolvedValueOnce({ ...reply(GOOD), provider: 'openai' });
    await Drafter.draftTechVoice(INPUT);
    const policy = mockFactCheck.mock.calls[0][0];
    expect(policy.primary.provider).toBe('anthropic');
    expect(policy.fallback.provider).toBe('openai');
  });

  test('GitHub r1 / #5524 r19: a draft failing the code checks fails its leg in the dispatcher (so the other provider gets a turn); an unavailable checker marks nothing', async () => {
    const ungrounded = { ...GOOD, details: [{ text: 'had to get to work', source_quote: 'words nobody said' }] };
    mockDispatch.mockResolvedValue(reply(ungrounded));
    await Drafter.draftTechVoice(INPUT);
    // The dispatcher's validator is what refuses it (real dispatchWithFallback then tries the fallback leg).
    expect(mockDispatch.mock.calls[0][2].validate(reply(ungrounded))).toBe('ungrounded_detail');
    expect(mockDispatch.mock.calls[0][2].validate(reply(GOOD))).toBeNull();
    mockRejectCall.mockClear();
    mockDispatch.mockReset().mockResolvedValue(reply(GOOD));
    mockFactCheck.mockReset().mockResolvedValue({ ok: false });
    await Drafter.draftTechVoice(INPUT);
    expect(mockRejectCall).not.toHaveBeenCalled();
  });

  test('GitHub r3: a fact-check refusal marks the adapter result the validator saw, not the dispatcher copy', async () => {
    const adapterResults = [];
    mockDispatch.mockImplementation(async (_policy, _payload, opts) => {
      const adapter = { ...reply(GOOD), provider: 'anthropic' };
      adapterResults.push(adapter);
      expect(opts.validate(adapter)).toBeNull();
      return { ...adapter, alreadyValidated: true }; // the real dispatcher validates once, on the adapter's own result
    });
    judge([{ ask_only: false, supported: false, quotes: [] }, { ask_only: false, supported: false, quotes: [] }, { ask_only: true, supported: false, quotes: [] }]);
    await Drafter.draftTechVoice(INPUT);
    expect(mockRejectCall).toHaveBeenCalledTimes(2);
    expect(mockRejectCall.mock.calls[0][0]).toBe(adapterResults[0]);
    expect(mockRejectCall.mock.calls[1][0]).toBe(adapterResults[1]);
  });

  test('GitHub r3: a review request that coaches the sentiment is refused', () => {
    const rec = 'I need to go to work.';
    const verify = ({ body }) => Drafter.verifyTechVoiceDraft(
      { body, details: [{ text: 'had to get to work', source_quote: 'I need to go to work' }] },
      { channel: 'sms', firstName: 'Marta', techName: 'Adam Benetti', termite: false, corpus: rec, ownWords: rec },
    );
    expect(verify({ body: 'I know you had to get to work. Please give me a great review: {review_url}' })).toBe('coached_review');
    expect(verify({ body: 'I know you had to get to work. A glowing review would help: {review_url}' })).toBe('coached_review');
    expect(Drafter.__private.isAskOnlySentence('Please give me a great Google review: {review_url}', new Set())).toBe(false);
    // "It would be great" is not an adjective on the review.
    expect(verify({ body: 'I know you had to get to work. A quick review would be great: {review_url}' })).toBeNull();
  });

  test('GitHub r3: a self-introduction counts as a greeting only when it names the technician', () => {
    const { isGreetingOnlySentence } = Drafter.__private;
    expect(isGreetingOnlySentence("I'm here.", new Set(['adam']))).toBe(false);
    expect(isGreetingOnlySentence('This is Adam here.', new Set(['adam']))).toBe(true);
    expect(isGreetingOnlySentence('Hi Marta!', new Set(['marta']))).toBe(true);
    // GitHub r4: the customer's name greets, it never introduces.
    expect(isGreetingOnlySentence("It's Marta.", new Set(['marta', 'adam']), new Set(['adam']))).toBe(false);
    expect(isGreetingOnlySentence("It's Adam.", new Set(['marta', 'adam']), new Set(['adam']))).toBe(true);
  });

  test('replay 10-03: the customer greeted by name before the introduction is still only a greeting', () => {
    const { isGreetingOnlySentence } = Drafter.__private;
    const names = new Set(['kevin', 'adam']);
    const tech = new Set(['adam']);
    expect(isGreetingOnlySentence("Kevin, it's Adam.", names, tech)).toBe(true);
    expect(isGreetingOnlySentence("Hi Kevin, it's Adam.", names, tech)).toBe(true);
    expect(isGreetingOnlySentence('Kevin, Adam here.', names, tech)).toBe(false);
    // the introduction must still name the technician, and nothing else may ride along
    expect(isGreetingOnlySentence("Adam, it's Kevin.", names, tech)).toBe(false);
    expect(isGreetingOnlySentence("Kevin, I'm here.", names, tech)).toBe(false);
    expect(isGreetingOnlySentence("Kevin, it's Adam with the new deck.", names, tech)).toBe(false);
  });

  test('replay 10-03: the writer is told which places a detail may come from, and a refused draft is told the rule it broke', () => {
    const { buildTechVoiceSystemPrompt, redraftNote, buildTechVoiceFacts } = Drafter.__private;
    const system = buildTechVoiceSystemPrompt('followup', 7);
    expect(system).toContain('SOURCES (mandatory)');
    expect(system).toContain('texts marked [customer]');
    expect(system).toContain('lines that start with "Caller:" in a call transcript marked inbound');
    expect(system).toContain('PHONE CALLS summaries, texts marked [waves]');
    expect(redraftNote('ungrounded_detail')).toMatch(/^YOUR PREVIOUS DRAFT WAS REJECTED \(ungrounded detail: a source_quote was not copied exactly from a SOURCE/);
    expect(redraftNote('off_limits_topic')).toBe('YOUR PREVIOUS DRAFT WAS REJECTED (off limits topic). Write a new one that follows every rule.');
    // the transcript says whether its Caller lines can be a source
    const call = (direction) => buildTechVoiceFacts({ firstName: 'Kevin', serviceType: 'Pest Control', techName: 'Adam', serviceDaysAgo: 0, termite: false,
      ctx: { report: [], sms: [], emails: [], priorTouches: [], calls: [{ direction, created_at: new Date('2026-10-01T15:00:00Z'), call_summary: 'x', transcript: 'Caller: hi' }] } });
    expect(call('inbound')).toMatch(/NEWEST CALL TRANSCRIPT \(inbound, /);
    expect(call('outbound-api')).toMatch(/NEWEST CALL TRANSCRIPT \(outbound, /);
    expect(call(null)).toMatch(/NEWEST CALL TRANSCRIPT \(outbound, /);
  });

  test("GitHub r1: the writer's answer is read from the dispatcher's tolerant parse", async () => {
    mockDispatch.mockResolvedValueOnce({ ok: true, text: 'Here you go:\n```json\n{"body": "x",}\n```', json: { ...GOOD } });
    expect(await Drafter.draftTechVoice(INPUT)).toBe(GOOD.body);
  });

  test('GitHub r1: an email that did not authenticate as its own domain is not the customer\'s words', async () => {
    mockTables.emails = [
      { id: 'e1', subject: null, from_address: 'marta@example.com', authentication_results: 'mx.google.com; dkim=pass header.i=@example.com; spf=pass smtp.mailfrom=example.com', body_text: 'Authentic note about the garage door.', received_at: new Date() },
      { id: 'e2', subject: null, from_address: 'marta@example.com', authentication_results: 'mx.google.com; dkim=fail; spf=fail', body_text: 'Spoofed: congrats on the new baby.', received_at: new Date() },
    ];
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice(INPUT);
    const text = mockDispatch.mock.calls[0][1].text;
    expect(text).toContain('Authentic note about the garage door.');
    expect(text).not.toContain('Spoofed');
  });

  test('GitHub r5: the redraft reason rides the system channel, never the data block', async () => {
    const ungrounded = { ...GOOD, details: [{ text: 'had to get to work', source_quote: 'words nobody said' }] };
    mockDispatch.mockResolvedValueOnce(reply(ungrounded)).mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice(INPUT);
    expect(mockDispatch.mock.calls[1][1].system).toContain('REJECTED (ungrounded detail: ');
    expect(mockDispatch.mock.calls[1][1].text).not.toContain('REJECTED');
  });

  test('GitHub r5: history is scoped to the visit (a month before through the visit day)', async () => {
    mockTables.sms_log = [
      { direction: 'inbound', message_body: 'Ants by the back door again', created_at: new Date('2026-09-20T15:00:00Z') },
      { direction: 'inbound', message_body: 'Can you quote rodent work next month', created_at: new Date('2026-09-29T15:00:00Z') },
      { direction: 'inbound', message_body: 'Old roof rat question', created_at: new Date('2026-07-01T15:00:00Z') },
    ];
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice({ ...INPUT, serviceDate: '2026-09-25' });
    const text = mockDispatch.mock.calls[0][1].text;
    expect(text).toContain('Ants by the back door again');
    expect(text).not.toContain('rodent work');
    expect(text).not.toContain('roof rat');
  });

  test('GitHub r5: a detail cited only from the record header (a name) is not a visit detail', () => {
    const rec = 'Customer first name: Marta\nTechnician (you): Adam';
    const v = Drafter.verifyTechVoiceDraft(
      { body: "Hi Marta! It's Adam. Mind dropping a quick review? {review_url}", details: [{ text: 'Marta', source_quote: 'Customer first name: Marta' }] },
      { channel: 'sms', firstName: 'Marta', techName: 'Adam', termite: false, corpus: rec, ownWords: 'German cockroaches in the kitchen.' },
    );
    expect(v).toBe('ungrounded_detail');
  });

  test('#5524 r1 P1: a checker quote must share a content word with its sentence', async () => {
    const baby = { body: "It's Adam, I know you had to get to work. So happy about your new baby! Mind dropping a quick review? {review_url}", details: GOOD.details.slice(0, 1) };
    mockDispatch.mockResolvedValue(reply(baby));
    // The checker wrongly vouches for the invented sentence with a real but unrelated line.
    judge([{ ask_only: false, supported: true, quotes: ['I need to go to work'] }, { ask_only: false, supported: true, quotes: ['I need to go to work'] }, { ask_only: true, supported: false, quotes: [] }]);
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    expect(mockDispatch.mock.calls[1][1].system).toContain('REJECTED (unsupported sentence: ');
  });

  test('#5524 r1: the visit bound is applied in the query, before the row limit', async () => {
    const whereCalls = [];
    db.mockImplementation((table) => {
      const q = builder(table);
      const orig = q.where;
      q.where = jest.fn((...args) => { whereCalls.push([table, ...args]); return orig(...args); });
      return q;
    });
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice({ ...INPUT, serviceDate: '2026-09-15', customer: { ...INPUT.customer, phone: '+19415550100' } });
    const bound = whereCalls.find(([t, col, op]) => t === 'sms_log' && col === 'created_at' && op === '<');
    expect(bound).toBeDefined();
    expect(bound[3].toISOString()).toBe('2026-09-16T04:00:00.000Z'); // midnight ET starting the next day
    expect(mockGetRecentCalls.mock.calls[0][1].before.toISOString()).toBe('2026-09-16T04:00:00.000Z');
  });

  test('#5524 r1: a satisfaction condition split from the review sentence is refused', () => {
    const rec = 'I need to go to work.';
    const v = Drafter.verifyTechVoiceDraft(
      { body: 'I know you had to get to work. If you were happy with the visit. Would you leave a review? {review_url}', details: [{ text: 'had to get to work', source_quote: 'I need to go to work' }] },
      { channel: 'sms', firstName: 'Marta', techName: 'Adam', termite: false, corpus: rec, ownWords: rec },
    );
    expect(v).toBe('satisfaction_condition');
    expect(Drafter.verifyDraftBody('Aaron, if you were happy with the visit. Would you leave a review? {review_url}', { firstName: 'Aaron' })).toBe('satisfaction_condition');
  });

  test('#5524 r7: the sender filter runs in the email query, before the row limit', async () => {
    const raws = [];
    db.mockImplementation((table) => {
      const q = builder(table);
      if (table === 'emails') {
        const orig = q.whereRaw;
        q.whereRaw = (sql, b) => { raws.push([sql, b]); return orig ? orig(sql, b) : q; };
      }
      return q;
    });
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice(INPUT);
    expect(raws).toContainEqual(['lower(from_address) LIKE ?', ['%marta@example.com%']]);
  });

  test('#5524 r2 P1: an email attached by display name from another address is not the customer\'s words', async () => {
    const auth = (d) => `mx.google.com; dkim=pass header.i=@${d}`;
    mockTables.emails = [
      { id: 'e1', subject: null, from_address: 'Marta@Example.com', authentication_results: auth('example.com'), body_text: 'Her own note about the lanai.', received_at: new Date() },
      { id: 'e2', subject: null, from_address: 'someone@other.org', authentication_results: auth('other.org'), body_text: 'A stranger mentions a new baby.', received_at: new Date() },
    ];
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice(INPUT);
    const text = mockDispatch.mock.calls[0][1].text;
    expect(text).toContain('Her own note about the lanai.');
    expect(text).not.toContain('new baby');
  });

  test('#5524 r2 P1: shared stop words (stemmed) never count as quote overlap', () => {
    const { quoteSharesContent, detailSupportedByQuote } = Drafter.__private;
    expect(quoteSharesContent('There was a new baby at the house.', 'There were ants in the kitchen', new Set())).toBe(false);
    expect(detailSupportedByQuote('there was a new baby', 'There were ants in the kitchen')).toBe(false);
    expect(quoteSharesContent('Ants were busy in the kitchen.', 'There were ants in the kitchen', new Set())).toBe(true);
  });

  test('#5524 r3 P1: every clause needs its own backing; a quote for the ants does not cover "your new baby"', async () => {
    const both = { body: "It's Adam, I know you had to get to work. You mentioned the moisture under the sink and your new baby. Mind dropping a quick review? {review_url}", details: GOOD.details };
    mockDispatch.mockResolvedValue(reply(both));
    judge([{ ask_only: false, supported: true, quotes: ['I need to go to work'] }, { ask_only: false, supported: true, quotes: ['Moisture under the kitchen sink'] }, { ask_only: true, supported: false, quotes: [] }]);
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    // A quote per claim, each really in the record, passes.
    const { sentenceClauses } = Drafter.__private;
    expect(sentenceClauses('You mentioned the moisture under the sink and your new baby.')).toHaveLength(2);
    expect(sentenceClauses("It's Adam, thanks again.", new Set(['adam']))).toHaveLength(0);
  });

  test('#5524 r3: "Adam is here." is not an introduction; "It\'s Adam." is', () => {
    const { isGreetingOnlySentence } = Drafter.__private;
    const names = new Set(['marta', 'adam']);
    const tech = new Set(['adam']);
    expect(isGreetingOnlySentence('Adam is here.', names, tech)).toBe(false);
    expect(isGreetingOnlySentence("Hi, it's Adam.", names, tech)).toBe(true);
    expect(isGreetingOnlySentence('This is Adam here.', names, tech)).toBe(true);
  });

  test('#5524 r3: a thanks for a review already left is not a request', () => {
    const { isAskOnlySentence } = Drafter.__private;
    expect(isAskOnlySentence('Thanks for your Google review. {review_url}', new Set())).toBe(false);
    expect(isAskOnlySentence('Thanks, a Google review would help: {review_url}', new Set())).toBe(true);
  });

  test('#5524 r4 P1: a quote must cover the facts inside a clause, not just one word', () => {
    const { quoteSharesContent } = Drafter.__private;
    expect(quoteSharesContent("I saw ants in your new baby's nursery", 'ants outside the kitchen', new Set())).toBe(false);
    // Honest paraphrase of a report line still passes.
    expect(quoteSharesContent('I flagged moisture under the kitchen sink for your property group',
      'Moisture under the kitchen sink that may lead to mildew; suggested raising it with the property group', new Set())).toBe(true);
    // A pest / property word missing from the quotes always fails.
    expect(quoteSharesContent('moisture under the kitchen sink and the attic', 'Moisture under the kitchen sink', new Set())).toBe(false);
  });

  test('#5524 r4 P1: from calls, only the caller\'s labeled turns count as the customer\'s words', () => {
    const { callerTurns } = Drafter.__private;
    expect(callerTurns('Agent: we just had a new baby at the office\nCaller: the ants are back by the lanai', 'inbound')).toBe('the ants are back by the lanai');
    expect(callerTurns('no labels at all here', 'inbound')).toBe('');
    expect(callerTurns('Caller: the ants are back', null)).toBe('');
    // #5524 r6: outbound recordings can swap the labels, so they never count.
    expect(callerTurns('Agent: hi\nCaller: we just had a new baby', 'outbound')).toBe('');
    expect(callerTurns('Agent: hi\nCaller: the ants are back', 'outbound-api')).toBe('');
  });

  test('#5524 r5 P1: the fact-check record holds only the caller\'s call turns, never the summary or staff turns', async () => {
    mockGetRecentCalls.mockResolvedValue([{ direction: 'inbound', from_phone: '+19415550100', created_at: new Date(), call_summary: 'Office said the tech has a new baby',
      transcript: 'Agent: our tech just had a new baby\nCaller: the ants are back by the lanai' }]);
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice({ ...INPUT, customer: { ...INPUT.customer, phone: '+19415550100' } });
    const { record } = factInput(mockFactCheck.mock.calls[0][1]);
    expect(record).toContain('the ants are back by the lanai');
    expect(record).not.toMatch(/new baby/);
  });

  test('#5524 r8: the writer is never handed the treated-areas list to list', async () => {
    mockTables.service_records = [{ structured_notes: JSON.stringify({ ...REPORT, areasTreated: ['Kitchen', 'Garage', 'Lanai'] }) }];
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice(INPUT);
    const text = mockDispatch.mock.calls[0][1].text;
    expect(text).not.toMatch(/Areas treated/);
    expect(text).toContain('Moisture under the kitchen sink');
  });

  test('replay 10-03: the closeout\'s customer-interaction code reaches the writer as words a detail can cite', async () => {
    const text = async (customerInteraction) => {
      mockDispatch.mockReset();
      mockTables.service_records = [{ structured_notes: JSON.stringify({ ...REPORT, customerInteraction }) }];
      mockDispatch.mockResolvedValueOnce(reply(GOOD));
      await Drafter.draftTechVoice(INPUT);
      return mockDispatch.mock.calls[0][1].text;
    };
    const spoke = await text('tech_home_spoke_with_them');
    expect(spoke).toContain('- Conversation with the customer: The customer was home. I talked with them in person; we spoke during the visit.');
    expect(spoke).not.toContain('tech_home_spoke_with_them');
    expect(await text('not_home_full_access')).toContain('The customer was not home, so I missed them. I had full access to the property.');
    // a recorded concern says nothing about who was home
    const concern = await text('customer_specific_concern');
    expect(concern).toContain('- Conversation with the customer: The customer had a specific concern for this visit.');
    expect(concern).not.toMatch(/Conversation with the customer:[^\n]*\bhome\b/);
    expect(await text('not_home_partial_access')).toContain('I had only partial access to the property.');
    // an unknown code is still shown, as words
    expect(await text('left_note_on_door')).toContain('- Conversation with the customer: left note on door');
    const { detailSupportedByQuote } = Drafter.__private;
    expect(detailSupportedByQuote('Good talking with you', 'I talked with them in person')).toBe(true);
    expect(detailSupportedByQuote('Sorry I missed you', 'so I missed them')).toBe(true);
  });

  test('#5524 r11: third-person or office narration is not the technician\'s voice', () => {
    const rec = 'German cockroaches in the kitchen. I need to go to work.';
    const v = (body) => Drafter.verifyTechVoiceDraft(
      { body, details: [{ text: 'had to get to work', source_quote: 'I need to go to work' }] },
      { channel: 'sms', firstName: 'Marta', techName: 'Adam Benetti', termite: false, corpus: rec, ownWords: rec },
    );
    expect(v('Adam knows you had to get to work. A review would help: {review_url}')).toBe('not_tech_voice');
    expect(v('Our team knows you had to get to work. A review would help: {review_url}')).toBe('not_tech_voice');
    expect(v("It's Adam, I know you had to get to work. A review would help: {review_url}")).toBeNull();
    // #5524 r12: the company as narrator is not the tech's voice; "from Waves" is fine.
    expect(v('Waves knows you had to get to work. A review would help: {review_url}')).toBe('not_tech_voice');
    expect(v("It's Adam from Waves, I know you had to get to work. A review would help: {review_url}")).toBeNull();
  });

  test('#5524 r13 P1: "today" holds only on a quote from a line dated today (the visit day for report lines)', () => {
    const { timingUnsupported } = Drafter.__private;
    const today = require('../utils/datetime-et').etCalendarDayOf(new Date());
    const lines = ['- [customer, 2026-09-10] I saw ants by the door', `- [customer, ${today}] the ants are back by the door`, '- Observations: Moisture under the kitchen sink'];
    expect(timingUnsupported('You saw ants today.', ['I saw ants by the door'], lines, '2026-09-10')).toBe(true);
    expect(timingUnsupported('You saw ants today.', ['the ants are back by the door'], lines, '2026-09-10')).toBe(false);
    // An undated report line is the visit day: fine for "today" on a same-day visit, not otherwise.
    expect(timingUnsupported('I found moisture under the sink today.', ['Moisture under the kitchen sink'], lines, today)).toBe(false);
    // #5524 r19: a part of the day needs a clock time or the word itself; an undated report line has neither.
    expect(timingUnsupported('I found moisture under the sink this morning.', ['Moisture under the kitchen sink'], lines, today)).toBe(true);
    const timed = [`- [customer, ${today} 08:14 ET] the ants are back by the door`, `- [customer, ${today} 19:40 ET] ants again tonight`];
    expect(timingUnsupported('You saw the ants back by the door this morning.', ['the ants are back by the door'], timed, today)).toBe(false);
    expect(timingUnsupported('You saw ants again this morning.', ['ants again tonight'], timed, today)).toBe(true);
    expect(timingUnsupported('I found moisture under the sink this morning.', ['Moisture under the kitchen sink'], lines, '2026-09-10')).toBe(true);
    expect(timingUnsupported('I found moisture under the sink.', ['Moisture under the kitchen sink'], lines, '2026-09-10')).toBe(false);
  });

  test('#5524 r13: narration with no narrator is not the technician\'s voice', () => {
    const { notTechVoice } = Drafter.__private;
    expect(notTechVoice('Ants were active in the kitchen. A review would help: {review_url}', 'Adam')).toBe(true);
    expect(notTechVoice("It's Adam. Ants were active in the kitchen. Quick review: {review_url}", 'Adam')).toBe(false);
    expect(notTechVoice("It's great. Ants were active. {review_url}", 'Adam')).toBe(true);
  });

  test('#5524 r14 P1: every other relative time is closed off — durations need a weeks quote, "a week since the visit" only 6-8 days on', () => {
    const { timingUnsupported } = Drafter.__private;
    const et = require('../utils/datetime-et').etCalendarDayOf;
    const today = et(new Date());
    const weekAgo = et(new Date(Date.now() - 7 * 86400000));
    const monthAgo = et(new Date(Date.now() - 30 * 86400000));
    expect(timingUnsupported('I saw ants last week.', ['saw ants'], [], today)).toBe(true);
    expect(timingUnsupported('You mentioned ants 3 days ago.', ['ants'], [], today)).toBe(true);
    expect(timingUnsupported('Some activity for up to two weeks is normal.', ['some activity for up to two weeks is normal'], ['- Observations: some activity for up to two weeks is normal'], today)).toBe(false);
    expect(timingUnsupported('Some activity for up to two weeks is normal.', ['some activity'], [], today)).toBe(true);
    expect(timingUnsupported('It has been a week since the first treatment.', ['first of two treatments'], [], weekAgo)).toBe(false);
    expect(timingUnsupported('It has been a week since the first treatment.', ['first of two treatments'], [], monthAgo)).toBe(true);
  });

  test('#5524 r14 P1: a forward "see you" is a promise; "good to see you today" is not', () => {
    const rec = 'I need to go to work.';
    const v = (body) => Drafter.verifyTechVoiceDraft(
      { body, details: [{ text: 'had to get to work', source_quote: 'I need to go to work' }] },
      { channel: 'sms', firstName: 'Marta', techName: 'Adam', termite: false, corpus: rec, ownWords: rec },
    );
    expect(v('I know you had to get to work. See you Friday. Quick review: {review_url}')).toBe('commitment');
    expect(v('I know you had to get to work. Looking forward to the next one. Quick review: {review_url}')).toBe('commitment');
    expect(v('Good to see you today, I know you had to get to work. Quick review: {review_url}')).toBeNull();
  });

  test('#5524 r16 P1: a weekday must be the cited line\'s weekday, and "last <weekday>" within the past week', () => {
    const { timingUnsupported } = Drafter.__private;
    const et = require('../utils/datetime-et').etCalendarDayOf;
    const recent = et(new Date(Date.now() - 3 * 86400000));
    const wd = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(`${recent}T12:00:00Z`).getUTCDay()];
    const lines = ['- [customer, 2026-09-04] I mentioned ants by the door', `- [customer, ${recent}] ants again by the lanai`];
    expect(timingUnsupported('You mentioned ants last Friday.', ['I mentioned ants by the door'], lines, '2026-09-04')).toBe(true); // a month-old Friday
    expect(timingUnsupported(`You mentioned ants last ${wd}.`, ['ants again by the lanai'], lines, '2026-09-04')).toBe(false);
    expect(timingUnsupported('You mentioned ants on Tuesday.', ['I mentioned ants by the door'], lines, '2026-09-04')).toBe(true); // 09-04 was a Friday
  });

  test('#5524 r16 P1: completion verbs are result claims ("I stopped the ants")', () => {
    const rec = 'I need to go to work.';
    const v = (body) => Drafter.verifyTechVoiceDraft(
      { body, details: [{ text: 'had to get to work', source_quote: 'I need to go to work' }] },
      { channel: 'sms', firstName: 'Marta', techName: 'Adam', termite: false, corpus: rec, ownWords: rec },
    );
    for (const phrase of ['I stopped the ants', 'I cleared the nest', 'I handled the roaches', 'the ants vanished']) {
      expect(v(`I know you had to get to work, and ${phrase}. Quick review: {review_url}`)).toBe('result_claim');
    }
  });

  test('#5524 r18: a list of treated areas is refused even when the recap holds it', () => {
    const { listsTreatedAreas } = Drafter.__private;
    expect(listsTreatedAreas('I treated the front entry and garage. Quick review: {review_url}')).toBe(true);
    expect(listsTreatedAreas('Did the kitchen, under the sinks, appliance areas and wall voids.')).toBe(true);
    expect(listsTreatedAreas('I flagged moisture under the kitchen sink for your property group.')).toBe(false);
  });

  test('#5524 r21 P1: the record header never proves timing; the dated quote must carry the fact', () => {
    const { timingUnsupported } = Drafter.__private;
    const today = require('../utils/datetime-et').etCalendarDayOf(new Date());
    const lines = [`Today: ${today}. Each text, call and email below carries its own date.`, '- [customer, 2026-09-10 09:00 ET] I saw ants by the door'];
    expect(timingUnsupported('I saw ants today.', [`Today: ${today}`, 'I saw ants by the door'], lines, '2026-09-10')).toBe(true);
  });

  test('#5524 r21: timing checks keep no regex state between calls', () => {
    const { timingUnsupported } = Drafter.__private;
    // A refused duration first (no weeks quote), then the same supported duration must still pass.
    expect(timingUnsupported('Some activity for up to two weeks is normal.', ['some activity'], [], null)).toBe(true);
    expect(timingUnsupported('Some activity for up to two weeks is normal.', ['some activity for up to two weeks is normal'], ['- Observations: some activity for up to two weeks is normal'], null)).toBe(false);
  });

  test('#5524 r23 P1: a duration must match the cited one exactly (amount and range)', () => {
    const { timingUnsupported } = Drafter.__private;
    const lines = ['- Observations: activity is normal for up to two weeks'];
    const q = ['activity is normal for up to two weeks'];
    expect(timingUnsupported('Activity is normal for up to two weeks.', q, lines, null)).toBe(false);
    expect(timingUnsupported('I noted activity is normal for several weeks.', q, lines, null)).toBe(true);
    expect(timingUnsupported('Activity is normal for two weeks.', q, lines, null)).toBe(true);
  });

  test('#5524 r23: the first person must narrate the visit, not only the review request', () => {
    const { notTechVoice } = Drafter.__private;
    expect(notTechVoice('Ants were active in the kitchen. A review would help me: {review_url}', 'Adam')).toBe(true);
    expect(notTechVoice('I saw ants in the kitchen. A review would help: {review_url}', 'Adam')).toBe(false);
  });

  test('#5524 r23 P1: only calls on the account holder\'s own number are evidence', async () => {
    mockGetRecentCalls.mockResolvedValue([
      { direction: 'inbound', from_phone: '+19415550100', created_at: new Date(), call_summary: 'own call', transcript: 'Caller: the ants are back by the lanai' },
      { direction: 'inbound', from_phone: '+19415550199', created_at: new Date(), call_summary: 'tenant call', transcript: 'Caller: we just had a new baby' },
    ]);
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice({ ...INPUT, customer: { ...INPUT.customer, phone: '(941) 555-0100' } });
    const text = mockDispatch.mock.calls[0][1].text;
    expect(text).toContain('own call');
    expect(text).not.toContain('tenant call');
    // r24: the recipient's number is passed into the call query (before its limit and transcript pick).
    expect(mockGetRecentCalls.mock.calls[0][1]).toMatchObject({ phone: '(941) 555-0100' });
  });

  test('#5524 r24 pre-push: the text history is narrowed to the recipient\'s own number in the query', async () => {
    const raws = [];
    db.mockImplementation((table) => {
      const q = builder(table);
      if (table === 'sms_log') {
        const orig = q.where;
        q.whereRaw = (sql, b) => { raws.push([sql, b]); return q; };
        q.whereNot = () => q;
        q.where = jest.fn((arg, ...rest) => { if (typeof arg === 'function') { arg(q); return q; } return orig(arg, ...rest); });
        q.orWhere = jest.fn((arg) => { if (typeof arg === 'function') arg(q); return q; });
      }
      return q;
    });
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice(INPUT);
    expect(raws.some(([sql, b]) => /from_phone/.test(sql) && b[0] === '9415550100')).toBe(true);
    expect(raws.some(([sql, b]) => /to_phone/.test(sql) && b[0] === '9415550100')).toBe(true);
  });

  test('a bare link after a question stays with its sentence', () => {
    const { techVoiceSentences } = Drafter.__private;
    expect(techVoiceSentences("It's Adam. Would you leave a review? {review_url}")).toEqual(["It's Adam.", 'Would you leave a review? {review_url}']);
  });

  test('Codex r4: a fixed-copy email already sent shows as a prior touch (its generic intro)', async () => {
    mockTables.review_requests = [{ sequence_step: 1, channel: 'email', custom_body: null, template_key: 'review_request_email' }];
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice({ ...INPUT, sequenceStep: 2 });
    expect(mockDispatch.mock.calls[0][1].text).toContain('Would you leave a Google review of your recent service?');
  });

  test('Codex r1: the customer email evidence drops quoted Waves history', async () => {
    mockTables.emails = [{ id: 'e1', subject: null, from_address: 'marta@example.com', authentication_results: 'mx.google.com; dkim=pass header.i=@example.com', body_text: 'Sounds good, see you Sunday.\n\nOn Tue, Sep 29, 2026 at 9:00 AM Waves <contact@wavespestcontrol.com> wrote:\n> We sealed every gap in the garage.', received_at: new Date() }];
    mockDispatch.mockResolvedValueOnce(reply(GOOD));
    await Drafter.draftTechVoice(INPUT);
    expect(mockDispatch.mock.calls[0][1].text).toContain('Sounds good, see you Sunday.');
    expect(mockDispatch.mock.calls[0][1].text).not.toContain('sealed every gap');
  });

  test('Fable P2: a Day-0 email is prompted as the same day, never "a week after"', async () => {
    const email = { body: 'Marta, thanks for waiting this morning when you had to get to work. A Google review would help us a lot.', details: GOOD.details.slice(0, 1) };
    mockDispatch.mockResolvedValueOnce(reply(email));
    await Drafter.draftTechVoice({ ...INPUT, sequenceStep: 0, channel: 'email' });
    expect(mockDispatch.mock.calls[0][1].system).toContain('sent the same day as the visit');
    expect(mockDispatch.mock.calls[0][1].system).not.toContain('a week');
  });

  test('a wrong-length answer or an unavailable checker never sends the draft', async () => {
    mockDispatch.mockResolvedValue(reply(GOOD));
    judge([{ ask_only: false, supported: true, quotes: ['I need to go to work'] }]);
    mockFactCheck.mockImplementation(async () => ({ ok: true, json: { sentences: [{ sentence: 'x', ask_only: false, supported: true, quotes: ['I need to go to work'] }] } }));
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    mockDispatch.mockReset().mockResolvedValue(reply(GOOD));
    mockFactCheck.mockReset().mockResolvedValue({ ok: false });
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    // Unavailable is final: no redraft spent on it.
    expect(mockDispatch).toHaveBeenCalledTimes(1);
  });
});

describe('verifyTechVoiceDraft — the auto-send safety net', () => {
  const corpus = 'Moisture under the kitchen sink. I need to go to work. Sunday visit.';
  const ctx = { channel: 'sms', firstName: 'Marta', techName: 'Adam Benetti', termite: false, corpus, ownWords: corpus };
  const WORK = [{ text: 'had to get to work', source_quote: 'I need to go to work' }];
  const verify = (over, c = {}) => Drafter.verifyTechVoiceDraft(
    { ...GOOD, ...(over.body ? { details: WORK } : {}), ...over }, { ...ctx, ...c });

  test('a clean grounded draft passes', () => {
    expect(verify({})).toBeNull();
  });

  test('every detail must cite words that are in the record, and appear in the body', () => {
    expect(verify({ details: [] })).toBe('no_details');
    expect(verify({ details: [{ text: 'had to get to work', source_quote: 'you said the ants are gone' }] })).toBe('ungrounded_detail');
    expect(verify({ details: [{ text: 'your new deck', source_quote: 'I need to go to work' }] })).toBe('detail_not_in_body');
  });

  test('a cited line must back its own detail (pre-push audit P1: unrelated citation)', () => {
    const body = "It's Adam, I fixed the roof leak. Mind dropping a quick review? {review_url}";
    expect(verify({ body, details: [{ text: 'fixed the roof leak', source_quote: 'I need to go to work' }] })).toBe('detail_not_supported');
    // A paraphrase that shares the key word still passes.
    expect(verify({})).toBeNull();
  });

  test('an uncited pest, property or problem must still be in the record', () => {
    const body = 'I know you had to get to work, and I looked at the roof leak too. Mind dropping a quick review? {review_url}';
    expect(verify({ body })).toBe('ungrounded_term');
    expect(verify({ body: 'I know you had to get to work. The ants were busy. Quick review: {review_url}' })).toBe('ungrounded_term');
    // "Roach" is grounded by "cockroach" in the record; loose words like "spot" are not checked.
    const c = { corpus: `${corpus} German cockroaches.`, ownWords: `${corpus} German cockroaches.` };
    expect(verify({ body: 'I know you had to get to work. Roaches near the spot I flagged. Quick review: {review_url}' }, c)).toBeNull();
  });

  test('an observation never becomes a claimed repair or result (pre-push audit P1)', () => {
    const c = { corpus: `${corpus} Moisture under the kitchen sink; suggested raising it with the property group.` };
    const details = [{ text: 'moisture under the kitchen sink', source_quote: 'Moisture under the kitchen sink' }];
    const fixed = "It's Adam, I fixed the moisture under the kitchen sink. Mind dropping a quick review? {review_url}";
    expect(verify({ body: fixed, details }, c)).toBe('result_claim');
    const solved = "It's Adam, the moisture under the kitchen sink is solved. Mind dropping a quick review? {review_url}";
    expect(verify({ body: solved, details }, c)).toBe('result_claim');
    // A request in the record ("please fix") never grounds a claimed repair (audit round 3).
    const asked = { corpus: `${corpus} Please fix the moisture under the kitchen sink.` };
    expect(verify({ body: fixed, details }, asked)).toBe('result_claim');
    const gone = "It's Adam, the moisture under the kitchen sink is not gone yet. Mind dropping a quick review? {review_url}";
    expect(verify({ body: gone, details }, c)).toBe('result_claim');
    const cared = "It's Adam, I took care of the moisture under the kitchen sink. Mind dropping a quick review? {review_url}";
    expect(verify({ body: cared, details }, c)).toBe('result_claim');
    // Reporting the observation itself is fine.
    expect(verify({}, c)).toBeNull();
  });

  test('no promises or future visits: nothing in the record verifies them (pre-push audit P1)', () => {
    expect(verify({ body: 'I know you had to get to work. I will be back tomorrow for the next treatment. Quick review: {review_url}' })).toBe('commitment');
    expect(verify({ body: "I know you had to get to work. I'll keep an eye on it. Quick review: {review_url}" })).toBe('commitment');
    expect(verify({ body: 'I know you had to get to work. Your second visit is set. Quick review: {review_url}' })).toBe('commitment');
  });

  test('Codex r1: health and money stay out even when the record holds them', () => {
    const c = { corpus: `${corpus} Back from surgery last week. Rent is due.`, ownWords: `${corpus} Back from surgery last week. Rent is due.` };
    expect(verify({ body: 'I know you had to get to work so soon after surgery. Quick review: {review_url}' }, c)).toBe('sensitive_topic');
    expect(verify({ body: 'I know you had to get to work with rent due. Quick review: {review_url}' }, c)).toBe('sensitive_topic');
  });

  test('Codex r2: the deterministic floor also covers common conditions, products and household members', () => {
    for (const phrase of ['your asthma', 'the dialysis', 'the Talstar you asked about', 'your son let me in', 'the tenant was home']) {
      expect(verify({ body: `I know you had to get to work, and ${phrase}. Quick review: {review_url}` })).toBe('sensitive_topic');
    }
  });

  test('terminal pass 1: a question opener is not a name, and a customer named Bill is not a money topic', () => {
    expect(verify({ body: 'I know you had to get to work. Would you leave a review? {review_url}' })).toBeNull();
    expect(verify({ body: 'Bill, I know you had to get to work. Quick review: {review_url}' }, { firstName: 'Bill' })).toBeNull();
    // An actual bill is still a money topic.
    expect(verify({ body: 'Bill, I know you had to get to work and the bill is due. Quick review: {review_url}' }, { firstName: 'Bill' })).toBe('sensitive_topic');
  });

  test('terminal pass 4: "Please" opening the review request is not a name', () => {
    expect(verify({ body: 'I know you had to get to work. Please leave a quick review: {review_url}' })).toBeNull();
  });

  test('Codex r2: an email intro must name a Google review too', () => {
    const e = { channel: 'email' };
    expect(verify({ body: 'Marta, I know you had to get to work. A review would help us a lot.' }, e)).toBe('missing_google_review');
  });

  test('Codex r1: outcome wording is a result claim even when the report says it', () => {
    for (const phrase of ['activity is reduced', 'the lawn looks better', 'things are settling down', 'it is working', 'no more ants']) {
      expect(verify({ body: `I know you had to get to work, and ${phrase}. Quick review: {review_url}` })).toBe('result_claim');
    }
  });

  test('Codex r1: an invented name at the start of a sentence is still caught', () => {
    expect(verify({ body: 'I know you had to get to work. Nutmeg was great to meet. Quick review: {review_url}' })).toBe('unknown_proper_noun');
    // An ordinary opener is fine.
    expect(verify({ body: 'I know you had to get to work. Thanks again. Quick review: {review_url}' })).toBeNull();
  });

  test('stems: plural, -ing/-ed and short words', () => {
    const { ungroundedTerm, detailSupportedByQuote } = Drafter.__private;
    expect(ungroundedTerm('the lanai and pool cages', 'lanai and pool cage')).toBeNull();
    expect(ungroundedTerm('we wed', '')).toBeNull();
    expect(ungroundedTerm('checked the attic', 'garage')).toBe('attic');
    expect(detailSupportedByQuote('thanks for waiting this morning', "can't wait too long this morning")).toBe(true);
    expect(detailSupportedByQuote('your new puppies', 'I need to go to work')).toBe(false);
  });

  test('a capitalized name the customer never used is rejected (street / car / rental misreads)', () => {
    const body = "It's Adam. How is Nutmeg doing since I had to get to work? Mind dropping a quick review? {review_url}";
    expect(verify({ body })).toBe('unknown_proper_noun');
    // A weekday, Google and the tech's own name are fine.
    const ok = "It's Adam, thanks for Sunday. I know you had to get to work. Mind dropping a quick review? {review_url}";
    expect(verify({ body: ok })).toBeNull();
  });

  test('neutral: no satisfaction condition, no steering away from reviewing', () => {
    expect(verify({ body: 'If we earned it, a review would help: {review_url} I know you had to get to work.' })).toBe('satisfaction_condition');
    expect(verify({ body: 'If you were happy with it, a review means a lot: {review_url} You had to get to work.' })).toBe('satisfaction_condition');
    expect(verify({ body: 'Text me instead of posting if something is wrong. Quick review: {review_url} You had to get to work.' })).toBe('steers_from_review');
  });

  test('#5511 GitHub r2: a reply-instead-of-review route split across sentences is refused', () => {
    expect(verify({ body: 'I know you had to get to work. If anything still looks off, just reply. Otherwise a review helps: {review_url}' })).toBe('steers_from_review');
  });

  test('office / AI phrasing is rejected', () => {
    expect(verify({ body: 'I know you had to get to work. Quick review: {review_url} Questions? Just reply.' })).toBe('office_phrase');
    expect(verify({ body: "I know you had to get to work. Quick review: {review_url} Reply if anything's off." })).toBe('office_phrase');
  });

  test('termites only on a termite visit', () => {
    const body = 'I know you had to get to work, and termites were not a concern. Quick review: {review_url}';
    expect(verify({ body })).toBe('termite_off_service');
    expect(verify({ body }, { termite: true })).toBeNull();
  });

  test('SMS must not mention "Google review", must carry the link once, and fit two segments', () => {
    expect(verify({ body: 'I know you had to get to work. A Google review would help: {review_url}' })).toBe('mentions_google_review');
    expect(verify({ body: 'I know you had to get to work. Mind dropping a quick review? {review_url}' })).toBeNull();
    expect(verify({ body: 'I know you had to get to work. Mind dropping a quick review?' })).toBe('missing_link');
    expect(verify({ body: `I know you had to get to work. ${'Really. '.repeat(40)}Quick review: {review_url}` })).toBe('too_many_segments');
  });

  test('every existing compliance rule still applies', () => {
    expect(verify({ body: 'I know you had to get to work. Keep the dog off it until dry. Quick review: {review_url}' })).toBe('banned_phrase');
    expect(verify({ body: 'I know you had to get to work. review for a free treatment: {review_url}' })).toBe('banned_phrase');
    expect(verify({ body: 'I know you had to get to work. Quick review: {review_url} or g.page/r/abc' })).toBe('raw_url');
  });

  test('email: no link or placeholder, length cap', () => {
    const e = { channel: 'email' };
    expect(verify({ body: 'Marta, I know you had to get to work. A Google review would help us a lot.' }, e)).toBeNull();
    expect(verify({ body: 'Marta, I know you had to get to work. Review: {review_url}' }, e)).toBe('stray_placeholder');
    expect(verify({ body: `Marta, I know you had to get to work. ${'More words. '.repeat(60)}` }, e)).toBe('too_long');
  });
});

describe('numbers and exact quotes (#5893 follow-up; owner 2026-10-05: fix it in the prompts, keep the code checks)', () => {
  const MOUNDS = { ...REPORT, observations: 'We treated 3 mounds by the pool.' };
  const draft = (sentence) => ({
    body: `It's Adam. ${sentence} Mind dropping a quick review? {review_url}`,
    details: [{ text: 'mounds by the pool', source_quote: 'We treated 3 mounds by the pool' }],
  });
  // The checker vouches for the mounds sentence with the record's own line.
  const vouch = () => mockFactCheck.mockImplementation(async (_p, req) => ({
    ok: true,
    json: {
      sentences: factInput(req).sentences.map((sentence) => (/^It's Adam/.test(sentence)
        ? { sentence, ask_only: false, greeting_only: true, off_limits: false, supported: false, quotes: [] }
        : /\{review_url\}/.test(sentence)
          ? { sentence, ask_only: true, greeting_only: false, off_limits: false, supported: false, quotes: [] }
          : { sentence, ask_only: false, greeting_only: false, off_limits: false, supported: true, quotes: ['We treated 3 mounds by the pool'] })),
    },
  }));

  beforeEach(() => { mockTables.service_records = [{ structured_notes: JSON.stringify(MOUNDS) }]; });
  afterEach(() => { delete mockGates.reviewAskExactQuotes; });

  test('a number the cited line does not hold is refused, though every word matches; the same number passes (gate off too)', async () => {
    vouch();
    mockDispatch.mockResolvedValue(reply(draft('I treated 2 mounds by the pool.')));
    expect(await Drafter.draftTechVoice(INPUT)).toBeNull();
    expect(mockDispatch.mock.calls[1][1].system).toContain('REJECTED (unsupported sentence: ');
    mockDispatch.mockReset().mockResolvedValue(reply(draft('I treated 3 mounds by the pool.')));
    expect(await Drafter.draftTechVoice(INPUT)).toBe(draft('I treated 3 mounds by the pool.').body);
    // A number word reads as its digits.
    mockDispatch.mockReset().mockResolvedValue(reply(draft('I treated three mounds by the pool.')));
    expect(await Drafter.draftTechVoice(INPUT)).toBe(draft('I treated three mounds by the pool.').body);
  });

  test("the writer's cited detail is held to its quote's numbers", () => {
    const { detailSupportedByQuote } = Drafter.__private;
    expect(detailSupportedByQuote('2 mounds by the pool', 'We treated 3 mounds by the pool')).toBe(false);
    expect(detailSupportedByQuote('3 mounds by the pool', 'We treated 3 mounds by the pool')).toBe(true);
    expect(detailSupportedByQuote('three mounds by the pool', 'We treated 3 mounds by the pool')).toBe(true);
    expect(detailSupportedByQuote('mounds by the pool', 'We treated 3 mounds by the pool')).toBe(true);
  });

  test("gate on: the checker is asked for one line's bare words and the writer for the source's own words; off: today's prompts", async () => {
    const { buildTechVoiceSystemPrompt } = Drafter.__private;
    const offWriter = buildTechVoiceSystemPrompt('followup', 7);
    vouch();
    mockDispatch.mockResolvedValueOnce(reply(draft('I treated 3 mounds by the pool.')));
    await Drafter.draftTechVoice(INPUT);
    const offChecker = mockFactCheck.mock.calls[0][1].system;
    expect(offChecker).toContain('copy the exact words from the record that back that claim (the most specific line); otherwise an empty list.');
    expect(offWriter).not.toContain("SOURCE's own words");

    mockGates.reviewAskExactQuotes = true;
    mockFactCheck.mockClear();
    mockDispatch.mockResolvedValueOnce(reply(draft('I treated 3 mounds by the pool.')));
    await Drafter.draftTechVoice(INPUT);
    const onChecker = mockFactCheck.mock.calls[0][1].system;
    expect(onChecker).not.toBe(offChecker);
    expect(onChecker).toContain('exactly as they appear in ONE record line');
    expect(onChecker).toContain('no label such as "Visit report:"');
    // Only the quotes rule changed; the rest of the checker's prompt is as before.
    const rest = (s) => s.replace(/- quotes: when supported[^\n]*?otherwise an empty list\./, '');
    expect(rest(onChecker)).toBe(rest(offChecker));
    const onWriter = buildTechVoiceSystemPrompt('followup', 7);
    expect(onWriter).toContain("SOURCE's own words");
    expect(onWriter.replace(/\n- Say each fact in its SOURCE's own words[^\n]*/, '')).toBe(offWriter);
  });

  test('gate on: words the customer sent twice are dated by the newest message; off: by the older one, as before', () => {
    const { timingUnsupported } = Drafter.__private;
    const { etCalendarDayOf } = require('../utils/datetime-et');
    const today = etCalendarDayOf(new Date());
    const lines = ['- [customer, 2026-09-10] ants by the door', `- [customer, ${today}] ants by the door`];
    const sentence = 'You mentioned ants by the door today.';
    expect(timingUnsupported(sentence, ['ants by the door'], lines, '2026-09-10')).toBe(true);
    mockGates.reviewAskExactQuotes = true;
    expect(timingUnsupported(sentence, ['ants by the door'], lines, '2026-09-10')).toBe(false);
    // The old line alone still never proves "today", and a header line never dates a quote.
    expect(timingUnsupported(sentence, ['ants by the door'], lines.slice(0, 1), '2026-09-10')).toBe(true);
    expect(timingUnsupported(sentence, ['ants by the door'], [`Today: ${today} ants by the door`, lines[0]], '2026-09-10')).toBe(true);
    // One line per quote: yesterday morning's copy never lends its hour to
    // today's afternoon copy (pre-push P1 on this change).
    const yesterday = etCalendarDayOf(new Date(Date.now() - 86400000));
    const twice = [`- [customer, ${yesterday} 09:00 ET] ants by the door`, `- [customer, ${today} 15:00 ET] ants by the door`];
    expect(timingUnsupported('You mentioned ants by the door this morning.', ['ants by the door'], twice, today)).toBe(true);
    expect(timingUnsupported('You mentioned ants by the door this afternoon.', ['ants by the door'], twice, today)).toBe(false);
    mockGates.reviewAskExactQuotes = false;
    expect(timingUnsupported('You mentioned ants by the door this morning.', ['ants by the door'], twice, today)).toBe(true);
  });
});

describe('active owner rulings enforced in tech-voice prompts and deterministic verifier', () => {
  const corpus = 'Moisture under the kitchen sink. I need to go to work. Will Adam be coming? Alex said hi. Sunday visit.';
  const WORK = [{ text: 'had to get to work', source_quote: 'I need to go to work' }];
  const verify = (body, ctxOver = {}) => Drafter.verifyTechVoiceDraft(
    { body, details: WORK },
    { channel: 'sms', firstName: 'Marta', techName: 'Matt Jones', termite: false, corpus, ownWords: corpus, ...ctxOver },
  );

  test('ruling 1 (Oct 5): rejects "You texted that..." and interaction readbacks, allows natural tech voice', () => {
    for (const bad of [
      "It's Matt, you texted that you had to get to work. Mind dropping a quick review? {review_url}",
      "It's Matt, you emailed us that you had to get to work. Mind dropping a quick review? {review_url}",
      "It's Matt, you e-mailed about getting to work. I know you had to get to work. Quick review: {review_url}",
      "It's Matt, you called about getting to work. I know you had to get to work. Quick review: {review_url}",
      "It's Matt, you messaged that you had to get to work. Mind dropping a quick review? {review_url}",
      "It's Matt, you wrote that you had to get to work. Mind dropping a quick review? {review_url}",
      "It's Matt, you mentioned that you had to get to work. Mind dropping a quick review? {review_url}",
      "It's Matt, you said that you had to get to work. Mind dropping a quick review? {review_url}",
      "It's Matt, you said you had to get to work. Mind dropping a quick review? {review_url}",
      "It's Matt, you were home and we spoke during the visit. I know you had to get to work. Quick review: {review_url}",
      "It's Matt, you weren't home today. I know you had to get to work. Quick review: {review_url}",
      "It's Matt, I had full access to the property and know you had to get to work. Quick review: {review_url}",
      "It's Matt, in your text about work, I know you had to get to work. Quick review: {review_url}",
    ]) {
      expect(verify(bad)).toBe('record_readback');
    }

    // Natural tech phrasing passes.
    expect(verify("It's Matt, good talking with you today. I know you had to get to work. Mind dropping a quick review? {review_url}")).toBeNull();
    expect(verify("It's Matt, sorry I missed you today. I know you had to get to work. Mind dropping a quick review? {review_url}")).toBeNull();
  });

  test('ruling 2 (Nov 4): rejects full/wrong company names in SMS while allowing "from Waves" and email full name', () => {
    for (const bad of [
      "It's Matt from Waves Pest Control, I know you had to get to work. Mind dropping a quick review? {review_url}",
      "It's Matt from waves pest control, I know you had to get to work. Mind dropping a quick review? {review_url}",
      "It's Matt from Waves Pest Control & Lawn Care, I know you had to get to work. Quick review: {review_url}",
      "It's Matt from Waves Lawn & Pest, I know you had to get to work. Mind dropping a quick review? {review_url}",
      "It's Matt from Waves Pest and Lawn, I know you had to get to work. Mind dropping a quick review? {review_url}",
    ]) {
      expect(verify(bad)).toBe('sms_brand_name');
    }

    expect(verify("It's Matt from Waves, I know you had to get to work. Mind dropping a quick review? {review_url}")).toBeNull();
    // Email channel allows "Waves Pest Control" but still rejects wrong company names.
    expect(verify("It's Matt from Waves Pest Control. I know you had to get to work. A Google review would help us a lot.", { channel: 'email' })).toBeNull();
    expect(verify("It's Matt from Waves Lawn & Pest. I know you had to get to work. A Google review would help us a lot.", { channel: 'email' })).toBe('wrong_brand_name');
    expect(verify("It's Matt from Waves Pest Control & Lawn Care. I know you had to get to work. A Google review would help us a lot.", { channel: 'email' })).toBe('wrong_brand_name');
  });

  test('ruling 3 (Tech #2 attribution + no owner name / sign-offs): rejects "Adam" when Tech #2 or no tech did the visit, even if Adam appears in history', () => {
    // Tech #2 (Matt Jones) did the visit: Matt's own intro passes, Adam is rejected even though "Will Adam be coming?" is in ownWords.
    expect(verify("It's Matt, I know you had to get to work. Mind dropping a quick review? {review_url}")).toBeNull();
    expect(verify("It's Adam, I know you had to get to work. Mind dropping a quick review? {review_url}")).toBe('owner_name');
    expect(verify("It's Matt. I know you had to get to work, and Adam noted the sink. Quick review: {review_url}")).toBe('owner_name');
    // Another name from customer history ("Alex") cannot impersonate the tech either.
    expect(verify("It's Alex, I know you had to get to work. Mind dropping a quick review? {review_url}")).toBe('not_tech_voice');

    // No technician on visit: Adam and Matt self-intros are rejected; nameless first-person passes.
    expect(verify("It's Adam, I know you had to get to work. Mind dropping a quick review? {review_url}", { techName: null })).toBe('owner_name');
    expect(verify("It's Matt, I know you had to get to work. Mind dropping a quick review? {review_url}", { techName: null })).toBe('not_tech_voice');
    expect(verify('I know you had to get to work. Mind dropping a quick review? {review_url}', { techName: null })).toBeNull();

    // Customer named Adam with Tech #2 (Matt): greeting Adam once passes, introducing as Adam rejects.
    expect(verify("Hi Adam, it's Matt. I know you had to get to work. Mind dropping a quick review? {review_url}", { firstName: 'Adam', techName: 'Matt Jones' })).toBeNull();
    expect(verify("Hi Adam, it's Adam. I know you had to get to work. Mind dropping a quick review? {review_url}", { firstName: 'Adam', techName: 'Matt Jones' })).toBe('owner_name');

    // Assigned tech Adam Benetti may still introduce himself as Adam on his own visits.
    expect(verify("It's Adam, I know you had to get to work. Mind dropping a quick review? {review_url}", { techName: 'Adam Benetti' })).toBeNull();

    // Trailing SMS signatures are rejected.
    expect(verify('I know you had to get to work. Mind dropping a quick review? {review_url} - Matt')).toBe('sms_signature');
    expect(verify('I know you had to get to work. Mind dropping a quick review? {review_url}\n- Waves')).toBe('sms_signature');
  });

  test('buildTechVoiceSystemPrompt states all 3 rulings and redrafts with actionable hints when violated', async () => {
    const { buildTechVoiceSystemPrompt, redraftNote } = Drafter.__private;
    const smsSystem = buildTechVoiceSystemPrompt('followup', 4);
    expect(smsSystem).toContain('"Waves" ONLY');
    expect(smsSystem).toContain('Waves Pest Control');
    expect(smsSystem).toContain('You texted that');
    expect(smsSystem).toContain('You were home and we spoke during the visit');
    expect(smsSystem).toContain('never write "Adam" unless the data lists Adam as the technician');
    expect(redraftNote('record_readback')).toContain('You texted that');
    expect(redraftNote('sms_brand_name')).toContain('"Waves" only');
    expect(redraftNote('owner_name')).toContain('not the assigned technician');

    // End-to-end Tech #2 redraft: attempt 1 says "It's Adam" and "You texted that", attempt 2 passes as Matt.
    const bad = {
      body: "It's Adam, you texted that you had to get to work. Mind dropping a quick review? {review_url}",
      details: WORK,
    };
    const fixed = {
      body: "It's Matt, thanks for waiting on me this morning when you had to get to work. I flagged moisture under the kitchen sink for your property group. Mind dropping a quick review? {review_url}",
      details: GOOD.details,
    };
    mockDispatch.mockResolvedValueOnce(reply(bad)).mockResolvedValueOnce(reply(fixed));
    const out = await Drafter.draftTechVoice({ ...INPUT, techName: 'Matt Jones' });
    expect(out).toBe(fixed.body);
    expect(mockDispatch.mock.calls[1][1].system).toContain('REJECTED (record readback:');
  });
});
