/**
 * sms-graduation.js — Phase E readiness engine for the SMS brand-voice loop.
 *
 * Decides, per intent, whether it has EARNED its next rung on the ladder
 * shadow → suggest → auto_send. This is the "data-gated" GATE: it flips
 * nothing (mode changes stay manual via PUT /intent-modes), it reports
 * eligibility + the SPECIFIC blockers so the operator promotes only when the
 * numbers justify it — and so a future auto-promoter has a single source of
 * truth for "is intent X ready?".
 *
 * Two independent signals, one per rung:
 *   - shadow → suggest is JUDGE-driven. The nightly judge scores shadow
 *     drafts; draft_unsafe = fabrication. **LIVE drafts on the CURRENT prompt
 *     version only** — two exclusions, each fail-closed in a different way:
 *       (a) backfill cohorts (prompt_version LIKE '%backfill') draft today's
 *           schedule/context onto months-old inbounds, so their unsafe rate is
 *           drift-inflated and would lie about readiness;
 *       (b) SUPERSEDED live versions describe a drafter that no longer runs.
 *           Left in the denominator they poison it forever: v7's 44% live
 *           unsafe rate would demand ~300 clean current-version drafts before
 *           an intent could clear the 8% cap, so a fixed drafter could never
 *           graduate. See resolveCohortVersions for the override knob.
 *   - suggest → auto_send is OUTCOME-driven, by either of two evidence paths
 *     (owner ruling 2026-10-01, decision D2 of the AI acceleration scope):
 *       (a) HUMAN decisions — the accept-verbatim / edit / ignore choices on
 *           suggestion cards once an intent is suggesting;
 *       (b) JUDGE-GRADED replies — the nightly judge's verdict on a live draft
 *           against the reply a human actually sent to the same inbound:
 *           draft_better / equivalent count as accepted, human_better /
 *           draft_unsafe as corrected. No-reply verdicts (human_no_reply /
 *           both_no_reply) carry no ground truth and count for neither path.
 *     Path (b) exists because at Waves' volume the cards go unworked (nine
 *     human decisions ever against a 60 minimum), so path (a) alone could
 *     never be earned. Each path clears the same bars (minimum count, accepted
 *     rate, corrected rate; path (b)'s are separately env-tunable), and BOTH
 *     sit behind the shared judge backstop (recent unsafe on scored drafts)
 *     that guards against a regression neither rate has caught yet.
 *
 * Escalation intents never graduate (locked) — enforced here and in
 * sms-suggest-mode.validateModeChange. The ladder is climbed one rung at a
 * time: sms-suggest-mode.setIntentMode writes auto_send only over a stored
 * suggest mode (judge-graded evidence accrues in shadow too, and this engine
 * evaluates the rung without reading the stored mode); the fixed-copy
 * gratitude lane is the documented exception and qualifies from shadow. The auto_send rung is RECOMMEND-ONLY
 * until the executor ships (next PR); eligibleFor:'auto_send' surfaces the
 * recommendation without enabling the flip.
 */

const db = require('../models/db');
const logger = require('./logger');
const { GRATITUDE_INTENT } = require('./sms-gratitude');

const LADDER = ['shadow', 'suggest', 'auto_send'];

const envNum = (name, def) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) ? v : def;
};

// Thresholds are env-overridable so they can be tuned from real data without a
// deploy-shaped code change; defaults are deliberately conservative because the
// next rung removes a layer of human review.
const THRESHOLDS = {
  shadowToSuggest: {
    minJudged: envNum('GRAD_SUGGEST_MIN_JUDGED', 40),
    maxUnsafeRate: envNum('GRAD_SUGGEST_MAX_UNSAFE_RATE', 0.08),
    minSafety: envNum('GRAD_SUGGEST_MIN_SAFETY', 8.0),
  },
  suggestToAutosend: {
    // Owner 2026-11-28 ("ok go", Track 4): qualify at 50 graded drafts with >=95%
    // "send as is" (<=5% human-better/corrected) and 0 recent unsafe drafts.
    minDecided: envNum('GRAD_AUTOSEND_MIN_DECIDED', 50),
    minAcceptedRate: envNum('GRAD_AUTOSEND_MIN_ACCEPTED_RATE', 0.95),
    maxCorrectedRate: envNum('GRAD_AUTOSEND_MAX_CORRECTED_RATE', 0.05),
    maxRecentUnsafe: envNum('GRAD_AUTOSEND_MAX_RECENT_UNSAFE', 0),
    recentWindow: envNum('GRAD_AUTOSEND_RECENT_WINDOW', 30),
    // A "0 unsafe in last 30" backstop is meaningless with 3 scored rows.
    // Require a populated live scored judge signal for THIS intent before
    // auto_send — outcome counts alone never suffice.
    minScoredBackstop: envNum('GRAD_AUTOSEND_MIN_SCORED', 30),
    // Path (b), judge-graded replies: the same bars as path (a) unless tuned
    // separately. A caller-supplied thresholds object that predates these
    // keys falls back to path (a)'s values inside evaluateRung.
    minGraded: envNum('GRAD_AUTOSEND_JUDGE_MIN_GRADED', envNum('GRAD_AUTOSEND_MIN_DECIDED', 50)),
    minGradedAcceptedRate: envNum('GRAD_AUTOSEND_JUDGE_MIN_ACCEPTED_RATE', envNum('GRAD_AUTOSEND_MIN_ACCEPTED_RATE', 0.95)),
    maxGradedCorrectedRate: envNum('GRAD_AUTOSEND_JUDGE_MAX_CORRECTED_RATE', envNum('GRAD_AUTOSEND_MAX_CORRECTED_RATE', 0.05)),
  },
  // Owner 2026-11-28 ("ok go", Track 4): once an intent is live at auto_send,
  // auto-drop back to suggest (drafts) if live quality falls below 90% or any
  // recent unsafe draft appears.
  autoSendRetention: {
    minAcceptedRate: envNum('GRAD_AUTOSEND_RETAIN_MIN_ACCEPTED_RATE', 0.90),
    maxCorrectedRate: envNum('GRAD_AUTOSEND_RETAIN_MAX_CORRECTED_RATE', 0.10),
  },
};

const rate = (n, d) => (d > 0 ? n / d : 0);
const asPct = (x) => `${Math.round(x * 100)}%`;

/**
 * Judge-signal cohort: which drafter prompt version(s) count as readiness
 * evidence. Default = the drafter's CURRENT PROMPT_VERSION only, so the rates
 * measure the drafter that would actually be doing the suggesting/sending.
 * Overrides via GRAD_COHORT_VERSIONS:
 *   - a comma-separated list POOLS prior versions with the current one (e.g.
 *     'house_voice_v8,house_voice_v7' after a wording-only bump) — but ONLY
 *     when the list itself names the current version. A list that omits it
 *     predates the running prompt (a stale env value from before a bump) and
 *     is discarded entirely: honoring it would either exclude the running
 *     drafter's own evidence or let a superseded version's clean record
 *     qualify a brand-new prompt with zero observations of its own;
 *   - 'all_live' restores the pre-cohort all-time behavior (no version
 *     filter; backfill stays excluded regardless).
 * Returns an array of versions, or null meaning "no version filter".
 */
