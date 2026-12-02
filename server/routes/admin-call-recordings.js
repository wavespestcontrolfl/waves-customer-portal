const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { techMoveRefusal } = require('../services/scheduling/tech-move-permission');
const logger = require('../services/logger');
const {
  adminAuthenticate,
  requireTechOrAdmin,
  requireAdmin,
} = require('../middleware/admin-auth');
const CallRecordingProcessor = require('../services/call-recording-processor');
const { findKnownCallerCustomer } = require('../utils/known-caller-phone');
const { redactTechnicianCallWords } = require('../middleware/staff-call-recording-privacy');
const { canonicalTwilioRecordingUrl } = require('../utils/twilio-recording-url');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A technician login unconditionally sees and changes promises and reschedule
// proposals only for customers on its own route, by the same rule the
// Communications routes use (technician-visit-scope). Admin logins stay unscoped.
function techPrivacyOn(req) {
  return req.techRole === 'technician';
}
// Subquery of the technician's own customer ids, or null when unscoped.
function ownCustomerScope(req) {
  return techPrivacyOn(req) ? require('../services/technician-visit-scope').technicianCustomerIdsSubquery(req, db) : null;
}
// A technician reads a promise in plain words, with no transcript quote, no
// phone number and no call SID (owner 2026-11-04, D1 A). By role, no gate.
// Fails closed: anything that is not an admin login gets the redacted body.
function forStaffRole(req, body) {
  return req.techRole === 'admin' ? body : redactTechnicianCallWords(body);
}
async function ownsCustomer(req, customerId) {
  if (!techPrivacyOn(req)) return true;
  return Boolean(customerId) && require('../services/technician-visit-scope').technicianServicesCustomer(req, customerId);
}
async function ownsCall(req, callLogId) {
  if (!techPrivacyOn(req)) return true;
  const call = callLogId ? await db('call_log').where({ id: callLogId }).first('customer_id') : null;
  return ownsCustomer(req, call?.customer_id);
}
async function ownsProposal(req, proposalId) {
  if (!techPrivacyOn(req)) return true;
  const card = await db('triage_items').where({ id: proposalId }).first('call_log_id');
  return ownsCall(req, card?.call_log_id);
}

function maskSid(sid) {
  if (!sid) return 'none';
  const value = String(sid);
  return value.length <= 8 ? `${value.slice(0, 2)}…` : `${value.slice(0, 2)}…${value.slice(-6)}`;
}

// GATE_CALL_COMMITMENTS off means NOTHING is written to call_commitments —
// including by a person. Fail closed on the mutations; reads stay open so
// rows recorded while the gate was on remain visible.
function requireCommitmentsEnabled(req, res, next) {
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('callCommitments')) {
    return res.status(409).json({
      error: 'Call commitments are off (GATE_CALL_COMMITMENTS); nothing is written while the gate is off.',
      code: 'COMMITMENTS_DISABLED',
    });
  }
  return next();
}

function rejectQueryString(req, res, next) {
  if (req.originalUrl.includes('?')) {
    return res.status(400).json({
      error: 'Query strings are not supported for recording audio',
    });
  }
  return next();
}


// Fetch recording audio with the normal Bearer-authenticated middleware. The
// client converts the response to a short-lived Blob URL, so credentials never
// appear in request URLs, browser history, proxy logs, or Referer headers.
router.get(
  '/audio/:id',
  rejectQueryString,
  adminAuthenticate,
  // Admin-only: a recording is the whole customer conversation. A technician
  // login never streams call audio (security audit 2026-10-01).
  requireAdmin,
  async (req, res) => {
    try {
      const config = require('../config');
      const param = req.params.id;
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(param);
      const recording = await db('call_log')
        .where(isUuid ? { id: param } : { recording_sid: param })
        .first();

      if (!recording?.recording_url) return res.status(404).json({ error: 'Recording not found' });

      const url = canonicalTwilioRecordingUrl(recording.recording_url);
      if (!url) return res.status(502).json({ error: 'Unable to load recording' });

      const authHeader = 'Basic ' + Buffer.from(`${config.twilio.accountSid}:${config.twilio.authToken}`).toString('base64');
      const audioRes = await fetch(url, {
        headers: { Authorization: authHeader },
        redirect: 'manual',
      });
      if (!audioRes.ok) return res.status(502).json({ error: 'Unable to load recording' });

      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'private, no-store');
      const buffer = await audioRes.arrayBuffer();
      return res.send(Buffer.from(buffer));
    } catch (err) {
      logger.error('[call-recordings] Audio proxy failed', { error: err.message });
      return res.status(500).json({ error: 'Unable to load recording' });
    }
  },
);

// Role map for this router (owner 2026-10-02: a technician login gets no
// customer calls, and only an admin blocks or unblocks numbers):
//   - ADMIN-ONLY: the recordings list, the per-call row (transcript), the
//     audio proxy above, per-call intelligence, processing/synopsis (paid),
//     the disposition tag (spam deletes the call and blocks the caller) and
//     unblocking a number.
//   - Staff-wide: commitments and reschedule proposals (the Promises tab and
//     the technician follow-through cards), and READING the block list.
router.use(adminAuthenticate, requireTechOrAdmin);

// GET /stats — processing dashboard stats
router.get('/stats', requireAdmin, async (req, res, next) => {
  try {
    const stats = await CallRecordingProcessor.getStats();
    res.json(stats);
  } catch (err) { next(err); }
});

// GET /recordings — list recordings with processing status
router.get('/recordings', requireAdmin, async (req, res, next) => {
  try {
    const { status } = req.query;
    const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const { whereNotSandboxCall } = require('../services/voice-agent/relay-protocol');
    const baseFilter = (q) => {
      let filtered = whereNotSandboxCall(q, 'call_log.source')
        .whereNotNull('call_log.recording_url')
        .where('call_log.recording_url', '!=', '');
      if (status) filtered = filtered.where('call_log.processing_status', status);
      return filtered;
    };
    const offset = (pageNum - 1) * limitNum;
    const recordings = await baseFilter(db('call_log'))
      .leftJoin('customers', 'call_log.customer_id', 'customers.id')
      .select(
        'call_log.*',
        'customers.first_name', 'customers.last_name',
        'customers.email as customer_email', 'customers.phone as customer_phone',
      )
      .orderBy('call_log.created_at', 'desc')
      .limit(limitNum)
      .offset(offset);

    const [{ count: total }] = await baseFilter(db('call_log')).count('* as count');

    res.json({ recordings, total: parseInt(total, 10) || 0, page: pageNum, limit: limitNum });
  } catch (err) { next(err); }
});

// GET /live — calls being transcribed right now (live-call-transcription.js): created in the last
// 2 hours, live_at stamped, stopped_at not, and no final call status yet (a stopped event lost in a
// restart must not leave an ended call on screen). Newest first, at most 5, each with its last 15
// final utterances in spoken order. Read-only and admin-only; with GATE_LIVE_CALL_TRANSCRIPTION off
// it answers { enabled: false, calls: [] } without a query, and the panel then asks once a minute.
const LIVE_CALL_WINDOW_MS = 2 * 60 * 60 * 1000;
const LIVE_CALL_MAX = 5;
const LIVE_CALL_LINES = 15;
const { TERMINAL_CALL_STATUSES } = require('../utils/call-timeline');
function liveAnsweredBy(meta) {
  const { transferTakenByOwner, ownerAnswered } = require('../services/live-call-upset-alert');
  const csrName = String(meta.forward_acceptance?.csr_name || '').trim() || null;
  if (!transferTakenByOwner(meta)) return csrName;
  return csrName && ownerAnswered(meta.forward_acceptance) ? csrName : 'Owner';
}

