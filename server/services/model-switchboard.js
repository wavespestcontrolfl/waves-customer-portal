// Model switchboard — the Agents → Models tab's data.
//
// Answers one question per AI lane: which model runs it RIGHT NOW, through
// which registry selector, and which env var would move it. Everything is
// resolved against the live `config/models.js` exports plus the per-lane env
// pins the call sites read (`process.env.PIN || MODELS.TIER`), so the page
// reports the process's actual configuration rather than a hand-typed table.
//
// Read-only by design. Every registry selector is a module-load const, so the
// switch itself is a Railway env change + the restart Railway performs on
// save; the client composes those env lines. The lane catalog below is the
// audited call-site map (2026-09-02); LANE_REFS drift against the registry is
// caught by tests/model-switchboard.test.js.

const MODELS = require('../config/models');
const { agentName } = require('./voice-agent/relay-protocol');

// The picker's model catalog lives in the registry (every model id in one
// place — AGENTS.md model-ID rule); this module only resolves against it.
const { MODEL_CATALOG } = MODELS;

// Provider from a model id — the same prefix rule the picker filters on.
function providerOf(id) {
  if (!id) return 'unknown';
  if (id.startsWith('claude')) return 'anthropic';
  if (id.startsWith('gpt') || id.startsWith('text-embedding') || /^o\d/.test(id)) return 'openai';
  if (id.startsWith('gemini') || id.startsWith('veo')) return 'gemini';
  if (id.startsWith('jev')) return 'typesafe';
  if (id === 'clef' || id.startsWith('clef-')) return 'cloudflare';
  if (id === 'sonar' || id.startsWith('sonar')) return 'perplexity';
  return 'unknown';
}

// Ids the registry resolves to today that are not picker options (audio,
// embeddings, image/video generation) still need a label + provider.
// A Fable / Mythos id configured before it reaches the catalog must keep the
// deep-only restriction (same rule as model-discovery.requiresDeep).
function catalogEntry(id) {
  if (MODEL_CATALOG[id]) return MODEL_CATALOG[id];
  const entry = { label: id, provider: providerOf(id), caps: [], status: 'current' };
  if (/^claude-(fable|mythos)/.test(id)) entry.requires = 'deep';
  return entry;
}

// ── Registry selectors ────────────────────────────────────────────────
// The env-overridable consts in config/models.js. `env` is the var the
// composer writes (first of the aliases the registry reads). `accepts`
// is what the picker may offer: the provider the call sites' SDK speaks, the
// modality the lanes need, and `deep: true` where every call site reaches the
// model through services/llm/deep.js (the only path that handles Fable's
// thinking blocks + refusals — catalog entries with requires:'deep'). `lock`
// removes the picker entirely.
// What the ROUTINE picker may offer: Anthropic catalog models that read
// images, minus Fable / Mythos. Two ROUTINE call sites use the SDK directly
// and have no second provider for a refusal; models.js applies the same
// exclusion to a hand-set MODEL_ROUTINE.
// (`|| {}` / the regex default: a narrow config/models stub has neither.)
const ROUTINE_EXCLUDED_RE = MODELS.ROUTINE_EXCLUDED_RE || /^claude-(fable|mythos)/;
const ROUTINE_ALLOWED_IDS = Object.freeze(Object.entries(MODEL_CATALOG || {})
  .filter(([id, m]) => m.provider === 'anthropic' && m.caps.includes('vision') && !ROUTINE_EXCLUDED_RE.test(id))
  .map(([id]) => id));

