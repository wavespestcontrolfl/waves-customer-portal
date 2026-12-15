'use strict';

const { countSegments } = require('../services/messaging/segment-counter');
const { HUMAN_REPLY_TYPES, threadHasLiveAnswer } = require('../services/sms-suggest-mode');
const { operatorReplySql } = require('../services/staff-contact');
const { checkSendWindow } = require('../services/messaging/validators/send-window');
const { CLASSIFIER_VERSION } = require('../services/sms-solicitation-classifier');
const {
  maybeSendColdTextAutoReply,
  precheckColdTextInput,
  isEligibleColdTextLine,
  isColdReplyBlast,
  selectReplyVariant,
  ENTRY_POINT,
  CLAIM_TABLE,
  DAILY_CAP_ET,
  INFO_REPLY_BODY,
  QUOTE_REPLY_BODY,
} = require('../services/cold-text-auto-reply');

const CLEAN_VERDICT = Object.freeze({
  solicitation: false,
  confidence: 0.99,
  kind: 'legitimate',
  method: 'model',
  version: CLASSIFIER_VERSION,
  mode: 'enforce',
  enforced: false,
});

function makeMockDb({ dailyCount = 0, alreadyClaimed = false, race = {} } = {}) {
  const inserted = [];
  const deleted = [];
  const updated = [];

  function tableBuilder(table) {
    let chainDir = null;
    return {
      where: jest.fn().mockImplementation(function w(arg) {
        if (arg && typeof arg === 'object' && arg.direction) chainDir = arg.direction;
        return this;
      }),
      whereNull: jest.fn().mockReturnThis(),
      whereNot: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      whereRaw: jest.fn().mockReturnThis(),
      orWhere: jest.fn().mockReturnThis(),
      orWhereRaw: jest.fn().mockReturnThis(),
      limit: jest.fn().mockImplementation(() => Promise.resolve(table === 'customers' && race.customer ? [{ id: 'cust-1' }] : [])),
      select: jest.fn().mockReturnThis(),
      count: jest.fn().mockImplementation(() => Promise.resolve([{ n: String(dailyCount) }])),
      insert: jest.fn().mockImplementation((row) => {
        inserted.push({ table, row });
        return {
          onConflict: jest.fn().mockReturnValue({
            ignore: jest.fn().mockReturnValue({
              returning: jest.fn().mockResolvedValue(alreadyClaimed ? [] : [{ phone_digits: row.phone_digits }]),
            }),
          }),
        };
      }),
      del: jest.fn().mockImplementation(() => { deleted.push(table); return Promise.resolve(1); }),
      update: jest.fn().mockImplementation((patch) => { updated.push({ table, patch }); return Promise.resolve(1); }),
      first: jest.fn().mockImplementation(() => {
        if (table === 'leads') return Promise.resolve(race.lead ? { id: 'lead-1' } : null);
        if (table === 'voicemail_sms_claims') return Promise.resolve(race.voicemailClaim ? { phone: '+19415550199' } : null);
        if (table === 'lead_auto_reply_sends') return Promise.resolve(race.leadAutoReply ? { phone_digits: '9415550199' } : null);
        if (table === 'sms_log' && chainDir === 'outbound') return Promise.resolve(race.outboundSms ? { id: 'sms-out-1' } : null);
        if (table === 'sms_log' && chainDir === 'inbound') return Promise.resolve(race.priorInboundSms ? { id: 'sms-prev-in-1' } : null);
        if (table === 'messaging_audit_log') return Promise.resolve(race.auditSms ? { id: 'aud-1' } : null);
        return Promise.resolve(null);
      }),
    };
  }

  const conn = jest.fn((table) => tableBuilder(table));
  conn.raw = jest.fn().mockResolvedValue({ rows: [] });
  conn.transaction = jest.fn(async (fn) => fn(conn));
  conn._ops = { inserted, deleted, updated };
  return conn;
}

