/**
 * Lane runtime policies — what the agent-control plane expects of each AI
 * lane at run time: how it may fail over (FALLBACK_CLASS), what it touches
 * (SIDE_EFFECT_CLASS), which ledger records it, how long it should take and
 * when silence or slowness becomes an alert.
 *
 * Keyed by the model-switchboard LANES id (server/services/model-switchboard.js
 * is the audited call-site map; tests/agent-control-taxonomy.test.js fails
 * when a lane appears there without an entry here, or here without a lane
 * there). The switchboard says WHICH MODEL runs a lane; this file says HOW
 * the run is supervised. Classification rationale per lane is in the PR body
 * (S1 lane-classification table).
 *
 * `ledger`:
 *   call         text / vision calls through the llm adapters — one row per call
 *   session      Anthropic Managed Agents — one row per session
 *   unrecordable no per-call row today; `unrecordable_reason` says why
 *                (audio | embedding | image | video | search | direct_sdk —
 *                the site calls the provider SDK directly, bypassing the
 *                adapters; unrecordable until it is migrated)
 * `expected_cadence`: 'event' = candidate-driven, no silence alarm;
 *   hourly / daily / weekly = a cron lane that alarms when it goes quiet.
 *   Set only where the tick UNCONDITIONALLY calls the model; a queue worker,
 *   candidate scan or cached/weekly-guarded refresh that can legitimately
 *   make no call stays 'event' (Codex r8 on PR #3793).
 * `maturity`: only where the lane's own code makes it obvious (an approval
 *   queue = M2, a shadow-only lane = M0, auto-apply with an audit trail = M3).
 *
 * Invariants (tested): stall_after_ms >= 2 x heartbeat_interval_ms,
 * hard_timeout_ms >= expected_duration_ms and hard_timeout_ms >= stall_after_ms
 * for every merged policy.
 */

const LEDGER = Object.freeze(['call', 'session', 'unrecordable']);
const UNRECORDABLE_REASON = Object.freeze(['audio', 'embedding', 'image', 'video', 'search', 'direct_sdk', 'no_call_site']);
const CADENCE = Object.freeze(['hourly', 'daily', 'weekly', 'event']);

const DEFAULT_RUNTIME = Object.freeze({
  expected_duration_ms: 60_000,
  heartbeat_interval_ms: 30_000,
  stall_after_ms: 300_000,
  hard_timeout_ms: 1_800_000,
  no_progress_after_ms: 600_000,
  expected_cadence: 'event',
  human_wait_alert_ms: 172_800_000, // 48 h
  fallback_class: 'interactive',
  eval_family: null,
  maturity: null,
  workflow_id: null,
  // null = no cap yet (cost arrives in a later PR)
  budget: Object.freeze({ max_steps: 50, max_tool_calls: 100, max_retries: 2, max_cost_usd: null }),
});

// Long-running shapes shared by several lanes below. Plain data, spread into
// the entry so the merged policy stays flat.
const LONG_BATCH = { expected_duration_ms: 600_000, stall_after_ms: 900_000, hard_timeout_ms: 3_600_000 };
const CALL_PIPELINE = { expected_duration_ms: 300_000, stall_after_ms: 600_000 };
const AGENT_SESSION = {
  expected_duration_ms: 900_000, heartbeat_interval_ms: 60_000, stall_after_ms: 900_000,
  hard_timeout_ms: 3_600_000, no_progress_after_ms: 900_000,
  budget: { max_steps: 200, max_tool_calls: 400, max_retries: 1 },
};

