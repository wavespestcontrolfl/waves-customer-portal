// Real PostgreSQL integration tests for Smart Risk Shield (server/services/call-smart-screen.js).
// Runs in CI server-db whenever DATABASE_URL is set.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');

let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.select = (...args) => mockConn.select(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  Object.defineProperty(proxy, 'client', { get: () => mockConn.client });
  Object.defineProperty(proxy, 'fn', { get: () => mockConn.fn });
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const lineTypeValidator = require('../services/messaging/validators/line-type');
const { evaluateSmartScreen, storedSmartDecision } = require('../services/call-smart-screen');

jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('Smart Risk Shield on PostgreSQL', () => {
  let database;
  const schema = `smart_screen_${randomUUID().replaceAll('-', '')}`;
  const tables = [
    'call_log',
    'sms_log',
    'leads',
    'technicians',
    'customers',
    'phone_line_types',
    'messaging_suppression',
  ];
  const LINE_A = '+19412975749';
  const LINE_B = '+19413840224';

  beforeAll(async () => {
    database = knex({
      client: 'pg',
      connection: process.env.DATABASE_URL,
      searchPath: [schema],
      pool: { min: 0, max: 3 },
    });
    await database.raw('CREATE SCHEMA ??', [schema]);
    for (const table of tables) {
      if (['call_log', 'phone_line_types', 'messaging_suppression'].includes(table)) {
        await database.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING DEFAULTS INCLUDING INDEXES)', [schema, table, table]);
      } else {
        await database.raw('CREATE TABLE ??.?? AS SELECT * FROM public.?? WITH NO DATA', [schema, table, table]);
      }
    }
    mockConn = database;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const table of tables) {
      await database.raw('TRUNCATE TABLE ??.?? CASCADE', [schema, table]);
    }
  });

  afterAll(async () => {
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  function daysAgo(days) {
    return new Date(Date.now() - days * 86400 * 1000);
  }

  async function insertCall(overrides = {}) {
    await database('call_log').insert({
      id: randomUUID(),
      twilio_call_sid: `CA${randomUUID().replaceAll('-', '')}`,
      direction: 'inbound',
      from_phone: '+19415550101',
      to_phone: LINE_A,
      customer_id: null,
      status: 'completed',
      answered_by: 'voicemail',
      recording_duration_seconds: 0,
      transcription: null,
      metadata: {},
      created_at: daysAgo(2),
      ...overrides,
    });
  }

  async function insertSms(overrides = {}) {
    await database('sms_log').insert({
      id: randomUUID(),
      direction: 'outbound',
      from_phone: LINE_A,
      to_phone: '+19415550101',
      message_body: 'Synthetic SMS body',
      status: 'delivered',
      message_type: 'manual',
      admin_user_id: null,
      metadata: {},
      created_at: daysAgo(5),
      ...overrides,
    });
  }

  test('clean unknown caller passes through with no bypass and no signal when Lookup is off', async () => {
    await expect(evaluateSmartScreen({ from: '+19415550191', to: LINE_A, voipLookupOn: false }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });
  });

  test('staff-replied inbound SMS thread bypasses only on same Waves line, after inbound, with sent/delivered status', async () => {
    const caller = '+19415550120';
    // Seed a repeat silent history so we can tell bypass vs screen immediately.
    await insertCall({ from_phone: caller, created_at: daysAgo(1) });
    await insertCall({ from_phone: caller, created_at: daysAgo(3) });
    await insertSms({ direction: 'inbound', from_phone: caller, to_phone: LINE_A, message_type: 'inbound', status: 'received', created_at: daysAgo(4) });

    // Automated auto_reply, admin-attributed review_request, unattributed manual default,
    // queued/null/canceled replies, older replies before inbound, and other-line replies do NOT bypass.
    await insertSms({ direction: 'outbound', from_phone: LINE_A, to_phone: caller, message_type: 'auto_reply', admin_user_id: null, status: 'delivered', created_at: daysAgo(3) });
    await insertSms({ direction: 'outbound', from_phone: LINE_A, to_phone: caller, message_type: 'review_request', admin_user_id: randomUUID(), status: 'delivered', created_at: daysAgo(3) });
    await insertSms({ direction: 'outbound', from_phone: LINE_A, to_phone: caller, message_type: 'manual', admin_user_id: null, status: 'delivered', created_at: daysAgo(3) });
    await insertSms({ direction: 'outbound', from_phone: LINE_A, to_phone: caller, message_type: 'manual', admin_user_id: randomUUID(), status: 'canceled', created_at: daysAgo(3) });
    await insertSms({ direction: 'outbound', from_phone: LINE_A, to_phone: caller, message_type: 'manual', admin_user_id: randomUUID(), status: 'queued', created_at: daysAgo(3) });
    await insertSms({ direction: 'outbound', from_phone: LINE_A, to_phone: caller, message_type: 'manual', admin_user_id: randomUUID(), status: null, created_at: daysAgo(3) });
    await insertSms({ direction: 'outbound', from_phone: LINE_A, to_phone: caller, message_type: 'manual', admin_user_id: randomUUID(), status: 'delivered', created_at: daysAgo(10) });
    await insertSms({ direction: 'outbound', from_phone: LINE_B, to_phone: caller, message_type: 'manual', admin_user_id: randomUUID(), status: 'delivered', created_at: daysAgo(3) });
    await expect(evaluateSmartScreen({ from: caller, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'repeat_silent' });

    // Real sent manual staff reply on the SAME Waves line AFTER the inbound text DOES bypass.
    await insertSms({ direction: 'outbound', from_phone: LINE_A, to_phone: caller, message_type: 'manual', admin_user_id: randomUUID(), status: 'sent', created_at: daysAgo(2) });
    await expect(evaluateSmartScreen({ from: caller, to: LINE_A }))
      .resolves.toEqual({ bypassed: true, hit: false, reason: null });
  });

  test('active 7-digit thousand-block requires >=2 OTHER non-lead silent numbers in 30 days', async () => {
    const caller = '+19415550199';
    // 1 peer silent caller is NOT enough.
    await insertCall({ from_phone: '+19415550101', created_at: daysAgo(3) });
    await expect(evaluateSmartScreen({ from: caller, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });

    // A second peer that belongs to a live lead or live customer slot (even if call_log.customer_id is NULL) does NOT poison the block.
    await database('leads').insert({ id: randomUUID(), first_name: 'Pat', phone: '+19415550102', status: 'new' });
    await insertCall({ from_phone: '+19415550102', created_at: daysAgo(2) });
    await database('customers').insert({ id: randomUUID(), first_name: 'Casey', last_name: 'Test', service_contact_phone: '+19415550107' });
    await insertCall({ from_phone: '+19415550107', customer_id: null, created_at: daysAgo(2) });
    await expect(evaluateSmartScreen({ from: caller, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });

    // A second peer whose call is still ringing, failed/busy routing error, passed press-1, or had a Sandy relay session does NOT count.
    await insertCall({ from_phone: '+19415550103', status: 'ringing', created_at: daysAgo(1) });
    await insertCall({ from_phone: '+19415550108', status: 'failed', created_at: daysAgo(1) });
    await insertCall({ from_phone: '+19415550109', status: 'busy', metadata: { ended_at: daysAgo(1).toISOString() }, created_at: daysAgo(1) });
    await insertCall({ from_phone: '+19415550104', metadata: { preconnect_screen: 'passed' }, created_at: daysAgo(1) });
    await insertCall({ from_phone: '+19415550106', metadata: { relay_handoff: { intent: 'quote' } }, created_at: daysAgo(1) });
    await expect(evaluateSmartScreen({ from: caller, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });

    // A peer answered by a human or a long unrecorded call (>45s without voicemail/screen fail) does NOT count as silent.
    await insertCall({ from_phone: '+19415550110', answered_by: 'human', recording_duration_seconds: null, duration_seconds: 20, created_at: daysAgo(1) });
    await insertCall({ from_phone: '+19415550111', answered_by: null, recording_duration_seconds: null, duration_seconds: 120, created_at: daysAgo(1) });

    // A second genuine unknown terminal silent peer in the same 7-digit prefix triggers thousand_block.
    await insertCall({ from_phone: '+19415550105', created_at: daysAgo(4) });
    await expect(evaluateSmartScreen({ from: caller, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'thousand_block' });

    // A caller in a different 7-digit block (555-1xxx vs 555-0xxx) is unaffected.
    await expect(evaluateSmartScreen({ from: '+19415551199', to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });
  });

  test('repeat silent caller (>=2 in 60d) and cross-line silent caller (>=1 on another line in 60d)', async () => {
    const caller = '+19415550250';
    // 1 silent hang-up on the SAME line -> neither repeat nor cross-line.
    await insertCall({ from_phone: caller, to_phone: LINE_A, created_at: daysAgo(10) });
    await expect(evaluateSmartScreen({ from: caller, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });

    // Calling a DIFFERENT Waves line triggers cross_line_silent.
    await expect(evaluateSmartScreen({ from: caller, to: LINE_B }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'cross_line_silent' });

    // A 2nd silent hang-up on LINE_A triggers repeat_silent on LINE_A.
    await insertCall({ from_phone: caller, to_phone: LINE_A, created_at: daysAgo(4) });
    await expect(evaluateSmartScreen({ from: caller, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'repeat_silent' });
  });

  test('undelivered non-landline outbound SMS triggers, excluding 30006/30007/21610, landline/fixedVoip cache, and non_mobile suppression', async () => {
    const landline = '+19415550301';
    await insertSms({ to_phone: landline, status: 'undelivered', metadata: { twilio_error_code: '30006' } });
    await expect(evaluateSmartScreen({ from: landline, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });

    const filtered = '+19415550302';
    await insertSms({ to_phone: filtered, status: 'undelivered', metadata: { twilio_error_code: '30007' } });
    await expect(evaluateSmartScreen({ from: filtered, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });

    const optedOut = '+19415550303';
    await insertSms({ to_phone: optedOut, status: 'failed', metadata: { twilio_error_code: '21610' } });
    await expect(evaluateSmartScreen({ from: optedOut, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });

    const cachedFixedVoip = '+19415550304';
    await database('phone_line_types').insert({ phone: cachedFixedVoip, line_type: 'fixedVoip', checked_at: daysAgo(5) });
    await insertSms({ to_phone: cachedFixedVoip, status: 'undelivered', metadata: { twilio_error_code: '30005' } });
    await expect(evaluateSmartScreen({ from: cachedFixedVoip, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });

    const suppressedNonMobile = '+19415550305';
    await database('messaging_suppression').insert({ phone: suppressedNonMobile, reason: 'non_mobile', active: true });
    await insertSms({ to_phone: suppressedNonMobile, status: 'undelivered', metadata: { twilio_error_code: '30005' } });
    await expect(evaluateSmartScreen({ from: suppressedNonMobile, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });

    const suspect = '+19415550306';
    await insertSms({ to_phone: suspect, status: 'undelivered', metadata: { twilio_error_code: '30005' } });
    await expect(evaluateSmartScreen({ from: suspect, to: LINE_A }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'undelivered_sms' });
  });

  test('180-day phone_line_types cache hit vs expiry and live Lookup v2 caching on Postgres', async () => {
    const freshVoip = '+19415550401';
    await database('phone_line_types').insert({ phone: freshVoip, line_type: 'nonFixedVoip', checked_at: daysAgo(30) });
    const lookupSpy = jest.spyOn(lineTypeValidator, 'lookupLineType').mockResolvedValue('nonFixedVoip');
    await expect(evaluateSmartScreen({ from: freshVoip, to: LINE_A, voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'cached_voip' });
    expect(lookupSpy).not.toHaveBeenCalled();

    // Expired (>180d) cache row does NOT trigger cached_voip when live Lookup is off.
    const staleVoip = '+19415550402';
    await database('phone_line_types').insert({ phone: staleVoip, line_type: 'nonFixedVoip', checked_at: daysAgo(200) });
    await expect(evaluateSmartScreen({ from: staleVoip, to: LINE_A, voipLookupOn: false }))
      .resolves.toEqual({ bypassed: false, hit: false, reason: null });

    // With live Lookup ON, cache miss queries Twilio, caches to phone_line_types, and second call uses cache ($0).
    const freshLookupNum = '+19415550403';
    await expect(evaluateSmartScreen({ from: freshLookupNum, to: LINE_A, voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'live_voip' });
    expect(lookupSpy).toHaveBeenCalledTimes(1);
    // The screen does not wait for this write, so wait for the row itself.
    let cachedRow;
    for (let i = 0; i < 200 && !cachedRow; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      cachedRow = await database('phone_line_types').where({ phone: freshLookupNum }).first();
    }
    expect(cachedRow?.line_type).toBe('nonFixedVoip');

    lookupSpy.mockClear();
    await expect(evaluateSmartScreen({ from: freshLookupNum, to: LINE_A, voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'cached_voip' });
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  test('storedSmartDecision replays persisted smart challenge or voicemail route and returns false when absent', async () => {
    await insertCall({
      twilio_call_sid: 'CA_SMART_STORED',
      metadata: { preconnect_screen: 'gated', preconnect_screen_smart: 'gated', preconnect_screen_reason: 'live_voip' },
    });
    await insertCall({
      twilio_call_sid: 'CA_SMART_VOICEMAIL',
      metadata: { spam_route: 'silent_voicemail', preconnect_screen_smart: 'voicemail', preconnect_screen_reason: 'voip_stir_c' },
    });
    await expect(storedSmartDecision('CA_SMART_STORED')).resolves.toEqual({ gated: true, routeVoicemail: false, reason: 'live_voip' });
    await expect(storedSmartDecision('CA_SMART_VOICEMAIL')).resolves.toEqual({ gated: false, routeVoicemail: true, reason: 'voip_stir_c' });
    await expect(storedSmartDecision('CA_SMART_ABSENT')).resolves.toEqual({ gated: false, routeVoicemail: false, reason: null });
  });

  test('number-level confirmed-spam veto revokes remembered bypass without extra paid Lookups, while a real silent_voicemail message still earns trust', async () => {
    // Scenario 1: caller left a >10s voicemail on call 1 (not spam), then talked 60s on call 2
    // and was classified vendor_logged / spam -> MUST NOT bypass screening and MUST NOT trigger a paid Lookup.
    const spamRepeat = '+12125550170';
    const lookupSpy = jest.spyOn(lineTypeValidator, 'lookupLineType').mockResolvedValue('mobile');
    await insertCall({
      twilio_call_sid: 'CA_SPAM_REPEAT_VM',
      from_phone: spamRepeat,
      answered_by: 'voicemail',
      disposition: 'voicemail_processed',
      processing_status: 'voicemail',
      recording_duration_seconds: 45,
      recording_sid: 'RE_SPAM_REPEAT_VM',
      transcription_status: 'completed',
      transcription: 'Hello, calling about an online directory listing offer.',
      metadata: {},
    });
    await insertCall({
      twilio_call_sid: 'CA_SPAM_REPEAT_FLAG',
      from_phone: spamRepeat,
      answered_by: 'human',
      disposition: 'vendor_logged',
      processing_status: 'spam',
      metadata: {
        forward_acceptance: { accepted_at: daysAgo(1).toISOString() },
        ended_at: new Date(daysAgo(1).getTime() + 60_000).toISOString(),
      },
    });
    // Without a phone_line_types cache row, prior_spam fires ($0) and skips live Lookup v2.
    await expect(evaluateSmartScreen({ from: spamRepeat, to: LINE_A, voipLookupOn: true }))
      .resolves.toEqual({ bypassed: false, hit: true, reason: 'prior_spam' });
    expect(lookupSpy).not.toHaveBeenCalled();

    // With cached nonFixedVoip + STIR-C + out-of-area, routes straight to voicemail ($0).
    await database('phone_line_types').insert({ phone: spamRepeat, line_type: 'nonFixedVoip', checked_at: daysAgo(2) });
    await expect(evaluateSmartScreen({
      from: spamRepeat, to: LINE_A, stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: true,
    })).resolves.toEqual({ bypassed: false, hit: true, reason: 'voip_stir_c', routeVoicemail: true });
    expect(lookupSpy).not.toHaveBeenCalled();

    // Scenario 2: a real caller routed via spam_route='silent_voicemail' (voip_stir_c)
    // who leaves a genuine 20s spoken voicemail (NOT classified spam/vendor) STILL earns the remembered bypass.
    const realHomeowner = '+13025550191';
    await database('phone_line_types').insert({ phone: realHomeowner, line_type: 'nonFixedVoip', checked_at: daysAgo(1) });
    await insertCall({
      twilio_call_sid: 'CA_REAL_VOIP_C_VM',
      from_phone: realHomeowner,
      answered_by: 'voicemail',
      disposition: 'voicemail_processed',
      processing_status: 'processed',
      recording_duration_seconds: 22,
      recording_sid: 'RE_REAL_VOIP_C',
      transcription_status: 'completed',
      transcription: 'Hi, I need a pest control quote for my home.',
      metadata: { spam_route: 'silent_voicemail', preconnect_screen_smart: 'voicemail', preconnect_screen_reason: 'voip_stir_c' },
    });
    await expect(evaluateSmartScreen({
      from: realHomeowner, to: LINE_A, stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: true,
    })).resolves.toEqual({ bypassed: true, hit: false, reason: null });
    // Scenario 3: legitimate partner or job applicant with disposition='vendor_logged'
    // and processing_status='processed' (NOT spam) KEEPS remembered bypass.
    const legitApplicant = '+19415550192';
    await insertCall({
      twilio_call_sid: 'CA_LEGIT_APPLICANT',
      from_phone: legitApplicant,
      answered_by: 'human',
      disposition: 'vendor_logged',
      processing_status: 'processed',
      metadata: {
        forward_acceptance: { accepted_at: daysAgo(2).toISOString() },
        ended_at: new Date(daysAgo(2).getTime() + 90_000).toISOString(),
      },
    });
    await expect(evaluateSmartScreen({
      from: legitApplicant, to: LINE_A, stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: true,
    })).resolves.toEqual({ bypassed: true, hit: false, reason: null });

    // Scenario 4: innocent spoof-callback victim (processing_status='spam' with
    // metadata.spoof_callback_voicemail=true) KEEPS remembered bypass after a real conversation.
    const spoofVictim = '+19415550193';
    await insertCall({
      twilio_call_sid: 'CA_SPOOF_VICTIM_VM',
      from_phone: spoofVictim,
      answered_by: 'voicemail',
      processing_status: 'spam',
      metadata: { spoof_callback_voicemail: true },
    });
    await insertCall({
      twilio_call_sid: 'CA_SPOOF_VICTIM_TALK',
      from_phone: spoofVictim,
      answered_by: 'human',
      processing_status: 'processed',
      metadata: {
        forward_acceptance: { accepted_at: daysAgo(1).toISOString() },
        ended_at: new Date(daysAgo(1).getTime() + 60_000).toISOString(),
      },
    });
    await expect(evaluateSmartScreen({
      from: spoofVictim, to: LINE_A, stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: true,
    })).resolves.toEqual({ bypassed: true, hit: false, reason: null });

    // Scenario 5: wrong-number caller (processing_status='spam' with disposition='wrong_number_closed')
    // KEEPS remembered bypass after a later legitimate conversation.
    const wrongNumberCaller = '+19415550194';
    await insertCall({
      twilio_call_sid: 'CA_WRONG_NUMBER_OLD',
      from_phone: wrongNumberCaller,
      answered_by: 'human',
      disposition: 'wrong_number_closed',
      processing_status: 'spam',
      metadata: {},
    });
    await insertCall({
      twilio_call_sid: 'CA_WRONG_NUMBER_REAL_TALK',
      from_phone: wrongNumberCaller,
      answered_by: 'human',
      processing_status: 'processed',
      metadata: {
        forward_acceptance: { accepted_at: daysAgo(1).toISOString() },
        ended_at: new Date(daysAgo(1).getTime() + 60_000).toISOString(),
      },
    });
    await expect(evaluateSmartScreen({
      from: wrongNumberCaller, to: LINE_A, stirVerstat: 'TN-Validation-Passed-C', voipLookupOn: true, voipCVoicemailOn: true,
    })).resolves.toEqual({ bypassed: true, hit: false, reason: null });
    expect(lookupSpy).not.toHaveBeenCalled();
  });
});