const BASE_INBOUND = Object.freeze({
  from: '+19415550199',
  to: '+19414910407', // GBP Sarasota (non-spoke)
  body: 'Looking for services in Sarasota. We are buying a new place and there are ants everywhere.',
  customer: null,
  complianceEligible: false,
  knownCallerRecord: null,
  knownCallerLookupFailed: false,
  staffSender: false,
  smsReaction: false,
  courtesyOnly: false,
  complianceCommand: false,
  solicitation: CLEAN_VERDICT,
  solicitationEnforced: false,
  recruitingReply: false,
  mediaCount: 0,
  inboundSmsLogId: 'sms-in-1',
  inboundAt: new Date('2026-12-15T15:00:00Z'),
});

const NO_STALE_THREAD = async () => null;
const NOT_RECRUITING = async () => false;

describe('Cold-text auto-reply copy, GSM-7 segment, and Dec 7 quote-link rules', () => {
  test('both reply copies are strictly 1-segment GSM-7, unsigned Waves, straight apostrophe, single STOP footer', () => {
    for (const body of [INFO_REPLY_BODY, QUOTE_REPLY_BODY]) {
      const seg = countSegments(body);
      expect(seg.encoding).toBe('GSM_7');
      expect(seg.segmentCount).toBe(1);
      expect(body).not.toMatch(/[\u2018\u2019\u201C\u201D]/);
      expect(body).toContain("Hi, it's Waves!");
      expect(body).not.toMatch(/Adam|Benetti|Lawn Care/i);
      expect(body.match(/Reply STOP to opt out\./g)).toHaveLength(1);
    }
    expect(INFO_REPLY_BODY).not.toContain('wavespestcontrol.com/quote');
    expect(QUOTE_REPLY_BODY).toContain('wavespestcontrol.com/quote');
  });

  test('Dec 7 rule: quote link included ONLY on affirmative quote/price ask, never negated asks or unrelated questions', () => {
    expect(selectReplyVariant('Looking for services in Sarasota, ants everywhere').variant).toBe('info_ask');
    expect(selectReplyVariant('Hi Waves, I have a question about pest control').variant).toBe('info_ask');
    expect(selectReplyVariant('I do not need a quote. Do you treat ants?').variant).toBe('info_ask');
    expect(selectReplyVariant('I don\u2019t need a quote. Do you treat ants?').variant).toBe('info_ask');
    expect(selectReplyVariant('I already have a quote from earlier, quick pest question').variant).toBe('info_ask');
    expect(selectReplyVariant("Don't need an estimate yet, just asking about mosquito spray").variant).toBe('info_ask');
    expect(selectReplyVariant('Can I get a quote for quarterly pest control?').variant).toBe('quote_link');
    expect(selectReplyVariant('How much do you charge for lawn care?').variant).toBe('quote_link');
    expect(selectReplyVariant('Need an estimate for rodent treatment').variant).toBe('quote_link');
    // Unrelated personal/pricing messages must not match at all
    expect(precheckColdTextInput({ ...BASE_INBOUND, body: 'How much longer until you arrive?' }))
      .toEqual({ ok: false, reason: 'no_service_inquiry' });
    expect(precheckColdTextInput({ ...BASE_INBOUND, body: 'I fixed the bug in the app' }))
      .toEqual({ ok: false, reason: 'no_service_inquiry' });
    expect(precheckColdTextInput({ ...BASE_INBOUND, body: 'There are bugs in the software' }))
      .toEqual({ ok: false, reason: 'no_service_inquiry' });
    expect(precheckColdTextInput({ ...BASE_INBOUND, body: 'We have ants in our kitchen' }))
      .toEqual({ ok: true, variant: 'info_ask', body: INFO_REPLY_BODY });
    expect(precheckColdTextInput({ ...BASE_INBOUND, body: 'I don\u2019t need a quote. Do you treat ants?' }))
      .toEqual({ ok: true, variant: 'info_ask', body: INFO_REPLY_BODY });
  });
});

