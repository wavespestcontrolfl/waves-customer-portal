/**
 * Claude Model Registry — Single Source of Truth
 *
 * Every Anthropic API call in this codebase should import from here.
 * Never hardcode a model ID like 'claude-sonnet-4-20250514' in a service file.
 *
 * ── How to upgrade to a new model ─────────────────────────────────
 *
 * Option A (no code deploy — preferred):
 *   Set the env var in Railway, restart the service. Done.
 *     MODEL_FLAGSHIP=claude-opus-5-0
 *
 * Option B (code change):
 *   Update the fallback string below, commit, deploy.
 *
 * Option C (check what's new):
 *   Run `npm run models:check` to see current Anthropic model IDs.
 *
 * ── Opus 5.5 flip order (2026-09-25 cost audit) ───────────────────
 *
 *   Opus 5.5 ($4/$20, cache reads $0.20) replaces Opus 4.8 ($5/$25/$0.50)
 *   with the same tokenizer and a 512-token cache minimum (4.8: 1024). What
 *   differs on the wire, and where this repo handles it:
 *   - Thinking is always on and precedes the text block: callers read text
 *     with anthropicText() / stripThinkingBlocks, never content[0].
 *   - Thinking spends from max_tokens: every Anthropic request (adapter,
 *     DEEP helper, and each direct SDK site on an Opus tier) sizes its cap
 *     through anthropicMaxTokens(model, cap) in services/llm/anthropic-wire.js,
 *     which raises it to a floor on ANTHROPIC_THINKING_FLOOR_RE models only.
 *   - Effort defaults to 'medium' (4.8: 'high'): set MODEL_ANTHROPIC_EFFORT=high
 *     with the flip; the same module applies it to ANTHROPIC_EFFORT_CAPABLE_RE
 *     models, and a caller's own effort wins.
 *   - `thinking: { type: 'disabled' }` and forced tool_choice any/tool are
 *     400s: only the two VOICE lanes send the former (VOICE is Sonnet), and
 *     nothing sends the latter. Tool loops push response.content back whole.
 *   Flip MODEL_DEEP first (deep.js strips thinking + has an OpenAI backup),
 *   watch a night of ledger rows, then FLAGSHIP / VISION / the Opus pins.
 *
 * ── Tiers ─────────────────────────────────────────────────────────
 *
 *  These are workload tiers. Each points to the least-expensive model that is
 *  reliably strong for the job, with Opus reserved for high-stakes reasoning
 *  and Fable explicit-only. The tier names are unchanged so the 60+ importing
 *  services keep working; only the targets moved.
 *
 *  DEEP       — Difficult reasoning and adversarial review. Kept on Opus for
 *               strong quality without automatically paying Fable rates. → Opus 4.8
 *  EXTREME    — Explicit, latency-tolerant Fable opt-in. No automatic live
 *               workflow routes here; callers must deliberately select it. → Fable 5
 *  FLAGSHIP   — Best general reasoning. Admin Intelligence Bar, advisors,
 *               analysis, agents.                                    → Opus 4.8
 *  WORKHORSE  — Drafting + content generation.                       → Sonnet 5
 *  FAST       — High-volume classification, tagging, signals.        → Sonnet 5
 *  VOICE      — Customer-facing copy where a warm, natural human voice beats
 *               raw reasoning: SMS replies, service recaps, social posts.
 *               Sonnet reads more natural and less overbuilt; high-stakes
 *               messages (cancellations, complaints) escalate to FLAGSHIP at
 *               the call site.                                       → Sonnet 5
 *  VISION     — Image scoring. Opus 4.8 (owner 2026-07-21: photo scoring
 *               drives customer-facing health scores — best model is the
 *               live model). Current Anthropic models reject sampling
 *               controls; no direct caller sends `temperature`.  → Opus 4.8
 *
 * Cost-aware routing directive (2026-07-16): use the least-expensive model
 * that is reliably strong for the lane, reserve Opus for difficult/high-stakes
 * work, and keep Fable explicit rather than automatic. Swap any tier via its
 * env var with no code change.
 *
 * ── Cross-provider routing (ROUTES) ───────────────────────────────
 *
 * Beyond the Anthropic tiers above, some features route to OpenAI / Gemini
 * (owner directive: best model for the job). The provider + model per feature
 * lives in the ROUTES map below; services dispatch through services/llm/call.js.
 * Each route is { provider, model } and is env-overridable, so every model ID —
 * Anthropic or not — stays discoverable in one place. These are the LIVE model
 * for each feature (owner directive 2026-06-17: best model is the live model);
 * each call site keeps an automatic fallback to Claude (Anthropic) so a provider
 * issue never causes a gap. Managed agents stay on Anthropic. Call transcription
 * + extraction keep their own providers in call-recording-processor.js.
 */

// Anthropic effort for adapter + DEEP-helper calls (output_config.effort).
// Unset = the model's own default. Opus 4.8 defaults to 'high'; Opus 5.5
// defaults to 'medium', so a tier flip to 5.5 quietly drops effort unless
// this pins it. Only the five API levels are honored; anything else is
// ignored with the default (never a 400 on a typo).
const ANTHROPIC_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const ANTHROPIC_EFFORT = ANTHROPIC_EFFORT_LEVELS.has(process.env.MODEL_ANTHROPIC_EFFORT)
  ? process.env.MODEL_ANTHROPIC_EFFORT
  : undefined;
// Model-family patterns read by services/llm/anthropic-wire.js (kept here so
// every Anthropic ID shape stays in the registry; a test that mocks this
// module without them gets byte-identical requests).
//
// Effort: only models that accept ALL five levels (low … max, incl. xhigh)
// get the pin — Opus 4.7 and later, Sonnet 5 and later, Fable, Mythos.
// Opus 4.5 takes low/medium/high only and Opus 4.6 has no xhigh; Haiku 4.5
// and pre-5 Sonnets 400 on the field. The admin picker can pin any of those
// on a lane, so the pin must never reach them.
const ANTHROPIC_EFFORT_CAPABLE_RE = /^claude-opus-(4-[7-9]|[5-9])(?![0-9])|^claude-sonnet-[5-9](?![0-9])|^claude-(fable|mythos)-/;
// Models that accept only SOME levels, for callers that request one specific
// level (the voice lanes' `low`) rather than applying the admin pin.
const ANTHROPIC_EFFORT_PARTIAL_LEVELS = Object.freeze([
  { re: /^claude-opus-4-5(?![0-9])/, levels: Object.freeze(['low', 'medium', 'high']) },
  { re: /^claude-opus-4-6(?![0-9])/, levels: Object.freeze(['low', 'medium', 'high', 'max']) },
]);
// True when `model` accepts output_config.effort at exactly `level`.
function anthropicAcceptsEffort(model, level) {
  const id = String(model || '');
  if (ANTHROPIC_EFFORT_CAPABLE_RE.test(id)) return ANTHROPIC_EFFORT_LEVELS.has(level);
  const partial = ANTHROPIC_EFFORT_PARTIAL_LEVELS.find(({ re }) => re.test(id));
  return Boolean(partial && partial.levels.includes(level));
}
// Thinking floor: Opus 5 and later, Fable and Mythos think on every request
// that omits `thinking` (5.5, Fable and Mythos cannot turn it off), and
// thinking spends from max_tokens ahead of the text block — a cap sized for
// a no-thinking reply ends the turn with no text. Sonnet 5 also thinks by
// default; it was left out once because its lanes' caps had been tuned by
// hand (previsit brief 1000 → 2000 → 3000), but the hand tuning did not hold:
// with the global MODEL_ANTHROPIC_EFFORT=high, 40 Sonnet 5 calls in 10 days
// (2026-10-04 audit: SMS pathology 400/500, event normalizer 500, SMS drafts
// 2000, estimate follow-ups) ended with no text and fell to the backup
// provider. So bare Sonnet 5 takes the floor too. Sonnet 5.5 and later cannot turn thinking off
// (even `between_tools` returns progress-update thinking blocks), so they
// take the floor like Opus 5.5.
const ANTHROPIC_THINKING_FLOOR_RE = /^claude-opus-[5-9](?![0-9])|^claude-sonnet-5(?![0-9])|^claude-sonnet-5-[0-9]|^claude-sonnet-[6-9](?![0-9])|^claude-(fable|mythos)-/;

// Does `model` accept a `role: "system"` message carrying `tool_addition`
// blocks (mid-conversation tool changes)? The list is the one the tool-changes
// beta names in platform.claude.com/docs/en/build-with-claude/
// mid-conversation-system-messages (read 2026-11-02). Claude Sonnet 5 and
// Claude Mythos Preview are NOT on it (Preview is in that page's metadata,
// not in the feature's model list). Exact ids: an unknown id is NOT supported
// (fail closed: the caller merges new tools into `tools`).
const ANTHROPIC_MID_CONVERSATION_TOOLS = new Set([
  'claude-fable-5-2', 'claude-mythos-5-2', 'claude-fable-5-1', 'claude-mythos-5-1', 'claude-fable-5', 'claude-mythos-5',
  'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-4-8',
]);
function anthropicSupportsMidConversationTools(model) {
  return ANTHROPIC_MID_CONVERSATION_TOOLS.has(String(model || ''));
}

// Fast mode's list price as a multiple of the model's standard per-token rates
// (Anthropic's published fast-mode rates are exactly 2x for these two). The
// cost report (llm-cost priceFor) prices a historical "<model>-fast" ledger row with it.
const ANTHROPIC_FAST_MODE_PRICE_MULTIPLIER = Object.freeze({ 'claude-opus-5-5': 2, 'claude-opus-5': 2 });

// NARROWER than the floor above on purpose: bare Opus 5 (`claude-opus-5`)
// thinks by default (ANTHROPIC_THINKING_FLOOR_RE) but still ACCEPTS
// `thinking: { type: 'disabled' }` — the voice-relay override tests and the
// live inbound/sandbox chain both rely on picking it with that literal still
// sent. Opus 5.5 and later minors/majors (5-5, 5-6, 6, 7, …), Sonnet 5.5 and
// later (its floor is `between_tools`), plus Fable and Mythos, are the ones
// that 400 on it outright. One id shape per family, so a future minor needs a
// change here only, never at either call site that reads this.
const ANTHROPIC_THINKING_REQUIRED_RE = /^claude-opus-5-[0-9]|^claude-opus-[6-9](?![0-9])|^claude-sonnet-5-[0-9]|^claude-sonnet-[6-9](?![0-9])|^claude-(fable|mythos)-/;
// What a CALLER needs to know before building a request: can `thinking` be
// sent as `{ type: 'disabled' }` at all? The two voice-relay lanes that
// always send it check this before picking a model.
function anthropicThinkingAlwaysOn(model) {
  return ANTHROPIC_THINKING_REQUIRED_RE.test(String(model || ''));
}

