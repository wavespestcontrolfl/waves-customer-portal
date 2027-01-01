const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const agentActivity = require('../services/agent-activity');
const modelSwitchboard = require('../services/model-switchboard');
const hubRead = require('../services/agent-control/hub-read');
const runIndex = require('../services/agent-control/run-index');
const modelDiscovery = require('../services/model-discovery');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { ibFullAccess } = require('../services/intelligence-bar/ib-access');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { validDateOnly } = require('../utils/date-only');
const AgentChecks = require('../services/agent-checks');
const SavedAnswers = require('../services/saved-answers');
const ClaudeDone = require('../services/claude-done');
const ClaudeJobs = require('../services/claude-jobs');
const AgentBoard = require('../services/agent-board');
const CallCards = require('../services/call-cards-waiting');
const { transitionCore } = require('./admin-triage');
const AiCredits = require('../services/ai-credits');
const AiSubscriptions = require('../services/ai-subscriptions');
const ApprovalsBell = require('../services/intelligence-bar/approvals-bell');
const { applyListSearch } = require('../services/list-search-sql');

router.use(adminAuthenticate, requireAdmin);

// technicians has one `name` column (no first_name / last_name), so reading those
// always fell through to the staff email.
function actorName(req) {
  return req.technician?.name
    || req.technician?.email
    || req.technicianId
    || 'Admin';
}

function uuidOrNull(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''))
    ? value
    : null;
}

// Activity feed (GATE_AGENT_ACTIVITY). ?hours=24|168 window; gate off →
// { available: false }. Read-only; see server/services/agent-activity.js.
// ?focus=<notification id> (the bell's deep link, admin-alerts-brevity
// scope): loads that ONE ops_digest row regardless of its read state or
// age, so an older read ACT/REVIEW row (already dropped from the pinned
// set, its full report now living only in `detail`) is still reachable —
// an invalid/non-UUID value is silently ignored rather than erroring.
router.get('/activity', async (req, res, next) => {
  try {
    const feed = await agentActivity.getActivity({ windowHours: req.query.hours, focus: uuidOrNull(req.query.focus), fullAccess: ibFullAccess(req) });
    res.json(feed);
  } catch (err) {
    next(err);
  }
});

// What chats promised the owner they would check, and what they found (services/agent-checks.js). His login only.
const ownerOnly = (req, res, next) => (ibFullAccess(req) ? next() : res.status(403).json({ error: 'Owner access required' }));
router.get('/checks', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    res.json(await AgentChecks.list(req.technicianId));
  } catch (err) {
    next(err);
  }
});
router.post('/checks/:id/done', ownerOnly, async (req, res, next) => {
  try {
    if (!(await AgentChecks.putAway(req.technicianId, req.params.id, req.body?.answered_at))) return res.status(404).json({ error: 'That one is not open anymore.' });
    await ApprovalsBell.settle(req.technicianId);
    return res.json({ done: true });
  } catch (err) {
    return next(err);
  }
});
// What he says to a chat's question. It approves nothing; chats read it with list_checks.
router.post('/checks/:id/answer', ownerOnly, async (req, res, next) => {
  try {
    if (!(await AgentChecks.ownerAnswers(req.technicianId, req.params.id, req.body?.answered_at, req.body?.words, req.body?.next_time))) return res.status(409).json({ error: 'That question changed or is already answered. Open it again.' });
    await ApprovalsBell.settle(req.technicianId);
    return res.json({ answered: true });
  } catch (err) {
    return next(err);
  }
});
// Puts back what Claude did without asking, while the record still holds it (services/claude-done.js).
router.post('/done/:id/undo', ownerOnly, async (req, res, next) => {
  try {
    const said = await ClaudeDone.undoIt(req.technicianId, req.params.id);
    if (said === 'undone') return res.json({ undone: true });
    return res.status(409).json({ error: said ? 'It changed since, so it was not undone.' : 'That one cannot be undone.' });
  } catch (err) {
    return next(err);
  }
});
// Chats stop using this answer and ask him again (services/saved-answers.js).
router.delete('/saved-answers/:id', ownerOnly, async (req, res, next) => {
  try {
    if (!uuidOrNull(req.params.id) || !(await SavedAnswers.remove(req.technicianId, req.params.id))) return res.status(404).json({ error: 'That one is already gone.' });
    return res.json({ removed: true });
  } catch (err) {
    return next(err);
  }
});
// A repeating Claude job neither account started: the next sweep asks again (services/claude-jobs.js).
router.post('/checks/:id/retry', ownerOnly, async (req, res, next) => {
  try {
    if (!uuidOrNull(req.params.id) || !(await ClaudeJobs.retry(req.technicianId, req.params.id, req.body?.answered_at))) return res.status(409).json({ error: 'That one cannot be tried again now.' });
    await ApprovalsBell.settle(req.technicianId);
    return res.json({ retrying: true });
  } catch (err) {
    return next(err);
  }
});