router.get('/live', requireAdmin, async (req, res, next) => {
  try {
    if (!require('../config/feature-gates').isEnabled('liveCallTranscription')) {
      return res.json(forStaffRole(req, { enabled: false, calls: [] }));
    }
    // GATE_CALL_LIVE_ASSIST (dark): each call also carries assist { intent, price, times, at } and the refresh for it
    // starts here WITHOUT being awaited, so the model runs only while someone watches this panel.
    const assistOn = require('../config/feature-gates').isEnabled('callLiveAssist');
    const liveAssist = assistOn ? require('../services/live-call-assist') : null;
    // GATE_CALL_HOLD (dark): each call also carries hold { can_hold, on_hold, since } for the Hold button, read from
    // the row's own conference_path (null off the conference ring and before a press 1). No query, no Twilio request.
    const callHold = require('../services/call-hold');
    const holdOn = callHold.isEnabled();
    const { buildLiveCallCopilot } = require('../services/live-call-copilot');
    const since = new Date(Date.now() - LIVE_CALL_WINDOW_MS);
    const ended = [...TERMINAL_CALL_STATUSES];
    const { QUARANTINE_WHERE_SQL } = require('../services/live-call-transcription');
    const rows = await db('call_log')
      .where('created_at', '>=', since)
      .whereRaw("(metadata -> 'live_transcription' ->> 'live_at') IS NOT NULL")
      .whereRaw("(metadata -> 'live_transcription' ->> 'stopped_at') IS NULL")
      .whereRaw(`NOT ${QUARANTINE_WHERE_SQL}`)
      .whereRaw(`(status IS NULL OR status NOT IN (${ended.map(() => '?').join(', ')}))`, ended)
      .orderBy('created_at', 'desc')
      .limit(LIVE_CALL_MAX)
      .select('id', 'twilio_call_sid', 'customer_id', 'from_phone', 'metadata');
    const calls = await Promise.all(rows.map(async (row) => {
      let meta = row.metadata || {};
      if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = {}; } }
      const customer = await findLiveCustomerForCall(row);
      const utterances = await db('call_live_utterances')
        .where('call_sid', row.twilio_call_sid)
        .orderBy([{ column: 'spoken_at', order: 'desc' }, { column: 'id', order: 'desc' }])
        .limit(LIVE_CALL_LINES)
        .select('speaker', 'text', 'spoken_at');
      // Fire and forget: the response does not wait. The service catches its own errors; this is the boundary for the
      // unexpected. The log carries a code or name only (no call SID, no caller text, no message).
      if (liveAssist) {
        void liveAssist.refreshAssistIfDue(row, { customerId: customer?.id || null })
          .catch((err) => logger.warn(`[call-recordings] live assist refresh rejected: ${err?.code || err?.name || 'error'}`));
      }
      const assist = liveAssist ? liveAssist.assistForPanel(meta) : null;
      const lines = utterances.reverse().map((u) => ({ speaker: u.speaker, text: u.text || '', at: u.spoken_at }));
      const customerView = customer
        ? { id: customer.id, name: `${customer.first_name || ''} ${customer.last_name || ''}`.trim() }
        : null;
      const copilot = await buildLiveCallCopilot({
        call: row,
        customer: customerView,
        meta,
        lines,
        assist,
      }).catch((err) => {
        logger.warn(`[call-recordings] live copilot failed: ${err?.code || err?.name || 'error'}`);
        return null;
      });
      return {
        id: row.id,
        started_at: meta.live_transcription?.live_at || null,
        caller_phone: row.from_phone || null,
        customer: customerView,
        answered_by: liveAnsweredBy(meta),
        assist,
        ...(copilot ? { copilot } : {}),
        hold: holdOn ? callHold.holdForPanel(meta.conference_path) : null,
        lines,
      };
    }));
    res.json(forStaffRole(req, { enabled: true, calls }));
  } catch (err) { next(err); }
});

// POST /live/:id/hold — the Live call panel's Hold button (GATE_CALL_HOLD; call-hold.js requestHold). The staff who
// answered the call are moved out of the room to the hold menu, as a star press does: the caller hears the hold script,
// the recording pauses, and the staff press 1 on the phone to go back. Admin only, like the panel. 200 { result:
// 'requested' | 'on_hold' }; 409 { result: 'unavailable' } (gate off, not a conference-ring call, not answered, or the
// call is over); 502 { result: 'failed' } (Twilio refused the move: nothing changed).
const HOLD_STATUS = { requested: 200, on_hold: 200, unavailable: 409, failed: 502 };
router.post('/live/:id/hold', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Call id must be a UUID' });
    const callHold = require('../services/call-hold');
    if (!callHold.isEnabled()) return res.status(409).json({ result: 'unavailable' });
    const row = await db('call_log').where({ id: req.params.id }).first('twilio_call_sid');
    if (!row?.twilio_call_sid) return res.status(404).json({ error: 'Call not found' });
    const result = await callHold.requestHold(row.twilio_call_sid, { by: 'button' });
    return res.status(HOLD_STATUS[result] || 502).json({ result });
  } catch (err) { next(err); }
});

// POST /live/:id/book — inline 1-click exact slot or flex-range route booking (Moonshot 2,
// GATE_CALL_LIVE_COPILOT_ACTIONS). Admin-only, strict 'true' gate, delegates to createScheduleBooking.
router.post('/live/:id/book', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Call id must be a UUID' });
    const { bookLiveCallSlot } = require('../services/live-call-copilot-actions');
    const result = await bookLiveCallSlot({
      callId: req.params.id,
      body: req.body || {},
      actor: {
        technicianId: req.technicianId || null,
        technicianName: req.technician?.name || 'Office',
      },
    });
    return res.status(result.status).json(result.json);
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// GET /live/:id/estimate/:estimateId/send-preview — preview open draft quote before live send (Moonshot 2).
router.get('/live/:id/estimate/:estimateId/send-preview', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id) || !UUID_RE.test(req.params.estimateId)) {
      return res.status(400).json({ error: 'Call id and estimate id must be UUIDs' });
    }
    const { previewLiveCallEstimate } = require('../services/live-call-copilot-actions');
    const result = await previewLiveCallEstimate({
      callId: req.params.id,
      estimateId: req.params.estimateId,
    });
    return res.status(result.status).json(result.json);
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// POST /live/:id/estimate/:estimateId/send — deliver verified customer draft quote from live call panel (Moonshot 2).
router.post('/live/:id/estimate/:estimateId/send', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id) || !UUID_RE.test(req.params.estimateId)) {
      return res.status(400).json({ error: 'Call id and estimate id must be UUIDs' });
    }
    const { sendLiveCallEstimate } = require('../services/live-call-copilot-actions');
    const result = await sendLiveCallEstimate({
      callId: req.params.id,
      estimateId: req.params.estimateId,
      body: req.body || {},
    });
    return res.status(result.status).json(result.json);
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// POST /process/:callSid — process a single recording.
// force=true (via query or body) bypasses the "already processed" dedup
// guard so the admin Reprocess button can re-extract on an existing row.
router.post('/process/:callSid', requireAdmin, async (req, res, next) => {
  try {
    const force = req.query.force === 'true' || req.body?.force === true;
    // `operator` = a human pressed Process, which selects the short quiet
    // window for a stalled claim. Distinct from `force`, which means "re-run
    // a call that already finished" and carries its own extraction policy —
    // conflating them made manual first runs behave like reprocesses.
    const operator = req.query.operator === 'true' || req.body?.operator === true || force;
    const result = await CallRecordingProcessor.processRecording(req.params.callSid, { force, operator });
    // A blocked claim is not a completed run — surface it as a conflict so
    // no client can render it as success (the owner's manual Process tap
    // during the 2026-08-31 wedge got a 200 and a success toast while the
    // call sat unprocessed). Other skip reasons (e.g. a rejected
    // transcription) completed real work and stay 200.
    if (result?.skipped && result?.reason === 'already_processing') {
      // The retry window differs by caller and only the SERVER knows it: a
      // forced run (the reprocess buttons) takes over a claim 3 quiet minutes
      // after it stops beating, an unforced one waits the conservative 10.
      // Telling every operator "ten minutes" cost about seven of them on a
      // hot call in the exact recovery flow this route exists for (codex P2).
      // The processor inspected the claim we are blocked behind and knows
      // which window applies — a claim with no beat of its own (a legacy row,
      // or a pod mid-rolling-deploy) keeps the conservative one whatever the
      // caller asked for.
      const quietMinutes = Number(result.retryAfterMinutes) || 10;
      return res.status(409).json({
        ...result,
        error: `Another pass is still working this call. If it has stalled, try again about ${quietMinutes} minutes after it goes quiet.`,
      });
    }
    res.json(result);
  } catch (err) { next(err); }
});

// POST /process-all — process all pending recordings
router.post('/process-all', requireAdmin, async (req, res, next) => {
  try {
    const result = await CallRecordingProcessor.processAllPending();
    res.json(result);
  } catch (err) { next(err); }
});

