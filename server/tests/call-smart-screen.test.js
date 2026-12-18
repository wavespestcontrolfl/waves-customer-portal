// Unit tests for Smart Risk Shield (server/services/call-smart-screen.js).
// Pins: Google Ask Maps 833 allowlist, toll-free detection, 800ms live Lookup v2
// fail-open + late-cache write, zero paid lookups on cache hits/errors/bypasses,
// nonFixedVoip-only screening (never landline or fixedVoip), and PII-free logs.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => {
  const db = jest.fn();
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.select = jest.fn();
  db.client = { pool: {}, releaseConnection: jest.fn(async () => {}) };
  return db;
});

const db = require('../models/db');
const logger = require('../services/logger');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const lineTypeValidator = require('../services/messaging/validators/line-type');
const {
  evaluateSmartScreen,
  isGoogleAskMapsAllowlisted,
  isTollFreeCaller,
  isOutOfAreaNanpKey,
  isStirAttestationC,
  liveNonFixedVoipCheck,
  REGIONAL_FL_AREA_CODES,
} = require('../services/call-smart-screen');

function fakePool() {
  db.client.pool.acquire = jest.fn(() => ({ promise: Promise.resolve('conn-1'), abort: jest.fn() }));
}

function fakeDbRow(answer) {
  fakePool();
  db.mockImplementation(() => {
    const b = {};
    for (const m of [
      'select', 'from', 'where', 'whereNull', 'whereNotNull', 'orWhere',
      'orWhereNull', 'orWhereNotNull', 'whereRaw', 'whereIn', 'whereExists', 'whereNotExists',
    ]) {
      b[m] = jest.fn((arg) => {
        if (typeof arg === 'function') arg.call(b, b);
        return b;
      });
    }
    return b;
  });
  db.select.mockImplementation(() => {
    const outer = {
      connection: jest.fn(() => outer),
      timeout: jest.fn(() => outer),
      first: jest.fn(() => {
        if (answer instanceof Error) return Promise.reject(answer);
        if (answer instanceof Promise) return answer;
        return Promise.resolve(answer);
      }),
    };
    return outer;
  });
}

const CLEAN_ROW = Object.freeze({
  tech: false,
  lead: false,
  remembered: false,
  staff_replied_sms: false,
  thousand_block_peers: 0,
  repeat_silent_count: 0,
  cross_line_silent: false,
  undelivered_sms: false,
  cached_line_type: null,
  cached_line_fresh: false,
  prior_spam: false,
});