const LANE_RUNTIME = {
  // ── SMS & messaging ──
  // customer_visible + M3 (Codex r23): classified by the worst-case path — with GATE_SMS_AUTO_SEND on, an intent promoted to auto_send hands
  // the drafted reply to maybeAutoSend() and it reaches the customer with no human step (deliveredAs 'auto_sent', judge-covered). Gate off = shadow rows.
  sms_draft: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M3' },
  sms_save_sale: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'high_stakes_copy', maturity: 'M3' },
  // M2 (Codex r20): both return text the comms client installs into the editable body; sending is the operator's separate action.
  sms_tone: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M2' },
  sms_suggest: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M2' },
  sms_rich_ai_draft: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M1' },
  sms_rich_lead_draft: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M1' },
  estimate_followup: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M0' },
  // workflow_id = the cron job (scheduler.js runExclusive name) whose body IS this lane's run — the module names the lane on its calls — so job_health rows read with the lane's long-batch policy, not the 1-min default (Codex r3). Lanes served by two jobs (sms_pathology: classify + propose; sealed_eval: seal + autorun) or one job serving two lanes (sms-draft-canary) stay unmapped until the S5 cron wrap registers the job per run.
  'sms-commitment-fulfillment': { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'compliance_check', maturity: 'M3', workflow_id: 'sms-commitment-fulfillment', ...LONG_BATCH },
  // Thread close runs inside SMS intake and the fulfillment revalidation, so it owns no job of its own (no workflow_id).
  'sms-commitment-thread-close': { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'compliance_check', maturity: 'M3', ...LONG_BATCH },
  // PROMISE_CONTACT_CHECK: a 15-minute tick reads open Waves "other" call promises and, on a grounded model verdict, closes one in the ledger (internal_write; no customer message). Cadence stays 'event': a tick with no candidate makes no call.
  'call-commitment-contact-check': { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'compliance_check', maturity: 'M3', workflow_id: 'call-commitment-contact-check', ...LONG_BATCH },
  'call-promise-later-text-check': { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'compliance_check', maturity: 'M3', ...LONG_BATCH },
  'sms-operational-actions': { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'structured_extraction', maturity: 'M3', workflow_id: 'sms-operational-actions', ...LONG_BATCH },
  // Its own lane (it keeps the highStakes model) and its own job: runAccessCodeNet
  // takes the access-code-net lock in access-code-capture.js.
  'access-code-capture': { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'structured_extraction', maturity: 'M3', workflow_id: 'access-code-net', ...LONG_BATCH },
  // Email asks + staff promises (PR 1, 2026-09-29) — same shape as the SMS
  // lane above, minus workflow_id/LONG_BATCH: it does not (yet) join the
  // Control-center job-health mapping (LANE_RUNTIME's own workflow_id set is
  // closed and asserted exhaustively by agent-control-run-index.test.js).
  'email-operational-actions': { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'structured_extraction', maturity: 'M0' },
  sms_intent: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'classification' },
  // test answers to foreign-language texts, stored in sms_translation_trials and never sent
  sms_translation: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'structured_extraction' },
  // Its verdict authorizes an automatic customer send (tech-voice review asks).
  review_ask_fact_check: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'compliance_check', maturity: 'M3' },
  // Its verdict holds or stops a customer send (tech-voice review asks).
  review_ask_repeat_check: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'compliance_check', maturity: 'M3' },
  // Wrap-up 5-option AI middle-line rewriter (GATE_VISIT_FOLLOWUP_AI_REWRITE): drafts suggestions for staff; never sends directly.
  review_wrapup_ai: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M2' },
  // Inbound praise classifier (GATE_REVIEW_PRAISE_CARD): surfaces a 1-tap approval card for staff; never sends automatically.
  review_praise_classifier: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'classification', maturity: 'M2' },
  sms_service_identity: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'classification' },
  // offline: one bounded Anthropic call; a miss returns null so the durable
  // queue retries later — no cross-provider chain, no deterministic answer.
  contact_correction: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction', maturity: 'M3' },
  sms_pathology: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification', ...LONG_BATCH },
  sms_verifier: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'compliance_check' },
  // offline, not measurement: the nightly judge goes through createDeepMessage,
  // which deliberately falls back to the OpenAI leg and records who judged.
  shadow_judge: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check', maturity: 'M0', workflow_id: 'shadow-judge', ...LONG_BATCH },
  // event, not daily: the distiller skips when a profile is pending or no new
  // corpus exists, and the sealed exam returns already_examined once the
  // current prompt/profile has been scored — healthy lanes that stay quiet.
  // M3: a profile that passes its deterministic checks is approved by
  // auto_distiller and made live without a human (audit-logged).
  voice_profile: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: null, maturity: 'M3', workflow_id: 'voice-profile-distiller', ...LONG_BATCH },
  sealed_eval: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'measurement', eval_family: 'routine_copy', ...LONG_BATCH },
  quarantine_arbiter: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'transcription_contact' },
  // Route canaries: one tiny probe per draft route at boot + every 6h; the
  // answer IS the measurement (a substitute provider would hide the outage
  // it exists to catch). Alerts = admin bell + internal SMS to the owner.
  sms_canary_default: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'measurement', eval_family: null, expected_cadence: 'daily', expected_duration_ms: 15_000 },
  sms_canary_save_sale: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'measurement', eval_family: null, expected_cadence: 'daily', expected_duration_ms: 15_000 },

  // ── Calls ──
  call_extraction: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'structured_extraction', maturity: 'M0', ...CALL_PIPELINE },
  // call: the V1 backup (Claude, then OpenAI) runs through the dispatcher and records a row per
  // leg under this lane; the Gemini primary is still a raw fetch, unrecorded, so the lane's cost reads low.
  // offline (Codex r16): the background call pipeline queues and retries it.
  call_extraction_v1: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction', ...CALL_PIPELINE },
  transcription: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'audio', fallback_class: 'interactive', eval_family: 'transcription_contact', ...CALL_PIPELINE },
  // direct_sdk (Codex r15): transcript relabeling is a raw Gemini / OpenAI fetch in call-recording-processor.js.
  // offline (Codex r16): one provider with no cross-provider answer, retried by the background call pipeline.
  transcript_label: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'direct_sdk', fallback_class: 'offline', eval_family: 'transcription_contact', ...CALL_PIPELINE },
  // interactive: Google first, OpenAI when it fails (call-contact-pass.js).
  contact_pass: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'audio', fallback_class: 'interactive', eval_family: 'transcription_contact', ...CALL_PIPELINE },
  // Early call summary (GATE_CALL_EARLY_SUMMARY): one Haiku summary of the live text when the call ends, saved on the call's metadata for the Calls tab; nothing is sent.
  live_call_early_summary: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'routine_copy', expected_duration_ms: 8_000, stall_after_ms: 60_000, hard_timeout_ms: 60_000 },
  call_self_audit: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check', workflow_id: 'call-self-audit', ...LONG_BATCH },
  call_incidents: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification', workflow_id: 'call-incidents-adjudicate', ...LONG_BATCH },
  live_call_assist: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction', expected_duration_ms: 5_000, stall_after_ms: 60_000, hard_timeout_ms: 60_000 },
  lead_synopsis: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction' },
  // One FLAGSHIP pass per processed call, after finalization (dark behind GATE_CALL_COMMITMENTS);
  // no cross-provider answer — a miss records no commitment rows.
  // Live-call upset check (GATE_LIVE_CALL_UPSET_ALERT): one Haiku read of the last two minutes, at most 8 per call; a miss is no alert.
  live_call_upset: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification', expected_duration_ms: 5_000, stall_after_ms: 60_000, hard_timeout_ms: 60_000 },
  // Call sound check (GATE_CALL_SOUND_CHECK): one Gemini listen per newly processed call recording; the answer is a note on the call.
  // offline: no second provider hears audio; a miss leaves the call without a note.
  call_sound_check: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification', expected_duration_ms: 30_000, stall_after_ms: 150_000, hard_timeout_ms: 150_000 },
  // Bait stations planned from a county photo (GATE_STATION_AI_PLACEMENT): one Gemini batch call per home, answered within a day.
  // offline: no second reader; a miss leaves the map blank and tells the office.
  station_placement: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification' },
  call_commitments: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction' },
  // The hourly cron only verifies follow-ups (no model call); the model runs
  // per scored call and for the weekly recommendation — candidate-driven.
  // call (2026-09-26): csr_coach, signal_detector, retention_drafts, ads_advisor and wiki_qa had moved onto the adapter
  // and now pass laneId; wdo_history and tax_advisor wrap their direct SDK call in ledgerCall. All were direct_sdk after
  // the Codex r12 sweep; expense_categorize left that list in #3821.
  // offline (Codex r14): lead_synopsis, address_recovery and tech_dictation each
  // run one provider and degrade to null / a review path / typed notes — no cross-provider answer. lead_synopsis wraps its direct SDK call in ledgerCall.
  // contact_dictation rides dispatchWithFallback (Gemini -> OpenAI) with laneId: 'contact_dictation' (interactive fallback);
  // address_recovery is still a raw Gemini fetch (address-validation/recovery.js).
  csr_coach: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: null },
  // Spoken staff notes (GATE_CALL_SPOKEN_NOTES): one Haiku read per finished live call that has a trigger phrase on the staff side; a miss saves nothing.
  live_call_spoken_notes: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction', expected_duration_ms: 5_000, stall_after_ms: 60_000, hard_timeout_ms: 60_000 },
  contact_dictation: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'transcription_contact' },
  address_recovery: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'direct_sdk', fallback_class: 'offline', eval_family: 'structured_extraction' },
  tech_dictation: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'audio', fallback_class: 'offline', eval_family: 'transcription_contact' },
  social_video_words: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'audio', fallback_class: 'offline', eval_family: 'transcription_contact' },
  // Speech to text for Fast Complete voice fill: one provider, no stored output (the words live only inside the request).
  voice_fill_transcription: { side_effect_class: 'draft_for_human', ledger: 'unrecordable', unrecordable_reason: 'audio', fallback_class: 'offline', eval_family: 'transcription_contact' },
  // Optional staff dictation cleanup (GATE_DICTATION_CLEANUP): direct OpenAI Responses call with store:false, fails open to raw transcript.
  dictation_cleanup: { side_effect_class: 'draft_for_human', ledger: 'unrecordable', unrecordable_reason: 'direct_sdk', fallback_class: 'offline', eval_family: 'transcription_contact' },
  parse_when: { side_effect_class: 'read_only', ledger: 'call', fallback_class: 'interactive', eval_family: 'structured_extraction' },

  // ── Voice AI agent ──
  // offline: streams from Anthropic only with a canned spoken error — no second provider (Codex r12).
  // direct_sdk: both relay implementations stream through the Anthropic SDK, not llm/call.js (Codex r14).
  // M3 (Codex r19): replies go straight to the caller mid-call; the ordered transcript is written back to call_log on close.
  // ledger 'call': relay-conversation.js records each finished model round through recordStreamedMessage (the stream itself stays outside ledgerCall).
  voice_relay: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'offline', eval_family: 'high_stakes_copy', maturity: 'M3', expected_duration_ms: 15_000, stall_after_ms: 60_000, hard_timeout_ms: 900_000 },
  // Same runtime shape as voice_relay: streams via Anthropic SDK and records
  // every finished or failed round via recordStreamedMessage.
  voice_relay_collections: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'offline', eval_family: 'high_stakes_copy', maturity: 'M3', expected_duration_ms: 15_000, stall_after_ms: 60_000, hard_timeout_ms: 900_000 },
  // Optional manual replay judge: no business writes; ordinary call ledger
  // remains available. Event cadence avoids expected silence alarms.
  voice_relay_judge: { side_effect_class: 'read_only', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check', ...LONG_BATCH },

  // ── Photos & property ──
  // direct_sdk: the photo lanes call Anthropic directly and Gemini over raw HTTP, not llm/call.js (Codex r13);
  // property_trio and turf OCR do the same for every provider arm (Codex r14);
  // treatment_zone (raw Gemini fetch + anthropic.messages.create), lawn_quality_gate (new Anthropic()), the three
  // lawn-diagnostic stages (raw Gemini / OpenAI fetches + the SDK) are direct_sdk too (Codex r15).
  // offline (Codex r15): the pest / lawn / tree-shrub fetches and treatment_zone's Gemini attempts carry no AbortSignal,
  // so a stalled provider hangs the request past any interactive hard timeout — same condition as chart_builder_image.
  // M3 (Codex r19): pest_id persists pest_identifications and returns the teaser + claim token with no staff review; tree_shrub
  // scores with autoConfirm=true and marks its photos customer-visible on completion.
  // pest_id, lawn_assess and tree_shrub record every Gemini and Claude/OpenAI rung via ledgerCall / dispatch.
  pest_id: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'offline', eval_family: 'vision_id', maturity: 'M3' },
  // M3 (Codex r20): the public analyzer's fallback path converts analyzePhoto() into report findings it persists and teases without staff review.
  lawn_assess: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'offline', eval_family: 'vision_id', maturity: 'M3' },
  lawn_visit_assessment: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'vision_id', maturity: 'M2' },
  // GATE_LAWN_PAIRED_RECHECK (dark, owner ruling 2026-09-29 round 3b): one background call per visit after the memory freezes;
  // a closed-enum verdict is written into the frozen visit memory and read by the progress engine (no customer text); a miss writes nothing and never fails a render.
  lawn_paired_recheck: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'vision_id' },
  // GATE_TS_WATCH_LIST (dark): the T&S sheet's watch-signal read, keys only, shown to the technician and
  // never to a customer; Gemini -> OpenAI in-request with a hard 20 s bound, a miss shows the sheet no read.
  ts_watch_signals: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'vision_id' },
  // Owner ruling 2026-09-29: the gated Fable name tie-break (GATE_LAWN_ASSESSMENT_REFEREE, dark). One extra ledger row
  // per call, inside the same technician-reviewed visit as lawn_visit_assessment; a miss leaves Gemini's read standing.
  lawn_assessment_referee: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'vision_id', maturity: 'M2' },
  tree_shrub: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'offline', eval_family: 'vision_id', maturity: 'M3' },
  // Plant photo ID (owner ruling 2026-09-28): the plant engine's Gemini -> Sol ladder through the llm
  // adapters (one ledger row per call), running in-request with a hard timeout (interactive, never queued).
  plant_id: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'vision_id' },
  plant_id_app: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'vision_id' },
  pest_id_app: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'vision_id' },
  // SMS scheduling decide step (GATE_SMS_SCHEDULING_DECIDE, dark): shadow only — reads a customer's reply to a
  // recorded offer and records what it would book in sms_offer_decisions. Never a send, move or booking; a miss
  // records an error row and the text stays with staff. No queue, no fallback provider.
  // report_ask: a public, token-scoped customer Q&A; the answer reaches the customer with no human step (a miss answers with the fixed-rule text), screened by the report copy guards.
  report_ask: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'service_report', maturity: 'M3', expected_duration_ms: 8_000, heartbeat_interval_ms: 4_000, stall_after_ms: 16_000, hard_timeout_ms: 20_000, no_progress_after_ms: 16_000 },
  sms_scheduling_decide: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification', maturity: 'M0' },
  // Auto-dispatch move proofreader (owner 2026-10-09): reads the customer
  // record and answers allow / hold / unknown on one planned move. It writes
  // nothing and moves nothing; today only the replay script calls it.
  auto_dispatch_proofreader: { side_effect_class: 'read_only', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check', maturity: 'M0' },
  // TypeSafe Jev typed decisions (GATE_TYPED_DECISIONS, dark): shadow-only yes/no/choice answers recorded for review,
  // never customer-visible and never a send. A miss leaves each caller on its existing path; no queue, no fallback provider.
  typed_decisions: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification', maturity: 'M0' },
  // The same packages on Cloudflare Clef (GATE_TYPED_DECISIONS_CLEF, dark): shadow-only, same rules as typed_decisions.
  typed_decisions_clef: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification', maturity: 'M0' },
  treatment_zone: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'direct_sdk', fallback_class: 'offline', eval_family: 'property_measurement' },
  social_video_pictures: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'offline', eval_family: 'vision_id' },
  // offline (Codex r18): the caption ladder passes no timeoutMs, so a stalled first Gemini rung never reaches either fallback.
  tech_caption_vision: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'offline', eval_family: 'vision_id' },
  // offline (Codex r17): satellite's parallel image fetches and turf OCR's Gemini leg carry no AbortSignal, and the OCR reading
  // is a background enrichment left pending for a later retry — neither can honour an interactive hard timeout.
  satellite: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'property_measurement', expected_duration_ms: 120_000 },
  property_trio: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'direct_sdk', fallback_class: 'interactive', eval_family: 'property_measurement', expected_duration_ms: 120_000 },
  property_v2_vision: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'property_measurement', expected_duration_ms: 120_000 },
  turf_ocr: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'direct_sdk', fallback_class: 'offline', eval_family: 'vision_id' },
  // draft_for_human + M2 (Codex r20): /photo-analysis/draft installs summary + captions into the tech's editable completion state; the later completion submits them.
  photo_scoring: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'vision_id', maturity: 'M2' },
  // read_only + interactive: tech-facing 1-tap photo ID (pest/weed/label/gate code) with deterministic protocols.json lookup; 25s timeoutMs via dispatchWithFallback, stores nothing.
  tech_snap_id: { side_effect_class: 'read_only', ledger: 'call', fallback_class: 'interactive', eval_family: 'vision_id' },
  // Payday truck photo check (tech-truck-photo-check.js, Scorecard PR 4, dark: GATE_TECH_TRUCK_PHOTO_CHECK): saves a
  // pass/fail verdict that feeds the monthly scorecard; the owner can override it on appeal, so internal_write.
  truck_photo_check: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'vision_id' },
  // Estimate walkthrough photo AI caption drafts (estimate-walkthrough-ai.js, dark: GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI):
  // writes unreviewed AI drafts (reviewed_at = null) that cannot publish until admin edits or marks reviewed.
  estimate_walkthrough_photos: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'vision_id', maturity: 'M2' },
  // offline + M3 (Codex r22): sweepUnscoredOutcomes is a scheduled batch that retries a pair up to 3 attempts, then applies the verdict,
  // score, attempt count and terminal stamp to treatment_outcomes with no human step.
  vision_delta: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'vision_id', maturity: 'M3' },
  // offline (Codex r16): lawn_quality_gate fails open on a miss and lawn_challenge falls to the caller's symptom downgrade — one Anthropic request each, no second provider.
  lawn_quality_gate: { side_effect_class: 'read_only', ledger: 'call', fallback_class: 'offline', eval_family: 'vision_id' },
  // offline (Codex r17): runPerception / runWriter await unbounded raw Gemini + OpenAI fetches before either fallback can run.
  // Still unrecordable (#4884): only the Anthropic rungs record — runDiagnosis (legacy single-call rung) here and
  // runNarrative (writer fallback) for lawn_diag_writer, via ledgerCall — while each lane's primary is a raw
  // Gemini / OpenAI fetch outside the adapters. Marking them 'call' would read the unrecorded primary traffic as a
  // silent lane.
  // 2026-10-29: runPerception's OpenAI backup (on a Gemini miss) runs through dispatch() and records under this
  // lane; the Gemini primary is still the raw fetch, so the lane stays unrecordable.
  lawn_diag_vision: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'direct_sdk', fallback_class: 'offline', eval_family: 'vision_id' },
  // Lawn assessment cards (lawn-cards/, dark: GATE_LAWN_ASSESSMENT_CARDS): saved for staff, who review, edit and send.
  lawn_assessment_cards: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'offline', eval_family: 'vision_id', maturity: 'M2' },
  lawn_challenge: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check' },
  // M3 (Codex r19): the public lawn analyzer persists customer_summary and returns the teaser without staff review.
  // Both runWriter (OpenAI primary) and runNarrative (Claude fallback) record via ledgerCall under lawn_diag_writer.
  lawn_diag_writer: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'offline', eval_family: 'service_report', maturity: 'M3' },
  // direct_sdk + offline (Codex r18): the WDO treatment-photo path in admin-projects.js is one anthropic.messages.create with no fallback.
  // Both sites (brief + treatment-photo read) ride dispatchWithFallback, so the
  // adapters record them; the direct_sdk mark was stale (S2c follow-up).
  wdo_project_brief: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: null },
  // internal_write: a project-scoped lookup persists the answer to projects.wdo_history (admin-projects.js) — Codex r9.
  wdo_history: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'retrieval_qa' },

  // ── Estimates & sales ──
  // direct_sdk (Codex r17): lead-triage.js's Claude fallback is new Anthropic().messages.create — an OpenAI outage would record only the miss.
  lead_triage: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'classification' },
  // customer_visible + M3 (Codex r17): the public estimate ask handler returns the answer straight to the customer and audit-logs it.
  // direct_sdk (Codex r18): answerWithAnthropic builds its own client after an OpenAI miss.
  estimate_assistant: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'retrieval_qa', maturity: 'M3' },
  estimator_sms_signal: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'classification' },
  sms_solicitation: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'classification' },
  // internal_write: a texted service request becomes a lead row + one admin bell (sms-lead-extraction.js); nothing is sent.
  sms_lead_extraction: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction' },
  // draft_for_human + M2 (Codex r22): the composed intent is priced deterministically by draft-builder into an estimate draft nobody sends until an operator reviews it.
  intent_composer: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'structured_extraction', maturity: 'M2', expected_duration_ms: 120_000 },
  // M2 (Codex r20): persists the brief + an unpriced, disabled estimate scaffold; the operator prices, enables and sends.
  commercial_proposal: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'high_stakes_copy', maturity: 'M2' },
  churn_classify: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'classification' },

  // ── Service reports ──
  // draft_for_human + M2 (Codex r19): /generate-report copy lands in the tech's editable notes and reaches the customer only through the later completion action.
  report_copy: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'service_report', maturity: 'M2' },
  // Its verdict rejects a lawn report draft the technician has not read yet
  // (it never sends anything; an unavailable check accepts the draft).
  lawn_draft_timing_check: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'compliance_check', maturity: 'M2' },
  // M3 (Codex r21): buildTreatmentNarrative runs on report read with no staff step and caches the copy in service_report_ai_summaries.
  treatment_narrative: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'service_report', maturity: 'M3' },
  lawn_tech_paragraph: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'service_report', maturity: 'M2' },
  ts_tech_paragraph: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'service_report', maturity: 'M2' },
  rodent_narrative: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'service_report' },
  // M2 (Codex r20): both admin-projects AI-write endpoints return copy into the editable Recommendations field; delivery is a separate admin action.
  project_report: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'service_report', maturity: 'M2' },
  // M3: admin-dispatch completion auto-generates the recap when the tech supplies none, persists it in structured_notes and
  // sends it in the customer completion SMS with no approval step (Codex r15).
  completion_recap: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'service_report', maturity: 'M3' },
  // The technician's own note, tidied (report-own-note-writer.js): the sheet
  // shows the text and the technician reads it before Complete & send, so it
  // drafts for a human like report_copy.
  report_own_note: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'service_report', maturity: 'M2' },
  lawn_visit_narratives: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'service_report' },
  // GATE_FAST_COMPLETE_REPORT: reads where the technician treated and the
  // pests they named from their own note, each fact quoted word for word;
  // the sheet shows what was heard and the technician sends it with the
  // completion, so it drafts for a human like report_copy.
  visit_voice_facts: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'structured_extraction', maturity: 'M0' },
  visit_lane_facts: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'structured_extraction', maturity: 'M0' },
  visit_typed_facts: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'structured_extraction', maturity: 'M0' },
  // M2 (Codex r20): notes / email copy land in the editable invoice fields, never saved or sent directly.
  invoice_summary: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M2' },
  // M3 (Codex r21): appointment-tagger generates and persists the brief the moment the appointment is tagged.
  wdo_appt_brief: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: null, maturity: 'M3' },

  // ── Email ──
  // irreversible_external + M3 (Codex r16): a marketing_newsletter verdict runs executeAutoAction — Gmail archive and a one-click
  // unsubscribe request with no approval, audited on the emails row (email-classifier.js → email-actions.js).
  email_classify: { side_effect_class: 'irreversible_external', ledger: 'call', fallback_class: 'interactive', eval_family: 'classification', maturity: 'M3' },
  // Gemini Decision 2 front-door pre-filter for email_classify (GATE_EMAIL_DECISION_ROUTER off|shadow|live).
  // Live non-action verdicts (spam, marketing_newsletter) reach executeAutoAction (Gmail quarantine/unsubscribe) directly.
  email_classify_router: { side_effect_class: 'irreversible_external', ledger: 'call', fallback_class: 'interactive', eval_family: 'classification', maturity: 'M3' },
  // M2 (Codex r20): creates a Gmail draft (id recorded) and never sends; the operator reviews and sends it.
  email_reply: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M2' },
  // M2 (Codex r16): the LLM decode leg only ever yields a `suggested` candidate emailed to the owner; applying it is an operator action.
  bounce_rescue: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'structured_extraction', maturity: 'M2' },
  // direct_sdk (Codex r15): email/invoice-processor.js parses through its own new Anthropic() client.
  // offline (Codex r16): background email step, one request, continues without parsed data on a miss.
  invoice_pdf: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction', expected_duration_ms: 120_000 },

  // ── Content & SEO ──
  // M3 (Codex r19): a scheduled draft whose 'publishing' claim a crash strands can still auto-merge through pages-poll after the preview + Codex gates (normally it waits for an admin's approval).
  blog_draft: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'offline', eval_family: 'high_stakes_copy', maturity: 'M3', ...LONG_BATCH },
  // draft_for_human + M2 (Codex r21): optimizeExistingPost only stores optimization_suggestions; the operator applies them to the draft by hand.
  blog_optimize: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'offline', eval_family: 'high_stakes_copy', maturity: 'M2', ...LONG_BATCH },
  newsletter: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'offline', eval_family: 'routine_copy', maturity: 'M2', ...LONG_BATCH },
  // irreversible_external + M3 (Codex r20): generateNewsletterSocialContent feeds publishToAll in the gated newsletter auto-share with no per-post
  // approval, outcome persisted on the newsletter row — the shared lane is classified by its worst-case path.
  content_misc: { side_effect_class: 'irreversible_external', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M3' },
  // M3: SOCIAL_RSS_AUTOPUBLISH publishes via publishToAll without approval and records the result in social_media_posts — Codex r11.
  social_copy: { side_effect_class: 'irreversible_external', ledger: 'call', fallback_class: 'offline', eval_family: 'routine_copy', maturity: 'M3' },
  // M3 (Codex r23): judgeSocialCopy's verdict is applied unattended — a rejection flips the post to compliance_rejected or parks the GBP action.
  social_judge: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'compliance_check', maturity: 'M3' },
  social_video_copy: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'offline', eval_family: 'routine_copy', maturity: 'M2' },
  // M2 (Codex r20): captions return to editable textareas; a separate Publish action posts the selected versions.
  tech_caption_copy: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M2' },
  review_ask: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M3' },
  review_ask_comms: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'routine_copy', maturity: 'M3' },
  // M3: GATE_REVIEW_AUTO_REPLY=auto publishes without approval and persists the audit evidence — Codex r9.
  review_reply: { side_effect_class: 'irreversible_external', ledger: 'call', fallback_class: 'interactive', eval_family: 'high_stakes_copy', maturity: 'M3' },
  // customer_visible + M3 (Codex r18): the autonomous publisher stamps the alt text into blog frontmatter the PR poller can auto-merge.
  hero_alt: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'offline', eval_family: 'vision_id', maturity: 'M3' },
  // read_only: a gate, not a write — screenGeneratedImage returns a pass/fail
  // verdict the blog publisher acts on (retry / accept), the same shape as
  // lawn_quality_gate. Unlike hero_alt's alt-text pass, this call site DOES
  // ride the shared adapter (dispatchWithFallback → TEXT_POLICIES.imageScreen,
  // owner ruling 2026-09-25: Sol first, Claude backup), so it is ledger: 'call'
  // (laneId 'image_screen' at the call site), and
  // offline (part of the same background blog-publish pipeline as hero_alt /
  // image_gen, not a synchronous user request).
  image_screen: { side_effect_class: 'read_only', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check' },
  editorial_review: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check', expected_duration_ms: 120_000 },
  editorial_repair: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check', expected_duration_ms: 120_000 },
  editorial_plan_review: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check', expected_duration_ms: 120_000 },
  fact_check_gate: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check', expected_duration_ms: 120_000 },
  compliance_gate: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check', expected_duration_ms: 120_000 },
  // irreversible_external + M3: with AUTONOMOUS_CODEX_REMEDIATION on, it pushes fixes to the Astro PR branch via gh.putFile and re-tags Codex (Codex r14).
  // hero_alt and seo_advisor are on the adapter with laneId; seo_intent, prospect_score and events wrap their direct
  // SDK call in ledgerCall (all were direct_sdk, Codex r14).
  codex_remediation: { side_effect_class: 'irreversible_external', ledger: 'call', fallback_class: 'offline', eval_family: 'high_stakes_copy', maturity: 'M3', ...LONG_BATCH },
  footprint_claim: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check' },
  business_name_confirm: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check' },
  photo_subject_confirm: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification' },
  // offline (Codex r16): classifyQueryIntent calls Anthropic only and drops to keyword rules on a miss (seo-diagnosis-tools.js).
  seo_intent: { side_effect_class: 'read_only', ledger: 'call', fallback_class: 'offline', eval_family: 'classification' },
  // M3 (Codex r16): a run persists seo_advisor_reports and alerts the owner with no approval.
  // It runs only from the page's button: the Monday cron ended 2026-12-21 (owner "one list").
  seo_advisor: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: null, maturity: 'M3', ...LONG_BATCH },
  prospect_score: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification' },
  // event, not weekly: a healthy weekly tick over an empty board (or only
  // known directories, handled heuristically) makes no model call.
  // direct_sdk: signup-classifier, outreach-drafter and browser-form-filler call anthropic.messages.create directly (Codex r13).
  // form_filler M3: the live runner submits allowlisted forms with no per-item approval and persists attempt + screenshot evidence.
  signup_classifier: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification' },
  outreach_drafter: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'offline', eval_family: 'routine_copy', maturity: 'M2' },
  form_filler: { side_effect_class: 'irreversible_external', ledger: 'call', fallback_class: 'offline', eval_family: null, maturity: 'M3', ...LONG_BATCH },
  // M3: the gated runner submits allowlisted listings with no per-item approval and records evidence in seo_link_attempts (Codex r12).
  signup_worker: { side_effect_class: 'irreversible_external', ledger: 'call', fallback_class: 'offline', eval_family: null, maturity: 'M3', ...LONG_BATCH },
  link_investigator: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'retrieval_qa', ...LONG_BATCH },
  // event, not daily (Codex r17): the 3am tick returns before the prober when GATE_SEO_INTELLIGENCE is off, and each provider
  // skips without credentials — a dark or unconfigured lane must not page as gone-silent.
  mentions_prober: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'search', fallback_class: 'measurement', eval_family: null, ...LONG_BATCH },
  // direct_sdk (Codex r16): classifySentiment builds its own Anthropic client (seo/llm-mention-prober.js), not llm/call.js.
  mentions_sentiment: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification' },
  // customer_visible + M3 (Codex r19): hero/body images are committed into the auto-mergeable post PR — same boundary as hero_alt.
  image_gen: { side_effect_class: 'customer_visible', ledger: 'unrecordable', unrecordable_reason: 'image', fallback_class: 'offline', eval_family: null, maturity: 'M3', expected_duration_ms: 180_000 },
  // customer_visible + M3: a live (non-draft) autonomous run generates exactly
  // one image and posts it with no approval step (social-content-studio.js
  // creativeVariantsForRun: count is 1 outside 'draft' mode) — same worst-case
  // boundary as image_gen. Draft/preview runs generate several variants into
  // the approval queue, but the lane is classified by its live path.
  social_image_gen: { side_effect_class: 'customer_visible', ledger: 'unrecordable', unrecordable_reason: 'image', fallback_class: 'offline', eval_family: null, maturity: 'M3', expected_duration_ms: 180_000 },
  // draft_for_human + M2 (Codex r18): a Veo clip is only made for a draft campaign run and lands in the approval queue.
  video_gen: { side_effect_class: 'draft_for_human', ledger: 'unrecordable', unrecordable_reason: 'video', fallback_class: 'offline', eval_family: null, maturity: 'M2', ...LONG_BATCH },
  events: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification', maturity: 'M3', ...LONG_BATCH },
  // events_editorial (main 2026-09-03; split 2026-09-27 — see events_curation
  // below): normalizing (freshness/type classification, venue cleanup) on
  // the two-provider eventsEditorial policy; cron batch. Never flips
  // admin_status, so this stays internal_write (events_curation is the
  // customer-visible half).
  events_editorial: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'routine_copy', maturity: 'M3', ...LONG_BATCH },
  // events_curation (split from events_editorial 2026-09-27, owner ruling:
  // move scoring to the newsletterWriter policy — Opus 5.5 effort max —
  // and stop penalizing missing price / unclear age so the weekly issue
  // stops starving at 0 approved events). customer_visible: curation can
  // flip events_raw.admin_status to approved, making model-selected events
  // publishable with no human (pre-push P1, unchanged by the split).
  events_curation: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'offline', eval_family: 'routine_copy', maturity: 'M3', ...LONG_BATCH },
  // M3 (Codex r16): a run persists ad_advisor_reports and alerts the owner with no approval.
  // It runs only from the page's button: the Monday cron ended 2026-12-21 (owner "one list").
  ads_advisor: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: null, maturity: 'M3' },

  // ── Intelligence Bar & knowledge ──
  // direct_sdk (Codex r14): the /query loop and the email/comms/procurement tools call anthropic.messages.create directly.
  // chart_builder_image + knowledge_qa are offline: no deadline on the Gemini leg / background enrichment that returns null on a miss.
  // offline: the /query handler runs every tool-loop round on one Anthropic client — 503 without a key, error path on failure, no second provider (Codex r13).
  ib_admin: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'sql_tool', expected_duration_ms: 120_000 },
  // A miss is today's path (ib_admin), never a second provider. It writes a pending card and its voice_command_log row.
  ib_voice_fast: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction', expected_duration_ms: 5_000 },
  // internal_write: every tech IB request logs an intelligence_bar_queries row and tool use a tool_health_events row — Codex r10.
  ib_tech: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'sql_tool' },
  // M2 (Codex r21): the email tool returns a marked draft and procurement research inserts pending price-approval rows — nothing acts without the later approval.
  ib_tools: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'offline', eval_family: 'routine_copy', maturity: 'M2' },
  chart_builder_image: { side_effect_class: 'read_only', ledger: 'call', fallback_class: 'offline', eval_family: 'vision_id' },
  // interactive (Codex r21, reversing r9): generateChartSpec now runs the bounded cross-provider dispatchWithFallback(highStakes)
  // and the Intelligence Bar's make_chart tool answers a miss at once — a person is waiting, not a retried queue.
  chart_builder_sql: { side_effect_class: 'read_only', ledger: 'call', fallback_class: 'interactive', eval_family: 'sql_tool' },
  // internal_write: knowledge_qa's only caller writes lawn_assessments
  // ai_summary / recommendations; every WikiQA query logs to knowledge_queries.
  // direct_sdk (Codex r17): knowledge-bridge.js callClaude falls back through its own Anthropic client after an OpenAI miss.
  knowledge_qa: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'retrieval_qa' },
  wiki_qa: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'retrieval_qa' },
  wiki_qa_staff: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'retrieval_qa' },
  kb_audit: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'compliance_check', ...LONG_BATCH },
  wiki_compiler: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'retrieval_qa', ...LONG_BATCH },
  embeddings: { side_effect_class: 'internal_write', ledger: 'unrecordable', unrecordable_reason: 'embedding', fallback_class: 'offline', eval_family: null },
  // no_call_site: the EXTREME tier is a deliberate opt-in with no automatic lane — nothing dispatches on it today, so there is no call to label (S2c).
  extreme_tier: { side_effect_class: 'read_only', ledger: 'unrecordable', unrecordable_reason: 'no_call_site', fallback_class: 'interactive', eval_family: null, expected_duration_ms: 300_000 },

  // ── Customer portal ──
  // M3 (Codex r17): processIntakeMessage returns the reply to the public intake route and records it sent_to_customer with its session audit.
  ask_waves: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'retrieval_qa', maturity: 'M3' },
  // #4899: a yes swaps the Ask Waves reply for the emergency script, so the verdict is customer-visible.
  ask_waves_emergency_check: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'interactive', eval_family: 'classification', maturity: 'M3' },
  // offline + M3: single Anthropic client, canned error copy; tools run without approval and every call is persisted to agent_messages (Codex r12).
  // direct_sdk: that client is the raw SDK — agent_messages is an audit trail, not the adapter call ledger (Codex r14).
  portal_assistant: { side_effect_class: 'customer_visible', ledger: 'call', fallback_class: 'offline', eval_family: 'retrieval_qa', maturity: 'M3' },

  // ── Managed agents (sessions) ──
  // offline: Managed Agents are Anthropic-only sessions (switchboard: "Managed agents (Anthropic only)") — no cross-provider path (Codex r12).
  agent_lead: { side_effect_class: 'customer_visible', ledger: 'session', fallback_class: 'offline', eval_family: 'long_running_agent', maturity: 'M3', ...AGENT_SESSION },
  // irreversible_external: distribute_to_social → SocialMedia.publishToAll
  // posts straight to the platforms (content-agent-tools.js) — Codex r2.
  agent_content: { side_effect_class: 'irreversible_external', ledger: 'session', fallback_class: 'offline', eval_family: 'long_running_agent', maturity: 'M3', ...AGENT_SESSION },
  // agent_meta customer_visible + M3: the daily runner publishes the metadata rewrite as an Astro PR the poller can auto-merge (Codex r14).
  // agent_backlink M3: queue / prospect / report tools persist rows with no per-tool approval (Codex r14).
  agent_meta: { side_effect_class: 'customer_visible', ledger: 'session', fallback_class: 'offline', eval_family: 'long_running_agent', maturity: 'M3', ...AGENT_SESSION },
  agent_backlink: { side_effect_class: 'internal_write', ledger: 'session', fallback_class: 'offline', eval_family: 'long_running_agent', maturity: 'M3', ...AGENT_SESSION },

  // ── Back office ──
  // ledger call (Codex r16): #3821 moved expense-categorizer.js onto dispatchWithFallback (highStakes policy), so every call records.
  // M3 (Codex r22): admin-tax create-without-category and the bulk categorizer persist the matched category immediately; verification comes later.
  expense_categorize: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'classification', maturity: 'M3' },
  // M3 (Codex r18): the Sunday cron persists the report and texts the owner with no approval — same shape as seo_advisor / ads_advisor.
  tax_advisor: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: null, maturity: 'M3', expected_cadence: 'weekly', ...LONG_BATCH },
  // offline: direct Anthropic SDK calls, no second provider, failures reach the Express error path — Codex r10.
  // unrecordable/direct_sdk: both workflows call anthropic.messages.create directly, bypassing the adapters the call ledger records — Codex r11.
  inventory_research: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction', expected_duration_ms: 180_000 },
  // M1 (Codex r16): every application is screened automatically for owner ranking; no status change or applicant outcome depends on it.
  job_screen: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'interactive', eval_family: 'classification', maturity: 'M1' },
  // draft_for_human: the answer only pre-fills taps a technician reviews and completes themselves; nothing is saved or sent. offline: one Anthropic call, no second provider; a failure leaves the typed sheet.
  fast_complete_voice_fill: { side_effect_class: 'draft_for_human', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction', maturity: 'M0' },
  // SiteOne deals bell end date (GATE_SITEONE_DEAL_AI_END_DATE): one Haiku read per deal email on the Monday run; the answer is a
  // line in the admin bell. offline: no second provider; a miss keeps the bell's date-pattern line.
  siteone_deal_end_date: { side_effect_class: 'internal_write', ledger: 'call', fallback_class: 'offline', eval_family: 'structured_extraction', expected_duration_ms: 10_000, stall_after_ms: 60_000, hard_timeout_ms: 60_000 },
};

/**
 * The merged runtime policy for a lane. Unknown ids get the defaults with
 * side_effect_class null so a caller can tell "unclassified" from a real
 * class; never throws (this runs on the recording hot path).
 */
function policyFor(laneId) {
  const lane = LANE_RUNTIME[laneId] || null;
  return {
    ...DEFAULT_RUNTIME,
    side_effect_class: null,
    ledger: null,
    ...(lane || {}),
    budget: { ...DEFAULT_RUNTIME.budget, ...((lane && lane.budget) || {}) },
  };
}

module.exports = { DEFAULT_RUNTIME, LANE_RUNTIME, LEDGER, UNRECORDABLE_REASON, CADENCE, policyFor };