describe('Fable Blocker 1: never hides lead from staff or marks thread answered', () => {
  test('cold_text_auto_reply is excluded from HUMAN_REPLY_TYPES and operatorReplySql, and never mutates inbound sms_log/messages/notifications', async () => {
    expect(HUMAN_REPLY_TYPES).not.toContain(ENTRY_POINT);
    expect(operatorReplySql('os')).not.toContain('cold_text_auto_reply');

    const conn = makeMockDb();
    const sendFn = jest.fn().mockResolvedValue({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM_NEED_REPLY_1' });
    const res = await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn, env: { GATE_COLD_TEXT_AUTO_REPLY: 'true' }, isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn: NO_STALE_THREAD, sendFn,
    });
    expect(res.sent).toBe(true);
    expect(sendFn).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ original_message_type: 'cold_text_auto_reply' }),
    }));
    expect(conn._ops.updated.map((u) => u.table)).toEqual([CLAIM_TABLE]);
  });
});

describe('Fable Blocker 2: fail-closed sms-solicitation-v5 screen + classifier blast reuse + 39-pattern replay', () => {
  test('fails closed on null, model_failed, empty, regex, v4, kind:unknown, consumer_blast, solicitation:true, and low confidence', () => {
    for (const badVerdict of [
      null,
      undefined,
      { solicitation: false, confidence: 0, kind: 'legitimate', method: 'model_failed', version: CLASSIFIER_VERSION },
      { solicitation: false, confidence: 1, kind: 'legitimate', method: 'empty', version: CLASSIFIER_VERSION },
      { solicitation: false, confidence: 1, kind: 'legitimate', method: 'regex', version: CLASSIFIER_VERSION },
      { solicitation: false, confidence: 0.99, kind: 'unknown', method: 'model', version: CLASSIFIER_VERSION },
      { solicitation: false, confidence: 0.99, kind: 'consumer_blast', method: 'model', version: CLASSIFIER_VERSION },
      { solicitation: false, confidence: 0.99, kind: 'legitimate', method: 'model', version: 'sms-solicitation-v4' },
      { solicitation: true, confidence: 0.99, kind: 'b2b_pitch', method: 'model', version: CLASSIFIER_VERSION },
      { solicitation: false, confidence: 0.5, kind: 'legitimate', method: 'model', version: CLASSIFIER_VERSION },
    ]) {
      expect(precheckColdTextInput({ ...BASE_INBOUND, solicitation: badVerdict }))
        .toEqual({ ok: false, reason: 'spam_unverified' });
    }
  });

  test('reuses classifier blast link/STOP=END detection, word boundaries, and toll-free exclusions', () => {
    expect(isColdReplyBlast('Pest control special: visit deals.xyz/offer STOP=END')).toBe(true);
    expect(precheckColdTextInput({ ...BASE_INBOUND, body: 'Pest control special: visit deals.xyz/offer STOP=END' }))
      .toEqual({ ok: false, reason: 'consumer_blast' });
    expect(precheckColdTextInput({ ...BASE_INBOUND, body: 'Want to meet on Main Street? Got a ticket!' }))
      .toEqual({ ok: false, reason: 'no_service_inquiry' });
    for (const tf of ['+18005551234', '+18335551234', '+18445551234', '+18555551234', '+18665551234', '+18775551234', '+18885551234']) {
      expect(precheckColdTextInput({ ...BASE_INBOUND, from: tf })).toEqual({ ok: false, reason: 'ineligible_sender' });
    }
  });

  test('line eligibility enforces 16-spoke hold, excludes AI/tech lines, allows verified non-spoke A2P lines', () => {
    for (const okLine of ['+19413187612', '+19412972817', '+19412972606', '+19412973337', '+19412975749', '+19412542617', '+19412402066', '+19413521572', '+19414910407', '+19412691697', '+19418775491', '+19412412459']) {
      expect(isEligibleColdTextLine(okLine)).toBe(true);
    }
    for (const badLine of ['+19412998937', '+19412943355', '+19412838194', '+19413041850', '+19412413824', '+18559260203', '+19413529161', '+19419999999']) {
      expect(isEligibleColdTextLine(badLine)).toBe(false);
    }
  });

  test('replays all 39 synthetic 30-day cold-text patterns: exact 3 residential inquiries send, 36 skipped', () => {
    const patterns = [
      ...Array.from({ length: 26 }, (_, i) => ({
        id: `spoke-blast-${i + 1}`,
        expectSend: false,
        input: {
          ...BASE_INBOUND,
          from: `+1941555${String(2000 + i)}`,
          to: '+19412998937',
          body: i % 2 === 0
            ? 'Doctors warn avoid this drink after 60. Watch: example-health.com/vid STOP=END'
            : 'Cardiologists say drink baking soda water in the morning. Watch: example-soda.com/x',
          solicitation: i % 3 === 0
            ? { solicitation: false, confidence: 0, kind: 'legitimate', method: 'model_failed', version: CLASSIFIER_VERSION }
            : CLEAN_VERDICT,
        },
      })),
      { id: 'spoke-roach-hold', expectSend: false, input: { ...BASE_INBOUND, from: '+19415553001', to: '+19412943355', body: 'Good evening do you treat roaches in the kitchen?' } },
      { id: 'spoke-wrong-num', expectSend: false, input: { ...BASE_INBOUND, from: '+19415553002', to: '+19413187765', body: "I'm on my way." } },
      { id: 'spoke-lawn-hold', expectSend: false, input: { ...BASE_INBOUND, from: '+19415553003', to: '+19413041850', body: 'Need a lawn care quote please' } },
      { id: 'vendor-lba', expectSend: false, input: { ...BASE_INBOUND, from: '+19415554001', to: '+19413521572', body: 'Hey, this is Alex with Local Business America. Reply STOP to unsubscribe.', solicitation: { solicitation: true, confidence: 0.99, kind: 'b2b_pitch', method: 'model', version: CLASSIFIER_VERSION }, solicitationEnforced: true } },
      { id: 'vendor-leads', expectSend: false, input: { ...BASE_INBOUND, from: '+19415554002', to: '+19413187612', body: 'Vetted pre-qualified fencing leads at $75 each, no startup fee.', solicitation: { solicitation: true, confidence: 0.99, kind: 'b2b_pitch', method: 'model', version: CLASSIFIER_VERSION }, solicitationEnforced: true } },
      { id: 'vendor-payroll', expectSend: false, input: { ...BASE_INBOUND, from: '+19415554003', to: '+19413840224', body: 'Do you need a Payroll Software for tax filing and direct deposits?', solicitation: { solicitation: true, confidence: 0.99, kind: 'b2b_pitch', method: 'model', version: CLASSIFIER_VERSION }, solicitationEnforced: true } },
      { id: 'vendor-ads', expectSend: false, input: { ...BASE_INBOUND, from: '+19415554004', to: '+19412975749', body: 'We can fund your ads and grow your business with exclusive pest control customers.' } },
      { id: 'vendor-website', expectSend: false, input: { ...BASE_INBOUND, from: '+19415554005', to: '+19412975749', body: 'Hi we redesigned your website with a fresh pest control quote form, check https://demo.example.com' } },
      { id: 'partner-fibi', expectSend: false, input: { ...BASE_INBOUND, from: '+19415554006', to: '+19413187612', body: 'Hey this is Pat from FIBI networking group checking on pest referrals for next week' } },
      { id: 'empty-media', expectSend: false, input: { ...BASE_INBOUND, from: '+19415554007', to: '+19413187612', body: '', mediaCount: 1 } },
      { id: 'real-sarasota-ants', expectSend: true, expectVariant: 'info_ask', input: { ...BASE_INBOUND, from: '+19415555001', to: '+19414910407', body: 'Looking for services in Sarasota. Buying a new place and there are ants everywhere.' } },
      { id: 'real-web-pest-question', expectSend: true, expectVariant: 'info_ask', input: { ...BASE_INBOUND, from: '+19415555002', to: '+19412542617', body: 'Hi Waves, I have a question about pest control' } },
      { id: 'real-quarterly-quote', expectSend: true, expectVariant: 'quote_link', input: { ...BASE_INBOUND, from: '+19415555003', to: '+19413187612', body: 'Hi, can I get a quote for quarterly pest control at my home?' } },
    ];

    expect(patterns).toHaveLength(39);
    const passed = [];
    for (const p of patterns) {
      const verdict = precheckColdTextInput(p.input);
      if (p.expectSend) {
        expect(verdict.ok).toBe(true);
        expect(verdict.variant).toBe(p.expectVariant);
        passed.push(p.id);
      } else {
        expect(verdict.ok).toBe(false);
      }
    }
    expect(passed).toEqual(['real-sarasota-ants', 'real-web-pest-question', 'real-quarterly-quote']);
  });
});