// POST /synopsis/:callSid — generate or regenerate lead synopsis
router.post('/synopsis/:callSid', requireAdmin, async (req, res, next) => {
  try {
    const result = await CallRecordingProcessor.generateSynopsis(req.params.callSid);
    res.json(result);
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════════════
// CALL INTELLIGENCE — the review-ready view, commitments, corrections
// ═══════════════════════════════════════════════════════════════════

// GET /calls/:id/intelligence — one normalized object: outcome, intent,
// appointment, prices, objections, evidence-linked commitments with their
// fulfillment, later outcomes, honest processing state, and which values a
// person overrode. Read-only apart from the fulfillment refresh (open AI
// rows are marked fulfilled when a later record proves it).
router.get('/calls/:id/intelligence', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Call id must be a UUID' });
    const { loadCallIntelligence } = require('../services/call-intelligence');
    const intelligence = await loadCallIntelligence(db, req.params.id);
    if (!intelligence) return res.status(404).json({ error: 'Call not found' });
    // Admin-only route (requireAdmin above): the payload carries the call's
    // evidence and its billing outcomes, neither of which a technician sees.
    const { isEnabled } = require('../config/feature-gates');
    // The panel hides its write controls when the gate is off, instead of
    // offering buttons that can only 409.
    // The panel renders the admin-only corrections (customer relink,
    // recording adoption) only for admins; staff see them read-only.
    res.json({ intelligence, features: { commitments: isEnabled('callCommitments'), admin: req.techRole === 'admin' } });
  } catch (err) { next(err); }
});

// GET /commitments/open — the Owed queue: open promises across calls,
// overdue first, then soonest due. Filters: party (waves|customer),
// customer_id, lead_id, hints=0 to hide rows that only carry an
// association hint. Fulfillment is refreshed for the calls on the page so a
// promise a later record already kept does not linger.
// A page can span more than REFRESH_CALLS_PER_READ calls and the listing
// order is stable, so a fixed first-N slice would verify the same calls on
// every reload and never reach the rest — a customer-side promise on call
// 26 that was already kept would stay open for good, since the watchdog
// refreshes Waves promises only (Codex #3725 r16 P2). The window rotates
// across reads instead: each read verifies the next N distinct calls.
const REFRESH_CALLS_PER_READ = 25;
let refreshWindowStart = 0;
function rotatingRefreshWindow(ids) {
  if (ids.length <= REFRESH_CALLS_PER_READ) return ids;
  const start = refreshWindowStart % ids.length;
  refreshWindowStart = (start + REFRESH_CALLS_PER_READ) % ids.length;
  return [...ids.slice(start), ...ids.slice(0, start)].slice(0, REFRESH_CALLS_PER_READ);
}

// Customer-profile SMS follow-up uses its own source-scoped read. The Owed
// queue's call joins and implicit deadlines remain unchanged.
router.get('/commitments/sms', async (req, res, next) => {
  try {
    const { customer_id: customerId, limit, offset } = req.query;
    if (!UUID_RE.test(String(customerId || ''))) return res.status(400).json({ error: 'customer_id must be a UUID' });
    if (offset !== undefined && !/^\d{1,9}$/.test(String(offset))) return res.status(400).json({ error: 'offset must be a non-negative integer' });
    if (!(await ownsCustomer(req, customerId))) return res.status(404).json({ error: 'Customer not found' });
    const { listSmsCommitments, smsCommitmentsEnabled } = require('../services/sms-operational-actions');
    const { gateEnvValue } = require('../config/feature-gates');
    const pageLimit = Math.max(1, Math.min(200, Number(limit) || 20));
    const pageOffset = Number(offset) || 0;
    const rows = await listSmsCommitments(db, { customerId, limit: pageLimit + 1, offset: pageOffset });
    const hasMore = rows.length > pageLimit;
    // Either channel being live is enough to offer the buttons; a row whose
    // OWN channel is off still fails closed with a clear reason from
    // applySmsCommitmentUpdate's per-row gate check (coordinator correction
    // #4, 2026-09-29 — email asks/staff promises share this list+close path).
    res.json(forStaffRole(req, { commitments: rows.slice(0, pageLimit), enabled: smsCommitmentsEnabled() || gateEnvValue('GATE_EMAIL_OPERATIONAL_ACTIONS'),
      has_more: hasMore, next_offset: hasMore ? pageOffset + pageLimit : null }));
  } catch (err) { next(err); }
});

router.get('/proposals', async (req, res, next) => {
  try {
    const offset = Number(req.query.offset || 0);
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000) return res.status(400).json({ error: 'Invalid offset' });
    const proposals = require('../services/call-reschedule-proposals');
    const rows = await proposals.listProposals(db, {
      limit: 101,
      offset,
      customerScope: ownCustomerScope(req),
      ...(techPrivacyOn(req) ? { technicianId: req.technicianId } : {}),
      ...(req.techRole !== 'admin' ? { includeCancelProposals: false } : {}),
    });
    res.json(forStaffRole(req, { proposals: rows.slice(0, 100), has_more: rows.length > 100, next_offset: offset + 100 }));
  } catch (err) { next(err); }
});

router.post('/proposals/:id/preview', async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id) || (req.body?.visit_id && !UUID_RE.test(req.body.visit_id))) return res.status(400).json({ error: 'Invalid proposal or visit id' });
    if (!(await ownsProposal(req, req.params.id))) return res.status(404).json({ error: 'Proposal not found' });
    // Applying a proposal moves the visit, so a
    // technician whose Team tab switch is off sees why before applying.
    const refusal = await techMoveRefusal(req);
    if (refusal) return res.status(refusal.status).json(refusal.payload);
    const p = await require('../services/call-reschedule-proposals').previewProposal(db, req.params.id, {
      visitId: req.body?.visit_id,
      actor: { techRole: req.techRole, technicianId: req.technicianId },
      ...(techPrivacyOn(req) ? { technicianId: req.technicianId } : {}),
    });
    // Render the identity covered by this hash, not a potentially older list row.
    const { id, status, scheduled_date, current_window, service_name, property } = p.selected;
    res.json(forStaffRole(req, { preview_hash: p.preview_hash, visit_id: p.selected.id, series: p.series, overlap: p.overlap,
      selected: { id, status, scheduled_date, current_window, service_name, property, display_address: p.displayAddress },
      customer: { id: p.customer.id, first_name: p.customer.first_name, last_name: p.customer.last_name },
      quote: p.card.payload.reschedule_proposal.quote,
      from: p.plan.from || null, new_date: p.plan.newDate, new_window: p.plan.newWindow }));
  } catch (err) {
    if (err.status || err.statusCode) return res.status(err.status || err.statusCode).json({ error: err.message });
    next(err);
  }
});

router.post('/proposals/:id/apply', async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id) || !UUID_RE.test(String(req.body?.visit_id || ''))
      || !/^[a-f0-9]{64}$/.test(String(req.body?.preview_hash || ''))) return res.status(400).json({ error: 'Preview the selected visit before applying' });
    if (!(await ownsProposal(req, req.params.id))) return res.status(404).json({ error: 'Proposal not found' });
    // The apply is the enforcer.
    const refusal = await techMoveRefusal(req);
    if (refusal) return res.status(refusal.status).json(refusal.payload);
    const result = await require('../services/call-reschedule-proposals').applyProposal(db, req.params.id, {
      actorId: req.technicianId,
      actor: { techRole: req.techRole, technicianId: req.technicianId },
      visitId: req.body.visit_id,
      previewHash: req.body.preview_hash,
      ...(techPrivacyOn(req) ? { technicianId: req.technicianId } : {}),
    });
    res.json(result);
  } catch (err) {
    if (err.status || err.statusCode) return res.status(err.status || err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
});

router.post('/proposals/:id/preview-cancel', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id) || !UUID_RE.test(String(req.body?.visit_id || ''))) {
      return res.status(400).json({ error: 'Select the visit to cancel before reviewing' });
    }
    if (!(await ownsProposal(req, req.params.id))) return res.status(404).json({ error: 'Proposal not found' });
    const preview = await require('../services/call-reschedule-proposals').previewCancelProposal(db, req.params.id, {
      actorId: req.technicianId,
      visitId: req.body.visit_id,
      expectedAt: req.body?.expected_at,
    });
    res.json(forStaffRole(req, preview));
  } catch (err) {
    if (err.status || err.statusCode) return res.status(err.status || err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
});

