/**
 * The second listen on calls: Google first, OpenAI when Google fails, card numbers scrubbed and
 * quarantined whichever engine heard them. Runs through the real call sites with fetch stubbed.
 * Synthetic names, addresses and the public Visa test number only.
 */

jest.mock('../models/db', () => {
  const builder = {};
  for (const m of ['where', 'whereNull', 'orWhere', 'whereRaw', 'forUpdate']) builder[m] = jest.fn(() => builder);
  builder.first = jest.fn(async () => ({ last_name: 'Serov' }));
  builder.update = jest.fn(async () => 1);
  const db = jest.fn(() => builder);
  db.transaction = jest.fn(async (fn) => fn(db));
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  return db;
});
jest.mock('twilio', () => {
  const remove = jest.fn(async () => {});
  const recordings = Object.assign(jest.fn(() => ({ remove })), { list: jest.fn(async () => []) });
  return Object.assign(jest.fn(() => ({ recordings })), { __remove: remove });
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/ops-digest', () => ({ deliverOpsDigest: jest.fn(async () => ({ ok: true })) }));
jest.mock('../config/twilio-numbers', () => ({
  isInternalNumber: jest.fn(() => false),
  isOwnedNumber: jest.fn(() => false),
  findByNumber: jest.fn(() => null),
  getLeadSourceFromNumber: jest.fn(() => ({ source: 'phone_call' })),
}));

const twilio = require('twilio');
const logger = require('../services/logger');
const { deliverOpsDigest } = require('../services/ops-digest');
const { STT_HINTS } = require('../config/transcription-vocabulary');
const { _test } = require('../services/call-recording-processor');
const { decodeDictatedContacts } = require('../services/contact-dictation');

const { transcribeRecording, contactDecoderGate, persistLateContactPass } = _test;

const FIRST_LISTEN = 'Agent: Can I get your email?\nCaller: It is i s d five oh seven at gmail dot com.';
const SECOND_LISTEN = 'Can I get your email? It is i s d as in daniel 507 at gmail.com.';
const CARD = '4111 1111 1111 1111';
const REC = 'https://api.twilio.com/2010-04-01/Accounts/ACtest/Recordings/RE0123456789abcdef0123456789abcdef.mp3';

const json = (body, status = 200) => ({
  ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body),
});
const googleSays = (text, status = 'completed') => json({ status, steps: [{ type: 'model_output', content: [{ type: 'text', text }] }] });

// Answers by address: the recording, Google, and OpenAI (first listen = no contact prompt).
let google;
let openaiSecond;
let sent;
const realFetch = global.fetch;
const ENV = ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'OPENAI_CONTACT_PASS_MODEL', 'CONTACT_DICTATION_ENABLED'];
const savedEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

beforeEach(() => {
  jest.clearAllMocks();
  ENV.forEach((k) => { delete process.env[k]; });
  Object.assign(process.env, { OPENAI_API_KEY: 'openai-test', GEMINI_API_KEY: 'gemini-test', TWILIO_ACCOUNT_SID: 'ACtest00000000000000000000000000', TWILIO_AUTH_TOKEN: 'token' });
  google = () => googleSays(SECOND_LISTEN);
  openaiSecond = () => json({ text: 'OpenAI second listen: i s d 507 at gmail dot com, thank you very much.' });
  sent = { google: [], openai: [] };
  global.fetch = jest.fn(async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('api.twilio.com')) return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8), headers: { get: () => null } };
    if (u.includes('generativelanguage.googleapis.com/v1beta/interactions')) {
      sent.google.push(JSON.parse(opts.body));
      return google();
    }
    if (u.includes('/audio/transcriptions')) {
      const second = String(opts.body.get('prompt')).includes('Produce a literal transcript');
      if (!second) return json({ text: FIRST_LISTEN });
      sent.openai.push(opts.body.get('model'));
      return openaiSecond();
    }
    throw new Error(`unexpected fetch ${u}`);
  });
});
afterAll(() => {
  global.fetch = realFetch;
  ENV.forEach((k) => { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; });
});

const mkCall = () => ({ id: 'call-1', customer_id: 'cust-1', recording_url: REC, recording_sid: 'RE0123456789abcdef0123456789abcdef' });
const listen = (call = mkCall()) => transcribeRecording(REC, { call, quarantine: true });
// The late pass: nothing dictated in the transcript, the extracted last name one letter off the stored one.
const late = (call = mkCall(), extra = {}) => contactDecoderGate({
  call, contactPhone: '+15555550100', callSid: 'CA1234567890abcdef', extracted: { last_name: 'Serof' },
  transcription: 'Caller: hello there', contactPassTranscript: null, ...extra,
});