// Code defaults for every env-overridable selector, in one place so the admin
// switchboard can say what a selector returns to when its Railway override is
// deleted. Each const below reads `process.env.X || DEFAULTS.KEY`.
// Note: Updated tier defaults (2026-12-04) match live Railway prod env overrides
// (zero prod spend delta; approved via harness-audit cleanup ruling), while
// OPENAI_SMS_DRAFT remains pinned independently to Luna.
const DEFAULTS = Object.freeze({
  // Owner 2026-12-28 ("whatever the best model is, choose that"): every Opus 5.5 lane below moved to 5.6 and every
  // Sonnet 5.5 lane to 5.6, at the same prices. The dated notes on single lanes name the model that was tested then.
  // Kept on purpose: VOICE (live calls need thinking off, which Sonnet 5.6 refuses), CALL_EXTRACTION_ANTHROPIC and
  // VOICE_JUDGE (moved only by a fresh test), OPENAI_FAST_INTERACTIVE (picked for speed).
  FLAGSHIP: 'claude-opus-5-6',
  WORKHORSE: 'claude-sonnet-5-6',
  // Routine internal lanes that used to ride the flagship (owner 2026-10-04):
  // staff wiki Q&A, vendor invoice PDFs, lead synopsis. Expense categories
  // stay on the flagship (2026-10-04 bake-off: Sonnet 5.5 filed equipment as
  // Depreciation where the books use Supplies).
  // Hero alt text is published on the site, so it stays on VISION. Sonnet 5.5, not Sonnet 5: same list price, and it is in the
  // thinking floor below, so these lanes' short caps (200 to 2000 tokens)
  // are not spent on thinking. Roll back with MODEL_ROUTINE=claude-opus-4-8.
  // Not for Fable / Mythos: the two direct sites treat a refusal as a failed
  // read, with no second provider.
  ROUTINE: 'claude-sonnet-5-6',
  FAST: 'claude-sonnet-5-6',
  VOICE: 'claude-sonnet-5',
  VISION: 'claude-opus-5-6',
  DEEP: 'claude-opus-5-6',
  EXTREME: 'claude-fable-5-2',
  LAWN_CHALLENGE: 'claude-opus-5-6',
  // Live-call upset-caller check (owner 2026-11-16 "use haiku"): a tiny classifier read, Haiku 5.5.
  LIVE_CALL: 'claude-haiku-5-5',
  VOICE_COMMAND: 'claude-haiku-5-5',
  // SiteOne deals bell end-date read (owner 2026-11-19 "B"): one small extraction per deal email, Haiku 5.5.
  DEAL_END_DATE: 'claude-haiku-5-5',
  REVIEW_PRAISE_CLASSIFIER: 'claude-haiku-5-5',
  // Inbound email classification (email/email-classifier.js). Owner
  // 2026-11-27 ("yes", about $10-20 a month more): a replay on 286 real
  // emails with a blind referee on the 92 where three models differed found
  // this model right on 58, the stored labels on 33 (26 "spam" labels were
  // really "other"). Override with MODEL_EMAIL_CLASSIFY.
  EMAIL_CLASSIFY: 'claude-opus-5-6',
  CALL_EXTRACTION_ANTHROPIC: 'claude-opus-4-8',
  VOICE_JUDGE: 'claude-opus-4-8',
  // Newsletter writer + event-curation scoring (owner ruling 2026-09-27):
  // Opus 5.5 at effort 'max' — Opus 5.5 defaults to 'medium', so the
  // newsletterWriter policy pins effort explicitly rather than relying on
  // the model's own default.
  NEWSLETTER: 'claude-opus-5-6',
  // Website content writers (owner 2026-10-24, "make them all claude opus
  // 5.5"): blog-writer drafts (websiteContent policy), the Codex remediation
  // fix on content PRs, and the content Managed Agent configs. The direct
  // paths take effort from MODEL_ANTHROPIC_EFFORT; each Managed Agent keeps
  // the level it was registered with.
  CONTENT: 'claude-opus-5-6',
  OPENAI_BALANCED: 'gpt-6.2-sol',
  OPENAI_FAST: 'gpt-6.2-sol',
  // Structured reads a technician waits on: the Fast Complete fact readers
  // (voice, lane and typed voice fill). Each call has 10 s split across two
  // legs, so the first model gets about 5 s. This stays on Luna when
  // MODEL_OPENAI_FAST moves: on 2026-10-25 GPT-6.1 Sol (MODEL_OPENAI_FAST
  // since that day) ran past its 5 s share on 2 of 2 production voice fills,
  // where Luna had answered 22 of 22 at about 2.3 s.
  OPENAI_FAST_INTERACTIVE: 'gpt-5.6-luna',
  // Speech-to-speech model for the Sandy GPT-Live trial on the sandbox test number
  // (GATE_VOICE_GPT_LIVE_TEST, owner 2026-11-19). Its backend reasoning model is
  // OPENAI_FAST_INTERACTIVE above. Override: MODEL_OPENAI_VOICE_LIVE.
  OPENAI_VOICE_LIVE: 'gpt-live-1.1',
  // Single-brain native tool-calling Realtime voice model for Waves Front Desk V2
  // (GATE_VOICE_REALTIME_V2, owner 2026-12-03 "OK GO"). Override: MODEL_OPENAI_VOICE_REALTIME.
  OPENAI_VOICE_REALTIME: 'gpt-realtime-2.1',
  OPENAI_REPORT_WRITER: 'gpt-6.2-sol',
  OPENAI_FRONTIER: 'gpt-6.3-astra',
  OPENAI_ESTIMATE_VISION: 'gpt-6.2-sol',
  OPENAI_IMAGE_SCREEN: 'gpt-6.2-sol',
  // Plant/tree/shrub/palm photo ID second opinion (owner ruling 2026-09-28,
  // replaces the 09-26 "no Claude" ruling for the PLANT ENGINE ONLY — the
  // pest engine's photoIdVision ladder is unchanged): Gemini 3.8 Flash first,
  // GPT-6.2 Sol as the second opinion.
  OPENAI_PLANT_ID: 'gpt-6.2-sol',
  // Lawn visit assessment backup leg (owner ruling 2026-09-29): GPT-6.2 Sol
  // replaces Astra, matching the plant engine's second opinion — about a
  // third of Astra's cost and no worse on the hardest photo tests.
  OPENAI_LAWN_ASSESSMENT: 'gpt-6.2-sol',
  // Lawn visit assessment name referee (owner ruling 2026-09-29): Claude Fable
  // 5.1 at high effort, a tie-break on grass type / finding names only, and
  // only when Gemini and the Sol second opinion disagreed. Dark behind
  // GATE_LAWN_ASSESSMENT_REFEREE.
  LAWN_ASSESSMENT_REFEREE: 'claude-fable-5-2',
  // Weekly Google Ads campaign advisor (owner 2026-10-01; moved to weekly 2026-11-27):
  // Claude Fable 5.2 at high effort writes the report (5.1 until 2026-12-28; 5.2 costs a fifth less). requires:'deep' in
  // MODEL_CATALOG; dispatched through services/llm/call.js, which floors
  // max_tokens for always-thinking models and reads past thinking blocks.
  ADS_ADVISOR: 'claude-fable-5-2',
  // SMS scheduling decide step (owner ruling 2026-10-02, "try one agent for
  // now"): Claude Sonnet 5.5 reads the customer's reply to a recorded offer
  // and names the slot they accepted, if any. Bake-off 09-29: Sonnet 5.5
  // alone 10/13 right, 1 wrong; Opus 5.5 alone 10/13, 2 wrong. A route so a
  // second model can be added later. Shadow only behind GATE_SMS_SCHEDULING_DECIDE.
  SMS_SCHEDULING_DECIDE: 'claude-sonnet-5-6',
  // Auto-dispatch move proofreader (owner 2026-10-09, "proofreader yes";
  // services/auto-dispatch/proofreader): reads the customer record before an
  // automatic move and answers allow / hold / unknown. Owner 2026-10-12
  // ("go with the better agent"): Opus 5.5. In the 30-day replay of 134 past
  // moves (scripts/auto-dispatch-proofreader-replay.js, 2026-10-10) both
  // models got 18 of 18 made-up hard cases; Opus stopped or questioned 30
  // moves and Sonnet 23. The owner gave no labels, so this is the more
  // careful reader, not a measured error rate.
  AUTO_DISPATCH_PROOFREADER: 'claude-opus-5-6',
  // Service report "Ask Waves" answer writer (owner 2026-10-05, "use sonnet
  // 5.5"): writes the answer to a customer's typed question from the report's
  // own facts. Customer-facing generated text, so it rides the two-provider
  // TEXT_POLICIES.reportAsk (this model first, OpenAI backup). Dark behind
  // GATE_REPORT_ASK_AI; override with MODEL_REPORT_ASK.
  REPORT_ASK: 'claude-sonnet-5-6',
  // Customer-comms personalized Day-0 & Day-4 review texts (owner 2026-11-29,
  // "build both"): grounded only in customer communications (SMS, calls,
  // emails, portal messages/requests/chat), cross-checked by fastStructured.
  // Dark behind GATE_REVIEW_ASK_DAY0_COMMS; override with MODEL_REVIEW_ASK_COMMS.
  REVIEW_ASK_COMMS: 'claude-sonnet-5-6',
  // Wrap-up 1-call 5-option review middle-line rewrite (owner 2026-12-18 "do all",
  // dark behind GATE_VISIT_FOLLOWUP_AI_REWRITE; override with MODEL_VISIT_FOLLOWUP_AI_REWRITE).
  VISIT_FOLLOWUP_AI_REWRITE: 'claude-haiku-5-5',
  // SMS operational extraction (sms-operational-extractor.js, the text
  // channel only): office asks, promises and profile facts read from a
  // customer's text. Moved off the FLAGSHIP (highStakes) leg after two replay
  // runs on 150 real inbound texts each with a blind referee (2026-11-27):
  // this model was at least as good both times (missed asks 4 vs 9 and 7 vs
  // 9). The email channel was not tested and stays on highStakes. Override
  // with MODEL_SMS_OPERATIONAL_ACTIONS (the old model: claude-opus-5-5).
  SMS_OPERATIONAL_ACTIONS: 'claude-sonnet-5-6',
  GEMINI_VISION_BEST: 'gemini-3.8-flash',
  // Lawn visit assessment + paired recheck Gemini leg (owner 2026-10-24, lawn
  // scoring review): its own selector, off MODEL_GEMINI_VISION, so the lawn read
  // stays on Flash while the other photo lanes run Argon. Argon took 48-64 s per
  // 4-photo read against the 70 s lawn budget and timed out on 1 of 3.
  GEMINI_LAWN_ASSESSMENT: 'gemini-3.8-flash',
  // Service-report photo analysis across all non-lawn service lines
  // (admin-dispatch.js photo-analysis/draft, laneId 'photo_scoring';
  // tree-shrub-assessment.js, laneId 'tree_shrub'). Owner rulings 2026-12-16
  // & 2026-12-18 ("go neon"): standardize ALL service report photos on the
  // Dec 15 Lawn bake-off stack — Gemini 4 Neon primary (30s cap -> 3.8 Flash
  // retry) -> GPT-6.2 Sol backup, off MODEL_GEMINI_VISION so estimate/Photo-ID
  // lanes stay independent. Override with MODEL_GEMINI_REPORT_PHOTOS.
  GEMINI_REPORT_PHOTOS: 'gemini-4-neon',
  // Call sound check (owner 2026-11-25 "both"): the one lane where a model
  // LISTENS to a call recording (caller mood, talk-over, rushed answers, risky
  // claims). Gemini 4 Neon, the model the owner's call archive run listened
  // with. Dark behind GATE_CALL_SOUND_CHECK.
  GEMINI_CALL_SOUND_CHECK: 'gemini-4-neon',
  // Payday 7-photo truck cleanliness & safety check (owner 2026-11-27: "ok Gemini
  // 4 Carbon for the truck check", tech-truck-photo-check.js): its own selector off
  // MODEL_GEMINI_VISION so moving truck checks never widens spend on other photo
  // lanes. Dark behind GATE_TECH_TRUCK_PHOTO_CHECK.
  GEMINI_TRUCK_PHOTO_CHECK: 'gemini-4-carbon',
  // Bait station placement from a county aerial photo (owner 2026-12-24): tied for best of five models on 20 homes, and
  // the only one of the three under 1 cent a home, through the batch API. Override with MODEL_GEMINI_STATION_PLACEMENT.
  GEMINI_STATION_PLACEMENT: 'gemini-4-hydrogen',
  // A visit's video or photos read for Complete service (visit-capture/). Override with MODEL_GEMINI_VISIT_CAPTURE.
  GEMINI_VISIT_CAPTURE: 'gemini-3.8-flash',
  // Estimate walkthrough photo AI caption drafts (estimate-walkthrough-ai.js,
  // dark behind GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI): allowlisted Gemini vision
  // only (never escalates to Carbon, Claude, or OpenAI). Override with
  // MODEL_GEMINI_WALKTHROUGH_PHOTOS.
  GEMINI_WALKTHROUGH_PHOTOS: 'gemini-4-neon',
  // Staff-created lawn assessment cards (lawn-cards/, owner 2026-12-24, dark behind GATE_LAWN_ASSESSMENT_CARDS):
  // one model reads the photos, one says what is wrong and words it (owner 2026-12-26: "the best Gemini model for the image and the
  // best model just to dictate what's wrong with the lawn"). Neon won our own 30-visit lawn photo test (2026-12-15).
  // Own selectors, never LAWN_VISION_MODEL. Override with MODEL_GEMINI_LAWN_CARDS / MODEL_LAWN_CARDS_EXPERT.
  GEMINI_LAWN_CARDS: 'gemini-4-neon',
  LAWN_CARDS_EXPERT: 'claude-opus-5-6',
  // Dashboard headlines and the morning number check (dashboard-reader.js, owner 2026-12-28: Opus 5.6, once a day, at most
  // $0.50 a day). Dark behind GATE_DASHBOARD_READER. Override with MODEL_DASHBOARD_READER.
  DASHBOARD_READER: 'claude-opus-5-6',
  // App lawn + tree/shrub/palm Photo ID (owner 2026-10-02, "same as pest"):
  // the model for photoIdPlantV2's one Gemini read; set from the 27-photo eval.
  GEMINI_PHOTO_ID_PLANT: 'gemini-3.6-flash',
  // App Photo ID pest engine (owner 2026-10-01, "lets just use Gemini"): on
  // the owner's chinch bug photo 3.6 Flash named it 4/4 in ~1.7 s through
  // the engine; 3.8 Flash gave chinch, seed bug and carpenter ant.
  GEMINI_PHOTO_ID_PEST: 'gemini-3.6-flash',
  GEMINI_TEXT_BEST: 'gemini-3.6-flash',
  GEMINI_VISION_FALLBACK: 'gemini-3.8-flash',
  OPENAI_EMBEDDING: 'text-embedding-3-small',
  OPENAI_SMS_DRAFT: 'gpt-5.6-luna',
  SMS_SONNET: 'claude-sonnet-5-6',
  // The message box's star (Rewrite), which also cleans up dictation (owner 2026-12-24: Opus 5.6).
  SMS_TONE_REWRITE: 'claude-opus-5-6',
  // A visit video's headline, caption and word check (owner 2026-12-28: the newest Opus, same price).
  SOCIAL_VIDEO_COPY: 'claude-opus-5-6',
  GEMINI_IMAGE_PRO: 'gemini-3-pro-image',
  GEMINI_IMAGE_BEST: 'gemini-3.1-flash-image',
  GEMINI_IMAGE_STABLE: 'gemini-3.1-flash-lite-image',
  // TypeSafe Jev: a decision-only model (yes/no, choice, score answers; no
  // free text). Production PINS a dated version: the `jev-latest` alias moves
  // under us, so the adapter refuses any model that is not jev-N.N.N.
  TYPESAFE_JEV: 'jev-1.13.0',
  // Cloudflare Clef (Workers AI): decision-only models with Jev-compatible
  // answers. Cloudflare publishes no dated ids, so the pin is the id itself
  // plus the model the provider reports serving, recorded on every ledger row.
  CLOUDFLARE_CLEF: 'clef-flash',
  // Google Gemini Decision API (v1beta/decisions): calibrated yes/no, choice,
  // and rubric scoring with zero output tokens ($0.10/1M input).
  GEMINI_DECISION: 'gemini-decision-2',
});

