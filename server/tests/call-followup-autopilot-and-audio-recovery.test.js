'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const fs = require('node:fs');
const path = require('node:path');
const { callFollowupAutopilotLive } = require('../config/feature-gates');
const {
  AUTOPILOT_CLAIM_STEP,
  isInsideAutopilotSendWindow,
  composeWarmLeadRescueSms,
  fetchEligibleInboundCallLeads,
  runCallFollowupAutopilot,
} = require('../services/call-followup-autopilot');
const {
  summarizeCallsForCoachingDigest,
  buildWeeklyCallCoachingDigest,
} = require('../services/call-coaching-digest');
const {
  cancelProposalEvidence,
  stageCancelProposal,
  listCancelProposals,
  previewCancelProposal,
  applyCancelProposal,
} = require('../services/call-reschedule-proposals');
const {
  ENGAGEMENT_OUTBOUND_TYPES,
  pickDueStep,
} = require('../services/new-lead-phone-sms-drip');
const {
  DAILY_CAP_USD,
  recordingKey,
  spellingCandidates,
  normalizeSpellingVerificationNote,
  verifyCallSpellingFromAudio,
} = require('../services/call-sound-check');
const { soundCheckRecoveryView } = require('../services/call-intelligence');
const {
  extractAttributedCompetitorPrice,
  extractLostDealFlywheelBit,
  extractLastingPropertyNotes,
  _test: { lastingPropertyUpdates },
} = require('../services/call-profile-enrichment');
const { validatePersisted } = require('../schemas/validate-extraction');