describe('which engine listens', () => {
  test('Google first: our word list, nothing kept at Google, and its name on the call', async () => {
    const result = await listen();
    expect(result.contactPassTranscript.replace(/\n/g, ' ')).toBe(SECOND_LISTEN);
    expect(result.metadata).toMatchObject({ contact_pass_model: 'gemini-transcribe-1', contact_pass_chars: SECOND_LISTEN.length });
    expect(result.metadata).not.toHaveProperty('contact_pass_failure');
    expect(sent.openai).toEqual([]);
    expect(sent.google).toHaveLength(1);
    expect(sent.google[0]).toMatchObject({ model: 'gemini-transcribe-1', store: false, input: [{ mime_type: 'audio/mpeg' }] });
    expect(sent.google[0].generation_config.transcription_config.custom_vocabulary).toEqual(STT_HINTS);
    expect(deliverOpsDigest).not.toHaveBeenCalled();
  });

  test('the late pass uses the same engines', async () => {
    const gate = await late();
    expect(gate).toMatchObject({ run: true, panCount: 0, late: { model: 'gemini-transcribe-1' } });
    expect(sent.openai).toEqual([]);
  });

  test.each([
    ['an HTTP error', () => json({ error: { message: 'secret words' } }, 503), 'HTTP 503'],
    ['a timeout', () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); }, 'TimeoutError'],
    ['an answer that is not JSON', () => ({ ok: true, json: async () => JSON.parse('Caller: my secret words') }), 'SyntaxError'],
    ['no words', () => googleSays(''), 'no words'],
    ['an unfinished answer', () => googleSays(SECOND_LISTEN, 'incomplete'), 'status incomplete'],
    ['an answer that stopped early', () => googleSays('Can I get your email?'), 'stopped early'],
  ])('%s from Google: OpenAI takes over and the call records both facts', async (_label, answer, reason) => {
    google = answer;
    const result = await listen();
    expect(sent.openai).toEqual(['gpt-transcribe']);
    expect(result.contactPassTranscript).toContain('OpenAI second listen');
    expect(result.metadata).toMatchObject({ contact_pass_model: 'gpt-transcribe', contact_pass_failure: `gemini-transcribe-1: ${reason}` });
    expect(JSON.stringify([logger.warn.mock.calls, result.metadata])).not.toContain('secret words');
    expect(deliverOpsDigest).not.toHaveBeenCalled();
  });

  test('more words than the recording can hold is a made-up answer', async () => {
    google = () => googleSays('made up words '.repeat(40));
    const result = await listen({ ...mkCall(), recording_duration_seconds: 6, created_at: new Date(0) });
    expect(result.metadata).toMatchObject({ contact_pass_model: 'gpt-transcribe', contact_pass_failure: expect.stringContaining('more words than') });
  });

  test('the backup is held to the same checks', async () => {
    google = () => json({}, 500);
    openaiSecond = () => json({ text: 'Can I get your email?' });
    const result = await listen();
    expect(result.contactPassTranscript).toBeUndefined();
    expect(result.metadata.contact_pass_failure).toBe('gemini-transcribe-1: HTTP 500; gpt-transcribe: stopped early');
    expect(deliverOpsDigest).toHaveBeenCalledTimes(1);
  });

  test('a corrected phone number is not a card: the recording and the number stay', async () => {
    google = () => googleSays('Can I get your number? My number is 407555, um, 4075550101. It is i s d 507 at gmail.com.');
    const call = mkCall();
    const result = await listen(call);
    expect(result.contactPassTranscript).toContain('407555, um, 4075550101');
    expect(result.metadata).toMatchObject({ pan_count: 0 });
    expect(twilio.__remove).not.toHaveBeenCalled();
    expect(call.recording_url).toBe(REC);
  });

  test('no Google key: OpenAI, and no request to Google', async () => {
    delete process.env.GEMINI_API_KEY;
    expect((await listen()).metadata.contact_pass_model).toBe('gpt-transcribe');
    expect(sent.google).toEqual([]);
  });

  test('OPENAI_CONTACT_PASS_MODEL=gpt-transcribe moves it off Google, asked once', async () => {
    process.env.OPENAI_CONTACT_PASS_MODEL = 'gpt-transcribe';
    openaiSecond = () => json({}, 500);
    const result = await listen();
    expect(sent).toEqual({ google: [], openai: ['gpt-transcribe'] });
    expect(result.contactPassTranscript).toBeUndefined();
  });

  test('a late pass on a call Sandy opened is compared with the recorded part, not the longer combined transcript', async () => {
    google = () => googleSays('My last name is Serov.');
    const longer = { transcription: `Caller: hello there. ${'We talked a while. '.repeat(20)}` };
    openaiSecond = () => json({ text: longer.transcription });
    expect((await late(mkCall(), longer)).late.model).toBe('gpt-transcribe');
    expect((await late(mkCall(), { ...longer, recordedText: 'My last name is Serof.' })).late.model).toBe('gemini-transcribe-1');
    expect((await late(mkCall(), { ...longer, recordedText: longer.transcription })).late.model).toBe('gpt-transcribe');
  });

  test('a late fallback keeps its reason on the call', async () => {
    google = () => json({}, 429);
    const gate = await late();
    const meta = {};
    await persistLateContactPass({ call: { id: 'call-1' }, procToken: 't', provenanceMetadata: meta, gate, relay: false });
    expect(meta).toMatchObject({ contact_pass_model: 'gpt-transcribe', contact_pass_failure: 'gemini-transcribe-1: HTTP 429' });
  });
});

