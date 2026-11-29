'use strict';

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/twilio', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn(() => true),
  logGateStatus: jest.fn(),
  callRetireV1ExtractionLive: jest.fn(() => true),
}));

const {
  extractCallerSpeechOnly,
  looksLikeSpoofCallbackTranscript,
  collectSpoofCheckPhones,
  hasNoPriorWavesContact,
  detectSpoofCallbackVoicemail,
  applySpoofCallbackVoicemailOverride,
  buildTerminalMetadataUpdate,
} = require('../services/call-hygiene-guards');
const { decideDisposition } = require('../services/call-disposition');
const { resolveInvalidReason } = require('../services/call-invalid-reason');
const CallRecordingProcessor = require('../services/call-recording-processor');
const cleanupMigration = require('../models/migrations/20261129230000_close_spoof_voicemail_lead');

const { voicemailCallbackAlertPlan } = CallRecordingProcessor._test;

// Synthetic test phone numbers only (555-01xx — zero real customer PII).
const CALLER_PHONE = '+19415550173';
const CALL_TIME = '2026-11-29T20:07:39.701Z';

function buildMockDb({
  customerRow = null,
  priorCallRow = null,
  priorSmsRow = null,
  priorLeadRow = null,
  throwOnTable = null,
} = {}) {
  return jest.fn((table) => {
    const chain = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn((arg) => {
        if (typeof arg === 'function') arg(chain);
        return chain;
      }),
      orWhere: jest.fn((arg) => {
        if (typeof arg === 'function') arg(chain);
        return chain;
      }),
      whereNull: jest.fn().mockReturnThis(),
      whereRaw: jest.fn().mockReturnThis(),
      timeout: jest.fn().mockReturnThis(),
      limit: jest.fn(async () => {
        if (throwOnTable === table) throw new Error('db error');
        if (table === 'customers') return customerRow ? [customerRow] : [];
        return [];
      }),
      first: jest.fn(async () => {
        if (throwOnTable === table) throw new Error('db error');
        if (table === 'call_log') return priorCallRow;
        if (table === 'sms_log') return priorSmsRow;
        if (table === 'leads') return priorLeadRow;
        return null;
      }),
    };
    return chain;
  });
}