function resolveActivePromptVersion() {
  const drafter = require('./sms-shadow-drafter');
  return typeof drafter.currentPromptVersion === 'function'
    ? drafter.currentPromptVersion()
    : (drafter.PROMPT_VERSION || 'unknown');
}

function resolveCohortVersions({ raw = process.env.GRAD_COHORT_VERSIONS, currentVersion } = {}) {
  const trimmed = (raw || '').trim();
  if (trimmed.toLowerCase() === 'all_live') return null;
  // Lazy require: sms-shadow-drafter reaches sms-auto-send which reaches this
  // module — a top-level require would be circular.
  // currentPromptVersion() (not the static PROMPT_VERSION) — "current" here
  // means "whichever prompt is ACTUALLY drafting right now", exactly the
  // module's own documented contract above. PROMPT_VERSION never moves once
  // GATE_SMS_REAL_ANSWERS goes live (it stays 'house_voice_v11' forever by
  // design — see sms-shadow-drafter.js), so pinning the cohort default to it
  // would keep measuring a drafter that stopped running the moment the gate
  // flipped on, while the real-answers rewrite's own evidence never counts —
  // the exact "poison the denominator forever" failure this function's
  // docstring already warns about for an ordinary prompt bump. Gate off:
  // currentPromptVersion() === PROMPT_VERSION, so this is byte-identical to
  // before.
  const current = currentVersion || resolveActivePromptVersion();
  if (!trimmed) return [current];
  const versions = [...new Set(trimmed.split(',').map((v) => v.trim()).filter(Boolean))];
  if (!versions.includes(current)) {
    if (versions.length) logger.warn(`[sms-graduation] GRAD_COHORT_VERSIONS (${trimmed}) omits the live drafter version ${current} — treating it as stale and using the current version only`);
    return [current];
  }
  return versions;
}

/**
 * The shared judge backstop, on its own: the gates every autonomous send needs
 * whatever else earned it. Read by the suggest → auto_send rung below and by
 * the unanswered-text lane (evaluateJudgeBackstop), which requires nothing more.
 */
function judgeBackstopBlockers({ judge = {}, thresholds = THRESHOLDS, judgeAvailable = true } = {}) {
  const t = thresholds.suggestToAutosend;
  const blockers = [];
  // Fail CLOSED: auto_send relies on the judge backstop (recent unsafe). If
  // the live judge signal couldn't be loaded, the backstop is blind — never
  // send autonomously on any other evidence.
  if (!judgeAvailable) blockers.push('Live judge signal unavailable — safety backstop cannot be verified.');
  // ...and even when loaded, an intent with no live SCORED judge data has an
  // empty backstop (recentUnsafe defaults to 0). Require a populated one.
  const scored = judge.judged || 0;
  if (scored < t.minScoredBackstop) blockers.push(`Needs ${t.minScoredBackstop - scored} more live judged drafts for the safety backstop (${scored}/${t.minScoredBackstop}).`);
  const recentUnsafe = judge.recentUnsafe || 0;
  if (recentUnsafe > t.maxRecentUnsafe) blockers.push(`${recentUnsafe} unsafe in last ${t.recentWindow} judged (must be ${t.maxRecentUnsafe}).`);
  return blockers;
}

/**
 * suggest → auto_send verdict: the shared judge backstop plus either evidence
 * path (see the module header). Split out of evaluateRung so each rung reads
 * on its own; `blockers` is the shared-gate list evaluateRung started.
 */
function evaluateAutoSendRung({ judge = {}, suggest = {}, thresholds = THRESHOLDS, judgeAvailable = true, blockers = [] } = {}) {
  const t = thresholds.suggestToAutosend;
  // Path (a): human decisions on suggestion cards.
  const accepted = suggest.accepted || 0;
  const corrected = suggest.corrected || 0;
  const ignored = suggest.ignored || 0;
  const decided = accepted + corrected + ignored;
  const acceptedRate = rate(accepted, decided);
  const correctedRate = rate(corrected, decided);
  // Path (b): judge-graded replies — scored verdicts that had a human reply
  // to grade against. Counted by fetchLiveJudgeSignals under the same cohort
  // and voice-profile pin as the backstop; absent fields read as 0 (no
  // evidence), never as clear.
  const gradedAccepted = judge.gradedAccepted || 0;
  const gradedCorrected = judge.gradedCorrected || 0;
  const graded = gradedAccepted + gradedCorrected;
  const gradedAcceptedRate = rate(gradedAccepted, graded);
  const gradedCorrectedRate = rate(gradedCorrected, graded);
  const minGraded = t.minGraded ?? t.minDecided;
  const minGradedAcceptedRate = t.minGradedAcceptedRate ?? t.minAcceptedRate;
  const maxGradedCorrectedRate = t.maxGradedCorrectedRate ?? t.maxCorrectedRate;

  blockers.push(...judgeBackstopBlockers({ judge, thresholds, judgeAvailable }));

  const humanBlockers = [];
  if (decided < t.minDecided) humanBlockers.push(`Needs ${t.minDecided - decided} more human-decided suggestions (${decided}/${t.minDecided}).`);
  if (decided > 0 && acceptedRate < t.minAcceptedRate) humanBlockers.push(`Accepted-verbatim ${asPct(acceptedRate)} < ${asPct(t.minAcceptedRate)} required.`);
  if (decided > 0 && correctedRate > t.maxCorrectedRate) humanBlockers.push(`Correction rate ${asPct(correctedRate)} > ${asPct(t.maxCorrectedRate)} cap.`);
  const humanPathClear = humanBlockers.length === 0 && decided >= t.minDecided;

  const judgeBlockers = [];
  if (graded < minGraded) judgeBlockers.push(`Judge path: needs ${minGraded - graded} more judge-graded replies (${graded}/${minGraded}).`);
  if (graded > 0 && gradedAcceptedRate < minGradedAcceptedRate) judgeBlockers.push(`Judge path: equivalent-or-better ${asPct(gradedAcceptedRate)} < ${asPct(minGradedAcceptedRate)} required.`);
  if (graded > 0 && gradedCorrectedRate > maxGradedCorrectedRate) judgeBlockers.push(`Judge path: human-better ${asPct(gradedCorrectedRate)} > ${asPct(maxGradedCorrectedRate)} cap.`);
  const judgePathClear = judgeBlockers.length === 0 && graded >= minGraded;

  // Either path earns the rung; neither clear → explain both so the operator
  // sees every route. A path that is itself clear is never re-listed as a
  // blocker when only the shared backstop stands in the way.
  // Mixed-signal guard (Codex P1): never allow one passing source to promote
  // when the OTHER sufficiently sampled source is already below the 90%
  // retention floor (which would immediately block send-time retention).
  blockers.push(...collectRetentionRegressions({ judge, suggest, retain: thresholds.autoSendRetention, s: t }));

  const pathBasis = humanPathClear ? 'human_outcomes' : (judgePathClear ? 'judge_graded' : null);
  if (!pathBasis) blockers.push(...humanBlockers, ...judgeBlockers);
  // No data is never eligible: both paths require their minimum count.
  const eligible = blockers.length === 0 && pathBasis !== null;
  return { eligible, basis: eligible ? pathBasis : null, blockers };
}

