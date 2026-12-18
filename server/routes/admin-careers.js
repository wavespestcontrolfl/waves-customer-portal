/**
 * Admin API for the recruiting queue (/admin/recruiting).
 *
 *   GET   /                  list (status/role filters, newest first, ai fields)
 *   GET   /:id                full application detail, plus same_phone: the
 *                             person's other applications (same phone number);
 *                             ?peek=1 acknowledges no replies
 *   GET   /:id/stage-preview  rendered notify preview for a candidate status, and what
 *                             the move does to the application's job offers
 *   PATCH /:id/status         owner status transition + optional notify/resend;
 *                             optional expected_status refuses a stale decision (409), and
 *                             optional expected_offers a move whose offers changed (409)
 *   GET   /:id/offer, POST /:id/offer, POST /:id/offer/:offerId/{send,withdraw,revise},
 *   GET   /:id/offer/:offerId/signed-copy
 *                             the job offer flow (GATE_JOB_OFFERS; 404 { enabled: false } while off).
 *                             send / withdraw / revise are owner-account only (ibFullAccess)
 *
 * Owner-only (requireAdmin): applications hold applicant PII and hiring
 * decisions. Every real transition appends to status_history — the AI
 * screen never changes status; the owner decides every outcome.
 *
 * Recruiting comms (GATE_RECRUITING_COMMS): the interview_token itself
 * NEVER rides in a response — only the computed interview_url string, same
 * as every other tokenized-link admin surface.
 */

const crypto = require('crypto');
const express = require('express');
const router = express.Router();

const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { ROLES, STATUSES, lastTenDigits, CONTACT_PHONE_LAST_TEN_SQL } = require('../services/job-applications');
const { isEnabled } = require('../config/feature-gates');
const RecruitingComms = require('../services/recruiting-comms');
const JobOffers = require('../services/job-offers');
const { normalizePrehireChecks, applyPrehireCheckPatch } = require('../services/prehire-checks');
const { computeTriageSignals } = require('../services/job-application-screen');
const { ibFullAccess } = require('../services/intelligence-bar/ib-access');

const UNTOUCHED_CUTOFF_MS = 72 * 60 * 60 * 1000;

router.use(adminAuthenticate, requireAdmin);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NOTE_CHARS = 1000;
const MAX_SMS_BODY_CHARS = 320;
const MAX_EMAIL_SUBJECT_CHARS = 150;
const MAX_EMAIL_BODY_CHARS = 4000;

class NotifyValidationError extends Error {}

function stripControlChars(value) {
   
  return String(value).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim();
}

const INTERVIEW_LINK_RE = /(\/careers\/interview\/)([0-9a-f]{32,128})/gi;
const INTERVIEW_LINK_HIDDEN = '[link hidden]';

function redactInterviewString(value, tokenRe) {
  let out = value.replace(INTERVIEW_LINK_RE, `$1${INTERVIEW_LINK_HIDDEN}`);
  if (tokenRe) out = out.replace(tokenRe, INTERVIEW_LINK_HIDDEN);
  return out;
}

function redactCommsHistory(history, token) {
  const tokenRe = typeof token === 'string' && token.length >= 16
    ? new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
    : null;
  return history.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const next = { ...entry };
    for (const field of ['body', 'subject', 'text', 'html']) {
      if (typeof next[field] === 'string') next[field] = redactInterviewString(next[field], tokenRe);
    }
    return next;
  });
}

function contactSnapshotOf(row) {
  const raw = row && row.contact_snapshot;
  if (!raw) return {};
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) || {}; } catch { return {}; }
  }
  return typeof raw === 'object' ? raw : {};
}

function withoutToken(row, { includeInterviewUrl = false } = {}) {
  if (!row) return row;
  const { interview_token, ...rest } = row;
  return {
    ...rest,
    ...(!includeInterviewUrl && Array.isArray(rest.comms_history)
      ? { comms_history: redactCommsHistory(rest.comms_history, interview_token) }
      : {}),
    has_interview_link: Boolean(interview_token),
    interview_url: includeInterviewUrl && interview_token ? RecruitingComms.interviewUrlFor(interview_token) : null,
  };
}

// History names the staff member behind each stage change: `by` holds the
// technician id the status PATCH recorded, and each such entry gains
// `by_name` in the response (the stored history is not rewritten). A failed
// name read leaves the entries as they are; the page then says "Staff".
async function withHistoryActors(application) {
  const history = Array.isArray(application && application.status_history) ? application.status_history : null;
  const ids = [...new Set((history || []).map((entry) => entry && entry.by)
    .filter((by) => typeof by === 'string' && UUID_RE.test(by)))];
  if (!ids.length) return application;
  try {
    const staff = await db('technicians').whereIn('id', ids).select('id', 'name');
    const names = new Map(staff.filter((row) => row.name).map((row) => [row.id, row.name]));
    return {
      ...application,
      status_history: history.map((entry) => (entry && names.has(entry.by)
        ? { ...entry, by_name: names.get(entry.by) }
        : entry)),
    };
  } catch (err) {
    logger.warn(`[admin-careers] history names unavailable (application ${application.id}): ${RecruitingComms.errorSummary(err)}`);
    return application;
  }
}