describe('both engines fail', () => {
  beforeEach(() => {
    google = () => json({}, 500);
    openaiSecond = () => json({}, 500);
  });

  test('the call goes on, says so, and staff get one engineering row a day', async () => {
    const result = await listen();
    expect(result.transcription).toContain('gmail');
    expect(result.contactPassTranscript).toBeUndefined();
    expect(result.metadata).not.toHaveProperty('contact_pass_model');
    expect(result.metadata.contact_pass_failure).toBe('gemini-transcribe-1: HTTP 500; gpt-transcribe: no answer');
    expect(deliverOpsDigest).toHaveBeenCalledTimes(1);
    const row = deliverOpsDigest.mock.calls[0][0];
    expect(row).toMatchObject({ key: 'contact-pass-down', audience: 'engineering', link: '/admin/communications', dedupeWindowMs: 86400000 });
    expect(row.dedupeKey).toMatch(/^contact-pass-down:\d{4}-\d{2}-\d{2}$/);
    expect(row.headline.length).toBeLessThanOrEqual(60);
    expect(row.summary.length).toBeLessThanOrEqual(110);
    expect(row.text).not.toContain('gmail');
  });

  test('a read-only replay (no quarantine opt-in) writes no staff row', async () => {
    const result = await transcribeRecording(REC, { call: mkCall() });
    expect(result.metadata.contact_pass_failure).toContain('HTTP 500');
    expect(deliverOpsDigest).not.toHaveBeenCalled();
  });

  test('the late pass: nothing decoded, a staff row, and the failure is written to the call under its claim', async () => {
    const gate = await late();
    expect(gate).toEqual({ run: false, lateContactPass: null, late: null, panCount: 0, failure: 'gemini-transcribe-1: HTTP 500; gpt-transcribe: no answer' });
    expect(deliverOpsDigest).toHaveBeenCalledTimes(1);
    const db = require('../models/db');
    db().update.mockClear();
    expect(await persistLateContactPass({ call: { id: 'call-1' }, procToken: 'tok', provenanceMetadata: {}, gate, relay: false })).toBe(true);
    expect(db().where).toHaveBeenCalledWith('processing_token', 'tok');
    const patch = db().update.mock.calls[0][0];
    expect(JSON.parse(patch.transcription_metadata.bindings[0])).toEqual({ contact_pass_failure: gate.failure });
    expect(patch).not.toHaveProperty('transcript_structured');
  });

  test('a failed row never fails the call', async () => {
    deliverOpsDigest.mockRejectedValueOnce(new Error('feed down'));
    expect((await listen()).transcription).toContain('gmail');
  });
});