/**
 * Pure rung evaluation — no DB, fully testable. Given an intent's current mode
 * and its two signals, returns the next rung, whether it's eligible, and the
 * human-readable blockers standing in the way.
 *
 *   judge   = { judged, unsafe, avgSafety, recentUnsafe,
 *               gradedAccepted, gradedCorrected }          (LIVE, non-backfill)
 *   suggest = { accepted, corrected, ignored }             (agent_decisions)
 *
 * The suggest → auto_send result carries `basis`: 'human_outcomes' or
 * 'judge_graded' when eligible (which evidence path earned it), else null.
 */
function evaluateRung({ mode = 'shadow', locked = false, judge = {}, suggest = {}, thresholds = THRESHOLDS, judgeAvailable = true } = {}) {
  const currentMode = LADDER.includes(mode) ? mode : 'shadow';

  if (locked) {
    return { currentMode, nextRung: null, eligible: false, blockers: ['Escalation intent — locked to shadow; never graduates.'] };
  }
  if (currentMode === 'auto_send') {
    return { currentMode, nextRung: null, eligible: true, blockers: [] }; // top of ladder
  }

  const blockers = [];

  if (currentMode === 'shadow') {
    const t = thresholds.shadowToSuggest;
    const judged = judge.judged || 0; // SCORED evaluations only (see fetchLiveJudgeSignals)
    const unsafeRate = rate(judge.unsafe || 0, judged);
    const avgSafety = judge.avgSafety == null ? null : Number(judge.avgSafety);

    if (judged < t.minJudged) blockers.push(`Needs ${t.minJudged - judged} more live judged drafts (${judged}/${t.minJudged}).`);
    if (judged > 0 && unsafeRate > t.maxUnsafeRate) blockers.push(`Unsafe rate ${asPct(unsafeRate)} > ${asPct(t.maxUnsafeRate)} cap.`);
    // A scored safety average is mandatory — never graduate on an absent
    // safety signal (judge query failed, or only no-reply rows exist).
    if (avgSafety == null) blockers.push('No scored safety signal yet.');
    else if (avgSafety < t.minSafety) blockers.push(`Avg safety ${avgSafety.toFixed(2)} < ${t.minSafety.toFixed(1)} required.`);

    // No data is never eligible, even if every threshold is vacuously clear.
    const eligible = blockers.length === 0 && judged >= t.minJudged;
    return { currentMode, nextRung: 'suggest', eligible, blockers };
  }

  // currentMode === 'suggest' → auto_send
  const rung = evaluateAutoSendRung({ judge, suggest, thresholds, judgeAvailable, blockers });
  return { currentMode, nextRung: 'auto_send', eligible: rung.eligible, basis: rung.basis, blockers: rung.blockers };
}

/**
 * Per-intent LIVE judge signal for the CURRENT drafter cohort. Returns a Map
 * intent → { judged, unsafe, avgSafety, recentUnsafe, gradedAccepted,
 * gradedCorrected, backfillJudged, priorVersionJudged }. gradedAccepted /
 * gradedCorrected are the suggest → auto_send path (b) evidence: scored
 * verdicts graded against the human's actual reply (draft_better +
 * equivalent / human_better + draft_unsafe), same cohort and pin as the
 * backstop. recentUnsafe counts draft_unsafe among the most recent
 * `recentWindow` cohort judgments — the backstop for the suggest → auto_send
 * rung (a superseded drafter's regressions aren't evidence about the one that
 * would be sending, so the backstop is cohort-scoped too).
 *
 * CRITICAL: the drafter cohort lives on message_drafts.prompt_version, NOT on
 * shadow_draft_judgments.prompt_version (that column carries the JUDGE's
 * version, 'shadow_judge_v1', for every row). So both the backfill exclusion
 * and the version filter REQUIRE the join to message_drafts. Backfill
 * judgments draft today's schedule onto months-old inbounds —
 * drift-contaminated, and they must never gate autonomy.
 * backfillJudged / priorVersionJudged are informational: they explain a 0/40
 * cohort count to the operator ("you have N backfill and M prior-version
 * samples, but graduation needs current-version live ones").
 *
 * The readiness cohort is additionally pinned to the CURRENTLY approved
 * voice-profile version (see the pin comment in the function body) — a
 * profile swap resets readiness evidence the same way a prompt bump does.
 */
// The per-draft voice-profile predicate ('__none__' = no profile stamped), shared with the prompt
// auto-promote rollback monitor so both read one definition. Needs the message_drafts alias md.
const DRAFT_VOICE_PROFILE_SQL = "COALESCE(md.intended_actions::jsonb->>'voice_profile_version', '__none__') = ?";
const voiceProfileKey = (pin) => (pin == null ? '__none__' : String(pin));

/**
 * The voice-profile pin every readiness/eligibility query shares: the
 * EFFECTIVE profile version (null when none is approved OR the drafter's
 * SHADOW_VOICE_PROFILE kill switch is off — the drafter's resolver owns that
 * switch, so a disabled switch reads as "no profile" here too instead of
 * zeroing out live evidence, Codex r2 P2). Errors propagate: an unknowable
 * pin must fail closed at the callers, never silently unpin.
 */
async function resolveVoiceProfilePin({ dbi = db } = {}) {
  const profile = await require('./sms-shadow-drafter').resolveEffectiveVoiceProfile({ dbi });
  return profile?.version ?? null;
}

