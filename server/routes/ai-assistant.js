const express = require('express');
const crypto = require('crypto');
const { portalChatReserviceLive, portalChatSelfServeLive } = require('../config/feature-gates');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const db = require('../models/db');
const { rateLimitKey } = require('../middleware/rate-limit-key');
const { checkPortalChatCustomerCap } = require('../middleware/portal-chat-customer-cap');
const { authenticate } = require('../middleware/auth');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const WavesAssistant = require('../services/ai-assistant/assistant');
const { portalConversationIdentifier, runPortalTurn } = require('../services/ai-assistant/portal-turn');
const { applyListSearch } = require('../services/list-search-sql');
const { cleanSearchInput } = require('../../shared/search-query.cjs');
const logger = require('../services/logger');
const { resolveSessionScope, isSecondarySelection } = require('../services/account-properties');
const assistantTools = require('../services/ai-assistant/tools');
const { closeAlertsWhenHandled: closePortalInboxAlerts, isOfficeOnly } = require('../services/portal-inbox');
const { isTechnicianRequest } = require('../services/technician-visit-scope');
const { officeMessagesAccess, bellRole, hideApplicantCalls, callsForLogin } = require('../services/tech-messages');
const { sendManualCustomerSms } = require('../services/messaging/send-manual-customer-sms');
const { preferredRouteDecisionForFeedback } = require('../services/call-route-decisions');
const { withLockedRouteDecisions, innerJoinRouteFeedback, resolveDisplayedRouteDecision, STALE_ROUTE_DECISION, ROUTE_DECISION_REVISION_SQL } = require('../services/call-routing-gates');
const {
  addSourceRegistryJoin,
  applyCallListOrder,
  decorateCalls,
  loadCurrentMonth,
  sourceSelectColumns,
} = require('../services/call-log-analytics');
const { loadRelatedVisits } = require('../services/related-visit-links');

async function tableExists(name) {
  return db.schema.hasTable(name).catch(() => false);
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

// technicians has one `name` column (no first_name / last_name), so reading those
// always fell through to the staff email.
function actorName(req) {
  return req.technician?.name
    || req.technician?.email
    || req.technicianId
    || 'Admin';
}

const ROUTE_FEEDBACK_WRONG_FIELDS = new Set([
  'name',
  'address',
  'service',
  'scheduling',
  'consent',
  'spam_status',
  'routing',
]);

function sanitizeWrongFields(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input
    .map((item) => String(item || '').trim())
    .filter((item) => ROUTE_FEEDBACK_WRONG_FIELDS.has(item)))];
}

function mapRouteDecision(row) {
  if (!row) return null;
  return {
    id: row.id,
    recommendation: row.validator_recommendation,
    finalAction: row.final_action_taken,
    blockedReasons: parseJson(row.blocked_reasons, []),
    allowedReasons: parseJson(row.allowed_reasons, []),
    fieldWritePlan: parseJson(row.field_write_plan, []),
    appointmentWritePlan: parseJson(row.appointment_write_plan, null),
    decisionVersion: row.decision_version,
    mode: row.mode,
    createdAt: row.created_at,
    // the row's revision (xmin as text): the review sends it back so a decision
    // updated since it was shown is refused (STALE_ROUTE_DECISION)
    revision: row.revision == null ? null : String(row.revision),
  };
}