afterEach(() => {
  db.mockReset();
  db.select.mockReset();
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('Google Ask Maps allowlist and toll-free classification', () => {
  test('default Google Ask Maps 833 line is allowlisted and never flagged as toll-free', () => {
    expect(isGoogleAskMapsAllowlisted('+18334101092')).toBe(true);
    expect(isGoogleAskMapsAllowlisted('(833) 410-1092')).toBe(true);
    expect(isTollFreeCaller('+18334101092')).toBe(false);
  });

  test('GOOGLE_ASK_MAPS_ALLOWLIST_NUMBERS env overrides the allowlist cleanly', () => {
    const env = { GOOGLE_ASK_MAPS_ALLOWLIST_NUMBERS: '+18335550101, +18335550102' };
    expect(isGoogleAskMapsAllowlisted('+18335550101', env)).toBe(true);
    expect(isTollFreeCaller('+18335550101', env)).toBe(false);
    expect(isGoogleAskMapsAllowlisted('+18334101092', env)).toBe(false);
    expect(isTollFreeCaller('+18334101092', env)).toBe(true);
  });

  test('all NANP toll-free NPAs match; local and non-NANP numbers do not', () => {
    for (const npa of ['800', '833', '844', '855', '866', '877', '888']) {
      expect(isTollFreeCaller(`+1${npa}5550199`)).toBe(true);
    }
    expect(isTollFreeCaller('+19415550199')).toBe(false);
    expect(isTollFreeCaller('+448005550199')).toBe(false);
  });
});

describe('liveNonFixedVoipCheck (800ms hard fail-open + late cache write)', () => {
  test('flags only nonFixedVoip and caches every resolved line type', async () => {
    const cacheSpy = jest.spyOn(lineTypeValidator, 'cacheLineType').mockResolvedValue();
    jest.spyOn(lineTypeValidator, 'lookupLineType').mockResolvedValueOnce('nonFixedVoip');
    await expect(liveNonFixedVoipCheck('+19415550101')).resolves.toBe(true);
    expect(cacheSpy).toHaveBeenCalledWith('+19415550101', 'nonFixedVoip');

    for (const safeType of ['mobile', 'landline', 'fixedVoip', 'tollFree']) {
      cacheSpy.mockClear();
      jest.spyOn(lineTypeValidator, 'lookupLineType').mockResolvedValueOnce(safeType);
      await expect(liveNonFixedVoipCheck('+19415550102')).resolves.toBe(false);
      expect(cacheSpy).toHaveBeenCalledWith('+19415550102', safeType);
    }
  });

  test('fails open past the timeout and still populates the 180-day cache when late lookup finishes', async () => {
    let resolveLate;
    jest.spyOn(lineTypeValidator, 'lookupLineType').mockImplementation(
      () => new Promise((resolve) => { resolveLate = resolve; }),
    );
    const cacheSpy = jest.spyOn(lineTypeValidator, 'cacheLineType').mockResolvedValue();

    await expect(liveNonFixedVoipCheck('+19415550103', { timeoutMs: 25 })).resolves.toBe(false);
    expect(cacheSpy).not.toHaveBeenCalled();

    // Late provider reply resolves after the caller already connected — must still cache.
    resolveLate('nonFixedVoip');
    await new Promise((r) => setTimeout(r, 15));
    expect(cacheSpy).toHaveBeenCalledWith('+19415550103', 'nonFixedVoip');
  });

  test('overlapping calls share one in-flight lookup held through cache upsert and fail open without double-billing', async () => {
    let resolveLookup;
    let resolveCache;
    const lookupSpy = jest.spyOn(lineTypeValidator, 'lookupLineType').mockImplementation(
      () => new Promise((resolve) => { resolveLookup = resolve; }),
    );
    jest.spyOn(lineTypeValidator, 'cacheLineType').mockImplementation(
      () => new Promise((resolve) => { resolveCache = resolve; }),
    );

    const first = liveNonFixedVoipCheck('+19415550105', { timeoutMs: 200 });
    const second = liveNonFixedVoipCheck('+19415550105', { timeoutMs: 200 });
    await expect(second).resolves.toBe(false);
    expect(lookupSpy).toHaveBeenCalledTimes(1);

    resolveLookup('nonFixedVoip');
    await expect(first).resolves.toBe(true);

    // While cacheLineType is still pending, a third call still fails open without billing Twilio again.
    await expect(liveNonFixedVoipCheck('+19415550105', { timeoutMs: 200 })).resolves.toBe(false);
    expect(lookupSpy).toHaveBeenCalledTimes(1);

    // Once cacheLineType settles, the in-flight claim is released cleanly.
    resolveCache();
    await new Promise((r) => setTimeout(r, 10));
    lookupSpy.mockResolvedValueOnce('mobile');
    await expect(liveNonFixedVoipCheck('+19415550105', { timeoutMs: 200 })).resolves.toBe(false);
    expect(lookupSpy).toHaveBeenCalledTimes(2);
  });

  test('lookup exception fails open and logs no phone number', async () => {
    jest.spyOn(lineTypeValidator, 'lookupLineType')
      .mockRejectedValue(Object.assign(new Error('Twilio failed for +19415550104'), { code: 'ETIMEDOUT' }));
    await expect(liveNonFixedVoipCheck('+19415550104')).resolves.toBe(false);
    const logs = logger.warn.mock.calls.map((c) => c[0]).join(' ');
    expect(logs).toContain('ETIMEDOUT');
    expect(logs).not.toContain('5550104');
  });
});

describe('evaluateSmartScreen safety and cost guards', () => {
  test('Google Ask Maps 833 and Waves internal lines bypass with zero DB reads and zero Lookup spend', async () => {
    fakeDbRow({ ...CLEAN_ROW, repeat_silent_count: 3 });
    const lookupSpy = jest.spyOn(lineTypeValidator, 'lookupLineType');
    await expect(evaluateSmartScreen({ from: '+18334101092', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: true, hit: false, reason: null });
    expect(db.client.pool.acquire).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(lookupSpy).not.toHaveBeenCalled();

    jest.spyOn(TWILIO_NUMBERS, 'isInternalNumber').mockReturnValue(true);
    await expect(evaluateSmartScreen({ from: '+19412975749', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: true, hit: false, reason: null });
    expect(db.client.pool.acquire).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  test('short/anonymous caller skips DB and Lookup without claiming trusted bypass', async () => {
    const lookupSpy = jest.spyOn(lineTypeValidator, 'lookupLineType');
    await expect(evaluateSmartScreen({ from: 'Anonymous', attestationB: true, voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });
    expect(db.select).not.toHaveBeenCalled();
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  test('DB/cache error fails open (bypassed: true), logs no phone number, and NEVER runs paid Lookup', async () => {
    fakeDbRow(Object.assign(new Error('PG broken on +19415550177'), { code: '57014' }));
    const lookupSpy = jest.spyOn(lineTypeValidator, 'lookupLineType');
    await expect(evaluateSmartScreen({ from: '+19415550177', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: true, hit: false, reason: null });
    expect(lookupSpy).not.toHaveBeenCalled();
    const logs = logger.warn.mock.calls.map((c) => c[0]).join(' ');
    expect(logs).toContain('57014');
    expect(logs).not.toContain('5550177');
  });

  test('fresh cached mobile/landline/fixedVoip skips paid Lookup; stale or missing cache runs Lookup when enabled', async () => {
    const lookupSpy = jest.spyOn(lineTypeValidator, 'lookupLineType').mockResolvedValue('nonFixedVoip');
    jest.spyOn(lineTypeValidator, 'cacheLineType').mockResolvedValue();

    // Fresh mobile cache hit -> $0, no Lookup, pass through.
    fakeDbRow({ ...CLEAN_ROW, cached_line_type: 'mobile', cached_line_fresh: true });
    await expect(evaluateSmartScreen({ from: '+19415550111', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });
    expect(lookupSpy).not.toHaveBeenCalled();

    // Fresh cached nonFixedVoip -> $0 cached_voip hit, no Lookup.
    fakeDbRow({ ...CLEAN_ROW, cached_line_type: 'nonFixedVoip', cached_line_fresh: true });
    await expect(evaluateSmartScreen({ from: '+19415550112', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'cached_voip' });
    expect(lookupSpy).not.toHaveBeenCalled();

    // Stale (>180d) cache entry -> refreshes via live Lookup when voipLookupOn is true.
    fakeDbRow({ ...CLEAN_ROW, cached_line_type: 'mobile', cached_line_fresh: false });
    await expect(evaluateSmartScreen({ from: '+19415550113', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'live_voip' });
    expect(lookupSpy).toHaveBeenCalledWith('+19415550113');

    // International 10-digit E.164 (e.g. +65 Singapore) preserves its explicit country code without prepending +1.
    lookupSpy.mockClear();
    fakeDbRow({ ...CLEAN_ROW });
    await expect(evaluateSmartScreen({ from: '+6512345678', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'live_voip' });
    expect(lookupSpy).toHaveBeenCalledWith('+6512345678');

    // voipLookupOn false -> never calls Lookup on cache miss.
    lookupSpy.mockClear();
    fakeDbRow({ ...CLEAN_ROW });
    await expect(evaluateSmartScreen({ from: '+19415550114', voipLookupOn: false }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  test('a $0 risk signal short-circuits before paid Lookup and follows priority order', async () => {
    const lookupSpy = jest.spyOn(lineTypeValidator, 'lookupLineType');
    fakeDbRow({ ...CLEAN_ROW, thousand_block_peers: 2, repeat_silent_count: 3, cross_line_silent: true });
    await expect(evaluateSmartScreen({ from: '+18005550199', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'thousand_block' });

    fakeDbRow({ ...CLEAN_ROW, repeat_silent_count: 2, cross_line_silent: true });
    await expect(evaluateSmartScreen({ from: '+19415550101', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'repeat_silent' });

    fakeDbRow({ ...CLEAN_ROW, cross_line_silent: true, undelivered_sms: true });
    await expect(evaluateSmartScreen({ from: '+19415550101', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'cross_line_silent' });

    fakeDbRow({ ...CLEAN_ROW, undelivered_sms: true });
    await expect(evaluateSmartScreen({ from: '+18885550101', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'undelivered_sms' });

    fakeDbRow({ ...CLEAN_ROW, cached_line_type: 'nonFixedVoip', cached_line_fresh: true });
    await expect(evaluateSmartScreen({ from: '+18885550101', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'toll_free' });

    fakeDbRow({ ...CLEAN_ROW, cached_line_type: 'nonFixedVoip', cached_line_fresh: true });
    await expect(evaluateSmartScreen({ from: '+19415550101', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'cached_voip' });
    expect(lookupSpy).not.toHaveBeenCalled();

    // Prior confirmed spam/vendor history fires as a $0 signal and never triggers paid Lookup v2.
    fakeDbRow({ ...CLEAN_ROW, prior_spam: true });
    await expect(evaluateSmartScreen({ from: '+12125550170', voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'prior_spam' });
    expect(lookupSpy).not.toHaveBeenCalled();

    // STIR-B and bypassOnly redeliveries still propagate prior_spam so Voice Key stays off ($0 DTMF).
    fakeDbRow({ ...CLEAN_ROW, prior_spam: true });
    await expect(evaluateSmartScreen({ from: '+12125550170', attestationB: true, voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: 'prior_spam' });
    fakeDbRow({ ...CLEAN_ROW, prior_spam: true });
    await expect(evaluateSmartScreen({ from: '+12125550170', bypassOnly: true, voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: 'prior_spam' });
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  test('any bypass flag (tech/lead/remembered/staff_replied_sms) overrides every risk signal and skips paid Lookup', async () => {
    const lookupSpy = jest.spyOn(lineTypeValidator, 'lookupLineType');
    for (const flag of ['tech', 'lead', 'remembered', 'staff_replied_sms']) {
      fakeDbRow({ ...CLEAN_ROW, [flag]: true, thousand_block_peers: 5, repeat_silent_count: 5 });
      await expect(evaluateSmartScreen({ from: '+18005550199', voipLookupOn: true, voipCVoicemailOn: true, stirVerstat: 'TN-Validation-Passed-C' }))
        .resolves.toEqual({ bypassed: true, hit: false, reason: null });
    }
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  test('voipCVoicemailOn routes out-of-area +1 NANP nonFixedVoip + STIR-C to voicemail with zero extra Lookups', async () => {
    const lookupSpy = jest.spyOn(lineTypeValidator, 'lookupLineType').mockResolvedValue('nonFixedVoip');
    jest.spyOn(lineTypeValidator, 'cacheLineType').mockResolvedValue();

    // Cached nonFixedVoip + STIR-C + out-of-area -> voicemail, 0 Lookup calls.
    fakeDbRow({ ...CLEAN_ROW, cached_line_type: 'nonFixedVoip', cached_line_fresh: true });
    await expect(evaluateSmartScreen({
      from: '+13025550181', stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: true,
    })).resolves.toEqual({ bypassed: false, hit: true, reason: 'voip_stir_c', routeVoicemail: true });
    expect(lookupSpy).not.toHaveBeenCalled();

    // Live Lookup nonFixedVoip + STIR-C + out-of-area -> voicemail, exactly 1 Lookup call (same as gate-off).
    fakeDbRow({ ...CLEAN_ROW });
    await expect(evaluateSmartScreen({
      from: '+18105550110', stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: true,
    })).resolves.toEqual({ bypassed: false, hit: true, reason: 'voip_stir_c', routeVoicemail: true });
    expect(lookupSpy).toHaveBeenCalledTimes(1);

    // Gate OFF -> identical press-1 cached_voip behavior (never routeVoicemail).
    lookupSpy.mockClear();
    fakeDbRow({ ...CLEAN_ROW, cached_line_type: 'nonFixedVoip', cached_line_fresh: true });
    await expect(evaluateSmartScreen({
      from: '+13025550181', stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: false,
    })).resolves.toEqual({ bypassed: false, hit: true, reason: 'cached_voip' });
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  test('voipCVoicemailOn exempts regional SWFL area codes, STIR-A, missing STIR, non-NANP, and non-VoIP lines', async () => {
    const lookupSpy = jest.spyOn(lineTypeValidator, 'lookupLineType').mockResolvedValue('mobile');
    jest.spyOn(lineTypeValidator, 'cacheLineType').mockResolvedValue();

    // Every regional SWFL area code stays press-1 (cached_voip), never direct voicemail.
    for (const npa of REGIONAL_FL_AREA_CODES) {
      expect(isOutOfAreaNanpKey(`1${npa}5550199`)).toBe(false);
      fakeDbRow({ ...CLEAN_ROW, cached_line_type: 'nonFixedVoip', cached_line_fresh: true });
      await expect(evaluateSmartScreen({
        from: `+1${npa}5550199`, stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: true,
      })).resolves.toEqual({ bypassed: false, hit: true, reason: 'cached_voip' });
    }

    // STIR-A or missing STIR -> stays press-1, never direct voicemail.
    for (const stir of ['TN-Validation-Passed-A', null, '']) {
      expect(isStirAttestationC(stir)).toBe(false);
      fakeDbRow({ ...CLEAN_ROW, cached_line_type: 'nonFixedVoip', cached_line_fresh: true });
      await expect(evaluateSmartScreen({
        from: '+13025550181', stirVerstat: stir, voipLookupOn: true, voipCVoicemailOn: true,
      })).resolves.toEqual({ bypassed: false, hit: true, reason: 'cached_voip' });
    }

    // Non-NANP international (+44 drama-reserved range) -> stays press-1, never direct voicemail.
    expect(isOutOfAreaNanpKey('442079460123')).toBe(false);
    fakeDbRow({ ...CLEAN_ROW, cached_line_type: 'nonFixedVoip', cached_line_fresh: true });
    await expect(evaluateSmartScreen({
      from: '+442079460123', stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: true,
    })).resolves.toEqual({ bypassed: false, hit: true, reason: 'cached_voip' });

    // Mobile / landline / fixedVoip / NULL on STIR-C out-of-area -> never triggers voicemail or press-1.
    for (const safeType of ['mobile', 'landline', 'fixedVoip']) {
      fakeDbRow({ ...CLEAN_ROW, cached_line_type: safeType, cached_line_fresh: true });
      await expect(evaluateSmartScreen({
        from: '+13025550181', stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: true,
      })).resolves.toEqual({ bypassed: false, hit: false, reason: null });
    }
    fakeDbRow({ ...CLEAN_ROW });
    lookupSpy.mockResolvedValueOnce(null);
    await expect(evaluateSmartScreen({
      from: '+16475550162', stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: true,
    })).resolves.toEqual({ bypassed: false, hit: false, reason: null });
  });
});