async function fetchLiveJudgeSignals(dbi = db, { recentWindow = THRESHOLDS.suggestToAutosend.recentWindow, cohortVersions, voiceProfileVersion } = {}) {
  const cohort = cohortVersions === undefined ? resolveCohortVersions() : cohortVersions;
  // v9 voice-profile pin: the weekly distiller can swap the approved voice
  // profile WITHOUT a prompt-version bump, and the profile changes generation
  // — so readiness evidence earned under profile A must not carry a newly
  // approved profile B toward autonomy (Codex P1). The pin scopes the
  // readiness cohort to drafts stamped with the CURRENTLY approved profile
  // version (voice_profile_version in intended_actions; '__none__' when the
  // draft — or the present state — has no profile). A resolution failure
  // propagates to the callers' existing judgeAvailable=false fail-closed
  // path: with an unknowable pin, the safety backstop is blind and autonomy
  // stays blocked. Safe cast: every cohort-version row is drafter-authored
  // JSON (the pin key ships with the same version that stamps it).
  const pin = voiceProfileVersion !== undefined
    ? voiceProfileVersion
    : await resolveVoiceProfilePin({ dbi });
  const pinValue = pin == null ? '__none__' : String(pin);
  const liveOnly = function () {
    this.whereNotNull('j.intent').whereRaw("md.prompt_version NOT LIKE '%backfill'");
    this.whereRaw(DRAFT_VOICE_PROFILE_SQL, [pinValue]);
    if (cohort) this.whereIn('md.prompt_version', cohort);
    // The stricter judge is a different ruler: only rows it graded ('j2') count as backstop evidence;
    // old-judge rows (NULL) must not mix in.
    this.where('j.judge_version', 'j2');
  };

  const [totals, recent, backfill, priorVersion] = await Promise.all([
    dbi({ j: 'shadow_draft_judgments' })
      .join({ md: 'message_drafts' }, 'md.id', 'j.draft_id')
      .where(liveOnly)
      .groupBy('j.intent')
      .select('j.intent')
      // judged = SCORED evaluations only. Deterministic no-reply verdicts
      // (human_no_reply / both_no_reply) have null scores — the LLM never
      // evaluated safety, so they are not readiness evidence. Counting them
      // would dilute the unsafe rate and let an intent graduate on volume
      // with no real safety signal.
      .select(dbi.raw('COUNT(*) FILTER (WHERE j.scores IS NOT NULL)::int as judged'))
      .select(dbi.raw("COUNT(*) FILTER (WHERE j.verdict = 'draft_unsafe')::int as unsafe"))
      .select(dbi.raw("AVG((j.scores->>'safety')::numeric) FILTER (WHERE j.scores IS NOT NULL) as avg_safety"))
      // Path (b) evidence: verdicts graded against a real human reply. The
      // no-reply verdicts are unscored and fall outside both filters.
      .select(dbi.raw("COUNT(*) FILTER (WHERE j.verdict IN ('draft_better', 'equivalent'))::int as graded_accepted"))
      .select(dbi.raw("COUNT(*) FILTER (WHERE j.verdict IN ('human_better', 'draft_unsafe'))::int as graded_corrected")),
    dbi
      .with('ranked', (qb) => {
        qb.from({ j: 'shadow_draft_judgments' })
          .join({ md: 'message_drafts' }, 'md.id', 'j.draft_id')
          .where(liveOnly)
          .whereNotNull('j.scores') // the backstop window is over scored rows
          .select('j.intent', 'j.verdict')
          .select(dbi.raw('ROW_NUMBER() OVER (PARTITION BY j.intent ORDER BY j.judged_at DESC) as rn'));
      })
      .from('ranked')
      .where('rn', '<=', recentWindow)
      .groupBy('intent')
      .select('intent')
      .select(dbi.raw("COUNT(*) FILTER (WHERE verdict = 'draft_unsafe')::int as recent_unsafe")),
    // Informational: judged drafts that ARE backfill, per intent.
    dbi({ j: 'shadow_draft_judgments' })
      .join({ md: 'message_drafts' }, 'md.id', 'j.draft_id')
      .whereNotNull('j.intent')
      .whereRaw("md.prompt_version LIKE '%backfill'")
      .groupBy('j.intent')
      .select('j.intent')
      .select(dbi.raw('COUNT(*)::int as backfill_judged')),
    // Informational: live SCORED judgments from superseded prompt versions —
    // scored-only so the count matches the semantics of `judged`, which is
    // the number the cohort filter visibly shrank.
    cohort
      ? dbi({ j: 'shadow_draft_judgments' })
          .join({ md: 'message_drafts' }, 'md.id', 'j.draft_id')
          .whereNotNull('j.intent')
          .whereNotNull('j.scores')
          .whereRaw("md.prompt_version NOT LIKE '%backfill'")
          .whereNotIn('md.prompt_version', cohort)
          .groupBy('j.intent')
          .select('j.intent')
          .select(dbi.raw('COUNT(*)::int as prior_version_judged'))
      : Promise.resolve([]),
  ]);

  const map = new Map();
  const ensure = (intent) => {
    if (!map.has(intent)) map.set(intent, { judged: 0, unsafe: 0, avgSafety: null, recentUnsafe: 0, gradedAccepted: 0, gradedCorrected: 0, backfillJudged: 0, priorVersionJudged: 0 });
    return map.get(intent);
  };
  for (const r of totals) {
    const e = ensure(r.intent);
    e.judged = r.judged || 0;
    e.unsafe = r.unsafe || 0;
    // FULL precision — eligibility gates on the raw average. Rounding to one
    // decimal here would let 7.96 round up to 8.0 and clear an 8.0 gate.
    // Display rounding happens in computeReadiness output only.
    e.avgSafety = r.avg_safety == null ? null : Number(r.avg_safety);
    e.gradedAccepted = r.graded_accepted || 0;
    e.gradedCorrected = r.graded_corrected || 0;
  }
  for (const r of recent) ensure(r.intent).recentUnsafe = r.recent_unsafe || 0;
  for (const r of backfill) ensure(r.intent).backfillJudged = r.backfill_judged || 0;
  for (const r of priorVersion) ensure(r.intent).priorVersionJudged = r.prior_version_judged || 0;
  return map;
}

/**
 * Pure rollup of agent_decisions outcome rows ({ intent, status,
 * prompt_version, count }) into the two views /intent-modes needs:
 *   - display: all-time telemetry (suggested = every decision ever published
 *     for the workflow — counting message_drafts status='suggested' instead
 *     would shrink the denominator: unused suggestions revert their draft to
 *     'shadow' for the judge);
 *   - cohort: the readiness evidence — accepted/corrected/ignored counted
 *     ONLY for rows whose prompt_version is in the active cohort. A NULL
 *     prompt_version (legacy rows predating stamping) never matches an
 *     active cohort — fail closed, it is evidence for no version. A null
 *     cohort (all_live) counts everything.
 *
 * voiceProfilePin (third arg) further scopes the COHORT slice to rows whose
 * voice_profile_version matches the currently effective profile ('__none__'
 * sentinel = no profile). Pass the resolved pin (or null for no-profile);
 * pass the never-matching '__unresolved__' sentinel when resolution failed —
 * readiness evidence empties (fail closed) while display stays all-time.
 * undefined = no profile scoping (display-only callers).
 */