router.post('/proposals/:id/confirm-cancel', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id) || !UUID_RE.test(String(req.body?.visit_id || ''))
      || !/^[a-f0-9]{64}$/.test(String(req.body?.preview_hash || ''))) {
      return res.status(400).json({ error: 'Preview the selected visit before confirming cancellation' });
    }
    if (!(await ownsProposal(req, req.params.id))) return res.status(404).json({ error: 'Proposal not found' });
    const result = await require('../services/call-reschedule-proposals').applyCancelProposal(db, req.params.id, {
      actorId: req.technicianId,
      visitId: req.body.visit_id,
      expectedAt: req.body?.expected_at,
      previewHash: req.body.preview_hash,
    });
    res.json(result);
  } catch (err) {
    if (err.status || err.statusCode) return res.status(err.status || err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
});

router.post('/proposals/:id/dismiss', async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid proposal id' });
    if (!(await ownsProposal(req, req.params.id))) return res.status(404).json({ error: 'Proposal not found' });
    res.json(await require('../services/call-reschedule-proposals').dismissProposal(db, req.params.id, {
      actorId: req.technicianId,
      expectedAt: req.body?.expected_at,
      ...(req.techRole !== 'admin' ? { actorRole: req.techRole } : {}),
    }));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// Admin-only read-only weekly sales & compliance coaching digest (zero staff emails).
router.get('/coaching-digest', requireAdmin, async (req, res, next) => {
  try {
    const days = req.query.days !== undefined ? Number(req.query.days) : 7;
    if (!Number.isInteger(days) || days < 1 || days > 31) {
      return res.status(400).json({ error: 'days must be an integer between 1 and 31' });
    }
    const { buildWeeklyCallCoachingDigest } = require('../services/call-coaching-digest');
    res.json(await buildWeeklyCallCoachingDigest(db, { days }));
  } catch (err) { next(err); }
});

// The one commitments feed for every staff view, callback cards included:
// `kind=callback` narrows it to the callback lane and the rows carry their
// owner projection (callback-cards.decorateCallbackRows).
router.get('/commitments/open', async (req, res, next) => {
  try {
    const { party, kind, customer_id: customerId, lead_id: leadId, limit, offset, hints } = req.query;
    if (party && party !== 'waves' && party !== 'customer') return res.status(400).json({ error: 'party must be waves or customer' });
    if (customerId && !UUID_RE.test(String(customerId))) return res.status(400).json({ error: 'customer_id must be a UUID' });
    if (leadId && !UUID_RE.test(String(leadId))) return res.status(400).json({ error: 'lead_id must be a UUID' });
    if (offset !== undefined && !/^\d{1,9}$/.test(String(offset))) return res.status(400).json({ error: 'offset must be a non-negative integer' });
    const { listOpenCommitments, refreshFulfillment, COMMITMENT_KINDS, OVERDUE_IMPLICIT_DAYS, OVERDUE_IMPLICIT_ESTIMATE_HOURS } = require('../services/call-commitments');
    if (kind && !COMMITMENT_KINDS.includes(String(kind))) return res.status(400).json({ error: 'kind must be a commitment kind' });
    // Pages: the client walks the queue with offset; the read asks for ONE
    // row past the page so the response can say has_more instead of a
    // 200-row page passing as the whole worklist (Codex #3725 r17 P2).
    const pageLimit = Math.max(1, Math.min(200, Number(limit) || 100));
    const pageOffset = Number(offset) || 0;
    const opts = { party: party || null, kind: kind || null, customerId: customerId || null, leadId: leadId || null, limit: pageLimit + 1, offset: pageOffset, includeHints: hints !== '0', prepare: true, customerScope: ownCustomerScope(req) };
    const { isEnabled } = require('../config/feature-gates');
    const enabled = isEnabled('callCommitments');
    let rows = await listOpenCommitments(db, opts);
    // Undated callbacks are prepared by the first read only: a second
    // preparation within the request could staff deadlines that reorder
    // rows ahead of the page already selected, and a later offset would
    // then skip or repeat callbacks.
    const reread = { ...opts, prepare: false };
    // Refresh at most REFRESH_CALLS_PER_READ distinct calls per read — cheap
    // indexed lookups, rotating window across reads (see above) —
    // then re-list whenever ANY fulfillment field moved (a row kept, a
    // "possibly kept" hint found or withdrawn) so the page shows what the
    // refresh just learned instead of the rows read before it. Gate off
    // means nothing is written (fulfillment stamps included, same as
    // loadCallIntelligence); rows already recorded are still listed.
    if (enabled) {
      // hints=0 hides rows that carry an association hint — but a hint the
      // facts no longer support is cleared only by a refresh, so the refresh
      // candidates come from the UNFILTERED page or such a row would stay
      // hidden for good.
      // …and the DISPLAYED rows are always candidates too: with hints hidden
      // the unfiltered page at the same offset is a different logical page,
      // so a call the operator is looking at could otherwise never be
      // refreshed (Codex #3725 r18 P2).
      const candidates = opts.includeHints ? rows : [...rows, ...await listOpenCommitments(db, { ...reread, includeHints: true })];
      const callIds = rotatingRefreshWindow([...new Set(candidates.map((r) => r.call_log_id))]);
      let changed = 0;
      for (const id of callIds) {
        const r = await refreshFulfillment(db, id).catch(() => ({}));
        // reopened: a promise a booking kept lapsed and is owed again (codex #5081 r6 P2).
        changed += ['fulfilled', 'hinted', 'cleared', 'reopened'].reduce((n, k) => n + (r[k] || 0), 0);
      }
      if (changed > 0) rows = await listOpenCommitments(db, reread);
      // The AI check for the promises the fixed rules left open on these calls
      // (model calls on, off with PROMISE_EVIDENCE_CLOSE): behind the response, a few model calls,
      // one run at a time; a close shows on the next read.
      require('../services/call-promise-ai-close').runInBackground({ conn: db, callIds });
    }
    const hasMore = rows.length > pageLimit;
    const cards = require('../services/callback-cards');
    res.json(forStaffRole(req, {
      commitments: await cards.decorateCallbackRows(db, hasMore ? rows.slice(0, pageLimit) : rows),
      has_more: hasMore,
      next_offset: hasMore ? pageOffset + pageLimit : null,
      overdue_implicit_days: OVERDUE_IMPLICIT_DAYS,
      overdue_implicit_estimate_hours: OVERDUE_IMPLICIT_ESTIMATE_HOURS,
      callbacks_enabled: cards.enabled(),
      actor_id: req.technicianId,
      enabled,
    }));
  } catch (err) { next(err); }
});

// GET /commitments/auto-closed — the Waves promises the portal closed on its
// own in the last `days` days (default 7, max 30): kept on the proof it
// stored, dismissed because the customer left, or expired by the nightly
// age-out (promise-age-out.js). The Owed tab lists them
// with a one-click Reopen (the PATCH below). Same staff-wide auth as the
// open feed; reads stay open whatever the switch says. Pages of 100:
// has_more, and the next page is asked for with the before_at / before_id
// the response returns.
router.get('/commitments/auto-closed', async (req, res, next) => {
  try {
    const days = Math.max(1, Math.min(30, Number.parseInt(req.query.days, 10) || 7));
    const { before_at: beforeAt, before_id: beforeId } = req.query;
    let before = null;
    if (beforeAt !== undefined || beforeId !== undefined) {
      if (!UUID_RE.test(String(beforeId || '')) || Number.isNaN(Date.parse(String(beforeAt || '')))) {
        return res.status(400).json({ error: 'before_at must be a timestamp and before_id a UUID' });
      }
      before = { at: new Date(String(beforeAt)).toISOString(), id: String(beforeId) };
    }
    const { listAutoClosedCommitments } = require('../services/call-commitments');
    const page = await listAutoClosedCommitments(db, { days, before, customerScope: ownCustomerScope(req) });
    res.json(forStaffRole(req, { commitments: page.commitments, days, has_more: Boolean(page.next),
      next: page.next ? { before_at: page.next.at, before_id: page.next.id } : null }));
  } catch (err) { next(err); }
});

// POST /calls/:id/commitments — the office records a promise the AI missed.
// Staff-wide (router-level requireTechOrAdmin), like settling a promise.
router.post('/calls/:id/commitments', requireCommitmentsEnabled, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Call id must be a UUID' });
    const call = await db('call_log').where({ id: req.params.id }).first('id');
    if (!call || !(await ownsCall(req, call.id))) return res.status(404).json({ error: 'Call not found' });
    const { addHumanCommitment } = require('../services/call-commitments');
    const row = await addHumanCommitment(db, call.id, {
      party: req.body?.party,
      kind: req.body?.kind,
      description: req.body?.description,
      due_at: req.body?.due_at ?? null,
      channel: req.body?.channel ?? null,
      reviewedBy: req.technicianId || null,
    });
    res.status(201).json(forStaffRole(req, { commitment: row }));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// PATCH /commitments/:id — confirm / dismiss / fulfill / reopen / edit. A
// human verdict is recorded on the row and survives every reprocess.
// Staff-wide: settling a promise is the office's daily work.
router.patch('/commitments/:id', async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Commitment id must be a UUID' });
    const { smsCommitmentsEnabled, applySmsCommitmentUpdate } = require('../services/sms-operational-actions');
    const { isEnabled, gateEnvValue } = require('../config/feature-gates');
    // Email asks/staff promises (comms-promises plan PR 1) share this SMS
    // gate check: a pure-email deployment (SMS commitments and callCommitments
    // both off) must still be able to close its own email-sourced rows
    // (coordinator correction #4, 2026-09-29).
    if (!isEnabled('callCommitments') && !smsCommitmentsEnabled() && !gateEnvValue('GATE_EMAIL_OPERATIONAL_ACTIONS')) {
      return res.status(409).json({ error: 'Commitments are disabled', code: 'COMMITMENTS_DISABLED' });
    }
    const existing = await db('call_commitments').where({ id: req.params.id }).first('call_log_id', 'sms_log_id', 'email_id', 'kind', 'party');
    if (!existing) return res.status(404).json({ error: 'Commitment not found' });
    // GATE_TECH_LOGIN_PRIVACY: a promise outside the technician's own customers answers 404 and writes nothing.
    // An SMS or email promise names its customer in the request (the update re-checks that the profile owns it).
    if (techPrivacyOn(req) && !(existing.sms_log_id || existing.email_id
      ? await ownsCustomer(req, UUID_RE.test(String(req.body?.customer_id || '')) ? req.body.customer_id : null)
      : await ownsCall(req, existing.call_log_id))) {
      return res.status(404).json({ error: 'Commitment not found' });
    }
    if (existing.sms_log_id || existing.email_id) {
      if (!UUID_RE.test(String(req.body?.customer_id || ''))) return res.status(400).json({ error: 'customer_id must be a UUID' });
      const row = await applySmsCommitmentUpdate(db, req.params.id, {
        customerId: req.body.customer_id, action: req.body.action, note: req.body.note, reviewedBy: req.technicianId || null,
      });
      return res.json(forStaffRole(req, { commitment: row }));
    }
    if (!isEnabled('callCommitments')) return res.status(409).json({ error: 'Call commitments are disabled', code: 'COMMITMENTS_DISABLED' });
    const callbacks = require('../services/callback-cards');
    if (callbacks.enabled() && existing.kind === 'callback' && existing.party === 'waves') {
      const commitment = await callbacks.actOnCallback(db, req.params.id, {
        action: req.body?.action, actorId: req.technicianId, expectedAt: req.body?.expected_at,
        description: req.body?.description, due_at: req.body?.due_at, note: req.body?.note, snooze: req.body?.snooze,
      });
      return res.json(forStaffRole(req, { commitment }));
    }
    const { applyHumanUpdate } = require('../services/call-commitments');
    const row = await applyHumanUpdate(db, req.params.id, {
      action: req.body?.action,
      description: req.body?.description,
      due_at: req.body?.due_at,
      note: req.body?.note,
      reviewedBy: req.technicianId || null,
      // A Reopen acts on the version the office was shown (the Owed tab's
      // closed-automatically list): a newer verdict answers 409.
      ...(req.body?.action === 'reopen' && req.body?.expected_at ? { expectedAt: req.body.expected_at } : {}),
    });
    res.json(forStaffRole(req, { commitment: row }));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// PUT /calls/:id/customer — repoint (or unlink) the call's customer. The
// override is stamped in metadata so a reprocess keeps the human's link
// instead of re-resolving it from the transcript, and the unified voice
// message is re-homed so Customer 360 shows the call under the right person.
router.put('/calls/:id/customer', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Call id must be a UUID' });
    // An unlink is an explicit JSON null, never a missing field: a body
    // that merely parses as {} must not stamp a permanent override and
    // drop the call's timeline entry.
    if (!req.body || !Object.prototype.hasOwnProperty.call(req.body, 'customer_id')) return res.status(400).json({ error: 'customer_id is required (a UUID to link, or null to unlink)' });
    const customerId = req.body.customer_id ?? null;
    if (customerId !== null && !UUID_RE.test(String(customerId))) return res.status(400).json({ error: 'customer_id must be a UUID or null' });
    const call = await db('call_log').where({ id: req.params.id }).first('id', 'customer_id', 'twilio_call_sid', 'direction', 'from_phone', 'to_phone', 'call_summary');
    if (!call) return res.status(404).json({ error: 'Call not found' });
    const override = {
      customer_id: customerId,
      previous_customer_id: call.customer_id || null,
      by: req.technicianId || null,
      at: new Date().toISOString(),
    };
    // Not while a pass holds the claim: the running pass keeps its own
    // resolved customer for the leads, contacts and texts it is about to
    // write, so a mid-pass relink would leave those on the old customer.
    // The office retries once the pass finishes (a few minutes at most).
    // The link and the call's own timeline entry (customer_interactions,
    // keyed on metadata.call_log_id and unique per call) change in ONE
    // transaction: the row is derived from the call, a reprocess cannot
    // re-mint it under the new customer while it sits under the old one,
    // and a relink that commits without it would report success on a
    // half-applied correction. Any failure rolls both back and surfaces.
    const { relinkCallCustomerTx, afterCallRelink } = require('../services/call-customer-relink');
    const moved = await db.transaction((trx) => relinkCallCustomerTx(trx, call, customerId, override));
    if (moved?.notFound) return res.status(404).json({ error: 'Customer not found' });
    if (!moved) {
      return res.status(409).json({ error: 'A pass is still working this call. Change the customer once it finishes.', reason: 'already_processing' });
    }
    const timelineMoved = moved.timelineRows;
    const { warnings, promisesReopened } = await afterCallRelink(call, customerId);
    logger.info(`[call-recordings] call ${call.id} customer link set by operator (${customerId ? 'linked' : 'unlinked'}; timeline rows moved: ${timelineMoved})`);
    res.json({ success: true, customer_id: customerId, override, timeline_rows_moved: timelineMoved, timeline_rows_created: moved.timelineCreated, leads_unlinked: moved.leadsUnlinked, leads_reconciled: moved.leadsReconciled, promises_reopened: promisesReopened, warnings });
  } catch (err) { next(err); }
});

// POST /calls/:id/adopt-recording — swap in a recording that arrived after
// the call had finished processing (parked by the recording-status webhook)
// and reprocess. The recording being replaced is kept in the parked list.
router.post('/calls/:id/adopt-recording', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Call id must be a UUID' });
    const wanted = String(req.body?.recording_sid || '');
    if (!/^RE[0-9a-f]{32}$/i.test(wanted)) return res.status(400).json({ error: 'recording_sid must be a Twilio RecordingSid' });
    const call = await db('call_log').where({ id: req.params.id }).first('id', 'twilio_call_sid', 'recording_sid', 'recording_url', 'recording_duration_seconds', 'metadata', 'processing_status', 'transcription_metadata');
    if (!call) return res.status(404).json({ error: 'Call not found' });
    // A PAN-quarantined call never gets audio re-attached — the webhook
    // deletes a recording that arrives for one instead of storing it, and
    // adoption must keep that invariant: a call quarantined AFTER the
    // recording was parked would otherwise have card audio restored.
    const panQuarantined = (() => {
      try {
        const raw = call.transcription_metadata;
        const meta = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
        return String(meta?.pan_detected) === 'true';
      } catch { return false; }
    })();
    if (call.processing_status === 'processing') {
      return res.status(409).json({ error: 'A pass is still working this call. Try again after it finishes.', reason: 'already_processing' });
    }
    let meta = {};
    try { meta = typeof call.metadata === 'string' ? JSON.parse(call.metadata) : (call.metadata || {}); } catch { meta = {}; }
    const parked = Array.isArray(meta.additional_recordings) ? meta.additional_recordings : [];
    const chosen = parked.find((r) => r && r.recording_sid === wanted);
    if (!chosen) return res.status(404).json({ error: 'That recording is not parked on this call' });
    // A quarantined call keeps no audio: the call's CURRENT recording (the
    // one the card may have been heard on) is the helper's primary, and
    // the helper sweeps every parked recording — the chosen one included.
    // Each delete tombstones its entry (URL gone now; delete_pending while
    // a failed Twilio delete is owed to the recovery sweep), so a swallowed
    // failure can never leave card audio reachable.
    const quarantineParked = async () => {
      // The row AS IT IS NOW, never this request's snapshot: another
      // operator or a callback can have swapped the current recording
      // between the read above and a failed swap, and the helper deletes
      // the primary it is handed — the snapshot's stale SID would leave the
      // newly current audio at Twilio with nothing owed.
      const fresh = await db('call_log').where({ id: call.id }).first().catch(() => null);
      const row = fresh || call;
      const q = await CallRecordingProcessor.quarantineCardRecording(
        row,
        { source: 'adopt_recording_post_quarantine' },
      ).catch((e) => {
        logger.error(`[call-recordings] quarantine delete failed for call ${call.id}: ${e.message}`);
        return null;
      });
      if (!q) return { deleted: 0, delete_pending: parked.length + (row.recording_sid ? 1 : 0) };
      const current = row.recording_sid ? (q.twilioDeleted ? { deleted: 1, delete_pending: 0 } : { deleted: 0, delete_pending: 1 }) : { deleted: 0, delete_pending: 0 };
      return { deleted: current.deleted + (q.parked?.deleted ?? 0), delete_pending: current.delete_pending + (q.parked?.pending ?? 0) };
    };
    const quarantinedResponse = (res, outcome, prefix) => res.status(409).json({
      error: outcome.delete_pending
        ? `${prefix} Its parked audio is no longer reachable here; a Twilio delete that did not complete is retried by the recovery sweep.`
        : `${prefix} Its parked audio has been deleted.`,
      reason: 'pan_quarantined',
      ...outcome,
    });
    if (panQuarantined) {
      return quarantinedResponse(res, await quarantineParked(), 'This call is PAN-quarantined; recordings are never re-attached.');
    }
    // The recording being replaced stays in the parked list as evidence —
    // a legacy URL-only row (no SID) included (Codex r4 P1): the callback
    // path treats a non-empty URL as an existing recording, and so does this.
    const replaced = (call.recording_sid || call.recording_url) ? [{
      recording_sid: call.recording_sid || null,
      recording_url: call.recording_url,
      recording_duration_seconds: call.recording_duration_seconds ?? null,
      received_at: null,
      parked_because: 'replaced_by_operator',
    }] : [];
    // The swap and the retirement of the replaced recording's review cards
    // are ONE transaction (Codex #3736 r10 P1): recording A's open address /
    // scheduling / email / routing cards describe audio this call no longer
    // has, and most reprocess inserts are ON CONFLICT DO NOTHING — a repeated
    // reason would keep A's payload and a reason absent from B would stay
    // actionable indefinitely. The additional_recording card is the one
    // card ABOUT the swap and is settled after the pass (settleReviewCard).
    const supersededNote = `Superseded: recording ${call.recording_sid || 'none'} replaced by ${chosen.recording_sid} (operator adoption)`;
    const swapped = await db.transaction(async (trx) => {
      const n = await trx('call_log')
      .where({ id: call.id })
      .whereRaw("processing_status IS DISTINCT FROM 'processing'")
      // Re-checked IN the write: a quarantine stamp landing between the
      // read above and this update makes the swap refuse.
      .whereRaw("(transcription_metadata IS NULL OR (transcription_metadata::jsonb ->> 'pan_detected') IS DISTINCT FROM 'true')")
      // Fenced to the row this request READ: the recording it is replacing
      // and the parked entry it is adopting must both still be there — a
      // second operator or a fresh callback that changed either makes this
      // swap refuse instead of reporting a recording it did not process.
      .where(function baselineRecording() {
        if (call.recording_sid) this.where('recording_sid', call.recording_sid);
        else this.whereNull('recording_sid');
      })
      .whereRaw("COALESCE(metadata -> 'additional_recordings', '[]'::jsonb) @> ?::jsonb", [JSON.stringify([{ recording_sid: chosen.recording_sid }])])
      .update({
        recording_sid: chosen.recording_sid,
        recording_url: chosen.recording_url,
        recording_duration_seconds: chosen.recording_duration_seconds ?? null,
        transcription_status: 'pending',
        // The old audio's transcript must not survive the swap (a failed
        // transcription of the adopted audio would fall back to it).
        transcription: null,
        transcript_structured: null,
        transcription_provider: null,
          // A rejected-transcript row was parked as 'voicemail' by
          // transcriptRejectionUpdate — answered_by/call_outcome stamped from
          // the audio being discarded here, and the next pass reads either
          // as deterministic voicemail evidence and cannot reclassify the
          // replacement as a live call . Clear them only
          // when they came with a rejected transcript; Twilio's own dial-
          // completion stamps (no rejection) stay.
          answered_by: db.raw("CASE WHEN transcription_status = 'rejected' AND answered_by = 'voicemail' THEN NULL ELSE answered_by END"),
          call_outcome: db.raw("CASE WHEN transcription_status = 'rejected' AND call_outcome = 'voicemail' THEN NULL ELSE call_outcome END"),
        // …and everything derived from it, so a deferred or failed reprocess
        // never shows the previous audio's extraction beside the new one.
        ai_extraction: null,
        ai_extraction_enriched: null,
        ai_extraction_validation_errors: null,
        v2_extraction_status: null,
        call_summary: null,
        lead_synopsis: null,
        sentiment: null,
        lead_quality: null,
        // The routing audit on the row (validator verdict, address
        // validation) was derived from the discarded audio too; the
        // replacement pass writes its own, and its route decision is a new
        // row keyed on the adopted recording (Codex #3736 r7 P1).
        ai_validation: null,
        ai_address_validation: null,
        // …and the recording-derived disposition, like the webhook's replace
        // (Codex #3736 r17 P2): a deferred or failed pass must not leave the
        // adopted audio wearing the old terminal outcome.
        disposition: null,
        // The row is no longer "processed": its transcript and extraction
        // describe the previous recording. NULL puts it back in the sweep,
        // so even if the immediate pass below defers (CDN not ready) or
        // fails, the adopted audio is processed and the stale derived
        // fields are replaced — never a processed row whose audio does not
        // match its intelligence.
        processing_status: null,
        invalid_reason: null,
        // The verdict time described the previous recording too (Codex #6269 r2).
        processed_at: null,
        // …and the retry budget: extraction_attempts counted failures on the
        // OLD audio; one transient error on the adopted recording would
        // otherwise hit the sweep's cap (Codex #3736 r11 P1).
        extraction_attempts: 0,
        // The parked list is rewritten against the CURRENT array — the
        // chosen entry removed, the replaced recording appended — never
        // from this request's snapshot, so a callback that parked another
        // recording between the read and this write keeps its entry.
        metadata: db.raw(
          "jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{additional_recordings}',"
          + " (SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) FROM jsonb_array_elements(COALESCE(metadata -> 'additional_recordings', '[]'::jsonb)) e WHERE e ->> 'recording_sid' <> ?) || ?::jsonb, true),"
          + " '{adopted_recording}', ?::jsonb, true)",
          // previous_processing_status: the pre-swap completed state, read
          // by every pass over the adopted recording (the immediate one and
          // the sweep's retries) for the lead first-contact clamp — the
          // swap itself puts processing_status back to NULL (Codex r2 + r4 P2).
          [chosen.recording_sid, JSON.stringify(replaced), JSON.stringify({ recording_sid: chosen.recording_sid, by: req.technicianId || null, at: new Date().toISOString(), previous_recording_sid: call.recording_sid || null, previous_processing_status: call.processing_status || null })],
        ),
        updated_at: new Date(),
      });
      // The cards in SUPERSEDE_KEPT_REASON_CODES stay (the unit question and
      // the email-review cards close only on a human verdict — never because
      // the audio changed; Codex r3 + r4 P1). Same list as the webhook's
      // replace path.
      if (n > 0) {
        const { SUPERSEDE_KEPT_REASON_CODES, SUPERSEDE_KEPT_CARD_SQL } = require('../services/call-routing-gates');
        await trx('triage_items')
          .where({ call_log_id: call.id })
          .whereNotIn('reason_code', SUPERSEDE_KEPT_REASON_CODES)
          .whereRaw(SUPERSEDE_KEPT_CARD_SQL)
          .whereIn('status', ['open', 'in_progress'])
          .update({ status: 'resolved', resolved_at: new Date(), resolution_note: supersededNote });
        // ...and a card the callback-spam sweep auto-resolved on the OLD audio:
        // the sweep reads the parent unlocked, so one that committed just
        // before this swap closed a card about audio this call no longer has.
        // Marked superseded here (rule cleared), so a later correction, keyed
        // on the rule, never reopens it (codex #6271 r46 P2).
        await trx('triage_items')
          .where({ call_log_id: call.id, status: 'resolved', resolution_rule: 'callback_spam' })
          .whereNotIn('reason_code', SUPERSEDE_KEPT_REASON_CODES)
          .whereRaw(SUPERSEDE_KEPT_CARD_SQL)
          .update({ resolved_at: new Date(), resolution_note: supersededNote, resolution_rule: null });
      }
      return n;
    });
    if (!swapped) {
      // Distinguish the quarantine race from an ordinary contention: the
      // former must also delete the parked audio at Twilio.
      const now = await db('call_log').where({ id: call.id }).first('transcription_metadata').catch(() => null);
      let racedQuarantine = false;
      try {
        const raw = now?.transcription_metadata;
        const meta = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
        racedQuarantine = String(meta?.pan_detected) === 'true';
      } catch { racedQuarantine = false; }
      if (racedQuarantine) {
        return quarantinedResponse(res, await quarantineParked(), 'This call was PAN-quarantined while the swap was being made; recordings are never re-attached.');
      }
      return res.status(409).json({ error: 'This call changed while the swap was being made (a pass claimed it, or its recordings changed). Reload and try again.', reason: 'call_changed' });
    }
    logger.info(`[call-recordings] operator adopted recording ${maskSid(chosen.recording_sid)} on call ${call.id}; reprocessing`);
    // The pass is fenced to the recording the operator chose: between the
    // swap above and the pass's claim the row is not load-bearing, so a
    // fresh callback can replace the adopted SID. The processor follows the
    // current row, so without the fence this endpoint would report the
    // chosen recording as adopted and processed — and close its card —
    // while the pass processed a newer one (Codex #3736 r6 P1).
    let result;
    try {
      result = await CallRecordingProcessor.processRecording(call.twilio_call_sid, { force: true, operator: true, expectedRecordingSid: chosen.recording_sid });
    } catch (passErr) {
      // The swap is committed and the row is back in the sweep
      // (processing_status NULL). A pass that throws — a provider or DB
      // error it marks extraction_failed and rethrows — must not turn a
      // successful adoption into a 500: the operator would retry the action
      // and get a 404, the chosen SID having left the parked list (Codex
      // #3764 r1 P2). Report the adopted-and-queued outcome instead; the
      // review card stays open until the sweep processes it.
      logger.warn(`[call-recordings] adopted recording ${maskSid(chosen.recording_sid)} on call ${call.id}: the immediate pass failed (${passErr.message}); queued for the sweep`);
      result = { success: false, threw: true, error: passErr.message };
    }
    // Settle the review card once the operator's decision on the chosen
    // recording is final — processed, or overtaken by a newer recording
    // before it could be. It closes only when no other parked recording
    // still awaits a decision: the recording this adoption replaced stays
    // in the list as evidence, not as a review item; any other callback-
    // parked entry keeps the card open, retargeted to it, so it does not
    // vanish from the inbox with no operator decision recorded. A deferred
    // or failed pass leaves the card alone with the row queued for the sweep.
    // Read the list as it is NOW (the swap rewrote it against the current
    // row, and a callback may have parked more since).
    // The list read and the card write are one transaction under the call
    // row's lock (Codex r10 P2): the webhook's park writes call_log first
    // and then merges the card, so a callback parking C serializes against
    // this — it either lands before the read (C is seen) or waits for the
    // resolve to commit and then finds no open card and opens a new one.
    const settleReviewCard = async (resolutionNote) => {
      let stillForReview = [];
      // The adoption is done either way; a card update that fails is
      // reported, not swallowed, so a stale card never hides behind a
      // plain success.
      let warning = null;
      try {
        await db.transaction(async (trx) => {
        const after = await trx('call_log').where({ id: call.id }).forUpdate().first('metadata');
        let nowParked = [];
        try {
          const m = typeof after?.metadata === 'string' ? JSON.parse(after.metadata) : (after?.metadata || {});
          nowParked = Array.isArray(m.additional_recordings) ? m.additional_recordings : [];
        } catch { nowParked = []; }
        stillForReview = nowParked.filter((r) => r && r.parked_because !== 'replaced_by_operator' && r.recording_sid !== chosen.recording_sid);
        const openCard = trx('triage_items')
          .where({ call_log_id: call.id, reason_code: 'additional_recording' })
          .whereIn('status', ['open', 'in_progress']);
        if (stillForReview.length === 0) {
          await openCard.update({ status: 'resolved', resolved_at: new Date(), resolution_note: resolutionNote });
          // The call's review flag follows its cards: with the last one
          // settled and nothing else open, a call that entered adoption with
          // review_status = 'open' would otherwise stay counted in
          // getStats().review_open for good (Codex #3764 r1 P2).
          await trx('call_log')
            .where({ id: call.id })
            .whereNotExists(trx('triage_items').where('triage_items.call_log_id', call.id).whereIn('triage_items.status', ['open', 'in_progress']))
            .update({ review_status: null });
        } else {
          const next = stillForReview[0];
          await openCard.update({
            payload: db.raw("COALESCE(payload, '{}'::jsonb) || ?::jsonb", [JSON.stringify({
              recording_sid: next.recording_sid,
              recording_duration_seconds: next.recording_duration_seconds ?? null,
              parked_because: next.parked_because,
              kept_recording_sid: chosen.recording_sid,
              remaining_for_review: stillForReview.length,
            })]),
          });
        }
        });
      } catch (cardErr) {
        logger.warn(`[call-recordings] additional-recording review card not updated for call ${call.id}: ${cardErr.message}`);
        warning = 'The recording was adopted, but its review card could not be updated; resolve it from the Triage inbox.';
      }
      return { remaining: stillForReview.length, warning };
    };
    if (result?.success === true) {
      const card = await settleReviewCard(`Adopted ${chosen.recording_sid}`);
      return res.json({ success: true, adopted: chosen.recording_sid, remaining_for_review: card.remaining, ...(card.warning ? { warning: card.warning } : {}), result });
    }
    if (result?.skipped && result?.reason === 'already_processing') {
      return res.status(409).json({ ...result, adopted: chosen.recording_sid, error: 'The recording was adopted but another pass is still working this call; the sweep will process the adopted audio once it goes quiet.' });
    }
    if (result?.skipped && result?.reason === 'recording_changed') {
      // The chosen recording is gone from the parked list (the swap removed
      // it) and now sits in superseded_recordings: a card still pointing at
      // it could never be acted on (adopt would 404). The operator's
      // decision on it IS final — settle the card now: resolved, or
      // retargeted to whatever else is still parked (Codex #3736 r8 P2).
      const card = await settleReviewCard(`Adopted ${chosen.recording_sid}; replaced by ${result.current_recording_sid || 'a newer recording'} before it was processed`);
      return res.status(409).json({ ...result, adopted: chosen.recording_sid, remaining_for_review: card.remaining, ...(card.warning ? { warning: card.warning } : {}), error: 'The recording was adopted, but a newer recording replaced it before it could be processed; the sweep will process the current recording. Review the call again.' });
    }
    res.json({
      success: false,
      adopted: chosen.recording_sid,
      queued: true,
      result,
      error: 'The recording was adopted and queued; the immediate pass did not complete, so the next sweep will process it. The review card stays open until it does.',
    });
  } catch (err) { next(err); }
});

