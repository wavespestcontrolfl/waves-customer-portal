// Unit + contract tests for hands-free "Press 1 or Say Hello" pre-connect
// caller screen (GATE_CALL_SCREEN_VOICE_KEY, owner 2026-12-14).
// Pins Fable 5.2 + Twilio Gather 2.0 invariants:
//   - Opening brand <Say> -> FL §934.03 disclosure <Say> BEFORE <Gather input="dtmf speech">
//   - Spoken disclosure + prompt stay brand-safe on spoke lines (never "Waves")
//   - Single speech Gather ($0.02 max); Gather #2 is $0 DTMF-only
//   - No speechModel with speechTimeout="auto" (avoids Error 13335); no unsupported
//     maxSpeechTime or bargeIn attributes (avoids Warnings 13328 / 12200)
//   - disclosed=1 carried on all 3 re-entry URLs (attempt=1, attempt=2, screenfail=1)
//   - 1-5 word Unicode speech passes ("Hello.", "Sí.", "1", "Hi I need pest control")
//   - Empty/punctuation or >5-word robocall pitch fails attempt=1 -> Gather #2 DTMF retry
//   - Mid-call gate flip OFF never drops an in-flight caller who already said "Hello"
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/twilio-failure-alerts', () => ({
  alertTwilioFailure: jest.fn(async () => {}),
  isFailureStatus: jest.fn(() => false),
}));
jest.mock('../services/conversations', () => ({
  recordTouchpoint: jest.fn(),
  syncVoiceMessageForCall: jest.fn(),
}));
jest.mock('../models/db', () => jest.fn());

const twilio = require('twilio');
const db = require('../models/db');
const gates = require('../config/feature-gates');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const voiceRouter = require('../routes/twilio-voice-webhook');
const {
  PRECONNECT_DISCLOSURE_SAY,
  VOICE_KEY_PROMPT_END,
  VOICE_KEY_SECOND_TRY,
  VOICE_KEY_MAX_SPEECH_WORDS,
  classifyPreconnectScreenInput,
  buildVoiceKeyChallengeTwiML,
  buildVoiceKeySecondTryTwiML,
  parseScreenAttempt,
} = require('../services/call-screen-voice-key');

const { buildPreconnectChallengeTwiML, resolvePreconnectScreenTwiML, requireSignedVoiceKeyCallback } = voiceRouter._test;

function mockCallLogDb() {
  const updates = [];
  const builder = {
    where: jest.fn(() => builder),
    orderBy: jest.fn(() => builder),
    first: jest.fn(async () => ({ id: 'call-row-1' })),
    update: jest.fn(async (patch) => { updates.push(patch); return 1; }),
  };
  db.mockReturnValue(builder);
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  return { builder, updates };
}

afterEach(() => {
  jest.restoreAllMocks();
  db.mockReset();
});

describe('GATE_CALL_SCREEN_VOICE_KEY gate contract', () => {
  test('reads at call time (strict true; unset = instant off)', () => {
    const before = process.env.GATE_CALL_SCREEN_VOICE_KEY;
    try {
      process.env.GATE_CALL_SCREEN_VOICE_KEY = 'true';
      expect(gates.callScreenVoiceKeyLive()).toBe(true);
      process.env.GATE_CALL_SCREEN_VOICE_KEY = '1';
      expect(gates.callScreenVoiceKeyLive()).toBe(false);
      delete process.env.GATE_CALL_SCREEN_VOICE_KEY;
      expect(gates.callScreenVoiceKeyLive()).toBe(false);
    } finally {
      if (before !== undefined) process.env.GATE_CALL_SCREEN_VOICE_KEY = before;
      else delete process.env.GATE_CALL_SCREEN_VOICE_KEY;
    }
  });

  test('gate off renders byte-identical DTMF-only TwiML with no disclosure or speech', () => {
    const offDefault = buildPreconnectChallengeTwiML();
    const offExplicit = buildPreconnectChallengeTwiML(null, { voiceKey: false });
    expect(offExplicit).toBe(offDefault);
    expect(offDefault).not.toContain('speech');
    expect(offDefault).not.toContain('disclosed=1');
    expect(offDefault).not.toContain(PRECONNECT_DISCLOSURE_SAY);
  });
});