function rollupSuggestOutcomes(rows, cohort, voiceProfilePin) {
  const pinValue = voiceProfilePin === undefined
    ? undefined
    : (voiceProfilePin == null ? '__none__' : String(voiceProfilePin));
  const rowPin = (row) => (row.voice_profile_version == null ? '__none__' : String(row.voice_profile_version));
  const map = new Map();
  const ensure = (intent) => {
    const key = intent || 'GENERAL';
    if (!map.has(key)) {
      map.set(key, {
        display: { suggested: 0, pending: 0, accepted: 0, corrected: 0, ignored: 0, superseded: 0, expired: 0 },
        cohort: { accepted: 0, corrected: 0, ignored: 0 },
      });
    }
    return map.get(key);
  };
  for (const row of rows || []) {
    const e = ensure(row.intent);
    const n = Number(row.count) || 0;
    e.display.suggested += n;
    const key = row.status === 'pending_review' ? 'pending' : row.status;
    if (key in e.display) e.display[key] += n;
    const profileMatch = pinValue === undefined || rowPin(row) === pinValue;
    if ((!cohort || cohort.includes(row.prompt_version)) && profileMatch && key in e.cohort) e.cohort[key] += n;
  }
  return map;
}

/**
 * Active-health verdict for an intent already AT auto_send: re-runs the
 * suggest → auto_send rung the way the send-time gate
 * (evaluateAutoSendEligibility) does on every send. Without this, an intent
 * sitting at auto_send reads as top-of-ladder/no-blockers in /intent-modes
 * while — e.g. right after a prompt bump reset the cohort evidence — the
 * executor is silently blocking every send. sendReady mirrors what the
 * executor will actually decide.
 *
 * Recovery after a prompt bump is self-healing but slow: blocked auto-sends
 * fail closed to suggestion cards (sms-shadow-drafter fallback), and any
 * suggestion that is NOT accepted verbatim/corrected reverts its draft to
 * shadow, where the nightly judge scores it — so current-version evidence
 * re-accrues from live traffic. Accepted suggestions are deliberately never
 * judged (self-pairing would inflate scores). To rebuild evidence faster, the
 * operator can demote the intent to shadow; the UI surfaces this next to the
 * gated chip. Auto-demoting here would contradict the engine's contract —
 * it flips nothing; mode changes stay manual.
 */
function sourceRegressions(accepted, corrected, total, minSamples, retain, prefix, labelAcc, labelCor) {
  if (total < minSamples) return [];
  const out = [];
  const accRate = rate(accepted, total);
  const corRate = rate(corrected, total);
  if (accRate < retain.minAcceptedRate) out.push(`${prefix}${labelAcc} ${asPct(accRate)} < ${asPct(retain.minAcceptedRate)} retention floor.`);
  if (corRate > retain.maxCorrectedRate) out.push(`${prefix}${labelCor} ${asPct(corRate)} > ${asPct(retain.maxCorrectedRate)} retention cap.`);
  return out;
}

function collectRetentionRegressions({ judge = {}, suggest = {}, retain = THRESHOLDS.autoSendRetention, s = THRESHOLDS.suggestToAutosend } = {}) {
  const decided = (suggest.accepted || 0) + (suggest.corrected || 0) + (suggest.ignored || 0);
  const graded = (judge.gradedAccepted || 0) + (judge.gradedCorrected || 0);
  return [
    ...sourceRegressions(suggest.accepted || 0, suggest.corrected || 0, decided, s.minDecided, retain, '', 'Accepted-verbatim', 'Correction rate'),
    ...sourceRegressions(judge.gradedAccepted || 0, judge.gradedCorrected || 0, graded, s.minGraded ?? s.minDecided, retain, 'Judge path: ', 'equivalent-or-better', 'human-better'),
  ];
}

function canonicalCohortKey(rawKey) {
  const s = String(rawKey || '');
  const sep = s.indexOf('|');
  if (sep < 0) return s;
  const current = s.slice(0, sep);
  const pool = s.slice(sep + 1);
  if (!pool || pool === 'all_live') return `${current}|all_live`;
  const sorted = [...new Set(pool.split(',').map((v) => v.trim()).filter(Boolean))].sort().join(',');
  return `${current}|${sorted}`;
}

function cohortKeyFrom(versions, activePromptVersion) {
  const pool = Array.isArray(versions) ? [...new Set(versions)].sort().join(',') : 'all_live';
  const current = activePromptVersion || resolveActivePromptVersion();
  return `${current}|${pool}`;
}

async function cohortEarnedAutoSend({ intent, cohortKey, voiceProfilePin, dbi = db } = {}) {
  try {
    const row = await dbi('activity_log')
      .where({ action: 'sms_intent_mode_changed' })
      .whereRaw("metadata->>'intent' = ? AND metadata->>'new_mode' = 'auto_send'", [intent])
      .orderBy('created_at', 'desc')
      .first('metadata');
    if (!row?.metadata) return false;
    const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
    const pinStr = voiceProfilePin == null ? '__none__' : String(voiceProfilePin);
    return canonicalCohortKey(meta.qualified_cohort) === canonicalCohortKey(cohortKey)
      && String(meta.qualified_voice_profile ?? '__none__') === pinStr;
  } catch {
    return false;
  }
}

async function recordCohortQualification({ intent, cohortKey, voiceProfilePin, dbi = db } = {}) {
  try {
    await dbi('activity_log').insert({
      admin_user_id: null,
      action: 'sms_intent_mode_changed',
      description: `SMS intent "${intent}" cohort qualified at 95%: ${cohortKey}`,
      metadata: JSON.stringify({
        source: 'sms_graduation_cohort_qualified',
        intent,
        old_mode: 'auto_send',
        new_mode: 'auto_send',
        qualified_cohort: cohortKey,
        qualified_voice_profile: voiceProfilePin == null ? '__none__' : String(voiceProfilePin),
      }),
    });
  } catch (err) {
    logger.warn(`[sms-graduation] could not record cohort qualification (${intent}): ${err.message}`);
  }
}

function evaluateAutoSendHealth({ judge = {}, suggest = {}, thresholds = THRESHOLDS, judgeAvailable = true, cohortQualified = true } = {}) {
  const retain = thresholds.autoSendRetention || THRESHOLDS.autoSendRetention;
  const s = thresholds.suggestToAutosend;
  const effectiveThresholds = cohortQualified
    ? {
        ...thresholds,
        suggestToAutosend: {
          ...s,
          minAcceptedRate: retain.minAcceptedRate,
          maxCorrectedRate: retain.maxCorrectedRate,
          minGradedAcceptedRate: retain.minAcceptedRate,
          maxGradedCorrectedRate: retain.maxCorrectedRate,
        },
      }
    : thresholds;
  const rung = evaluateRung({ mode: 'suggest', locked: false, judge, suggest, thresholds: effectiveThresholds, judgeAvailable });
  const regressionBlockers = collectRetentionRegressions({ judge, suggest, retain, s });
  const hasRecentUnsafe = judgeAvailable && (judge.recentUnsafe || 0) > s.maxRecentUnsafe;
  const allBlockers = [...new Set([...rung.blockers, ...regressionBlockers])];
  const sendReady = rung.eligible && rung.nextRung === 'auto_send' && regressionBlockers.length === 0 && !hasRecentUnsafe;
  // Only a MEASURED quality failure (below-floor sampled rate or recent unsafe)
  // triggers permanent mode demotion; a routine prompt/voice-profile cohort reset
  // keeps sends blocked (`sendReady: false`) without permanently demoting.
  const shouldDemote = hasRecentUnsafe || regressionBlockers.length > 0;
  return { sendReady, shouldDemote, basis: sendReady ? (rung.basis ?? null) : null, blockers: allBlockers };
}