describe('Gate, daily cap, atomic claim, race rechecks, thread interlock, and outcome settlement', () => {
  test('dark by default: GATE_COLD_TEXT_AUTO_REPLY unset/false is an immediate no-op with zero DB calls', async () => {
    const conn = makeMockDb();
    const sendFn = jest.fn();
    expect(await maybeSendColdTextAutoReply(BASE_INBOUND, { conn, env: {}, sendFn })).toEqual({ sent: false, reason: 'gate_off' });
    expect(await maybeSendColdTextAutoReply(BASE_INBOUND, { conn, env: { GATE_COLD_TEXT_AUTO_REPLY: 'false' }, sendFn })).toEqual({ sent: false, reason: 'gate_off' });
    expect(conn).not.toHaveBeenCalled();
    expect(sendFn).not.toHaveBeenCalled();
  });

  test('enforces daily cap of 5/ET day and concurrent duplicate claim rejection', async () => {
    const sendFn = jest.fn();
    expect(await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn: makeMockDb({ dailyCount: DAILY_CAP_ET }), env: { GATE_COLD_TEXT_AUTO_REPLY: 'true' },
      sendFn, isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn: NO_STALE_THREAD,
    })).toEqual({ sent: false, reason: 'daily_cap' });

    expect(await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn: makeMockDb({ alreadyClaimed: true }), env: { GATE_COLD_TEXT_AUTO_REPLY: 'true' },
      sendFn, isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn: NO_STALE_THREAD,
    })).toEqual({ sent: false, reason: 'already_claimed' });
    expect(sendFn).not.toHaveBeenCalled();
  });

  test.each([
    ['customer', { customer: true }, 'race_customer_exists'],
    ['lead', { lead: true }, 'race_lead_exists'],
    ['voicemail_sms_claims', { voicemailClaim: true }, 'race_voicemail_claim'],
    ['lead_auto_reply_sends', { leadAutoReply: true }, 'race_lead_auto_reply'],
    ['sms_log outbound', { outboundSms: true }, 'race_prior_outbound_sms'],
    ['sms_log prior inbound', { priorInboundSms: true }, 'race_prior_inbound_sms'],
    ['messaging_audit_log sent', { auditSms: true }, 'race_prior_audit_sms'],
  ])('releases claim when post-claim race recheck finds %s', async (_label, race, expectedReason) => {
    const conn = makeMockDb({ race });
    const sendFn = jest.fn();
    const res = await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn, env: { GATE_COLD_TEXT_AUTO_REPLY: 'true' }, sendFn, isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn: NO_STALE_THREAD,
    });
    expect(res).toEqual({ sent: false, reason: expectedReason });
    expect(conn._ops.inserted).toHaveLength(1);
    expect(conn._ops.deleted).toEqual([CLAIM_TABLE]);
    expect(sendFn).not.toHaveBeenCalled();
  });

  test('releases claim when newer inbound or in-flight staff reply appears before dispatch or at preSendCheck boundary', async () => {
    const sendFn = jest.fn();
    const connNewer = makeMockDb();
    expect(await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn: connNewer, env: { GATE_COLD_TEXT_AUTO_REPLY: 'true' }, sendFn,
      isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn: async () => 'newer_inbound',
    })).toEqual({ sent: false, reason: 'thread_newer_inbound' });
    expect(connNewer._ops.deleted).toEqual([CLAIM_TABLE]);
    expect(sendFn).not.toHaveBeenCalled();

    const connInFlight = makeMockDb();
    expect(await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn: connInFlight, env: { GATE_COLD_TEXT_AUTO_REPLY: 'true' }, sendFn,
      isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn: async () => 'reply_in_flight',
    })).toEqual({ sent: false, reason: 'thread_reply_in_flight' });
    expect(connInFlight._ops.deleted).toEqual([CLAIM_TABLE]);
  });

  test('keeps claim on real SUPPRESSED_* codes, 21610, and uncertain; stamps SID on send; releases on provable non-send', async () => {
    const env = { GATE_COLD_TEXT_AUTO_REPLY: 'true' };

    for (const supCode of ['SUPPRESSED_OPT_OUT', 'SUPPRESSED_MANUAL_DNC', 'SUPPRESSED_WRONG_NUMBER', 'SUPPRESSED_NON_MOBILE']) {
      const connSup = makeMockDb();
      const resSup = await maybeSendColdTextAutoReply(BASE_INBOUND, {
        conn: connSup, env, isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn: NO_STALE_THREAD,
        sendFn: jest.fn().mockResolvedValue({ sent: false, blocked: true, deliveryOutcome: 'not_sent', code: supCode }),
      });
      expect(resSup).toEqual({ sent: false, reason: supCode, claimKept: true });
      expect(connSup._ops.deleted).toEqual([]);
      expect(connSup._ops.updated[0].patch).toEqual({ outcome: 'suppressed' });
    }

    const conn21610 = makeMockDb();
    const res21610 = await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn: conn21610, env, isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn: NO_STALE_THREAD,
      sendFn: jest.fn().mockResolvedValue({ sent: false, blocked: true, deliveryOutcome: 'not_sent', code: 'PROVIDER_REJECTED', providerErrorCode: '21610' }),
    });
    expect(res21610).toEqual({ sent: false, reason: 'PROVIDER_REJECTED', claimKept: true });
    expect(conn21610._ops.deleted).toEqual([]);

    const connBlock = makeMockDb();
    const resBlock = await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn: connBlock, env, isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn: NO_STALE_THREAD,
      sendFn: jest.fn().mockResolvedValue({ sent: false, blocked: true, deliveryOutcome: 'not_sent', code: 'WEBSITE_LINE_REFUSED' }),
    });
    expect(resBlock).toEqual({ sent: false, reason: 'WEBSITE_LINE_REFUSED', claimKept: false });
    expect(connBlock._ops.deleted).toEqual([CLAIM_TABLE]);
  });

  test('send-window allows cold_text_auto_reply at 2:00 AM ET immediately without QUIET_HOURS_HOLD defer', () => {
    const verdict = checkSendWindow({
      channel: 'sms', audience: 'lead', purpose: 'conversational', entryPoint: 'cold_text_auto_reply',
    }, {}, {}, new Date('2026-12-15T07:00:00Z'));
    expect(verdict).toEqual({ ok: true });
  });
});

