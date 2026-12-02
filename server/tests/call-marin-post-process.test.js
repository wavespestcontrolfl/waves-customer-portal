'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const fs = require('fs');

const GATE = 'GATE_CALL_MARIN_POST_PROCESS';

function withGate(value, fn) {
  const before = process.env[GATE];
  if (value === undefined) delete process.env[GATE];
  else process.env[GATE] = value;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env[GATE];
    else process.env[GATE] = before;
  }
}

describe('GATE_CALL_MARIN_POST_PROCESS gate reader', () => {
  const { callMarinPostProcessLive } = require('../config/feature-gates');

  test('strictly requires "true" and defaults off', () => {
    for (const val of [undefined, '', 'false', '1', 'TRUE', 'shadow']) {
      withGate(val, () => expect(callMarinPostProcessLive()).toBe(false));
    }
    withGate('true', () => expect(callMarinPostProcessLive()).toBe(true));
  });
});

describe('Marin post-call sweep candidate SQL', () => {
  let processor;
  let db;

  beforeAll(() => {
    jest.isolateModules(() => {
      processor = require('../services/call-recording-processor');
      db = require('../models/db');
    });
  });

  afterAll(async () => {
    await db.destroy();
  });

  test('gate off keeps sweep query byte-identical (no ai_agent branch)', () => {
    const sql = withGate(undefined, () => processor.pendingCandidatesQuery().toString());
    expect(sql).not.toContain('ai_agent');
    expect(sql).not.toContain('conversation_relay');
    expect(sql).not.toContain('close_reason');
  });

  test('gate on admits completed non-sandbox Marin conversation_relay calls with >10s duration, 10m settle window, and 48h lookback fence', () => {
    const sql = withGate('true', () => processor.pendingCandidatesQuery().toString());
    expect(sql).toContain('"answered_by" = \'ai_agent\'');
    expect(sql).toContain('"transcription_provider" = \'conversation_relay\'');
    expect(sql).toContain('LENGTH(TRIM(transcription)) >= 20');
    expect(sql).toContain('"status" = \'completed\'');
    expect(sql).toContain("metadata->'gpt_live'->>'close_reason'");
    expect(sql).toContain('COALESCE(duration_seconds, 0) > 10');
    expect(sql).toContain(`"updated_at" < NOW() - INTERVAL '10 minutes'`);
    expect(sql).toContain(`"created_at" > NOW() - INTERVAL '48 hours'`);
    // Sandbox calls must stay excluded.
    expect(sql).toContain('voice_relay_sandbox');
  });

  test('parseRelayLeadId reads metadata.relay_lead_id cleanly', () => {
    const { parseRelayLeadId } = processor._test;
    expect(parseRelayLeadId({ metadata: { relay_lead_id: 'lead-123' } })).toBe('lead-123');
    expect(parseRelayLeadId({ metadata: JSON.stringify({ relay_lead_id: 'lead-456' }) })).toBe('lead-456');
    expect(parseRelayLeadId({ metadata: {} })).toBeNull();
    expect(parseRelayLeadId({ metadata: 'not-json' })).toBeNull();
  });
});

describe('Zero-comms & no-double-booking boundary for Marin AI calls', () => {
  test('call-booking-link-text stage eligibility skips unrecorded ai_agent calls but preserves transferred recorded calls', () => {
    const { stagingIneligibleReason } = require('../services/call-booking-link-text');
    const src = fs.readFileSync(require.resolve('../services/call-booking-link-text'), 'utf8');
    expect(src).toContain("'answered_by', 'recording_url'");
    const baseExtraction = {
      call_nature: 'new_lead',
      recommended_disposition: 'lead_response_flow_triggered',
      meta: { is_voicemail: false, is_spam: false },
      caller: { relationship_to_property: 'owner', preferred_contact_method: 'unspecified', phone: '+19415550100' },
      property: { property_type: 'single_family', service_address: { street_line_1: '123 Main St', city: 'Venice', postal_code: '34285' } },
      service_request: { service_intent: 'inspection_only' },
      scheduling: { status: 'not_discussed' },
      consent: { do_not_contact_request: false, sms_declined: false },
      sentiment_and_lead: { lead_quality: 'warm' },
      triage_flags: [],
    };
    const baseCall = {
      id: 'call-1',
      direction: 'inbound',
      from_phone: '+19415550100',
      to_phone: '+19415550199',
      answered_by: 'ai_agent',
      duration_seconds: 60,
      recording_duration_seconds: 60,
      ai_address_validation: { inServiceArea: true, validated: true },
      transcription: 'Agent: Hi thanks for calling Waves Pest Control.\nCaller: Hi I need pest control.\nAgent: Sure what is your address?\nCaller: 123 Main St Venice FL.',
      created_at: new Date().toISOString(),
    };
    expect(stagingIneligibleReason({ ...baseCall, recording_url: null }, baseExtraction, 'lead-1', { reach: true })).toBe('ai_agent_call');
    expect(stagingIneligibleReason({ ...baseCall, recording_url: 'https://api.twilio.com/rec/RE123' }, baseExtraction, 'lead-1', { reach: true })).toBeNull();
  });

  test('call-recording-processor narrows guards to transcript-only Marin calls, skips Step 4 booking, and suppresses customer comms', () => {
    const src = fs.readFileSync(require.resolve('../services/call-recording-processor'), 'utf8');
    expect(src).toContain("const isMarinTranscriptOnlyCall = call.answered_by === 'ai_agent'");
    expect(src).toContain("&& !call.recording_url");
    expect(src).toContain("&& call.transcription_provider === RELAY_TRANSCRIPTION_PROVIDER;");
    expect(src).toContain('stageTimings.transcription_ms = 0;');
    expect(src).toContain('stageTimings.marin_transcript_reused = true;');
    expect(src).toContain('const relayLeadId = isMarinTranscriptOnlyCall ? parseRelayLeadId(call) : null;');
    expect(src).toContain('if (!isMarinTranscriptOnlyCall && voicemailLeadPath && leadId)');
    expect(src).toContain("} else if (isMarinTranscriptOnlyCall) {");
    expect(src).toContain("skippedReason: 'marin_live_handles_booking'");
    expect(src).toContain("'marin_live_handles_booking'");
    expect(src).toContain('if (!isMarinTranscriptOnlyCall && scheduledServiceId && !disputeHeldReuse && !pendingOfficeReview && !v2SmsBlocked && !holdImpliedSmsLeg)');
    expect(src).toContain("smsSkippedReason: 'marin_post_process_no_comms'");
    expect(src).toContain("beehiivResult = { skipped: 'marin_post_process_no_comms' }");
    expect(src).toContain('if (!isMarinTranscriptOnlyCall && !newsletterCandidate');
  });
});