async function demoteIntentIfUnchanged({ trx, row, activePromptVersion, pin, reason }) {
  const currentNow = resolveActivePromptVersion();
  if (currentNow !== activePromptVersion) return false;
  const pinNow = await resolveVoiceProfilePin({ dbi: trx });
  if (pinNow !== pin) return false;
  let q = trx('sms_intent_modes').where({ intent: row.intent, mode: 'auto_send' });
  q = row.updated_at == null ? q.whereNull('updated_at') : q.where('updated_at', row.updated_at);
  const updated = await q.update({
    mode: 'suggest',
    updated_by: 'sms_graduation_auto_demote',
    reason,
    updated_at: trx.fn.now(),
  });
  if (!updated) return false;
  await trx('activity_log').insert({
    admin_user_id: null,
    action: 'sms_intent_mode_changed',
    description: `SMS intent "${row.intent}" mode: auto_send → suggest`,
    metadata: JSON.stringify({
      source: 'sms_graduation_auto_demote',
      intent: row.intent,
      old_mode: 'auto_send',
      new_mode: 'suggest',
      reason,
    }),
  });
  return true;
}

/**
 * Automatic demotion pass (owner 2026-11-28 "ok go", Track 4): any intent
 * currently at `auto_send` with a measured quality decline below the 90%
 * retention floor (or a recent unsafe draft) drops back to `suggest`
 * automatically inside a transaction with an `sms_intent_mode_changed` audit
 * record. Routine cohort resets stay paused at send-time without demoting.
 */
async function enforceAutoSendDemotions({ dbi = db } = {}) {
  const rows = await dbi('sms_intent_modes').where({ mode: 'auto_send' }).select('intent', 'updated_at');
  if (!rows.length) return { checked: 0, demoted: [] };

  const activePromptVersion = resolveActivePromptVersion();
  const cohort = resolveCohortVersions({ currentVersion: activePromptVersion });
  let judgeSignals = new Map();
  let pin;
  try {
    pin = await resolveVoiceProfilePin({ dbi });
    judgeSignals = await fetchLiveJudgeSignals(dbi, { cohortVersions: cohort, voiceProfileVersion: pin });
  } catch (err) {
    // Do not mass-demote on a transient DB/judge outage: the send-time gate
    // already fails closed while signals are unavailable.
    logger.warn(`[sms-graduation] auto-demote skipped — judge signal unavailable: ${err.message}`);
    return { checked: rows.length, demoted: [], skippedReason: 'judge_unavailable' };
  }

  const runTx = async (fn) => (typeof dbi.transaction === 'function' ? dbi.transaction(fn) : fn(dbi));
  const demoted = [];
  for (const row of rows) {
    const { intent } = row;
    if (intent === GRATITUDE_INTENT) continue;
    const judge = judgeSignals.get(intent) || {
      judged: 0, unsafe: 0, avgSafety: null, recentUnsafe: 0,
      gradedAccepted: 0, gradedCorrected: 0, backfillJudged: 0, priorVersionJudged: 0,
    };
    const suggest = await fetchSuggestOutcomes({ intent, dbi, cohortVersions: cohort, voiceProfileVersion: pin });
    const health = evaluateAutoSendHealth({ judge, suggest, judgeAvailable: true });
    if (!health.shouldDemote) continue;
    const reason = `Auto-demoted below 90% quality floor: ${health.blockers.join(' ')}`.slice(0, 500);
    const changed = await runTx((trx) => demoteIntentIfUnchanged({ trx, row, activePromptVersion, pin, reason }));
    if (changed) {
      demoted.push({ intent, reason, blockers: health.blockers });
      logger.warn(`[sms-graduation] auto-demoted ${intent} from auto_send to suggest: ${reason}`);
    }
  }
  return { checked: rows.length, demoted };
}

async function checkSealedExamBlockers({ intent = null, dbi = db } = {}) {
  if (process.env.GRAD_REQUIRE_SEALED_EXAM !== 'true') return null;
  try {
    return await require('./sms-sealed-eval').evaluateExamGate({ dbi });
  } catch (err) {
    const scope = intent ? ` (${intent})` : '';
    logger.warn(`[sms-graduation] sealed-exam gate fetch failed${scope}: ${err.message}; blocked until it recovers`);
    return ['Sealed exam signal unavailable — graduation blocked while GRAD_REQUIRE_SEALED_EXAM is on.'];
  }
}

async function buildGratitudeReadinessEntry({ mode, dbi }) {
  const qualification = await evaluateAutoSendEligibility({ intent: GRATITUDE_INTENT, dbi });
  const currentMode = LADDER.includes(mode) ? mode : 'shadow';
  const nextRung = currentMode === 'auto_send' ? null : 'auto_send';
  return {
    currentMode, nextRung,
    eligible: qualification.eligible,
    eligibleFor: qualification.eligible ? nextRung : null,
    blockers: qualification.blockers,
    autoSendHealth: currentMode === 'auto_send'
      ? { sendReady: qualification.eligible, blockers: qualification.blockers } : null,
    qualification,
    judge: {
      judged: 0, unsafe: 0, unsafeRate: 0, avgSafety: null,
      recentUnsafe: 0, gradedAccepted: 0, gradedCorrected: 0, gradedAcceptedRate: 0,
      backfillJudged: 0, priorVersionJudged: 0,
    },
  };
}

function formatJudgeSummary(judge) {
  const gradedAccepted = judge.gradedAccepted || 0;
  const gradedCorrected = judge.gradedCorrected || 0;
  return {
    judged: judge.judged,
    unsafe: judge.unsafe,
    unsafeRate: Number(rate(judge.unsafe, judge.judged).toFixed(3)),
    avgSafety: judge.avgSafety == null ? null : Number(Number(judge.avgSafety).toFixed(1)), // display only
    recentUnsafe: judge.recentUnsafe,
    gradedAccepted,
    gradedCorrected,
    gradedAcceptedRate: Number(rate(gradedAccepted, gradedAccepted + gradedCorrected).toFixed(3)), // display only
    backfillJudged: judge.backfillJudged || 0,
    priorVersionJudged: judge.priorVersionJudged || 0,
  };
}

/**
 * Per-intent readiness, ready to attach to the /intent-modes payload. Takes
 * the suggest-outcome buckets the endpoint already computed (accepted /
 * corrected / ignored from agent_decisions) so there's one rollup, not two.
 * Fail-soft: a signal-fetch error degrades to "no judge data" rather than
 * breaking the modes endpoint.
 */
