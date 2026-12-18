// Pre-connect caller screen (2026-07-24): unknown callers arriving with
// STIR/SHAKEN attestation B must press a key before staff phones ring
// (GATE_CALL_PRECONNECT_SCREEN; off = shadow 'would_gate' stamping only).
// These tests pin the two safety-critical invariants:
//   1. The decision NEVER gates a known customer, and NEVER gates on
//      attestation A/C/missing alone — absence of attestation is where most
//      real leads arrive and is NOT suspicion. Only the all-unknown trial
//      (GATE_CALL_SCREEN_ALL_UNKNOWN, owner 2026-11-24) gates an A caller,
//      and its read fails open.
//   2. The challenge TwiML never rings staff (<Dial>) and never hangs up —
//      the no-input path redirects back into /voice as a screen failure,
//      which routes to the Waves voicemail recorder.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/twilio-failure-alerts', () => ({
  alertTwilioFailure: jest.fn(),
  isFailureStatus: jest.fn(() => false),
}));
jest.mock('../services/conversations', () => ({
  recordTouchpoint: jest.fn(),
  syncVoiceMessageForCall: jest.fn(),
}));
jest.mock('../models/db', () => jest.fn());

const voiceRouter = require('../routes/twilio-voice-webhook');
const {
  preconnectScreenDecision,
  preconnectScreenStamps,
  screenCandidate,
  buildPreconnectChallengeTwiML,
  buildSilentVoicemailTwiML,
  callStatusMetadataPatch,
  isPreconnectScreenAbandoned,
  preconnectOpening,
  knownCallerPhoneExists,
  appendVoicemailRecording,
  voicemailShortGreeting,
} = voiceRouter._test;
const twilio = require('twilio');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const db = require('../models/db');
const logger = require('../services/logger');

function makeDbLike(rows) {
  const calls = { whereRaw: [] };
  const builder = {
    select: jest.fn(() => builder),
    whereNull: jest.fn(() => builder),
    whereRaw: jest.fn((sql, bindings) => {
      calls.whereRaw.push({ sql, bindings });
      return builder;
    }),
    timeout: jest.fn(() => builder),
    limit: jest.fn(() => Promise.resolve(rows)),
  };
  const dbLike = jest.fn(() => builder);
  dbLike._calls = calls;
  return dbLike;
}

describe('preconnectScreenDecision', () => {
  const B = 'TN-Validation-Passed-B';

  test('gates an unknown B-attestation caller when the gate is on', () => {
    expect(preconnectScreenDecision({ knownCaller: false, stirVerstat: B, gateOn: true })).toBe('gate');
  });

  test('shadow-stamps (never challenges) when the gate is off', () => {
    expect(preconnectScreenDecision({ knownCaller: false, stirVerstat: B, gateOn: false })).toBe('would_gate');
  });

  test('NEVER gates a known caller, even on attestation B — including a number shared by 2+ customer records (knownCaller true even when not auto-linkable)', () => {
    expect(preconnectScreenDecision({ knownCaller: true, stirVerstat: B, gateOn: true })).toBe('none');
  });

  test('attestation A, C, and missing all bypass — absence is not suspicion', () => {
    for (const stir of ['TN-Validation-Passed-A', 'TN-Validation-Passed-C', null, undefined, '']) {
      expect(preconnectScreenDecision({ knownCaller: false, stirVerstat: stir, gateOn: true })).toBe('none');
    }
  });

  test('a bare "B" without the attestation prefix does not match', () => {
    expect(preconnectScreenDecision({ knownCaller: false, stirVerstat: 'B', gateOn: true })).toBe('none');
  });

  test('the all-unknown trial gates an unknown caller on any attestation, and never a known one', () => {
    for (const stir of ['TN-Validation-Passed-A', 'TN-Validation-Passed-C', null]) {
      expect(preconnectScreenDecision({ knownCaller: false, stirVerstat: stir, gateOn: true, allUnknownHit: true })).toBe('gate');
    }
    expect(preconnectScreenDecision({ knownCaller: true, stirVerstat: null, gateOn: true, allUnknownHit: true })).toBe('none');
  });
});

describe('preconnectScreenStamps (what the trial watch reads)', () => {
  test('a trial challenge', () => {
    expect(preconnectScreenStamps({ screenDecision: 'gate', allUnknownTrigger: true }))
      .toEqual({ preconnect_screen: 'gated', preconnect_screen_all_unknown: 'gated' });
  });

  test('an attestation B challenge carries no trial stamp', () => {
    expect(preconnectScreenStamps({ screenDecision: 'gate', allUnknownTrigger: false })).toEqual({ preconnect_screen: 'gated' });
  });

  test('shadow (screen gate off) and nothing triggered', () => {
    expect(preconnectScreenStamps({ screenDecision: 'would_gate', allUnknownTrigger: false })).toEqual({ preconnect_screen: 'would_gate' });
    expect(preconnectScreenStamps({ screenDecision: 'none', allUnknownTrigger: false })).toEqual({});
  });
});