describe('Real sendCustomerMessage pipeline integration (customerId: null, fromNumber=To, real SUPPRESSED_OPT_OUT, preSendCheck)', () => {
  test('delivers from To line, blocks on real SUPPRESSED_OPT_OUT keeping claim, and blocks on late preSendCheck thread race', async () => {
    let sentCall = null;
    let suppressedPhone = false;
    let threadCheckCalls = 0;
    let failOnBoundary = false;

    let sendCustomerMessage;
    jest.isolateModules(() => {
      jest.doMock('../services/disclaimed-number-holds', () => ({ disclaimedNumberBlocksSend: jest.fn(async () => false) }));
      jest.doMock('../services/messaging/validators/consent', () => {
        const actual = jest.requireActual('../services/messaging/validators/consent');
        return { ...actual, loadContactState: jest.fn(async () => ({ customer: null, prefs: null, suppression: null, suppressionLoaded: false })) };
      });
      jest.doMock('../services/messaging/validators/suppression', () => {
        const actual = jest.requireActual('../services/messaging/validators/suppression');
        return {
          ...actual,
          loadSuppressionState: jest.fn(async (_input, state) => ({
            ...state,
            suppressionLoaded: true,
            suppression: suppressedPhone ? { active: true, reason: 'opt_out_keyword' } : null,
          })),
        };
      });
      jest.doMock('../services/messaging/validators/line-type', () => ({ checkLineType: jest.fn(async () => ({ ok: true })) }));
      jest.doMock('../services/messaging/compliance-contact-checks', () => ({ checkContactCompliance: jest.fn(async () => ({ ok: true })) }));
      jest.doMock('../services/messaging/audit', () => ({ persistAudit: jest.fn(async () => ({ id: 'aud-int-1' })) }));
      jest.doMock('../services/messaging/providers/twilio-sms', () => ({
        sendViaTwilio: jest.fn(async (input, opts) => {
          if (typeof opts?.preSendCheck === 'function') {
            const verdict = await opts.preSendCheck();
            if (verdict && verdict.ok !== true) {
              return { sent: false, blocked: true, deliveryOutcome: 'not_sent', code: verdict.code, reason: verdict.reason };
            }
          }
          sentCall = input;
          return { sent: true, provider: 'twilio', providerMessageId: 'SM_INT_1', deliveryOutcome: 'accepted', raw: { fromNumber: input.metadata?.fromNumber } };
        }),
        mediaUrlsAllowed: jest.fn(() => false),
        mapPurposeToMessageType: jest.fn((p) => p),
      }));
      ({ sendCustomerMessage } = require('../services/messaging/send-customer-message'));
    });

    const threadCheckFn = async () => {
      threadCheckCalls += 1;
      return failOnBoundary && threadCheckCalls >= 2 ? 'reply_in_flight' : null;
    };

    // 1. Clean send from To line with customerId: null
    const conn1 = makeMockDb();
    const res1 = await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn: conn1, env: { GATE_COLD_TEXT_AUTO_REPLY: 'true' },
      isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn, sendFn: sendCustomerMessage,
    });
    expect(res1.sent).toBe(true);
    expect(sentCall.metadata.fromNumber).toBe('+19414910407');
    expect(sentCall.metadata.original_message_type).toBe('cold_text_auto_reply');
    expect(sentCall.customerId).toBeNull();
    expect(sentCall.body.match(/Reply STOP to opt out\./g)).toHaveLength(1);
    expect(countSegments(sentCall.body).segmentCount).toBe(1);

    // 2. Real production checkSuppression returns SUPPRESSED_OPT_OUT -> blocks AND keeps claim
    suppressedPhone = true;
    sentCall = null;
    const conn2 = makeMockDb();
    const res2 = await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn: conn2, env: { GATE_COLD_TEXT_AUTO_REPLY: 'true' },
      isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn: NO_STALE_THREAD, sendFn: sendCustomerMessage,
    });
    expect(res2).toEqual({ sent: false, reason: 'SUPPRESSED_OPT_OUT', claimKept: true });
    expect(sentCall).toBeNull();
    expect(conn2._ops.deleted).toEqual([]);

    // 3. Late in-flight human reply caught at provider boundary via preSendCheck -> blocks and releases claim
    suppressedPhone = false;
    failOnBoundary = true;
    threadCheckCalls = 0;
    const conn3 = makeMockDb();
    const res3 = await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn: conn3, env: { GATE_COLD_TEXT_AUTO_REPLY: 'true' },
      isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn, sendFn: sendCustomerMessage,
    });
    expect(res3).toEqual({ sent: false, reason: 'THREAD_STALE', claimKept: false });
    expect(sentCall).toBeNull();
    expect(conn3._ops.deleted).toEqual([CLAIM_TABLE]);

    // 4. Late voicemail_sms_claims race appearing right before provider boundary is caught by full preSendCheck
    failOnBoundary = false;
    const raceState = { voicemailClaim: false };
    const conn4 = makeMockDb({ race: raceState });
    let vmCalls = 0;
    const origConn4 = conn4.getMockImplementation();
    conn4.mockImplementation((table) => {
      const b = origConn4(table);
      if (table === 'voicemail_sms_claims') {
        b.first.mockImplementation(() => {
          vmCalls += 1;
          return Promise.resolve(vmCalls >= 2 ? { phone: '+19415550199' } : null);
        });
      }
      return b;
    });
    const res4 = await maybeSendColdTextAutoReply(BASE_INBOUND, {
      conn: conn4, env: { GATE_COLD_TEXT_AUTO_REPLY: 'true' },
      isRecruitingPhoneFn: NOT_RECRUITING, threadCheckFn: NO_STALE_THREAD, sendFn: sendCustomerMessage,
    });
    expect(res4).toEqual({ sent: false, reason: 'THREAD_STALE', claimKept: false });
    expect(sentCall).toBeNull();
    expect(conn4._ops.deleted).toEqual([CLAIM_TABLE]);
  });

  test('threadHasLiveAnswer excludes only our own cold_text_auto_reply provider-handoff reservation while still blocking competing reservations', async () => {
    const rawClauses = [];
    const makeTrx = (inFlightRow) => {
      let queryNum = 0;
      const trx = jest.fn(() => {
        queryNum += 1;
        const thisQuery = queryNum;
        const builder = {
          where: jest.fn().mockImplementation(function w(arg) { if (typeof arg === 'function') arg.call(this, this); return this; }),
          orWhere: jest.fn().mockImplementation(function ow(arg) { if (typeof arg === 'function') arg.call(this, this); return this; }),
          whereIn: jest.fn().mockReturnThis(),
          whereNot: jest.fn().mockReturnThis(),
          whereRaw: jest.fn().mockImplementation(function wr(sql, binds) {
            if (thisQuery === 2) rawClauses.push({ sql, binds });
            return this;
          }),
          modify: jest.fn().mockReturnThis(),
          first: jest.fn().mockResolvedValue(thisQuery === 2 ? inFlightRow : null),
        };
        return builder;
      });
      trx.raw = jest.fn((sql, binds) => ({ sql, binds }));
      return trx;
    };

    const resOwn = await threadHasLiveAnswer(makeTrx(null), {
      threadLast10: '9415550199', customerId: null, inboundSmsLogId: 'sms-in-1',
      excludeReservationMessageType: ENTRY_POINT,
    });
    expect(resOwn).toBeNull();
    expect(rawClauses).toContainEqual({ sql: "COALESCE(message_type, '') <> ?", binds: ['cold_text_auto_reply'] });

    const resOther = await threadHasLiveAnswer(makeTrx({ id: 'res-human-1' }), {
      threadLast10: '9415550199', customerId: null, inboundSmsLogId: 'sms-in-1',
      excludeReservationMessageType: ENTRY_POINT,
    });
    expect(resOther).toBe('reply_in_flight');
  });
});