function mapRouteFeedback(row) {
  if (!row) return null;
  return {
    id: row.id,
    routeDecisionId: row.route_decision_id,
    triageItemId: row.triage_item_id,
    decisionKind: row.decision_kind,
    verdict: row.verdict,
    wrongFields: parseJson(row.wrong_fields, []),
    note: row.note || null,
    reviewedBy: row.reviewed_by || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// =========================================================================
// PORTAL CHAT — customer-facing (uses customer auth, not admin auth)
// =========================================================================

// POST /api/ai/chat — customer sends a message via portal chat
router.post('/chat', authenticate, async (req, res, next) => {
  try {
    const message = String(req.body?.message || '').trim();
    const sessionId = String(req.body?.sessionId || '').trim().slice(0, 120);
    const suppliedRequestId = String(req.body?.requestId || '').trim();
    const validationError = [
      [!message, 'Message required'],
      [message.length > 4000, 'Message is too long'],
      [suppliedRequestId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedRequestId), 'Invalid requestId'],
    ].find(([failed]) => failed)?.[1];
    if (validationError) return res.status(400).json({ error: validationError });

    // The authenticated middleware is the sole source of portal identity.
    // Never trust a body claim or decode a second, optional token here: doing
    // either lets a caller detach model tools from the property they actually
    // authenticated as.
    const customerId = req.customerId;
    const customerPhone = req.customer.phone || null;
    const requestId = suppliedRequestId || crypto.randomUUID();

    const rawChannelIdentifier = sessionId || customerId;
    const channelIdentifier = portalConversationIdentifier(rawChannelIdentifier, req.propertyId);

    // Only resolve the optional property scope when every re-service switch is
    // live. The read itself runs inside the coordinated turn below, so it uses
    // the same deadline and attempt ownership as the model and its tools.
    const resolveReserviceScope = portalChatSelfServeLive()
      && portalChatReserviceLive()
      && assistantTools.reservicePageSwitchesOn();

    const result = await runPortalTurn({
      requestId,
      message,
      customerId,
      propertyId: req.propertyId || null,
      channelIdentifier,
      processTurn: async (turn) => {
        // GATE_PORTAL_CHAT_CUSTOMER_CAP: per-customer minute and daily limits.
        // Checked here, once the turn is claimed and under its deadline: a
        // replay of a finished requestId returns its saved result without
        // spending a slot, and a slow counter cannot outlive the turn. Over a
        // limit the reply is canned (not retryable) and no model is called.
        const cap = await checkPortalChatCustomerCap(customerId);
        if (!cap.allowed) return { reply: cap.reply, escalated: false, generated: false };

        // The free re-service button books at the account's primary address,
        // so a failed read or a secondary selection withholds it. Let deadline
        // and query-cancellation errors reach the coordinator; swallowing one
        // would start the assistant after this turn has already been cancelled.
        let secondaryProperty = true;
        if (resolveReserviceScope) {
          try {
            const scope = await turn.transaction(
              'portal property scope',
              (database) => resolveSessionScope(req, database),
            );
            secondaryProperty = isSecondarySelection(scope);
          } catch (err) {
            if (['PORTAL_CHAT_DEADLINE', 'ABORT_ERR', '57014'].includes(err?.code)
              || ['AbortError', 'KnexTimeoutError'].includes(err?.name)) throw err;
            logger.warn(`[ai-assistant] property scope read failed for ${customerId}, no re-service button: ${err.message}`);
          }
        }
        return WavesAssistant.processMessage({
          message,
          channel: 'portal_chat',
          channelIdentifier,
          customerId,
          customerPhone,
          secondaryProperty,
          turn,
        });
      },
      // GATE_PORTAL_CHAT_OPEN: a turn that fails or times out files the
      // customer's message as a hand-off item (null with the gate off).
      rescueTurn: (rescue) => WavesAssistant.rescueFailedTurn({
        message, channel: 'portal_chat', channelIdentifier, customerId, customerPhone, turn: rescue,
      }),
    });

    // Only true model output is reportable — canned fallbacks and the
    // deterministic escalation template are not AI-generated content. The
    // affordance also needs the same auth state /chat/report requires, or an
    // expired-token tab would render a Report link whose POST always 401s.
    res.json({ ...result, canReport: aiContentReportEnabled() && result.generated === true });
  } catch (err) { next(err); }
});

// Kill switch for the customer-facing "report AI content" affordance
// (Microsoft Store policy 11.16 requires a live report mechanism, so the
// gate defaults ON; set GATE_AI_CONTENT_REPORT=false to kill).
function aiContentReportEnabled() {
  return process.env.GATE_AI_CONTENT_REPORT !== 'false';
}

// The report endpoint is default-on and accepts unauthenticated traffic, and
// every accepted body inserts a pending ai_escalations row — without its own
// limiter a single client inside the broad global /api allowance could bury
// real escalations under junk reports. Keyed like the global limiter (JWT
// subject when authenticated, /64-collapsed IP otherwise).
const chatReportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Too many reports. Please try again later.' },
});

// While the gate is off the surface must read 404 even ahead of the limiter
// and auth (same unobservable-when-dark contract as the payer-statement and
// lawn-assessment surfaces in index.js).
function requireAiContentReport(req, res, next) {
  if (!aiContentReportEnabled()) return res.status(404).json({ error: 'Not found' });
  next();
}