describe('Spoofed-number callback voicemail detection (owner 2026-11-29)', () => {
  test('extractCallerSpeechOnly strips Agent lines and preserves multi-line Caller turns', () => {
    const transcript = [
      'Agent: Thanks for calling Waves Pest Control, we will call you right back.',
      'Caller: Hello, someone from your office called my cell phone',
      'and left me a message.',
      'Agent: Goodbye.',
    ].join('\n');
    expect(extractCallerSpeechOnly(transcript)).toBe(
      'Hello, someone from your office called my cell phone and left me a message.',
    );
    expect(extractCallerSpeechOnly('Agent: Someone from your office called me.')).toBe('');
  });

  test('applySpoofCallbackVoicemailOverride mutates extracted and buildTerminalMetadataUpdate merges timings + spoof flag', async () => {
    const extracted = { phone: CALLER_PHONE, is_spam: false, is_lead: true, call_type: 'new_inquiry', requested_service: 'other', matched_service: null };
    const hit = await applySpoofCallbackVoicemailOverride({
      db: buildMockDb(),
      call: { id: 'call-1', from_phone: CALLER_PHONE, created_at: CALL_TIME, customer_id: null },
      extracted,
      transcript: 'Caller: Someone from your office called my cell phone and left me a message.',
      voicemailChannel: true,
      outbound: false,
      maskedCallSid: 'CA***1234',
    });
    expect(hit).toBe(true);
    expect(extracted).toMatchObject({ is_spam: true, is_lead: false, call_type: 'wrong_number', requested_service: null, matched_service: null });

    const rawCalls = [];
    const fakeConn = { raw: (sql, params) => { rawCalls.push({ sql, params }); return sql; } };
    expect(buildTerminalMetadataUpdate(fakeConn, '{"total_ms":1}', true)).toContain('spoof_callback_voicemail');
    expect(buildTerminalMetadataUpdate(fakeConn, null, true)).toContain('spoof_callback_voicemail');
    expect(buildTerminalMetadataUpdate(fakeConn, null, false)).toBeNull();
  });

  test('looksLikeSpoofCallbackTranscript matches spoofed callbacks and rejects service/vague voicemails', () => {
    // Classic spoofed-number callbacks (synthetic caller details)
    expect(looksLikeSpoofCallbackTranscript(
      'Caller: Call you right back. Hello, my name is Pat Sample. Someone from your office called my cell phone and left me a message, so please call me back, 941-555-0173.',
    )).toBe(true);
    expect(looksLikeSpoofCallbackTranscript(
      'Caller: Hi, I got a missed call from this number earlier today. Who is this?',
    )).toBe(true);
    expect(looksLikeSpoofCallbackTranscript(
      'Caller: Please take me off your call list and stop calling my phone.',
    )).toBe(true);
    expect(looksLikeSpoofCallbackTranscript(
      'Caller: Hey, you guys called me earlier, please call back.',
    )).toBe(true);

    // Real service / pest / quote / vague callback voicemails MUST NOT match
    expect(looksLikeSpoofCallbackTranscript(
      'Caller: Someone from your office called me about my ant quote, please call back.',
    )).toBe(false);
    expect(looksLikeSpoofCallbackTranscript(
      'Caller: Hey, I got a missed call from your office about my lawn treatment.',
    )).toBe(false);
    expect(looksLikeSpoofCallbackTranscript(
      'Caller: Hey Adam, it is Sam. Shoot me a buzz when you have a second, 941-555-0188.',
    )).toBe(false);
    expect(looksLikeSpoofCallbackTranscript(
      'Caller: Interested in wasp nest removal, 941-555-0158. Thank you.',
    )).toBe(false);
    expect(looksLikeSpoofCallbackTranscript('[VOICEMAIL]')).toBe(false);
  });

  test('detectSpoofCallbackVoicemail returns true ONLY when transcript matches AND Postgres proves zero prior contact', async () => {
    const cleanDb = buildMockDb();
    const res = await detectSpoofCallbackVoicemail({
      db: cleanDb,
      call: { id: 'call-1', from_phone: CALLER_PHONE, created_at: CALL_TIME, customer_id: null },
      extracted: { phone: CALLER_PHONE, requested_service: null, matched_service: null, quote_requested: false },
      transcript: 'Caller: Hello, my name is Pat Sample. Someone from your office called my cell phone and left me a message, call me back at 941-555-0173.',
      knownCaller: null,
      knownCallerLookupFailed: false,
    });
    expect(res).toBe(true);
  });

  test('detectSpoofCallbackVoicemail fails open (false) if any prior Waves contact, customer match, service signal, or DB error exists', async () => {
    const baseArgs = {
      call: { id: 'call-1', from_phone: CALLER_PHONE, created_at: CALL_TIME, customer_id: null },
      extracted: { phone: CALLER_PHONE, requested_service: null, matched_service: null, quote_requested: false },
      transcript: 'Caller: Someone from your office called my cell phone and left me a message, please call me back.',
      knownCaller: null,
      knownCallerLookupFailed: false,
    };

    // Prior customer match
    expect(await detectSpoofCallbackVoicemail({ ...baseArgs, db: buildMockDb({ customerRow: { id: 'cust-1' } }) })).toBe(false);
    // Prior outbound or answered call
    expect(await detectSpoofCallbackVoicemail({ ...baseArgs, db: buildMockDb({ priorCallRow: { id: 'old-call' } }) })).toBe(false);
    // Prior outbound SMS
    expect(await detectSpoofCallbackVoicemail({ ...baseArgs, db: buildMockDb({ priorSmsRow: { id: 'old-sms' } }) })).toBe(false);
    // Prior non-deleted lead
    expect(await detectSpoofCallbackVoicemail({ ...baseArgs, db: buildMockDb({ priorLeadRow: { id: 'old-lead' } }) })).toBe(false);
    // DB error fails open
    expect(await detectSpoofCallbackVoicemail({ ...baseArgs, db: buildMockDb({ throwOnTable: 'sms_log' }) })).toBe(false);
    // knownCallerLookupFailed skips DB completely and returns false
    const spyDb = buildMockDb();
    expect(await detectSpoofCallbackVoicemail({ ...baseArgs, db: spyDb, knownCallerLookupFailed: true })).toBe(false);
    expect(spyDb).not.toHaveBeenCalled();
    // Pre-linked customer skips DB and returns false
    expect(await detectSpoofCallbackVoicemail({
      ...baseArgs,
      db: spyDb,
      call: { ...baseArgs.call, customer_id: 'cust-9' },
    })).toBe(false);
    expect(spyDb).not.toHaveBeenCalled();
    // Concrete service intent skips DB and returns false
    expect(await detectSpoofCallbackVoicemail({
      ...baseArgs,
      db: spyDb,
      extracted: { ...baseArgs.extracted, requested_service: 'General Pest Control' },
    })).toBe(false);
    expect(spyDb).not.toHaveBeenCalled();
    // Missing call.created_at fails open
    expect(await detectSpoofCallbackVoicemail({
      ...baseArgs,
      db: buildMockDb(),
      call: { id: 'call-1', from_phone: CALLER_PHONE, customer_id: null },
    })).toBe(false);
  });

  test('collectSpoofCheckPhones deduplicates caller + spoken phone and skips invalid/missing inputs', () => {
    expect(collectSpoofCheckPhones({
      call: { from_phone: '+19415550173' },
      extracted: { phone: '(941) 555-0173', text_phone: '941-555-0199' },
    })).toEqual([
      { last10: '9415550173', raw: '+19415550173' },
      { last10: '9415550199', raw: '941-555-0199' },
    ]);
    expect(collectSpoofCheckPhones({ call: {}, extracted: {} })).toEqual([]);
  });

  test('hasNoPriorWavesContact fails open on invalid inputs', async () => {
    expect(await hasNoPriorWavesContact(null, [{ last10: '9415550173', raw: CALLER_PHONE }], new Date())).toBe(false);
    expect(await hasNoPriorWavesContact(buildMockDb(), [], new Date())).toBe(false);
    expect(await hasNoPriorWavesContact(buildMockDb(), [{ last10: '9415550173', raw: CALLER_PHONE }], new Date('invalid'))).toBe(false);
  });

  test('decideDisposition + resolveInvalidReason close spoofCallback as wrong_number_closed / wrong_number even when V2 recommended callback', () => {
    const decision = decideDisposition({
      extraction: {
        call_nature: 'other',
        recommended_disposition: 'callback_task_created',
        spam_verdict: { is_spam_content: false, spam_kind: 'not_spam' },
      },
      legacy: { is_spam: true, is_lead: false, call_type: 'wrong_number' },
      spamVerdict: { verdict: 'not_spam' },
      outcome: { spoofCallback: true },
    });
    expect(decision).toEqual({ disposition: 'wrong_number_closed', reason: 'spoof_callback' });
    expect(resolveInvalidReason({
      legacy: { is_spam: true, call_type: 'wrong_number' },
      disposition: decision.disposition,
      spamVerdict: { verdict: 'not_spam' },
    })).toBe('wrong_number');
  });

  test('voicemailCallbackAlertPlan suppresses placeholder "other" service labels on non-spoof vague voicemails', () => {
    const plan = voicemailCallbackAlertPlan({
      extracted: {
        is_voicemail: true,
        is_spam: false,
        first_name: 'Sam',
        last_name: 'Sample',
        requested_service: 'other',
        matched_service: null,
      },
      voicemailChannel: true,
      voicemailLeadPath: false,
      vmPhone: CALLER_PHONE,
      knownCustomer: false,
      callbackAsked: true,
      transcript: 'Hey give me a call back when you have a minute.',
    });
    expect(plan).toEqual({ name: 'Sam Sample', service: null, phone: CALLER_PHONE });
  });
});