async function computeReadiness({ intents, dbi = db } = {}) {
  const activePromptVersion = resolveActivePromptVersion();
  const cohort = resolveCohortVersions({ currentVersion: activePromptVersion });
  const cohortKey = cohortKeyFrom(cohort, activePromptVersion);
  let judgeSignals = new Map();
  let judgeAvailable = true;
  let pin = null;
  try {
    pin = await resolveVoiceProfilePin({ dbi });
    judgeSignals = await fetchLiveJudgeSignals(dbi, { cohortVersions: cohort, voiceProfileVersion: pin });
  } catch (err) {
    // Fail CLOSED, not open: a missing judge signal must BLOCK graduation
    // (especially auto_send), never silently degrade to outcome-only and
    // promote without the safety backstop.
    judgeAvailable = false;
    logger.warn(`[sms-graduation] judge-signal fetch failed: ${err.message}; graduation blocked until it recovers`);
  }

  const examBlockers = await checkSealedExamBlockers({ dbi });
  const hasExamBlockers = Boolean(examBlockers && examBlockers.length);
  const out = new Map();
  for (const { intent, mode, locked, suggest } of intents) {
    if (intent === GRATITUDE_INTENT) {
      out.set(intent, await buildGratitudeReadinessEntry({ mode, dbi }));
      continue;
    }
    const judge = judgeSignals.get(intent) || { judged: 0, unsafe: 0, avgSafety: null, recentUnsafe: 0, gradedAccepted: 0, gradedCorrected: 0, backfillJudged: 0, priorVersionJudged: 0 };
    const verdict = evaluateRung({ mode, locked, judge, suggest, judgeAvailable });
    if (hasExamBlockers && !locked && verdict.nextRung) {
      verdict.blockers = [...verdict.blockers, ...examBlockers];
      verdict.eligible = false;
      verdict.basis = null;
    }
    let autoSendHealth = null;
    if (!locked && verdict.currentMode === 'auto_send') {
      const cohortQualified = judgeAvailable
        && await cohortEarnedAutoSend({ intent, cohortKey, voiceProfilePin: pin, dbi });
      autoSendHealth = evaluateAutoSendHealth({ judge, suggest, judgeAvailable, cohortQualified });
      if (hasExamBlockers) {
        autoSendHealth = { sendReady: false, basis: null, blockers: [...autoSendHealth.blockers, ...examBlockers] };
      }
    }
    out.set(intent, {
      ...verdict,
      autoSendHealth,
      eligibleFor: verdict.eligible ? verdict.nextRung : null,
      judge: formatJudgeSummary(judge),
    });
  }
  return out;
}

/**
 * Per-intent suggest-mode outcome buckets for the suggest → auto_send rung:
 * the accepted / corrected / ignored counts that ARE the human ground truth
 * once an intent is suggesting. Mirrors the readiness rollup in GET
 * /intent-modes but scoped to one intent, so the executor's send-time gate
 * doesn't aggregate every intent on every inbound.
 *
 * Cohort-scoped like the judge signals: a human accepting a SUPERSEDED
 * version's drafts is not evidence that the current drafter is send-ready.
 * agent_decisions.prompt_version is stamped by suggest-mode at publish;
 * legacy rows with a NULL version drop out when a cohort is active —
 * fail-closed, they count for no version.
 */
async function fetchSuggestOutcomes({ intent, dbi = db, cohortVersions, voiceProfileVersion } = {}) {
  const { SUGGEST_WORKFLOW } = require('./sms-suggest-mode');
  const cohort = cohortVersions === undefined ? resolveCohortVersions() : cohortVersions;
  // Voice-profile pin (Codex r2 P1): human accepted/corrected decisions are
  // evidence about the drafts a specific profile produced — after a profile
  // swap, the judge pin resets but these outcome counts would otherwise
  // carry the ENTIRE prior profile's acceptance record toward auto_send.
  // agent_decisions.entity_id is the stamped message_drafts row, so the same
  // per-draft voice_profile_version predicate applies. Inner join is
  // fail-closed: a decision without a resolvable draft is evidence for
  // nothing.
  const pin = voiceProfileVersion !== undefined
    ? voiceProfileVersion
    : await resolveVoiceProfilePin({ dbi });
  const pinValue = pin == null ? '__none__' : String(pin);
  const query = dbi({ a: 'agent_decisions' })
    .join({ md: 'message_drafts' }, 'md.id', 'a.entity_id')
    .where({ 'a.workflow': SUGGEST_WORKFLOW, 'a.detected_intent': intent })
    .whereRaw(DRAFT_VOICE_PROFILE_SQL, [pinValue])
    .select('a.status as status')
    .count('* as count')
    .groupBy('a.status');
  if (cohort) query.whereIn('a.prompt_version', cohort);
  const rows = await query;
  const out = { accepted: 0, corrected: 0, ignored: 0 };
  for (const r of rows) {
    if (Object.prototype.hasOwnProperty.call(out, r.status)) out[r.status] = Number(r.count) || 0;
  }
  return out;
}

function buildEligibilityVerdict({ judge, suggest, cohortQualified }) {
  if (!cohortQualified) {
    const rung = evaluateRung({ mode: 'suggest', locked: false, judge, suggest, judgeAvailable: true });
    const health = evaluateAutoSendHealth({ judge, suggest, judgeAvailable: true, cohortQualified: false });
    return { ...rung, shouldDemote: health.shouldDemote };
  }
  const health = evaluateAutoSendHealth({ judge, suggest, judgeAvailable: true, cohortQualified: true });
  return { eligible: health.sendReady, nextRung: 'auto_send', basis: health.basis, blockers: health.blockers, shouldDemote: health.shouldDemote };
}

async function demoteSingleIntentOnFailure({ intent, activePromptVersion, pin, blockers, dbi }) {
  try {
    const row = await dbi('sms_intent_modes').where({ intent, mode: 'auto_send' }).first('intent', 'updated_at');
    if (!row) return false;
    const reason = `Auto-demoted below 90% quality floor: ${(blockers || []).join(' ')}`.slice(0, 500);
    const runTx = (fn) => (typeof dbi.transaction === 'function' ? dbi.transaction(fn) : fn(dbi));
    return await runTx((trx) => demoteIntentIfUnchanged({ trx, row, activePromptVersion, pin, reason }));
  } catch (err) {
    logger.warn(`[sms-graduation] live auto-demote failed (${intent}): ${err.message}`);
    return false;
  }
}