describe('screenCandidate (who the screen may challenge)', () => {
  const A = 'TN-Validation-Passed-A';
  const B = 'TN-Validation-Passed-B';
  const slotRows = (rows) => db.mockImplementation(makeDbLike(rows));
  afterEach(() => { jest.restoreAllMocks(); db.mockReset(); });

  test('attestation A with the trial off: no candidate, and no customer-slot query', async () => {
    await expect(screenCandidate('+19412360303', A)).resolves.toEqual({ knownCaller: false, allUnknownTrigger: false });
    expect(db).not.toHaveBeenCalled();
  });

  test('attestation B on a spouse or tenant slot phone is a known caller, never challenged', async () => {
    slotRows([{ id: 'c1' }]);
    await expect(screenCandidate('+19412360303', B)).resolves.toEqual({ knownCaller: true, allUnknownTrigger: false });
  });

  test('attestation B: a slot-check failure fails open', async () => {
    db.mockImplementation(() => { throw new Error('db down'); });
    await expect(screenCandidate('+19412360303', B)).resolves.toEqual({ knownCaller: true, allUnknownTrigger: false });
  });

  describe('all-unknown trial (GATE_CALL_SCREEN_ALL_UNKNOWN)', () => {
    const gates = require('../config/feature-gates');
    const allUnknown = require('../services/press1-screen-all-unknown');
    const gatesOn = (on) => {
      jest.spyOn(gates, 'isEnabled').mockImplementation((name) => on.includes(name));
      jest.spyOn(gates, 'callScreenAllUnknownLive').mockImplementation(() => on.includes('callScreenAllUnknown'));
      // The bounded customer read runs the same identity query (on the mocked db).
      jest.spyOn(allUnknown, 'knownCallerWithinLimit').mockImplementation((from) => knownCallerPhoneExists(db, from));
    };

    test('the trial reads its gate at call time (unset = instant off)', () => {
      const before = process.env.GATE_CALL_SCREEN_ALL_UNKNOWN;
      process.env.GATE_CALL_SCREEN_ALL_UNKNOWN = 'true';
      expect(gates.callScreenAllUnknownLive()).toBe(true);
      delete process.env.GATE_CALL_SCREEN_ALL_UNKNOWN;
      expect(gates.callScreenAllUnknownLive()).toBe(false);
      if (before !== undefined) process.env.GATE_CALL_SCREEN_ALL_UNKNOWN = before;
    });

    test('with the trial on, the customer read goes through the bounded read', async () => {
      gatesOn(['callPreconnectScreen', 'callScreenAllUnknown']);
      jest.spyOn(allUnknown, 'screenAllUnknownHit').mockResolvedValue(false);
      slotRows([]);
      await screenCandidate('+19412360303', A);
      expect(allUnknown.knownCallerWithinLimit).toHaveBeenCalledWith('+19412360303');
    });

    test('a redelivery never runs the trial read (the handler replays a stored challenge)', async () => {
      gatesOn(['callPreconnectScreen', 'callScreenAllUnknown']);
      const hit = jest.spyOn(allUnknown, 'screenAllUnknownHit').mockResolvedValue(true);
      slotRows([]);
      await expect(screenCandidate('+19412360303', A, { redelivery: true })).resolves.toEqual({ knownCaller: false, allUnknownTrigger: false });
      expect(hit).not.toHaveBeenCalled();
      expect(allUnknown.knownCallerWithinLimit).not.toHaveBeenCalled();
      expect(db).not.toHaveBeenCalled();
    });

    test('the handler replays a stored trial or smart challenge before the customer match and the screen reads', () => {
      const src = require('fs').readFileSync(require('path').join(__dirname, '../routes/twilio-voice-webhook.js'), 'utf8');
      const handler = src.slice(src.indexOf('const replayedScreen ='));
      const replay = handler.indexOf('replayStoredScreenChallenge({');
      expect(replay).toBeGreaterThan(-1);
      expect(replay).toBeLessThan(handler.indexOf('findCustomerPhoneMatches(db, From)'));
      expect(handler).toMatch(/replayedAnyChallenge \? \[\] : await findCustomerPhoneMatches/);
      expect(handler).toMatch(/let allUnknownTrigger = replayedScreen\.replayedTrial;/);
      expect(handler).toMatch(/let smartTrigger = replayedScreen\.replayedSmart;/);
      expect(handler).toMatch(/owned: voiceClaim\.owned,/);
      expect(handler).toMatch(/screenCandidate\(\s*From,\s*req\.body\.StirVerstat,\s*\{ to: To, callSid: CallSid, redelivery: !voiceClaim\.owned \}/);
    });

    test('a failed customer-slot lookup logs no phone number', async () => {
      gatesOn(['callPreconnectScreen', 'callScreenAllUnknown']);
      db.mockImplementation(() => { throw Object.assign(new Error('bad +19412360303'), { code: '57014' }); });
      await expect(screenCandidate('+19412360303', A)).resolves.toEqual({ knownCaller: true, allUnknownTrigger: false });
      const line = logger.warn.mock.calls.map((c) => c[0]).join(' ');
      expect(line).toContain('57014');
      expect(line).not.toMatch(/2360303/);
    });

    test('with both gates on, an unknown A caller the trial check flags is a candidate', async () => {
      gatesOn(['callPreconnectScreen', 'callScreenAllUnknown']);
      const hit = jest.spyOn(allUnknown, 'screenAllUnknownHit').mockResolvedValue(true);
      slotRows([]);
      await expect(screenCandidate('+19412360303', A)).resolves.toEqual({ knownCaller: false, allUnknownTrigger: true });
      expect(hit).toHaveBeenCalledWith('+19412360303', { withReason: true });
    });

    test('a customer-slot phone is never a trial candidate, and the trial reads never run', async () => {
      gatesOn(['callPreconnectScreen', 'callScreenAllUnknown']);
      const hit = jest.spyOn(allUnknown, 'screenAllUnknownHit').mockResolvedValue(true);
      slotRows([{ id: 'c1' }]);
      await expect(screenCandidate('+19412360303', A)).resolves.toEqual({ knownCaller: true, allUnknownTrigger: false });
      expect(hit).not.toHaveBeenCalled();
    });

    test('trial gate on but the screen gate off: no candidate and no reads', async () => {
      gatesOn(['callScreenAllUnknown']);
      const hit = jest.spyOn(allUnknown, 'screenAllUnknownHit');
      await expect(screenCandidate('+19412360303', A)).resolves.toEqual({ knownCaller: false, allUnknownTrigger: false });
      expect(hit).not.toHaveBeenCalled();
      expect(db).not.toHaveBeenCalled();
    });

    test('a B caller is screened by B, not counted as a trial call', async () => {
      gatesOn(['callPreconnectScreen', 'callScreenAllUnknown']);
      const hit = jest.spyOn(allUnknown, 'screenAllUnknownHit').mockResolvedValue(true);
      slotRows([]);
      await expect(screenCandidate('+19412360303', B)).resolves.toEqual({ knownCaller: false, allUnknownTrigger: false });
      expect(hit).not.toHaveBeenCalled();
    });
  });

  describe('Smart Risk Shield (GATE_CALL_SCREEN_SMART_SIGNALS + GATE_CALL_SCREEN_VOIP_LOOKUP)', () => {
    const gates = require('../config/feature-gates');
    const allUnknown = require('../services/press1-screen-all-unknown');
    const smartScreen = require('../services/call-smart-screen');
    const { replayStoredScreenChallenge } = voiceRouter._test;

    const smartGatesOn = (on) => {
      jest.spyOn(gates, 'isEnabled').mockImplementation((name) => on.includes(name));
      jest.spyOn(gates, 'callScreenAllUnknownLive').mockImplementation(() => on.includes('callScreenAllUnknown'));
      jest.spyOn(gates, 'callScreenSmartSignalsLive').mockImplementation(() => on.includes('callScreenSmartSignals'));
      jest.spyOn(gates, 'callScreenVoipLookupLive').mockImplementation(() => on.includes('callScreenVoipLookup'));
      jest.spyOn(gates, 'callScreenVoipCVoicemailLive').mockImplementation(() => on.includes('callScreenVoipCVoicemail'));
      jest.spyOn(allUnknown, 'knownCallerWithinLimit').mockImplementation((from) => knownCallerPhoneExists(db, from));
    };

    test('both smart gates read at call time (strict true; unset = instant off)', () => {
      const beforeSmart = process.env.GATE_CALL_SCREEN_SMART_SIGNALS;
      const beforeVoip = process.env.GATE_CALL_SCREEN_VOIP_LOOKUP;
      try {
        process.env.GATE_CALL_SCREEN_SMART_SIGNALS = 'true';
        process.env.GATE_CALL_SCREEN_VOIP_LOOKUP = 'true';
        expect(gates.callScreenSmartSignalsLive()).toBe(true);
        expect(gates.callScreenVoipLookupLive()).toBe(true);
        process.env.GATE_CALL_SCREEN_SMART_SIGNALS = '1';
        process.env.GATE_CALL_SCREEN_VOIP_LOOKUP = 'yes';
        expect(gates.callScreenSmartSignalsLive()).toBe(false);
        expect(gates.callScreenVoipLookupLive()).toBe(false);
        delete process.env.GATE_CALL_SCREEN_SMART_SIGNALS;
        delete process.env.GATE_CALL_SCREEN_VOIP_LOOKUP;
        expect(gates.callScreenSmartSignalsLive()).toBe(false);
        expect(gates.callScreenVoipLookupLive()).toBe(false);
      } finally {
        if (beforeSmart !== undefined) process.env.GATE_CALL_SCREEN_SMART_SIGNALS = beforeSmart;
        else delete process.env.GATE_CALL_SCREEN_SMART_SIGNALS;
        if (beforeVoip !== undefined) process.env.GATE_CALL_SCREEN_VOIP_LOOKUP = beforeVoip;
        else delete process.env.GATE_CALL_SCREEN_VOIP_LOOKUP;
      }
    });

    test('smartHit gates an unknown caller on any attestation and never gates knownCaller', () => {
      for (const stir of ['TN-Validation-Passed-A', 'TN-Validation-Passed-C', null]) {
        expect(preconnectScreenDecision({ knownCaller: false, stirVerstat: stir, gateOn: true, smartHit: true })).toBe('gate');
      }
      expect(preconnectScreenDecision({ knownCaller: true, stirVerstat: null, gateOn: true, smartHit: true })).toBe('none');
    });

    test('preconnectScreenStamps records preconnect_screen_smart + preconnect_screen_reason only when gated', () => {
      expect(preconnectScreenStamps({ screenDecision: 'gate', allUnknownTrigger: false, smartTrigger: true, smartReason: 'thousand_block' }))
        .toEqual({ preconnect_screen: 'gated', preconnect_screen_smart: 'gated', preconnect_screen_reason: 'thousand_block' });
      expect(preconnectScreenStamps({ screenDecision: 'would_gate', allUnknownTrigger: false, smartTrigger: true, smartReason: 'thousand_block' }))
        .toEqual({ preconnect_screen: 'would_gate' });
    });

    test('expanded safe bypasses protect leads/techs/remembered/Google-833 even on STIR-B', async () => {
      smartGatesOn(['callPreconnectScreen', 'callScreenSmartSignals', 'callScreenVoipLookup']);
      slotRows([]);
      const evalSpy = jest.spyOn(smartScreen, 'evaluateSmartScreen')
        .mockResolvedValue({ bypassed: true, hit: false, reason: null });
      const res = await screenCandidate('+19415550199', B, { to: '+19412975749', callSid: 'CA_STIRB_BYPASS' });
      expect(res).toEqual({ knownCaller: true, allUnknownTrigger: false });
      expect(evalSpy).toHaveBeenCalledWith(expect.objectContaining({
        from: '+19415550199',
        attestationB: true,
        voipLookupOn: true,
        bypassOnly: false,
      }));
      expect(preconnectScreenDecision({ knownCaller: res.knownCaller, stirVerstat: B, gateOn: true })).toBe('none');
    });

    test('non-bypassed STIR-A smart risk hit returns smartTrigger + smartReason', async () => {
      smartGatesOn(['callPreconnectScreen', 'callScreenSmartSignals', 'callScreenVoipLookup']);
      slotRows([]);
      jest.spyOn(smartScreen, 'evaluateSmartScreen')
        .mockResolvedValue({ bypassed: false, hit: true, reason: 'live_voip' });
      await expect(screenCandidate('+19415550188', A, { to: '+19412975749', callSid: 'CA_SMART_HIT' }))
        .resolves.toEqual({ knownCaller: false, allUnknownTrigger: false, smartTrigger: true, smartReason: 'live_voip' });
    });

    test('voipLookup gate alone without smartSignals does not run smart screen or live lookup; trialOn suppresses paid Lookup', async () => {
      smartGatesOn(['callPreconnectScreen', 'callScreenVoipLookup']);
      const evalSpy = jest.spyOn(smartScreen, 'evaluateSmartScreen');
      await expect(screenCandidate('+19415550188', A)).resolves.toEqual({ knownCaller: false, allUnknownTrigger: false });
      expect(evalSpy).not.toHaveBeenCalled();

      smartGatesOn(['callPreconnectScreen', 'callScreenAllUnknown', 'callScreenSmartSignals', 'callScreenVoipLookup']);
      slotRows([]);
      evalSpy.mockResolvedValue({ bypassed: false, hit: false, reason: null });
      jest.spyOn(allUnknown, 'screenAllUnknownHit').mockResolvedValue(true);
      await expect(screenCandidate('+19415550188', A)).resolves.toEqual({ knownCaller: false, allUnknownTrigger: true });
      expect(evalSpy).toHaveBeenCalledWith(expect.objectContaining({ voipLookupOn: false }));
    });

    test('redelivery on STIR-A skips smart reads; redelivery on STIR-B runs bypassOnly without live VoIP lookup', async () => {
      smartGatesOn(['callPreconnectScreen', 'callScreenSmartSignals', 'callScreenVoipLookup']);
      slotRows([]);
      const evalSpy = jest.spyOn(smartScreen, 'evaluateSmartScreen')
        .mockResolvedValue({ bypassed: true, hit: false, reason: null });

      await expect(screenCandidate('+19415550188', A, { redelivery: true }))
        .resolves.toEqual({ knownCaller: false, allUnknownTrigger: false });
      expect(evalSpy).not.toHaveBeenCalled();

      await expect(screenCandidate('+19415550188', B, { redelivery: true }))
        .resolves.toEqual({ knownCaller: true, allUnknownTrigger: false });
      expect(evalSpy).toHaveBeenCalledWith(expect.objectContaining({
        attestationB: true,
        voipLookupOn: false,
        bypassOnly: true,
      }));
    });

    test('replayStoredScreenChallenge replays stored smart challenge or voicemail route on redelivery only', async () => {
      smartGatesOn(['callPreconnectScreen', 'callScreenSmartSignals']);
      const storedSpy = jest.spyOn(smartScreen, 'storedSmartDecision')
        .mockResolvedValue({ gated: true, routeVoicemail: false, reason: 'thousand_block' });

      await expect(replayStoredScreenChallenge({
        owned: false, callSid: 'CA_REDELIV', screenReentry: null, langReentry: false, silentVoicemailRoute: false,
      })).resolves.toEqual({ replayedTrial: false, replayedSmart: true, smartReason: 'thousand_block' });
      expect(storedSpy).toHaveBeenCalledWith('CA_REDELIV');

      storedSpy.mockResolvedValueOnce({ gated: false, routeVoicemail: true, reason: 'voip_stir_c' });
      await expect(replayStoredScreenChallenge({
        owned: false, callSid: 'CA_REDELIV_VM', screenReentry: null, langReentry: false, silentVoicemailRoute: false,
      })).resolves.toEqual({ replayedTrial: false, replayedSmart: 'voicemail', smartReason: 'voip_stir_c' });

      storedSpy.mockClear();
      await expect(replayStoredScreenChallenge({
        owned: true, callSid: 'CA_FIRST', screenReentry: null, langReentry: false, silentVoicemailRoute: false,
      })).resolves.toEqual({ replayedTrial: false, replayedSmart: false, smartReason: null });
      expect(storedSpy).not.toHaveBeenCalled();
    });

    test('GATE_CALL_SCREEN_VOIP_C_VOICEMAIL routes voip_stir_c directly to Waves voicemail with greeting, stamps silent_voicemail, and preserves voicemail desk visibility', async () => {
      const before = process.env.GATE_CALL_SCREEN_VOIP_C_VOICEMAIL;
      try {
        process.env.GATE_CALL_SCREEN_VOIP_C_VOICEMAIL = 'true';
        expect(gates.callScreenVoipCVoicemailLive()).toBe(true);
        process.env.GATE_CALL_SCREEN_VOIP_C_VOICEMAIL = '1';
        expect(gates.callScreenVoipCVoicemailLive()).toBe(false);
        delete process.env.GATE_CALL_SCREEN_VOIP_C_VOICEMAIL;
        expect(gates.callScreenVoipCVoicemailLive()).toBe(false);
      } finally {
        if (before !== undefined) process.env.GATE_CALL_SCREEN_VOIP_C_VOICEMAIL = before;
        else delete process.env.GATE_CALL_SCREEN_VOIP_C_VOICEMAIL;
      }

      smartGatesOn(['callPreconnectScreen', 'callScreenSmartSignals', 'callScreenVoipLookup', 'callScreenVoipCVoicemail']);
      slotRows([]);
      jest.spyOn(smartScreen, 'evaluateSmartScreen')
        .mockResolvedValue({ bypassed: false, hit: true, reason: 'voip_stir_c', routeVoicemail: true });

      const cand = await screenCandidate('+13025550181', 'TN-Validation-Passed-C', { to: '+19412972606', callSid: 'CA_VOIP_C' });
      expect(cand).toEqual({
        knownCaller: false, allUnknownTrigger: false, smartTrigger: 'voicemail', smartReason: 'voip_stir_c',
      });

      const decision = preconnectScreenDecision({
        knownCaller: cand.knownCaller,
        stirVerstat: 'TN-Validation-Passed-C',
        gateOn: true,
        smartHit: cand.smartTrigger,
      });
      expect(decision).toBe('voicemail');

      const stamps = preconnectScreenStamps({
        screenDecision: decision, allUnknownTrigger: false, smartTrigger: cand.smartTrigger, smartReason: 'voip_stir_c', silentVoicemailRoute: false,
      });
      expect(stamps).toEqual({
        spam_route: 'silent_voicemail',
        preconnect_screen_smart: 'voicemail',
        preconnect_screen_reason: 'voip_stir_c',
      });

      // Atomic persistence in the initial call_log transaction: silentVoicemailOutcomeFields persists
      // answered_by='voicemail' and call_outcome='voicemail' for screenDecision='voicemail' without
      // overwriting existing values or needing a second DB update.
      expect(voiceRouter._test.silentVoicemailOutcomeFields(false, null, decision))
        .toEqual({ answered_by: 'voicemail', call_outcome: 'voicemail' });
      expect(voiceRouter._test.silentVoicemailOutcomeFields(false, { answered_by: 'human', call_outcome: 'answered' }, decision))
        .toEqual({});
      expect(voiceRouter._test.silentVoicemailOutcomeFields(false, null, 'gate')).toEqual({});

      // Voicemail TwiML plays the normal disclosure greeting + Waves voicemail recorder (never dead air or <Hangup/> or <Dial>),
      // and makes zero extra call_log updates.
      db.mockClear();
      const twiml = await voiceRouter._test.resolvePreconnectScreenTwiML({
        silentVoicemailRoute: false,
        screenReentry: null,
        screenDecision: decision,
        callSid: 'CA_VOIP_C',
        callStatus: 'ringing',
        from: '+13025550181',
        greetingUrl: 'https://portal.wavespestcontrol.com/audio/greeting.mp3',
        numberConfig: TWILIO_NUMBERS.findByNumber('+19412972606'),
        body: {},
        query: {},
      });
      expect(db).not.toHaveBeenCalled();
      expect(twiml).toContain('<Play>https://portal.wavespestcontrol.com/audio/greeting.mp3</Play>');
      expect(twiml).toContain('<Record');
      expect(twiml).toContain('recordingStatusCallback="/api/webhooks/twilio/recording-status"');
      expect(twiml).not.toContain('<Dial');
      expect(twiml).not.toContain('<Hangup');

      // Downstream contract: silent hang-up gets zero text-back, while a real 20s spoken voicemail stays visible in Voicemail Desk.
      const { failedPreconnectScreen } = require('../services/missed-call-text-back');
      expect(failedPreconnectScreen({ metadata: stamps })).toBe(true);
      const { isConfirmedDeadAirVoicemail, classifyVoicemail } = require('../services/voicemail-desk');
      const realVoicemailRow = {
        id: 'vm-1', answered_by: 'voicemail', call_outcome: 'voicemail', disposition: 'voicemail_processed',
        recording_duration_seconds: 22, transcription_status: 'completed',
        transcription: 'Hi I need a pest control quote for my home.', metadata: stamps,
      };
      expect(isConfirmedDeadAirVoicemail(realVoicemailRow)).toBe(false);
      expect(classifyVoicemail(realVoicemailRow)).toBe('lead');

      // prior_spam callers stay strictly $0 DTMF-only across Smart Signals, STIR-B (first + retry),
      // and trial-only (first + retry) even when GATE_CALL_SCREEN_VOICE_KEY is enabled.
      const prevVoiceKey = process.env.GATE_CALL_SCREEN_VOICE_KEY;
      try {
        process.env.GATE_CALL_SCREEN_VOICE_KEY = 'true';

        // 1. STIR-B under Smart Signals (first delivery + redelivery)
        smartGatesOn(['callPreconnectScreen', 'callScreenSmartSignals']);
        slotRows([]);
        jest.spyOn(smartScreen, 'evaluateSmartScreen')
          .mockResolvedValue({ bypassed: false, hit: false, reason: 'prior_spam' });
        const stirBCand = await screenCandidate('+12125550170', B, { to: '+19412972606', callSid: 'CA_STIRB_SPAM' });
        expect(stirBCand).toEqual({ knownCaller: false, allUnknownTrigger: false, smartReason: 'prior_spam' });
        slotRows([]);
        const stirBRetry = await screenCandidate('+12125550170', B, { to: '+19412972606', callSid: 'CA_STIRB_SPAM', redelivery: true });
        expect(stirBRetry).toEqual({ knownCaller: false, allUnknownTrigger: false, smartReason: 'prior_spam' });
        expect(preconnectScreenStamps({
          screenDecision: 'gate', allUnknownTrigger: false, smartTrigger: false, smartReason: stirBCand.smartReason,
        })).toEqual({ preconnect_screen: 'gated', preconnect_screen_reason: 'prior_spam' });

        // 2. Trial-only path (first delivery + redelivery replay)
        smartGatesOn(['callPreconnectScreen', 'callScreenAllUnknown']);
        slotRows([]);
        jest.spyOn(allUnknown, 'screenAllUnknownHit')
          .mockResolvedValueOnce({ hit: true, priorSpam: true });
        const trialCand = await screenCandidate('+12125550170', A, { to: '+19412972606', callSid: 'CA_TRIAL_SPAM' });
        expect(trialCand).toEqual({ knownCaller: false, allUnknownTrigger: true, smartReason: 'prior_spam' });
        expect(preconnectScreenStamps({
          screenDecision: 'gate', allUnknownTrigger: true, smartTrigger: false, smartReason: trialCand.smartReason,
        })).toEqual({
          preconnect_screen: 'gated',
          preconnect_screen_all_unknown: 'gated',
          preconnect_screen_reason: 'prior_spam',
        });
        jest.spyOn(allUnknown, 'storedTrialDecision')
          .mockResolvedValueOnce({ gated: true, reason: 'prior_spam' });
        await expect(replayStoredScreenChallenge({
          owned: false, callSid: 'CA_TRIAL_SPAM', screenReentry: null, langReentry: false, silentVoicemailRoute: false,
        })).resolves.toEqual({ replayedTrial: true, replayedSmart: false, smartReason: 'prior_spam' });

        // 3. Every prior_spam challenge produces $0 DTMF-only TwiML (never paid speech Gather).
        for (const reason of [stirBCand.smartReason, stirBRetry.smartReason, trialCand.smartReason]) {
          const dtmfOnlyTwiml = await voiceRouter._test.resolvePreconnectScreenTwiML({
            silentVoicemailRoute: false,
            screenReentry: null,
            screenDecision: 'gate',
            smartReason: reason,
            callSid: 'CA_PRIOR_SPAM',
            callStatus: 'ringing',
            from: '+12125550170',
            greetingUrl: 'https://portal.wavespestcontrol.com/audio/greeting.mp3',
            numberConfig: TWILIO_NUMBERS.findByNumber('+19412972606'),
            body: {},
            query: {},
          });
          expect(dtmfOnlyTwiml).toContain('input="dtmf"');
          expect(dtmfOnlyTwiml).not.toContain('input="dtmf speech"');
        }
      } finally {
        if (prevVoiceKey !== undefined) process.env.GATE_CALL_SCREEN_VOICE_KEY = prevVoiceKey;
        else delete process.env.GATE_CALL_SCREEN_VOICE_KEY;
      }
    });
  });
});

describe('buildPreconnectChallengeTwiML', () => {
  const xml = buildPreconnectChallengeTwiML();

  test('challenges with two DTMF Gathers posting back into /voice as screened', () => {
    const gathers = xml.match(/<Gather[^>]*>/g) || [];
    expect(gathers).toHaveLength(2);
    for (const g of gathers) {
      expect(g).toContain('action="/api/webhooks/twilio/voice?screened=1"');
      expect(g).toContain('numDigits="1"');
      // "Press any key" includes '#', Twilio's default finish key.
      expect(g).toContain('finishOnKey=""');
    }
  });

  test('no-input path redirects back into /voice as a screen failure — never a Hangup, never a staff Dial', () => {
    expect(xml).toContain('<Redirect method="POST">/api/webhooks/twilio/voice?screenfail=1</Redirect>');
    expect(xml).not.toContain('<Hangup');
    expect(xml).not.toContain('<Dial');
  });

  test('with no number config the opening is plain "Waves"', () => {
    expect(xml).toContain('Thanks for calling Waves. To help us stop spam calls, please press 1 to reach our office.');
  });
});

describe('buildPreconnectChallengeTwiML words (owner 2026-11-20)', () => {
  const END = 'To help us stop spam calls, please press 1 to reach our office.';
  const SECOND = 'This is a recording. To reach our office, press any key, or stay on the line to leave a message.';
  const twimlFor = (number) => buildPreconnectChallengeTwiML(TWILIO_NUMBERS.findByNumber(number));
  const says = (xml) => (xml.match(/<Say[^>]*>([^<]*)<\/Say>/g) || []).map((t) => t.replace(/<[^>]+>/g, ''));

  test('Sarasota GBP line says Waves in Sarasota, then the reason and the key', () => {
    expect(says(twimlFor('+19414910407'))[0])
      .toBe('Thanks for calling Waves in Sarasota. To help us stop spam calls, please press 1 to reach our office.');
  });

  test('every GBP line says Waves plus its own town', () => {
    const towns = { bradenton: 'Bradenton', parrish: 'Parrish', sarasota: 'Sarasota', venice: 'Venice' };
    for (const [id, town] of Object.entries(towns)) {
      expect(says(twimlFor(TWILIO_NUMBERS.gbpTracking[id].number))[0])
        .toBe(`Thanks for calling Waves in ${town}. ${END}`);
    }
  });

  test('HQ line (a location line that is also a website line) says Waves in Lakewood Ranch', () => {
    expect(says(twimlFor('+19413187612'))[0])
      .toBe(`Thanks for calling Waves in Lakewood Ranch. ${END}`);
  });

  test('every location line has a spoken town and says Waves in it', () => {
    for (const loc of Object.values(TWILIO_NUMBERS.locations)) {
      expect(loc.spokenTown).toBeTruthy();
      expect(says(twimlFor(loc.number))[0]).toBe(`Thanks for calling Waves in ${loc.spokenTown}. ${END}`);
    }
  });

  test('a spoke-site line says the site brand and never Waves', () => {
    const xml = twimlFor('+19412972671');
    expect(says(xml)[0]).toBe(`Thanks for calling Sarasota Pest Control. ${END}`);
    expect(xml).not.toContain('Waves');
  });

  test('every non-hub website line has a spoken name; its TwiML never says "Waves in"', () => {
    const entries = [...TWILIO_NUMBERS.domainTracking, ...TWILIO_NUMBERS.lawnDomainTracking]
      .filter((e) => e.domain !== 'wavespestcontrol.com');
    expect(entries.length).toBe(16);
    for (const e of entries) {
      expect(typeof e.spokenName).toBe('string');
      expect(e.spokenName.trim()).not.toBe('');
      // A spoke line on the location list would shadow the spoken name.
      const resolved = TWILIO_NUMBERS.findByNumber(e.number);
      expect(resolved.spokenName).toBe(e.spokenName);
      const xml = buildPreconnectChallengeTwiML(resolved);
      expect(says(xml)[0]).toBe(`Thanks for calling ${e.spokenName}. ${END}`);
      expect(xml).not.toContain('Waves in');
      if (e.domain !== 'waveslawncare.com') expect(xml).not.toContain('Waves');
    }
  });

  test('hub-domain entries carry no spoken fields', () => {
    for (const e of TWILIO_NUMBERS.domainTracking.filter((d) => d.domain === 'wavespestcontrol.com')) {
      expect(e.spokenName).toBeUndefined();
      expect(e.spokenTown).toBeUndefined();
    }
  });

  test.each([
    ['main line', '+19412975749'],
    ['North Port page line', '+19412402066'],
    ['web-only line', '+19412542617'],
    ['toll-free line', '+18559260203'],
  ])('%s says plain Waves, never "Waves in"', (_name, number) => {
    const xml = twimlFor(number);
    expect(says(xml)[0]).toBe(`Thanks for calling Waves. ${END}`);
    expect(xml).not.toContain('Waves in');
  });

  test('a null or undefined config says plain Waves', () => {
    for (const cfg of [null, undefined]) {
      const xml = buildPreconnectChallengeTwiML(cfg);
      expect(says(xml)[0]).toBe(`Thanks for calling Waves. ${END}`);
      expect(xml).not.toContain('Waves in');
      expect(preconnectOpening(cfg)).toBe('Thanks for calling Waves.');
    }
  });

  test('a spoken name wins over a spoken town', () => {
    expect(preconnectOpening({ spokenName: 'Venice Pest Control', spokenTown: 'Venice' }))
      .toBe('Thanks for calling Venice Pest Control.');
  });

  test('the second Gather says the second-try words exactly', () => {
    for (const number of ['+19414910407', '+19412972671', '+19412975749']) {
      const spoken = says(twimlFor(number));
      expect(spoken).toHaveLength(2);
      expect(spoken[1]).toBe(SECOND);
    }
  });
});

describe('appendVoicemailRecording spoke-site brand isolation (owner 2026-11-20/11-29)', () => {
  const prevMode = process.env.WAVES_VOICEMAIL_GREETING;
  afterEach(() => {
    if (prevMode === undefined) delete process.env.WAVES_VOICEMAIL_GREETING;
    else process.env.WAVES_VOICEMAIL_GREETING = prevMode;
  });

  test('every non-hub spoke line says its own brand name on voicemail and never Waves Pest Control', () => {
    const entries = [...TWILIO_NUMBERS.domainTracking, ...TWILIO_NUMBERS.lawnDomainTracking]
      .filter((e) => e.domain !== 'wavespestcontrol.com');
    expect(entries.length).toBe(16);
    for (const e of entries) {
      const cfg = TWILIO_NUMBERS.findByNumber(e.number);
      const twiml = new twilio.twiml.VoiceResponse();
      appendVoicemailRecording(twiml, { numberConfig: cfg });
      const xml = twiml.toString();
      expect(xml).toContain(`Thanks for calling ${e.spokenName}. Leave your name, street address, and what you need. We'll get right back to you.`);
      expect(xml).not.toContain('Waves Pest Control');
      expect(xml).not.toContain('<Play>');
      if (e.domain !== 'waveslawncare.com') expect(xml).not.toContain('Waves');
    }
  });

  test('spoke lines never play the Waves-branded MP3 even when WAVES_VOICEMAIL_GREETING=recorded', () => {
    process.env.WAVES_VOICEMAIL_GREETING = 'recorded';
    const spokeCfg = TWILIO_NUMBERS.findByNumber('+19412943355');
    const spokeTwiml = new twilio.twiml.VoiceResponse();
    appendVoicemailRecording(spokeTwiml, { numberConfig: spokeCfg });
    const spokeXml = spokeTwiml.toString();
    expect(spokeXml).toContain('Thanks for calling Palmetto Pest Control.');
    expect(spokeXml).not.toContain('<Play>');
    expect(spokeXml).not.toContain('Waves');

    // Waves lines still use the recorded MP3 when mode=recorded
    const wavesTwiml = new twilio.twiml.VoiceResponse();
    appendVoicemailRecording(wavesTwiml, { numberConfig: TWILIO_NUMBERS.findByNumber('+19412975749') });
    expect(wavesTwiml.toString()).toContain('<Play>');
  });

  test('Waves main, office, GBP, and null configs keep "Thanks for calling Waves Pest Control." unchanged', () => {
    delete process.env.WAVES_VOICEMAIL_GREETING;
    for (const cfg of [
      null,
      undefined,
      TWILIO_NUMBERS.findByNumber('+19412975749'),
      TWILIO_NUMBERS.findByNumber('+19413187612'),
      TWILIO_NUMBERS.findByNumber('+19414910407'),
    ]) {
      expect(voicemailShortGreeting(cfg)).toBe(
        "Thanks for calling Waves Pest Control. Leave your name, street address, and what you need. We'll get right back to you.",
      );
      expect(voicemailShortGreeting(cfg).split(/\s+/).length).toBeLessThanOrEqual(22);
      expect(voicemailShortGreeting(cfg)).not.toMatch(/with another customer|quote/i);
      const twiml = new twilio.twiml.VoiceResponse();
      appendVoicemailRecording(twiml, { numberConfig: cfg });
      expect(twiml.toString()).toContain('Thanks for calling Waves Pest Control.');
    }
  });
});

describe('knownCallerPhoneExists (screen-bypass identity set)', () => {
  test('matches across the customer phone AND all three service-contact slot phones', async () => {
    const dbLike = makeDbLike([{ id: 'c1' }]);
    await expect(knownCallerPhoneExists(dbLike, '+19415551234')).resolves.toBe(true);
    const { sql } = dbLike._calls.whereRaw[0];
    for (const col of ['phone', 'service_contact_phone', 'service_contact2_phone', 'service_contact3_phone', 'secondary_phone']) {
      expect(sql).toContain(col);
    }
  });

  test('no matching record → false (caller stays gate-eligible)', async () => {
    await expect(knownCallerPhoneExists(makeDbLike([]), '+19415551234')).resolves.toBe(false);
  });

  test('unparseable caller number → false without querying', async () => {
    const dbLike = makeDbLike([{ id: 'c1' }]);
    await expect(knownCallerPhoneExists(dbLike, '')).resolves.toBe(false);
    expect(dbLike).not.toHaveBeenCalled();
  });
});

describe('mid-prompt hang-up detection & silent_voicemail TwiML', () => {
  test('isPreconnectScreenAbandoned recognizes terminal Twilio statuses and rejects live calls', () => {
    for (const status of ['completed', 'canceled', 'no-answer', 'failed', 'busy', 'COMPLETED']) {
      expect(isPreconnectScreenAbandoned(status)).toBe(true);
    }
    for (const status of ['in-progress', 'ringing', 'queued', '', null, undefined]) {
      expect(isPreconnectScreenAbandoned(status)).toBe(false);
    }
  });

  test('buildSilentVoicemailTwiML plays disclosure + voicemail recorder, never rings staff or hangs up', () => {
    const xml = buildSilentVoicemailTwiML({
      greetingUrl: 'https://example.invalid/greeting.mp3',
      numberConfig: TWILIO_NUMBERS.findByNumber('+19412975749'),
    });
    expect(xml).toContain('<Play>https://example.invalid/greeting.mp3</Play>');
    expect(xml).toContain('<Record');
    expect(xml).not.toContain('<Dial');
    expect(xml).not.toContain('<Hangup');
    expect(xml).not.toContain('<Reject');
  });

  test('callStatusMetadataPatch transitions gated->abandoned on terminal inbound callbacks only', () => {
    const trx = { raw: (sql, bindings) => ({ sql, bindings }) };
    const gated = { metadata: { preconnect_screen: 'gated' } };
    const plain = { metadata: {} };
    expect(callStatusMetadataPatch(trx, { existing: gated, isOutbound: false, callStatus: 'ringing', callEndedAt: null })).toEqual({});
    expect(callStatusMetadataPatch(trx, { existing: gated, isOutbound: true, callStatus: 'completed', callEndedAt: null })).toEqual({});
    const plainIn = callStatusMetadataPatch(trx, { existing: plain, isOutbound: false, callStatus: 'completed', callEndedAt: '2026-12-08T12:00:00.000Z' });
    expect(plainIn.metadata.sql).toBe("jsonb_build_object('ended_at', ?::text) || COALESCE(metadata, '{}'::jsonb)");
    const gatedIn = callStatusMetadataPatch(trx, { existing: gated, isOutbound: false, callStatus: 'completed', callEndedAt: '2026-12-08T12:00:00.000Z' });
    expect(gatedIn.metadata.sql).toContain("'{preconnect_screen}', '\"abandoned\"'::jsonb");
    expect(gatedIn.metadata.bindings).toEqual(['2026-12-08T12:00:00.000Z']);
  });
});