const FLAGSHIP  = process.env.MODEL_FLAGSHIP  || DEFAULTS.FLAGSHIP;
const WORKHORSE = process.env.MODEL_WORKHORSE || DEFAULTS.WORKHORSE;
// Fable / Mythos are refused here, in the registry: two ROUTINE call sites use
// the SDK directly and have no second provider for a refusal, so a hand-set
// MODEL_ROUTINE naming one of them falls back to the default.
const ROUTINE_EXCLUDED_RE = /^claude-(fable|mythos)/;
const ROUTINE   = (!ROUTINE_EXCLUDED_RE.test(process.env.MODEL_ROUTINE || '') && process.env.MODEL_ROUTINE) || DEFAULTS.ROUTINE;
// Low effort only while ROUTINE is an always-thinking model (the Sonnet 5.5
// default). A rollback to MODEL_ROUTINE=claude-opus-4-8 sends no per-lane
// effort, so those lanes get back the model AND the reasoning they had.
const ROUTINE_EFFORT = anthropicThinkingAlwaysOn(ROUTINE) ? 'low' : undefined;
const FAST      = process.env.MODEL_FAST      || DEFAULTS.FAST;
const VOICE     = process.env.MODEL_VOICE     || DEFAULTS.VOICE;
// Owner 2026-07-21 (T&S report dry-run): photo scoring drives customer-facing
// health scores and report claims — best model is the live model.
const VISION    = process.env.MODEL_VISION    || DEFAULTS.VISION;

// Automatic deep-review work stays on Opus. Fable is available only through
// the explicit EXTREME tier so routine verifiers/fact checks cannot silently
// incur its latency, refusal semantics, and premium token rate.
const DEEP = process.env.MODEL_DEEP || DEFAULTS.DEEP;
const EXTREME = process.env.MODEL_EXTREME || DEFAULTS.EXTREME;

// Lawn-diagnostic adversarial-challenge reasoner. Pinned independently of FLAGSHIP
// (which stays Opus 4.7) so the lawn pipeline can run Opus 4.8 without moving the whole
// app. Lives here (not in the service) so every Anthropic ID stays in the central
// registry. Override via MODEL_LAWN_CHALLENGE (registry convention) or LAWN_CHALLENGE_MODEL.
const LAWN_CHALLENGE = process.env.MODEL_LAWN_CHALLENGE || process.env.LAWN_CHALLENGE_MODEL || DEFAULTS.LAWN_CHALLENGE;

// Live-call upset-caller check (services/live-call-upset-alert.js, GATE_LIVE_CALL_UPSET_ALERT). Pinned here, not on a tier:
// the owner chose Haiku 5.5 for it (2026-11-16). Override via MODEL_LIVE_CALL.
const LIVE_CALL = process.env.MODEL_LIVE_CALL || DEFAULTS.LIVE_CALL;

// Spoken Intelligence Bar commands, short path (services/intelligence-bar/voice-fast.js, GATE_IB_VOICE_FAST). Pinned here, not
// on a tier: the cheapest model that passes its 100-command test (owner 2026-12-21). Override via MODEL_VOICE_COMMAND.
const VOICE_COMMAND = process.env.MODEL_VOICE_COMMAND || DEFAULTS.VOICE_COMMAND;

// SiteOne deals bell end-date read (services/procurement/siteone-deal-end-date.js, GATE_SITEONE_DEAL_AI_END_DATE).
// Pinned here, not on a tier: the owner chose Haiku 5.5 for it on the 2026-11-19 scope page (FAST is Sonnet 5,
// about 19 times the price in the trial). Override via MODEL_DEAL_END_DATE.
const DEAL_END_DATE = process.env.MODEL_DEAL_END_DATE || DEFAULTS.DEAL_END_DATE;

// Inbound email classification (owner 2026-11-27): its own selector, off OPENAI_FAST.
const EMAIL_CLASSIFY = process.env.MODEL_EMAIL_CLASSIFY || DEFAULTS.EMAIL_CLASSIFY;

// V2 call-extraction's Anthropic fallback leg — same pinning rationale, own
// env so extraction and the research miner can diverge deliberately.
const CALL_EXTRACTION_ANTHROPIC = process.env.MODEL_CALL_EXTRACTION_ANTHROPIC || DEFAULTS.CALL_EXTRACTION_ANTHROPIC;

// Optional voice replay judge (services/eval/voice-relay-judge.js). Pinned
// under the registry convention rather than riding FLAGSHIP: a judge that moves with the tier
// re-baselines every scorecard, so it moves only when MODEL_VOICE_JUDGE is
// set deliberately.
const VOICE_JUDGE = process.env.MODEL_VOICE_JUDGE || DEFAULTS.VOICE_JUDGE;