describe('PR C2: GATE_CALL_FOLLOWUP_AUTOPILOT (dark by default, scheduler-wired, Waves-only copy, ET window)', () => {
  const prev = process.env.GATE_CALL_FOLLOWUP_AUTOPILOT;
  afterEach(() => {
    if (prev === undefined) delete process.env.GATE_CALL_FOLLOWUP_AUTOPILOT;
    else process.env.GATE_CALL_FOLLOWUP_AUTOPILOT = prev;
  });

  test('defaults to false, activates only on strict "true", makes zero DB queries/sends when OFF, and scheduler checks gate before lock', async () => {
    delete process.env.GATE_CALL_FOLLOWUP_AUTOPILOT;
    expect(callFollowupAutopilotLive()).toBe(false);
    process.env.GATE_CALL_FOLLOWUP_AUTOPILOT = '1';
    expect(callFollowupAutopilotLive()).toBe(false);

    const conn = jest.fn();
    const sendMessage = jest.fn();
    const res = await runCallFollowupAutopilot({ conn, sendMessage, dryRun: false });
    expect(res).toEqual({ skipped: true, reason: 'gate_off', checked: 0, sent: 0, stopped: 0, deferred: 0 });
    expect(conn).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();

    process.env.GATE_CALL_FOLLOWUP_AUTOPILOT = 'true';
    expect(callFollowupAutopilotLive()).toBe(true);

    const scheduler = fs.readFileSync(path.join(__dirname, '..', 'services', 'scheduler.js'), 'utf8');
    const at = scheduler.indexOf("runExclusive('call-followup-autopilot'");
    expect(at).toBeGreaterThan(0);
    const tick = scheduler.slice(scheduler.lastIndexOf('cron.schedule(', at), at + 160);
    expect(tick).toContain('callFollowupAutopilotLive');
    expect(tick.indexOf('callFollowupAutopilotLive')).toBeLessThan(tick.indexOf('runExclusive('));
  });

  test('enforces Mon-Sat 8 AM - 8 PM ET send window, Waves-only unsigned brand copy, and inbound call join', () => {
    expect(AUTOPILOT_CLAIM_STEP).toBe(10);
    // Wed 10:30 AM ET -> inside window
    expect(isInsideAutopilotSendWindow(new Date('2026-12-02T15:30:00Z'))).toBe(true);
    // Wed 7:30 AM ET -> before 8 AM
    expect(isInsideAutopilotSendWindow(new Date('2026-12-02T12:30:00Z'))).toBe(false);
    // Wed 8:30 PM ET -> after 8 PM
    expect(isInsideAutopilotSendWindow(new Date('2026-12-03T01:30:00Z'))).toBe(false);
    // Sunday 12:00 PM ET -> closed
    expect(isInsideAutopilotSendWindow(new Date('2026-12-06T17:00:00Z'))).toBe(false);

    const rescue = composeWarmLeadRescueSms({ firstName: 'Alex', serviceLabel: 'Pest Control' });
    expect(rescue).toContain('Waves');
    expect(rescue).toContain('Reply STOP to opt out.');
    expect(rescue).not.toMatch(/Lawn Care|Kevin|Adam/i);
    expect(typeof fetchEligibleInboundCallLeads).toBe('function');
  });

  test('coordinates bidirectionally with new-lead-phone-sms-drip (step 10 suppresses steps 1/2, existing drip claim stops autopilot)', async () => {
    expect(ENGAGEMENT_OUTBOUND_TYPES).toContain('call_warm_lead_rescue');
    const lead = {
      id: 'lead-coord-1',
      status: 'new',
      phone: '+19415550101',
      email: null,
      is_commercial: false,
      is_residential: true,
      created_at: new Date('2026-11-30T10:00:00Z').toISOString(),
    };
    const now = new Date('2026-12-02T15:00:00Z');
    // Without rescue claim, phone-drip step 1 is due (age 53h in [48h, 96h])
    expect(pickDueStep(lead, [], now)).toBe(1);
    // Active/sent/uncertain step 10 rescue claim suppresses phone-drip steps 1 & 2
    expect(pickDueStep(lead, [{ step: 10, status: 'claimed' }], now)).toBeNull();
    expect(pickDueStep(lead, [{ step: 10, status: 'sent' }], now)).toBeNull();
    expect(pickDueStep(lead, [{ step: 10, status: 'uncertain' }], now)).toBeNull();
    // A stopped step 10 claim does not block normal phone-drip
    expect(pickDueStep(lead, [{ step: 10, status: 'stopped' }], now)).toBe(1);

    // Autopilot stops a lead if an existing phone-drip claim (step 1 or 2) is active/sent/uncertain
    process.env.GATE_CALL_FOLLOWUP_AUTOPILOT = 'true';
    const sendMessage = jest.fn();
    let fetchCalls = 0;
    const conn = jest.fn((table) => {
      const q = {
        join: jest.fn(() => q),
        modify: jest.fn(() => q),
        where: jest.fn(() => q),
        whereIn: jest.fn(() => q),
        whereNull: jest.fn(() => q),
        whereRaw: jest.fn(() => q),
        whereNotExists: jest.fn(() => q),
        orderBy: jest.fn(() => q),
        limit: jest.fn(() => q),
        select: jest.fn(async () => {
          if (table === 'leads as l' && fetchCalls++ === 0) {
            return [{ id: 'lead-coord-1', first_name: 'Alex', phone: '+19415550101', created_at: '2026-12-01T15:00:00Z' }];
          }
          return [];
        }),
        first: jest.fn(async () => (table === 'new_lead_phone_drip_sends' ? { id: 'drip-claim-1' } : null)),
      };
      return q;
    });
    conn.raw = jest.fn((sql) => sql);
    const out = await runCallFollowupAutopilot({
      conn,
      now: new Date('2026-12-02T15:30:00Z'),
      sendMessage,
      dryRun: false,
    });
    expect(out).toEqual({ skipped: false, dryRun: false, checked: 1, sent: 0, stopped: 1, deferred: 0 });
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe('PR C2: 1-Tap Cancel Proposal Cards (persisted schema enum `canceled`, date-checked matching, never auto-cancels)', () => {
  test('matches persisted V2 schema enum `canceled` and only grounds caller turns', () => {
    const quote = 'Please cancel my Thursday appointment this week.';
    const v2 = {
      call_nature: 'existing_customer_scheduling',
      meta: {
        schema_version: '1.30.0',
        extracted_at: '2026-11-28T14:00:00Z',
        call_id: '00000000-0000-4000-8000-000000000001',
        extraction_model: 'test-model',
        transcript_word_count: 14,
        is_spam: false,
        is_voicemail: false,
        call_summary: 'Caller asked to cancel Thursday visit.',
      },
      caller: {
        first_name: 'Alex',
        last_name: 'Rivera',
        phone_e164: '+19415550101',
        phone_source: 'caller_id',
        email: null,
        relationship_to_property: 'owner',
        on_site_authorization: true,
        decision_maker_present: true,
      },
      consent: {
        sms_consent_given: false,
        do_not_contact_request: false,
        call_recording_disclosed: true,
      },
      property: {
        service_address: { street_line_1: '100 Sample Ln', city: 'Bradenton', state: 'FL', postal_code: '34211' },
        property_type: 'single_family',
        hoa_community_flag: false,
        hoa_common_area_service: false,
      },
      service_request: {
        primary_service_category: 'pest_general',
        service_intent: 'cancellation_request',
        urgency: 'no_appointment_needed',
        pests_observed: [],
        pests_observed_status: 'not_discussed',
        quote_requested: false,
        quote_promised: false,
      },
      scheduling: { status: 'canceled', moved_appointment_date: '2026-12-03' },
      customer_history: { status: 'current_active', prior_complaint_mentioned: false },
      sentiment_and_lead: { sentiment: 'neutral', lead_quality: 'cold', objections_raised: [] },
      confidence: {
        overall: 0.9,
        service_address: 0.9,
        primary_service_category: 0.9,
        urgency: 0.9,
        consent_capture: 0.9,
      },
      triage_flags: [],
      evidence: [{ field_path: '/scheduling/status', speaker: 'caller', quote }],
    };
    const schemaResult = validatePersisted(v2);
    expect(schemaResult.valid).toBe(true);
    expect(cancelProposalEvidence(v2, `Caller: ${quote}\nAgent: Got it.`)).toBe(quote);
    expect(cancelProposalEvidence(v2, `Agent: ${quote}\nCaller: Okay.`)).toBeNull();
    // Negated cancellation ("don't cancel") — even when extracted quote omits "don't" — or bare date must NOT stage a cancel card
    expect(cancelProposalEvidence({
      ...v2,
      evidence: [{ field_path: '/scheduling/status', speaker: 'caller', quote: "Please don't cancel my Thursday appointment." }],
    }, "Caller: Please don't cancel my Thursday appointment.\nAgent: Kept it.")).toBeNull();
    expect(cancelProposalEvidence({
      ...v2,
      evidence: [{ field_path: '/scheduling/status', speaker: 'caller', quote: 'cancel my Thursday appointment' }],
    }, "Caller: Please don't cancel my Thursday appointment.\nAgent: Kept it.")).toBeNull();
    expect(cancelProposalEvidence({
      ...v2,
      evidence: [{ field_path: '/scheduling/moved_appointment_words', speaker: 'caller', quote: 'Thursday morning works' }],
    }, 'Caller: Thursday morning works\nAgent: Noted.')).toBeNull();
  });

  test('stages cancel_proposal under lock & generation fence without mutating scheduled_services, and retires unclaimed card on reprocess', async () => {
    const quote = 'Please cancel my Thursday appointment this week.';
    const inserted = [];
    let existingCard = null;
    const makeConn = (callRow) => {
      const conn = (table) => {
        const q = {
          where: jest.fn(() => q),
          whereIn: jest.fn(() => q),
          whereNull: jest.fn(() => q),
          whereRaw: jest.fn(() => q),
          forUpdate: jest.fn(() => q),
          first: jest.fn(async () => {
            if (table === 'call_log') return callRow;
            if (table === 'triage_items') return existingCard;
            return undefined;
          }),
          insert: jest.fn((row) => {
            inserted.push({ table, row });
            if (table === 'triage_items') existingCard = { id: 'card-1', ...row };
            return { returning: jest.fn(async () => [{ id: 'card-1' }]) };
          }),
          update: jest.fn(async (patch) => {
            if (table === 'triage_items' && existingCard) Object.assign(existingCard, patch);
            return 1;
          }),
        };
        return q;
      };
      conn.raw = jest.fn(async () => ({ rows: [] }));
      conn.transaction = (fn) => fn(conn);
      return conn;
    };

    const call = {
      id: 'call-cancel-1',
      customer_id: 'cust-1',
      processing_token: null,
      processing_generation: 2,
      v2_extraction_status: 'valid',
      transcription: `Caller: ${quote}\nAgent: Let me have the office confirm.`,
      ai_extraction_enriched: {
        meta: { is_spam: false, is_voicemail: false },
        scheduling: { status: 'canceled', moved_appointment_date: '2026-12-03' },
        evidence: [{ field_path: '/scheduling/status', speaker: 'caller', quote }],
      },
    };
    const staged = await stageCancelProposal(makeConn(call), {
      callId: call.id, procGeneration: 2, now: new Date('2026-11-28T14:00:00Z'),
    });
    expect(staged).toEqual({ staged: true, id: 'card-1' });
    expect(inserted.some((i) => i.table === 'scheduled_services')).toBe(false);
    // Attaches to canonical `cancellation_request` card (never creates a parallel `reschedule_or_cancel` card)
    expect(inserted.find((i) => i.table === 'triage_items')?.row.reason_code).toBe('cancellation_request');
    expect(existingCard.payload.cancel_proposal).toMatchObject({
      action: 'confirm_cancel',
      quote,
      requested_date: '2026-12-03',
    });

    const retired = await stageCancelProposal(makeConn(call), {
      callId: call.id, procGeneration: 2, retireOnly: true,
    });
    expect(retired).toEqual({ staged: false });
    expect(existingCard.payload.cancel_proposal).toBeUndefined();
    expect(typeof listCancelProposals).toBe('function');
    expect(typeof applyCancelProposal).toBe('function');
  });

  test('pins cancel confirmation to preview_hash and refuses with 409 without cancelling when visit snapshot drifts', async () => {
    const quote = 'Please cancel my Thursday appointment this week.';
    const updatedAt = '2026-11-28T14:05:00.000Z';
    const card = {
      id: 'card-snap-1',
      call_log_id: 'call-snap-1',
      updated_at: updatedAt,
      status: 'open',
      payload: { cancel_proposal: { quote, call_generation: 2, requested_date: '2026-12-03' } },
    };
    const call = {
      id: 'call-snap-1',
      customer_id: 'cust-1',
      processing_token: null,
      processing_generation: 2,
      v2_extraction_status: 'valid',
      transcription: `Caller: ${quote}`,
      ai_extraction_enriched: {
        meta: { is_spam: false, is_voicemail: false },
        scheduling: { status: 'canceled', moved_appointment_date: '2026-12-03' },
        evidence: [{ field_path: '/scheduling/status', speaker: 'caller', quote }],
      },
    };
    const visit = {
      id: 'visit-1', customer_id: 'cust-1', status: 'confirmed', scheduled_date: '2026-12-03',
      window_start: '10:00', service_id: 'svc-1', property_id: null,
    };
    const conn = jest.fn((table) => {
      const q = {
        where: jest.fn(() => q),
        whereIn: jest.fn(() => q),
        whereNull: jest.fn(() => q),
        whereRaw: jest.fn(() => q),
        leftJoin: jest.fn(() => q),
        orderBy: jest.fn(() => q),
        first: jest.fn(async () => {
          if (table === 'triage_items') return card;
          if (table === 'call_log') return call;
          if (table === 'customers') return { id: 'cust-1', first_name: 'Alex', last_name: 'Rivera', address_line1: '100 Sample Ln', city: 'Bradenton', state: 'FL', zip: '34211' };
          return null;
        }),
        select: jest.fn(async () => {
          if (table === 'scheduled_services') return [visit];
          if (table === 'services') return [{ id: 'svc-1', name: 'Pest Control' }];
          return [];
        }),
      };
      return q;
    });

    const baseImpact = {
      identity_fingerprint: 'fp-v1',
      legacy_address_fingerprint: 'addr-v1',
      card_rail_fingerprint: 'rail-v1',
      customer_notice: 'none',
      technician_notice: 'may_notify',
      card_cancel_refusals: [],
      effects: {},
    };
    const preview = await previewCancelProposal(conn, card.id, {
      visitId: visit.id,
      actorId: 'admin-1',
      expectedAt: updatedAt,
      now: new Date('2026-11-28T14:10:00Z'),
      impactLoader: jest.fn(async () => baseImpact),
    });
    expect(preview.preview_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.customer_notice).toBe('none');
    expect(preview.technician_notice).toBe('may_notify');
    expect(preview.selected.display_address.address_line1).toBe('100 Sample Ln');

    // Simulate visit date/time/price drift OR customer_notice drift between Review cancel and Confirm cancel
    const executeCancel = jest.fn();
    await expect(applyCancelProposal(conn, card.id, {
      actorId: 'admin-1',
      visitId: visit.id,
      expectedAt: updatedAt,
      previewHash: preview.preview_hash,
      now: new Date('2026-11-28T14:11:00Z'),
      impactLoader: jest.fn(async () => ({ ...baseImpact, identity_fingerprint: 'fp-v2-changed' })),
      executeCancel,
    })).rejects.toMatchObject({ status: 409 });
    await expect(applyCancelProposal(conn, card.id, {
      actorId: 'admin-1',
      visitId: visit.id,
      expectedAt: updatedAt,
      previewHash: preview.preview_hash,
      now: new Date('2026-11-28T14:11:00Z'),
      impactLoader: jest.fn(async () => ({ ...baseImpact, customer_notice: 'may_send' })),
      executeCancel,
    })).rejects.toMatchObject({ status: 409 });
    expect(executeCancel).not.toHaveBeenCalled();

    // Already-claimed cancel proposal cannot be applied a second time
    card.payload.cancel_apply = { visit_id: visit.id, actor_id: 'admin-2', started_at: updatedAt };
    await expect(applyCancelProposal(conn, card.id, {
      actorId: 'admin-1',
      visitId: visit.id,
      expectedAt: updatedAt,
      previewHash: preview.preview_hash,
      now: new Date('2026-11-28T14:11:00Z'),
      impactLoader: jest.fn(async () => baseImpact),
      executeCancel,
    })).rejects.toMatchObject({ status: 409 });
    expect(executeCancel).not.toHaveBeenCalled();
  });
});

describe('PR C2: Targeted Audio Spelling Recovery (dark GATE_CALL_SPELLING_RECOVERY, atomic DAILY_CAP_USD = 0.83, in-tx card recheck)', () => {
  const prevGate = process.env.GATE_CALL_SOUND_CHECK;
  const prevRecoveryGate = process.env.GATE_CALL_SPELLING_RECOVERY;
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_CALL_SOUND_CHECK;
    else process.env.GATE_CALL_SOUND_CHECK = prevGate;
    if (prevRecoveryGate === undefined) delete process.env.GATE_CALL_SPELLING_RECOVERY;
    else process.env.GATE_CALL_SPELLING_RECOVERY = prevRecoveryGate;
  });

  test('normalizes spelling notes, strips phone numbers and PANs, and stays advisory_only', () => {
    expect(DAILY_CAP_USD).toBe(0.83);
    const cleaned = normalizeSpellingVerificationNote({
      no_spelling_heard: false,
      spelled_email_note: 'spelled j-o-h-n at example.com call 941-555-0199',
      spelled_street_note: 'Oakridge Boulevard',
      confidence: 'high',
    });
    expect(cleaned).toMatchObject({
      no_spelling_heard: false,
      spelled_street_note: 'Oakridge Boulevard',
      confidence: 'high',
      advisory_only: true,
    });
    expect(cleaned.spelled_email_note).not.toContain('941-555-0199');
    expect(normalizeSpellingVerificationNote({ no_spelling_heard: false, spelled_email_note: null, spelled_street_note: null, confidence: 'low' })).toBeNull();

    // Call-intelligence projection binds recovered spelling notes to the current recording URL and strips cost/keys
    const url = 'https://api.twilio.com/2010-04-01/Accounts/AC123/Recordings/RE123.mp3';
    const meta = {
      sound_check_recovery: {
        status: 'done',
        at: '2026-11-28T14:00:00Z',
        recording_key: recordingKey(`spelling:${url}`),
        spent_usd: 0.01,
        note: { no_spelling_heard: false, spelled_email_note: 'j-o-h-n at example.com', spelled_street_note: 'Oakridge Blvd', confidence: 'high', advisory_only: true },
      },
    };
    const projected = soundCheckRecoveryView(meta, { recording_url: url });
    expect(projected).toEqual({
      status: 'done',
      at: '2026-11-28T14:00:00Z',
      no_spelling_heard: false,
      spelled_email_note: 'j-o-h-n at example.com',
      spelled_street_note: 'Oakridge Blvd',
      confidence: 'high',
      advisory_only: true,
    });
    expect(soundCheckRecoveryView(meta, { recording_url: 'https://api.twilio.com/other.mp3' })).toBeNull();

    // spellingCandidates selects adopted replacement recordings by comparing recording_key to current spelling hash
    const rawClauses = [];
    const mockConn = jest.fn(() => {
      const q = {
        where: jest.fn(() => q),
        whereNull: jest.fn(() => q),
        whereRaw: jest.fn((sql) => { rawClauses.push(sql); return q; }),
        whereExists: jest.fn(() => q),
        orderBy: jest.fn(() => q),
        limit: jest.fn(() => q),
        select: jest.fn(() => q),
      };
      return q;
    });
    spellingCandidates(mockConn, new Date('2026-11-28T14:00:00Z'));
    expect(rawClauses.some((s) => s.includes("IS DISTINCT FROM encode(sha256(convert_to('spelling:' || recording_url, 'UTF8')), 'hex')"))).toBe(true);
    expect(rawClauses.some((s) => s.includes("pan_detected"))).toBe(true);
  });

  test('enforces both GATE_CALL_SOUND_CHECK and GATE_CALL_SPELLING_RECOVERY, atomic $0.83 cap, and in-transaction card-flag recheck', async () => {
    delete process.env.GATE_CALL_SOUND_CHECK;
    delete process.env.GATE_CALL_SPELLING_RECOVERY;
    const gated = await verifyCallSpellingFromAudio(jest.fn(), {
      id: 'c1', recording_url: 'https://api.twilio.com/2010-04-01/Accounts/AC123/Recordings/RE123.mp3',
    });
    expect(gated).toEqual({ status: 'skipped', reason: 'gated_off' });

    // Even with GATE_CALL_SOUND_CHECK=true, spelling recovery stays dark until GATE_CALL_SPELLING_RECOVERY=true
    process.env.GATE_CALL_SOUND_CHECK = 'true';
    const darkRecovery = await verifyCallSpellingFromAudio(jest.fn(), {
      id: 'c1', recording_url: 'https://api.twilio.com/2010-04-01/Accounts/AC123/Recordings/RE123.mp3',
    });
    expect(darkRecovery).toEqual({ status: 'skipped', reason: 'gated_off' });

    process.env.GATE_CALL_SPELLING_RECOVERY = 'true';
    const hearFn = jest.fn();
    const makeConn = (dayTotal, claimUpdated = 1) => {
      const conn = (table) => {
        const q = {
          where: jest.fn(() => q),
          whereNull: jest.fn(() => q),
          whereRaw: jest.fn(() => q),
          select: jest.fn(() => q),
          update: jest.fn(async () => claimUpdated),
          first: jest.fn(async () => {
            if (table === 'call_log') return { id: 'c1', recording_duration_seconds: 120, duration_seconds: 120 };
            if (table === 'call_sound_check_spend') return { total: dayTotal };
            return null;
          }),
        };
        return q;
      };
      conn.raw = jest.fn(async (sql) => sql);
      conn.transaction = (fn) => fn(conn);
      return conn;
    };

    const capped = await verifyCallSpellingFromAudio(makeConn(0.83), {
      id: 'c1', recording_url: 'https://api.twilio.com/2010-04-01/Accounts/AC123/Recordings/RE123.mp3',
    }, {
      price: { input: 0.3, audioInput: 1.0, output: 2.5, reasoning: 2.5 },
      hearFn,
    });
    expect(capped).toEqual({ status: 'capped', reason: 'daily_cap_reached' });
    expect(hearFn).not.toHaveBeenCalled();

    // Card flag / reprocessing arriving during download fails the in-tx claim before dispatch
    const cardFlaggedMidDownload = await verifyCallSpellingFromAudio(makeConn(0.0, 0), {
      id: 'c1', recording_url: 'https://api.twilio.com/2010-04-01/Accounts/AC123/Recordings/RE123.mp3',
    }, {
      price: { input: 0.3, audioInput: 1.0, output: 2.5, reasoning: 2.5 },
      download: jest.fn(async () => Buffer.from('mp3bytes')),
      audioSeconds: () => 60,
      hearFn,
    });
    expect(cardFlaggedMidDownload).toEqual({ status: 'skipped', reason: 'ineligible_or_card_flagged' });
    expect(hearFn).not.toHaveBeenCalled();
  });
});

describe('PR C2: Weekly Admin-Only Coaching Digest (paginated full window, strict competitor attribution, zero staff emails)', () => {
  test('aggregates quote follow-up, close rates, objections, attributed competitors, and sound-check compliance across multiple pages', async () => {
    const row1 = {
      id: 'c1',
      created_at: '2026-11-26T15:00:00Z',
      cursor_created_at: '2026-11-26T15:00:00Z',
      has_persisted_booking: true,
      ai_extraction_enriched: {
        call_nature: 'new_lead',
        caller: { email: 'alex@example.com' },
        property: { service_address: { street_line_1: '100 Sample Ln' } },
        service_request: { quote_promised: true },
        scheduling: { status: 'confirmed' },
        sentiment_and_lead: { objections_raised: ['Price too high'] },
      },
      metadata: {
        sound_check: { status: 'done', note: { caller_upset: false, talk_over_count: 1, agent_sounded_rushed: false, risky_claim: { flag: false, what: null } } },
      },
    };
    const row2 = {
      id: 'c2',
      created_at: '2026-11-27T15:00:00Z',
      cursor_created_at: '2026-11-27T15:00:00Z',
      has_persisted_booking: false,
      ai_extraction_enriched: {
        call_nature: 'new_lead',
        caller: { email: null },
        property: { service_address: { street_line_1: null } },
        customer_history: { competitor_name: 'Acme Pest' },
        service_request: {
          quote_promised: true,
          prices: [{ stated_by: 'caller', accepted: false, amount_usd: 149.99, unit: 'per_quarter', evidence_quote: 'I currently pay Acme Pest $149.99 a quarter.' }],
        },
        // Extracted confirmation without a persisted booking must NOT inflate booked_calls
        scheduling: { status: 'confirmed' },
        sentiment_and_lead: { objections_raised: ['Price too high', 'Need spouse approval'] },
      },
      metadata: {
        sanity_court: { verdict: 'advisory' },
        sound_check: { status: 'done', note: { caller_upset: true, talk_over_count: 3, agent_sounded_rushed: true, risky_claim: { flag: true, what: 'promised 100% guarantee' } } },
      },
    };
    // Verify multi-page keyset pagination (pageSize=1 fetches page 1 [row1], page 2 [row2], page 3 [])
    const pages = [[row1], [row2], []];
    let pageIdx = 0;
    const conn = jest.fn(() => {
      const q = {
        where: jest.fn(() => q),
        whereNotIn: jest.fn(() => q),
        whereRaw: jest.fn(() => q),
        orderBy: jest.fn(() => q),
        limit: jest.fn(() => q),
        select: jest.fn(async () => pages[pageIdx++] || []),
      };
      return q;
    });
    conn.raw = jest.fn((sql) => sql);
    const summary = await buildWeeklyCallCoachingDigest(conn, { days: 7, pageSize: 1, now: new Date('2026-11-28T12:00:00Z') });
    expect(summary.admin_only).toBe(true);
    expect(summary.totals).toEqual({
      calls_reviewed: 2,
      booked_calls: 1,
      extracted_confirmations_unbooked: 1,
      quote_promised_calls: 2,
      unbooked_lead_calls: 1,
      missing_email_calls: 1,
      missing_address_calls: 1,
      risky_claim_flags: 1,
      sanity_court_advisories: 1,
    });
    expect(summary.top_unbooked_objections).toEqual([
      { label: 'Need spouse approval', count: 1 },
      { label: 'Price too high', count: 1 },
    ]);
    expect(summary.competitors).toEqual([{
      name: 'Acme Pest',
      mentions: 1,
      prices_by_unit: { quarter: { count: 1, avg_usd: 149.99 } },
    }]);
    expect(summarizeCallsForCoachingDigest([]).totals.calls_reviewed).toBe(0);
  });
});

describe('PR C2: Lost-Deal Flywheel & Persisted-Schema Property Notes (strict attribution, never touches staff-only home notes)', () => {
  test('requires explicit competitor attribution for prices and uses persisted V2 property fields', () => {
    // Caller repeating Waves quote or stating a budget WITHOUT competitor name/evidence is NEVER stored as competitor price
    expect(extractAttributedCompetitorPrice({
      customer_history: { competitor_name: null },
      service_request: { prices: [{ stated_by: 'caller', amount_usd: 150, evidence_quote: 'My budget is 150' }] },
    })).toBeNull();
    expect(extractAttributedCompetitorPrice({
      customer_history: { competitor_name: 'Acme Pest' },
      service_request: { prices: [{ stated_by: 'caller', accepted: true, amount_usd: 195, evidence_quote: 'Okay 195 sounds good' }] },
    })).toBeNull();
    // Ambiguous Waves comparison OR personal budget naming a competitor must NOT misattribute amount to the competitor
    expect(extractAttributedCompetitorPrice({
      customer_history: { competitor_name: 'Acme Pest' },
      service_request: { prices: [{ stated_by: 'caller', accepted: false, amount_usd: 150, evidence_quote: 'Your quote is $150 per application, which is more than Acme Pest.' }] },
    })).toBeNull();
    expect(extractAttributedCompetitorPrice({
      customer_history: { competitor_name: 'Acme Pest' },
      service_request: { prices: [{ stated_by: 'caller', accepted: false, amount_usd: 150, evidence_quote: 'I left Acme Pest and I can pay $150.' }] },
    })).toBeNull();
    // Unrelated clause naming a different company must NOT bind $149 to Acme Pest
    expect(extractAttributedCompetitorPrice({
      customer_history: { competitor_name: 'Acme Pest' },
      service_request: { prices: [{ stated_by: 'caller', accepted: false, amount_usd: 149, evidence_quote: 'I left Acme Pest. Another company charges $149.' }] },
    })).toBeNull();

    // Preserves decimal currency figures ($149.99) when splitting sentence boundaries
    expect(extractAttributedCompetitorPrice({
      customer_history: { competitor_name: 'Acme Pest' },
      service_request: { prices: [{ stated_by: 'caller', accepted: false, amount_usd: 149.99, unit: 'per_application', evidence_quote: 'Acme Pest charges $149.99 per application.' }] },
    })).toEqual({ amount_usd: 149.99, unit: 'per_application' });

    const bit = extractLostDealFlywheelBit({
      customer_history: { competitor_name: 'Acme Pest' },
      service_request: { prices: [{ stated_by: 'caller', accepted: false, amount_usd: 149, unit: 'per_quarter', evidence_quote: 'Acme Pest is charging me 149' }] },
      sentiment_and_lead: { objections_raised: ['Too expensive'] },
    });
    expect(bit).toContain('Competitor price stated: $149/quarter');
    expect(bit).toContain('Objections: Too expensive');

    const notes = extractLastingPropertyNotes({
      service_address: { subdivision_or_community: 'Lakewood Ranch' },
      approximate_lot_size_acres: 0.35,
      approximate_living_sqft: 2400,
    });
    const patch = lastingPropertyUpdates({ special_instructions: 'Admin note' }, notes, '2026-11-28');
    expect(patch.special_instructions).toContain('Admin note');
    expect(patch.special_instructions).toContain('[call 2026-11-28] Community/HOA: Lakewood Ranch');
    expect(patch.special_instructions).toContain('[call 2026-11-28] Lot size: 0.35 acres');
    expect(patch.special_instructions).toContain('[call 2026-11-28] Home size: 2400 sqft');
  });
});