// Every response that carries an application: no interview token, interview_url
// only for the owner account (ibFullAccess), deterministic triage badges, and
// staff names on its history.
function presentApplication(row, req) {
  const cleaned = withoutToken(row, { includeInterviewUrl: Boolean(req && ibFullAccess(req)) });
  return withHistoryActors({
    ...cleaned,
    triage_flags: computeTriageSignals(row).flags,
    prehire_checks: normalizePrehireChecks(row.prehire_checks),
  });
}

// The person's other applications (same phone number), newest first. Someone
// who called and later filled in the form has two records: the text thread
// stays on the record that holds the newest text and the answers are on the
// other, so the detail names the other record. A failed read answers the
// detail without the list.
const SAME_PHONE_LIMIT = 5;

function recordOrigin(source) {
  if (source && source.channel === 'phone_call') return 'phone_call';
  return source && source.page_url ? 'web_form' : null;
}

async function samePhoneApplications(row) {
  const phoneKey = lastTenDigits(row.contact_snapshot && row.contact_snapshot.phone);
  if (!phoneKey) return [];
  try {
    const others = await db('job_applications')
      .whereNot({ id: row.id })
      .whereRaw(CONTACT_PHONE_LAST_TEN_SQL, [phoneKey])
      .orderBy('created_at', 'desc')
      .limit(SAME_PHONE_LIMIT)
      .select('id', 'status', 'contact_snapshot', 'source', 'created_at');
    return others.map((other) => ({
      id: other.id,
      status: other.status,
      name: (other.contact_snapshot && other.contact_snapshot.name) || null,
      origin: recordOrigin(other.source),
      created_at: other.created_at,
    }));
  } catch (err) {
    logger.warn(`[admin-careers] same-phone read failed (application ${row.id}): ${RecruitingComms.errorSummary(err)}`);
    return [];
  }
}

function escapeLikePattern(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

function applySearchFilter(query, rawQuery) {
  const q = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, 100) : '';
  if (!q) return query;
  const pattern = `%${escapeLikePattern(q)}%`;
  return query.where(function searchWhere() {
    this.whereRaw("COALESCE(contact_snapshot->>'name', '') ILIKE ? ESCAPE '\\'", [pattern])
      .orWhereRaw("COALESCE(contact_snapshot->>'phone', '') ILIKE ? ESCAPE '\\'", [pattern])
      .orWhereRaw("COALESCE(contact_snapshot->>'email', '') ILIKE ? ESCAPE '\\'", [pattern])
      .orWhereRaw("COALESCE(contact_snapshot->>'city', '') ILIKE ? ESCAPE '\\'", [pattern])
      .orWhereRaw("COALESCE(ai_screen->>'summary', '') ILIKE ? ESCAPE '\\'", [pattern]);
  });
}

function orderSqlForStatus(status) {
  if (status === 'interview') return 'interview_at ASC NULLS LAST, created_at DESC';
  if (status === 'offer' || status === 'hired') return 'updated_at DESC, created_at DESC';
  return 'ai_score DESC NULLS LAST, created_at DESC';
}