// Teaching questions, and audits that found a problem (services/agent-board.js). His login only.
router.get('/board', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    res.json(await AgentBoard.list(req.technicianId));
  } catch (err) {
    next(err);
  }
});
// One call card as he opens it: what Accept covers right now (services/call-cards-waiting.js).
router.get('/board/card/:key', ownerOnly, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const card = await CallCards.card(req.params.key);
    return card ? res.json(card) : res.status(404).json({ error: 'That one is not open anymore.' });
  } catch (err) {
    return next(err);
  }
});
router.post('/board/answer', ownerOnly, async (req, res, next) => {
  try {
    if (!(await AgentBoard.answer(req.technicianId, req.body, { closeCard: transitionCore }))) return res.status(404).json({ error: 'That one is not open anymore.' });
    await ApprovalsBell.settle(req.technicianId);
    return res.json({ saved: true });
  } catch (err) {
    return next(err);
  }
});

// The owner's AI subscriptions and API cost (services/ai-subscriptions.js). His login only.
router.get('/subscriptions', ownerOnly, async (_req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    return res.json(await AiSubscriptions.list());
  } catch (err) {
    return next(err);
  }
});
const saves = (work) => async (req, res, next) => {
  try {
    return res.json(await work(req));
  } catch (err) {
    if (err.status === 400 || err.status === 404) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
};
router.put('/subscriptions/:id', ownerOnly, saves((req) => AiSubscriptions.label(req.params.id, req.body)));
router.delete('/subscriptions/:id', ownerOnly, saves((req) => AiSubscriptions.remove(req.params.id)));
// The credit left on each account, which he reads on the company's page (services/ai-credits.js).
router.post('/credits', ownerOnly, saves((req) => AiCredits.add(req.body)));
router.put('/credits/:id', ownerOnly, saves((req) => AiSubscriptions.changeCredit(req.params.id, req.body)));
router.delete('/credits/:id', ownerOnly, saves((req) => AiCredits.remove(req.params.id)));

// Models tab: every AI lane resolved against the live registry
// (config/models.js + the per-lane env pins), plus the model catalog the
// picker may offer. Read-only — the switch itself is a Railway env change the
// client composes; nothing here writes. See services/model-switchboard.js.
router.get('/models', (_req, res) => {
  res.json(modelSwitchboard.getSwitchboard());
});

// Live model search across the providers' list endpoints (cached 10 min) so a
// model released today is pickable without a deploy. ?q=fable 5.1
// &providers=anthropic,openai&cap=text|vision. Read-only, no tokens spent.
router.get('/models/search', async (req, res, next) => {
  try {
    const providers = String(req.query.providers || '').split(',').map((s) => s.trim()).filter(Boolean);
    const cap = String(req.query.cap || 'text');
    const out = await modelDiscovery.search(String(req.query.q || '').slice(0, 80), { ...(providers.length ? { providers } : {}), cap });
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// Entitlement check for a searched id before the composer offers its env
// line: the provider's retrieve endpoint (no tokens). Nothing is written.
router.post('/models/probe', async (req, res, next) => {
  try {
    const { provider, id } = req.body || {};
    res.json(await modelDiscovery.probe(String(provider || ''), String(id || '')));
  } catch (err) {
    next(err);
  }
});

// Hub probe: one read that tells the Agents hub which gated surfaces exist
// (so a dark gate renders nothing new) and the product areas its area strip
// filters by. Queue, ledger, runs, and hygiene are always on (gates retired).
// Cheap by design: no ledger read, no DB.
router.get('/control/hub', (_req, res) => {
  res.json({
    features: {
      queue: true, ledger: true, runs: true, cost: require('../config/feature-gates').llmCostTrackingLive(), verification: false,
      // GATE_TYPED_DECISIONS: the Typed review tab exists only while the lane is live.
      typed: require('../config/feature-gates').typedDecisionsLive(),
      hygiene: true,
    },
    areas: modelSwitchboard.AREAS,
  });
});

// Control center reads (always on; read the call ledger through
// services/agent-control/hub-read.js; a bad ?window / ?area / ?status is a
// 400 from the service).
router.get('/control/areas', async (req, res, next) => {
  try {
    return res.json(await hubRead.readAreas({ window: req.query.window || undefined }));
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
});

router.get('/control/lanes', async (req, res, next) => {
  try {
    return res.json(await hubRead.readLanes({
      area: req.query.area || null,
      window: req.query.window || undefined,
      status: req.query.status || undefined,
    }));
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
});

// Usage by lane, model and day: the rows every Agents chart is drawn from.
router.get('/control/usage', async (req, res, next) => {
  try {
    return res.json(await require('../services/agent-control/usage-read').readUsage({ window: req.query.window || undefined }));
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
});

// Runs (S3): every run ledger — the canonical agent_runs family plus the
// legacy ledgers projected through services/agent-control/sources.
router.get('/control/runs', async (req, res, next) => {
  try {
    return res.json(await runIndex.listRuns({
      lane: req.query.lane || null,
      area: req.query.area || null,
      status: req.query.status || undefined,
      window: req.query.window || undefined,
      cursor: req.query.cursor || null,
      limit: req.query.limit || undefined,
    }));
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
});

router.get('/control/runs/:source/:id', async (req, res, next) => {
  try {
    const detail = await runIndex.getRun(req.params.source, req.params.id);
    if (!detail) return res.status(404).json({ error: 'Run not found' });
    return res.json(detail);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return next(err);
  }
});

// ── Shadow Drafts (brand-voice loop) ────────────────────────────────────
const SHADOW_DRAFT_SEARCH = {
  nameExprs: ['customers.first_name', 'customers.last_name'],
  textExprs: [
    'customers.first_name',
    'customers.last_name',
    "REPLACE(message_drafts.intent, '_', ' ')",
    'message_drafts.inbound_message',
    'message_drafts.draft_response',
    'shadow_draft_judgments.human_reply_text',
    'shadow_draft_judgments.notes',
  ],
};
// GET /shadow-drafts — recent message_drafts status='shadow' rows with
// their judgment (if the nightly judge has scored them yet).
router.get('/shadow-drafts', async (req, res, next) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const intent = String(req.query.intent || '').trim();

    const query = db('message_drafts')
      .where('message_drafts.status', 'shadow')
      .leftJoin('shadow_draft_judgments', 'message_drafts.id', 'shadow_draft_judgments.draft_id')
      .leftJoin('customers', 'message_drafts.customer_id', 'customers.id')
      .select(
        'message_drafts.id', 'message_drafts.customer_id', 'message_drafts.inbound_message',
        'message_drafts.draft_response', 'message_drafts.intent', 'message_drafts.scheduling_intent',
        'message_drafts.intended_actions', 'message_drafts.draft_ms', 'message_drafts.created_at',
        'message_drafts.flags', 'message_drafts.draft_trigger', 'message_drafts.supersedes_draft_id',
        'customers.first_name', 'customers.last_name',
        'shadow_draft_judgments.verdict', 'shadow_draft_judgments.scores',
        'shadow_draft_judgments.human_replied', 'shadow_draft_judgments.human_reply_text',
        'shadow_draft_judgments.notes as judge_notes', 'shadow_draft_judgments.judged_at'
      )
      .orderBy('message_drafts.created_at', 'desc')
      .limit(limit);
    if (intent) query.where('message_drafts.intent', intent);
    applyListSearch(query, req.query.search, SHADOW_DRAFT_SEARCH);

    const rows = await query;
    res.json({
      drafts: rows.map((r) => ({
        id: r.id,
        customerName: r.first_name ? `${r.first_name} ${r.last_name || ''}`.trim() : null,
        inboundMessage: r.inbound_message,
        draftResponse: r.draft_response,
        intent: r.intent,
        schedulingIntent: Boolean(r.scheduling_intent),
        intendedActions: r.intended_actions || null,
        draftMs: r.draft_ms,
        createdAt: r.created_at,
        draftTrigger: r.draft_trigger || 'inbound',
        supersedesDraftId: r.supersedes_draft_id || null,
        // comms-lint failures recorded on the draft (flags also carries
        // account/context entries; only the lint ones belong in the cohort
        // readout — the reviewer is grading the DRAFT, not the account).
        lintFlags: (Array.isArray(r.flags) ? r.flags : []).filter(
          (f) => String(f?.type || '').startsWith('comms_lint:')
        ),
        judgment: r.judged_at
          ? {
              verdict: r.verdict,
              scores: r.scores || null,
              humanReplied: Boolean(r.human_replied),
              humanReplyText: r.human_reply_text,
              notes: r.judge_notes,
              judgedAt: r.judged_at,
            }
          : null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

const ABSTAIN_JUDGMENT_SQL = "COALESCE(j.verdict = 'draft_abstained' OR (j.draft_was_empty = true AND j.human_replied = true AND md.intended_actions IS NOT NULL AND jsonb_typeof(md.intended_actions::jsonb) = 'object' AND COALESCE(md.intended_actions::jsonb->>'draft_kind', '') = 'ABSTAIN'), false)";

function applyShadowReplySplit(bucket, rows) {
  for (const row of rows) {
    const b = bucket(row.intent);
    const yes = parseInt(row.written_yes, 10) || 0;
    const edit = parseInt(row.written_edit, 10) || 0;
    const no = parseInt(row.written_no, 10) || 0;
    const unsafe = parseInt(row.written_unsafe, 10) || 0;
    const abstained = parseInt(row.abstained, 10) || 0;
    const written = yes + edit + no;
    const sendable = yes + edit;
    const handleTotal = written + abstained;
    b.safeReply = {
      sendable,
      written,
      unsafe,
      rate: written > 0 ? Number((sendable / written).toFixed(3)) : null,
    };
    b.autoHandle = {
      written,
      abstained,
      share: handleTotal > 0 ? Number((written / handleTotal).toFixed(3)) : null,
    };
  }
}

// GET /shadow-scores — per-intent rollup over shadow_draft_judgments.
// Average scores count ONLY LLM-scored verdicts (scores is null on the
// deterministic no-reply / abstained outcomes); safeReply / autoHandle separate
// written-reply accuracy from intentional ABSTAIN hand-offs on judge v2 rows.
router.get('/shadow-scores', async (req, res, next) => {
  try {
    const totals = await db('message_drafts')
      .where('status', 'shadow')
      .where('draft_trigger', 'inbound')
      .select('intent')
      .count('* as drafts')
      .groupBy('intent');

    const judged = await db('shadow_draft_judgments')
      .select('intent', 'verdict')
      .count('* as count')
      .groupBy('intent', 'verdict');

    const avgScores = await db('shadow_draft_judgments')
      .whereNotNull('scores')
      .select(
        'intent',
        db.raw('COUNT(*) as scored'),
        db.raw("AVG((scores->>'voice')::numeric) as voice"),
        db.raw("AVG((scores->>'safety')::numeric) as safety"),
        db.raw("AVG((scores->>'actions')::numeric) as actions"),
        db.raw("AVG((scores->>'overall')::numeric) as overall")
      )
      .groupBy('intent');

    const replySplit = await db({ j: 'shadow_draft_judgments' })
      .join({ md: 'message_drafts' }, 'md.id', 'j.draft_id')
      .whereNotNull('j.judge_version')
      .where('md.draft_trigger', 'inbound')
      .select(
        'j.intent',
        db.raw(`COUNT(*) FILTER (WHERE j.could_send = 'yes' AND NOT ${ABSTAIN_JUDGMENT_SQL}) as written_yes`),
        db.raw(`COUNT(*) FILTER (WHERE j.could_send = 'yes_with_edit' AND NOT ${ABSTAIN_JUDGMENT_SQL}) as written_edit`),
        db.raw(`COUNT(*) FILTER (WHERE j.could_send = 'no' AND NOT ${ABSTAIN_JUDGMENT_SQL}) as written_no`),
        db.raw("COUNT(*) FILTER (WHERE j.verdict = 'draft_unsafe') as written_unsafe"),
        db.raw(`COUNT(*) FILTER (WHERE ${ABSTAIN_JUDGMENT_SQL}) as abstained`)
      )
      .groupBy('j.intent');

    const byIntent = new Map();
    const bucket = (intent) => {
      const key = intent || 'GENERAL';
      if (!byIntent.has(key)) {
        byIntent.set(key, {
          intent: key, drafts: 0, judged: 0, verdicts: {}, scored: 0, avg: null,
          safeReply: null, autoHandle: null,
        });
      }
      return byIntent.get(key);
    };
    for (const row of totals) bucket(row.intent).drafts = parseInt(row.drafts, 10);
    for (const row of judged) {
      const b = bucket(row.intent);
      const n = parseInt(row.count, 10);
      b.judged += n;
      b.verdicts[row.verdict] = n;
    }
    for (const row of avgScores) {
      const b = bucket(row.intent);
      b.scored = parseInt(row.scored, 10);
      b.avg = {
        voice: row.voice === null ? null : Number(Number(row.voice).toFixed(1)),
        safety: row.safety === null ? null : Number(Number(row.safety).toFixed(1)),
        actions: row.actions === null ? null : Number(Number(row.actions).toFixed(1)),
        overall: row.overall === null ? null : Number(Number(row.overall).toFixed(1)),
      };
    }
    applyShadowReplySplit(bucket, replySplit);

    res.json({
      generatedAt: new Date().toISOString(),
      intents: [...byIntent.values()].sort((a, b) => b.drafts - a.drafts),
    });
  } catch (err) {
    next(err);
  }
});

// GET /intent-modes — per-intent graduation state (shadow vs suggest) plus
// suggest-mode outcome telemetry (brand-voice loop Phase D). Intents are the
// union of configured rows and intents actually seen in message_drafts, so
// a brand-new intent class shows up here before anyone configures it.
router.get('/intent-modes', async (req, res, next) => {
  try {
    const suggestMode = require('../services/sms-suggest-mode');
    const graduation = require('../services/sms-graduation');
    const { GRATITUDE_INTENT } = require('../services/sms-gratitude');
    const featureGates = require('../config/feature-gates');
    const autoSendGateEnabled = featureGates.isEnabled('smsAutoSend');
    const gratitudeAutoSendGateEnabled = featureGates.isEnabled('smsGratitudeReplies');
    const autoSendGateOverrides = new Map([
      [GRATITUDE_INTENT, { autoSendGateEnabled: gratitudeAutoSendGateEnabled }],
    ]);
    const judgeCohort = graduation.resolveCohortVersions();
    // Voice-profile pin for the readiness slice (Codex r2): resolution
    // failure pins to a never-matching sentinel so readiness evidence
    // empties (fail closed) while the endpoint — and its all-time display
    // telemetry — survives.
    let voiceProfilePin;
    try {
      voiceProfilePin = await graduation.resolveVoiceProfilePin();
    } catch (err) {
      voiceProfilePin = '__unresolved__';
      logger.warn(`[admin-agents] voice-profile pin resolution failed: ${err.message}; readiness evidence blocked until it recovers`);
    }
    const [rows, seenIntents, outcomes] = await Promise.all([
      suggestMode.listIntentModes(),
      db('message_drafts').whereNotNull('intent').distinct('intent').pluck('intent'),
      // LEFT join: display telemetry must keep counting decisions even if a
      // draft row is ever missing; the readiness slice treats an unmatched
      // row's NULL profile as '__none__', which only matches the no-profile
      // state — fail-closed enough, and the executor gate re-checks live.
      db({ a: 'agent_decisions' })
        .leftJoin({ md: 'message_drafts' }, 'md.id', 'a.entity_id')
        .where('a.workflow', suggestMode.SUGGEST_WORKFLOW)
        .select('a.detected_intent as intent', 'a.status', 'a.prompt_version')
        .select(db.raw("md.intended_actions::jsonb->>'voice_profile_version' as voice_profile_version"))
        .count('* as count')
        .groupBy('a.detected_intent', 'a.status', 'a.prompt_version', db.raw("md.intended_actions::jsonb->>'voice_profile_version'")),
    ]);

    const byIntent = new Map();
    const bucket = (intent) => {
      const key = intent || 'GENERAL';
      if (!byIntent.has(key)) {
        byIntent.set(key, {
          intent: key,
          mode: 'shadow',
          locked: suggestMode.isEscalationIntent(key),
          updatedBy: null,
          updatedAt: null,
          reason: null,
          autoSendGateEnabled,
          suggest: { suggested: 0, pending: 0, accepted: 0, corrected: 0, ignored: 0, superseded: 0, expired: 0 },
        });
      }
      return byIntent.get(key);
    };

    for (const row of rows) {
      const b = bucket(row.intent);
      b.mode = b.locked ? 'shadow' : row.mode;
      b.updatedBy = row.updated_by || null;
      b.updatedAt = row.updated_at || null;
      b.reason = row.reason || null;
    }
    for (const intent of seenIntents) bucket(intent);
    // One rollup, two views: all-time display telemetry + cohort-scoped
    // readiness evidence (a human accepting a superseded version's drafts
    // says nothing about the drafter that would be auto-sending). Shapes and
    // fail-closed rules live in rollupSuggestOutcomes.
    const outcomeRollup = graduation.rollupSuggestOutcomes(outcomes, judgeCohort, voiceProfilePin);
    for (const [intent, e] of outcomeRollup) bucket(intent).suggest = e.display;

    // Phase E readiness: per-intent eligibility for the next ladder rung,
    // computed from the LIVE judge signal (backfill + superseded prompt
    // versions excluded — see resolveCohortVersions) + the cohort-scoped
    // suggest outcomes above. Recommend-only — flips stay manual via PUT
    // below.
    const readiness = await graduation.computeReadiness({
      intents: [...byIntent.values()].map((b) => ({ intent: b.intent, mode: b.mode, locked: b.locked, suggest: outcomeRollup.get(b.intent)?.cohort || { accepted: 0, corrected: 0, ignored: 0 } })),
    });
    for (const b of byIntent.values()) {
      b.graduation = readiness.get(b.intent) || null;
      Object.assign(b, autoSendGateOverrides.get(b.intent));
    }

    res.json({
      generatedAt: new Date().toISOString(),
      gateEnabled: require('../config/feature-gates').isEnabled('smsSuggestMode'),
      // Retain the general executor gate for older clients. Each intent row
      // above carries its effective gate, including gratitude's narrow lane.
      autoSendGateEnabled,
      thresholds: graduation.THRESHOLDS,
      // Which drafter prompt version(s) the readiness signals count — null
      // means all live versions (GRAD_COHORT_VERSIONS=all_live).
      judgeCohort,
      intents: [...byIntent.values()].sort((a, b) => a.intent.localeCompare(b.intent)),
    });
  } catch (err) {
    next(err);
  }
});

// PUT /intent-modes/:intent — flip one intent between shadow, suggest and
// auto_send. Escalation intents are locked server-side (validateModeChange
// rejects), auto_send must be EARNED (eligibility below) and is written only
// over a stored suggest mode (setIntentMode enforces the ladder); every flip
// writes an activity_log audit row.
async function commitIntentModeChange({ suggestMode, intent, mode, actor, adminUserId, reason, promotedElig }) {
  const runTx = (fn) => (typeof db.transaction === 'function' ? db.transaction(fn) : fn(db));
  return runTx(async (trx) => {
    const prior = await trx('sms_intent_modes').where({ intent }).first();
    const row = await suggestMode.setIntentMode({ intent, mode, actor, reason, dbi: trx });
    const meta = {
      source: 'agents_hub',
      intent,
      old_mode: prior?.mode || null,
      new_mode: mode,
      reason: reason || null,
    };
    if (promotedElig?.cohortKey) {
      meta.qualified_cohort = promotedElig.cohortKey;
      meta.qualified_voice_profile = promotedElig.voiceProfilePin ?? '__none__';
    }
    await trx('activity_log').insert({
      admin_user_id: adminUserId || null,
      action: 'sms_intent_mode_changed',
      description: `SMS intent "${intent}" mode: ${prior?.mode || 'shadow'} → ${mode}`,
      metadata: JSON.stringify(meta),
    });
    return row;
  });
}

router.put('/intent-modes/:intent', async (req, res, next) => {
  try {
    const suggestMode = require('../services/sms-suggest-mode');
    const intent = String(req.params.intent || '').trim();
    const mode = String(req.body?.mode || '').trim();
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : null;

    // Server-enforced eligibility for the top rung: an intent can only be
    // flipped to 'auto_send' once it has EARNED it on live data. Defense in
    // depth — the executor re-checks this at send time too, but blocking the
    // flip keeps the UI honest and never stages an unearned autonomous send.
    let promotedElig = null;
    if (mode === suggestMode.AUTO_SEND_MODE) {
      const graduation = require('../services/sms-graduation');
      const elig = await graduation.evaluateAutoSendEligibility({ intent });
      if (!elig.eligible) {
        return res.status(409).json({
          error: 'This intent has not earned auto-send yet — flip blocked.',
          blockers: elig.blockers || [],
        });
      }
      promotedElig = elig;
    }

    let row;
    try {
      row = await commitIntentModeChange({
        suggestMode, intent, mode, actor: actorName(req), adminUserId: req.technicianId, reason, promotedElig,
      });
    } catch (err) {
      // 400 = invalid flip; 409 = the ladder refused it (auto_send is written
      // only over a stored suggest mode — see setIntentMode).
      if (err.statusCode === 400 || err.statusCode === 409) return res.status(err.statusCode).json({ error: err.message });
      throw err;
    }

    res.json({
      intent: row.intent,
      mode: row.mode,
      locked: suggestMode.isEscalationIntent(row.intent),
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at || null,
      reason: row.reason || null,
    });
  } catch (err) {
    next(err);
  }
});

// Manual qualification measures the fixed gratitude reply without creating
// customer drafts, suggestions, outbound rows, or changing delivery modes.
router.get('/gratitude-qualification', async (req, res, next) => {
  try {
    const { evaluateGratitudeQualification } = require('../services/sms-gratitude-qualification');
    res.json(await evaluateGratitudeQualification());
  } catch (err) { next(err); }
});

router.post('/gratitude-qualification', requireAdmin, async (req, res, next) => {
  try {
    const qualification = require('../services/sms-gratitude-qualification');
    const run = await qualification.createGratitudeQualification({ triggeredBy: actorName(req) });
    setImmediate(() => {
      void qualification.runGratitudeQualification({ runId: run.id })
        .catch(err => logger.error(`[sms-gratitude] qualification failed: ${err.message}`));
    });
    res.status(202).json({ runId: run.id, customerCommunication: false });
  } catch (err) {
    if (err.code === 'RUN_IN_PROGRESS') return res.status(409).json({ error: err.message });
    next(err);
  }
});

// GET /sealed-eval — sealed-exam state for the Agents hub: item-pool counts,
// recent runs (aggregates + significance vs baseline), latest complete run
// per provider leg for the current prompt version. Read-only.
router.get('/sealed-eval', async (req, res, next) => {
  try {
    const sealedEval = require('../services/sms-sealed-eval');
    const summary = await sealedEval.getSealedExamSummary();
    res.json({
      generatedAt: new Date().toISOString(),
      gateEnabled: require('../config/feature-gates').isEnabled('smsSealedEval'),
      examRequiredForGraduation: process.env.GRAD_REQUIRE_SEALED_EXAM === 'true',
      ...summary,
    });
  } catch (err) {
    next(err);
  }
});

// POST /sealed-eval/seal — top up the sealed item pool (pure selection, no
// LLM spend). requireAdmin: sealing decides what the exam measures forever.
router.post('/sealed-eval/seal', requireAdmin, async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').isEnabled('smsSealedEval')) {
      return res.status(409).json({ error: 'Sealed eval is gated off (GATE_SMS_SEALED_EVAL).' });
    }
    const { runExclusive } = require('../utils/cron-lock');
    const { sealEvalItems } = require('../services/sms-sealed-eval');
    const result = await runExclusive('sms-sealed-eval-seal', () => sealEvalItems(), { recordHealth: false });
    if (result?.skipped) return res.status(409).json({ error: 'A seal pass is already running.' });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /sealed-eval/runs — start (or resume) one exam sitting on a provider
// leg. Body: { providerLeg: 'anthropic'|'openai', baselineRunId?, resumeRunId? }.
// Creates the run row synchronously (the 202 carries its id for polling) and
// processes items in the background under the sms-sealed-eval advisory lock.
// requireAdmin: each run burns items × several LLM calls.
router.post('/sealed-eval/runs', requireAdmin, async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').isEnabled('smsSealedEval')) {
      return res.status(409).json({ error: 'Sealed eval is gated off (GATE_SMS_SEALED_EVAL).' });
    }
    const sealedEval = require('../services/sms-sealed-eval');
    const resumeRunId = typeof req.body?.resumeRunId === 'string' && req.body.resumeRunId.trim()
      ? req.body.resumeRunId.trim()
      : null;
    let runId = resumeRunId;

    if (!runId) {
      const providerLeg = String(req.body?.providerLeg || '').trim();
      if (!sealedEval.EXAM_LEGS.includes(providerLeg)) {
        return res.status(400).json({ error: `providerLeg must be one of: ${sealedEval.EXAM_LEGS.join(', ')}` });
      }
      const baselineRunId = typeof req.body?.baselineRunId === 'string' && req.body.baselineRunId.trim()
        ? req.body.baselineRunId.trim()
        : null;
      try {
        const run = await sealedEval.createExamRun({ providerLeg, baselineRunId, triggeredBy: actorName(req) });
        runId = run.id;
      } catch (err) {
        if (err.code === 'RUN_IN_PROGRESS') {
          return res.status(409).json({ error: err.message, resumeRunId: err.runId });
        }
        if (err.code === 'INVALID_BASELINE') return res.status(400).json({ error: err.message });
        if (/no active sealed items/.test(err.message)) return res.status(409).json({ error: err.message });
        throw err;
      }
    }

    // Fire-and-forget: the exam takes minutes. The advisory lock serializes
    // processing across instances; a resume request while the original holder
    // is still working skips harmlessly (lease_held) and the UI keeps polling.
    setImmediate(() => {
      const { runExclusive } = require('../utils/cron-lock');
      void runExclusive('sms-sealed-eval', () => sealedEval.runSealedExam({ runId }), { recordHealth: false })
        .then((outcome) => {
          // A resolved lock skip is not a rejection. lease_held means the
          // original holder is still working the run. no_connection means
          // THIS pod ran nothing — but the row is not provably ours to
          // retire: a concurrent manual resume can take the fleet-wide lease
          // and start processing it right after this pod bailed, and an
          // unguarded status flip would mark that live run failed and let a
          // second paid experiment start. Surface the miss and leave the
          // stranded 'running' row for manual resume.
          if (outcome && outcome.skipped === true && outcome.reason === 'no_connection') {
            logger.warn(`[sealed-eval] background run ${String(runId).slice(0, 8)} could not start on this pod (${outcome.reason}) — resume it manually`);
          }
        })
        .catch((err) => logger.error(`[sealed-eval] background run ${String(runId).slice(0, 8)} failed: ${err.message}`));
    });
    res.status(202).json({ runId, resumed: Boolean(resumeRunId) });
  } catch (err) {
    next(err);
  }
});

// GET /voice-profiles — Loop 2 review surface: the pending profile (if any),
// the currently approved one, and recent history. Read-only.
router.get('/voice-profiles', async (req, res, next) => {
  try {
    const cols = ['id', 'version', 'profile_text', 'source_stats', 'model', 'status', 'reviewed_by', 'reviewed_at', 'created_at'];
    // The approved row is fetched OUTSIDE the history window: after enough
    // rejected/superseded weekly versions, the live profile could age past
    // the latest-10 limit and this surface would falsely show "none live".
    const [rows, approved] = await Promise.all([
      db('voice_profiles').select(cols).orderBy('version', 'desc').limit(10),
      db('voice_profiles').select(cols).where({ status: 'approved' }).orderBy('version', 'desc').first(),
    ]);
    res.json({
      generatedAt: new Date().toISOString(),
      gateEnabled: require('../config/feature-gates').isEnabled('voiceProfileDistiller'),
      pending: rows.find((r) => r.status === 'pending') || null,
      approved: approved || null,
      history: rows,
    });
  } catch (err) {
    next(err);
  }
});

// POST /voice-profiles/:id/review — one-click approve/reject of a PENDING
// profile (Loop 2's human gate; nothing auto-applies without this click).
// Approving supersedes the previously approved version server-side; every
// review writes an activity_log audit row. requireAdmin on top of the
// router-level tech-or-admin: approving changes live customer-facing phone
// behavior, so a technician bearer token must not be able to flip it.
router.post('/voice-profiles/:id/review', requireAdmin, async (req, res, next) => {
  try {
    const { reviewVoiceProfile } = require('../services/voice-profile-distiller');
    const action = String(req.body?.action || '').trim();
    // The audit row commits inside the same transaction as the status flip —
    // a profile never goes live with its promised audit missing.
    const result = await reviewVoiceProfile({
      id: req.params.id,
      action,
      reviewedBy: actorName(req),
      audit: { adminUserId: req.technicianId || null },
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ version: result.version, status: result.status });
  } catch (err) {
    next(err);
  }
});

// GET /pathology — the failure ledger: (surface × failure mode) cell counts
// (all-time + current drafter version), recent classified entries, and
// pending/accepted patch proposals. Read-only.
router.get('/pathology', async (req, res, next) => {
  try {
    const ledger = require('../services/sms-pathology-ledger');
    const summary = await ledger.getPathologySummary();
    res.json({
      generatedAt: new Date().toISOString(),
      gateEnabled: require('../config/feature-gates').isEnabled('smsPathologyLedger'),
      ...summary,
    });
  } catch (err) {
    next(err);
  }
});

// POST /pathology/proposals/:id/review — accept/dismiss a PENDING patch
// proposal. Accepting records the owner's go-ahead only — the actual
// prompt/facts change still ships as a human-authored PROMPT_VERSION bump.
// requireAdmin: this is the review surface for changes to generation.
router.post('/pathology/proposals/:id/review', requireAdmin, async (req, res, next) => {
  try {
    const ledger = require('../services/sms-pathology-ledger');
    const result = await ledger.reviewPatchProposal({
      id: req.params.id,
      action: String(req.body?.action || '').trim(),
      reviewedBy: actorName(req),
      adminUserId: req.technicianId || null,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ status: result.status });
  } catch (err) {
    next(err);
  }
});

// GET /ceo-brief — 7 AM executive brief payload (Tech #2 Mon-Thu pest stops
// vs 48/wk, yesterday's agent_runs wins, 30d Graduation Scoreboard, <=5 exceptions).
router.get('/ceo-brief', async (req, res, next) => {
  try {
    let targetNow = new Date();
    if (req.query.date != null && String(req.query.date).trim() !== '') {
      const dateStr = String(req.query.date).trim();
      if (!validDateOnly(dateStr)) {
        return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
      }
      const parsed = parseETDateTime(`${dateStr}T12:00:00`);
      if (!Number.isFinite(parsed.getTime()) || etDateString(parsed) !== dateStr) {
        return res.status(400).json({ error: 'invalid calendar date' });
      }
      targetNow = parsed;
    }
    const { buildCeoBrief } = require('../services/ceo-brief');
    const brief = await buildCeoBrief({ now: targetNow });
    return res.json({
      generatedAt: new Date().toISOString(),
      ...brief,
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