// GET /recording/:id — get single recording detail
router.get('/recording/:id', requireAdmin, async (req, res, next) => {
  try {
    const recording = await db('call_log')
      .where('call_log.id', req.params.id)
      .leftJoin('customers', 'call_log.customer_id', 'customers.id')
      .select('call_log.*', 'customers.first_name', 'customers.last_name', 'customers.email as customer_email')
      .first();

    if (!recording) return res.status(404).json({ error: 'Recording not found' });
    res.json({ recording });
  } catch (err) { next(err); }
});

// ═══════════════════════════════════════════════════════════════════
// CALL DISPOSITION — Tag calls + block spam numbers
// ═══════════════════════════════════════════════════════════════════

// Disposition labels for timeline entries
const DISPOSITION_LABELS = {
  new_lead_booked: 'New Lead — Booked',
  new_lead_no_booking: 'New Lead — No Booking',
  existing_service_q: 'Service Question',
  existing_complaint: 'Complaint',
  spam: 'Spam / Wrong Number',
};

// Live-customer ownership of the caller number: the call's own customer link,
// else the shared known-caller identity lookup (same mechanism + column set
// the pre-connect voice screen uses — utils/known-caller-phone.js).
async function findLiveCustomerForCall(call) {
  if (call.customer_id) {
    const linked = await db('customers')
      .where({ id: call.customer_id })
      .whereNull('deleted_at')
      .first('id', 'first_name', 'last_name');
    if (linked) return linked;
  }
  return findKnownCallerCustomer(db, call.from_phone);
}