router.get('/', async (req, res) => {
  try {
    // Offset pagination so a >200-row status can never permanently hide
    // lower-ranked or unscored applicants behind the AI ordering (codex P1)
    // — the ranking is assist-only; every row must stay reachable.
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 200);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const statusFilter = STATUSES.includes(req.query.status) ? req.query.status : null;
    const roleFilter = ROLES.includes(req.query.role) ? req.query.role : null;

    let query = db('job_applications')
      .select(
        'id', 'role', 'status', 'language', 'contact_snapshot', 'answers', 'source',
        'ai_score', 'ai_recommendation', 'ai_screen', 'created_at', 'updated_at',
        'interview_mode', 'interview_at', 'interview_booked_at',
      )
      .orderByRaw(orderSqlForStatus(statusFilter))
      .limit(limit)
      .offset(offset);

    if (statusFilter) query = query.where({ status: statusFilter });
    if (roleFilter) query = query.where({ role: roleFilter });
    query = applySearchFilter(query, req.query.q);

    const rows = await query;
    let countsQuery = db('job_applications')
      .select('status')
      .count('* as n')
      .groupBy('status');
    if (roleFilter) countsQuery = countsQuery.where({ role: roleFilter });
    countsQuery = applySearchFilter(countsQuery, req.query.q);
    const counts = await countsQuery;

    let untouchedOver3d = 0;
    try {
      let staleQuery = db('job_applications')
        .where({ status: 'new' })
        .where('created_at', '<=', new Date(Date.now() - UNTOUCHED_CUTOFF_MS));
      if (roleFilter) staleQuery = staleQuery.where({ role: roleFilter });
      const staleRow = await staleQuery.count('* as n').first();
      untouchedOver3d = Number(staleRow?.n || 0);
    } catch (staleErr) {
      logger.warn(`[admin-careers] untouched-3d count failed: ${RecruitingComms.errorSummary(staleErr)}`);
    }

    res.json({
      applications: rows.map((row) => ({
        ...row,
        answers: undefined,
        ai_screen: undefined,
        source: undefined,
        origin: recordOrigin(row.source),
        ai_summary: row.ai_screen?.summary || null,
        triage_flags: computeTriageSignals(row).flags,
      })),
      counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
      untouched_over_3d: untouchedOver3d,
      limit,
      offset,
    });
  } catch (err) {
    logger.error(`[admin-careers] list failed: ${err.message}`);
    res.status(500).json({ error: 'Failed to load applications' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const loadedAt = new Date(); // read-ack cutoff: only replies in THIS snapshot are acknowledged
    const row = await db('job_applications').where({ id: req.params.id }).first();
    if (!row) return res.status(404).json({ error: 'Not found' });
    // Applicant MMS: sign the stored media references for the owner so an
    // attachment can be opened from Recruiting (Codex r9 P2). Best-effort.
    let replyMedia = {};
    try {
      const { signMediaForClient } = require('../services/sms-media');
      const history = Array.isArray(row.comms_history) ? row.comms_history : [];
      for (const entry of history) {
        if (entry && entry.id && Array.isArray(entry.media) && entry.media.length) {
          replyMedia[entry.id] = await signMediaForClient(entry.media);
        }
      }
    } catch (err) {
      logger.warn(`[admin-careers] reply media signing failed (application ${req.params.id}): ${RecruitingComms.errorSummary(err)}`);
      replyMedia = {};
    }
    res.json({ application: await presentApplication(row, req), reply_media: replyMedia, same_phone: await samePhoneApplications(row) });
    // A re-read the page makes on its own (?peek=1: after an offer action, or its Try again) acknowledges nothing: a
    // reply that arrived meanwhile may sit behind a dialog the owner has open. Only an explicit open reads them.
    if (req.query.peek === '1') return;
    // Opening the application IS reading its replies (Codex r7 P2): clear the
    // unread flags on the applicant's reply rows in both message stores so
    // the shared unread counts do not stay lit for messages the owner has
    // now seen. Fire-and-forget after the response.
    // Bounded to the snapshot the owner actually saw (Codex r18 P2): a
    // reply that committed after the detail row was loaded is not in this
    // response, so it keeps its unread flag for the next open. Through the
    // ONE inbound read writer (Codex r20 P1): read stamp + admin attribution,
    // legacy mirror, backlog-marker strip and the applicant-reply bell.
    // Bound to the replies IN this snapshot (Codex r29 P1), not a time cutoff:
    // the unified row lands before the comms_history append, so a reply can
    // be under the cutoff and still absent from the response the owner saw.
    const snapshotReplies = (Array.isArray(row.comms_history) ? row.comms_history : [])
      .filter((e) => e && e.stage === 'applicant_reply' && e.channel === 'sms');
    const replyMessageIds = snapshotReplies.map((e) => e.unified_message_id).filter((id) => typeof id === 'string' && id);
    const replyEntryIds = snapshotReplies.map((e) => e.id).filter((id) => typeof id === 'string' && id);
    void (async () => {
      const { markInboundSmsRead } = require('../services/inbound-sms-read');
      await markInboundSmsRead({ applicationId: row.id, replyMessageIds, replyEntryIds, readBefore: loadedAt, adminUserId: req.technicianId, role: req.techRole });
    })().catch((err) => {
      logger.warn(`[admin-careers] reply read-ack failed (application ${req.params.id}): ${RecruitingComms.errorSummary(err)}`);
    });
  } catch (err) {
    logger.error(`[admin-careers] detail failed: ${err.message}`);
    res.status(500).json({ error: 'Failed to load application' });
  }
});

// Rendered preview of what a stage-change notify would send. Templated
// only for 'interview' in this PR. Never mints a token — an application
// with no token yet previews with the literal placeholder text; the PATCH
// below mints lazily, only when it actually sends.
// What a stage move does to the application's job offers, by the rule the move applies (applyStatusTransition), with
// GATE_JOB_OFFERS on or off: whether it withdraws an offer the applicant holds or discards a draft, and whether this
// account may make it (a held offer is withdrawn only by the owner account). The stage dialog says it before Confirm.
// stamp: the offers this move withdraws, as the preview saw them (none, for a move that keeps them). The move sends it
// back as expected_offers and is refused if it would withdraw anything else.
async function stageOfferEffect(req, row, status) {
  if (!JobOffers.stageMoveClosesOffers(row.status, status)) {
    return { held: false, draft: false, owner_only: false, stamp: JobOffers.offerStampOf([]) };
  }
  const { held, draft, stamp } = await JobOffers.liveOfferStake(db, row.id);
  return { held, draft, owner_only: held && !ibFullAccess(req), stamp };
}

router.get('/:id/stage-preview', async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const status = req.query.status;
    if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status' });

    const row = await db('job_applications').where({ id: req.params.id }).first();
    if (!row) return res.status(404).json({ error: 'Not found' });

    const sendingEnabled = isEnabled('recruitingComms');
    const channels = await RecruitingComms.channelEligibility(row);
    const offers = await stageOfferEffect(req, row, status);

    const canSeeUrl = ibFullAccess(req);
    const hasToken = Boolean(row.interview_token);
    if (status !== 'interview') {
      return res.json({
        status, sending_enabled: sendingEnabled, templated: false,
        channels, sms_body: null, email_subject: null, email_body: null,
        has_interview_link: hasToken, interview_url: null, offers,
      });
    }

    const showRealLink = hasToken && canSeeUrl;
    const previewApp = showRealLink ? row : { ...row, interview_token: null };
    const vars = RecruitingComms.buildVars(previewApp, 'interview_invite');
    if (!showRealLink) vars.interview_url = RecruitingComms.INTERVIEW_LINK_PLACEHOLDER;

    const smsRendered = await RecruitingComms.renderStageSmsBody(previewApp, 'interview_invite', vars);
    const emailContent = RecruitingComms.buildEmailContent(previewApp, 'interview_invite', vars);

    res.json({
      status,
      sending_enabled: sendingEnabled,
      templated: true,
      channels,
      sms_body: smsRendered.body || null,
      email_subject: emailContent.subject || null,
      email_body: emailContent.text || null,
      has_interview_link: hasToken,
      interview_url: showRealLink ? RecruitingComms.interviewUrlFor(row.interview_token) : null,
      offers,
    });
  } catch (err) {
    logger.error(`[admin-careers] stage-preview failed: ${RecruitingComms.errorSummary(err)}`);
    res.status(500).json({ error: 'Failed to load preview' });
  }
});

