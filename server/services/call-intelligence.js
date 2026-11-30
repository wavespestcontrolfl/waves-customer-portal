/**
 * Call intelligence — ONE normalized, review-ready view of a processed call.
 *
 * Nothing here is a new source of truth. It reads what the pipeline already
 * persisted on call_log (the V2 extraction, the disposition, the honest
 * processing state, the diarized transcript), the call_commitments rows,
 * the human overrides stamped in metadata, and the later records the call
 * is associated with — and says, for every value, whether it was generated
 * or set by a person. The office reads this instead of the recording.
 */

const { listForCall, refreshFulfillment, buildCallOutcomes, anchorEvidence } = require('./call-commitments');
// The processor's own retry predicate (attempt cap + age window), so the
// phase below never promises a retry the sweep will not make (Codex r9 P2).
const { CALL_EXTRACTION_MAX_ATTEMPTS, EXTRACTION_RETRY_WINDOW_DAYS, SWEEP_MIN_SECONDS, sweepLengthOk } = require('../config/call-extraction-retry');
const { isInternalCallSource } = require('./voice-agent/relay-protocol');

function parseJson(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function addressText(addr) {
  if (!addr) return null;
  const parts = [addr.street_line_1, addr.street_line_2, addr.city, addr.state, addr.postal_code].filter(Boolean);
  return parts.length ? parts.join(', ') : (addr.raw_text || null);
}

// Recording recovery (recoverMissingRecentRecordings in
// call-recording-processor.js) looks a missing recording up at Twilio only
// for an answered inbound call with a Twilio call SID, over 10 s, under 7
// days old, that is not an internal call; a test pins this twin to that query.
// GATE_LIVE_CALL_BACKUP_TRANSCRIPT's live-text pass works only from that
// lookup's misses.
const LOOKUP_MIN_SECONDS = 10;
const LOOKUP_MAX_AGE_DAYS = 7;
function recordingLookupOwed(call, now = Date.now()) {
  return !!call.twilio_call_sid && call.direction === 'inbound' && call.status === 'completed' && !isInternalCallSource(call.source)
    && Number(call.duration_seconds) > LOOKUP_MIN_SECONDS
    // No creation time is never inside the window (NaN compares false).
    && now - Date.parse(call.created_at) < LOOKUP_MAX_AGE_DAYS * 864e5;
}

// The two retry lanes' state, in one place, so the panel agrees with the ops
// queue and the agent-control runs. Under the attempt cap (and, for
// extraction_failed, inside the 7-day creation window) the sweep retries a
// row from its recording, over 10 s (a retry state keeps that floor, gate on
// or off), or the masked transcript of a PAN-quarantined row after a failed
// extraction (no floor). A row with no recording and no quarantine has no
// pass scheduled: it waits on recording recovery while that still looks the
// recording up. Anything else is terminal, and only Reprocess tries again.
function retryLaneState(status, call) {
  const attempts = Number(call.extraction_attempts || 0);
  const what = status === 'no_transcription' ? 'Transcription produced nothing' : 'Extraction failed';
  if (attempts >= CALL_EXTRACTION_MAX_ATTEMPTS) {
    return { phase: 'failed', retryable: false, detail: `${what} ${attempts} times; automatic retries are exhausted — Reprocess to try again.` };
  }
  const pan = String(parseJson(call.transcription_metadata, {})?.pan_detected) === 'true';
  const recording = !!String(call.recording_url || '').trim();
  const tried = `${what} (attempt ${attempts || 1})`;
  // A recording lookup is not a scheduled pass: recovery may find the
  // recording (the sweep then retries it) or, with the live-text backup on,
  // fall back to the call's live text, or find nothing (pre-push Codex P1,
  // rounds 5 and 6). A quarantined row is never looked up.
  if (!recording && !pan && recordingLookupOwed(call)) {
    return {
      phase: 'waiting_for_recording',
      retryable: false,
      detail: `${tried}; there is no recording yet. The sweep looks for it at Twilio until the call is ${LOOKUP_MAX_AGE_DAYS} days old.`,
    };
  }
  // The first reason that applies; none = the sweep retries it.
  // Date.parse: no creation time is never "too old" (NaN compares false).
  const stop = [
    [status === 'extraction_failed' && Date.now() - Date.parse(call.created_at) > EXTRACTION_RETRY_WINDOW_DAYS * 864e5,
      `the call is older than ${EXTRACTION_RETRY_WINDOW_DAYS} days, so the sweep no longer retries it`],
    [!recording && !(status === 'extraction_failed' && pan && call.transcription != null),
      'there is no recording to retry, so the sweep does not retry it'],
    [recording && !pan && !sweepLengthOk(call), `the recording is ${SWEEP_MIN_SECONDS} seconds or less, so the sweep does not retry it`],
  ].find(([applies]) => applies);
  return stop
    ? { phase: 'failed', retryable: false, detail: `${tried}; ${stop[1]} — Reprocess to try again.` }
    : { phase: 'failed_retrying', retryable: true, detail: `${tried}; the sweep retries automatically.` };
}

// Fixed-text phases: the status alone decides. The others (queued, a held
// claim, the two retry lanes) read the row, in phaseState below.
const FIXED_PHASES = {
  processed: ['complete', null],
  voicemail: ['complete', 'Voicemail lane: no live conversation to extract from.'],
  spam: ['complete', 'Classified as spam; no lead or customer was created.'],
  customer_creation_failed: ['failed', 'The call named a real prospect but the customer record could not be saved — see the review card.'],
  lead_creation_failed: ['failed', 'The lead this call needed could not be saved — see the review card.'],
};
const RETRY_LANES = new Set(['no_transcription', 'extraction_failed']);
const orNull = (v) => v || null;

function phaseState(status, call, beatAgeMin) {
  const fixed = FIXED_PHASES[status];
  if (fixed) return { phase: fixed[0], detail: fixed[1], retryable: false };
  if (RETRY_LANES.has(status)) return retryLaneState(status, call);
  if (status === 'processing') {
    const detail = beatAgeMin == null
      ? 'A pass holds the claim.'
      : beatAgeMin > 10
        ? `A pass claimed this call but its heartbeat stopped ${beatAgeMin} min ago — the sweep will reclaim it.`
        : `A pass is working on it (last heartbeat ${beatAgeMin} min ago).`;
    return { phase: 'processing', detail, retryable: false };
  }
  if (status == null || status === 'pending') {
    const adopted = parseJson(call.metadata, {})?.adopted_recording;
    if (!call.recording_url) return { phase: 'waiting_for_recording', detail: 'No recording has arrived for this call yet.', retryable: false };
    return {
      phase: 'queued',
      detail: adopted
        ? 'An adopted recording is waiting to be processed; the transcript and extraction shown are from the previous recording until it runs.'
        : 'Recording received; the next sweep will process it.',
      retryable: false,
    };
  }
  return { phase: 'unknown', detail: `Unrecognized processing status "${status}".`, retryable: false };
}

// Honest processing state, in words an operator can act on.
function describeProcessing(call) {
  const status = orNull(call.processing_status);
  const validationErrors = parseJson(call.ai_extraction_validation_errors, null);
  const heartbeat = call.processing_heartbeat_at ? new Date(call.processing_heartbeat_at) : null;
  const started = call.processing_started_at ? new Date(call.processing_started_at) : null;
  const beatAgeMin = heartbeat ? Math.round((Date.now() - heartbeat.getTime()) / 60000) : null;
  return {
    status,
    ...phaseState(status, call, beatAgeMin),
    transcription_status: orNull(call.transcription_status),
    transcription_provider: orNull(call.transcription_provider),
    review_status: orNull(call.review_status),
    v2_extraction_status: orNull(call.v2_extraction_status),
    extraction_attempts: Number(call.extraction_attempts || 0),
    generation: call.processing_generation == null ? null : Number(call.processing_generation),
    prompt_version: orNull(call.ai_extraction_prompt_version),
    model: orNull(call.ai_extraction_model),
    started_at: started ? started.toISOString() : null,
    heartbeat_at: heartbeat ? heartbeat.toISOString() : null,
    timings: orNull(parseJson(call.metadata, {})?.processing_timings),
    validation_errors: Array.isArray(validationErrors) ? validationErrors.slice(0, 5) : null,
  };
}

function nextAction({ commitments, disposition, v2, reviewStatus }) {
  // Ordered by the deadline the queue judges: a callback card's staffed
  // (or snoozed) effective_due_at, else the stated due_at. An undated
  // callback with a staffed deadline is not "infinitely late" behind a
  // dated promise that falls after it.
  const dueMs = (c) => { const t = c.effective_due_at || c.due_at; return t ? new Date(t).getTime() : Infinity; };
  const openWaves = commitments
    .filter((c) => c.party === 'waves' && c.status === 'open' && c.human_state !== 'dismissed')
    .sort((a, b) => dueMs(a) - dueMs(b));
  if (openWaves.length) {
    const c = openWaves[0];
    const due = c.effective_due_at || c.due_at || null;
    return {
      action: c.description,
      kind: c.kind,
      owner: c.kind === 'technician_follow_up' ? 'technician' : 'office',
      due_at: due,
      due_basis: c.due_basis || (c.due_at ? 'stated' : (due ? 'staffed' : null)),
      commitment_id: c.id,
      basis: c.source === 'human' ? 'office_added' : 'detected_on_call',
    };
  }
  if (reviewStatus === 'open' || reviewStatus === 'in_progress') {
    return { action: 'Clear the review card for this call', kind: 'review', owner: 'office', due_at: null, basis: 'review_open' };
  }
  // The PERSISTED disposition is the rules layer's final word
  // (decideDisposition can override the model — a known customer's
  // complaint escalates whatever V2 recommended); the model's
  // recommendation is advisory and only fills in when nothing was stamped
  // (Codex #3738 r17 P1).
  const recommended = disposition || v2?.recommended_disposition || null;
  const map = {
    estimate_send: 'Send the estimate',
    callback_task_created: 'Call the customer back',
    complaint_escalated: 'Owner follow-up on the complaint',
    cancellation_processed: 'Confirm the cancellation or reschedule was applied',
    lead_response_flow_triggered: 'Watch the lead-response follow-up',
  };
  if (recommended && map[recommended]) {
    return { action: map[recommended], kind: recommended, owner: recommended === 'complaint_escalated' ? 'owner' : 'office', due_at: null, basis: disposition ? 'disposition' : 'recommended_disposition' };
  }
  return null;
}

// The call sound check's record (services/call-sound-check.js, metadata.sound_check) as the panel shows it. A record
// for a recording the call no longer holds describes other audio, so it reads as absent. The spend, the token usage
// and the recording digest stay out: the panel shows what the model heard, not what it cost.
function soundCheckView(meta, call) {
  const rec = meta?.sound_check;
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  const { recordingKey } = require('./call-sound-check');
  if (!call.recording_url || rec.recording_key !== recordingKey(call.recording_url)) return null;
  const status = ['done', 'failed', 'skipped', 'started'].includes(rec.status) ? rec.status : null;
  if (!status) return null;
  const view = { status, reason: status === 'failed' || status === 'skipped' ? String(rec.reason || '') || null : null, at: rec.at || null };
  if (status !== 'done') return view;
  const note = rec.note && typeof rec.note === 'object' ? rec.note : {};
  if (note.no_conversation) return { ...view, no_conversation: true };
  return { ...view, no_conversation: false, ...soundNoteFields(note), model: typeof rec.model === 'string' ? rec.model : null };
}

// Recording-bound advisory view of targeted audio spelling recovery
// (services/call-sound-check.js, metadata.sound_check_recovery). Drops spend,
// token counts, and recording digests; hides stale records if the recording changed.
function soundCheckRecoveryView(meta, call) {
  const rec = meta?.sound_check_recovery;
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  const { recordingKey } = require('./call-sound-check');
  if (!call.recording_url || rec.recording_key !== recordingKey(`spelling:${call.recording_url}`)) return null;
  if (rec.status !== 'done') return null;
  const note = rec.note && typeof rec.note === 'object' ? rec.note : null;
  if (!note) return null;
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    status: 'done',
    at: rec.at || null,
    no_spelling_heard: note.no_spelling_heard === true,
    spelled_email_note: text(note.spelled_email_note),
    spelled_street_note: text(note.spelled_street_note),
    confidence: ['high', 'medium', 'low'].includes(note.confidence) ? note.confidence : null,
    advisory_only: true,
  };
}