const SELECTORS = [
  // General reasoning callers may include images; keep a vision-capable tier.
  { key: 'FLAGSHIP', env: 'MODEL_FLAGSHIP', description: 'Best general reasoning', accepts: { providers: ['anthropic'], cap: 'vision', deep: true, catalogOnly: true, allowedIds: ROUTINE_ALLOWED_IDS } },
  { key: 'DEEP', env: 'MODEL_DEEP', description: 'Verifiers, judges, gates (via llm/deep.js)', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  { key: 'EXTREME', env: 'MODEL_EXTREME', description: 'Explicit deep-audit opt-in; never automatic', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  { key: 'WORKHORSE', env: 'MODEL_WORKHORSE', description: 'Drafting and content', accepts: { providers: ['anthropic'], cap: 'text', deep: true, catalogOnly: true, allowedIds: ROUTINE_ALLOWED_IDS } },
  // deep: true — every call site reads past thinking blocks and floors
  // max_tokens (llm/call.js#dispatch for the routineAnswer policy;
  // anthropicMaxTokens + anthropicText at the two direct sites), so the
  // Sonnet 5.5 default and the models like it are pickable. cap: 'vision' —
  // vendor invoice PDFs send documents.
  // catalogOnly + allowedIds: the picker offers catalog models only and never
  // Fable / Mythos (ROUTINE_ALLOWED_IDS above); models.js refuses those ids too.
  { key: 'ROUTINE', env: 'MODEL_ROUTINE', description: 'Routine internal lanes moved off the flagship (owner 2026-10-04); the wiki compiler, voice profile and KB audit moved off DEEP (owner 2026-10-25)', accepts: { providers: ['anthropic'], cap: 'vision', deep: true, catalogOnly: true, allowedIds: ROUTINE_ALLOWED_IDS } },
  { key: 'FAST', env: 'MODEL_FAST', description: 'Claude leg of the fast lanes', accepts: { providers: ['anthropic'], cap: 'text', deep: true, catalogOnly: true, allowedIds: ROUTINE_ALLOWED_IDS } },
  { key: 'VOICE', env: 'MODEL_VOICE', description: 'Spoken voice relay + Ask Waves fallback', accepts: { providers: ['anthropic'], cap: 'text' } },
  { key: 'VISION', env: 'MODEL_VISION', description: 'Claude photo scoring', accepts: { providers: ['anthropic'], cap: 'vision', deep: true, catalogOnly: true, allowedIds: ROUTINE_ALLOWED_IDS } },
  { key: 'LAWN_CHALLENGE', env: 'MODEL_LAWN_CHALLENGE', description: 'Lawn diagnostic adversarial challenge', accepts: { providers: ['anthropic'], cap: 'text', deep: true, catalogOnly: true, allowedIds: ROUTINE_ALLOWED_IDS } },
  { key: 'LIVE_CALL', env: 'MODEL_LIVE_CALL', description: 'Live-call upset-caller check (owner 2026-11-16: Haiku 5.5; dark behind GATE_LIVE_CALL_UPSET_ALERT)', accepts: { providers: ['anthropic'], cap: 'text' } },
  { key: 'DEAL_END_DATE', env: 'MODEL_DEAL_END_DATE', description: 'SiteOne deals bell offer end date (owner 2026-11-19: Haiku 5.5; dark behind GATE_SITEONE_DEAL_AI_END_DATE)', accepts: { providers: ['anthropic'], cap: 'text' } },
  { key: 'VISIT_FOLLOWUP_AI_REWRITE', env: 'MODEL_VISIT_FOLLOWUP_AI_REWRITE', description: 'Wrap-up 5-option AI review note rewrite (owner 2026-12-18: Haiku 5.5; dark behind GATE_VISIT_FOLLOWUP_AI_REWRITE)', accepts: { providers: ['anthropic'], cap: 'text' } },
  { key: 'REVIEW_PRAISE_CLASSIFIER', env: 'MODEL_REVIEW_PRAISE_CLASSIFIER', description: 'Inbound praise classifier for 1-tap review card (owner 2026-12-18: Haiku 5.5; dark behind GATE_REVIEW_PRAISE_CARD)', accepts: { providers: ['anthropic'], cap: 'text' } },
  // deep: true — its only call site (email/email-classifier.js, TEXT_POLICIES.emailClassify) goes through llm/call.js.
  { key: 'EMAIL_CLASSIFY', env: 'MODEL_EMAIL_CLASSIFY', description: 'Inbound email classification (owner 2026-11-27: Opus 5.5 after a replay on 286 real emails)', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  { key: 'ALERT_CLEAR', env: 'MODEL_ALERT_CLEAR', description: 'Alert clear-up agent (owner 2026-11-26: Sonnet 5.5 on the paid API; shadow only behind GATE_ALERT_CLEAR_AGENT)', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  { key: 'VOICE_JUDGE', env: 'MODEL_VOICE_JUDGE', description: 'Voice relay eval judge (pinned: moving it re-baselines the voice agent scorecard)', accepts: { providers: ['anthropic'], cap: 'text' } },
  // deep: true — its only call sites are the newsletterWriter policy through
  // llm/call.js, whose wire cap gives always-thinking models (Opus 5.5, Fable)
  // the same thinking floor deep.js does and reads past thinking blocks and
  // refusals, so the Opus 5.5 default and the models like it are pickable.
  { key: 'NEWSLETTER', env: 'MODEL_NEWSLETTER', description: 'Newsletter writer + event curation scoring (owner ruling 2026-09-27: Opus 5.5, effort max)', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  // deep: true — same rationale as NEWSLETTER above: the websiteContent policy
  // and the codex remediation fix both go through llm/call.js, and the
  // content Managed Agents take the model only at registration.
  { key: 'CONTENT', env: 'MODEL_CONTENT', description: 'Website content writers: blog drafts, Codex content fixes, content agents (owner 2026-10-24: Opus 5.5)', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  // lock: the picker's discovery/probing (model-discovery.js) speaks only
  // Anthropic / OpenAI / Gemini text+vision, and Jev is a decision-only model
  // with one pinned catalog version, so the row is read-only here: moving it
  // is the env change below after a replay on the new pinned version.
  { key: 'TYPESAFE_JEV', env: 'MODEL_TYPESAFE_JEV', description: 'Typed decisions (TypeSafe Jev, pinned; dark behind GATE_TYPED_DECISIONS)', accepts: { providers: ['typesafe'], cap: 'decision' }, lock: { kind: 'provider', label: 'Provider-specific', detail: 'decision-only model; pin a new jev-N.N.N via MODEL_TYPESAFE_JEV after a replay, no picker discovery' } },
  { key: 'CLOUDFLARE_CLEF', env: 'MODEL_CLOUDFLARE_CLEF', description: 'Typed decisions, second provider (Cloudflare Clef on Workers AI; dark behind GATE_TYPED_DECISIONS_CLEF)', accepts: { providers: ['cloudflare'], cap: 'decision' }, lock: { kind: 'provider', label: 'Provider-specific', detail: 'decision-only model; clef-flash or clef via MODEL_CLOUDFLARE_CLEF, no picker discovery' } },
  { key: 'GEMINI_DECISION', env: 'MODEL_GEMINI_DECISION', description: 'Google Gemini Decisions API (v1beta/decisions; email front-door router behind GATE_EMAIL_DECISION_ROUTER)', accepts: { providers: ['gemini'], cap: 'decision' }, lock: { kind: 'provider', label: 'Provider-specific', detail: 'decision-only model; gemini-decision-2 via MODEL_GEMINI_DECISION, no picker discovery' } },
  { key: 'SMS_SCHEDULING_DECIDE', env: 'MODEL_SMS_SCHEDULING_DECIDE', description: 'SMS scheduling decide step (owner ruling 2026-10-02: one model, Sonnet 5.5; shadow behind GATE_SMS_SCHEDULING_DECIDE)', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  { key: 'AUTO_DISPATCH_PROOFREADER', env: 'MODEL_AUTO_DISPATCH_PROOFREADER', description: 'Auto-dispatch move proofreader (owner 2026-10-09: reads the customer record before an automatic move; the nightly run asks it behind GATE_AUTO_DISPATCH_PROOFREADER, and only an allow moves the visit; also the replay script)', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  // deep: true — its only call site (report-ask-ai.js, TEXT_POLICIES.reportAsk)
  // goes through llm/call.js, same as NEWSLETTER above.
  { key: 'REPORT_ASK', env: 'MODEL_REPORT_ASK', description: 'Service report Ask Waves answers (owner 2026-10-05: Sonnet 5.5; dark behind GATE_REPORT_ASK_AI)', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  { key: 'REVIEW_ASK_COMMS', env: 'MODEL_REVIEW_ASK_COMMS', description: 'Customer-comms personalized review text drafting (owner 2026-11-29: Sonnet 5.5; dark behind GATE_REVIEW_ASK_DAY0_COMMS)', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  // deep: true — its only call site (sms-operational-extractor.js, TEXT_POLICIES.smsOperationalActions)
  // goes through llm/call.js.
  { key: 'SMS_OPERATIONAL_ACTIONS', env: 'MODEL_SMS_OPERATIONAL_ACTIONS', description: 'SMS operational extraction, text channel (2026-11-27 replay test: Sonnet 5.5; before that Opus 5.5)', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  // deep: true, cap 'vision' — its only call site (lawn-visit-referee.js,
  // ROUTES.lawnAssessmentReferee) goes through llm/call.js#dispatch and sends
  // the visit's photos.
  { key: 'LAWN_ASSESSMENT_REFEREE', env: 'MODEL_LAWN_ASSESSMENT_REFEREE', description: 'Lawn visit assessment name referee (owner ruling 2026-09-29: Fable 5.1, effort high; gated by GATE_LAWN_ASSESSMENT_REFEREE)', accepts: { providers: ['anthropic'], cap: 'vision', deep: true } },
  // deep: true — its only call site (campaign-advisor.js, TEXT_POLICIES.adsAdvisor)
  // goes through llm/call.js#dispatch, which floors max_tokens for always-thinking
  // models and reads past thinking blocks; its default (Fable 5.1) is itself a
  // requires:'deep' catalog model.
  { key: 'ADS_ADVISOR', env: 'MODEL_ADS_ADVISOR', description: 'Google Ads advisor, runs only from its button (owner 2026-10-01; 2026-11-27: Fable 5.1, effort high)', accepts: { providers: ['anthropic'], cap: 'text', deep: true } },
  { key: 'SMS_SONNET', env: 'MODEL_SMS_SONNET', description: 'Every SMS draft route', accepts: { providers: ['anthropic'], cap: 'text', deep: true, catalogOnly: true, allowedIds: ROUTINE_ALLOWED_IDS } },
  { key: 'CALL_EXTRACTION_ANTHROPIC', env: 'MODEL_CALL_EXTRACTION_ANTHROPIC', description: 'Call extraction Claude fallback leg', accepts: { providers: ['anthropic'], cap: 'text' }, lock: { kind: 'benchmark', label: 'Bake-off pinned', detail: 'fallback leg of the 25-call bake-off route; run a new bake-off to move it' } },
  { key: 'CALL_RESEARCH_ANTHROPIC', env: 'MODEL_CALL_RESEARCH_ANTHROPIC', description: 'Call-research miner Claude fallback leg', accepts: { providers: ['anthropic'], cap: 'text' }, lock: { kind: 'benchmark', label: 'Bake-off pinned', detail: 'fallback leg of the 7-arm bake-off route' } },
  { key: 'OPENAI_REPORT_WRITER', env: 'MODEL_OPENAI_REPORT_WRITER', description: 'Reports + high-stakes backup (Sol)', accepts: { providers: ['openai'], cap: 'text' } },
  { key: 'OPENAI_BALANCED', env: 'MODEL_OPENAI_BALANCED', description: 'Q&A + customer-copy backup; OpenAI leg of the vision route (Terra)', accepts: { providers: ['openai'], cap: 'vision' } },
  { key: 'OPENAI_FRONTIER', env: 'MODEL_OPENAI_FRONTIER', description: 'Frontier OpenAI vision — the pest identifier\'s second look (Astra)', accepts: { providers: ['openai'], cap: 'vision' } },
  { key: 'OPENAI_ESTIMATE_VISION', env: 'MODEL_OPENAI_ESTIMATE_VISION', description: 'Estimate satellite/property image fallback (Sol)', accepts: { providers: ['openai'], cap: 'vision' } },
  { key: 'OPENAI_IMAGE_SCREEN', env: 'MODEL_OPENAI_IMAGE_SCREEN', description: 'Generated-image screen (Sol) — blog image text/logo/uniform/van check', accepts: { providers: ['openai'], cap: 'vision' } },
  { key: 'OPENAI_PLANT_ID', env: 'MODEL_OPENAI_PLANT_ID', description: 'Plant/tree/shrub/palm photo ID second opinion (Sol)', accepts: { providers: ['openai'], cap: 'vision' } },
  { key: 'OPENAI_LAWN_ASSESSMENT', env: 'MODEL_OPENAI_LAWN_ASSESSMENT', description: 'Lawn visit assessment backup leg (Sol)', accepts: { providers: ['openai'], cap: 'vision' } },
  { key: 'OPENAI_FAST', env: 'MODEL_OPENAI_FAST', description: 'Cheap structured classification (Luna)', accepts: { providers: ['openai'], cap: 'text' } },
  { key: 'OPENAI_FAST_INTERACTIVE', env: 'MODEL_OPENAI_FAST_INTERACTIVE', description: 'Fast Complete fact readers a technician waits on (Luna; does not follow OPENAI_FAST)', accepts: { providers: ['openai'], cap: 'text' } },
  { key: 'OPENAI_SMS_DRAFT', env: 'MODEL_OPENAI_SMS_DRAFT', description: 'Sealed-eval Luna leg (pinned to Luna off OPENAI_FAST unless MODEL_OPENAI_SMS_DRAFT is set)', accepts: { providers: ['openai'], cap: 'text' }, lock: { kind: 'measurement', label: 'Measurement probe', detail: 'frozen exam leg; changing it invalidates the sealed-eval ranking' } },
  { key: 'OPENAI_EVENTS_INGEST', env: 'MODEL_EVENTS_INGEST', description: 'Community events ingestion primary (Path 1 rebalance; follows OPENAI_BALANCED unless set)', derivesFrom: 'OPENAI_BALANCED', accepts: { providers: ['openai'], cap: 'text' } },
  { key: 'OPENAI_EVENTS_EDITORIAL', env: 'MODEL_EVENTS_EDITORIAL', description: 'Community events normalizing primary (Path 1 rebalance; follows OPENAI_BALANCED unless set)', derivesFrom: 'OPENAI_BALANCED', accepts: { providers: ['openai'], cap: 'text' } },
  { key: 'OPENAI_CSR_COACH', env: 'MODEL_CSR_COACH', description: 'CSR call coaching primary (Path 1 rebalance; follows OPENAI_BALANCED unless set)', derivesFrom: 'OPENAI_BALANCED', accepts: { providers: ['openai'], cap: 'text' } },
  { key: 'OPENAI_SMS_VERIFIER', env: 'MODEL_SMS_VERIFIER', description: 'SMS draft cross-family fact-check verifier primary (Path 1 rebalance; follows OPENAI_BALANCED unless set)', derivesFrom: 'OPENAI_BALANCED', accepts: { providers: ['openai'], cap: 'text' } },
  { key: 'OPENAI_INTENT_COMPOSER', env: 'MODEL_INTENT_COMPOSER', description: 'Estimator intent composer primary (Path 1 rebalance; follows OPENAI_BALANCED unless set)', derivesFrom: 'OPENAI_BALANCED', accepts: { providers: ['openai'], cap: 'text' } },
  { key: 'OPENAI_ALERT_CLEAR', env: 'MODEL_OPENAI_ALERT_CLEAR', description: 'Alert clear-up agent primary (Path 1 rebalance; follows OPENAI_BALANCED unless set; shadow behind GATE_ALERT_CLEAR_AGENT)', derivesFrom: 'OPENAI_BALANCED', accepts: { providers: ['openai'], cap: 'text' } },
  { key: 'OPENAI_LEAD_SYNOPSIS', env: 'MODEL_LEAD_SYNOPSIS', description: 'Lead synopsis primary (Path 1 rebalance; follows OPENAI_FAST unless set)', derivesFrom: 'OPENAI_FAST', accepts: { providers: ['openai'], cap: 'text' } },
  { key: 'GEMINI_VISION_BEST', env: 'MODEL_GEMINI_VISION', description: 'Gemini leg of the photo lanes', accepts: { providers: ['gemini'], cap: 'vision' } },
  { key: 'GEMINI_PHOTO_ID_PEST', env: 'MODEL_GEMINI_PHOTO_ID_PEST', description: 'App Photo ID pest engine (Gemini-only, owner 2026-10-01)', accepts: { providers: ['gemini'], cap: 'vision' } },
  { key: 'GEMINI_LAWN_ASSESSMENT', env: 'MODEL_GEMINI_LAWN_ASSESSMENT', description: 'Lawn visit assessment + paired recheck Gemini leg (owner 2026-10-24: Flash, off the shared photo-lane model)', accepts: { providers: ['gemini'], cap: 'vision' } },
  { key: 'GEMINI_REPORT_PHOTOS', env: 'MODEL_GEMINI_REPORT_PHOTOS', description: 'Service-report photo analysis (captions + Tree & Shrub assessments) across all non-lawn service lines (owners 2026-12-16 & 2026-12-18: Gemini 4 Neon, off the shared photo-lane model)', accepts: { providers: ['gemini'], cap: 'vision' } },
  { key: 'GEMINI_CALL_SOUND_CHECK', env: 'MODEL_GEMINI_CALL_SOUND_CHECK', description: 'Call sound check: the model that listens to a call recording (owner 2026-11-25; dark behind GATE_CALL_SOUND_CHECK)', accepts: { providers: ['gemini'], cap: 'audio' }, lock: { kind: 'provider', label: 'Provider-specific', detail: 'audio input: only the Gemini leg takes a recording, and the daily cap needs the model\'s price row' } },
  { key: 'GEMINI_TRUCK_PHOTO_CHECK', env: 'MODEL_GEMINI_TRUCK_PHOTO_CHECK', description: 'Payday 7-photo truck cleanliness & safety check (owner 2026-11-27: Gemini 4 Carbon, off shared photo-lane model; dark behind GATE_TECH_TRUCK_PHOTO_CHECK)', accepts: { providers: ['gemini'], cap: 'vision' } },
  { key: 'GEMINI_STATION_PLACEMENT', env: 'MODEL_GEMINI_STATION_PLACEMENT', description: 'Bait station placement from a county aerial photo, batch API (owner 2026-12-24; dark behind GATE_STATION_AI_PLACEMENT)', accepts: { providers: ['gemini'], cap: 'vision' }, lock: { kind: 'provider', label: 'Provider-specific', detail: 'batch photo reading' } },
  { key: 'GEMINI_WALKTHROUGH_PHOTOS', env: 'MODEL_GEMINI_WALKTHROUGH_PHOTOS', description: 'Estimate walkthrough photo AI caption drafts (allowlisted Gemini vision only; dark behind GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI)', accepts: { providers: ['gemini'], cap: 'vision', catalogOnly: true, allowedIds: MODELS.WALKTHROUGH_PHOTO_AI_ALLOWED_MODELS } },
  { key: 'GEMINI_PHOTO_ID_PLANT', env: 'MODEL_GEMINI_PHOTO_ID_PLANT', description: 'App lawn + tree/shrub/palm Photo ID (Gemini-only, owner 2026-10-02)', accepts: { providers: ['gemini'], cap: 'vision' } },
  { key: 'GEMINI_VISION_FALLBACK', env: 'GEMINI_VISION_FALLBACK_MODEL', description: 'Gemini photo retry model', accepts: { providers: ['gemini'], cap: 'vision' } },
  { key: 'GEMINI_TEXT_BEST', env: 'MODEL_GEMINI_TEXT', description: 'Sealed-eval Gemini leg (measurement only)', accepts: { providers: ['gemini'], cap: 'text' }, lock: { kind: 'measurement', label: 'Measurement probe', detail: 'frozen exam leg; changing it invalidates the sealed-eval ranking' } },
  { key: 'OPENAI_EMBEDDING', env: 'MODEL_OPENAI_EMBEDDING', description: 'Knowledge embeddings (1536-dim)', accepts: { providers: ['openai'], cap: 'embedding' }, lock: { kind: 'migration', label: 'Requires re-embed', detail: 'changing it re-embeds the whole corpus' } },
  { key: 'GEMINI_IMAGE_PRO', env: 'MODEL_GEMINI_IMAGE_PRO', description: 'Image generation — Nano Banana Pro leg (SynthID-watermarked; unreachable unless ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS=true)', accepts: { providers: ['gemini'], cap: 'image' }, lock: { kind: 'provider', label: 'Provider-specific', detail: 'image chain, not a text model' } },
  { key: 'GEMINI_IMAGE_BEST', env: 'MODEL_GEMINI_IMAGE', description: 'Image generation', accepts: { providers: ['gemini'], cap: 'image' }, lock: { kind: 'provider', label: 'Provider-specific', detail: 'image chain, not a text model' } },
  { key: 'GEMINI_IMAGE_STABLE', env: 'MODEL_GEMINI_IMAGE_STABLE', description: 'Image generation fallback', accepts: { providers: ['gemini'], cap: 'image' }, lock: { kind: 'provider', label: 'Provider-specific', detail: 'image chain, not a text model' } },
  { key: 'GEMINI_VIDEO_FAST', env: 'MODEL_GEMINI_VIDEO', description: 'Reels video generation', accepts: { providers: ['gemini'], cap: 'video' }, lock: { kind: 'provider', label: 'Provider-specific', detail: 'video chain, not a text model' } },
  { key: 'GEMINI_VIDEO_QUALITY', env: 'MODEL_GEMINI_VIDEO_QUALITY', description: 'Reels video step-up', accepts: { providers: ['gemini'], cap: 'video' }, lock: { kind: 'provider', label: 'Provider-specific', detail: 'video chain, not a text model' } },
];
// Aliases the registry also honours — reported as the override source when set.
const SELECTOR_ENV_ALIASES = {
  LAWN_CHALLENGE: ['LAWN_CHALLENGE_MODEL'],
  OPENAI_BALANCED: ['MODEL_OPENAI_BEST'],
};

// ROUTES.<key> and TEXT_POLICIES.<key>.<leg> are built from these selectors
// in config/models.js. Verified against the registry at resolve time (and by
// the test) so a re-pointed route can't be mis-attributed here.
const ROUTE_SELECTOR = {
  leadClassify: 'OPENAI_FAST',
  churnClassify: 'OPENAI_FAST',
  knowledgeAnswer: 'OPENAI_BALANCED',
  estimateAssistant: 'OPENAI_BALANCED',
  smsDraftDefault: 'SMS_SONNET',
  smsDraftSaveSale: 'SMS_SONNET',
  smsToneRewrite: 'SMS_SONNET',
  smsSchedulingDecide: 'SMS_SCHEDULING_DECIDE',
  autoDispatchProofreader: 'AUTO_DISPATCH_PROOFREADER',
  lawnAssessmentReferee: 'LAWN_ASSESSMENT_REFEREE',
  lawnDiagnosisPerceptionBackup: 'OPENAI_LAWN_ASSESSMENT',
  typedDecision: 'TYPESAFE_JEV',
  typedDecisionClef: 'CLOUDFLARE_CLEF',
  geminiDecision: 'GEMINI_DECISION',
  callSoundCheck: 'GEMINI_CALL_SOUND_CHECK',
  truckPhotoCheck: 'GEMINI_TRUCK_PHOTO_CHECK',
  estimateWalkthroughPhotos: 'GEMINI_WALKTHROUGH_PHOTOS',
};
const POLICY_SELECTOR = {
  report: { primary: 'OPENAI_REPORT_WRITER', fallback: 'FLAGSHIP' },
  customerCopy: { primary: 'FLAGSHIP', fallback: 'OPENAI_BALANCED' },
  smsRichDraft: { primary: 'SMS_SONNET', fallback: 'OPENAI_BALANCED' },
  contentDraft: { primary: 'WORKHORSE', fallback: 'OPENAI_BALANCED' },
  highStakes: { primary: 'FLAGSHIP', fallback: 'OPENAI_REPORT_WRITER' },
  routineAnswer: { primary: 'ROUTINE', fallback: 'OPENAI_REPORT_WRITER' },
  adsAdvisor: { primary: 'ADS_ADVISOR', fallback: 'OPENAI_REPORT_WRITER' },
  reportAsk: { primary: 'REPORT_ASK', fallback: 'OPENAI_REPORT_WRITER' },
  reviewAskComms: { primary: 'REVIEW_ASK_COMMS', fallback: 'OPENAI_BALANCED' },
  visitFollowupAiRewrite: { primary: 'VISIT_FOLLOWUP_AI_REWRITE', fallback: 'OPENAI_FAST_INTERACTIVE' },
  reviewPraiseClassifier: { primary: 'REVIEW_PRAISE_CLASSIFIER', fallback: 'OPENAI_FAST' },
  smsOperationalActions: { primary: 'SMS_OPERATIONAL_ACTIONS', fallback: 'OPENAI_REPORT_WRITER' },
  fastStructured: { primary: 'OPENAI_FAST', fallback: 'FAST' },
  emailClassify: { primary: 'EMAIL_CLASSIFY', fallback: 'OPENAI_FAST' },
  fastStructuredInteractive: { primary: 'OPENAI_FAST_INTERACTIVE', fallback: 'FAST' },
  balancedAnswer: { primary: 'OPENAI_BALANCED', fallback: 'WORKHORSE' },
  askWaves: { primary: 'OPENAI_BALANCED', fallback: 'VOICE' },
  visionAnalysis: { primary: 'VISION', fallback: 'OPENAI_BALANCED' },
  estimateVision: { primary: 'GEMINI_VISION_BEST', fallback: 'OPENAI_ESTIMATE_VISION' },
  photoCaptions: { primary: 'GEMINI_REPORT_PHOTOS', fallback: 'OPENAI_LAWN_ASSESSMENT' },
  treeShrubAssessment: { primary: 'GEMINI_REPORT_PHOTOS', fallback: 'OPENAI_LAWN_ASSESSMENT' },
  techSnapId: { primary: 'GEMINI_VISION_BEST', fallback: 'VISION' },
  truckPhotoCheck: { primary: 'GEMINI_TRUCK_PHOTO_CHECK', fallback: 'VISION' },
  lawnVisitAssessment: { primary: 'GEMINI_LAWN_ASSESSMENT', fallback: 'OPENAI_LAWN_ASSESSMENT' },
  lawnPairedRecheck: { primary: 'GEMINI_LAWN_ASSESSMENT', fallback: 'OPENAI_LAWN_ASSESSMENT' },
  photoIdVision: { primary: 'GEMINI_VISION_BEST', fallback: 'OPENAI_FRONTIER' },
  photoIdPestV2: { primary: 'GEMINI_PHOTO_ID_PEST', fallback: 'OPENAI_FRONTIER' },
  photoIdPlantV2: { primary: 'GEMINI_PHOTO_ID_PLANT', fallback: 'OPENAI_PLANT_ID' },
  treeShrubWatchSignals: { primary: 'GEMINI_PHOTO_ID_PLANT', fallback: 'OPENAI_PLANT_ID' },
  plantIdVision: { primary: 'GEMINI_VISION_BEST', fallback: 'OPENAI_PLANT_ID' },
  deepAnalysis: { primary: 'DEEP', fallback: 'OPENAI_REPORT_WRITER' },
  imageScreen: { primary: 'OPENAI_IMAGE_SCREEN', fallback: 'VISION' },
  voiceJudge: { primary: 'VOICE_JUDGE', fallback: 'OPENAI_REPORT_WRITER' },
  newsletterWriter: { primary: 'NEWSLETTER', fallback: 'OPENAI_BALANCED' },
  websiteContent: { primary: 'CONTENT', fallback: 'OPENAI_BALANCED' },
  eventsIngest: { primary: 'OPENAI_EVENTS_INGEST', fallback: 'WORKHORSE' },
  eventsEditorial: { primary: 'OPENAI_EVENTS_EDITORIAL', fallback: 'WORKHORSE' },
  csrCoach: { primary: 'OPENAI_CSR_COACH', fallback: 'FLAGSHIP' },
  smsVerifier: { primary: 'OPENAI_SMS_VERIFIER', fallback: 'DEEP' },
  intentComposer: { primary: 'OPENAI_INTENT_COMPOSER', fallback: 'DEEP' },
  alertClear: { primary: 'OPENAI_ALERT_CLEAR', fallback: 'ALERT_CLEAR' },
  leadSynopsis: { primary: 'OPENAI_LEAD_SYNOPSIS', fallback: 'ROUTINE' },
};

// ── Lane refs ─────────────────────────────────────────────────────────
// How a lane names its model. Resolution mirrors the call site:
//   T(tier)            MODELS[tier]
//   R(route)           MODELS.ROUTES[route].model
//   P(policy, leg)     MODELS.TEXT_POLICIES[policy][leg].model
//   E(env, ref)        process.env[env] || resolve(ref)      (pin over a selector)
//   D(env, literal)    process.env[env] || literal           (out-of-registry lane)
// `opts.parse` on E works like D's: for the rare env whose call site validates
// the raw value (an allowlist, not a bare pass-through) before running it.
// Called with the raw string; returns the id to report, or null to report the
// same fallback the call site itself would use for a rejected value.
// `opts.catalogOnly` marks a leg whose call site allowlist-checks the raw env
// against config/models.js MODEL_CATALOG (never a live-discovered id) — the
// picker consults `accepts.catalogOnly` to stop offering a search result the
// runtime would reject after restart. Only meaningful with `opts.parse`,
// which is what actually enforces it at read time; this just advertises it.
//   T(tier, { parse, fallbackModel }) — `parse` only for a call site that
//                      validates the tier's value itself (voice_relay: the
//                      relay's Anthropic allowlist); a value it refuses shows
//                      as the call site's own `fallbackModel()`, as it runs.
//                      A thunk, read at resolve time: this module also loads
//                      under narrow config/models stubs (via agent-control's
//                      lane-id check), so nothing here may dereference
//                      MODELS.DEFAULTS at load.
const T = (tier, opts = {}) => ({ kind: 'tier', key: tier, parse: opts.parse || null, fallbackModel: opts.fallbackModel || null });
const R = (route) => ({ kind: 'route', key: route });
const P = (policy, leg) => ({ kind: 'policy', key: policy, leg });
const E = (env, ref, opts = {}) => ({ kind: 'env', env, ref, live: !!opts.live, parse: opts.parse || null, catalogOnly: !!opts.catalogOnly, allowed: opts.allowed || null });
// D(env | [env, ...aliases], literal): the call site reads the first set var
// in order (property records: OPENAI_PROPERTY_MODEL || OPENAI_MODEL || 'gpt-5-mini').
// The composer writes the FIRST (specific) name; aliases only report.
//   opts.parse(value)  when the env value is not a bare model id (the image
//                      chain "gpt-image-2,gemini-image-best"): returns the
//                      model id the call site actually runs first, or null to
//                      fall back to the literal exactly as the call site does.
const D = (env, literal, opts = {}) => ({ kind: 'env', env, literal, live: !!opts.live, accepts: opts.accepts, parse: opts.parse || null });
//   S(providerEnv, legs) provider switch, exactly as call-recording-processor.js
//                      and call-research-miner.js build their route: primary =
//                      legs[process.env[providerEnv] || 'openai']; fallback =
//                      legs.openai when the primary is anthropic, else legs.anthropic.
//                      A lane whose primary is S() derives its fallback from it.
//                      `fallbackLegs` overrides the fallback refs where the call
//                      site's fallback ignores the primary override (research
//                      miner: CALL_RESEARCH_MODEL moves the primary only).
const S = (providerEnv, legs, fallbackLegs = null) => ({ kind: 'switch', env: providerEnv, legs, fallbackLegs });
//   LIT(model)         a model id the call site hardcodes with no env at all
const LIT = (model, accepts) => ({ kind: 'literal', model, accepts });

const POLICIES = [
  { key: 'fastText', label: 'Fast text', description: 'Classification, tagging, intent, sentiment — short JSON' },
  { key: 'multimodal', label: 'Multimodal processor', description: 'Photos, satellite, PDFs, maps, OCR' },
  { key: 'voice', label: 'Customer voice', description: 'Words a customer reads: SMS, recaps, reviews, social, email' },
  { key: 'report', label: 'Report writer', description: 'Completed-service and project narratives' },
  { key: 'qa', label: 'Balanced Q&A and analysis', description: 'Estimate assistant, knowledge answers, Ask Waves, SEO analysis' },
  { key: 'reason', label: 'High-stakes reasoner', description: 'Intelligence Bar, advisors, complaints, retention, adjudication' },
  { key: 'deep', label: 'Deep audit and verification', description: 'Verifiers, judges, gates, nightly audits' },
  { key: 'agents', label: 'Managed agents', description: 'Anthropic Managed Agents — Anthropic only by design' },
  { key: 'locked', label: 'Specialized and locked', description: 'Audio, embeddings, generation, bake-off-pinned extraction, measurement probes' },
  { key: 'ops', label: 'Operations coordinator', description: 'Muse Spark — no adapter exists, no lane routes here today' },
];

const LOCK = {
  benchmark: (detail) => ({ kind: 'benchmark', label: 'Bake-off pinned', detail }),
  provider: (detail) => ({ kind: 'provider', label: 'Provider-specific', detail }),
  migration: (detail) => ({ kind: 'migration', label: 'Requires re-embed', detail }),
  measurement: (detail) => ({ kind: 'measurement', label: 'Measurement probe', detail }),
  // Managed agents: the model is embedded when the agent is registered with
  // Anthropic (out of band, from the *-agent-config.js files); the runtime
  // invokes the registered agent by id, so a registry change reaches these
  // lanes at the NEXT registration, not on a Railway restart. The composer
  // therefore never counts them in a selector's blast radius.
  registration: (detail) => ({ kind: 'registration', label: 'Registered agent', detail }),
};
const AGENT_LOCK = LOCK.registration('Anthropic Managed Agents · model set at registration; re-register to move it');

// BLOG_IMAGE_PROVIDER is a comma-separated provider chain, not a model id:
// the first VALID slug is what the generator tries first (an all-invalid
// value falls back to its default chain, hence null → the literal). Lazy
// require: image-generator pulls in fetch + logger at load.
// The Nth leg of the EFFECTIVE image chain — image-generator's own parser,
// which drops SynthID-watermarked Gemini slugs unless
// ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS=true (and, with the override on and
// no env chain, restores the pre-2026-09-24 interleaved defaults). The lane's
// primary AND fallback both read through it, so the Models page shows the
// legs that will really run, override on or off.
function nthImageChainModel(n) {
  return (value) => {
    const { parseChain, MODEL_MAP } = require('./content/image-generator')._internals;
    const slug = parseChain(value)[n];
    return slug ? MODEL_MAP[slug].model : null;
  };
}
const firstImageChainModel = nthImageChainModel(0);
const secondImageChainModel = nthImageChainModel(1);

// Social keeps its OWN default chain constant (SOCIAL_DEFAULT_CHAIN in
// social-creative-engine.js; since 2026-11-20 it names the same legs as the
// blog chain, 2.6-sunburst first). image-generator's parseChain/MODEL_MAP do the parsing (same slugs,
// same pixel-watermark filter) but its OWN no-env default is the BLOG chain,
// so a bare `parseChain(value)` call here would silently report the blog
// lane's default whenever SOCIAL_IMAGE_PROVIDER is unset. Falling back to the
// social engine's own default (watermark-allowed variant included, mirroring
// CREATIVE_FLAGS.chain's own env-override logic) keeps the no-env case honest.
function nthSocialImageChainModel(n) {
  return (value) => {
    const { parseChain, MODEL_MAP } = require('./content/image-generator')._internals;
    const { SOCIAL_DEFAULT_CHAIN, SOCIAL_WATERMARK_ALLOWED_DEFAULT_CHAIN } = require('./social-creative-engine');
    const allowWatermark = process.env.ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS === 'true';
    const noEnvChain = allowWatermark ? SOCIAL_WATERMARK_ALLOWED_DEFAULT_CHAIN : SOCIAL_DEFAULT_CHAIN;
    const slug = parseChain(value || noEnvChain)[n];
    return slug ? MODEL_MAP[slug].model : null;
  };
}
const firstSocialImageChainModel = nthSocialImageChainModel(0);
const secondSocialImageChainModel = nthSocialImageChainModel(1);

// Lane extras: `retry` = the leg tried after the fallback leg (the fan-out
// photo lanes re-run Gemini on GEMINI_VISION_FALLBACK; the sequential caption
// ladder reaches Claude only after both Gemini rungs); `also` = further legs
// that run IN PARALLEL with the primary (the fan-outs' OpenAI arm). Both
// resolve like any ref and count in the Models-in-use view and the change
// preview. Without `fanout`, primary → fallback → retry IS the execution order.
// `skipsEqualLeg` = the implementation guards FALLBACK !== MODEL, so a leg that
// resolves to the same model as the one before it is not called: it is emitted
// with `skipped: true` (kept for dependency math, hidden by the card); ladders
// without the flag call every leg.
const SHARED_GEMINI_PIN = 'GEMINI_VISION_MODEL env is shared by nine photo lanes';
// `inbound: true` = the lane's prompt carries customer or third-party content
// (SMS, email, call transcripts, uploaded photos/PDFs, web forms). The shared
// Gemini adapter (`llm/call.js`) sends `system` via Gemini's native
// `systemInstruction`; lanes that still fetch Gemini directly OR send a
// combined user `text` payload with no `system` channel carry
// `geminiFoldsSystem: true` so the Models tab warns whenever an inbound lane
// without a Gemini instruction boundary moves onto Gemini.
const L = (id, name, file, policy, primary, fallback = null, extra = {}) => ({ id, name, file, policy, primary, fallback, ...extra });

// voice_relay's E() parse + allowed hooks (below): VOICE_RELAY_INBOUND_MODEL is
// the one pin here the call site itself allowlist-checks. Lazy require — this
// file loads at server boot, well before any inbound call; relay-conversation.js
// pulls in the Anthropic SDK, db and other heavier deps this module has no
// other reason to load. Both hooks ask the runtime's OWN allowlist verdict
// (isAllowedOverrideModel, the check resolveSessionModel applies) — never
// compare resolved model ids, which cannot tell a rejected override from a
// fallback that happens to carry the same id.
function inboundOverrideParse(raw) {
  const { isAllowedOverrideModel } = require('./voice-agent/relay-conversation');
  // Production inbound is always Anthropic-only (GATE_VOICE_RELAY_OPENAI
  // only ever widens sandbox/eval sessions, never this row).
  return isAllowedOverrideModel(raw) ? raw : null;
}
// The shared chain under the inbound pin — VOICE_RELAY_MODEL, then the VOICE
// tier: the relay takes each only as an allowlisted Anthropic id
// (resolveSessionModel — collections reads the same env and speaks only
// Anthropic), falling to the next link and finally MODELS.DEFAULTS.VOICE, so
// a refused value shows as rejected here rather than as what inbound runs on.
function inboundSharedModelParse(raw) {
  const { ALLOWED_OVERRIDE_MODEL_IDS } = require('./voice-agent/relay-conversation');
  return ALLOWED_OVERRIDE_MODEL_IDS.has(raw) ? raw : null;
}
function inboundOverrideAllowed() {
  // The production inbound allowlist is always Anthropic-only.
  const { allowedOverrideModelIds } = require('./voice-agent/relay-conversation');
  return [...allowedOverrideModelIds()];
}

// The audited call-site map (server/, 2026-09-02). Grouped by the kind of
// work the lane does — NOT by the model it happens to run — so a routine lane
// riding a heavier model than its job needs is visible at a glance.
const LANES = [
  // ── Fast text ──
  L('lead_triage', 'Lead triage classification', 'lead-triage.js', 'fastText', R('leadClassify'), T('FAST'), { inbound: true }),
  L('churn_classify', 'Churn-reason classification', 'churn-classifier.js', 'fastText', R('churnClassify'), T('FAST'), { inbound: true }),
  L('email_classify', 'Inbound email classification', 'email/email-classifier.js', 'fastText', P('emailClassify', 'primary'), P('emailClassify', 'fallback'), { inbound: true }),
  L('email_classify_router', 'Inbound email front-door router (Gemini Decision 2)', 'email/email-decision-router.js', 'fastText', R('geminiDecision'), null, { inbound: true, note: 'GATE_EMAIL_DECISION_ROUTER off|shadow|live' }),
  L('sms-commitment-fulfillment', 'SMS completion verification', 'sms-commitment-fulfillment.js', 'deep', P('highStakes', 'primary'), P('highStakes', 'fallback'), { inbound: true }),
  L('sms-commitment-thread-close', 'SMS follow-up closed by a later text', 'sms-commitment-thread-close.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true }),
  L('call-commitment-contact-check', 'Call promise kept-by-contact check', 'call-commitment-contact-check.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true }),
  L('call-promise-later-text-check', 'Call promise later-text check', 'call-promise-later-text-check.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true }),
  L('sms-operational-actions', 'SMS operational extraction', 'sms-operational-extractor.js', 'fastText', P('smsOperationalActions', 'primary'), P('smsOperationalActions', 'fallback'), { inbound: true }),
  L('access-code-capture', 'Access code capture (texts, calls, emails)', 'access-code-capture.js', 'fastText', P('highStakes', 'primary'), P('highStakes', 'fallback'), { inbound: true }),
  L('email-operational-actions', 'Email operational extraction (asks + staff promises)', 'sms-operational-extractor.js', 'fastText', P('highStakes', 'primary'), P('highStakes', 'fallback'), { inbound: true }),
  L('sms_intent', 'SMS service-intent classification', 'sms-service-intent.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true }),
  L('visit_voice_facts', 'Fast Complete voice fill (where treated, pests named)', 'visit-voice-facts.js', 'fastText', P('fastStructuredInteractive', 'primary'), P('fastStructuredInteractive', 'fallback'), { inbound: true, note: 'GATE_FAST_COMPLETE_REPORT, dark' }),
  L('visit_lane_facts', 'Lane voice fill (a specialty visit\'s places and findings)', 'visit-lane-facts.js', 'fastText', P('fastStructuredInteractive', 'primary'), P('fastStructuredInteractive', 'fallback'), { inbound: true, note: 'GATE_LANE_VOICE_FILL, dark' }),
  L('visit_typed_facts', 'Typed voice fill (a typed visit\'s findings)', 'visit-typed-facts.js', 'fastText', P('fastStructuredInteractive', 'primary'), P('fastStructuredInteractive', 'fallback'), { inbound: true, note: 'GATE_TYPED_VOICE_FILL, dark' }),
  L('review_ask_fact_check', 'Tech-voice review text fact check', 'review-ask-drafter.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true }),
  L('review_ask_repeat_check', 'Tech-voice review text repeat check', 'review-ask-drafter.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true }),
  L('lawn_draft_timing_check', 'Lawn report draft result-timing check', 'service-report/lawn-draft-timing-check.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { note: 'lawn v6 copy (GATE_LAWN_REPORT_LEAD); kill LAWN_DRAFT_TIMING_CHECK=off' }),
  L('sms_service_identity', 'SMS draft · which job the open times are for', 'sms-shadow-drafter.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true, note: 'GATE_SMS_REAL_ANSWERS only' }),
  L('ask_waves_emergency_check', 'Ask Waves · emergency second opinion', 'ask-waves-intake.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true }),
  L('parse_when', 'Scheduling "when" parse', 'scheduling/parse-when.js', 'fastText', P('fastStructuredInteractive', 'primary'), P('fastStructuredInteractive', 'fallback'), { inbound: true }),
  L('social_judge', 'Social compliance judge', 'social-compliance-judge.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback')),
  L('job_screen', 'Job application screening', 'job-application-screen.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true }),
  L('fast_complete_voice_fill', 'Fast Complete voice fill', 'fast-complete-voice-fill.js', 'fastText', T('FAST'), null, { inbound: true, note: 'GATE_FAST_COMPLETE_VOICE_FILL; technician speech mapped onto sheet choices, validated in code' }),
  L('siteone_deal_end_date', 'SiteOne deals bell · offer end date', 'procurement/siteone-deal-end-date.js', 'fastText', T('DEAL_END_DATE'), null, { inbound: true, note: 'GATE_SITEONE_DEAL_AI_END_DATE; the quoted words must be in the email, checked in code' }),
  L('footprint_claim', 'Service-footprint claim classifier', 'content/footprint-claim-classifier.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback')),
  L('business_name_confirm', 'Competitor business-name confirmation', 'content/business-name-confirmer.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback')),
  L('photo_subject_confirm', 'Blog brief single-subject photo confirmation', 'content/photo-subject-confirmer.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback')),
  L('estimator_sms_signal', 'Estimator SMS thread quote signal', 'estimator-engine/sms-thread.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true }),
  L('sms_solicitation', 'SMS solicitation screen', 'sms-solicitation-classifier.js', 'fastText', P('fastStructuredInteractive', 'primary'), P('fastStructuredInteractive', 'fallback'), { inbound: true, note: 'GATE_SMS_SPAM_CLASSIFIER shadow/true' }),
  L('sms_lead_extraction', 'Text-thread lead reader', 'sms-lead-extraction.js', 'qa', P('routineAnswer', 'primary'), P('routineAnswer', 'fallback'), { inbound: true }),
  L('sms_pathology', 'SMS pathology clustering', 'sms-pathology-ledger.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true, note: 'summary pass rides DEEP' }),
  L('contact_correction', 'SMS contact-correction extraction', 'contact-correction.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true }),
  L('bounce_rescue', 'Email bounce address decode', 'email-bounce-rescue.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true }),
  L('seo_intent', 'SEO query-intent classification', 'seo/seo-diagnosis-tools.js', 'fastText', T('FAST')),
  L('prospect_score', 'Backlink prospect scoring', 'seo/prospect-scorer.js', 'fastText', T('FAST')),
  L('signup_classifier', 'Backlink signup classifier', 'seo/signup-classifier.js', 'fastText', E('MODEL_SIGNUP_CLASSIFIER', T('FAST'))),
  L('mentions_sentiment', 'LLM-mention sentiment classification', 'seo/llm-mention-prober.js', 'fastText', T('FAST')),
  L('events', 'Community events ingestion', 'event-ingestion.js', 'fastText', P('eventsIngest', 'primary'), P('eventsIngest', 'fallback')),
  // Split from the old combined 'events_editorial' lane (2026-09-27):
  // curation now runs its own laneId ('events_curation') on the newsletter
  // writer policy (owner ruling — Opus 5.5 max, stop starving the weekly
  // issue at 0 approved events); normalizing moved to eventsEditorial (Path 1). Two
  // laneIds means two lane rows, matching hero_alt/image_screen's precedent
  // for one file's two policies.
  L('events_curation', 'Community events curation (scoring)', 'event-curation.js', 'fastText', P('newsletterWriter', 'primary'), P('newsletterWriter', 'fallback'), { note: "newsletterWriter's model at effort 'high' (owner 2026-10-05; the newsletter writer stays at 'max')" }),
  L('events_editorial', 'Community events normalizing (venue/type cleanup)', 'event-normalizer.js', 'fastText', P('eventsEditorial', 'primary'), P('eventsEditorial', 'fallback')),
  L('expense_categorize', 'Expense categorization', 'expense-categorizer.js', 'fastText', P('highStakes', 'primary'), P('highStakes', 'fallback'), { note: 'flagship: Sonnet 5.5 filed equipment as Depreciation in the 2026-10-04 bake-off (owner kept it on Opus)' }),

  // ── Multimodal ──
  // Sequential ladder, not a fan-out (owner ruling 2026-09-26,
  // TEXT_POLICIES.photoIdVision): identifyPest's analyzePhoto tries Gemini,
  // then the prior Gemini, and reaches ChatGPT's best vision model when both
  // miss OR Gemini is unsure / lists a runner-up of different risk. No Claude.
  // Customer app Photo ID (owner 2026-10-01, TEXT_POLICIES.photoIdPestV2):
  // one Gemini read answers; OpenAI only when Gemini returns nothing usable.
  // The Chrome extension's identify route (owner 2026-10-31) runs the same
  // gemini_only ladder, so it bills to this lane too.
  L('pest_id_app', 'Pest identification (customer app Photo ID + Chrome extension)', 'photo-id-v2/pest-engine.js, routes/photo-id.js, routes/public-bug-id-extension.js', 'multimodal', P('photoIdPestV2', 'primary'), P('photoIdPestV2', 'fallback'), { inbound: true, note: 'Gemini-only (owner 2026-10-01); OpenAI stands in on a Gemini miss' }),
  L('pest_id', 'Pest identification (customer photo)', 'pest-identification.js', 'multimodal', E('GEMINI_VISION_MODEL', T('GEMINI_VISION_BEST')), T('GEMINI_VISION_FALLBACK'), { skipsEqualLeg: true, inbound: true, geminiFoldsSystem: true, retry: P('photoIdVision', 'fallback'), note: `Gemini-first (owner 2026-09-26); OpenAI takes a second look when Gemini misses, scores itself under PHOTO_ID_ESCALATE_BELOW, or lists a runner-up of different risk · ${SHARED_GEMINI_PIN}` }),
  // Sequential ladder, same shape as pest_id above (owner ruling 2026-09-28,
  // TEXT_POLICIES.plantIdVision): identifyPlantV2 tries Gemini, then reaches
  // GPT-6 Sol (its own OPENAI_PLANT_ID selector) when a scope misses, scores
  // low, or disagrees. L3 only — no route wires it in yet (Codex #5307 r7
  // finding 3: this lane previously had zero entries, so the switchboard
  // showed zero blast radius for both PLANT_ID_VISION legs).
  // Customer app lawn + tree/shrub/palm Photo ID (owner 2026-10-02,
  // TEXT_POLICIES.photoIdPlantV2): one Gemini read (Call A + Call C) answers;
  // OpenAI only when Gemini returns nothing usable. No verify, no referee.
  L('plant_id_app', 'Plant/tree/shrub/palm photo ID (customer app)', 'photo-id-v2/plant-engine.js', 'multimodal', P('photoIdPlantV2', 'primary'), P('photoIdPlantV2', 'fallback'), { inbound: true, note: 'Gemini-only (owner 2026-10-02); OpenAI stands in on a Gemini miss' }),
  L('plant_id', 'Plant/tree/shrub/palm photo ID (lawn + tree/shrub/palm)', 'photo-id-v2/plant-engine.js, config/models.js', 'multimodal', E('GEMINI_VISION_MODEL', T('GEMINI_VISION_BEST')), P('plantIdVision', 'fallback'), { inbound: true, note: `L3 only, no runtime caller yet; Gemini-first, Sol second opinion (owner ruling 2026-09-28) · ${SHARED_GEMINI_PIN}` }),
  L('sms_scheduling_decide', 'SMS scheduling decide (reply to an offer → slot accepted?)', 'sms-scheduling-decide.js', 'reason', R('smsSchedulingDecide'), null, { inbound: true, note: 'GATE_SMS_SCHEDULING_DECIDE: records what it would do (owner ruling 2026-10-02: one model, Sonnet 5.5); a would-move is carried out by code only when GATE_SMS_SCHEDULING_ACT_MOVE is on' }),
  L('auto_dispatch_proofreader', 'Auto-dispatch move proofreader (may a move break a time promise?)', 'auto-dispatch/proofreader/index.js', 'reason', R('autoDispatchProofreader'), null, { note: 'Owner 2026-10-09: allow / hold / unknown on one planned move, from the full customer record. Called by the 04:10 auto-dispatch run behind GATE_AUTO_DISPATCH_PROOFREADER (auto-dispatch/proofreader/nightly.js: only an allow moves the visit; an unknown raises an admin notice) and by the replay (scripts/auto-dispatch-proofreader-replay.js)' }),
  // Gemini-only scoring (owner ruling 2026-09-24: no more Claude+Gemini
  // averaging) — a sequential ladder like treatment_zone/tech_caption_vision,
  // not a fan-out: Gemini live, then the prior Gemini model, then Claude
  // VISION only when both Gemini rungs miss.
  L('typed_decisions', 'Typed yes/no/choice decisions (shadow)', 'typed-decisions/jev.js', 'fastText', R('typedDecision'), null, { inbound: true, note: 'GATE_TYPED_DECISIONS dark' }),
  L('typed_decisions_clef', 'Typed decisions, second provider (shadow)', 'typed-decisions/jev.js', 'fastText', R('typedDecisionClef'), null, { inbound: true, note: 'GATE_TYPED_DECISIONS_CLEF dark' }),
  L('lawn_assess', 'Lawn assessment (customer photo)', 'lawn-assessment.js', 'multimodal', E('GEMINI_VISION_MODEL', T('GEMINI_VISION_BEST')), T('GEMINI_VISION_FALLBACK'), { skipsEqualLeg: true, inbound: true, geminiFoldsSystem: true, retry: T('VISION'), note: `Gemini-only (owner 2026-09-24); Claude is a fallback only when Gemini returns nothing · ${SHARED_GEMINI_PIN}` }),
  L('lawn_visit_assessment', 'Lawn visit assessment', 'lawn-visit-assessment.js', 'multimodal', P('lawnVisitAssessment', 'primary'), P('lawnVisitAssessment', 'fallback'), { inbound: true, note: 'All visit photos in one chain; GATE_LAWN_VISIT_ASSESSMENT; technician review before publication' }),
  L('lawn_paired_recheck', 'Lawn paired-photo recheck (last visit vs today)', 'lawn-paired-recheck.js', 'multimodal', P('lawnPairedRecheck', 'primary'), P('lawnPairedRecheck', 'fallback'), { inbound: true, note: 'GATE_LAWN_PAIRED_RECHECK, dark; one call per visit after the visit memory freezes; verdict is a closed enum (never customer copy) and a miss writes nothing (owner ruling 2026-09-29 round 3b)' }),
  // Tree & Shrub Fast Complete watch-signal read (GATE_TS_WATCH_LIST, dark): one small Gemini read per
  // photo that returns only watch-list keys for the technician's sheet, OpenAI on a Gemini miss.
  L('ts_watch_signals', 'Tree & shrub watch-list signals (Fast Complete)', 'tree-shrub-assessment.js', 'multimodal', P('treeShrubWatchSignals', 'primary'), P('treeShrubWatchSignals', 'fallback'), { inbound: true, geminiFoldsSystem: true, note: 'GATE_TS_WATCH_LIST, dark; keys only, tech-facing, never customer copy; a miss shows the sheet no read' }),
  // The gated name tie-break (owner ruling 2026-09-29): Sol re-reads an unsure
  // or serious Gemini answer, and Fable breaks a Gemini/Sol NAME disagreement
  // (grass type, what a finding is) only. Single leg, no automatic fallback.
  L('lawn_assessment_referee', 'Lawn visit assessment referee (name tie-break)', 'lawn-visit-referee.js', 'multimodal', R('lawnAssessmentReferee'), null, { inbound: true, note: 'GATE_LAWN_ASSESSMENT_REFEREE; Sol second opinion when Gemini is unsure or serious, Claude Fable 5.1 breaks a grass/finding name disagreement only (owner ruling 2026-09-29)' }),
  // Guarded cross-provider chain (owner ruling 2026-12-18, "go neon"):
  // Gemini 4 Neon primary (30s cap -> Gemini 3.8 Flash retry) -> GPT-6.2 Sol
  // backup through dispatchWithFallback, matching Lawn and photo_scoring.
  L('tree_shrub', 'Tree & shrub assessment', 'tree-shrub-assessment.js, config/models.js', 'multimodal', P('treeShrubAssessment', 'primary'), P('treeShrubAssessment', 'fallback'), { inbound: true, geminiFoldsSystem: true, note: 'Owner 2026-12-18: Gemini 4 Neon (30s cap -> 3.8 Flash retry) -> GPT-6.2 Sol backup; shares MODEL_GEMINI_REPORT_PHOTOS with all non-lawn report photos' }),
  // Sequential ladder like the caption read: Gemini, then the prior Gemini,
  // then Claude VISION only when both miss (treatment-zone-suggest.js attempts).
  L('treatment_zone', 'Treatment-zone suggestion (map)', 'treatment-zone-suggest.js', 'multimodal', E('GEMINI_VISION_MODEL', T('GEMINI_VISION_BEST')), T('GEMINI_VISION_FALLBACK'), { skipsEqualLeg: true, inbound: true, geminiFoldsSystem: true, retry: T('VISION'), note: SHARED_GEMINI_PIN }),
  // Sequential ladder, not a fan-out: analyzePhoto tries Gemini, then the
  // prior Gemini, and reaches Claude VISION only when both miss.
  L('tech_caption_vision', 'Tech social caption · photo read', 'tech-social-caption.js', 'multimodal', E('GEMINI_VISION_MODEL', T('GEMINI_VISION_BEST')), T('GEMINI_VISION_FALLBACK'), { skipsEqualLeg: true, retry: T('VISION'), note: SHARED_GEMINI_PIN }),
  // Estimate imagery uses Gemini, then Sol only on a failed/invalid read.
  // Satellite confidence stays 'single_model'; V2 retains one source's
  // measurement provenance rather than claiming multi-provider agreement.
  L('satellite', 'Satellite / aerial property analysis', 'roof-entry-read.js, config/models.js', 'multimodal', E('GEMINI_VISION_MODEL', T('GEMINI_VISION_BEST')), P('estimateVision', 'fallback'), { inbound: true, geminiFoldsSystem: true, note: 'Gemini → Sol fallback, stopping at the first schema-valid result' }),
  L('property_trio', 'Property lookup trio (stories, roof)', 'property-lookup/ai-property-lookup.js', 'multimodal', T('WORKHORSE'), E('GEMINI_PROPERTY_MODEL', T('GEMINI_VISION_BEST')), { fanout: true, inbound: true, geminiFoldsSystem: true, also: [D(['OPENAI_PROPERTY_MODEL', 'OPENAI_MODEL'], 'gpt-5-mini', { accepts: { providers: ['openai'], cap: 'vision' } })], note: 'consensus of the three legs' }),
  L('property_v2_vision', 'Property lookup v2 · vision legs', 'routes/property-lookup-v2.js, config/models.js', 'multimodal', E('GEMINI_VISION_MODEL', T('GEMINI_VISION_BEST')), P('estimateVision', 'fallback'), { inbound: true, geminiFoldsSystem: true, note: 'Gemini → Sol fallback, stopping at the first schema-valid result' }),
  L('turf_ocr', 'Turf-height gauge OCR', 'turf-height-ocr.js', 'multimodal', E('GEMINI_TURF_OCR_MODEL', T('GEMINI_VISION_BEST')), null, { fanout: true, inbound: true, geminiFoldsSystem: true, also: [T('VISION')], note: 'Claude + Gemini in parallel; consensus of both readings' }),
  L('photo_scoring', 'Completion photo scoring', 'routes/admin-dispatch.js, config/models.js', 'multimodal', P('photoCaptions', 'primary'), P('photoCaptions', 'fallback'), { inbound: true, geminiFoldsSystem: true, note: 'All non-lawn service report photos (owner 2026-12-16): Gemini 4 Neon (30s cap -> 3.8 Flash retry) -> GPT-6.2 Sol backup; own selector MODEL_GEMINI_REPORT_PHOTOS' }),
  L('tech_snap_id', 'Tech Vision Snap-to-ID', 'tech-snap-id.js, config/models.js', 'multimodal', E('GEMINI_VISION_MODEL', T('GEMINI_VISION_BEST')), P('techSnapId', 'fallback'), { note: `field tech 1-tap photo ID (pest, weed/lawn, chemical label, or gate code) with deterministic protocols.json lookup (dark: GATE_TECH_SNAP_ID); Gemini-first, Claude VISION fallback · ${SHARED_GEMINI_PIN}` }),
  L('truck_photo_check', 'Payday truck photo check', 'tech-truck-photo-check.js, config/models.js', 'multimodal', P('truckPhotoCheck', 'primary'), P('truckPhotoCheck', 'fallback'), { note: 'owner 2026-11-27: Gemini 4 Carbon primary, Claude VISION fallback; dark behind GATE_TECH_TRUCK_PHOTO_CHECK' }),
  L('estimate_walkthrough_photos', 'Estimate walkthrough photo captions', 'estimate-walkthrough-ai.js, config/models.js', 'multimodal', R('estimateWalkthroughPhotos'), null, { note: 'GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI, dark; allowlisted Gemini vision only, no cross-provider fallback, human review required before customer display' }),
  L('vision_delta', 'Before / after vision delta', 'vision-delta.js', 'multimodal', P('visionAnalysis', 'primary'), P('visionAnalysis', 'fallback')),
  L('lawn_quality_gate', 'Lawn photo-quality gate', 'lawn-intelligence.js', 'multimodal', P('visionAnalysis', 'primary'), P('visionAnalysis', 'fallback')),
  L('lawn_diag_vision', 'Lawn diagnostic · vision leg', 'lawn-diagnostic-prompt.js', 'multimodal', E('LAWN_VISION_MODEL', T('GEMINI_VISION_BEST')), R('lawnDiagnosisPerceptionBackup'), { inbound: true, geminiFoldsSystem: true, note: 'OpenAI reads the photos when Gemini misses (owner 2026-10-29); if both miss, the Claude VISION score composite' }),
  L('lawn_challenge', 'Lawn diagnostic · adversarial challenge', 'lawn-diagnostic-prompt.js', 'multimodal', T('LAWN_CHALLENGE')),
  L('hero_alt', 'Hero image alt-text', 'content/hero-alt-vision.js', 'multimodal', P('visionAnalysis', 'primary'), P('visionAnalysis', 'fallback')),
  // Generated-image screen (owner ruling 2026-09-25: Sol first, Claude
  // backup) — the blog image text/logo/uniform/van check, a separate call
  // from the hero_alt alt-text pass above (which stays on visionAnalysis).
  L('image_screen', 'Generated image screen', 'content/hero-alt-vision.js', 'multimodal', P('imageScreen', 'primary'), P('imageScreen', 'fallback'), { note: 'blog image text/logo/uniform/van check; Sol first, Claude VISION backs it up' }),
  L('wdo_project_brief', 'WDO project brief + treatment-photo read', 'routes/admin-projects.js', 'multimodal', P('visionAnalysis', 'primary'), P('visionAnalysis', 'fallback'), { note: 'text-only briefs ride contentDraft' }),
  L('invoice_pdf', 'Vendor invoice PDF processing', 'email/invoice-processor.js', 'multimodal', T('ROUTINE'), null, { inbound: true }),
  L('contact_dictation', 'Contact dictation decoder', 'contact-dictation.js', 'multimodal', D('GEMINI_CONTACT_DECODER_MODEL', 'gemini-2.5-pro', { live: true, accepts: { providers: ['gemini'], cap: 'text' } }), null, { inbound: true, geminiFoldsSystem: true }),
  L('address_recovery', 'Address street recovery', 'address-validation/recovery.js', 'multimodal', D('GEMINI_RECOVERY_MODEL', 'gemini-2.5-pro', { live: true, accepts: { providers: ['gemini'], cap: 'text' } }), null, { inbound: true, geminiFoldsSystem: true }),

  // ── Customer voice ──
  L('sms_draft', 'SMS auto-reply draft (routine)', 'sms-shadow-drafter.js', 'voice', R('smsDraftDefault'), P('highStakes', 'fallback'), { inbound: true }),
  L('sms_save_sale', 'SMS draft · save-the-sale', 'sms-shadow-drafter.js', 'voice', R('smsDraftSaveSale'), P('highStakes', 'fallback'), { inbound: true }),
  L('sms_tone', 'SMS tone rewrite', 'routes/admin-communications.js', 'voice', R('smsToneRewrite'), P('customerCopy', 'fallback'), { inbound: true }),
  L('sms_translation', 'SMS test answers in the customer\'s language', 'sms-translation.js', 'voice', P('customerCopy', 'primary'), P('customerCopy', 'fallback'), { inbound: true, note: 'GATE_SMS_ANY_LANGUAGE_TRIAL only; never sends' }),
  L('sms_suggest', 'SMS draft suggestion (comms panel)', 'routes/admin-communications.js', 'voice', P('customerCopy', 'primary'), P('customerCopy', 'fallback'), { inbound: true }),
  L('sms_rich_ai_draft', 'SMS rich cross-channel AI Draft (composer)', 'sms-rich-drafter.js', 'voice', P('smsRichDraft', 'primary'), P('smsRichDraft', 'fallback'), { inbound: true, note: 'GATE_SMS_RICH_AI_DRAFT only; never sends' }),
  L('sms_rich_lead_draft', 'SMS rich inbound new-lead auto-draft (suggest only)', 'sms-rich-lead-drafter.js, sms-rich-drafter.js', 'voice', P('smsRichDraft', 'primary'), P('smsRichDraft', 'fallback'), { inbound: true, note: 'GATE_SMS_RICH_LEAD_DRAFTS only; never sends; 25/day + 3/phone/day cap' }),
  L('estimate_followup', 'Estimate-conversion follow-up SMS', 'estimate-conversion-agent.js, sms-shadow-drafter.js', 'voice', R('smsDraftDefault'), P('highStakes', 'fallback'), { inbound: true, note: 'delegates to the SMS drafter' }),
  // Health probes: one tiny billed call per SMS draft route at boot and every
  // six hours (scheduler.js). No fallback by design — the canary exists to
  // notice the route itself failing.
  L('sms_canary_default', 'SMS draft canary · routine route', 'sms-draft-canary.js', 'voice', R('smsDraftDefault'), null, { note: 'probe at boot + every 6h; alerts the owner when the route stops answering' }),
  L('sms_canary_save_sale', 'SMS draft canary · save-the-sale route', 'sms-draft-canary.js', 'voice', R('smsDraftSaveSale'), null, { note: 'probe at boot + every 6h; alerts the owner when the route stops answering' }),
  L('report_ask', 'Service report Ask Waves answer', 'service-report/report-ask-ai.js', 'voice', P('reportAsk', 'primary'), P('reportAsk', 'fallback'), { inbound: true, note: 'GATE_REPORT_ASK_AI, dark; writes the answer from the report\'s own facts (owner 2026-10-05: Sonnet 5.5), a miss on both legs answers with the fixed-rule text' }),
  L('completion_recap', 'Completion recap (customer-facing)', 'completion-recap.js', 'voice', P('customerCopy', 'primary'), P('customerCopy', 'fallback')),
  L('report_own_note', 'Service report · the technician\'s own note, tidied', 'service-report/report-own-note-writer.js', 'voice', P('customerCopy', 'primary'), P('customerCopy', 'fallback'), { inbound: true, note: 'no caller yet (the own-note report, owner 2026-11-19); an answer that fails a screen gets the fixed sentence' }),
  L('lawn_visit_narratives', 'Lawn + visit-summary narratives', 'service-report/visit-summary-narrative.js', 'voice', P('customerCopy', 'primary'), P('customerCopy', 'fallback')),
  L('social_copy', 'Social post copy', 'social-media.js', 'voice', P('customerCopy', 'primary'), P('customerCopy', 'fallback')),
  L('tech_caption_copy', 'Tech social caption · copy', 'tech-social-caption.js', 'voice', P('customerCopy', 'primary'), P('customerCopy', 'fallback')),
  L('review_ask', 'Review-ask drafting', 'review-ask-drafter.js', 'voice', P('customerCopy', 'primary'), P('customerCopy', 'fallback')),
  L('review_ask_comms', 'Review-ask drafting (customer-comms Day 0 & follow-up)', 'review-ask-drafter.js', 'voice', P('reviewAskComms', 'primary'), P('reviewAskComms', 'fallback'), { note: 'GATE_REVIEW_ASK_DAY0_COMMS, dark; Sonnet 5.5 default' }),
  L('review_wrapup_ai', 'Wrap-up 5-option review note rewrite', 'review-wrapup-ai.js', 'fastText', P('visitFollowupAiRewrite', 'primary'), P('visitFollowupAiRewrite', 'fallback'), { note: 'GATE_VISIT_FOLLOWUP_AI_REWRITE, dark; Haiku 5.5 default, 50/day cap' }),
  L('review_praise_classifier', 'Inbound praise classifier (1-tap review card)', 'review-praise-card.js', 'fastText', P('reviewPraiseClassifier', 'primary'), P('reviewPraiseClassifier', 'fallback'), { inbound: true, note: 'GATE_REVIEW_PRAISE_CARD, dark; Haiku 5.5 default, 50/day cap' }),
  L('review_reply', 'GBP review replies', 'review-reply/drafter.js', 'voice', P('customerCopy', 'primary'), P('customerCopy', 'fallback'), { inbound: true }),
  L('email_reply', 'Email reply drafting', 'email/email-actions.js', 'voice', P('customerCopy', 'primary'), P('customerCopy', 'fallback'), { inbound: true }),
  L('invoice_summary', 'Invoice AI summary', 'invoice-ai-summary.js', 'voice', P('customerCopy', 'primary'), P('customerCopy', 'fallback')),
  L('blog_draft', 'Blog post drafts', 'content/blog-writer.js', 'voice', P('websiteContent', 'primary'), P('websiteContent', 'fallback')),
  L('newsletter', 'Newsletter drafts + autopilot rerank', 'newsletter-draft.js, newsletter-autopilot.js', 'voice', P('newsletterWriter', 'primary'), P('newsletterWriter', 'fallback'), { note: 'owner ruling 2026-09-27: Opus 5.5 effort max' }),
  L('content_misc', 'Content ideas, scheduler copy, automation emails', 'content-scheduler.js, routes/admin-automations.js', 'voice', P('contentDraft', 'primary'), P('contentDraft', 'fallback')),
  // Inbound Sandy calls resolve their own env chain — VOICE_RELAY_INBOUND_MODEL
  // (pinned once per session at conversation construction), else the shared
  // VOICE_RELAY_MODEL, else the VOICE tier. Collections reads VOICE_RELAY_MODEL
  // directly (row below) and never sees the inbound-only override.
  // Unlike every other E() pin here, VOICE_RELAY_INBOUND_MODEL is allowlist
  // -checked by the call site itself (relay-conversation.js
  // resolveSessionModel) — a raw value outside config/models.js MODEL_CATALOG
  // never runs. inboundOverrideParse() reuses that same live resolver instead
  // of re-deriving the allowlist here, so this row can never show a model the
  // runtime would actually refuse. `catalogOnly: true` carries that same fact
  // to the Models tab's picker (PickModelDialog.jsx): a live provider search
  // result that is not in MODEL_CATALOG must not be offered for this lane —
  // it would draft an env value inboundOverrideParse() (and the runtime's own
  // resolveSessionModel) reject outright, falling back after the restart the
  // owner thought would apply it.
  L('voice_relay', `Inbound voice relay (${agentName()})`, 'voice-agent/relay-conversation.js', 'voice', E('VOICE_RELAY_INBOUND_MODEL', E('VOICE_RELAY_MODEL', T('VOICE', { parse: inboundSharedModelParse, fallbackModel: () => MODELS.DEFAULTS.VOICE }), { parse: inboundSharedModelParse }), { parse: inboundOverrideParse, catalogOnly: true, allowed: inboundOverrideAllowed }), null, { note: 'sandbox test calls (VOICE_RELAY_SANDBOX_NUMBER) prefer VOICE_RELAY_SANDBOX_MODEL ahead of this chain; an unknown override id falls back with a logged warning + model_fallback_reason stamp — production inbound allowlist is config/models.js MODEL_CATALOG, Anthropic text models only, excluding requires:"deep" ids' }),
  L('voice_relay_collections', 'Collections outbound calls', 'collections/outbound-voice/collections-conversation.js', 'voice', E('VOICE_RELAY_MODEL', T('VOICE', { parse: inboundSharedModelParse, fallbackModel: () => MODELS.DEFAULTS.VOICE }), { parse: inboundSharedModelParse }), null, { note: 'shares VOICE_RELAY_MODEL with inbound and the same allowlist walk (VOICE_RELAY_MODEL, then MODEL_VOICE, then the code default); VOICE_RELAY_INBOUND_MODEL / VOICE_RELAY_SANDBOX_MODEL are inbound-only and never reach this lane' }),
  L('outreach_drafter', 'Backlink outreach drafting', 'seo/backlink-outreach-drafter.js', 'voice', E('MODEL_OUTREACH_DRAFTER', T('WORKHORSE'))),

  // ── Report writer ──
  L('report_copy', 'Completed-service report copy', 'routes/admin-schedule.js', 'report', P('report', 'primary'), P('report', 'fallback'), { note: 'deterministic safe copy if both miss' }),
  L('treatment_narrative', 'Treatment narrative', 'service-report/treatment-narrative.js', 'report', P('report', 'primary'), P('report', 'fallback')),
  L('lawn_tech_paragraph', 'Lawn report · "From your technician" paragraph', 'service-report/lawn-tech-paragraph.js, service-report/tech-paragraph-engine.js', 'report', P('report', 'primary'), P('report', 'fallback'), { note: 'GATE_LAWN_TECH_PARAGRAPH, dark; one call at completion, frozen, code-validated; nothing stored on a miss' }),
  L('ts_tech_paragraph', 'Tree & shrub report · "From your technician" paragraph', 'service-report/tree-shrub-tech-paragraph.js, service-report/tech-paragraph-engine.js', 'report', P('report', 'primary'), P('report', 'fallback'), { note: 'GATE_TS_TECH_PARAGRAPH, dark; one extraction call at completion (closed-list ids from the note); code writes every sentence from fixed templates; frozen' }),
  L('rodent_narrative', 'Rodent / typed report narrative', 'service-report/rodent-report-narrative.js', 'report', P('report', 'primary'), P('report', 'fallback')),
  L('project_report', 'Project report draft', 'routes/admin-projects.js', 'report', P('report', 'primary'), P('report', 'fallback')),
  L('lawn_diag_writer', 'Lawn diagnostic · customer narrative', 'lawn-diagnostic-prompt.js', 'report', D('LAWN_WRITER_MODEL', 'gpt-5.5', { accepts: { providers: ['openai'], cap: 'text' } }), T('FLAGSHIP')),

  // ── Balanced Q&A ──
  L('estimate_assistant', 'Estimate assistant Q&A', 'estimate-assistant.js', 'qa', R('estimateAssistant'), E('ESTIMATE_ASSISTANT_MODEL', T('WORKHORSE'), { live: true }), { inbound: true }),
  L('knowledge_qa', 'Knowledge-base Q&A', 'knowledge-bridge.js', 'qa', R('knowledgeAnswer'), T('FLAGSHIP')),
  L('ask_waves', 'Ask Waves (public chat)', 'ask-waves-intake.js', 'qa', P('askWaves', 'primary'), E('ASK_WAVES_MODEL', P('askWaves', 'fallback'), { live: true }), { inbound: true }),
  // One file, two policies by caller (wiki-qa.js qaLaneFor): customer-facing
  // and unknown sources stay on highStakes; staff sources ride routineAnswer.
  L('wiki_qa', 'Wiki Q&A · customer-facing callers', 'knowledge/wiki-qa.js', 'qa', P('highStakes', 'primary'), P('highStakes', 'fallback')),
  L('wiki_qa_staff', 'Wiki Q&A · staff callers (tech field lookup, admin)', 'knowledge/wiki-qa.js', 'qa', P('routineAnswer', 'primary'), P('routineAnswer', 'fallback')),
  L('wdo_history', 'WDO history lookup', 'property-lookup/wdo-history-lookup.js', 'qa', T('WORKHORSE'), null, { inbound: true }),
  L('link_investigator', 'Internal-link path investigation', 'seo/link-path-investigator.js', 'qa', T('WORKHORSE')),
  L('seo_advisor', 'SEO advisor + action drafts', 'seo/seo-advisor.js, seo/seo-action-generator.js', 'qa', P('highStakes', 'primary'), P('highStakes', 'fallback')),
  L('ads_advisor', 'Ads campaign advisor', 'ads/campaign-advisor.js', 'qa', P('adsAdvisor', 'primary'), P('adsAdvisor', 'fallback')),
  L('chart_builder_image', 'AI chart builder · image intent read', 'ai-chart-builder.js', 'qa', T('GEMINI_VISION_BEST'), T('FLAGSHIP'), { note: 'image-backed charts only; stage 1 of 2' }),
  L('chart_builder_sql', 'AI chart builder · SQL + chart spec', 'ai-chart-builder.js', 'qa', P('highStakes', 'primary'), P('highStakes', 'fallback'), { note: 'every chart; stage 2' }),

  // ── High-stakes reasoner ──
  L('ib_admin', 'Intelligence Bar · admin', 'routes/admin-intelligence-bar.js', 'reason', E('INTELLIGENCE_BAR_MODEL', T('FLAGSHIP'))),
  L('ib_voice_fast', 'Intelligence Bar · spoken commands, short path', 'intelligence-bar/voice-fast.js', 'fastText', T('VOICE_COMMAND')),
  L('ib_tech', 'Intelligence Bar · tech context', 'routes/admin-intelligence-bar.js', 'reason', E('INTELLIGENCE_BAR_TECH_MODEL', T('FLAGSHIP'), { live: true }), null, { note: 'read-only tools, low max_tokens' }),
  L('ib_tools', 'IB email / SMS / procurement tools', 'intelligence-bar/email-tools.js, intelligence-bar/comms-tools.js, intelligence-bar/procurement-tools.js', 'reason', T('FLAGSHIP')),
  L('commercial_proposal', 'Commercial proposal brief', 'estimator-engine/commercial-proposal.js', 'reason', P('highStakes', 'primary'), P('highStakes', 'fallback')),
  L('tax_advisor', 'Tax advisor weekly report', 'tax-advisor.js', 'reason', T('FLAGSHIP')),
  L('csr_coach', 'CSR call coaching', 'csr/csr-coach.js', 'reason', P('csrCoach', 'primary'), P('csrCoach', 'fallback')),
  L('live_call_spoken_notes', 'Live call · spoken notes and reminders', 'live-call-spoken-notes.js', 'fastText', T('LIVE_CALL'), null, { inbound: true }),
  L('inventory_research', 'Inventory vendor mapping + price research', 'routes/admin-inventory.js', 'reason', T('FLAGSHIP'), null, { note: 'Anthropic web_search tool' }),
  L('lead_synopsis', 'Lead synopsis from call', 'call-recording-processor.js', 'reason', P('leadSynopsis', 'primary'), P('leadSynopsis', 'fallback'), { inbound: true }),
  L('live_call_upset', 'Live call · upset caller check', 'live-call-upset-alert.js', 'fastText', T('LIVE_CALL'), null, { inbound: true }),
  L('call_commitments', 'Call commitments from transcript', 'call-commitments.js', 'reason', T('FLAGSHIP'), null, { inbound: true }),
  L('codex_remediation', 'Content finding auto-fix', 'content/codex-remediation.js', 'reason', T('CONTENT')),
  L('portal_assistant', 'Customer portal assistant', 'ai-assistant/assistant.js', 'reason', T('FLAGSHIP')),
  L('signup_worker', 'Backlink signup worker', 'backlink-agent/signup-worker.js', 'reason', P('highStakes', 'primary'), P('highStakes', 'fallback')),
  L('form_filler', 'Backlink browser form filler (vision)', 'seo/browser-form-filler.js', 'reason', E('MODEL_SIGNUP_FILLER', T('FLAGSHIP'))),

  // ── Deep audit ──
  L('sms_verifier', 'SMS draft fact-check verifier', 'sms-draft-verifier.js, sms-shadow-drafter.js', 'deep', P('smsVerifier', 'primary'), P('smsVerifier', 'fallback'), { inbound: true }),
  L('shadow_judge', 'SMS shadow judge', 'sms-shadow-judge.js', 'deep', T('DEEP'), P('deepAnalysis', 'fallback'), { inbound: true }),
  L('intent_composer', 'Estimator intent composer', 'estimator-engine/intent-composer.js', 'deep', E('ESTIMATOR_ENGINE_MODEL', P('intentComposer', 'primary'), { live: true, parse: (v) => String(v || '').trim() }), P('intentComposer', 'fallback'), { inbound: true, oppositeFallback: P('deepAnalysis', 'fallback'), note: 'prompt carries the call transcript, SMS thread and customer profile' }),
  L('editorial_review', 'Editorial evidence review', 'content/editorial-review.js, llm/deep.js', 'deep', P('deepAnalysis', 'primary'), P('deepAnalysis', 'fallback')),
  L('editorial_repair', 'Editorial draft repair', 'content/editorial-review.js, llm/deep.js', 'deep', P('deepAnalysis', 'primary'), P('deepAnalysis', 'fallback')),
  L('editorial_plan_review', 'Editorial answer plan review', 'content/editorial-review.js, llm/deep.js', 'deep', P('deepAnalysis', 'primary'), P('deepAnalysis', 'fallback')),
  L('fact_check_gate', 'Blog fact-check gate', 'content/fact-check-gate.js', 'deep', E('MODEL_FACTCHECK', P('deepAnalysis', 'primary')), P('deepAnalysis', 'fallback')),
  L('compliance_gate', 'Content compliance gate', 'content/compliance-gate.js', 'deep', E('MODEL_COMPLIANCE', P('deepAnalysis', 'primary')), P('deepAnalysis', 'fallback'), { note: 'GATE_COMPLIANCE ships dark' }),
  L('blog_optimize', 'Blog optimization pass', 'content/blog-writer.js', 'deep', P('deepAnalysis', 'primary'), P('deepAnalysis', 'fallback')),
  L('kb_audit', 'Knowledge-base nightly audit', 'knowledge-base.js', 'deep', T('ROUTINE'), P('deepAnalysis', 'fallback')),
  L('wiki_compiler', 'Wiki compiler + agronomic wiki', 'knowledge/wiki-compiler.js, agronomic-wiki.js', 'deep', T('ROUTINE'), P('deepAnalysis', 'fallback')),
  L('quarantine_arbiter', 'Contact quarantine arbiter', 'contact-quarantine-arbiter.js', 'deep', T('DEEP'), P('deepAnalysis', 'fallback'), { inbound: true }),
  L('alert_clear_agent', 'Alert clear-up agent (shadow)', 'alert-clear-agent.js', 'fastText', P('alertClear', 'primary'), P('alertClear', 'fallback'), { inbound: true, note: 'GATE_ALERT_CLEAR_AGENT=shadow; the proof the model names is checked in code' }),
  L('live_call_early_summary', 'Live call · summary from the live text', 'live-call-early-summary.js', 'fastText', T('LIVE_CALL'), null, { inbound: true }),
  L('call_self_audit', 'Call self-audit', 'call-self-audit.js', 'deep', T('DEEP'), P('deepAnalysis', 'fallback'), { inbound: true }),
  L('call_incidents', 'Call self-audit second reader', 'call-incidents.js', 'fastText', P('fastStructured', 'primary'), P('fastStructured', 'fallback'), { inbound: true, note: 'one leg per call: the provider the audit did NOT answer on (usually the OpenAI primary; the Anthropic fallback when the audit fell back to OpenAI); GATE_CALL_INCIDENTS' }),
  L('live_call_assist', 'Live call · ask, price and open times', 'live-call-assist.js', 'fastText', T('LIVE_CALL'), null, { inbound: true }),
  L('voice_relay_judge', 'Voice relay eval judge', 'eval/voice-relay-judge.js', 'deep', P('voiceJudge', 'primary'), P('voiceJudge', 'fallback'), { inbound: true, note: 'grades synthetic manual replay transcripts when --judge is selected' }),
  L('wdo_appt_brief', 'WDO appointment brief', 'appointment-tagger.js', 'deep', P('deepAnalysis', 'primary'), P('deepAnalysis', 'fallback')),
  L('voice_profile', 'Voice-profile distiller (weekly)', 'voice-profile-distiller.js', 'deep', T('ROUTINE'), P('deepAnalysis', 'fallback')),
  L('extreme_tier', 'Explicit deep audit (EXTREME tier)', 'config/models.js', 'deep', T('EXTREME'), null, { note: 'no automatic lane — deliberate opt-in only' }),

  // ── Managed agents (Anthropic only) ──
  L('agent_lead', 'Lead response agent', 'lead-response-agent-config.js', 'agents', T('FLAGSHIP'), null, { lock: AGENT_LOCK }),
  L('agent_content', 'Content, blog writer, refresh agents', 'content/agents/writer-agent-config.js, content/agents/refresh-agent-config.js', 'agents', T('CONTENT'), null, { lock: AGENT_LOCK }),
  L('agent_meta', 'Meta rewriter agent', 'content/agents/meta-rewriter-config.js', 'agents', T('CONTENT'), null, { lock: AGENT_LOCK }),
  L('agent_backlink', 'Backlink strategy agent', 'seo/backlink-strategy-agent-config.js', 'agents', T('FLAGSHIP'), null, { lock: AGENT_LOCK }),

  // ── Specialized / locked ──
  L('call_extraction', 'Call extraction V2', 'call-recording-processor.js', 'locked',
    S('CALL_EXTRACTION_PROVIDER', { openai: D('CALL_EXTRACTION_MODEL', 'gpt-5.6-sol'), anthropic: T('CALL_EXTRACTION_ANTHROPIC'), gemini: D('GEMINI_EXTRACTION_MODEL', 'gemini-2.5-pro') }),
    null, { inbound: true, geminiFoldsSystem: () => require('../config/feature-gates').callExtractionSystemPromptLive() !== true, lock: LOCK.benchmark('25-call bake-off 2026-07-18 · run a new bake-off to move it'), note: 'CALL_EXTRACTION_PROVIDER=openai|anthropic|gemini picks the primary; kill = gemini' }),
  L('call_extraction_v1', 'Call extraction V1 (runs first; V2 above is the gated shadow)', 'call-recording-processor.js', 'locked', D('GEMINI_EXTRACTION_V1_MODEL', 'gemini-3.5-flash', { accepts: { providers: ['gemini'], cap: 'text' } }), T('CALL_EXTRACTION_ANTHROPIC'), { inbound: true, geminiFoldsSystem: true, lock: LOCK.benchmark('authoritative extractor until V2 is promoted'), note: 'A Gemini provider failure retries the same prompt on Claude (this fallback), then OpenAI (CALL_EXTRACTION_MODEL)' }),
  L('call_research', 'Call-research corpus miner', 'call-research-miner.js', 'locked',
    S('CALL_RESEARCH_PROVIDER',
      { openai: D('CALL_RESEARCH_MODEL', 'gpt-5.6-sol'), anthropic: E('CALL_RESEARCH_MODEL', T('CALL_RESEARCH_ANTHROPIC')), gemini: D('CALL_RESEARCH_MODEL', 'gemini-2.5-pro') },
      // call-research-miner.js:70-72 — the fallback never takes CALL_RESEARCH_MODEL
      { openai: LIT('gpt-5.6-sol', { providers: ['openai'], cap: 'text' }), anthropic: T('CALL_RESEARCH_ANTHROPIC') }),
    null, { inbound: true, geminiFoldsSystem: true, lock: LOCK.benchmark('7-arm bake-off 2026-07-18'), note: 'CALL_RESEARCH_PROVIDER=openai|anthropic|gemini picks the primary; CALL_RESEARCH_MODEL overrides the primary only' }),
  L('transcription', 'Call transcription (primary + long-call verifier)', 'call-recording-processor.js', 'locked', D('OPENAI_TRANSCRIPTION_MODEL', 'gpt-transcribe'), D('GEMINI_TRANSCRIPTION_MODEL', 'gemini-3.5-flash'), { inbound: true, geminiFoldsSystem: true, lock: LOCK.provider('audio pipeline with its own validation') }),
  L('transcript_label', 'Transcript speaker relabeling', 'call-recording-processor.js', 'locked', D(['OPENAI_TRANSCRIPT_LABEL_MODEL', 'OPENAI_MODEL'], 'gpt-5-mini'), null, { lock: LOCK.provider('audio pipeline') }),
  L('contact_pass', 'Second contact-pass STT (spelled emails, addresses)', 'call-contact-pass.js', 'locked', D('OPENAI_CONTACT_PASS_MODEL', 'gemini-transcribe-1', { live: true }), LIT('gpt-transcribe'), { inbound: true, lock: LOCK.benchmark('30-call replay 2026-12-22: Google corrected 4 details the first listen got wrong, gpt-4o-transcribe 3, gpt-transcribe 0'), note: 'OPENAI_CONTACT_PASS_MODEL=gpt-transcribe moves it off Google without a deploy' }),
  L('call_sound_check', 'Call sound check (listens to the recording)', 'call-sound-check.js', 'locked', R('callSoundCheck'), null, { inbound: true, geminiFoldsSystem: true, lock: LOCK.provider('audio input'), note: 'GATE_CALL_SOUND_CHECK; notes only, saved on the call; no second provider hears audio' }),
  L('station_placement', 'Bait stations planned from a county photo', 'station-placement.js', 'locked', T('GEMINI_STATION_PLACEMENT'), null, { lock: LOCK.provider('batch photo reading'), note: 'GATE_STATION_AI_PLACEMENT; batch API at half price, $1 a month cap; no answer = blank map and an office alert' }),
  L('tech_dictation', 'Tech field dictation', 'routes/tech-track.js', 'locked', D('OPENAI_DICTATION_MODEL', 'gpt-transcribe', { live: true }), null, { lock: LOCK.provider('speech-to-text') }),
  L('dictation_cleanup', 'Staff dictation smart cleanup', 'dictation-cleanup.js', 'locked', D('OPENAI_DICTATION_CLEANUP_MODEL', 'gpt-5.6-luna', { live: true }), null, { lock: LOCK.provider('low-latency dictation cleanup'), note: 'GATE_DICTATION_CLEANUP; strips fillers, fixes punctuation, applies spoken self-corrections; fails open to raw transcript' }),
  L('voice_fill_transcription', 'Fast Complete voice fill · speech to text', 'fast-complete-voice-fill.js', 'locked', D('OPENAI_VOICE_FILL_TRANSCRIBE_MODEL', 'gpt-transcribe', { live: true }), null, { inbound: true, lock: LOCK.benchmark('32 recorded visits 2026-10-03: 19-20 forms filled perfectly vs 16 on gpt-4o-transcribe, both primed with the sheet\'s product names'), note: 'GATE_FAST_COMPLETE_VOICE_FILL; the clip is transcribed with the sheet\'s product names, then fast_complete_voice_fill maps it' }),
  L('embeddings', 'Knowledge embeddings', 'llm/embed.js', 'locked', T('OPENAI_EMBEDDING'), null, { lock: LOCK.migration('single provider by design; degrades to full-text search') }),
  // Blog image generation (content/image-generator.js, env BLOG_IMAGE_PROVIDER).
  // Literals are the REAL no-env defaults — computed through the same
  // firstImageChainModel/secondImageChainModel parse helpers the env-override
  // path uses, not a hand-typed slug, so a chain reorder (Images 2.5 leading
  // since 2026-09-25) can't drift the card out of sync with image-generator.js.
  L('image_gen', 'Blog image generation', 'content/image-generator.js', 'locked', D('BLOG_IMAGE_PROVIDER', firstImageChainModel(undefined) || 'gpt-image-2.6-sunburst', { accepts: { providers: ['openai'], cap: 'image' }, parse: firstImageChainModel }), D('BLOG_IMAGE_PROVIDER', secondImageChainModel(undefined) || 'gpt-image-2.5-sunburst', { accepts: { providers: ['openai', 'gemini'], cap: 'image' }, parse: secondImageChainModel }), { lock: LOCK.provider('image chain, env BLOG_IMAGE_PROVIDER'), note: 'effective chain, OpenAI only by default: gpt-image-2.6-sunburst → gpt-image-2.5-sunburst → gpt-image-2 → gpt-image-1.5 → gpt-image-1 (Images 2.6 leads since 2026-11-20, owner: latest model for all ChatGPT image areas; owner 2026-09-24: no pixel watermarks — every Gemini image model is SynthID-marked and is dropped from any chain). ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS=true restores the old interleaved Gemini legs further down the chain (out of this card\'s first two legs) during a deliberate run.' }),
  // Social image generation (social-creative-engine.js, env SOCIAL_IMAGE_PROVIDER)
  // runs the same legs as the blog chain since 2026-11-20 (owner: latest model
  // for all ChatGPT image areas), Images 2.6 first.
  L('social_image_gen', 'Social image generation', 'social-creative-engine.js', 'locked', D('SOCIAL_IMAGE_PROVIDER', firstSocialImageChainModel(undefined) || 'gpt-image-2.6-sunburst', { accepts: { providers: ['openai'], cap: 'image' }, parse: firstSocialImageChainModel }), D('SOCIAL_IMAGE_PROVIDER', secondSocialImageChainModel(undefined) || 'gpt-image-2.5-sunburst', { accepts: { providers: ['openai', 'gemini'], cap: 'image' }, parse: secondSocialImageChainModel }), { lock: LOCK.provider('image chain, env SOCIAL_IMAGE_PROVIDER'), note: 'same legs as the blog chain since 2026-11-20: gpt-image-2.6-sunburst → gpt-image-2.5-sunburst → gpt-image-2 → gpt-image-1.5 → gpt-image-1. ALLOW_PIXEL_WATERMARKED_IMAGE_PROVIDERS=true restores the old interleaved Gemini legs further down the chain during a deliberate run.' }),
  L('video_gen', 'Reels video generation', 'content/video-generator.js', 'locked', T('GEMINI_VIDEO_FAST'), T('GEMINI_VIDEO_QUALITY'), { lock: LOCK.provider('video chain') }),
  L('mentions_prober', 'LLM mentions prober (Claude, OpenAI, Gemini, Perplexity arms)', 'seo/llm-mention-prober.js', 'locked', E('MODEL_MENTIONS', T('WORKHORSE'), { live: true }), null, { lock: LOCK.measurement('each engine is probed directly; a fallback would falsify the measurement'), note: 'OPENAI_MENTIONS_MODEL gpt-4o-search-preview · GEMINI_MENTIONS_MODEL gemini-2.5-flash · PERPLEXITY_MENTIONS_MODEL sonar' }),
  L('sealed_eval', 'SMS sealed-eval exam legs', 'sms-sealed-eval.js', 'locked', T('SMS_SONNET'), T('OPENAI_REPORT_WRITER'), { lock: LOCK.measurement('frozen exam; Gemini / Luna / Opus / Fable measurement legs too') }),
];


// ── Product areas, plain-English descriptions, continuity ─────────────
// Areas are how the owner thinks about the business (not how the code is
// organised); every lane belongs to exactly one.
const AREAS = [
  { key: 'sms', label: 'SMS & messaging', description: 'Texts customers read and the checks around them' },
  { key: 'calls', label: 'Calls', description: 'Recording, transcription, extraction and coaching' },
  { key: 'voice', label: 'Voice AI agent', description: 'The spoken agent on the phone line' },
  { key: 'photos', label: 'Photos & property', description: 'Customer photos, satellite, maps and property lookups' },
  { key: 'estimates', label: 'Estimates & sales', description: 'Leads, quoting help, follow-ups and retention' },
  { key: 'reports', label: 'Service reports', description: 'What the customer receives after a visit' },
  { key: 'email', label: 'Email', description: 'Inbound email handling and replies' },
  { key: 'content', label: 'Content & SEO', description: 'Blog, newsletter, social, reviews and search' },
  { key: 'ib', label: 'Intelligence Bar', description: 'The admin and tech command bar and knowledge' },
  { key: 'portal', label: 'Customer portal', description: 'Self-serve chat on the website and app' },
  { key: 'agents', label: 'Managed agents', description: 'Long-running Anthropic agents' },
  { key: 'office', label: 'Back office', description: 'Books, hiring, inventory and audits' },
];
const LANE_AREA = {
  sms_draft: 'sms',
  sms_save_sale: 'sms',
  sms_canary_default: 'sms',
  sms_canary_save_sale: 'sms',
  sms_tone: 'sms',
  sms_suggest: 'sms',
  estimate_followup: 'sms',
  'sms-commitment-fulfillment': 'sms',
  'sms-commitment-thread-close': 'sms',
  'call-commitment-contact-check': 'calls',
  'call-promise-later-text-check': 'calls',
  'sms-operational-actions': 'sms',
  'email-operational-actions': 'email',
  sms_intent: 'sms',
  sms_service_identity: 'sms',
  sms_translation: 'sms',
  contact_correction: 'sms',
  sms_pathology: 'sms',
  sms_verifier: 'sms',
  shadow_judge: 'sms',
  voice_profile: 'sms',
  sealed_eval: 'sms',
  quarantine_arbiter: 'sms',
  call_extraction: 'calls',
  call_extraction_v1: 'calls',
  call_research: 'calls',
  transcription: 'calls',
  transcript_label: 'calls',
  contact_pass: 'calls',
  call_sound_check: 'calls',
  live_call_early_summary: 'calls',
  alert_clear_agent: 'office',
  call_self_audit: 'calls',
  call_incidents: 'calls',
  live_call_assist: 'calls',
  // Shadow typed decisions ride the nightly call self-audit (and inbound texts
  // in PR 2); one area per lane, so it sits with the audit it is scored against.
  typed_decisions: 'calls',
  typed_decisions_clef: 'calls',
  lead_synopsis: 'calls',
  call_commitments: 'calls',
  live_call_upset: 'calls',
  csr_coach: 'calls',
  live_call_spoken_notes: 'calls',
  contact_dictation: 'calls',
  address_recovery: 'calls',
  tech_dictation: 'calls',
  dictation_cleanup: 'office',
  voice_fill_transcription: 'office',
  parse_when: 'calls',
  voice_relay: 'voice',
  voice_relay_collections: 'voice',
  voice_relay_judge: 'voice',
  pest_id: 'photos',
  pest_id_app: 'photos',
  plant_id: 'photos',
  plant_id_app: 'photos',
  lawn_assessment_referee: 'photos',
  lawn_assess: 'photos',
  lawn_visit_assessment: 'photos',
  lawn_paired_recheck: 'photos',
  ts_watch_signals: 'photos',
  tree_shrub: 'photos',
  treatment_zone: 'photos',
  tech_caption_vision: 'photos',
  satellite: 'photos',
  property_trio: 'photos',
  property_v2_vision: 'photos',
  turf_ocr: 'photos',
  photo_scoring: 'photos',
  tech_snap_id: 'photos',
  truck_photo_check: 'photos',
  estimate_walkthrough_photos: 'photos',
  vision_delta: 'photos',
  lawn_quality_gate: 'photos',
  lawn_diag_vision: 'photos',
  lawn_challenge: 'photos',
  lawn_diag_writer: 'photos',
  wdo_project_brief: 'photos',
  wdo_history: 'photos',
  lead_triage: 'estimates',
  estimate_assistant: 'estimates',
  estimator_sms_signal: 'estimates',
  sms_solicitation: 'estimates',
  sms_lead_extraction: 'estimates',
  intent_composer: 'estimates',
  commercial_proposal: 'estimates',
  churn_classify: 'estimates',
  report_copy: 'reports',
  treatment_narrative: 'reports',
  lawn_tech_paragraph: 'reports',
  ts_tech_paragraph: 'reports',
  rodent_narrative: 'reports',
  project_report: 'reports',
  completion_recap: 'reports',
  report_own_note: 'reports',
  lawn_visit_narratives: 'reports',
  visit_voice_facts: 'reports',
  visit_lane_facts: 'reports',
  visit_typed_facts: 'reports',
  invoice_summary: 'reports',
  wdo_appt_brief: 'reports',
  email_classify: 'email',
  email_classify_router: 'email',
  email_reply: 'email',
  bounce_rescue: 'email',
  invoice_pdf: 'email',
  blog_draft: 'content',
  blog_optimize: 'content',
  newsletter: 'content',
  content_misc: 'content',
  social_copy: 'content',
  social_judge: 'content',
  tech_caption_copy: 'content',
  review_ask: 'content',
  review_ask_comms: 'content',
  review_wrapup_ai: 'content',
  review_praise_classifier: 'content',
  review_reply: 'content',
  review_ask_fact_check: 'content',
  review_ask_repeat_check: 'content',
  lawn_draft_timing_check: 'reports',
  hero_alt: 'content',
  image_screen: 'content',
  editorial_review: 'content',
  editorial_repair: 'content',
  editorial_plan_review: 'content',
  fact_check_gate: 'content',
  compliance_gate: 'content',
  codex_remediation: 'content',
  footprint_claim: 'content',
  business_name_confirm: 'content',
  photo_subject_confirm: 'content',
  seo_intent: 'content',
  seo_advisor: 'content',
  prospect_score: 'content',
  signup_classifier: 'content',
  outreach_drafter: 'content',
  form_filler: 'content',
  signup_worker: 'content',
  link_investigator: 'content',
  mentions_prober: 'content',
  mentions_sentiment: 'content',
  image_gen: 'content',
  social_image_gen: 'content',
  video_gen: 'content',
  events: 'content',
  events_editorial: 'content',
  events_curation: 'content',
  ads_advisor: 'content',
  ib_admin: 'ib',
  ib_voice_fast: 'ib',
  ib_tech: 'ib',
  ib_tools: 'ib',
  chart_builder_image: 'ib',
  chart_builder_sql: 'ib',
  knowledge_qa: 'ib',
  wiki_qa: 'ib',
  wiki_qa_staff: 'ib',
  kb_audit: 'ib',
  wiki_compiler: 'ib',
  embeddings: 'ib',
  extreme_tier: 'ib',
  ask_waves: 'portal',
  ask_waves_emergency_check: 'portal',
  portal_assistant: 'portal',
  agent_lead: 'agents',
  agent_content: 'agents',
  agent_meta: 'agents',
  agent_backlink: 'agents',
  expense_categorize: 'office',
  tax_advisor: 'office',
  inventory_research: 'office',
  job_screen: 'office',
  fast_complete_voice_fill: 'office',
  siteone_deal_end_date: 'office',
};
// One line a person reads to know what the lane does.
const LANE_DESCRIBE = {
  sms_draft: 'Writes the reply to an everyday customer text',
  sms_save_sale: 'Writes the reply when a customer wants to cancel or complains',
  sms_canary_default: 'Checks every six hours that the routine SMS drafting route still answers',
  sms_canary_save_sale: 'Checks every six hours that the save-the-sale SMS drafting route still answers',
  sms_tone: 'Rewrites a staff text in the Waves voice',
  sms_suggest: 'Suggests a reply inside the comms panel',
  estimate_followup: 'Follows up on a quote by text',
  'sms-commitment-fulfillment': 'Checks whether recorded SMS requests were completed',
  'sms-commitment-thread-close': 'Closes an open SMS follow-up when a later text in the same thread says it was done',
  'call-commitment-contact-check': 'Judges whether a person\'s later text or call back delivered what Waves promised on a call (PROMISE_CONTACT_CHECK)',
  'call-promise-later-text-check': 'Decides whether a later text says a call promise the AI found kept was not kept',
  'sms-operational-actions': 'Captures operational facts from customer texts for the profile',
  'access-code-capture': 'Captures gate, door and lockbox codes from customer texts, calls and emails for the profile',
  'email-operational-actions': 'Captures customer asks and staff promises from email',
  sms_intent: 'Works out what an inbound text is asking for',
  sms_service_identity: 'Picks which visit or service a reply\'s open times are for',
  sms_translation: 'Translates a foreign-language text and a test answer to it (never sent)',
  contact_correction: 'Pulls corrected names, emails and addresses out of texts',
  sms_pathology: 'Groups failed drafts by what went wrong',
  sms_verifier: 'Fact-checks a draft before it can send',
  shadow_judge: 'Scores silent drafts against what a human sent',
  voice_profile: 'Distils the house voice from real replies each week',
  sealed_eval: 'The frozen exam that ranks drafting models',
  quarantine_arbiter: 'Decides whether a suspicious contact record is real',
  call_extraction: 'Turns a call into structured facts (V2, shadow)',
  call_extraction_v1: 'Turns a call into structured facts (live extractor)',
  call_research: 'Mines calls for voice-of-customer themes',
  transcription: 'Transcribes recordings, with a long-call verifier',
  transcript_label: 'Labels who is speaking',
  contact_pass: 'Second listen for spelled emails and addresses',
  call_sound_check: 'Listens to each new call recording and notes caller mood, talk-over, rushed answers and risky claims (dark: GATE_CALL_SOUND_CHECK)',
  alert_clear_agent: 'Decides whether each open alert about a customer text, email, voicemail or missed call has been answered; records its verdict and closes nothing (shadow, dark: GATE_ALERT_CLEAR_AGENT)',
  live_call_early_summary: 'Summarizes a call from its live text the moment it ends, with the office\'s next step and what staff promised the caller, until the recording pipeline\'s summary lands (GATE_CALL_EARLY_SUMMARY)',
  call_self_audit: 'Audits the extraction against the transcript',
  call_incidents: 'Second opinion that confirms a self-audit disagreement',
  live_call_assist: 'Reads the last 3 minutes of a live call for what the caller asks, then shows the price and open times on the Live call panel (dark: GATE_CALL_LIVE_ASSIST)',
  lead_synopsis: 'Summarises a new lead from the call',
  live_call_upset: 'Reads the last two minutes of a live call and alerts the owner when the caller sounds upset (dark: GATE_LIVE_CALL_UPSET_ALERT)',
  call_commitments: 'Records what Waves promised on the call (dark: GATE_CALL_COMMITMENTS)',
  csr_coach: 'Coaches the office on how the call went',
  live_call_spoken_notes: 'Reads the staff side of a finished live call for "make a note" and "remind me" and saves the notes and reminders on the call (dark: GATE_CALL_SPOKEN_NOTES)',
  contact_dictation: 'Decodes dictated contact details',
  address_recovery: 'Recovers a street address that did not validate',
  tech_dictation: 'Transcribes field notes from the tech',
  dictation_cleanup: 'Cleans raw staff dictation (strips fillers, fixes punctuation, applies spoken self-corrections; dark: GATE_DICTATION_CLEANUP)',
  voice_fill_transcription: 'Hears what the tech said for Fast Complete voice fill',
  parse_when: 'Reads "next Tuesday morning" into a date',
  voice_relay: `Speaks with callers on the phone line (${agentName()})`,
  voice_relay_collections: 'Speaks with customers on collections calls',
  voice_relay_judge: `Grades ${agentName()}'s eval calls against each scenario's spec`,
  pest_id: 'Identifies the pest in a customer photo',
  pest_id_app: "Identifies the pest in a photo a customer takes in the app's Photo ID",
  plant_id: 'Identifies the grass, weed, shrub or palm in a customer photo, and what may be wrong with it',
  plant_id_app: "Identifies the grass, weed, shrub or palm in a photo a customer takes in the app's Photo ID, and what may be wrong with it",
  typed_decisions: 'Answers fixed yes/no questions about a call or text, recorded for review only (dark)',
  typed_decisions_clef: 'The same fixed questions put to a second provider (Cloudflare Clef) for comparison, recorded for review only (dark)',
  lawn_assessment_referee: 'Breaks a tie when the two photo models name a different grass or lawn problem (dark)',
  lawn_assess: 'Assesses lawn health from a customer photo',
  lawn_visit_assessment: 'Assesses all lawn visit photos for technician review',
  lawn_paired_recheck: "Compares last visit's and today's same-spot lawn photos as pairs: better, same or worse (dark)",
  ts_watch_signals: 'Flags which of this month\'s tree and shrub watch-list items a photo may show, for the technician (dark)',
  tree_shrub: 'Assesses trees and shrubs from a photo',
  treatment_zone: 'Suggests treatment zones on the property map',
  tech_caption_vision: 'Reads a job photo for a caption',
  estimate_walkthrough_photos: 'Drafts plain-English photo observations and protocol notes for admin review on an estimate (dark: GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI)',
  satellite: 'Measures the property from aerial imagery',
  property_trio: 'Looks up stories, roof and lot from imagery',
  property_v2_vision: 'Property lookup v2 image legs',
  turf_ocr: 'Reads the turf height gauge',
  photo_scoring: 'Scores completion photos for the report',
  tech_snap_id: 'Identifies a pest, weed, label, or gate code from a tech field photo (dark: GATE_TECH_SNAP_ID)',
  truck_photo_check: 'Scores payday 7-angle work-truck cleanliness and safety photos (dark: GATE_TECH_TRUCK_PHOTO_CHECK)',
  vision_delta: 'Compares before and after photos',
  lawn_quality_gate: 'Rejects photos too poor to assess',
  lawn_diag_vision: 'Lawn diagnostic: reads the photo',
  lawn_challenge: 'Lawn diagnostic: challenges the diagnosis',
  lawn_diag_writer: 'Lawn diagnostic: writes the customer narrative',
  wdo_project_brief: 'Briefs a WDO project from photos and notes',
  wdo_history: 'Looks up prior WDO history at an address',
  lead_triage: 'Classifies a new web lead',
  estimate_assistant: 'Answers questions while building an estimate',
  estimator_sms_signal: 'Spots a quote request in a text thread',
  sms_solicitation: 'Spots a vendor pitch texted to a Waves line',
  sms_lead_extraction: 'Turns a texted service request into a lead',
  intent_composer: 'Turns a request into an estimator plan',
  commercial_proposal: 'Writes the commercial proposal brief',
  churn_classify: 'Classifies why a customer left',
  report_copy: 'Writes the completed-service report',
  treatment_narrative: 'Writes the treatment narrative',
  lawn_tech_paragraph: 'Writes the lawn report\'s "From your technician" paragraph (GATE_LAWN_TECH_PARAGRAPH)',
  ts_tech_paragraph: 'Picks the facts for the tree & shrub report\'s "From your technician" paragraph; code writes the words (GATE_TS_TECH_PARAGRAPH)',
  rodent_narrative: 'Writes rodent and typed reports',
  project_report: 'Writes the project report',
  completion_recap: 'Writes the short recap the customer gets',
  report_own_note: 'Tidies the technician\'s own visit note into the report text; code checks it word by word against the note',
  lawn_visit_narratives: 'Writes lawn and visit summaries',
  visit_voice_facts: 'Reads where the technician treated and the pests they named from their visit note',
  visit_lane_facts: 'Reads a specialty visit\'s places and findings from the technician\'s visit note',
  visit_typed_facts: 'Reads a typed visit\'s findings from the technician\'s visit note',
  invoice_summary: 'Summarises an invoice in plain words',
  wdo_appt_brief: 'Briefs a WDO appointment',
  email_classify: 'Sorts inbound email',
  email_classify_router: 'Pre-filters clear junk, newsletters, and system mail before Opus email sorting',
  email_reply: 'Drafts email replies',
  bounce_rescue: 'Fixes a bounced address',
  invoice_pdf: 'Reads vendor invoice PDFs',
  blog_draft: 'Writes blog posts',
  blog_optimize: 'Improves a draft post',
  newsletter: 'Writes and ranks the newsletter',
  content_misc: 'Content ideas, scheduler copy, automation emails',
  social_copy: 'Writes social posts',
  social_judge: 'Checks social posts for compliance',
  tech_caption_copy: 'Writes the caption for a tech photo',
  review_ask: 'Writes the review request',
  review_ask_comms: 'Writes personalized review texts from customer communications (GATE_REVIEW_ASK_DAY0_COMMS)',
  review_wrapup_ai: 'Generates 5 varied 1-segment middle-line review options from a Wrap-up note (GATE_VISIT_FOLLOWUP_AI_REWRITE)',
  review_praise_classifier: 'Classifies pre-screened inbound customer praise texts for the 1-tap review card (GATE_REVIEW_PRAISE_CARD)',
  review_reply: 'Replies to Google reviews',
  review_ask_fact_check: 'Checks every sentence of a tech-voice review text against the customer record (GATE_REVIEW_ASK_TECH_VOICE)',
  review_ask_repeat_check: 'Holds a later tech-voice review text that repeats an earlier one (GATE_REVIEW_ASK_TECH_VOICE)',
  lawn_draft_timing_check: 'Rejects a lawn technician report draft whose sentence says when a result will show (lawn v6 copy)',
  hero_alt: 'Writes alt text for hero images',
  image_screen: 'Screens a generated blog image for a wrong text mark, logo, uniform badge or van wrap',
  editorial_review: 'Audits complete article evidence and editorial quality',
  editorial_repair: 'Repairs editorial findings while preserving document structure',
  editorial_plan_review: 'Checks answer-first section plans before drafting',
  fact_check_gate: 'Fact-checks a post before publish',
  compliance_gate: 'Checks a post for banned claims',
  codex_remediation: 'Fixes content findings automatically',
  footprint_claim: 'Checks service-area claims',
  business_name_confirm: 'Checks whether names in a competitor post are real companies',
  photo_subject_confirm: 'Confirms a blog topic is about one pest before its photos are used',
  seo_intent: 'Classifies search intent',
  seo_advisor: 'SEO advice when you press its button, and action drafts',
  prospect_score: 'Scores backlink prospects',
  signup_classifier: 'Classifies backlink signup forms',
  outreach_drafter: 'Drafts backlink outreach',
  form_filler: 'Fills signup forms from a screenshot',
  signup_worker: 'Works through backlink signups',
  link_investigator: 'Investigates internal link paths',
  mentions_prober: 'Asks each AI engine whether it mentions Waves',
  mentions_sentiment: 'Scores those mentions',
  image_gen: 'Generates blog images',
  social_image_gen: 'Generates social post images',
  video_gen: 'Generates Reels clips',
  events: 'Finds community events',
  events_editorial: 'Cleans up event venue/type details',
  events_curation: 'Scores and auto-approves community events for the newsletter',
  ads_advisor: 'Daily Google Ads advice',
  ib_admin: 'The admin command bar',
  ib_voice_fast: 'Reads one spoken command for the admin command bar; code checks it and makes the card (dark: GATE_IB_VOICE_FAST)',
  ib_tech: 'The tech command bar',
  ib_tools: 'Command-bar email, SMS and procurement tools',
  chart_builder_image: 'Chart builder: reads a chart image',
  chart_builder_sql: 'Chart builder: writes the SQL and chart',
  knowledge_qa: 'Answers from the knowledge base',
  wiki_qa: 'Answers from the wiki for customer-facing assistants',
  wiki_qa_staff: 'Answers staff questions from the wiki',
  kb_audit: 'Audits the knowledge base nightly',
  wiki_compiler: 'Compiles sources into wiki entries',
  embeddings: 'Indexes knowledge for search',
  extreme_tier: 'Explicit deep audits you trigger by hand',
  ask_waves: 'Public chat on the website',
  ask_waves_emergency_check: 'Checks each website chat for a medical emergency',
  portal_assistant: 'Assistant inside the customer portal',
  agent_lead: 'Responds to new leads',
  agent_content: 'Content, blog writer and refresh',
  agent_meta: 'Rewrites page meta',
  agent_backlink: 'Backlink strategy',
  expense_categorize: 'Categorises expenses',
  tax_advisor: 'Weekly tax advice',
  inventory_research: 'Matches vendors and researches prices',
  job_screen: 'Screens job applications',
  fast_complete_voice_fill: 'Maps what a tech said onto the Fast Complete sheet',
  siteone_deal_end_date: 'Reads each SiteOne deal email\'s end date for the Monday deals bell (dark: GATE_SITEONE_DEAL_AI_END_DATE)',
};
// Continuity = what catches a regression after a model switch.
//   judged    an LLM judge / replay eval scores output against human truth
//             (shadow judge, sealed exam, call replay eval, social judge, fact gates)
//   verified  a deterministic checker gates the output (report safe-copy gate,
//             estimator floors, transcription validation)
//   unchecked nothing but the owner notices
const JUDGED_LANES = new Set(["blog_draft", "call_extraction", "call_extraction_v1", "call_research", "estimate_followup", "sealed_eval", "sms_draft", "sms_save_sale", "sms_tone", "social_copy"]);
// fact_check_gate is NOT verified: fact-check-gate.js accepts any truthy JSON
// and treats a missing findings array as "no findings", so `{}` passes.
const VERIFIED_LANES = new Set(["commercial_proposal", "completion_recap", "compliance_gate", "fast_complete_voice_fill", "image_screen", "intent_composer", "lawn_visit_narratives", "photo_scoring", "project_report", "report_copy", "report_own_note", "rodent_narrative", "siteone_deal_end_date", "transcription", "treatment_narrative", "turf_ocr"]);

// ── Resolution ────────────────────────────────────────────────────────
function firstSetEnv(names) {
  for (const name of names) {
    if (process.env[name]) return name;
  }
  return null;
}

function selectorEnvNames(sel) {
  return [sel.env, ...(SELECTOR_ENV_ALIASES[sel.key] || [])];
}

function resolveSelectors() {
  return SELECTORS.map((sel) => {
    const current = MODELS[sel.key];
    const names = selectorEnvNames(sel);
    const overrideEnv = firstSetEnv(names);
    // What the selector returns to once the ACTIVE override is deleted: the
    // next set alias in the chain (MODEL_OPENAI_BEST behind MODEL_OPENAI_BALANCED),
    // else the registry default (null for a derived selector — it follows its parent).
    const afterUnpin = overrideEnv ? names.slice(names.indexOf(overrideEnv) + 1).map((n) => process.env[n]).find(Boolean) || null : null;
    return {
      key: sel.key,
      env: sel.env,
      description: sel.description,
      accepts: sel.accepts,
      lock: sel.lock || null,
      current,
      provider: providerOf(current),
      overridden: !!overrideEnv,
      overrideEnv,
      // What the selector returns to when its override is deleted (null for
      // a selector that derives from another — it follows that one instead).
      codeDefault: MODELS.DEFAULTS[sel.key] || null,
      unpinnedModel: overrideEnv ? afterUnpin || MODELS.DEFAULTS[sel.key] || null : null,
      // `derivesFrom`: config/models.js defaults this selector to another one
      // (OPENAI_EVENTS_INGEST = MODEL_EVENTS_INGEST || OPENAI_BALANCED), so while
      // it is not set in env, a change to the parent moves it too.
      derivesFrom: sel.derivesFrom || null,
      derived: !!sel.derivesFrom && !overrideEnv,
      laneCount: 0,
    };
  });
}

const SELECTOR_BY_KEY = Object.fromEntries(SELECTORS.map((s) => [s.key, s]));

// A ROUTES / TEXT_POLICIES leg is attributed to its registry selector only
// while the selector still supplies that exact model.
function resolveAttributed(model, selKey, path) {
  const attributed = selKey && MODELS[selKey] === model ? selKey : null;
  return { model, selector: attributed, via: `${path}${attributed ? ` → ${attributed}` : ''}`, pinEnv: null, pinned: false, live: false, accepts: attributed ? SELECTOR_BY_KEY[attributed].accepts : null };
}

// One env pin's own state, before any fallback: which alias is set (`setEnv`
// is the name to DELETE, not the canonical first name the composer writes),
// the model it yields (through ref.parse when the call site validates or
// decodes the value), and `afterUnpin` — the next lower-priority alias still
// set, which is what the leg runs on once `setEnv` is deleted.
function envLink(ref) {
  const names = Array.isArray(ref.env) ? ref.env : [ref.env];
  const setName = names.find((n) => process.env[n]) || null;
  const raw = setName ? process.env[setName] : null;
  const model = raw ? (ref.parse ? ref.parse(raw) : raw) || null : null;
  const afterUnpin = setName ? names.slice(names.indexOf(setName) + 1).map((n) => process.env[n]).find(Boolean) || null : null;
  return { env: names[0], setEnv: setName, model, accepted: !!model, afterUnpin };
}

// D(env, literal): `process.env.PIN || 'literal'`.
function resolveEnvLiteral(ref) {
  const link = envLink(ref);
  const model = link.model || ref.literal;
  const via = link.setEnv ? `${link.setEnv}${link.setEnv !== link.env ? ' (alias)' : ''}` : `${link.env} (code default)`;
  return { model, selector: null, via, pinEnv: link.env, setEnv: link.setEnv, pinned: !!link.setEnv, unpinnedModel: link.afterUnpin || ref.literal, live: ref.live, accepts: ref.accepts || { providers: [providerOf(model)], cap: 'text' } };
}

// E(env, base): `process.env.PIN || <base>`, where base may itself be an E()
// (voice_relay: VOICE_RELAY_INBOUND_MODEL → VOICE_RELAY_MODEL → VOICE tier).
//
// `chain` is the whole env chain, highest precedence first, each link with its
// own accepted/rejected verdict; `chainBase` is the selector / model at the
// bottom. The composer (client/src/pages/admin/agents/modelDraft.js walkChain)
// resolves every draft question — where a leg lands, which env moves it,
// whether it still follows a selector — by walking this one list with the
// draft applied, instead of re-deriving the chain from summary flags.
//
// `pinned` = the model comes from an env rather than the selector (the tab's
// selector-follower lists key on `!pinned`). An override ref.parse REJECTED
// is set but not in effect, so the leg is pinned exactly when its base is.
// `dependsOnEnvs` lists lower envs the CURRENT resolution rides (non-empty
// only when this leg's own pin is not in effect).
function resolveEnvChain(ref) {
  const link = envLink(ref);
  const base = resolveRef(ref.ref);
  const own = link.accepted;
  const dependsOnEnvs = own ? [] : [...(base.pinEnv ? [base.pinEnv] : []), ...(base.dependsOnEnvs || [])];
  const chain = [link, ...(base.chain || [])];
  const chainBase = base.chainBase || { selector: base.selector || null, model: base.model };
  const allowedIds = ref.catalogOnly && ref.allowed ? ref.allowed() : null;
  // When an allowlist names another provider's model, the picker filters by
  // `providers` before `allowedIds`, so every allowed id's provider joins.
  const providers = base.accepts && allowedIds ? [...new Set([...base.accepts.providers, ...allowedIds.map(providerOf)])] : null;
  const accepts = ref.catalogOnly ? { ...base.accepts, ...(providers ? { providers } : {}), catalogOnly: true, allowedIds } : base.accepts;
  const via = own ? `${link.setEnv} (pinned)` : link.setEnv ? `${link.setEnv} rejected → ${base.via}` : `${link.env} → ${base.via}`;
  return {
    model: own ? link.model : base.model,
    selector: base.selector,
    via,
    pinEnv: link.env,
    setEnv: link.setEnv,
    pinned: own || !!base.pinned,
    unpinnedModel: link.afterUnpin || base.model,
    live: ref.live,
    accepts,
    dependsOnEnvs,
    chain,
    chainBase,
  };
}

// Resolve a ref to { model, selector, via, pinEnv, pinned, live, accepts }.
// `selector` is the registry selector the value ultimately comes from (null
// for out-of-registry literals); `via` is the human-readable path.
function resolveRef(ref) {
  if (!ref) return null;
  switch (ref.kind) {
    case 'tier': {
      const sel = SELECTOR_BY_KEY[ref.key];
      const current = MODELS[ref.key];
      const refused = !!ref.parse && !ref.parse(current);
      return { model: refused ? ref.fallbackModel() : current, selector: ref.key, via: refused ? `${ref.key} rejected → code default` : ref.key, pinEnv: null, pinned: false, live: false, accepts: sel ? sel.accepts : null };
    }
    case 'route':
      return resolveAttributed(MODELS.ROUTES[ref.key]?.model, ROUTE_SELECTOR[ref.key], `ROUTES.${ref.key}`);
    case 'policy':
      return resolveAttributed(MODELS.TEXT_POLICIES[ref.key]?.[ref.leg]?.model, POLICY_SELECTOR[ref.key]?.[ref.leg], `TEXT_POLICIES.${ref.key}.${ref.leg}`);
    case 'literal':
      return { model: ref.model, selector: null, via: 'code constant', pinEnv: null, pinned: false, unpinnedModel: ref.model, live: false, accepts: ref.accepts || { providers: [providerOf(ref.model)], cap: 'text' } };
    case 'env':
      return ref.literal !== undefined ? resolveEnvLiteral(ref) : resolveEnvChain(ref);
    default:
      return null;
  }
}

function withProvider(leg) {
  if (!leg) return null;
  return { ...leg, provider: providerOf(leg.model) };
}

// Provider switch → { primary, fallback } the way the two call sites do it.
function resolveSwitch(ref) {
  const raw = process.env[ref.env];
  const provider = raw && ref.legs[raw] ? raw : 'openai';
  const primary = resolveRef(ref.legs[provider]);
  const fallbackLegs = ref.fallbackLegs || ref.legs;
  const fallbackRef = provider === 'anthropic' ? fallbackLegs.openai : fallbackLegs.anthropic;
  const fallback = resolveRef(fallbackRef);
  const tag = (leg) => ({ ...leg, via: `${ref.env}=${provider}${raw ? '' : ' (default)'} → ${leg.via}` });
  return { primary: tag(primary), fallback: fallback ? tag(fallback) : null };
}

function resolveLaneLegs(lane) {
  if (lane.primary.kind === 'switch') return resolveSwitch(lane.primary);
  const primary = resolveRef(lane.primary);
  const baseFallback = resolveRef(lane.fallback);
  const fallback = lane.oppositeFallback && baseFallback && providerOf(primary?.model) === providerOf(baseFallback.model)
    ? resolveRef(lane.oppositeFallback)
    : baseFallback;
  return { primary, fallback };
}

function getSwitchboard() {
  const selectors = resolveSelectors();
  const byKey = Object.fromEntries(selectors.map((s) => [s.key, s]));
  const lanes = LANES.map((lane) => {
    const legs = resolveLaneLegs(lane);
    const primary = withProvider(legs.primary);
    let fallback = withProvider(legs.fallback);
    let retry = withProvider(resolveRef(lane.retry));
    // On a `skipsEqualLeg` lane the implementation guards `FALLBACK !== MODEL`
    // and never calls a leg that resolves to the same model as the one before
    // it. The leg is MARKED, not dropped: its selector still moves the lane (a
    // split GEMINI_VISION_FALLBACK_MODEL re-arms five photo ladders), so the
    // change composer and previews keep the dependency; the card hides
    // `skipped` legs from the chain sentence. Ladders without the flag (e.g.
    // video_gen) call every leg regardless, so nothing is marked there.
    const sameLeg = (a, b) => !!(a && b && a.model === b.model && a.provider === b.provider);
    if (lane.skipsEqualLeg) {
      if (sameLeg(fallback, retry)) retry = { ...retry, skipped: true };
      if (sameLeg(primary, fallback)) fallback = { ...fallback, skipped: true };
    }
    const also = (lane.also || []).map((ref) => withProvider(resolveRef(ref)));
    const registration = lane.lock?.kind === 'registration';
    if (primary.selector && byKey[primary.selector] && !primary.pinned && !registration) byKey[primary.selector].laneCount += 1;
    return {
      id: lane.id,
      name: lane.name,
      describe: LANE_DESCRIBE[lane.id] || null,
      area: LANE_AREA[lane.id] || 'office',
      continuity: JUDGED_LANES.has(lane.id) ? 'judged' : VERIFIED_LANES.has(lane.id) ? 'verified' : 'unchecked',
      file: lane.file,
      policy: lane.policy,
      primary,
      fallback,
      retry,
      also,
      applies: registration ? 'registration' : primary.live ? 'live' : 'restart',
      lock: lane.lock || null,
      fanout: !!lane.fanout,
      inbound: !!lane.inbound,
      geminiFoldsSystem: typeof lane.geminiFoldsSystem === 'function' ? !!lane.geminiFoldsSystem() : !!lane.geminiFoldsSystem,
      skipsEqualLeg: !!lane.skipsEqualLeg,
      note: lane.note || null,
    };
  });
  const models = { ...MODEL_CATALOG };
  for (const lane of lanes) {
    for (const leg of [lane.primary, lane.fallback, lane.retry, ...lane.also]) {
      if (leg?.model && !models[leg.model]) models[leg.model] = catalogEntry(leg.model);
    }
  }
  for (const s of selectors) {
    if (s.current && !models[s.current]) models[s.current] = catalogEntry(s.current);
  }
  return {
    generatedAt: new Date().toISOString(),
    models,
    selectors,
    policies: POLICIES,
    areas: AREAS,
    lanes,
  };
}

function warnUncataloguedModels(log = console) {
  try {
    const { lanes } = getSwitchboard();
    const missing = new Set();
    for (const lane of lanes) {
      if (lane.policy === 'locked') continue;
      for (const leg of [lane.primary, lane.fallback, lane.retry, ...(lane.also || [])]) {
        if (leg?.model && !MODEL_CATALOG[leg.model]) missing.add(`${lane.id}:${leg.model}`);
      }
    }
    if (missing.size) {
      log.warn(`[model-switchboard] WARN resolved model(s) missing from MODEL_CATALOG: ${[...missing].join(', ')}`);
    }
  } catch (err) {
    log.warn(`[model-switchboard] catalog boot check failed: ${err.message}`);
  }
}

module.exports = {
  getSwitchboard,
  warnUncataloguedModels,
  resolveRef,
  providerOf,
  // exported for the drift test
  LANES,
  SELECTORS,
  POLICIES,
  AREAS,
  LANE_AREA,
  LANE_DESCRIBE,
  ROUTE_SELECTOR,
  POLICY_SELECTOR,
  MODEL_CATALOG,
};