// --- PATCH /:id/status — request validation phase -------------------------
// Normalizes and validates the request body into a plan the transition and
// delivery phases can consume without re-deriving anything. Pure (no DB).
function buildStatusPatchPlan(req) {
  const status = req.body && req.body.status;
  if (!STATUSES.includes(status)) {
    return { error: { code: 400, body: { error: 'Unknown status' } } };
  }

  // The status the operator saw when the stage dialog opened (recruiting
  // audit R1). Optional, so an admin tab still on the previous client keeps
  // working; when present, applyStatusTransition refuses a stale decision.
  const expectedStatus = req.body.expected_status ?? null;
  if (expectedStatus !== null && !STATUSES.includes(expectedStatus)) {
    return { error: { code: 400, body: { error: 'Unknown expected status' } } };
  }

  // The job offers the stage dialog's preview showed (its offers.stamp). Optional, like expected_status: with it, a move
  // whose offers changed since is refused; without it (a page loaded before the stamp), a move that would withdraw an
  // offer is refused (applyStatusTransition).
  const expectedOffers = req.body.expected_offers ?? null;
  if (expectedOffers !== null && !(typeof expectedOffers === 'string' && /^[0-9a-f]{32}$/.test(expectedOffers))) {
    return { error: { code: 400, body: { error: 'Unknown expected offers' } } };
  }

  const note = typeof req.body.note === 'string'
    ? req.body.note.trim().slice(0, MAX_NOTE_CHARS)
    : '';
  const resend = req.body.resend === true;
  const notify = req.body.notify && typeof req.body.notify === 'object' && !Array.isArray(req.body.notify)
    ? req.body.notify
    : null;

  const overrides = parseNotifyOverrides(notify);
  const wantSms = Boolean(notify && notify.sms === true);
  const wantEmail = Boolean(notify && notify.email === true);
  const blank = blankSelectedOverride({ wantSms, wantEmail, ...overrides });
  if (blank) return { error: { code: 400, body: { error: blank } } };

  return {
    plan: {
      status, expectedStatus, expectedOffers, note, resend, notify,
      ...overrides,
      wantSms, wantEmail,
    },
  };
}

// Admin-edited copy: present only when the request carried the string
// (null = "use the default template").
function parseNotifyOverrides(notify) {
  const text = (key, max) => (notify && typeof notify[key] === 'string' ? stripControlChars(notify[key]).slice(0, max) : null);
  const rawSubject = text('email_subject', MAX_EMAIL_SUBJECT_CHARS);
  return {
    smsBodyOverride: text('sms_body', MAX_SMS_BODY_CHARS),
    emailSubjectOverride: rawSubject !== null ? rawSubject.replace(/[\r\n]+/g, ' ').trim() : null,
    emailBodyOverride: text('email_body', MAX_EMAIL_BODY_CHARS),
  };
}

// An explicitly submitted blank value for a SELECTED channel is a refusal,
// never "use the default": the preview showed an empty message, so Confirm
// must not send the substantive template behind it (Codex r16 P2). Returns
// the refusal message, or null.
function blankSelectedOverride({ wantSms, wantEmail, smsBodyOverride, emailSubjectOverride, emailBodyOverride }) {
  const blank = (v) => v !== null && !v.trim();
  if (wantSms && blank(smsBodyOverride)) return 'The text message is empty';
  if (wantEmail && blank(emailBodyOverride)) return 'The email body is empty';
  if (wantEmail && blank(emailSubjectOverride)) return 'The email subject is empty';
  return null;
}

// Edited bodies must keep either the real link (if a token already exists)
// or the placeholder the preview rendered — checked against the CURRENT row,
// before any mint, so a caller can never smuggle a link-free message through
// by racing the mint.
function assertNotifyBodiesKeepInterviewLink(row, plan) {
  const existingInterviewUrl = row.interview_token ? RecruitingComms.interviewUrlFor(row.interview_token) : null;
  if (plan.wantSms && plan.smsBodyOverride && !RecruitingComms.bodyKeepsInterviewLink(plan.smsBodyOverride, existingInterviewUrl)) {
    throw new NotifyValidationError('Message must keep the interview link.');
  }
  if (plan.wantEmail && plan.emailBodyOverride && !RecruitingComms.bodyKeepsInterviewLink(plan.emailBodyOverride, existingInterviewUrl)) {
    throw new NotifyValidationError('Message must keep the interview link.');
  }
}