// PUT /calls/:id/disposition — tag a call
const CALL_SID_RE = /^CA[0-9a-f]{32}$/i;
function maskLast4(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? `***${digits.slice(-4)}` : '***';
}
router.put('/calls/:id/disposition', requireAdmin, async (req, res, next) => {
  try {
    const { disposition } = req.body;
    if (!disposition || !Object.prototype.hasOwnProperty.call(DISPOSITION_LABELS, disposition)) {
      return res.status(400).json({ error: `disposition must be one of: ${Object.keys(DISPOSITION_LABELS).join(', ')}` });
    }

    // Auto-add disposition column if missing
    const cols = await db('call_log').columnInfo();
    if (!cols.disposition) {
      await db.schema.alterTable('call_log', t => t.string('disposition', 50)).catch(() => {});
    }

    // Validate ID format before querying Postgres so a malformed id never
    // triggers a 22P02 UUID cast 500.
    const rawId = String(req.params.id || '');
    const isCallSid = CALL_SID_RE.test(rawId);
    if (!isCallSid && !UUID_RE.test(rawId)) {
      return res.status(400).json({ error: 'Invalid call id' });
    }
    const call = isCallSid
      ? await db('call_log').where({ twilio_call_sid: rawId }).first()
      : await db('call_log').where({ id: rawId }).first();
    if (!call) return res.status(404).json({ error: 'Call not found' });

    if (disposition === 'spam') {
      // SPAM: hard-block the number + soft-mark call as spam (never hard-delete,
      // which would erase #8592 call metrics and orphan call_live_utterances).
      // Schema is owned by migration 20260418000006 (PR 1):
      //   number / block_type / blocked_by(uuid FK technicians) / reason
      //
      // Guard: a number that belongs to a LIVE customer can never be tagged
      // spam from here. A hard_block silently kills every future inbound call
      // and text from a paying customer, and the operator has no way to see
      // that from the call row. Refuse with 409 so the UI can explain.
      // Only INBOUND rows carry the caller in from_phone; on an outbound row
      // from_phone is OUR Twilio number. `direction` is nullable/unconstrained,
      // so fail closed: anything other than an explicit 'inbound' is refused
      // rather than risk hard-blocking a Waves number.
      if (String(call.direction || '').toLowerCase() !== 'inbound') {
        return res.status(409).json({
          error: 'Spam can only be tagged on inbound calls.',
          code: 'NOT_INBOUND_CALL',
        });
      }
      const owner = await findLiveCustomerForCall(call);
      if (owner) {
        return res.status(409).json({
          error: 'This number belongs to an existing customer and cannot be tagged spam. Archive or edit the customer record instead.',
          code: 'CUSTOMER_NUMBER',
          customer_id: owner.id,
          customer_name: [owner.first_name, owner.last_name].filter(Boolean).join(' ') || null,
        });
      }
      if (call.from_phone) {
        await db('blocked_numbers').insert({
          number: call.from_phone,
          block_type: 'hard_block',
          blocked_by: req.technicianId || null,
          reason: 'Tagged spam from call disposition',
          auto_blocked: false,
        }).onConflict('number').ignore();
        logger.info(`[calls] Blocked spam number ending ${maskLast4(call.from_phone)} (call ${call.id})`);
      }
      // Soft-mark the call row as spam rather than hard-deleting it so #8592
      // call-health metrics stay accurate and call_live_utterances are never
      // orphaned. Revoke processing_token and bump processing_generation so any
      // in-flight recording worker or queued webhook timer cannot overwrite the
      // manual spam verdict. sms_log rows are deliberately KEPT as the A2P trail.
      await db('call_log').where({ id: call.id }).update({
        disposition: 'spam',
        processing_status: 'spam',
        invalid_reason: 'spam',
        processing_token: null,
        processing_generation: db.raw('COALESCE(processing_generation, 0) + 1'),
        updated_at: new Date(),
      });
      res.json({ success: true, disposition, blocked: Boolean(call.from_phone) });
    } else {
      // NON-SPAM: save disposition + attach to customer timeline
      await db('call_log').where({ id: call.id }).update({ disposition, updated_at: new Date() });

      // Attach to customer timeline if customer_id exists
      if (call.customer_id) {
        const label = DISPOSITION_LABELS[disposition];
        const duration = call.duration_seconds ? `${Math.floor(call.duration_seconds / 60)}m ${call.duration_seconds % 60}s` : '';
        const interactionType = String(call.direction || '').toLowerCase() === 'outbound' ? 'outbound_call' : 'inbound_call';
        await db('customer_interactions').insert({
          customer_id: call.customer_id,
          interaction_type: interactionType,
          subject: `Call tagged: ${label}${duration ? ` (${duration})` : ''}`,
          body: call.transcription || null,
          metadata: JSON.stringify({
            disposition,
            callSid: call.twilio_call_sid,
            recordingSid: call.recording_sid || null,
            phone: call.from_phone,
            duration: call.duration_seconds,
            recordingAvailable: Boolean(call.recording_url),
          }),
        }).catch(() => {});
        logger.info(`[calls] Tagged call ${call.id} as "${label}" → customer ${call.customer_id} timeline`);
      }

      res.json({ success: true, disposition });
    }
  } catch (err) { next(err); }
});