// POST /api/ai/chat/report — customer flags an AI reply as inappropriate.
// Customer auth required (the chat UI lives behind ProtectedRoute and always
// sends waves_token; an open write surface here would let any internet client
// mint review-queue rows). Lands in the ai_escalations review queue and the
// operator inbox so it surfaces on the admin agent hub.
router.post('/chat/report', requireAiContentReport, chatReportLimiter, authenticate, async (req, res, next) => {
  try {
    const customerId = req.customerId;
    const { messageContent: rawMessage = '', sessionId: rawSession = '', conversationId: rawConversation = '' } = Object.assign({}, req.body);
    const messageContent = String(rawMessage || '').trim().slice(0, 4000);
    const sessionId = String(rawSession || '').trim().slice(0, 120);
    const conversationId = String(rawConversation || '').trim().toLowerCase();
    const validationError = [
      [!messageContent, 'messageContent required'],
      [!/^(?:|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(conversationId), 'Invalid conversationId'],
    ].find(([failed]) => failed)?.[1];
    if (validationError) return res.status(400).json({ error: validationError });

    let conversation = null;
    if (sessionId) {
      const channelIdentifier = portalConversationIdentifier(sessionId, req.propertyId);
      const scope = {
        channel: 'portal_chat',
        channel_identifier: channelIdentifier,
        customer_id: customerId,
      };
      if (conversationId) {
        scope.id = conversationId;
        conversation = await db('agent_sessions').where(scope).orderBy('created_at', 'desc').first();
      } else {
        const conversations = db('agent_sessions').where(scope);
        conversation = await conversations.clone()
          .whereExists(function reportedAssistantMessage() {
            this.select(db.raw('1'))
              .from('agent_messages as reported_message')
              .whereRaw('reported_message.conversation_id = agent_sessions.id')
              .where({
                'reported_message.role': 'assistant',
                'reported_message.content': messageContent,
              });
          })
          .orderBy('created_at', 'desc')
          .first();
        if (!conversation) conversation = await conversations.orderBy('created_at', 'desc').first();
      }
      // Keep a second check at the trust boundary even though the SQL is
      // scoped; it protects against future query refactors and mock/adapter
      // mistakes returning a row outside the predicate.
      conversation = [conversation].find((row) => row
        && Object.entries(scope).every(([key, value]) => String(row[key]) === String(value)));
    }

    const linkedConversationId = conversation?.id || null;

    const [escalation] = await db('ai_escalations').insert({
      conversation_id: linkedConversationId,
      customer_id: customerId,
      reason: 'reported_ai_content',
      summary: 'Customer flagged an AI chat reply as inappropriate via the portal Report button.',
      customer_message: `[Reported AI reply] ${messageContent}`,
      ai_draft_response: null,
      priority: 'normal',
      status: 'pending',
    }).returning('id');
    const escalationId = [escalation?.id, escalation].find(Boolean) || null;

    // Best-effort mirror into the operator inbox — that's the queue the admin
    // agent hub actually loads (ai_escalations has no admin UI consumer yet).
    // A failure here must not fail the report itself.
    try {
      if (await tableExists('operator_inbox_items')) {
        await db('operator_inbox_items').insert({
          source: 'ai_report',
          source_id: String(escalationId),
          customer_id: customerId,
          channel: 'portal_chat',
          status: 'open',
          priority: 'medium',
          needs_reply: false,
          occurred_at: new Date(),
          title: 'Customer reported an AI chat reply',
          // Full reported reply (already capped at 4000 chars) — the Agent Ops
          // card renders this summary and nothing links the ai_escalations row,
          // so truncation here could hide the objectionable part from review.
          summary: messageContent,
          metadata: JSON.stringify({
            escalation_id: escalationId,
            conversation_id: linkedConversationId,
            // Full reply for the Agent Ops disclosure — the card compacts
            // summary to 220 chars, and nothing else links the full text.
            reported_content: messageContent,
          }),
        }).onConflict(['source', 'source_id']).ignore();
      }
    } catch (inboxErr) {
      logger.warn(`[ai-report] operator inbox mirror failed (report still filed): ${inboxErr.message}`);
    }

    res.json({ success: true });
  } catch (err) { next(err); }
});

// =========================================================================
// ADMIN — escalation queue, conversation history, call log
// =========================================================================

// GET /api/ai/admin/escalations — pending escalations (admin-only: office Portal Inbox)
router.get('/admin/escalations', adminAuthenticate, requireAdmin, async (req, res, next) => {
  try {
    const { status = 'pending' } = req.query;
    const escalations = await db('ai_escalations as e')
      .leftJoin('customers as c', 'e.customer_id', 'c.id')
      .where('e.status', status)
      .select('e.*', 'c.first_name', 'c.last_name', 'c.phone', 'c.waveguard_tier', 'c.monthly_rate')
      .orderByRaw("CASE WHEN e.priority = 'urgent' THEN 0 WHEN e.priority = 'normal' THEN 1 ELSE 2 END")
      .orderBy('e.created_at', 'desc');

    const counts = await db('ai_escalations').select('status').count('* as count').groupBy('status');
    const countMap = {};
    counts.forEach(c => { countMap[c.status] = parseInt(c.count); });

    res.json({ escalations, counts: countMap });
  } catch (err) { next(err); }
});

// Statuses ai_escalations really uses (pending, claimed by staff, resolved, dismissed).
const ESCALATION_STATUSES = ['pending', 'claimed', 'resolved', 'dismissed'];

// PUT /api/ai/admin/escalations/:id — claim, resolve, or dismiss (admin-only)
// The record holds office notes, so a technician gets back only what changed.
const escalationForLogin = (req, esc) => (isTechnicianRequest(req) ? { id: esc.id, status: esc.status } : esc);

// A technician who may use office messages only marks a portal chat handled (services/tech-messages.js).
router.put('/admin/escalations/:id', adminAuthenticate, officeMessagesAccess, async (req, res, next) => {
  try {
    if (isTechnicianRequest(req)) {
      if (req.body?.status !== 'resolved') return res.status(403).json({ error: 'Admin access required' });
      if (await isOfficeOnly('chat', req.params.id)) return res.status(404).json({ error: 'Escalation not found' });
    }
    const { status, resolution_notes, claimed_by } = req.body;
    if (status !== undefined && !ESCALATION_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${ESCALATION_STATUSES.join(', ')}` });
    }
    const updates = { status, updated_at: new Date() };
    if (claimed_by) updates.claimed_by = claimed_by;
    if (resolution_notes) updates.resolution_notes = resolution_notes;

    const [esc] = await db('ai_escalations').where('id', req.params.id).update(updates).returning('*');
    if (!esc) return res.status(404).json({ error: 'Escalation not found' });

    // If resolved, also close the conversation
    if (status === 'resolved' && esc.conversation_id) {
      await db('agent_sessions').where('id', esc.conversation_id).update({
        status: 'resolved', resolved_by: 'human', updated_at: new Date(),
      });
    }

    // A finished hand-off also closes its bell alerts.
    if (status === 'resolved' || status === 'dismissed') {
      await closePortalInboxAlerts('escalationId', esc.id, { technicianId: req.technicianId, role: bellRole(req) });
    }

    res.json({ escalation: escalationForLogin(req, esc) });
  } catch (err) { next(err); }
});

// GET /api/ai/admin/conversations — recent conversations (admin-only)
router.get('/admin/conversations', adminAuthenticate, requireAdmin, async (req, res, next) => {
  try {
    const { status, limit = 30 } = req.query;
    let query = db('agent_sessions as conv')
      .leftJoin('customers as c', 'conv.customer_id', 'c.id')
      .select('conv.*', 'c.first_name', 'c.last_name', 'c.phone')
      .orderBy('conv.last_activity_at', 'desc')
      .limit(parseInt(limit));

    if (status) query = query.where('conv.status', status);

    const conversations = await query;
    res.json({ conversations });
  } catch (err) { next(err); }
});

// GET /api/ai/admin/conversations/:id/messages — full message thread (admin-only)
router.get('/admin/conversations/:id/messages', adminAuthenticate, requireAdmin, async (req, res, next) => {
  try {
    const messages = await db('agent_messages')
      .where('conversation_id', req.params.id)
      .orderBy('created_at', 'asc');

    const conversation = await db('agent_sessions').where('id', req.params.id).first();

    res.json({ messages, conversation });
  } catch (err) { next(err); }
});

// POST /api/ai/admin/conversations/:id/reply — admin sends a reply in a conversation (admin-only)
router.post('/admin/conversations/:id/reply', adminAuthenticate, requireAdmin, async (req, res, next) => {
  try {
    const { message } = req.body;
    const conv = await db('agent_sessions').where('id', req.params.id).first();
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });

    // If SMS channel, actually send the SMS
    if (conv.channel === 'sms' && conv.channel_identifier) {
      try {
        // Staff reply: the interlocked wrapper, so it never crosses an automatic reply on the thread.
        const smsResult = await sendManualCustomerSms({
          to: conv.channel_identifier,
          body: message,
          channel: 'sms',
          audience: 'lead',
          purpose: 'conversational',
          customerId: conv.customer_id || undefined,
          identityTrustLevel: conv.customer_id ? 'phone_matches_customer' : 'phone_provided_unverified',
          entryPoint: 'ai_assistant_admin_reply',
          metadata: {
            original_message_type: 'manual',
            agent_session_id: conv.id,
            adminUserId: req.technicianId,
          },
        });
        if (!smsResult.sent) {
          return res.status(422).json({ error: smsResult.reason || smsResult.code || 'SMS send blocked/failed' });
        }
      } catch (err) {
        logger.error(`Admin reply SMS failed: ${err.message}`);
        return res.status(502).json({ error: 'SMS send failed' });
      }
    }

    // Save only after the provider/policy path accepts the send, so the thread
    // cannot show a customer-visible reply that was blocked before delivery.
    await db('agent_messages').insert({
      conversation_id: conv.id,
      role: 'assistant',
      content: message,
      channel: conv.channel,
      sent_to_customer: true,
    });

    await db('agent_sessions').where('id', conv.id).update({
      last_activity_at: new Date(),
      status: 'active',
      resolved_by: null,
    });

    res.json({ success: true });
  } catch (err) { next(err); }
});

// =========================================================================
// CALL LOG — admin view of all calls
// The month's calls by lead source are an admin's numbers.
const wantsMonth = (req) => req.query.include_month !== '0' && !isTechnicianRequest(req);

// For the office, and for a technician whose Can use office messages switch is
// on (owner 2026-12-22, services/tech-messages.js). Routing review stays admin.
// =========================================================================

// GET /api/ai/admin/calls — call history
router.get('/admin/calls', adminAuthenticate, officeMessagesAccess, async (req, res, next) => {
  try {
    const { days = 30, limit = 50, search, id } = req.query;
    const searchTerm = typeof search === 'string' ? cleanSearchInput(search) : '';
    const sort = req.query.sort === 'source' ? 'source' : 'received';
    const order = String(req.query.order || '').toLowerCase() === 'asc' ? 'asc' : 'desc';
    // Exact-id read (the Owed queue deep link pins a call that is outside the
    // default window): same joins and route decoration as the list, no age
    // bound, no search. A non-UUID id is a 400 rather than a Postgres error.
    const exactId = typeof id === 'string' ? id.trim() : '';
    if (exactId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(exactId)) {
      return res.status(400).json({ error: 'id must be a UUID' });
    }
    // Exact-id reads support pinned calls and lazy row details; the ordinary
    // list/search request owns the one full-company monthly aggregation.
    const includeCurrentMonth = !exactId && wantsMonth(req);

    let q = db('call_log as cl')
      .leftJoin('customers as c', 'cl.customer_id', 'c.id')
      .select(
        'cl.*',
        'c.first_name',
        'c.last_name',
        'c.phone as customer_phone',
        'c.waveguard_tier',
        ...sourceSelectColumns(db)
      )
      // Voice-agent sandbox calls (the dead GA# test number) are test
      // records, never customer calls — same exclusion the unified inbox
      // applies in conversations.syncVoiceMessageForCall. ?voicemail=1: the Voicemail tab's list.
      .modify((qb) => require('../services/voice-agent/relay-protocol').whereNotSandboxCall(qb, 'cl.source')).modify(require('../services/voicemail-inbox').whereVoicemailList, req.query);
    q = hideApplicantCalls(addSourceRegistryJoin(q, db, 'cl'), req);

    if (exactId) {
      q = q.where('cl.id', exactId);
    } else if (!searchTerm) {
      const since = new Date(Date.now() - parseInt(days) * 86400000);
      q = q.where('cl.created_at', '>', since);
    } else {
      q = applyListSearch(q, searchTerm, {
        nameExprs: [
          'c.first_name',
          'c.last_name',
          'c.company_name',
        ],
        textExprs: [
          'c.first_name',
          'c.last_name',
          'c.company_name',
          "CONCAT_WS(' ', c.first_name, c.last_name)",
          'cl.from_phone',
          'cl.to_phone',
          'c.phone',
          'cl.transcription',
        ],
        phoneExprs: ['cl.from_phone', 'cl.to_phone', 'c.phone'],
      });
    }

    const effectiveLimit = exactId ? 1 : searchTerm ? Math.max(parseInt(limit), 1000) : parseInt(limit);
    q = applyCallListOrder(q, db, { sort, order });
    const includeOutcomes = !!exactId && req.query.include_outcomes === '1';
    const outcomesPromise = includeOutcomes
      ? loadRelatedVisits(db, exactId)
        .then((items) => ({ status: 'available', items }))
        .catch((err) => {
          logger.warn(`[ai-assistant] related call outcomes unavailable code=${err?.code || 'unknown'}`);
          return { status: 'unavailable', items: null };
        })
      : Promise.resolve(null);
    const [calls, currentMonth, relatedOutcomes] = await Promise.all([
      q.limit(effectiveLimit),
      includeCurrentMonth ? loadCurrentMonth(db).catch((err) => {
        logger.warn(`[ai-assistant] monthly call totals unavailable code=${err?.code || 'unknown'}`);
        return null;
      }) : Promise.resolve(null),
      outcomesPromise,
    ]);
    const callIds = calls.map((call) => call.id).filter(Boolean);
    const routeDecisionByCall = new Map();
    const routeFeedbackByCall = new Map();

    if (callIds.length && await tableExists('route_decisions')) {
      const decisionRows = await db('route_decisions')
        .whereIn('call_log_id', callIds)
        .select('route_decisions.*', db.raw(ROUTE_DECISION_REVISION_SQL));
      for (const row of decisionRows) {
        const selected = preferredRouteDecisionForFeedback([
          routeDecisionByCall.get(row.call_log_id),
          row,
        ]);
        if (selected) routeDecisionByCall.set(row.call_log_id, selected);
      }
    }

    if (callIds.length && await tableExists('route_feedback')) {
      // The verdict shown beside a call's decision is the one that decision
      // carries (innerJoinRouteFeedback, the ONE join every reader uses: only the
      // row the verdict points at — codex #5377 r9 P1), so a newer decision
      // reads unreviewed. Calls with no decision
      // row keep their by-call verdict.
      const chosenIds = [...routeDecisionByCall.values()].map((row) => row.id).filter(Boolean);
      const feedbackRows = [];
      if (chosenIds.length) {
        feedbackRows.push(...await innerJoinRouteFeedback(db('route_decisions').whereIn('route_decisions.id', chosenIds))
          .select('route_feedback.*'));
      }
      const undecided = callIds.filter((id) => !routeDecisionByCall.has(id));
      if (undecided.length) {
        feedbackRows.push(...await db('route_feedback').whereIn('call_log_id', undecided));
      }
      feedbackRows.sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
      for (const row of feedbackRows) {
        if (!routeFeedbackByCall.has(row.call_log_id)) routeFeedbackByCall.set(row.call_log_id, row);
      }
    }

    const decoratedCalls = await decorateCalls(db, calls);
    const callsWithEvidence = relatedOutcomes ? decoratedCalls.map((call) => ({
      ...call,
      related_visits_status: relatedOutcomes.status,
      related_visits: relatedOutcomes.items,
    })) : decoratedCalls;
    const callsWithRouting = callsWithEvidence.map((call) => ({
      ...call,
      routeDecision: mapRouteDecision(routeDecisionByCall.get(call.id)),
      routeFeedback: mapRouteFeedback(routeFeedbackByCall.get(call.id)),
    }));

    const stats = {
      total: calls.length,
      inbound: calls.filter(c => c.direction === 'inbound').length,
      outbound: calls.filter(c => c.direction === 'outbound').length,
      answered: calls.filter(c => c.answered_by === 'human').length,
      missed: calls.filter(c => c.answered_by === 'missed').length,
      avgDuration: calls.filter(c => c.duration_seconds > 0).length > 0
        ? Math.round(calls.filter(c => c.duration_seconds > 0).reduce((s, c) => s + c.duration_seconds, 0) / calls.filter(c => c.duration_seconds > 0).length)
        : 0,
      withRecordings: calls.filter(c => c.recording_url).length,
      withTranscriptions: calls.filter(c => c.transcription).length,
    };

    res.json({
      calls: await callsForLogin(req, callsWithRouting),
      stats,
      ...(includeCurrentMonth ? { current_month: currentMonth } : {}),
    });
  } catch (err) { next(err); }
});

// GET /api/ai/admin/calls/route-calibration — Right/Wrong label summary
router.get('/admin/calls/route-calibration', adminAuthenticate, requireAdmin, async (req, res, next) => {
  try {
    if (!(await tableExists('route_feedback'))) {
      return res.json({
        missingTable: true,
        windowDays: Number.parseInt(req.query.days || '30', 10) || 30,
        total: 0,
        accepted: 0,
        denied: 0,
        denyRate: 0,
        byDecisionKind: {},
        byAction: [],
        byBlockedReason: [],
        wrongFields: [],
        recentDenied: [],
      });
    }

    const days = Math.max(1, Math.min(365, Number.parseInt(req.query.days || '30', 10) || 30));
    const since = new Date(Date.now() - days * 86400000);

    const rows = await db('route_feedback as rf')
      .leftJoin('route_decisions as rd', 'rf.route_decision_id', 'rd.id')
      .leftJoin('call_log as cl', 'rf.call_log_id', 'cl.id')
      .where('rf.created_at', '>=', since)
      .orderBy('rf.updated_at', 'desc')
      .select(
        'rf.*',
        'rd.final_action_taken',
        'rd.validator_recommendation',
        'rd.blocked_reasons',
        'cl.twilio_call_sid',
        'cl.from_phone',
        'cl.to_phone',
        'cl.created_at as call_created_at',
        'cl.processing_status'
      );

    const summary = {
      missingTable: false,
      windowDays: days,
      total: rows.length,
      accepted: 0,
      denied: 0,
      denyRate: 0,
      byDecisionKind: {
        auto_routed: { total: 0, accepted: 0, denied: 0 },
        triaged: { total: 0, accepted: 0, denied: 0 },
      },
      byAction: new Map(),
      byBlockedReason: new Map(),
      wrongFields: new Map(),
      recentDenied: [],
    };

    function bump(map, key, verdict) {
      const name = key || 'unknown';
      const row = map.get(name) || { key: name, total: 0, accepted: 0, denied: 0, denyRate: 0 };
      row.total += 1;
      if (verdict === 'accept') row.accepted += 1;
      if (verdict === 'deny') row.denied += 1;
      map.set(name, row);
    }

    for (const row of rows) {
      const verdict = row.verdict === 'deny' ? 'deny' : 'accept';
      if (verdict === 'accept') summary.accepted += 1;
      if (verdict === 'deny') summary.denied += 1;

      const kind = row.decision_kind === 'auto_routed' ? 'auto_routed' : 'triaged';
      summary.byDecisionKind[kind].total += 1;
      if (verdict === 'accept') summary.byDecisionKind[kind].accepted += 1;
      if (verdict === 'deny') summary.byDecisionKind[kind].denied += 1;

      bump(summary.byAction, row.final_action_taken || row.validator_recommendation || row.decision_kind, verdict);

      const blockedReasons = parseJson(row.blocked_reasons, []);
      for (const reason of Array.isArray(blockedReasons) ? blockedReasons : []) {
        bump(summary.byBlockedReason, reason, verdict);
      }

      const fields = parseJson(row.wrong_fields, []);
      for (const field of Array.isArray(fields) ? fields : []) {
        bump(summary.wrongFields, field, verdict);
      }

      if (verdict === 'deny' && summary.recentDenied.length < 10) {
        summary.recentDenied.push({
          id: row.id,
          callLogId: row.call_log_id,
          routeDecisionId: row.route_decision_id,
          action: row.final_action_taken || null,
          note: row.note || null,
          wrongFields: Array.isArray(fields) ? fields : [],
          reviewedBy: row.reviewed_by || null,
          reviewedAt: row.updated_at || row.created_at,
          callCreatedAt: row.call_created_at,
        });
      }
    }

    summary.denyRate = summary.total ? summary.denied / summary.total : 0;
    for (const value of Object.values(summary.byDecisionKind)) {
      value.denyRate = value.total ? value.denied / value.total : 0;
    }

    const ranked = (map) => [...map.values()]
      .map((row) => ({ ...row, denyRate: row.total ? row.denied / row.total : 0 }))
      .sort((a, b) => b.denied - a.denied || b.total - a.total || a.key.localeCompare(b.key))
      .slice(0, 12);

    res.json({
      ...summary,
      byAction: ranked(summary.byAction),
      byBlockedReason: ranked(summary.byBlockedReason),
      wrongFields: ranked(summary.wrongFields),
    });
  } catch (err) { next(err); }
});

// POST /api/ai/admin/calls/:id/route-feedback — calibration verdict
router.post('/admin/calls/:id/route-feedback', adminAuthenticate, requireAdmin, async (req, res, next) => {
  try {
    if (!(await tableExists('route_feedback'))) {
      return res.status(409).json({ error: 'route_feedback table has not been migrated yet' });
    }

    const call = await db('call_log').where('id', req.params.id).first();
    if (!call) return res.status(404).json({ error: 'Call not found' });

    const verdict = String(req.body?.verdict || '').trim();
    if (!['accept', 'deny'].includes(verdict)) {
      return res.status(400).json({ error: 'verdict must be accept or deny' });
    }

    const wrongFields = verdict === 'deny' ? sanitizeWrongFields(req.body?.wrongFields) : [];
    const note = String(req.body?.note || '').trim().slice(0, 500);
    const requestedRouteDecisionId = String(req.body?.routeDecisionId || '').trim();
    const triageItemId = String(req.body?.triageItemId || '').trim() || null;
    // The revision (xmin, as text) the reviewer saw on that decision: a decision row
    // is updated IN PLACE after it is shown (a reprocess refresh, the outcome update)
    // under the SAME id (resolveDisplayedRouteDecision).
    const requestedRouteDecisionRevision = String(req.body?.routeDecisionRevision || '').trim() || null;
    if (requestedRouteDecisionRevision && !/^\d{1,12}$/.test(requestedRouteDecisionRevision)) {
      return res.status(400).json({ error: 'routeDecisionRevision must be a revision token' });
    }

    // The decision row(s) are resolved AND locked (FOR UPDATE) in the same
    // transaction as the feedback write (withLockedRouteDecisions), so a
    // reprocess refresh (upsertRouteDecision, same row lock) and this verdict
    // serialize: the decision the verdict is classified against is the one it is
    // stored on, never a row refreshed in between (codex #5371 r9 P1). The UI
    // sends only the decision's id (not what it saw), so the lock is the fix.
    const writeFeedback = async (conn, routeDecision) => {
      const finalAction = String(routeDecision?.final_action_taken || '').toLowerCase();
      const decisionKind = req.body?.decisionKind === 'triaged' || req.body?.decisionKind === 'auto_routed'
        ? req.body.decisionKind
        : (/^(auto_|upsert_|create_|reuse_)/.test(finalAction) ? 'auto_routed' : 'triaged');

      const payload = {
        call_log_id: call.id,
        route_decision_id: routeDecision?.id || null,
        triage_item_id: triageItemId,
        decision_kind: decisionKind,
        verdict,
        wrong_fields: JSON.stringify(wrongFields),
        note: note || null,
        reviewed_by: actorName(req),
        updated_at: new Date(),
      };

      const [row] = await conn('route_feedback')
        .insert(payload)
        .onConflict('call_log_id')
        .merge(payload)
        .returning('*');
      return row;
    };

    let row;
    if (await tableExists('route_decisions')) {
      // The call's decision rows are locked whole (not narrowed to the requested
      // one): the displayed decision must still be the NEWEST one under the lock
      // (resolveDisplayedRouteDecision) or the verdict is rejected with 409 — a
      // reprocess since the page loaded would otherwise have it judge a decision
      // the reviewer never saw. No id (an older client): the newest row, as before.
      const outcome = await withLockedRouteDecisions(db, { callLogId: call.id }, async (trx, decisionRows) => {
        const picked = resolveDisplayedRouteDecision(decisionRows, requestedRouteDecisionId || null, preferredRouteDecisionForFeedback, requestedRouteDecisionRevision);
        if (picked.missing) return { missing: true };
        if (picked.stale) return { stale: true };
        return { row: await writeFeedback(trx, picked.decision) };
      });
      if (outcome.missing) return res.status(400).json({ error: 'routeDecisionId does not belong to this call' });
      if (outcome.stale) {
        return res.status(409).json({ error: 'This decision changed since it loaded — review the refreshed decision before answering.', code: STALE_ROUTE_DECISION });
      }
      row = outcome.row;
    } else {
      row = await writeFeedback(db, null);
    }

    res.json({ feedback: mapRouteFeedback(row) });
  } catch (err) { next(err); }
});

// =========================================================================
// STATS — AI assistant overview
// =========================================================================

// GET /api/ai/admin/stats
router.get('/admin/stats', adminAuthenticate, requireTechOrAdmin, async (req, res, next) => {
  try {
    const days = parseInt(req.query.days || 30);
    const since = new Date(Date.now() - days * 86400000);

    const conversations = await db('agent_sessions').where('created_at', '>', since);
    const escalations = await db('ai_escalations').where('created_at', '>', since);
    const messages = await db('agent_messages').where('created_at', '>', since);

    res.json({
      conversations: {
        total: conversations.length,
        active: conversations.filter(c => c.status === 'active').length,
        escalated: conversations.filter(c => c.escalated).length,
        resolved: conversations.filter(c => c.status === 'resolved').length,
        timedOut: conversations.filter(c => c.status === 'timeout').length,
        avgMessages: conversations.length > 0 ? Math.round(conversations.reduce((s, c) => s + c.message_count, 0) / conversations.length) : 0,
      },
      escalations: {
        total: escalations.length,
        pending: escalations.filter(e => e.status === 'pending').length,
        urgent: escalations.filter(e => e.priority === 'urgent').length,
        resolved: escalations.filter(e => e.status === 'resolved').length,
        byReason: escalations.reduce((acc, e) => { acc[e.reason] = (acc[e.reason] || 0) + 1; return acc; }, {}),
      },
      messages: {
        total: messages.length,
        fromUsers: messages.filter(m => m.role === 'user').length,
        fromAI: messages.filter(m => m.role === 'assistant').length,
        toolCalls: messages.filter(m => m.role === 'tool_use').length,
      },
      period: `${days}d`,
    });
  } catch (err) { next(err); }
});

module.exports = router;