// Classifies the request against the CURRENT (locked) row: what kind of
// transition this is, and whether it is eligible to send comms at all. Pure
// decision-making, no writes — kept apart from the payload it produces so
// applyStatusTransition itself is just "look up row, classify, build
// payload, write" instead of one function doing all four.
function classifyStatusTransition(row, plan) {
  const { status, note, resend } = plan;
  const statusChanged = row.status !== status;
  const isResendOnly = !statusChanged && resend && status === 'interview' && row.status === 'interview';
  const isNoOp = !statusChanged && !note && !isResendOnly;
  const interviewApplicable = status === 'interview' && Boolean(plan.notify) && (statusChanged || isResendOnly);
  const willSend = interviewApplicable && isEnabled('recruitingComms');
  return { isResendOnly, isNoOp, interviewApplicable, willSend };
}

// Builds the row update payload for a classified transition: the
// status_history append (same-status resend note, or a real transition),
// the status write itself, the slot-blocking-stage clear, and the lazy
// token mint. A real phase — everything the DB row needs to become the new
// state — not a relocated branch.
function buildStatusUpdatePayload(row, plan, { isResendOnly, willSend, technicianId }) {
  const { status, note } = plan;
  const history = Array.isArray(row.status_history) ? row.status_history : [];
  const updatePayload = { updated_at: new Date() };

  if (isResendOnly && note) {
    // A note typed into the resend dialog is a same-status note — keep it
    // (Codex r3 P2) rather than silently dropping it.
    history.push({ from: row.status, to: row.status, note, by: technicianId, at: new Date().toISOString() });
    updatePayload.status_history = JSON.stringify(history);
  }
  if (!isResendOnly) {
    history.push({
      from: row.status,
      to: status,
      note: note || null,
      by: technicianId,
      at: new Date().toISOString(),
    });
    updatePayload.status = status;
    updatePayload.status_history = JSON.stringify(history);
    // Entering a slot-blocking stage (interview OR offer — both hold a slot
    // in interview-slots.js) from a non-blocking one (rejected, withdrawn,
    // new, ...): the old booking's slot was released to other applicants the
    // moment the row left interview/offer, so it must not come back
    // silently — clear it and let the applicant re-pick through the link
    // under the booking lock (local audit).
    if (['interview', 'offer'].includes(status) && !['interview', 'offer'].includes(row.status)) {
      updatePayload.interview_mode = null;
      updatePayload.interview_at = null;
      updatePayload.interview_end_at = null;
      updatePayload.interview_booked_at = null;
    }
  }

  if (willSend && !row.interview_token) {
    updatePayload.interview_token = crypto.randomBytes(32).toString('hex');
    updatePayload.interview_token_created_at = new Date();
  }

  return updatePayload;
}

// --- PATCH /:id/status — transition phase (runs inside the row-lock tx) ---
// Row lock inside one transaction: concurrent transitions must not both
// derive from the same snapshot and silently drop a history entry, and a
// token mint must land atomically with the status write it belongs to.
async function applyStatusTransition(trx, applicationId, technicianId, plan, { ownerAccount = false } = {}) {
  const row = await trx('job_applications')
    .where({ id: applicationId })
    .forUpdate()
    .first();
  if (!row) return null;

  // A resend is only ever a same-stage action (Codex r29 P1): if the locked
  // row has left Interview since the dialog opened — the applicant withdrew,
  // another admin rejected — the stale request must not be reinterpreted as
  // a transition BACK to Interview that reopens the application, keeps the
  // link alive and sends another invite. Refuse it; the owner re-reads.
  if (plan.resend && row.status !== 'interview') {
    return { row, conflict: `Cannot resend: the application is now '${row.status}', not in Interview` };
  }
  // Same rule for every stage decision (recruiting audit R1): a dialog
  // opened at one stage must not overwrite a newer decision another admin
  // (or the applicant) made while it was open — e.g. turn a fresh rejection
  // back into Interview and send the invite. Refuse; the owner re-reads.
  if (plan.expectedStatus && row.status !== plan.expectedStatus) {
    return { row, conflict: `Cannot move: the application is now '${row.status}', not '${plan.expectedStatus}'. Nothing was changed or sent.` };
  }
  const { isResendOnly, isNoOp, interviewApplicable, willSend } = classifyStatusTransition(row, plan);
  if (isNoOp) return { row, interviewApplicable: false };

  if (willSend) assertNotifyBodiesKeepInterviewLink(row, plan);

  // Leaving the offer stage (back to review or interview, or closed: rejected, withdrawn, hired) withdraws the application's
  // outstanding job offers in the same transaction, so an old link cannot sign over the owner's newer decision or revive
  // when the application is moved back (the offer flow, GATE_JOB_OFFERS).
  const closesOffers = JobOffers.stageMoveClosesOffers(row.status, plan.status);
  // The move withdraws exactly what its dialog showed. The preview's stamp names the offers it withdraws (none, for a
  // move that keeps them); the same rule names them again here, under the lock. Any difference is refused before
  // anything is written, and the dialog reads the preview again: another session sent, edited or withdrew an offer, or
  // the preview read the application at another stage than this move leaves. A move without a stamp (a page loaded
  // before the stamp) never showed an offer: it goes through only when it withdraws none.
  // The offer rows are locked first, then one clock is read for the three offer steps of this move: an offer is past
  // its expiry for all of them or for none (JobOffers.lockLiveOffers).
  const { now: offerClock, offers: withdrawn } = closesOffers ? await JobOffers.lockLiveOffers(trx, applicationId) : { now: null, offers: [] };
  if (!plan.expectedOffers && withdrawn.length) return { row, offersUnseen: true };
  if (plan.expectedOffers && JobOffers.offerStampOf(withdrawn) !== plan.expectedOffers) return { row, offersChanged: true };
  // An offer the applicant holds is withdrawn only by the owner account, as on POST .../withdraw: any other admin's
  // stage move is refused here, before anything is written.
  if (closesOffers && !ownerAccount && (await JobOffers.heldOffersOf(trx, applicationId, offerClock)).length) {
    return { row, ownerOnly: true };
  }

  const updatePayload = buildStatusUpdatePayload(row, plan, { isResendOnly, willSend, technicianId });
  const [next] = await trx('job_applications')
    .where({ id: applicationId })
    .update(updatePayload)
    .returning('*');
  if (closesOffers) await JobOffers.closeOffersWithApplication(trx, applicationId, technicianId, offerClock);

  return { row: next, interviewApplicable, willSend };
}