// Newsletter writer + event-curation scoring (owner ruling 2026-09-27:
// stop skipping the weekly issue — auto-curation was starving at 0-5
// approved events/week). Own selector rather than riding FLAGSHIP/WORKHORSE
// so this one lane can move to Opus 5.5 without affecting every other
// FLAGSHIP/WORKHORSE call site.
const NEWSLETTER = process.env.MODEL_NEWSLETTER || DEFAULTS.NEWSLETTER;
// Website content writers (owner 2026-10-24). Own selector, like NEWSLETTER,
// so the content lanes sit on Opus 5.5 without moving every other
// FLAGSHIP/WORKHORSE call site.
const CONTENT = process.env.MODEL_CONTENT || DEFAULTS.CONTENT;

// ── Cross-provider routing ────────────────────────────────────────────
// Provider ids — so callers / services/llm/call.js never hardcode a string.
const PROVIDER = Object.freeze({ ANTHROPIC: 'anthropic', OPENAI: 'openai', GEMINI: 'gemini', TYPESAFE: 'typesafe', CLOUDFLARE: 'cloudflare' });

// Cross-provider model defaults (env-overridable; same convention as the #1834
// lawn pipeline's LAWN_WRITER_MODEL / LAWN_VISION_MODEL). NOT Anthropic IDs, so
// scripts/check-models.js intentionally skips them (it validates Anthropic only).
// TypeSafe Jev typed-decision model (ROUTES.typedDecision). Pinned version.
const TYPESAFE_JEV = process.env.MODEL_TYPESAFE_JEV || DEFAULTS.TYPESAFE_JEV;
// Cloudflare Clef typed-decision model (ROUTES.typedDecisionClef): a second
// provider for the same decision packages. clef-flash (9B) or clef (27B).
const CLOUDFLARE_CLEF = process.env.MODEL_CLOUDFLARE_CLEF || DEFAULTS.CLOUDFLARE_CLEF;
// Google Gemini Decision API model (ROUTES.geminiDecision): calibrated choice/noul/score
// with zero output tokens (used by GATE_EMAIL_DECISION_ROUTER).
const GEMINI_DECISION = process.env.MODEL_GEMINI_DECISION || DEFAULTS.GEMINI_DECISION;

const OPENAI_BALANCED      = process.env.MODEL_OPENAI_BALANCED
  || process.env.MODEL_OPENAI_BEST
  || DEFAULTS.OPENAI_BALANCED;
const OPENAI_FAST          = process.env.MODEL_OPENAI_FAST          || DEFAULTS.OPENAI_FAST;
// Never derived from OPENAI_FAST: see DEFAULTS.OPENAI_FAST_INTERACTIVE.
const OPENAI_FAST_INTERACTIVE = process.env.MODEL_OPENAI_FAST_INTERACTIVE || DEFAULTS.OPENAI_FAST_INTERACTIVE;
const OPENAI_VOICE_LIVE = process.env.MODEL_OPENAI_VOICE_LIVE || DEFAULTS.OPENAI_VOICE_LIVE;
const OPENAI_VOICE_REALTIME = process.env.MODEL_OPENAI_VOICE_REALTIME || DEFAULTS.OPENAI_VOICE_REALTIME;
// Backwards-compatible export for older callers/env configuration. New routes
// should select BALANCED or FAST explicitly instead of treating one model as
// universally "best".
const OPENAI_BEST          = OPENAI_BALANCED;
// Dedicated customer-report writer. Keep this separate from OPENAI_BEST so a
// writing-model upgrade does not silently move classification / Q&A lanes.
// The completed-service report uses this model first, then Claude Opus whenever
// OpenAI is unavailable, overloaded, empty, or fails the copy-safety gate.
const OPENAI_REPORT_WRITER = process.env.MODEL_OPENAI_REPORT_WRITER || DEFAULTS.OPENAI_REPORT_WRITER;
// Frontier OpenAI multimodal model — the backup leg of the lawn visit
// assessment (owner 2026-09-08: when the Gemini call misses, ChatGPT takes
// over on the best model). Its own selector, off BALANCED / REPORT_WRITER, so
// the premium rate is paid only on that lane's fallback leg and a Q&A or
// report model change never moves it.
const OPENAI_FRONTIER      = process.env.MODEL_OPENAI_FRONTIER || DEFAULTS.OPENAI_FRONTIER;
// Estimate imagery has its own Sol fallback so generic OpenAI overrides cannot
// silently replace it with an unrelated model (owner directive 2026-09-25).
const OPENAI_ESTIMATE_VISION = process.env.MODEL_OPENAI_ESTIMATE_VISION || DEFAULTS.OPENAI_ESTIMATE_VISION;
// Generated-image screen (owner ruling 2026-09-25: Sol first). In the
// 2026-09-25 lab GPT-5.6 Sol judged the uniform badge's chest side 12 of 12
// from badge/placket positions; Claude Opus got it wrong in both directions.
const OPENAI_IMAGE_SCREEN  = process.env.MODEL_OPENAI_IMAGE_SCREEN || DEFAULTS.OPENAI_IMAGE_SCREEN;
// Plant photo ID second opinion (owner ruling 2026-09-28). Its own selector,
// off OPENAI_FRONTIER / OPENAI_ESTIMATE_VISION, so this one lane can move
// independently of the pest identifier's second look and the estimate vision
// fallback.
const OPENAI_PLANT_ID      = process.env.MODEL_OPENAI_PLANT_ID     || DEFAULTS.OPENAI_PLANT_ID;
// Lawn visit assessment backup (owner ruling 2026-09-29). Its own selector,
// off OPENAI_FRONTIER / OPENAI_PLANT_ID, so the lawn lane moves independently
// of the pest identifier's Astra second look and the plant engine.
const OPENAI_LAWN_ASSESSMENT = process.env.MODEL_OPENAI_LAWN_ASSESSMENT || DEFAULTS.OPENAI_LAWN_ASSESSMENT;
// Lawn visit assessment name referee (owner ruling 2026-09-29) — explicit
// opt-in via GATE_LAWN_ASSESSMENT_REFEREE, never automatic.
const LAWN_ASSESSMENT_REFEREE = process.env.MODEL_LAWN_ASSESSMENT_REFEREE || DEFAULTS.LAWN_ASSESSMENT_REFEREE;
// Weekly ads advisor (owner ruling 2026-10-01; weekly 2026-11-27) — its own selector so the
// advisor moves independently of FLAGSHIP / the highStakes policy.
const ADS_ADVISOR          = process.env.MODEL_ADS_ADVISOR         || DEFAULTS.ADS_ADVISOR;
// SMS scheduling decide step (owner ruling 2026-10-02) — its own selector.
const SMS_SCHEDULING_DECIDE = process.env.MODEL_SMS_SCHEDULING_DECIDE || DEFAULTS.SMS_SCHEDULING_DECIDE;
const AUTO_DISPATCH_PROOFREADER = process.env.MODEL_AUTO_DISPATCH_PROOFREADER || DEFAULTS.AUTO_DISPATCH_PROOFREADER;
// Service report Ask Waves answer writer (owner 2026-10-05) — its own selector.
const REPORT_ASK           = process.env.MODEL_REPORT_ASK          || DEFAULTS.REPORT_ASK;
const REVIEW_ASK_COMMS     = process.env.MODEL_REVIEW_ASK_COMMS    || DEFAULTS.REVIEW_ASK_COMMS;
const VISIT_FOLLOWUP_AI_REWRITE = process.env.MODEL_VISIT_FOLLOWUP_AI_REWRITE || DEFAULTS.VISIT_FOLLOWUP_AI_REWRITE;
const REVIEW_PRAISE_CLASSIFIER = process.env.MODEL_REVIEW_PRAISE_CLASSIFIER || DEFAULTS.REVIEW_PRAISE_CLASSIFIER;
const SMS_OPERATIONAL_ACTIONS = process.env.MODEL_SMS_OPERATIONAL_ACTIONS || DEFAULTS.SMS_OPERATIONAL_ACTIONS;
const GEMINI_VISION_BEST   = process.env.MODEL_GEMINI_VISION        || DEFAULTS.GEMINI_VISION_BEST;
const GEMINI_PHOTO_ID_PLANT = process.env.MODEL_GEMINI_PHOTO_ID_PLANT || DEFAULTS.GEMINI_PHOTO_ID_PLANT;
const GEMINI_PHOTO_ID_PEST = process.env.MODEL_GEMINI_PHOTO_ID_PEST || DEFAULTS.GEMINI_PHOTO_ID_PEST;
const GEMINI_LAWN_ASSESSMENT = process.env.MODEL_GEMINI_LAWN_ASSESSMENT || DEFAULTS.GEMINI_LAWN_ASSESSMENT;
// Service-report photo analysis (admin-dispatch.js photo-analysis/draft): its
// own selector off MODEL_GEMINI_VISION so all service report photos follow the
// Lawn Gemini 4 Neon stack without moving estimate or Photo-ID lanes.
const GEMINI_REPORT_PHOTOS = process.env.MODEL_GEMINI_REPORT_PHOTOS || DEFAULTS.GEMINI_REPORT_PHOTOS;
// Call sound check (services/call-sound-check.js): its own selector, so a
// photo-lane change never moves the one audio lane. Its daily spend cap is
// priced from this model's llm_model_prices row; a model with no row makes no call.
const GEMINI_CALL_SOUND_CHECK = process.env.MODEL_GEMINI_CALL_SOUND_CHECK || DEFAULTS.GEMINI_CALL_SOUND_CHECK;
// Payday truck photo check (services/tech-truck-photo-check.js): its own selector
// off MODEL_GEMINI_VISION so the truck photo lane runs Gemini 4 Carbon independently.
const GEMINI_TRUCK_PHOTO_CHECK = process.env.MODEL_GEMINI_TRUCK_PHOTO_CHECK || DEFAULTS.GEMINI_TRUCK_PHOTO_CHECK;
const GEMINI_VISIT_CAPTURE = process.env.MODEL_GEMINI_VISIT_CAPTURE || DEFAULTS.GEMINI_VISIT_CAPTURE;
const GEMINI_STATION_PLACEMENT = process.env.MODEL_GEMINI_STATION_PLACEMENT || DEFAULTS.GEMINI_STATION_PLACEMENT;
// Estimate walkthrough photo AI caption drafts (services/estimate-walkthrough-ai.js):
// allowlisted low-cost Gemini vision models only (never Carbon/Claude/OpenAI).
const WALKTHROUGH_PHOTO_AI_ALLOWED_MODELS = Object.freeze(['gemini-4-neon', 'gemini-3.8-flash', 'gemini-3.6-flash']);
const GEMINI_WALKTHROUGH_PHOTOS = WALKTHROUGH_PHOTO_AI_ALLOWED_MODELS.includes(process.env.MODEL_GEMINI_WALKTHROUGH_PHOTOS)
  ? process.env.MODEL_GEMINI_WALKTHROUGH_PHOTOS
  : DEFAULTS.GEMINI_WALKTHROUGH_PHOTOS;