describe('Voice + Key TwiML structure and Twilio Gather 2.0 invariants', () => {
  const xml = buildPreconnectChallengeTwiML(null, { voiceKey: true });
  const gathers = xml.match(/<Gather[^>]*>[\s\S]*?<\/Gather>/g) || [];

  test('plays opening brand <Say>, then FL §934.03 disclosure <Say>, strictly BEFORE Gather #1', () => {
    const openingIdx = xml.indexOf('<Say voice="Polly.Joanna-Neural">Thanks for calling Waves.</Say>');
    const disclosureIdx = xml.indexOf(`<Say voice="Polly.Joanna-Neural">${PRECONNECT_DISCLOSURE_SAY}</Say>`);
    const gatherIdx = xml.indexOf('<Gather ');
    expect(openingIdx).toBeGreaterThan(-1);
    expect(disclosureIdx).toBeGreaterThan(openingIdx);
    expect(gatherIdx).toBeGreaterThan(disclosureIdx);
    // Disclosure sits OUTSIDE Gather so callers cannot barge-in past consent before STT opens.
    expect(gathers[0]).not.toContain(PRECONNECT_DISCLOSURE_SAY);
  });

  test('has exactly ONE speech Gather (valid Twilio Gather 2.0 attrs) and ONE $0 DTMF-only Gather #2', () => {
    expect(gathers).toHaveLength(2);

    // Gather #1: dtmf + speech, omits speechModel with speechTimeout="auto" (no Error 13335),
    // omits unsupported maxSpeechTime/bargeIn (no Warnings 13328/12200).
    expect(gathers[0]).toContain('input="dtmf speech"');
    expect(gathers[0]).toContain('numDigits="1"');
    expect(gathers[0]).toContain('timeout="7"');
    expect(gathers[0]).toContain('speechTimeout="auto"');
    expect(gathers[0]).toContain('finishOnKey=""');
    expect(gathers[0]).toContain('language="en-US"');
    expect(gathers[0]).toContain('hints="hello, hi, hey, yes, yeah, one, 1, office, hola, bueno, si"');
    expect(gathers[0]).not.toContain('speechModel=');
    expect(gathers[0]).not.toContain('maxSpeechTime=');
    expect(gathers[0]).not.toContain('bargeIn=');
    expect(gathers[0]).toContain(VOICE_KEY_PROMPT_END);

    // Guard against Twilio Error 13335: if speechModel were ever added, speechTimeout cannot be "auto".
    const hasSpeechModel = /speechModel=/.test(gathers[0]);
    if (hasSpeechModel) {
      expect(gathers[0]).toMatch(/speechTimeout="\d+"/);
    }

    // Gather #2: $0 DTMF-only fallback — NEVER enables speech.
    expect(gathers[1]).toContain('input="dtmf"');
    expect(gathers[1]).not.toContain('speech');
    expect(gathers[1]).toContain('finishOnKey=""');
    expect(gathers[1]).toContain(VOICE_KEY_SECOND_TRY);
  });

  test('carries disclosed=1 on all three re-entry URLs (attempt=1, attempt=2, screenfail=1)', () => {
    expect(gathers[0]).toContain('action="/api/webhooks/twilio/voice?screened=1&amp;attempt=1&amp;disclosed=1"');
    expect(gathers[1]).toContain('action="/api/webhooks/twilio/voice?screened=1&amp;attempt=2&amp;disclosed=1"');
    expect(xml).toContain('<Redirect method="POST">/api/webhooks/twilio/voice?screenfail=1&amp;disclosed=1</Redirect>');
  });

  test('never rings staff (<Dial>) and never hangs up (<Hangup>) inside challenge or retry TwiML', () => {
    for (const doc of [xml, buildVoiceKeySecondTryTwiML({ sayVoice: 'Polly.Joanna-Neural' })]) {
      expect(doc).not.toContain('<Dial');
      expect(doc).not.toContain('<Hangup');
    }
  });

  test('spoke-site lines use their own brand name and NEVER say "Waves" (except Waves Lawn Care) in Voice + Key TwiML', () => {
    const spokeEntries = [...TWILIO_NUMBERS.domainTracking, ...TWILIO_NUMBERS.lawnDomainTracking]
      .filter((e) => e.domain !== 'wavespestcontrol.com');
    expect(spokeEntries.length).toBe(16);
    for (const cfg of spokeEntries) {
      const resolved = TWILIO_NUMBERS.findByNumber(cfg.number);
      const spokeXml = buildPreconnectChallengeTwiML(resolved, { voiceKey: true });
      expect(spokeXml).toContain(`Thanks for calling ${cfg.spokenName}.`);
      expect(spokeXml).toContain(PRECONNECT_DISCLOSURE_SAY);
      expect(spokeXml).not.toContain('Waves in');
      if (cfg.domain !== 'waveslawncare.com') {
        expect(spokeXml).not.toMatch(/\bWaves\b/i);
      }
    }
  });

  test('direct buildVoiceKeyChallengeTwiML keeps consistent Polly.Joanna-Neural voice on every <Say>', () => {
    const direct = buildVoiceKeyChallengeTwiML({ opening: 'Thanks for calling Waves in Sarasota.', sayVoice: 'Polly.Joanna-Neural' });
    const sayTags = direct.match(/<Say[^>]*>/g) || [];
    expect(sayTags).toHaveLength(4);
    for (const tag of sayTags) {
      expect(tag).toBe('<Say voice="Polly.Joanna-Neural">');
    }
  });
});