// --- PATCH /:id/status — post-commit delivery phase ------------------------
// Best-effort by design: the status transition already committed in
// applyStatusTransition — a comms failure from here on must never turn into
// a 500 that makes the owner think the transition itself failed (codex P2).
// Report per-channel 'failed' instead and still return the committed row.
async function reReadApplicationOrKeep(applicationId, fallbackRow, logLabel) {
  try {
    const fresh = await db('job_applications').where({ id: applicationId }).first();
    return fresh || fallbackRow;
  } catch (err) {
    if (logLabel) logger.warn(`[admin-careers] ${logLabel} failed: ${RecruitingComms.errorSummary(err)}`);
    return fallbackRow;
  }
}

async function deliverStageComms(applicationId, technicianId, updated, plan) {
  try {
    // Final authority check at the provider handoff (Codex r2 P2): if
    // another admin moved this application out of Interview (or the token
    // changed) between our commit and this send, the invite's link would
    // 404 the moment it arrived — send nothing.
    // ...and bound to the BOOKING snapshot as well (Codex r28 P2): the SMS
    // leg finishes before the email leg starts, so an applicant can book
    // from the text while the "pick a time" email is still waiting. A
    // booking (or re-booking) that landed since the committed row was read
    // makes that email obsolete — the confirmation already covers it.
    const sameInstant = (a, b) => (!a && !b) || (Boolean(a) && Boolean(b) && new Date(a).getTime() === new Date(b).getTime());
    const prevContact = contactSnapshotOf(updated);
    const normContact = (v) => (typeof v === 'string' ? v.trim() : '');
    const sameContact = (row) => {
      const curr = contactSnapshotOf(row);
      const smsOk = !plan.wantSms || normContact(curr.phone) === normContact(prevContact.phone);
      const emailOk = !plan.wantEmail || normContact(curr.email).toLowerCase() === normContact(prevContact.email).toLowerCase();
      return smsOk && emailOk;
    };
    const inviteStillCurrent = (row) => Boolean(row)
      && row.status === 'interview'
      && row.interview_token === updated.interview_token
      && sameInstant(row.interview_booked_at, updated.interview_booked_at)
      && sameInstant(row.interview_at, updated.interview_at)
      && sameContact(row);
    const current = await db('job_applications').where({ id: updated.id })
      .first('status', 'interview_token', 'interview_booked_at', 'interview_at', 'contact_snapshot');
    if (!inviteStillCurrent(current)) {
      throw Object.assign(new Error('stage changed before send'), { name: 'StaleStageError', code: 'stale_stage' });
    }

    const finalInterviewUrl = RecruitingComms.interviewUrlFor(updated.interview_token);
    const finalSmsBody = plan.wantSms && plan.smsBodyOverride
      ? RecruitingComms.substituteInterviewLinkPlaceholder(plan.smsBodyOverride, finalInterviewUrl)
      : undefined;
    const finalEmailBody = plan.wantEmail && plan.emailBodyOverride
      ? RecruitingComms.substituteInterviewLinkPlaceholder(plan.emailBodyOverride, finalInterviewUrl)
      : undefined;
    const stillEligible = async (conn = db) => {
      const now = await conn('job_applications').where({ id: updated.id })
        .first('status', 'interview_token', 'interview_booked_at', 'interview_at', 'contact_snapshot');
      return inviteStillCurrent(now);
    };

    const sent = await RecruitingComms.sendStageComms(updated, 'interview_invite', {
      sms: plan.wantSms,
      email: plan.wantEmail,
      by: technicianId,
      stillEligible,
      smsBody: finalSmsBody,
      emailSubject: plan.wantEmail && plan.emailSubjectOverride ? plan.emailSubjectOverride : undefined,
      emailBody: finalEmailBody,
    });
    // Re-read so the response carries the comms_history entries
    // sendStageComms just appended; fall back to the committed pre-send row
    // if the re-read itself fails.
    const responseRow = await reReadApplicationOrKeep(updated.id, updated, 'post-send re-read');
    return { sent, responseRow };
  } catch (sendErr) {
    if (sendErr && sendErr.code === 'stale_stage') {
      logger.info(`[admin-careers] interview invite skipped — stage changed before send (application ${applicationId})`);
      const sent = { sms: plan.wantSms ? 'stale' : 'not_requested', email: plan.wantEmail ? 'stale' : 'not_requested' };
      const responseRow = await reReadApplicationOrKeep(updated.id, updated, null);
      return { sent, responseRow };
    }
    logger.error(`[admin-careers] sendStageComms failed after committed transition (application ${applicationId}): ${RecruitingComms.errorSummary(sendErr)}`);
    const sent = { sms: plan.wantSms ? 'failed' : 'not_requested', email: plan.wantEmail ? 'failed' : 'not_requested' };
    return { sent, responseRow: updated };
  }
}