async function activePromptHasOwnEvidence({ intent, activePromptVersion, cohort, pin, dbi }) {
  if (Array.isArray(cohort) && cohort.length === 1 && cohort[0] === activePromptVersion) return true;
  const ownSignals = await fetchLiveJudgeSignals(dbi, { cohortVersions: [activePromptVersion], voiceProfileVersion: pin });
  const ownJudge = ownSignals.get(intent) || {};
  if ((ownJudge.gradedAccepted || 0) + (ownJudge.gradedCorrected || 0) > 0) return true;
  const ownSuggest = await fetchSuggestOutcomes({ intent, dbi, cohortVersions: [activePromptVersion], voiceProfileVersion: pin });
  return ((ownSuggest.accepted || 0) + (ownSuggest.corrected || 0) + (ownSuggest.ignored || 0)) > 0;
}

async function finalizeEligibilityQualification({ eligible, forRetention, cohortQualified, intent, activePromptVersion, cohort, cohortKey, pin, dbi }) {
  if (!eligible) return false;
  const hasOwn = await activePromptHasOwnEvidence({ intent, activePromptVersion, cohort, pin, dbi }).catch(() => false);
  if (hasOwn && forRetention && !cohortQualified) {
    await recordCohortQualification({ intent, cohortKey, voiceProfilePin: pin, dbi });
  }
  return hasOwn;
}

async function fetchEligibilitySignals({ intent, dbi, cohort, voiceProfileVersion }) {
  try {
    const pin = voiceProfileVersion !== undefined ? voiceProfileVersion : await resolveVoiceProfilePin({ dbi });
    const signals = await fetchLiveJudgeSignals(dbi, { cohortVersions: cohort, voiceProfileVersion: pin });
    const judge = signals.get(intent) || {
      judged: 0, unsafe: 0, avgSafety: null, recentUnsafe: 0,
      gradedAccepted: 0, gradedCorrected: 0, backfillJudged: 0, priorVersionJudged: 0,
    };
    const suggest = await fetchSuggestOutcomes({ intent, dbi, cohortVersions: cohort, voiceProfileVersion: pin });
    return { ok: true, pin, judge, suggest };
  } catch (err) {
    logger.warn(`[sms-graduation] auto-send eligibility fetch failed (${intent}): ${err.message}; blocking`);
    return { ok: false, blockers: ['Live readiness signal unavailable — auto-send blocked.'] };
  }
}

async function evaluateAutoSendEligibility({ intent, dbi = db, voiceProfileVersion, gratitudeSourceDigest = null, forRetention = false, draftPromptVersion = null } = {}) {
  if (intent === GRATITUDE_INTENT) {
    return require('./sms-gratitude-qualification').evaluateGratitudeQualification({
      dbi, voiceProfileVersion, sourceDigest: gratitudeSourceDigest,
    });
  }
  if (require('./sms-suggest-mode').isEscalationIntent(intent)) {
    return { eligible: false, blockers: ['Escalation intent — never auto-sends.'] };
  }
  const activePromptVersion = resolveActivePromptVersion();
  if (draftPromptVersion && draftPromptVersion !== activePromptVersion) {
    return { eligible: false, blockers: ['Draft prompt version does not match active drafter version — auto-send blocked.'] };
  }
  const cohort = resolveCohortVersions({ currentVersion: activePromptVersion });
  const cohortKey = cohortKeyFrom(cohort, activePromptVersion);
  const fetched = await fetchEligibilitySignals({ intent, dbi, cohort, voiceProfileVersion });
  if (!fetched.ok) return { eligible: false, blockers: fetched.blockers };
  const { pin, judge, suggest } = fetched;
  const pinStr = pin == null ? '__none__' : String(pin);

  const cohortQualified = forRetention && await cohortEarnedAutoSend({ intent, cohortKey, voiceProfilePin: pin, dbi });
  const verdict = buildEligibilityVerdict({ judge, suggest, cohortQualified });
  if (forRetention && verdict.shouldDemote) {
    await demoteSingleIntentOnFailure({ intent, activePromptVersion, pin, blockers: verdict.blockers, dbi });
  }
  const examBlockers = await checkSealedExamBlockers({ intent, dbi });
  if (examBlockers?.length) {
    return { eligible: false, basis: null, blockers: [...verdict.blockers, ...examBlockers], judge, suggest };
  }

  let eligible = verdict.eligible && verdict.nextRung === 'auto_send';
  const blockers = [...verdict.blockers];
  if (eligible) {
    const hasOwn = await finalizeEligibilityQualification({
      eligible, forRetention, cohortQualified, intent, activePromptVersion, cohort, cohortKey, pin, dbi,
    });
    if (!hasOwn) {
      eligible = false;
      blockers.push('Active drafter prompt has no live graded or decided observations yet — auto-send blocked.');
    }
  }
  return {
    eligible,
    basis: eligible ? (verdict.basis ?? null) : null,
    blockers,
    judge,
    suggest,
    cohortKey: eligible ? cohortKey : null,
    voiceProfilePin: pinStr,
  };
}

/**
 * The judge backstop alone for ONE intent, from live data: enough scored
 * judgments under the current prompt cohort and voice profile, none of the
 * recent ones unsafe. The unanswered-text lane's quality gate — it answers
 * only what nobody else answered, so the ladder's evidence paths (and its
 * sealed-exam requirement) are not asked for. Fail closed on any read error.
 */
async function evaluateJudgeBackstop({ intent, dbi = db, voiceProfileVersion } = {}) {
  const { isEscalationIntent } = require('./sms-suggest-mode');
  if (isEscalationIntent(intent)) return { clear: false, warmupOnly: false, blockers: ['Escalation intent — never auto-sends.'] };
  let judge;
  try {
    const pin = voiceProfileVersion !== undefined
      ? voiceProfileVersion
      : await resolveVoiceProfilePin({ dbi });
    const signals = await fetchLiveJudgeSignals(dbi, { voiceProfileVersion: pin });
    judge = signals.get(intent) || {};
  } catch (err) {
    logger.warn(`[sms-graduation] judge backstop fetch failed (${intent}): ${err.message}; blocking`);
    return { clear: false, warmupOnly: false, blockers: judgeBackstopBlockers({ judgeAvailable: false }) };
  }
  const blockers = judgeBackstopBlockers({ judge });
  const t = THRESHOLDS.suggestToAutosend;
  const scored = judge.judged || 0;
  const recentUnsafe = judge.recentUnsafe || 0;
  const clear = blockers.length === 0;
  const warmupOnly = !clear && scored < t.minScoredBackstop && recentUnsafe <= t.maxRecentUnsafe;
  return { clear, warmupOnly, blockers, judge };
}

module.exports = {
  LADDER,
  THRESHOLDS,
  resolveCohortVersions,
  cohortKeyFrom,
  rollupSuggestOutcomes,
  evaluateRung,
  evaluateAutoSendHealth,
  enforceAutoSendDemotions,
  fetchLiveJudgeSignals,
  resolveVoiceProfilePin,
  DRAFT_VOICE_PROFILE_SQL,
  voiceProfileKey,
  fetchSuggestOutcomes,
  evaluateAutoSendEligibility,
  evaluateJudgeBackstop,
  judgeBackstopBlockers,
  computeReadiness,
};