const GEMINI_LAWN_CARDS = process.env.MODEL_GEMINI_LAWN_CARDS || DEFAULTS.GEMINI_LAWN_CARDS;
const LAWN_CARDS_EXPERT = process.env.MODEL_LAWN_CARDS_EXPERT || DEFAULTS.LAWN_CARDS_EXPERT;
const DASHBOARD_READER = process.env.MODEL_DASHBOARD_READER || DEFAULTS.DASHBOARD_READER;

// Gemini TEXT drafting — MEASUREMENT-ONLY today: the sealed-eval exam's
// experimental third leg drafts with it so Gemini can be ranked against the
// two live SMS providers on identical frozen items. No live text lane routes
// to it (generated text stays on the two-provider Claude/OpenAI policies);
// promoting it would be a deliberate registry change, not a fallback edit.
const GEMINI_TEXT_BEST = process.env.MODEL_GEMINI_TEXT || DEFAULTS.GEMINI_TEXT_BEST;

// Gemini vision FALLBACK — the model the photo lanes (pest-identification.js,
// lawn-assessment.js, …) retry when GEMINI_VISION_BEST misses. Owner ruling
// 2026-09-06: every image-analysis leg runs gemini-3.8-flash, so the default
// equals BEST and every ladder skips the retry rung; set
// GEMINI_VISION_FALLBACK_MODEL to a different id to re-arm it. Lives here
// (not in the services) so every model ID stays discoverable in the registry.
const GEMINI_VISION_FALLBACK = process.env.GEMINI_VISION_FALLBACK_MODEL || DEFAULTS.GEMINI_VISION_FALLBACK;

// Knowledge-index embedding model (hybrid knowledge search, lane A2).
// SINGLE provider BY DESIGN — an embedding space is only comparable to
// itself, so a cross-provider fallback here would return meaningless
// similarity scores. This is a deliberate exception to the every-lane
// Claude-fallback rule (Anthropic ships no embeddings API): if OpenAI
// embeddings are unavailable, hybrid search degrades to full-text and
// ingestion leaves rows pending for the next nightly run. Changing this
// model requires re-embedding the whole corpus
// (scripts/backfill-knowledge-embeddings.js after truncating embeddings).
const OPENAI_EMBEDDING = process.env.MODEL_OPENAI_EMBEDDING || DEFAULTS.OPENAI_EMBEDDING;
const EMBEDDING_DIMS = 1536; // must match knowledge_embeddings vector(1536)

// SMS reply-drafting split (owner directive 2026-07-05):
//   default auto-reply draft              → GPT-5.6 Luna (high-volume lane)
//   tone rewrite + save-the-sale replies  → Claude Sonnet 5 (warm customer voice)
// "Save-the-sale" = retention-critical inbound (cancellation / complaint /
// customer-issue intents) — matched by the drafter's SAVE_SALE_INTENT_RE.
// The drafter's adversarial fact-check verifier runs on DEEP: with a mini
// model drafting, the verify loop is the safety net, so it gets the
// deepest-reasoning model (falls back to FLAGSHIP on refusal).
const OPENAI_SMS_DRAFT = process.env.MODEL_OPENAI_SMS_DRAFT || DEFAULTS.OPENAI_SMS_DRAFT;
const SMS_SONNET       = process.env.MODEL_SMS_SONNET       || DEFAULTS.SMS_SONNET;
const SMS_TONE_REWRITE = process.env.MODEL_SMS_TONE_REWRITE || DEFAULTS.SMS_TONE_REWRITE;
const SOCIAL_VIDEO_COPY = process.env.MODEL_SOCIAL_VIDEO_COPY || DEFAULTS.SOCIAL_VIDEO_COPY;

// Path 1 overflow rebalance (owner 2026-12-01): follow OPENAI_BALANCED / OPENAI_FAST with per-lane env overrides.
const OPENAI_EVENTS_INGEST    = process.env.MODEL_EVENTS_INGEST      || OPENAI_BALANCED;
const OPENAI_EVENTS_EDITORIAL = process.env.MODEL_EVENTS_EDITORIAL   || OPENAI_BALANCED;
const OPENAI_CSR_COACH        = process.env.MODEL_CSR_COACH          || OPENAI_BALANCED;
const OPENAI_SMS_VERIFIER     = process.env.MODEL_SMS_VERIFIER       || OPENAI_BALANCED;
const OPENAI_INTENT_COMPOSER  = process.env.MODEL_INTENT_COMPOSER    || OPENAI_BALANCED;
const OPENAI_LEAD_SYNOPSIS    = process.env.MODEL_LEAD_SYNOPSIS      || OPENAI_FAST;

// Gemini image-GENERATION models (the "Nano Banana" line) — consumed by
// content/image-generator.js MODEL_MAP. BEST is the newest image model; STABLE is the GA fallback the
// chain drops to if the newer ID 404s (preview IDs get retired), so an ID
// retirement degrades quality, never availability.
const GEMINI_IMAGE_PRO    = process.env.MODEL_GEMINI_IMAGE_PRO    || DEFAULTS.GEMINI_IMAGE_PRO;
const GEMINI_IMAGE_BEST   = process.env.MODEL_GEMINI_IMAGE        || DEFAULTS.GEMINI_IMAGE_BEST;
const GEMINI_IMAGE_STABLE = process.env.MODEL_GEMINI_IMAGE_STABLE || DEFAULTS.GEMINI_IMAGE_STABLE;

// ── Model catalog (Agents → Models tab) ─────────────────────────────
// Every model id the admin switchboard may OFFER, with the metadata the
// picker needs. Lives here so all model ids stay in the registry (the
// domain-rules check fails on a `claude-*` literal anywhere else).
// Models the picker may offer. No prices here on purpose (owner 2026-09-03:
// prices are pulled weekly into a table, never hand-typed). `status`:
// current | legacy | unavailable (no adapter — listed so the option can be
// shown disabled).
const MODEL_CATALOG = {
  'claude-opus-5': { label: 'Claude Opus 5', provider: 'anthropic', caps: ['text', 'vision'], status: 'current' },
  // Opus 5.5 (see the flip-order note atop this file) — thinking is always
  // on (anthropicThinkingAlwaysOn), and most direct tier callers size
  // max_tokens for a no-thinking reply, so like Fable it is offered only to
  // DEEP / EXTREME selectors (deep.js sizes and strips thinking). `voice`
  // admits it to the voice relay's sandbox / eval-harness thinking-on path
  // (relay-conversation.js) — never production inbound or collections.
  'claude-opus-5-5': { label: 'Claude Opus 5.5', provider: 'anthropic', caps: ['text', 'vision'], status: 'current', requires: 'deep', voice: { thinking: 'adaptive' } },
  // Opus 5.6 takes the same requests as 5.5 (thinking always on, no forced
  // tool_choice), so it is held to the deep selectors the same way. No `voice`
  // (not evaluated there) and no fast mode. It needs 30-day data retention on
  // the Anthropic account; the picker's probe shows whether ours has it.
  'claude-opus-5-6': { label: 'Claude Opus 5.6', provider: 'anthropic', caps: ['text', 'vision'], status: 'current', requires: 'deep' },
  'claude-opus-4-8': { label: 'Claude Opus 4.8', provider: 'anthropic', caps: ['text', 'vision'], status: 'legacy' },
  'claude-sonnet-5': { label: 'Claude Sonnet 5', provider: 'anthropic', caps: ['text', 'vision'], status: 'current' },
  // Sonnet 5.5 (released 2026-09-28) rejects `thinking: { type: 'disabled' }`
  // (anthropicThinkingAlwaysOn); its lowest setting is `between_tools`, which
  // `voice.thinking` hands the voice relay's sandbox / eval-harness path so a
  // test call keeps up-front thinking off. `requires: 'deep'` keeps it off the
  // WORKHORSE / FAST / VOICE pickers, whose call sites were not migrated —
  // same containment as Opus 5.5 above.
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5', provider: 'anthropic', caps: ['text', 'vision'], status: 'current', requires: 'deep', voice: { thinking: 'between_tools' } },
  // Sonnet 5.6 also rejects `between_tools`, so it has no `voice` entry.
  'claude-sonnet-5-6': { label: 'Claude Sonnet 5.6', provider: 'anthropic', caps: ['text', 'vision'], status: 'current', requires: 'deep' },
  // Fable's thinking blocks + refusal semantics are handled only by
  // services/llm/deep.js, so only DEEP / EXTREME selectors may take it.
  'claude-fable-5-2': { label: 'Claude Fable 5.2', provider: 'anthropic', caps: ['text', 'vision'], status: 'current', requires: 'deep' },
  'claude-fable-5-1': { label: 'Claude Fable 5.1', provider: 'anthropic', caps: ['text', 'vision'], status: 'current', requires: 'deep' },
  'claude-haiku-5-5': { label: 'Claude Haiku 5.5', provider: 'anthropic', caps: ['text', 'vision'], status: 'current' },
  'claude-haiku-4-5-20251001': { label: 'Claude Haiku 4.5', provider: 'anthropic', caps: ['text', 'vision'], status: 'current' },
  'gpt-6.2-sol': { label: 'GPT-6.2 Sol', provider: 'openai', caps: ['text', 'vision'], status: 'current' },
  'gpt-6.3-astra': { label: 'GPT-6.3 Astra', provider: 'openai', caps: ['text', 'vision'], status: 'current' },
  'gpt-6-astra': { label: 'GPT-6 Astra', provider: 'openai', caps: ['text', 'vision'], status: 'current' },
  // `voice` marks a model eligible for the gated voice-relay OpenAI adapter
  // (server/services/voice-agent/relay-openai-client.js) AND carries its
  // per-model Responses `reasoning.effort` — one place for both, so the
  // adapter never hardcodes a model id (CLAUDE.md AI rule 1). Voice-relay
  // sessions always run this lane's `low`-equivalent: minimal thinking on a
  // live phone call. See relay-openai-client.js for how `voice.reasoning` is
  // read and applied; a model with no `voice` key is never offered to
  // VOICE_RELAY_INBOUND_MODEL / VOICE_RELAY_SANDBOX_MODEL / a benchmark
  // --candidate-model, gate or no gate.
  // The GPT-6 line's efforts start at 'low' ('none' 400s — see
  // services/llm/call.js), so its voice entries take 'low'; GPT-5.6 keeps 'none'.
  'gpt-6-sol': { label: 'GPT-6 Sol', provider: 'openai', caps: ['text', 'vision'], status: 'current', voice: { reasoning: 'low' } },
  // Released 2026-09-22. No vision leg documented yet — text only.
  'gpt-6-luna': { label: 'GPT-6 Luna', provider: 'openai', caps: ['text'], status: 'current', voice: { reasoning: 'low' } },
  'gpt-6.1-terra': { label: 'GPT-6.1 Terra', provider: 'openai', caps: ['text', 'vision'], status: 'current' },
  'gpt-5.6-sol': { label: 'GPT-5.6 Sol', provider: 'openai', caps: ['text', 'vision'], status: 'current' },
  'gpt-5.6-terra': { label: 'GPT-5.6 Terra', provider: 'openai', caps: ['text', 'vision'], status: 'current', voice: { reasoning: 'none' } },
  'gpt-5.6-luna': { label: 'GPT-5.6 Luna', provider: 'openai', caps: ['text', 'vision'], status: 'current', voice: { reasoning: 'none' } },
  'gemini-4-carbon': { label: 'Gemini 4 Carbon', provider: 'gemini', caps: ['text', 'vision'], status: 'current' },
  'gemini-4-neon': { label: 'Gemini 4 Neon', provider: 'gemini', caps: ['text', 'vision'], status: 'current' },
  'gemini-4-hydrogen': { label: 'Gemini 4 Hydrogen', provider: 'gemini', caps: ['text', 'vision'], status: 'current' },
  'gemini-3.8-flash': { label: 'Gemini 3.8 Flash', provider: 'gemini', caps: ['text', 'vision'], status: 'current' },
  'gemini-3.6-flash': { label: 'Gemini 3.6 Flash', provider: 'gemini', caps: ['text', 'vision'], status: 'current' },
  // TypeSafe Jev answers typed questions only (noul / choice / score); it never
  // writes text, so its only cap is 'decision' and no text/vision picker may
  // offer it.
  'jev-1.13.0': { label: 'TypeSafe Jev 1.13', provider: 'typesafe', caps: ['decision'], status: 'current' },
  // Cloudflare Clef on Workers AI: decision-only, same question and answer
  // shapes as Jev. Never a text or vision picker option.
  'clef-flash': { label: 'Cloudflare Clef-flash', provider: 'cloudflare', caps: ['decision'], status: 'current' },
  'clef': { label: 'Cloudflare Clef', provider: 'cloudflare', caps: ['decision'], status: 'current' },
  // Google Gemini Decisions API: calibrated decision-only models (0 output tokens).
  'gemini-decision-2': { label: 'Gemini Decision 2', provider: 'gemini', caps: ['decision'], status: 'current' },
  'gemini-decision-1': { label: 'Gemini Decision 1', provider: 'gemini', caps: ['decision'], status: 'current' },
  'muse-spark-1.3': { label: 'Muse Spark 1.3', provider: 'unknown', caps: ['text'], status: 'unavailable' },
};