router.patch('/:id/status', async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Not found' });

    const { plan, error } = buildStatusPatchPlan(req);
    if (error) return res.status(error.code).json(error.body);

    let txResult;
    try {
      txResult = await db.transaction((trx) => applyStatusTransition(trx, req.params.id, req.technicianId, plan, { ownerAccount: ibFullAccess(req) }));
    } catch (err) {
      if (err instanceof NotifyValidationError) {
        return res.status(400).json({ error: 'Message must keep the interview link.' });
      }
      throw err;
    }

    if (!txResult) return res.status(404).json({ error: 'Not found' });
    if (txResult.ownerOnly) {
      return res.status(403).json({
        error: 'This application has a job offer out. Only the owner account can move it out of Offer.',
        code: 'OWNER_ONLY',
        application: await presentApplication(txResult.row, req),
      });
    }
    if (txResult.offersChanged) {
      return res.status(409).json({
        error: 'The job offer changed since this opened. Nothing was changed. Check the move again.',
        code: 'OFFERS_CHANGED',
        application: await presentApplication(txResult.row, req),
      });
    }
    // A page loaded before the offers stamp sends none: it cannot show the offer, so it is told to reload.
    if (txResult.offersUnseen) {
      return res.status(409).json({
        error: 'This application has a job offer this page does not show. Reload the page, then make the move again. Nothing was changed.',
        code: 'OFFERS_UNSEEN',
        application: await presentApplication(txResult.row, req),
      });
    }
    if (txResult.conflict) return res.status(409).json({ error: txResult.conflict, application: await presentApplication(txResult.row, req) });
    const { row: updated, interviewApplicable, willSend } = txResult;

    if (!interviewApplicable) {
      return res.json({ application: await presentApplication(updated, req), sent: { sms: 'not_requested', email: 'not_requested' } });
    }
    if (!willSend) {
      const sent = { sms: plan.wantSms ? 'disabled' : 'not_requested', email: plan.wantEmail ? 'disabled' : 'not_requested' };
      return res.json({ application: await presentApplication(updated, req), sent });
    }

    const { sent, responseRow } = await deliverStageComms(req.params.id, req.technicianId, updated, plan);
    res.json({ application: await presentApplication(responseRow, req), sent });
  } catch (err) {
    logger.error(`[admin-careers] status update failed: ${RecruitingComms.errorSummary(err)}`);
    res.status(500).json({ error: 'Failed to update application' });
  }
});

// Admin manual contact correction (e.g., typo in email or phone submitted on
// the web form or transcribed from a phone call). Keeps at least one reachable
// channel and records an audit note in status_history.
const EMAIL_SHAPE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.patch('/:id/contact', async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const name = typeof body.name === 'string' ? stripControlChars(body.name).slice(0, 120) : '';
    const phone = typeof body.phone === 'string' ? stripControlChars(body.phone).slice(0, 40) : '';
    const email = typeof body.email === 'string' ? stripControlChars(body.email).slice(0, 200) : '';
    const city = typeof body.city === 'string' ? stripControlChars(body.city).slice(0, 100) : '';

    if (!name) return res.status(400).json({ error: 'Applicant name is required.' });
    if (email && !EMAIL_SHAPE_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (!phone && !email) return res.status(400).json({ error: 'Provide at least a phone number or email address.' });

    const updated = await db.transaction(async (trx) => {
      const row = await trx('job_applications').where({ id: req.params.id }).forUpdate().first();
      if (!row) return null;
      const prev = contactSnapshotOf(row);
      const nextContact = {
        ...prev,
        name,
        phone: phone || null,
        email: email || null,
        city: city || null,
      };
      const history = Array.isArray(row.status_history) ? [...row.status_history] : [];
      history.push({
        from: row.status,
        to: row.status,
        note: 'Updated applicant contact details',
        by: req.technicianId,
        at: new Date().toISOString(),
      });
      const [saved] = await trx('job_applications')
        .where({ id: req.params.id })
        .update({
          contact_snapshot: JSON.stringify(nextContact),
          status_history: JSON.stringify(history),
          updated_at: new Date(),
        })
        .returning('*');
      return saved;
    });

    if (!updated) return res.status(404).json({ error: 'Not found' });
    return res.json({ application: await presentApplication(updated, req) });
  } catch (err) {
    logger.error(`[admin-careers] contact update failed: ${RecruitingComms.errorSummary(err)}`);
    return res.status(500).json({ error: 'Failed to update contact details' });
  }
});