describe('Migration 20261129230000_close_spoof_voicemail_lead', () => {
  test('updates call_log, leads, notifications, and triage_items idempotently with zero PII', async () => {
    const rawCalls = [];
    const updates = [];
    const knex = jest.fn((table) => {
      const state = { table, where: [], whereNull: [] };
      const q = {
        where: jest.fn((cond) => { state.where.push(cond); return q; }),
        whereNull: jest.fn((col) => { state.whereNull.push(col); return q; }),
        update: jest.fn(async (patch) => { updates.push({ ...state, patch }); return 1; }),
      };
      return q;
    });
    knex.schema = { hasTable: jest.fn(async () => true) };
    knex.raw = jest.fn(async (sql, bindings) => { rawCalls.push({ sql, bindings }); });
    knex.fn = { now: jest.fn(() => 'NOW_MARKER') };

    await cleanupMigration.up(knex);

    expect(rawCalls.some((c) => /UPDATE call_log/i.test(c.sql) && c.bindings?.includes(cleanupMigration.IDS.callId))).toBe(true);
    expect(updates.find((u) => u.table === 'leads')).toMatchObject({
      where: [{ id: cleanupMigration.IDS.leadId, status: 'new' }],
      whereNull: ['deleted_at'],
      patch: expect.objectContaining({ status: 'disqualified', disqualification_reason: 'spoofed_number_callback' }),
    });
    expect(updates.find((u) => u.table === 'notifications')).toMatchObject({
      where: [{ id: cleanupMigration.IDS.notifId }],
      whereNull: ['done_at'],
      patch: expect.objectContaining({ done_by: 'system', resolution: 'spoofed_number_callback' }),
    });
    expect(updates.find((u) => u.table === 'triage_items')).toMatchObject({
      where: [{ id: cleanupMigration.IDS.triageId, status: 'open' }],
      patch: expect.objectContaining({ status: 'dismissed', resolution_source: 'system' }),
    });
  });
});