// Per-feature routes: { provider, model }. services/llm/call.js#dispatch switches
// on .provider. These are the LIVE provider for each feature; each call site falls
// back to Claude (Anthropic) on any miss, so a provider issue never causes a gap.
// Vision services (lawn-assessment, satellite-analyzer) read GEMINI_VISION_BEST
// directly. Call transcription + extraction keep their own providers in
// call-recording-processor.js (intentionally not routed here).
const ROUTES = Object.freeze({
  leadClassify:      Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_FAST }), // low-cost structured lane; Claude fallback
  knowledgeAnswer:   Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }), // balanced Q&A; Claude fallback
  estimateAssistant: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }), // balanced prose; Claude fallback
  churnClassify:     Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_FAST }), // low-cost structured lane; Claude fallback
  // Owner ruling 2026-07-30 (v9 sealed-exam ranking: Sonnet beat Luna on
  // voice 7.79 vs 7.25, overall 6.50 vs 5.90, 0 unsafe vs 1): Claude Sonnet
  // drafts EVERY SMS lane, GPT (Sol via the highStakes fallback) backs it up.
  smsDraftDefault:   Object.freeze({ provider: PROVIDER.ANTHROPIC, model: SMS_SONNET }),       // default draft; OpenAI Sol backup
  smsDraftSaveSale:  Object.freeze({ provider: PROVIDER.ANTHROPIC, model: SMS_SONNET }),       // cancel/complaint draft; OpenAI Sol backup
  smsToneRewrite:    Object.freeze({ provider: PROVIDER.ANTHROPIC, model: SMS_TONE_REWRITE, effort: 'low' }), // tone rewrite + dictation cleanup; OpenAI Terra backup
  // SMS scheduling decide step (owner ruling 2026-10-02, sms-scheduling-decide.js):
  // single leg, no automatic fallback — a miss records an error row and the
  // text stays with staff, exactly as today. Shadow behind GATE_SMS_SCHEDULING_DECIDE.
  smsSchedulingDecide: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: SMS_SCHEDULING_DECIDE, effort: 'high' }),
  // Auto-dispatch move proofreader (owner 2026-10-09,
  // auto-dispatch/proofreader/index.js): single leg, no automatic fallback —
  // a miss is the verdict "unknown" and the visit stays where it is. Called
  // by the nightly run behind GATE_AUTO_DISPATCH_PROOFREADER
  // (proofreader/nightly.js) and by the replay script.
  autoDispatchProofreader: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: AUTO_DISPATCH_PROOFREADER, effort: 'high' }),
  // Lawn visit assessment name referee (owner ruling 2026-09-29,
  // lawn-visit-referee.js): single-leg, no automatic fallback — a referee
  // miss leaves Gemini's read exactly as it was.
  lawnAssessmentReferee: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: LAWN_ASSESSMENT_REFEREE, effort: 'high' }),
  // Lawn diagnosis perception backup (owner 2026-10-29, "sure add it"; an
  // Analyze photos test came back canned while the AI Studio spend cap refused
  // Gemini): lawn-diagnostic-prompt.js#runPerception reads the photos with
  // Gemini first (a raw fetch) and, on any miss, sends the same photos and
  // prompt here through llm/call.js#dispatch. Single leg: the lawn photo lane's
  // OpenAI model, the same backup as TEXT_POLICIES.lawnVisitAssessment (owner
  // rulings 2026-09-08 / 2026-09-29), moved by MODEL_OPENAI_LAWN_ASSESSMENT. No
  // Claude perception leg; if both miss, the ladder's Claude VISION score
  // composite stays the last rung.
  lawnDiagnosisPerceptionBackup: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_LAWN_ASSESSMENT }),
  // Typed decisions (services/typed-decisions/jev.js): TypeSafe Jev answers
  // yes/no, choice and score questions. Single-leg by design, no cross-provider
  // fallback: nothing else answers typed questions, so callers fall back to
  // their existing path on `ok:false`. Never a TEXT_POLICIES leg.
  typedDecision: Object.freeze({ provider: PROVIDER.TYPESAFE, model: TYPESAFE_JEV }),
  // The same decision packages on Cloudflare Clef (Workers AI), recorded
  // beside Jev for comparison. Single-leg like typedDecision; dark behind
  // GATE_TYPED_DECISIONS_CLEF (which also needs GATE_TYPED_DECISIONS).
  typedDecisionClef: Object.freeze({ provider: PROVIDER.CLOUDFLARE, model: CLOUDFLARE_CLEF }),
  // Google Gemini Decisions API (v1beta/decisions): single-leg calibrated
  // choice/noul/score decisions (0 output tokens). Never a TEXT_POLICIES leg.
  geminiDecision: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_DECISION }),
  // Call sound check (owner 2026-11-25 "both", call-sound-check.js): the model
  // hears the call recording (the payload's `audio`). Single leg, no automatic
  // fallback: only the Gemini leg of llm/call.js takes audio, and a miss
  // leaves the call without a sound note. Dark behind GATE_CALL_SOUND_CHECK.
  callSoundCheck: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_CALL_SOUND_CHECK }),
  // Call move agent (owner 2026-12-29 "Claude Opus 5.6 is fine", with a second company checking it; call-move-agent.js).
  // Each reader is a single leg on purpose: a fallback would let one company answer for both. No answer = a person looks.
  callMoveReader: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: FLAGSHIP }),
  callMoveSecondReader: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }),
  // Payday truck photo check (owner 2026-11-27, tech-truck-photo-check.js):
  // Gemini 4 Carbon primary; Claude VISION backs it up in TEXT_POLICIES.truckPhotoCheck.
  truckPhotoCheck: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_TRUCK_PHOTO_CHECK }),
  // Estimate walkthrough photo AI caption drafts (estimate-walkthrough-ai.js):
  // single-leg allowlisted Gemini vision, no cross-provider fallback. Dark
  // behind GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI.
  estimateWalkthroughPhotos: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_WALKTHROUGH_PHOTOS }),
  // Lawn assessment cards (lawn-cards/index.js): Gemini reads the photos, Claude decides and words it. No
  // backup legs: any miss runs the standard lawn analysis instead.
  lawnCardsLook: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_LAWN_CARDS }),
  lawnCardsExpert: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: LAWN_CARDS_EXPERT, effort: 'medium' }),
  lawnCardsWriter: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: LAWN_CARDS_EXPERT, effort: 'low' }),
  // Dashboard headlines and number check (dashboard-reader.js): no backup leg, the page's fixed rules write any headline it misses.
  dashboardReader: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: DASHBOARD_READER, effort: 'medium' }),
});