router.patch('/:id/prehire-checks', async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const updated = await db.transaction(async (trx) => {
      const row = await trx('job_applications').where({ id: req.params.id }).forUpdate().first();
      if (!row) return null;
      const patch = applyPrehireCheckPatch(row.prehire_checks, body, { technicianId: req.technicianId });
      if (!patch.changed) return row;
      const history = Array.isArray(row.status_history) ? [...row.status_history] : [];
      if (patch.statusChanged) {
        history.push({ from: row.status, to: row.status, note: `Pre-hire check ${patch.entry.done ? 'completed' : 'unchecked'}: ${patch.label}`, by: req.technicianId, at: new Date().toISOString() });
      }
      const [saved] = await trx('job_applications').where({ id: req.params.id }).update({
        prehire_checks: JSON.stringify(patch.next),
        ...(patch.statusChanged ? { status_history: JSON.stringify(history) } : {}),
        updated_at: new Date(),
      }).returning('*');
      return saved;
    });
    if (!updated) return res.status(404).json({ error: 'Not found' });
    return res.json({ application: await presentApplication(updated, req) });
  } catch (err) {
    if (err && err.status === 400) return res.status(400).json({ error: err.message });
    logger.error(`[admin-careers] prehire-checks update failed: ${RecruitingComms.errorSummary(err)}`);
    return res.status(500).json({ error: 'Failed to update pre-hire check' });
  }
});

// Admin manual re-screen for an application left unscored (or after a prompt update).
router.post('/:id/rescreen', async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const row = await db('job_applications').where({ id: req.params.id }).first('id');
    if (!row) return res.status(404).json({ error: 'Not found' });
    const { screenJobApplication } = require('../services/job-application-screen');
    const screen = await screenJobApplication(req.params.id, db, { bypassCap: true });
    if (!screen) return res.status(502).json({ error: 'Could not complete AI screening right now. Please try again.' });
    const fresh = await db('job_applications').where({ id: req.params.id }).first();
    return res.json({ application: await presentApplication(fresh, req), screen });
  } catch (err) {
    logger.error(`[admin-careers] rescreen failed: ${RecruitingComms.errorSummary(err)}`);
    return res.status(500).json({ error: 'Failed to run AI screening' });
  }
});

// --- Job offers (GATE_JOB_OFFERS) ------------------------------------------
// Dark: every offer endpoint answers 404 { enabled: false } before any database work. send / withdraw / revise / checklist
// belong to the owner account (ibFullAccess, the check requireFullAccess uses); the read, the
// draft save and the signed copy stay open to any admin. The offer token itself never rides in a response: only
// the computed offer URL does, and only on the admin shape.
router.use('/:id/offer', (req, res, next) => {
  if (!isEnabled('jobOffers')) return res.status(404).json({ enabled: false });
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
  next();
});
router.param('offerId', (req, res, next, offerId) => {
  if (!UUID_RE.test(offerId)) return res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
  next();
});

// Owner-account only (the same predicate as requireFullAccess), answering with a code the page reads.
function requireOwnerAccount(req, res, next) {
  if (!ibFullAccess(req)) return res.status(403).json({ error: 'This action is limited to the owner account.', code: 'OWNER_ONLY' });
  next();
}

function offerActor(req) {
  return { id: req.technicianId, name: (req.technician && req.technician.name) || null, ownerAccount: ibFullAccess(req) };
}

// One answer for every offer handler: the service's own refusals carry status, code and detail; anything else is a 500.
function offerHandler(label, work) {
  return async (req, res) => {
    try {
      return res.json(await work(req));
    } catch (err) {
      if (err instanceof JobOffers.OfferError) {
        return res.status(err.status).json({ error: err.message, code: err.code, ...err.extra });
      }
      logger.error(`[admin-careers] offer ${label} failed: ${RecruitingComms.errorSummary(err)}`);
      return res.status(500).json({ error: 'Failed to update the offer' });
    }
  };
}

// viewer.ownerActions: whether this login passes the owner-only check Send / Withdraw / Revise use (the page hides
// those buttons from other admins; the server still refuses them).
router.get('/:id/offer', offerHandler('read', async (req) => ({
  ...(await JobOffers.adminPanel(req.params.id, offerActor(req))),
  viewer: { ownerActions: ibFullAccess(req) },
})));

router.post('/:id/offer', offerHandler('save', async (req) => ({
  offer: await JobOffers.saveDraft(req.params.id, req.body && typeof req.body === 'object' ? req.body : {}, offerActor(req)),
})));

router.post('/:id/offer/:offerId/send', requireOwnerAccount, offerHandler('send', (req) => JobOffers.sendOffer(
  req.params.id, req.params.offerId, offerActor(req), req.body && req.body.draftHash, undefined, { expectedOut: req.body && req.body.expectedOut },
)));

router.post('/:id/offer/:offerId/withdraw', requireOwnerAccount, offerHandler('withdraw', async (req) => ({
  offer: await JobOffers.withdrawOffer(req.params.id, req.params.offerId, offerActor(req), {
    expectedStatus: req.body && req.body.expectedStatus, draftHash: req.body && req.body.draftHash,
  }),
})));

router.post('/:id/offer/:offerId/revise', requireOwnerAccount, offerHandler('revise', async (req) => ({
  offer: await JobOffers.reviseOffer(req.params.id, req.params.offerId, req.body && typeof req.body === 'object' ? req.body : {}, offerActor(req)),
})));

// One first-days item of a Hired application, marked done or not done again ({ done: true | false }).
router.post('/:id/offer/:offerId/checklist/:item', requireOwnerAccount, offerHandler('checklist', (req) => JobOffers.setChecklistItem(
  req.params.id, req.params.offerId, req.params.item, req.body && req.body.done, offerActor(req),
  { seenDoneAt: req.body && req.body.seenDoneAt },
)));

router.get('/:id/offer/:offerId/signed-copy', offerHandler('signed copy', (req) => JobOffers.signedCopy(req.params.id, req.params.offerId)));

module.exports = router;