// GET /blocked — list blocked numbers (UI expects { phone, reason, blocked_at }
// — alias from new schema for back-compat until the inbox UI redesign in PR 4).
router.get('/blocked', async (req, res, next) => {
  try {
    const rows = await db('blocked_numbers').orderBy('blocked_at', 'desc');
    // A technician learns that a number is blocked, not why: the reason an
    // admin typed is office-only.
    const reasonVisible = req.techRole === 'admin';
    res.json({
      numbers: rows.map(r => ({
        id: r.id,
        phone: r.number,
        block_type: r.block_type,
        ...(reasonVisible ? { reason: r.reason } : {}),
        blocked_at: r.blocked_at,
        auto_blocked: r.auto_blocked,
      })),
    });
  } catch (err) { next(err); }
});

// DELETE /blocked/:phone — unblock a number
router.delete('/blocked/:phone', requireAdmin, async (req, res, next) => {
  try {
    await db('blocked_numbers').where({ number: req.params.phone }).del();
    res.json({ success: true });
  } catch (err) { next(err); }
});

// GET /voicemail-desk — ranked voicemail desk (lead/customer/vendor/spam + hourly ET breakdown)
router.get('/voicemail-desk', adminAuthenticate, requireAdmin, async (req, res, next) => {
  try {
    const { listVoicemailDesk } = require('../services/voicemail-desk');
    const data = await listVoicemailDesk({
      days: req.query.days,
      limit: req.query.limit,
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