// Generated-text policies always cross providers. The shared LLM dispatcher
// walks primary then fallback; no policy is allowed to list the same provider
// twice. Provider-specific managed agents and image/audio pipelines are outside
// this map because they do not have drop-in cross-provider equivalents.
const TEXT_POLICIES = Object.freeze({
  report: Object.freeze({
    name: 'report',
    primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_REPORT_WRITER }),
    fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: FLAGSHIP }),
  }),
  customerCopy: Object.freeze({
    name: 'customerCopy',
    // Owner 2026-07-21: customer-facing recap copy rides the flagship —
    // "sonnet is not cutting it" on the report/recap surfaces.
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: FLAGSHIP }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }),
  }),
  socialVideoCopy: Object.freeze({
    name: 'socialVideoCopy',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: SOCIAL_VIDEO_COPY }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }),
  }),
  smsRichDraft: Object.freeze({
    name: 'smsRichDraft',
    // Cross-channel SMS composer & lead drafter (owner 2026-11-04 SMS_SONNET + 2026-12-07).
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: SMS_SONNET, effort: 'low' }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }),
  }),
  contentDraft: Object.freeze({
    name: 'contentDraft',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: WORKHORSE }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }),
  }),
  highStakes: Object.freeze({
    name: 'highStakes',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: FLAGSHIP }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_REPORT_WRITER }),
  }),
  // highStakes with the ROUTINE tier on the Anthropic leg and the same
  // OpenAI backup: internal, low-risk lanes only
  // (owner 2026-10-04). Nothing customer-facing belongs here: wiki Q&A uses
  // routineAnswer for staff sources only (wiki-qa.js) and keeps highStakes
  // for every customer-facing caller. ROUTINE_EFFORT (low on the Sonnet 5.5
  // default): staff wiki Q&A is interactive and the rest are short lookups,
  // so the always-thinking default must not think at the global
  // MODEL_ANTHROPIC_EFFORT.
  routineAnswer: Object.freeze({
    name: 'routineAnswer',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: ROUTINE, ...(ROUTINE_EFFORT ? { effort: ROUTINE_EFFORT } : {}) }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_REPORT_WRITER }),
  }),
  // Service report "Ask Waves" answers (owner 2026-10-05, "use sonnet 5.5";
  // report-ask-ai.js, GATE_REPORT_ASK_AI): Claude Sonnet 5.5 on the Anthropic
  // leg at low effort (a one-to-four sentence answer on a page the customer is
  // waiting on), the report-writer OpenAI model as the backup. A miss on both
  // legs falls to the report's fixed-rule answer, never to an empty reply.
  // highStakes with its own model on the Anthropic leg and the same OpenAI
  // backup: the text channel of the operational extraction only (see
  // DEFAULTS.SMS_OPERATIONAL_ACTIONS). No effort override, so it thinks at the
  // global MODEL_ANTHROPIC_EFFORT, as it did in the replay runs.
  smsOperationalActions: Object.freeze({
    name: 'smsOperationalActions',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: SMS_OPERATIONAL_ACTIONS }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_REPORT_WRITER }),
  }),
  reportAsk: Object.freeze({
    name: 'reportAsk',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: REPORT_ASK, effort: 'low' }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_REPORT_WRITER }),
  }),
  reviewAskComms: Object.freeze({
    name: 'reviewAskComms',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: REVIEW_ASK_COMMS }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }),
  }),
  visitFollowupAiRewrite: Object.freeze({
    name: 'visitFollowupAiRewrite',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: VISIT_FOLLOWUP_AI_REWRITE }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_FAST_INTERACTIVE }),
  }),
  adsAdvisor: Object.freeze({
    name: 'adsAdvisor',
    // Daily Google Ads advisor (campaign-advisor.js) — owner ruling
    // 2026-10-01: Claude Fable 5.1 at high effort, GPT (Sol) as the backup.
    // `effort` reaches only the Anthropic leg (services/llm/call.js#dispatch).
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: ADS_ADVISOR, effort: 'high' }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_REPORT_WRITER }),
  }),
  // Inbound email classification (owner 2026-11-27): its own model first; the
  // fast OpenAI model that sorted email before stays as the backup. No effort
  // override, so it thinks at the global MODEL_ANTHROPIC_EFFORT, as in the replay.
  emailClassify: Object.freeze({
    name: 'emailClassify',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: EMAIL_CLASSIFY }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_FAST }),
  }),
  fastStructured: Object.freeze({
    name: 'fastStructured',
    primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_FAST }),
    fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: FAST }),
  }),
  reviewPraiseClassifier: Object.freeze({
    name: 'reviewPraiseClassifier',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: REVIEW_PRAISE_CLASSIFIER }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_FAST }),
  }),
  // fastStructured for a read a technician waits on (the Fast Complete fact
  // readers), on its own OpenAI model: see DEFAULTS.OPENAI_FAST_INTERACTIVE.
  fastStructuredInteractive: Object.freeze({
    name: 'fastStructuredInteractive',
    primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_FAST_INTERACTIVE }),
    fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: FAST }),
  }),
  balancedAnswer: Object.freeze({
    name: 'balancedAnswer',
    primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }),
    fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: WORKHORSE }),
  }),
  askWaves: Object.freeze({
    name: 'askWaves',
    // Public sales-intake chat (services/ask-waves-intake.js): balanced OpenAI
    // primary, Claude VOICE-tier fallback — through dispatchWithFallback like
    // every other policy, so the shared chain (budget split, provider
    // failures, chain telemetry) owns the fallback instead of a bespoke local
    // implementation. ASK_WAVES_MODEL overrides the Anthropic fallback leg
    // only (the call site swaps this policy's fallback route when set — same
    // convention as MODEL_FACTCHECK/MODEL_COMPLIANCE overriding one leg of
    // deepAnalysis); the OpenAI primary always follows OPENAI_BALANCED.
    primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }),
    fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: VOICE }),
  }),
  visionAnalysis: Object.freeze({
    name: 'visionAnalysis',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: VISION }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }),
  }),
  estimateVision: Object.freeze({
    name: 'estimateVision',
    // Estimate satellite/property images: one Gemini read, Sol only on a miss.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: process.env.GEMINI_VISION_MODEL || GEMINI_VISION_BEST }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_ESTIMATE_VISION }),
  }),
  photoCaptions: Object.freeze({
    name: 'photoCaptions',
    // Completion-photo captions & summaries across all non-lawn service reports
    // (admin-dispatch.js, laneId 'photo_scoring'). Owner ruling 2026-12-16:
    // follow the Dec 15 Lawn bake-off stack — Gemini 4 Neon primary (30s cap ->
    // Gemini 3.8 Flash retry in admin-dispatch.js) with GPT-6.2 Sol cross-
    // provider backup (same OpenAI leg as lawnVisitAssessment). Runs on its own
    // selector MODEL_GEMINI_REPORT_PHOTOS so estimate/Photo-ID lanes stay on
    // MODEL_GEMINI_VISION.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_REPORT_PHOTOS }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_LAWN_ASSESSMENT }),
  }),
  treeShrubAssessment: Object.freeze({
    name: 'treeShrubAssessment',
    // Tree & Shrub visit photo health scoring (tree-shrub-assessment.js, laneId
    // 'tree_shrub'). Owner ruling 2026-12-18 ("go neon"): standardize alongside
    // Lawn and photoCaptions on Gemini 4 Neon primary (30s cap -> Gemini 3.8
    // Flash retry) with GPT-6.2 Sol cross-provider backup, off
    // MODEL_GEMINI_VISION so estimate/Photo-ID lanes stay independent.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_REPORT_PHOTOS }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_LAWN_ASSESSMENT }),
  }),
  visitCapture: Object.freeze({
    name: 'visitCapture',
    // A visit's video or photos read for Complete service (visit-capture/read.js, laneId 'visit_capture',
    // GATE_VISIT_CAPTURE). Up to 48 frames a read, so it starts on the cheapest Gemini vision model the photo
    // lanes trust, with the photo lanes' OpenAI backup. Own selector: MODEL_GEMINI_VISIT_CAPTURE.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_VISIT_CAPTURE }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_LAWN_ASSESSMENT }),
  }),
  techSnapId: Object.freeze({
    name: 'techSnapId',
    // Tech Vision "Snap-to-ID" button (services/tech-snap-id.js, laneId 'tech_snap_id',
    // GATE_TECH_SNAP_ID): identifies pests, weeds/lawn issues, chemical labels, or gate codes
    // from one field photo. Same shape as photoCaptions: Gemini vision first,
    // Claude VISION fallback only when Gemini misses. Honors GEMINI_VISION_MODEL override.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: process.env.GEMINI_VISION_MODEL || GEMINI_VISION_BEST }),
    fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: VISION }),
  }),
  truckPhotoCheck: Object.freeze({
    name: 'truckPhotoCheck',
    // Payday 7-photo truck cleanliness & safety check (owner 2026-11-27: "ok Gemini 4 Carbon for the truck check").
    // Dedicated GEMINI_TRUCK_PHOTO_CHECK primary (never moves other photo lanes) with Claude VISION fallback.
    // Dark behind GATE_TECH_TRUCK_PHOTO_CHECK.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_TRUCK_PHOTO_CHECK }),
    fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: VISION }),
  }),
  lawnVisitAssessment: Object.freeze({
    name: 'lawnVisitAssessment',
    // One multimodal call per lawn visit (services/lawn-visit-assessment.js,
    // GATE_LAWN_VISIT_ASSESSMENT). Owner ruling 2026-09-08 (DECISIONS.md): the
    // Gemini vision model reads every visit photo at once; when it misses,
    // OpenAI takes over — GPT-6 Sol since the 2026-09-29 ruling (was Astra).
    // No Claude leg and no parallel providers — the one lane that
    // deliberately departs from the Claude-fallback rule. The Gemini leg has its
    // own selector (MODEL_GEMINI_LAWN_ASSESSMENT, owner 2026-10-24: Flash).
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_LAWN_ASSESSMENT }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_LAWN_ASSESSMENT }),
  }),
  lawnPairedRecheck: Object.freeze({
    name: 'lawnPairedRecheck',
    // The paired-photo recheck (services/lawn-paired-recheck.js,
    // GATE_LAWN_PAIRED_RECHECK, lawn report rebuild P19b; owner ruling
    // 2026-09-29 round 3b): one multimodal call per visit reads last visit's and
    // today's same-spot overview photos as pairs and returns a closed
    // better / same / worse / cannot_tell verdict. Same two legs as
    // lawnVisitAssessment (the lawn photo lane's models; no Claude leg, no
    // parallel providers): Gemini answers, OpenAI stands in only when it
    // returns nothing usable.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_LAWN_ASSESSMENT }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_LAWN_ASSESSMENT }),
  }),
  photoIdVision: Object.freeze({
    name: 'photoIdVision',
    // Photo ID (pest-identification.js: website funnel, SMS photo triage,
    // admin assessments, the customer app). Owner ruling 2026-09-26: Gemini
    // 3.8 Flash reads the photo; a miss, an unsure answer
    // (PHOTO_ID_ESCALATE_BELOW) or a risky runner-up goes to ChatGPT's best
    // vision model, the same OpenAI leg as lawnVisitAssessment. Sequential,
    // no Claude leg (DECISIONS.md 2026-09-26). Honors GEMINI_VISION_MODEL.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: process.env.GEMINI_VISION_MODEL || GEMINI_VISION_BEST }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_FRONTIER }),
  }),
  photoIdPestV2: Object.freeze({
    name: 'photoIdPestV2',
    // The customer app's Photo ID pest engine (photo-id-v2/pest-engine.js)
    // only. Owner 2026-10-01: Gemini's one read answers; OpenAI stands in
    // only when Gemini returns nothing. photoIdVision above keeps the v1
    // surfaces (website funnel, SMS triage, admin) on 3.8 Flash.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_PHOTO_ID_PEST }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_FRONTIER }),
  }),
  photoIdPlantV2: Object.freeze({
    name: 'photoIdPlantV2',
    // The customer app's lawn and tree/shrub/palm Photo ID (plant-engine.js
    // with ladder 'gemini_only') only. Owner 2026-10-02: Gemini's one read
    // answers; OpenAI stands in only when Gemini returns nothing usable.
    // plantIdVision below keeps visit prep on its full ladder.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_PHOTO_ID_PLANT }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_PLANT_ID }),
  }),
  treeShrubWatchSignals: Object.freeze({
    name: 'treeShrubWatchSignals',
    // The Tree & Shrub Fast Complete watch-signal read (tree-shrub-assessment.js
    // readWatchSignals, GATE_TS_WATCH_LIST): one small Gemini read of one photo
    // that returns only watch-list keys, tech-facing, never customer copy. The
    // same legs as photoIdPlantV2 (the nearest one-read plant photo lane, the
    // cheapest vision models already named here): Gemini answers; OpenAI stands
    // in only when Gemini returns nothing usable. No Claude leg.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: GEMINI_PHOTO_ID_PLANT }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_PLANT_ID }),
  }),
  plantIdVision: Object.freeze({
    name: 'plantIdVision',
    // Lawn/tree/shrub/palm photo ID (plant-engine.js). Owner ruling
    // 2026-09-28 — replaces the 09-26 "Gemini -> Astra, no Claude" ruling
    // FOR THE PLANT ENGINE ONLY (the pest engine's photoIdVision above is
    // unchanged): Gemini 3.8 Flash reads the photo; a miss, an unsure answer
    // (PHOTO_ID_ESCALATE_BELOW) or a risky runner-up goes to GPT-6 Sol as the
    // second opinion. Sequential, same GEMINI_VISION_MODEL override as
    // photoIdVision.
    primary: Object.freeze({ provider: PROVIDER.GEMINI, model: process.env.GEMINI_VISION_MODEL || GEMINI_VISION_BEST }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_PLANT_ID }),
  }),
  deepAnalysis: Object.freeze({
    name: 'deepAnalysis',
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: DEEP }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_REPORT_WRITER }),
  }),
  imageScreen: Object.freeze({
    name: 'imageScreen',
    // The blog image text/logo/uniform/van screen (content/hero-alt-vision.js
    // screenGeneratedImage). Sol first, by owner ruling 2026-09-25; Claude
    // VISION answers only when the OpenAI leg misses (owner, same day: "add
    // claude as backup") — it misreads the chest side more often, but a
    // checked image beats one shipped unchecked during an OpenAI outage.
    // The alt-text pass stays on visionAnalysis.
    primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_IMAGE_SCREEN }),
    fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: VISION }),
  }),
  voiceJudge: Object.freeze({
    name: 'voiceJudge',
    // Voice relay eval judge: the pinned Claude leg, Sol as the cross-provider
    // backup. A verdict from the fallback leg is stamped judge_fallback and
    // never flips a scenario's pass/fail (services/eval/voice-relay-judge.js).
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: VOICE_JUDGE }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_REPORT_WRITER }),
  }),
  newsletterWriter: Object.freeze({
    name: 'newsletterWriter',
    // Owner ruling 2026-09-27: the newsletter is WRITTEN by Opus 5.5 at
    // effort 'max', and community-event curation scoring rides the same
    // model/effort (event-curation.js). `effort` on a route is honored only
    // on the Anthropic leg (services/llm/call.js#dispatch); a caller that
    // needs a lighter path overrides it per-call rather than moving the
    // whole policy off 'max'.
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: NEWSLETTER, effort: 'max' }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }),
  }),
  websiteContent: Object.freeze({
    name: 'websiteContent',
    // blog-writer's post drafts and idea lists (owner 2026-10-24: every
    // website content writer on Opus 5.5). Same OpenAI backup as
    // contentDraft, which keeps the non-website copy lanes.
    primary: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: CONTENT }),
    fallback: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_BALANCED }),
  }),
  // Path 1 overflow rebalance policies (owner 2026-12-01): OpenAI primary + Claude fallback.
  eventsIngest: Object.freeze({ name: 'eventsIngest', primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_EVENTS_INGEST }), fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: WORKHORSE }) }),
  eventsEditorial: Object.freeze({ name: 'eventsEditorial', primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_EVENTS_EDITORIAL }), fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: WORKHORSE }) }),
  csrCoach: Object.freeze({ name: 'csrCoach', primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_CSR_COACH }), fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: FLAGSHIP }) }),
  smsVerifier: Object.freeze({ name: 'smsVerifier', primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_SMS_VERIFIER }), fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: DEEP, effort: 'medium', deep: true }) }),
  intentComposer: Object.freeze({ name: 'intentComposer', primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_INTENT_COMPOSER }), fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: DEEP, deep: true }) }),
  leadSynopsis: Object.freeze({ name: 'leadSynopsis', primary: Object.freeze({ provider: PROVIDER.OPENAI, model: OPENAI_LEAD_SYNOPSIS }), fallback: Object.freeze({ provider: PROVIDER.ANTHROPIC, model: ROUTINE, ...(ROUTINE_EFFORT ? { effort: ROUTINE_EFFORT } : {}) }) }),
});