describe('classifyPreconnectScreenInput (DTMF + Unicode speech 1-5 word cap)', () => {
  test('any DTMF digit passes immediately (including #)', () => {
    for (const digit of ['1', '0', '#', '*']) {
      expect(classifyPreconnectScreenInput({ Digits: digit })).toEqual({
        passed: true, method: 'dtmf', missReason: null, wordCount: 0, confidence: null,
      });
    }
  });

  test('passes "Hello", "Hello.", short greetings, Spanish "Sí.", and up to 5 words even without Confidence', () => {
    const validCases = [
      { body: { SpeechResult: 'Hello.', Confidence: '0.94' }, words: 1, conf: 0.94 },
      { body: { SpeechResult: 'hello' }, words: 1, conf: null },
      { body: { SpeechResult: 'Hi!', Confidence: '0.2' }, words: 1, conf: 0.2 },
      { body: { SpeechResult: 'Sí.', Confidence: '' }, words: 1, conf: null },
      { body: { SpeechResult: 'Hola, bueno' }, words: 2, conf: null },
      { body: { SpeechResult: '1' }, words: 1, conf: null },
      { body: { SpeechResult: 'Hi I need pest control' }, words: 5, conf: null },
      { body: { SpeechResult: "Hi, I'm calling about ants" }, words: 5, conf: null },
      { body: { SpeechResult: 'Hi, I’m calling about ants' }, words: 5, conf: null },
    ];
    for (const c of validCases) {
      expect(classifyPreconnectScreenInput(c.body)).toEqual({
        passed: true, method: 'speech', missReason: null, wordCount: c.words, confidence: c.conf,
      });
    }
  });

  test('rejects empty, whitespace, single-letter noise, and punctuation-only speech', () => {
    for (const bad of [{}, { SpeechResult: '' }, { SpeechResult: '   ' }, { SpeechResult: '...' }, { SpeechResult: 'a' }]) {
      expect(classifyPreconnectScreenInput(bad)).toMatchObject({
        passed: false, method: 'speech', missReason: 'empty',
      });
    }
  });

  test('rejects talking robocall scripts over 5 words as too_long (falls back to DTMF Gather #2)', () => {
    const pitch = 'Hey it is Jake with the business listing specialists your Google Business listing has been flagged';
    const res = classifyPreconnectScreenInput({ SpeechResult: pitch, Confidence: '0.96' });
    expect(res).toEqual({
      passed: false,
      method: 'speech',
      missReason: 'too_long',
      wordCount: 16,
      confidence: 0.96,
    });
    expect(res.wordCount).toBeGreaterThan(VOICE_KEY_MAX_SPEECH_WORDS);
  });

  test('parseScreenAttempt recognizes 1 and 2 only', () => {
    expect(parseScreenAttempt({ attempt: '1' })).toBe(1);
    expect(parseScreenAttempt({ attempt: '2' })).toBe(2);
    expect(parseScreenAttempt({ attempt: '3' })).toBeNull();
    expect(parseScreenAttempt({})).toBeNull();
  });
});