// A done note's findings. A value of the wrong type reads as unknown (null), never as a finding.
function soundNoteFields(note) {
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const flag = (v) => (typeof v === 'boolean' ? v : null);
  const claim = note.risky_claim && typeof note.risky_claim === 'object' ? note.risky_claim : {};
  return {
    caller_tone_start: text(note.caller_tone_start),
    caller_tone_end: text(note.caller_tone_end),
    caller_upset: flag(note.caller_upset),
    talk_over_count: Number.isInteger(note.talk_over_count) ? note.talk_over_count : null,
    agent_sounded_rushed: flag(note.agent_sounded_rushed),
    risky_claim: claim.flag === true ? { flag: true, what: text(claim.what) } : { flag: flag(claim.flag), what: null },
  };
}

/**
 * Pure. `call` is the call_log row (with customers join fields optional);
 * `commitments` are normalized rows; `outcomes` is buildCallOutcomes' shape.
 */
function buildCallIntelligence({ call, commitments = [], outcomes = null }) {
  // Only a VALID V2 is intelligence. The processor keeps a schema- or
  // normalization-rejected candidate in ai_extraction_enriched for audit
  // and refuses to act on it; the panel must not present it as fact either
  // (Codex r10 P1) — its validation errors show under processing instead.
  const v2 = call.v2_extraction_status === 'valid' ? parseJson(call.ai_extraction_enriched, null) : null;
  // V2 + the transcript only, never the legacy V1 extraction (AGENTS.md:
  // downstream composers read v2 + raw transcript, never v1). When V2 is
  // absent or rejected the field is honestly empty — Codex #3738 r8 P1.
  const meta = parseJson(call.metadata, {}) || {};
  const structured = parseJson(call.transcript_structured, null);
  const segments = Array.isArray(structured?.segments)
    ? structured.segments.map((s, i) => ({
      index: Number.isFinite(Number(s.index)) ? Number(s.index) : i,
      speaker: s.speaker ?? null,
      start_ms: s.start_ms ?? null,
      end_ms: s.end_ms ?? null,
      text: s.text ?? '',
    }))
    : null;
  const sr = v2?.service_request || {};
  const sched = v2?.scheduling || {};
  const sal = v2?.sentiment_and_lead || {};
  const caller = v2?.caller || {};
  const property = v2?.property || {};
  const override = meta.customer_link_override || null;

  const evidence = anchorEvidence(v2?.evidence || [], { segments, transcript: call.transcription || '' });

  const quoteType = (() => {
    if (sr.quoted_price_usd == null) return null;
    if (sr.service_intent === 'recurring_membership_inquiry' || sr.waveguard_tier_mentioned) return 'recurring_plan_price_discussed';
    if (sr.quote_promised) return 'estimate_to_follow';
    return 'price_mentioned_on_call';
  })();

  return {
    call_id: call.id,
    twilio_call_sid: call.twilio_call_sid || null,
    direction: call.direction || null,
    started_at: call.created_at || null,
    duration_seconds: call.duration_seconds ?? null,
    // V2 only: call_summary / lead_quality / sentiment on call_log are the
    // processor's V1 columns, and composers never read V1 (AGENTS.md;
    // Codex #3738 r14 P1) — an absent or rejected V2 reads as empty.
    summary: v2?.meta?.call_summary || null,
    outcome: {
      disposition: call.disposition || null,
      recommended_disposition: v2?.recommended_disposition || null,
      call_nature: v2?.call_nature || null,
      lead_quality: sal.lead_quality || null,
      sentiment: sal.sentiment || null,
      is_voicemail: v2?.meta?.is_voicemail ?? null,
      is_spam: v2?.meta?.is_spam ?? null,
      language: v2?.language || null,
    },
    intent: {
      primary_service_category: sr.primary_service_category || null,
      secondary_categories: Array.isArray(sr.secondary_categories) ? sr.secondary_categories : [],
      specific_service_name: sr.specific_service_name || null,
      service_intent: sr.service_intent || null,
      urgency: sr.urgency || null,
      pests_observed: Array.isArray(sr.pests_observed) ? sr.pests_observed.map((p) => p?.pest_type).filter(Boolean) : [],
    },
    caller: {
      name: caller.name_full || [caller.first_name, caller.last_name].filter(Boolean).join(' ') || null,
      relationship_to_property: caller.relationship_to_property || null,
      phone_source: caller.phone_source || null,
      preferred_contact_method: caller.preferred_contact_method || null,
      customer_status: v2?.customer_history?.status || null,
      email_captured: !!caller.email,
      // caller_id_disclaimed / phone_note (schema 1.14.0) — the caller said
      // the ANI isn't theirs; see callback_number_needed (triage_flags).
      caller_id_disclaimed: caller.caller_id_disclaimed ?? null,
      phone_note: caller.phone_note || null,
    },
    property: {
      address: addressText(property.service_address) || null,
      property_type: property.property_type || null,
      hoa_community: property.hoa_community_flag ?? null,
      pets_on_property: property.pets_on_property?.present ?? null,
      pet_notes: property.pets_on_property?.species_notes || null,
      additional_properties: Array.isArray(property.additional_properties) ? property.additional_properties.length : 0,
    },
    appointment: {
      status: sched.status || null,
      confirmed_start_at: sched.confirmed_start_at || null,
      agent_committed_booking: sched.agent_committed_booking ?? null,
      requested_range: sched.requested_date_range_start || sched.requested_date_range_end
        ? { start: sched.requested_date_range_start || null, end: sched.requested_date_range_end || null }
        : null,
      preferred_time_of_day: sched.preferred_time_of_day || null,
      notes: sched.scheduling_notes_raw || null,
    },
    prices: {
      quoted_price_usd: sr.quoted_price_usd ?? null,
      price: sr.price || null,
      // Every distinct price stated on the call (schema 1.13.0, codex #4722
      // r1 P2) — `price` above stays the single primary entry for existing
      // readers; `list` is additive, for a call that quoted more than one.
      list: Array.isArray(sr.prices) ? sr.prices : [],
      quote_type: quoteType,
      quote_requested: sr.quote_requested ?? null,
      quote_promised: sr.quote_promised ?? null,
      waveguard_tier_mentioned: sr.waveguard_tier_mentioned || null,
    },
    objections: Array.isArray(sal.objections_raised) ? sal.objections_raised : [],
    buying_signals: Array.isArray(sal.buying_signals) ? sal.buying_signals : [],
    triage_flags: Array.isArray(v2?.triage_flags) ? v2.triage_flags : [],
    confidence: v2?.confidence || null,
    evidence,
    commitments,
    next_action: nextAction({ commitments, disposition: call.disposition, v2, reviewStatus: call.review_status }),
    outcomes,
    links: {
      customer_id: call.customer_id || null,
      customer_name: [call.first_name, call.last_name].filter(Boolean).join(' ') || null,
      lead_id: meta.lead_id || null,
      customer_link: override
        ? { source: 'human', customer_id: override.customer_id ?? null, by: override.by || null, at: override.at || null, previous_customer_id: override.previous_customer_id ?? null }
        : { source: call.customer_id ? 'generated' : 'none', customer_id: call.customer_id || null },
    },
    recordings: {
      current: call.recording_sid || null,
      duration_seconds: call.recording_duration_seconds ?? null,
      additional: Array.isArray(meta.additional_recordings) ? meta.additional_recordings : [],
      superseded: Array.isArray(meta.superseded_recordings) ? meta.superseded_recordings : [],
    },
    processing: describeProcessing(call),
    // The only route (GET /calls/:id/intelligence) is admin-only, as this judges how staff sounded.
    sound_check: soundCheckView(meta, call),
    sound_check_recovery: soundCheckRecoveryView(meta, call),
    transcript_segments: segments,
    schema: {
      extraction_schema_version: v2?.meta?.schema_version || null,
      commitments_extractor_version: commitments.find((c) => c.extractor_version)?.extractor_version || null,
    },
  };
}

// Loader for the admin route: refreshes fulfillment on open AI rows first so
// "was the promise kept" is answered from records, then builds the view.
async function loadCallIntelligence(conn, callId) {
  const call = await conn('call_log')
    .where('call_log.id', callId)
    .leftJoin('customers', 'call_log.customer_id', 'customers.id')
    .select('call_log.*', 'customers.first_name', 'customers.last_name')
    .first();
  if (!call) return null;
  // Off gate: nothing is written — the rows show their last persisted
  // state; fulfillment is refreshed only while the feature is on.
  const { isEnabled } = require('../config/feature-gates');
  if (isEnabled('callCommitments')) await refreshFulfillment(conn, call.id, call);
  // This call's undated callback cards get their staffed deadline here, the
  // same scoped initialization the staff queue performs (no-op gate off).
  await require('./callback-cards').prepareCallbackCards(conn, { callId: call.id });
  const [commitments, outcomes] = await Promise.all([
    listForCall(conn, call.id),
    buildCallOutcomes(conn, call),
  ]);
  return buildCallIntelligence({ call, commitments, outcomes });
}

module.exports = { buildCallIntelligence, describeProcessing, loadCallIntelligence, nextAction, soundCheckView, soundCheckRecoveryView };