describe('card numbers (the guard that must not be lost)', () => {
  const expectQuarantined = (call, texts) => {
    expect(twilio.__remove).toHaveBeenCalled();
    expect(call.recording_url).toBeNull();
    expect(JSON.stringify(texts)).not.toContain('1111 1111');
  };

  test.each([
    ['plain', CARD],
    ['with a filler, as Google writes a pause', '4111 1111 uh 1111 1111'],
    ['digit by digit', '4 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1'],
    ['after a false start', '411 111, uh, 4111 1111 1111 1111'],
  ])('Google is the first to hear a card (%s): masked, recording quarantined', async (_label, card) => {
    google = () => googleSays(`${SECOND_LISTEN} My card is ${card} thanks.`);
    const call = mkCall();
    const result = await listen(call);
    expect(result.contactPassTranscript).toContain('[card ending 1111]');
    expect(result.metadata).toMatchObject({ pan_count: 1, pan_detected: true });
    expectQuarantined(call, [result, logger.info.mock.calls, logger.warn.mock.calls]);
  });

  test('the late pass hears it: quarantined, nothing decoded, nothing kept', async () => {
    google = () => googleSays(`My last name is Serov and my card is ${CARD}.`);
    const call = mkCall();
    const gate = await late(call);
    expect(gate).toMatchObject({ run: false, lateContactPass: null, late: null, panCount: 1 });
    expectQuarantined(call, gate);
  });

  test('a card in a Google answer that is thrown away still quarantines, in both places', async () => {
    google = () => googleSays(`My card is ${CARD}`, 'incomplete');
    const call = mkCall();
    const result = await listen(call);
    expect(result.metadata).toMatchObject({ contact_pass_model: 'gpt-transcribe', pan_count: 1, pan_detected: true });
    expectQuarantined(call, result);
    twilio.__remove.mockClear();
    const second = mkCall();
    expect(await late(second)).toMatchObject({ run: false, panCount: 1 });
    expectQuarantined(second, []);
  });

  test('heard by Google, thrown away, and OpenAI fails too: still quarantined with no words at all', async () => {
    google = () => googleSays(`My card is ${CARD}`, 'incomplete');
    openaiSecond = () => json({}, 500);
    const call = mkCall();
    const result = await listen(call);
    expect(result.contactPassTranscript).toBeUndefined();
    expect(result.metadata.pan_detected).toBe(true);
    expectQuarantined(call, result);
    twilio.__remove.mockClear();
    const second = mkCall();
    expect(await late(second)).toMatchObject({ run: false, late: null, panCount: 1 });
    expectQuarantined(second, []);
  });
});

describe('Google\'s way of writing reaches the decoder in a shape it can use', () => {
  test('one long line becomes one sentence per line; a spelling is never cut', async () => {
    google = () => googleSays('And your last name? It\'s Mast. M as in Mary. A as in Adam. S as in Sam. T as in Tom. Thank you. And a good email? It is J. Smith at gmail.com. We live on St. Armands Circle. It is U R G O S. Got it.');
    const { contactPassTranscript } = await listen();
    expect(contactPassTranscript.split('\n')).toEqual([
      'And your last name?', 'It\'s Mast. M as in Mary. A as in Adam. S as in Sam. T as in Tom.', 'Thank you.', 'And a good email?', 'It is J. Smith at gmail.com.', 'We live on St. Armands Circle.',
      'It is U R G O S.', 'Got it.',
    ]);
  });

  test.each([
    ['spaced capitals', 'It is U R G O S.', 'U R G O S', 'Urgos'],
    ['spaced small letters', 'It is u r g o s.', 'u r g o s', 'Urgos'],
    ['"as a" for "as in"', 'It is i s d as a Daniel e n.', 'i s d as a Daniel e n', 'Isden'],
  ])('a spelled name in %s is grounded even when the call also gave an email', async (_label, said, raw, name) => {
    google = () => googleSays(`Can I get your last name? ${said} And your email? It is i s d 507 at gmail.com.`);
    const { contactPassTranscript } = await listen();
    let prompt;
    const decoded = await decodeDictatedContacts({
      transcript: 'Agent: Can I get your last name?\nCaller: Sure.',
      contactPassTranscript,
      deps: { fetchResponse: async (p) => { prompt = p; return JSON.stringify({ emails: [], addresses: [], names: [{ raw_spoken: raw, spelled_value: name, field: 'last_name', whose: 'caller', confidence: 0.9 }] }); } },
    });
    expect(prompt).toContain(said);
    expect(decoded.names).toEqual([expect.objectContaining({ spelled_value: name, turn: said })]);
  });
});