module.exports = {
  ANTHROPIC_EFFORT,
  ANTHROPIC_EFFORT_CAPABLE_RE,
  anthropicAcceptsEffort,
  ANTHROPIC_THINKING_FLOOR_RE,
  anthropicSupportsMidConversationTools,
  ANTHROPIC_FAST_MODE_PRICE_MULTIPLIER,
  ANTHROPIC_THINKING_REQUIRED_RE,
  anthropicThinkingAlwaysOn,
  DEEP,
  EXTREME,
  FLAGSHIP,
  WORKHORSE,
  ROUTINE,
  ROUTINE_EFFORT,
  ROUTINE_EXCLUDED_RE,
  FAST,
  VOICE,
  VISION,
  LAWN_CHALLENGE,
  LIVE_CALL,
  VOICE_COMMAND,
  DEAL_END_DATE,
  EMAIL_CLASSIFY,
  CALL_EXTRACTION_ANTHROPIC,
  VOICE_JUDGE,
  NEWSLETTER,
  CONTENT,
  // Cross-provider routing (additive — legacy tier exports above are unchanged)
  PROVIDER,
  ROUTES,
  TEXT_POLICIES,
  OPENAI_BEST,
  OPENAI_BALANCED,
  OPENAI_FAST,
  OPENAI_FAST_INTERACTIVE,
  OPENAI_VOICE_LIVE,
  OPENAI_VOICE_REALTIME,
  OPENAI_REPORT_WRITER,
  OPENAI_FRONTIER,
  OPENAI_ESTIMATE_VISION,
  OPENAI_IMAGE_SCREEN,
  OPENAI_PLANT_ID,
  OPENAI_LAWN_ASSESSMENT,
  LAWN_ASSESSMENT_REFEREE,
  ADS_ADVISOR,
  SMS_SCHEDULING_DECIDE,
  AUTO_DISPATCH_PROOFREADER,
  REPORT_ASK,
  REVIEW_ASK_COMMS,
  VISIT_FOLLOWUP_AI_REWRITE,
  REVIEW_PRAISE_CLASSIFIER,
  SMS_OPERATIONAL_ACTIONS,
  TYPESAFE_JEV,
  CLOUDFLARE_CLEF,
  GEMINI_DECISION,
  OPENAI_SMS_DRAFT,
  OPENAI_EVENTS_INGEST,
  OPENAI_EVENTS_EDITORIAL,
  OPENAI_CSR_COACH,
  OPENAI_SMS_VERIFIER,
  OPENAI_INTENT_COMPOSER,
  OPENAI_LEAD_SYNOPSIS,
  OPENAI_EMBEDDING,
  EMBEDDING_DIMS,
  SMS_SONNET,
  SMS_TONE_REWRITE,
  SOCIAL_VIDEO_COPY,
  GEMINI_VISION_BEST,
  GEMINI_PHOTO_ID_PEST,
  GEMINI_LAWN_ASSESSMENT,
  GEMINI_REPORT_PHOTOS,
  GEMINI_CALL_SOUND_CHECK,
  GEMINI_TRUCK_PHOTO_CHECK,
  GEMINI_STATION_PLACEMENT,
  GEMINI_VISIT_CAPTURE,
  GEMINI_WALKTHROUGH_PHOTOS,
  GEMINI_LAWN_CARDS,
  LAWN_CARDS_EXPERT,
  DASHBOARD_READER,
  WALKTHROUGH_PHOTO_AI_ALLOWED_MODELS,
  GEMINI_PHOTO_ID_PLANT,
  GEMINI_TEXT_BEST,
  GEMINI_VISION_FALLBACK,
  GEMINI_IMAGE_PRO,
  GEMINI_IMAGE_BEST,
  GEMINI_IMAGE_STABLE,
  // Admin switchboard picker catalog (services/model-switchboard.js)
  MODEL_CATALOG,
  DEFAULTS,
  // Backwards-compatible default export for quick imports
  DEFAULT: FLAGSHIP,
};

// ── Cross-provider touchpoints OUTSIDE this registry ──────────────────
//
// Call transcription/recording models are intentionally configured in
// server/services/call-recording-processor.js, NOT here. They are
// pipeline-specific and provider-specific, with audio/diarization
// constraints (response_format, upload limits, multi-provider fallback,
// output shape) that do not map cleanly onto the app's LLM reasoning
// tiers. Listed here only as a breadcrumb so they're discoverable:
//
//   OPENAI_TRANSCRIPTION_MODEL     primary call transcription
//                                  default: gpt-transcribe (no diarization: the Agent/Caller
//                                  labels come from OPENAI_TRANSCRIPT_LABEL_MODEL)
//   OPENAI_CONTACT_PASS_MODEL      second listen for spelled emails, addresses and names
//                                  (services/call-contact-pass.js)
//                                  default: gemini-transcribe-1, then gpt-transcribe
//   GEMINI_TRANSCRIPTION_MODEL     long-call verifier / transcription fallback
//                                  default: gemini-3.6-flash (call-recording-processor.js)
//   OPENAI_VOICE_FILL_TRANSCRIBE_MODEL  Fast Complete voice fill speech-to-text
//                                  (services/fast-complete-voice-fill.js; goes through
//                                  call-recording-processor's transcribeWithOpenAI)
//                                  default: gpt-transcribe (32-clip test 2026-10-03)
//   OPENAI_TRANSCRIPT_LABEL_MODEL  post-transcription Agent/Caller relabeling
//                                  default: gpt-6.1-terra (falls back to OPENAI_MODEL)
//   CALL_EXTRACTION_PROVIDER /     V2 call-extraction route primary
//   CALL_EXTRACTION_MODEL          default: openai / gpt-5.6-sol (25-call bake-off
//                                  winner 2026-07-18), Claude Opus 4.8 fallback via
//                                  dispatchWithFallback; kill = CALL_EXTRACTION_PROVIDER=gemini
//   GEMINI_EXTRACTION_MODEL        the route's gemini-leg model (legacy env name)
//                                  default: gemini-3.8-flash
//
// Do NOT move these into the tier registry without also updating that
// processor's provider-specific validation, fallback, and output-shape
// logic. This is where the cross-provider "GPT-5.5 not mini" / Gemini
// upgrade work (owner-in-progress) will land.