describe('resolvePreconnectScreenTwiML end-to-end Voice + Key routing', () => {
  test('attempt=1 "Hello." passes, stamps derived metadata (no raw speech text), and survives mid-call gate flip OFF', async () => {
    const { updates } = mockCallLogDb();
    jest.spyOn(gates, 'callScreenVoiceKeyLive').mockReturnValue(false); // flipped OFF mid-call!

    const twiml = await resolvePreconnectScreenTwiML({
      silentVoicemailRoute: false,
      screenReentry: 'passed',
      screenDecision: 'none',
      callSid: 'CA_HELLO_1',
      callStatus: 'in-progress',
      from: '+19415550199',
      greetingUrl: null,
      numberConfig: null,
      body: { SpeechResult: 'Hello.', Confidence: '0.92' },
      query: { screened: '1', attempt: '1', disclosed: '1' },
    });

    expect(twiml).toBeNull(); // null = continue directly to normal staff ring
    expect(updates).toHaveLength(1);
    const metaJson = updates[0].metadata.bindings[0];
    expect(JSON.parse(metaJson)).toEqual({
      preconnect_screen: 'passed',
      preconnect_screen_method: 'speech',
      preconnect_screen_attempt: 1,
      preconnect_screen_speech_words: 1,
      preconnect_screen_speech_confidence: 0.92,
    });
    expect(metaJson).not.toContain('Hello');
  });

  test('attempt=1 robocall pitch (>5 words) does NOT pass: stamps miss metadata and returns $0 DTMF Gather #2', async () => {
    const { updates } = mockCallLogDb();

    const twiml = await resolvePreconnectScreenTwiML({
      silentVoicemailRoute: false,
      screenReentry: 'passed',
      screenDecision: 'none',
      callSid: 'CA_BOT_1',
      callStatus: 'in-progress',
      from: '+19415550198',
      greetingUrl: null,
      numberConfig: null,
      body: { SpeechResult: 'Hello this is Sarah calling about your Google Business listing verification today', Confidence: '0.91' },
      query: { screened: '1', attempt: '1', disclosed: '1' },
    });

    expect(twiml).toContain('input="dtmf"');
    expect(twiml).not.toContain('speech');
    expect(twiml).toContain('action="/api/webhooks/twilio/voice?screened=1&amp;attempt=2&amp;disclosed=1"');
    expect(twiml).toContain(VOICE_KEY_SECOND_TRY);
    expect(updates).toHaveLength(1);
    const stamped = JSON.parse(updates[0].metadata.bindings[0]);
    expect(stamped).toEqual({
      preconnect_screen_speech_miss: 'too_long',
      preconnect_screen_speech_words: 12,
      preconnect_screen_speech_confidence: 0.91,
    });
    expect(stamped.preconnect_screen).toBeUndefined(); // stays 'gated' until attempt 2 settles
  });

  test('attempt=1 valid speech or keypress with terminal CallStatus stamps abandoned and returns empty <Response/> (no ghost ring)', async () => {
    const { updates } = mockCallLogDb();

    const twiml = await resolvePreconnectScreenTwiML({
      silentVoicemailRoute: false,
      screenReentry: 'passed',
      screenDecision: 'none',
      callSid: 'CA_HANGUP_PASS',
      callStatus: 'completed',
      from: '+19415550197',
      greetingUrl: null,
      numberConfig: null,
      body: { SpeechResult: 'Hello.', Confidence: '0.94' },
      query: { screened: '1', attempt: '1', disclosed: '1' },
    });

    expect(twiml).toBe('<?xml version="1.0" encoding="UTF-8"?><Response/>');
    expect(updates[0].metadata.bindings[0]).toBe('"abandoned"');
  });

  test('attempt=1 empty speech with terminal CallStatus stamps abandoned and returns empty <Response/>', async () => {
    const { updates } = mockCallLogDb();

    const twiml = await resolvePreconnectScreenTwiML({
      silentVoicemailRoute: false,
      screenReentry: 'passed',
      screenDecision: 'none',
      callSid: 'CA_HANGUP_1',
      callStatus: 'completed',
      from: '+19415550197',
      greetingUrl: null,
      numberConfig: null,
      body: { SpeechResult: '' },
      query: { screened: '1', attempt: '1', disclosed: '1' },
    });

    expect(twiml).toBe('<?xml version="1.0" encoding="UTF-8"?><Response/>');
    expect(updates[0].metadata.bindings[0]).toBe('"abandoned"');
  });

  test('attempt=2 keypad recovery passes cleanly with method=dtmf, attempt=2', async () => {
    const { updates } = mockCallLogDb();

    const twiml = await resolvePreconnectScreenTwiML({
      silentVoicemailRoute: false,
      screenReentry: 'passed',
      screenDecision: 'none',
      callSid: 'CA_RECOVER_2',
      callStatus: 'in-progress',
      from: '+19415550196',
      greetingUrl: null,
      numberConfig: null,
      body: { Digits: '5' },
      query: { screened: '1', attempt: '2', disclosed: '1' },
    });

    expect(twiml).toBeNull();
    expect(JSON.parse(updates[0].metadata.bindings[0])).toEqual({
      preconnect_screen: 'passed',
      preconnect_screen_method: 'dtmf',
      preconnect_screen_attempt: 2,
    });
  });

  test('screenfail=1 with disclosed=1 routes to voicemail without replaying greetingUrl MP3', async () => {
    mockCallLogDb();
    const twiml = await resolvePreconnectScreenTwiML({
      silentVoicemailRoute: false,
      screenReentry: 'failed',
      screenDecision: 'none',
      callSid: 'CA_FAIL_DISCLOSED',
      callStatus: 'in-progress',
      from: '+19415550195',
      greetingUrl: null,
      numberConfig: null,
      body: {},
      query: { screenfail: '1', disclosed: '1' },
    });

    expect(twiml).toContain('<Record ');
    expect(twiml).not.toContain('<Play>');
  });

  test('gate ON selects Voice + Key TwiML on screenDecision=gate; gate OFF selects DTMF-only', async () => {
    jest.spyOn(gates, 'callScreenVoiceKeyLive').mockReturnValueOnce(true);
    const onXml = await resolvePreconnectScreenTwiML({
      silentVoicemailRoute: false, screenReentry: null, screenDecision: 'gate',
      callSid: 'CA_ON', callStatus: 'ringing', from: '+19415550194', greetingUrl: 'https://example.com/g.mp3', numberConfig: null,
    });
    expect(onXml).toContain('input="dtmf speech"');

    jest.spyOn(gates, 'callScreenVoiceKeyLive').mockReturnValueOnce(false);
    const offXml = await resolvePreconnectScreenTwiML({
      silentVoicemailRoute: false, screenReentry: null, screenDecision: 'gate',
      callSid: 'CA_OFF', callStatus: 'ringing', from: '+19415550194', greetingUrl: 'https://example.com/g.mp3', numberConfig: null,
    });
    expect(offXml).toContain('input="dtmf"');
    expect(offXml).not.toContain('speech');
  });

  test('requireSignedVoiceKeyCallback refuses unsigned/invalid attempt or disclosed callbacks with 403 and admits valid HMAC signatures', () => {
    const beforeToken = process.env.TWILIO_AUTH_TOKEN;
    process.env.TWILIO_AUTH_TOKEN = 'test-auth-token-voice-key';
    try {
      const makeReq = (originalUrl, body, sig) => ({
        protocol: 'https',
        originalUrl,
        body,
        get: (h) => {
          const k = String(h).toLowerCase();
          if (k === 'host') return 'portal.wavespestcontrol.com';
          if (k === 'x-twilio-signature') return sig;
          return undefined;
        },
      });
      const makeRes = () => {
        const r = { statusCode: 200, body: null };
        r.status = jest.fn((c) => { r.statusCode = c; return r; });
        r.type = jest.fn(() => r);
        r.send = jest.fn((b) => { r.body = b; return r; });
        return r;
      };

      // Non-Voice+Key callback passes straight through without signature re-check.
      const nextPlain = jest.fn();
      requireSignedVoiceKeyCallback({ query: {}, body: {} }, makeRes(), nextPlain);
      expect(nextPlain).toHaveBeenCalledTimes(1);

      // Unsigned or bad signature on attempt/disclosed is refused 403.
      for (const query of [{ screened: '1', attempt: '1', disclosed: '1' }, { screenfail: '1', disclosed: '1' }]) {
        const nextBad = jest.fn();
        const resBad = makeRes();
        requireSignedVoiceKeyCallback({ ...makeReq('/api/webhooks/twilio/voice?screened=1&attempt=1&disclosed=1', { CallSid: 'CA_BAD' }, 'bad-sig'), query }, resBad, nextBad);
        expect(resBad.statusCode).toBe(403);
        expect(nextBad).not.toHaveBeenCalled();
      }

      // Validly HMAC-signed Twilio callback passes cleanly.
      const pathWithQuery = '/api/webhooks/twilio/voice?screened=1&attempt=1&disclosed=1';
      const payload = { CallSid: 'CA_SIGNED', SpeechResult: 'Hello.', Confidence: '0.94' };
      const validSig = twilio.getExpectedTwilioSignature(
        process.env.TWILIO_AUTH_TOKEN,
        `https://portal.wavespestcontrol.com${pathWithQuery}`,
        payload,
      );
      const nextOk = jest.fn();
      requireSignedVoiceKeyCallback(
        { ...makeReq(pathWithQuery, payload, validSig), query: { screened: '1', attempt: '1', disclosed: '1' } },
        makeRes(),
        nextOk,
      );
      expect(nextOk).toHaveBeenCalledTimes(1);

      // Middleware mount order: requireSignedVoiceKeyCallback MUST run before rejectInternalForwardCallback on /voice.
      const sigIdx = voiceRouter.stack.findIndex((l) => l.handle === requireSignedVoiceKeyCallback);
      const internalIdx = voiceRouter.stack.findIndex((l) => l.handle === voiceRouter._test.rejectInternalForwardCallback);
      expect(sigIdx).toBeGreaterThan(-1);
      expect(internalIdx).toBeGreaterThan(sigIdx);
    } finally {
      if (beforeToken !== undefined) process.env.TWILIO_AUTH_TOKEN = beforeToken;
      else delete process.env.TWILIO_AUTH_TOKEN;
    }
  });

  test('/voice handler skips duplicate <Play> greeting when signed disclosed=1 on speech pass, and keeps <Play> without disclosed=1', async () => {
    const voiceLayer = voiceRouter.stack.find((l) => l.route && l.route.path === '/voice');
    const voiceHandler = voiceLayer.route.stack[0].handle;
    const beforeForward = process.env.WAVES_FALLBACK_FORWARD_NUMBERS;
    const beforeToken = process.env.TWILIO_AUTH_TOKEN;
    process.env.WAVES_FALLBACK_FORWARD_NUMBERS = '+19415550111';
    process.env.TWILIO_AUTH_TOKEN = 'test-auth-token-voice-key';
    try {
      jest.spyOn(gates, 'isEnabled').mockImplementation((g) => g === 'twilioVoice' || g === 'callPreconnectScreen');
      const spamBlock = require('../middleware/spam-block');
      jest.spyOn(spamBlock, 'checkInboundBlock').mockResolvedValue({ blocked: false });

      const runVoice = async (query, body, { signed = true } = {}) => {
        const logger = require('../services/logger');
        logger.error.mockClear();
        const builder = {
          where: jest.fn(() => builder),
          whereNull: jest.fn(() => builder),
          whereRaw: jest.fn(() => builder),
          orderBy: jest.fn(() => builder),
          limit: jest.fn(async () => []),
          first: jest.fn(async () => ({ id: 'call-row-1' })),
          update: jest.fn(async () => 1),
          // Re-entry hits inbound_webhook_events conflict (returns [] => already claimed).
          insert: jest.fn(() => ({ onConflict: jest.fn(() => ({ ignore: jest.fn(() => ({ returning: jest.fn(async () => []) })) })) })),
        };
        db.mockReturnValue(builder);
        db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
        const qs = new URLSearchParams(query).toString();
        const originalUrl = `/api/webhooks/twilio/voice${qs ? `?${qs}` : ''}`;
        const fullBody = { CallSid: 'CA_ROUTE_1', From: '+19415550199', To: '+19412975749', CallStatus: 'in-progress', ...body };
        const sig = signed
          ? twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, `https://portal.wavespestcontrol.com${originalUrl}`, fullBody)
          : undefined;
        const req = {
          protocol: 'https',
          originalUrl,
          query,
          body: fullBody,
          get: (h) => {
            const k = String(h).toLowerCase();
            if (k === 'host') return 'portal.wavespestcontrol.com';
            if (k === 'x-twilio-signature') return sig;
            return undefined;
          },
        };
        const res = { body: null, type: jest.fn(() => res), send: jest.fn((b) => { res.body = b; return res; }) };
        await voiceHandler(req, res);
        if (logger.error.mock.calls.length) throw new Error(`voiceHandler error: ${logger.error.mock.calls.map((c) => c[0]).join('; ')}`);
        return res.body;
      };

      const disclosedXml = await runVoice({ screened: '1', attempt: '1', disclosed: '1' }, { SpeechResult: 'Hello.', Confidence: '0.95' });
      expect(disclosedXml).toContain('<Dial ');
      expect(disclosedXml).not.toContain('<Play>');

      // Defense in depth: even if the route handler ran directly without middleware, unsigned disclosed=1 still plays <Play>.
      const unsignedDisclosedXml = await runVoice({ screened: '1', attempt: '1', disclosed: '1' }, { SpeechResult: 'Hello.' }, { signed: false });
      expect(unsignedDisclosedXml).toContain('<Play>');

      const legacyXml = await runVoice({ screened: '1' }, { Digits: '1' });
      expect(legacyXml).toContain('<Dial ');
      expect(legacyXml).toContain('<Play>');

      const botRetryXml = await runVoice({ screened: '1', attempt: '1', disclosed: '1' }, { SpeechResult: 'Hi this is Jake calling about your Google listing today' });
      expect(botRetryXml).toContain('input="dtmf"');
      expect(botRetryXml).not.toContain('<Dial ');
      expect(botRetryXml).not.toContain('<Play>');
    } finally {
      if (beforeForward !== undefined) process.env.WAVES_FALLBACK_FORWARD_NUMBERS = beforeForward;
      else delete process.env.WAVES_FALLBACK_FORWARD_NUMBERS;
      if (beforeToken !== undefined) process.env.TWILIO_AUTH_TOKEN = beforeToken;
      else delete process.env.TWILIO_AUTH_TOKEN;
    }
  });
});
