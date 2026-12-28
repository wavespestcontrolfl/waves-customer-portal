/**
 * /api/tech/line — the technician's own Twilio line, from the tech portal.
 *
 *   GET  /        → { line: { number, formatted, label }, canCall } or
 *                   { line: null } when the caller holds no line (gate off,
 *                   no assignment, not assignable) — the brief panel then
 *                   keeps its tel:/sms: links from the personal phone.
 *   POST /sms     → { scheduledServiceId, body, mediaAttachments?, replyToNoticeId? } —
 *                   words, photos (from /admin/communications/attach) or both. Texts the
 *                   visit's customer FROM the tech's line through
 *                   sendCustomerMessage (every guard applies: consent,
 *                   suppression, quiet hours — an operator entry point, so a
 *                   human's tap is not fenced as automation). The office sees
 *                   the thread on the line. replyToNoticeId (Reply on a Today
 *                   text card) must name the tech's own text card for this
 *                   visit whose sender is still the phone on file (409
 *                   REPLY_SENDER_CHANGED otherwise).
 *   POST /set-text → { scheduledServiceId, kind } — one of the fixed set texts
 *                   (services/tech-set-texts.js) to the visit's customer, the
 *                   same send path as /sms. Today's open visits only; one
 *                   duplicate check per visit and kind. GATE_TECH_SET_TEXTS.
 *   GET  /replies?scheduledServiceIds=a,b → the customer's answer to the
 *                   newest set text for that stop (all its visits), when it
 *                   clearly belongs to it.
 *   GET  /missed-calls → { calls } — unanswered calls and voicemails on the
 *                   caller's own number only (services/tech-line-calls.js).
 *   GET  /missed-calls/:id/voicemail → that voicemail's audio.
 *   POST /call    → { scheduledServiceId } — click-to-call through the shared
 *                   bridge (services/call-bridge.js): Twilio rings the tech's
 *                   cell first, they press 1, the customer is dialed with the
 *                   tech line as caller ID. Same press-1 shape the office uses.
 *
 * The customer is always derived from the VISIT (the tech's own route, or
 * any visit for an admin) — the client never supplies a phone number, so a
 * tech cannot reach an arbitrary number from a Waves line.
 */
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireTechOrAdmin } = require('../middleware/admin-auth');
const { techLineContext } = require('../services/tech-line');
const { listOwnMissedCalls, ownVoicemailUrl } = require('../services/tech-line-calls');
const { fetchTwilioRecording } = require('../utils/twilio-recording-url');
const { placeBridgeCall, activeBridgeCall } = require('../services/call-bridge');
const crypto = require('crypto');
const { normalizeGsmPunctuation } = require('../services/messaging/gsm-normalize');
const { alertTwilioFailure } = require('../services/twilio-failure-alerts');
const featureGates = require('../config/feature-gates');
const { isEnabled } = featureGates;
const { setTextOptions, setTextReply, setTextReplyForOnSite } = require('../services/tech-set-texts');
const {
  UUID_RE, publicLine, visitCustomer, visitTarget, resolveReplyNoticeTarget, claimSend, releaseClaim, sendClaimedText, sendSetText,
} = require('../services/tech-line-texts');
const { technicianVisitRowInScope } = require('../services/technician-visit-scope');
const { resolveVisitContact } = require('../services/onsite-contact');
const { resolveStaffTextMedia } = require('../services/sms-media');

router.use(adminAuthenticate, requireTechOrAdmin);

const MAX_TEXT_CHARS = 600;
// The claim key hashes the body AS SENT — sendCustomerMessage GSM-normalizes
// a plain customer SMS — so two submits of the same text share one key.
function sentBodyHash(body) {
  return crypto.createHash('sha256').update(normalizeGsmPunctuation(body), 'utf8').digest('hex');
}


// A provider / DB error here can carry the customer's phone and the message
// body in its text (a knex message binds them). Log the code only and hand
// the error middleware — which logs err.message verbatim — a clean one.
function sanitized(err, label) {
  const code = String((err && (err.code || err.name)) || 'error');
  logger.error(`[tech-line] ${label} failed (${code})`);
  const safe = new Error(`Tech line ${label} failed`);
  safe.isOperational = true;
  safe.statusCode = 500;
  safe.code = code;
  return safe;
}

// Strict lookups: a DB failure must never read as "no line" — the client
// would show the personal-phone links (GET) or the tech would be told they
// hold no line (sends). GET answers 503 so the client keeps its unknown
// state; the send routes fall through to their sanitized 500.
router.get('/', async (req, res) => {
  try {
    const ctx = await techLineContext(req.technicianId, { strict: true });
    if (!ctx) return res.json({ line: null });
    res.json({
      line: publicLine(ctx),
      canCall: Boolean(ctx.cell),
      ...(featureGates.techSetTextsLive() ? { setTexts: setTextOptions() } : {}),
    });
  } catch (err) {
    logger.error(`[tech-line] line lookup failed (${String(err?.code || err?.name || 'error')})`);
    res.status(503).json({ error: 'Your line could not be checked', code: 'LINE_LOOKUP_FAILED' });
  }
});

router.get('/missed-calls', async (req, res) => {
  try {
    const ctx = await techLineContext(req.technicianId, { strict: true });
    res.json({ calls: ctx ? await listOwnMissedCalls(req, ctx.line.number) : [] });
  } catch (err) {
    logger.error(`[tech-line] missed calls failed (${String(err?.code || err?.name || 'error')})`);
    res.status(503).json({ error: 'Your missed calls could not be loaded', code: 'MISSED_CALLS_FAILED' });
  }
});

router.get('/missed-calls/:id/voicemail', async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Voicemail not found' });
    const ctx = await techLineContext(req.technicianId, { strict: true });
    const stored = ctx && await ownVoicemailUrl(req, ctx.line.number, req.params.id);
    if (!stored) return res.status(404).json({ error: 'Voicemail not found' });
    const audio = await fetchTwilioRecording(stored);
    if (!audio) return res.status(502).json({ error: 'The voicemail could not be loaded' });
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(audio);
  } catch (err) {
    logger.error(`[tech-line] voicemail failed (${String(err?.code || err?.name || 'error')})`);
    return res.status(500).json({ error: 'The voicemail could not be loaded' });
  }
});

const resolveSmsRouteTarget = (req) => (req.body?.replyToNoticeId != null
  ? resolveReplyNoticeTarget(req, req.body.replyToNoticeId, req.body?.scheduledServiceId)
  : visitTarget(req, req.body?.scheduledServiceId, req.body?.target));
// The photos are part of the text: two photo-only texts are not one double submit.
const smsClaimKey = (target, body, media) => {
  const hash = sentBodyHash([body, ...media.map((m) => m.key)].join('\n'));
  return target.target === 'onsite' ? `tech-line-text:onsite:${target.visit.id}:${hash}` : `tech-line-text:${target.customer.id}:${hash}`;
};
const bridgeConflictQuery = (target, lineNumber) => (target.target === 'onsite'
  ? { source: 'tech-click', toPhone: target.to, fromPhone: lineNumber }
  : { source: 'tech-click', customerId: target.customer.id, fromPhone: lineNumber });
const errorJson = (target) => (target.code ? { error: target.error, code: target.code } : { error: target.error });
const callClaimError = (target) => `A call to this ${target.target === 'onsite' ? 'on-site contact' : 'customer'} was just started from your line — try again in a minute`;

async function lookupOnSiteReplies(req, ids, lineNumber) {
  const visits = [];
  for (const id of ids) {
    if (!UUID_RE.test(id)) return { status: 400, json: { error: 'scheduledServiceIds is required' } };
    const svc = await db('scheduled_services').where({ id }).first('id', 'customer_id', 'technician_id', 'status', 'scheduled_date');
    if (!svc) return { status: 404, json: { error: 'Visit not found' } };
    if (!technicianVisitRowInScope(req, svc)) return { status: 403, json: { error: 'Not assigned to this visit' } };
    visits.push(svc);
  }
  if (visits.some((v) => v.customer_id !== visits[0].customer_id)) return { status: 400, json: { error: "Those visits are not one customer's stop" } };
  const rows = await db('visit_onsite_contacts').whereIn('scheduled_service_id', ids).select('scheduled_service_id', 'phone_key');
  const primary = rows.find((r) => String(r.scheduled_service_id) === String(ids[0])) || rows[0];
  if (!primary) return { status: 200, json: { setText: null, reply: null, ambiguous: false } };
  const resolved = await resolveVisitContact(db, { scheduledServiceId: primary.scheduled_service_id, target: 'onsite' });
  if (resolved.error) return { status: 200, json: { setText: null, reply: null, ambiguous: false } };
  const matchingVisitIds = rows.filter((r) => r.phone_key === resolved.phoneKey).map((r) => String(r.scheduled_service_id));
  return { status: 200, json: await setTextReplyForOnSite(db, { onsitePhone: resolved.phone, lineNumber, visitIds: matchingVisitIds, role: req.techRole }) };
}

function bridgeCallPayload({ req, ctx, target }) {
  const base = { to: target.to, bridgePhone: ctx.cell, from: ctx.line.number, source: 'tech-click', adminUserId: req.technicianId };
  if (target.target === 'onsite') {
    return {
      ...base, customer: null, leadName: target.name,
      metadata: {
        scheduledServiceId: target.visit.id, onSiteVisitId: target.visit.id, onsiteContact: true,
        initiatingTechnicianId: req.technicianId, initiatingTechRole: req.techRole || 'technician',
        customer_link_override: { customer_id: null, reason: 'visit_onsite_contact' },
      },
    };
  }
  const leadName = [target.customer.first_name, target.customer.last_name].filter(Boolean).join(' ').trim();
  return { ...base, customer: target.customer, leadName, metadata: { scheduledServiceId: target.visit.id } };
}

router.post('/sms', async (req, res, next) => {
  try {
    const body = String(req.body?.body || '').trim();
    const photos = await resolveStaffTextMedia(req.body);
    if (photos.error) return res.status(photos.status).json({ error: photos.error });
    if (!body && !photos.media.length) return res.status(400).json({ error: 'Message or photo is required' });
    if (body.length > MAX_TEXT_CHARS) return res.status(400).json({ error: `Message must be ${MAX_TEXT_CHARS} characters or fewer` });
    const ctx = await techLineContext(req.technicianId, { strict: true });
    if (!ctx) return res.status(409).json({ error: 'You have no tech line assigned', code: 'NO_TECH_LINE' });
    const target = await resolveSmsRouteTarget(req);
    if (target.error) return res.status(target.status).json({ error: target.error, ...(target.code ? { code: target.code } : {}) });

    const out = await sendClaimedText({ actor: req, ctx, target, body, claimKey: smsClaimKey(target, body, photos.media), metadata: photos.media.length ? photos.metadata : null });
    res.status(out.status).json(out.json);
  } catch (err) { next(sanitized(err, 'text')); }
});

// A set text (services/tech-line-texts.js sendSetText): fixed wording, one
// duplicate claim per visit and kind.
router.post('/set-text', async (req, res, next) => {
  try {
    const out = await sendSetText({
      actor: req, scheduledServiceId: req.body?.scheduledServiceId, kind: String(req.body?.kind || ''), target: req.body?.target,
    });
    res.status(out.status).json(out.json);
  } catch (err) { next(sanitized(err, 'set text')); }
});

// The Visit Brief's Last reply card. Read-only; the tech's own line only.
// A grouped stop sends all its visit ids: the member the panel leads with
// changes as members finish, and a set text sent for any of them is the
// stop's. Every id must be in the caller's scope and the same customer's.
const MAX_STOP_VISITS = 6;
async function lookupCustomerReplies(req, ids, lineNumber) {
  const targets = [];
  for (const id of ids) {
    const target = await visitCustomer(req, id);
    if (target.error) return { status: target.status, json: { error: target.error } };
    targets.push(target);
  }
  if (targets.some((t) => t.customer.id !== targets[0].customer.id)) return { status: 400, json: { error: "Those visits are not one customer's stop" } };
  return { status: 200, json: await setTextReply(db, { customerId: targets[0].customer.id, customerPhone: targets[0].to, lineNumber, visitIds: ids, role: req.techRole }) };
}

async function validateCallPrerequisites(req) {
  if (!isEnabled('twilioVoice')) return { status: 409, json: { error: 'Voice calling is disabled', code: 'VOICE_GATE_OFF' } };
  const ctx = await techLineContext(req.technicianId, { strict: true });
  if (!ctx) return { status: 409, json: { error: 'You have no tech line assigned', code: 'NO_TECH_LINE' } };
  if (!ctx.cell) return { status: 409, json: { error: 'Your staff profile needs your cell number before calls can bridge to you', code: 'NO_CELL' } };
  const target = await visitTarget(req, req.body?.scheduledServiceId, req.body?.target);
  if (target.error) return { status: target.status, json: errorJson(target) };
  return { ctx, target };
}

router.get('/replies', async (req, res, next) => {
  try {
    if (!featureGates.techSetTextsLive()) return res.status(404).json({ error: 'Not found' });
    const ids = [...new Set(String(req.query?.scheduledServiceIds || '').split(',').map((id) => id.trim()).filter(Boolean))];
    if (!ids.length || ids.length > MAX_STOP_VISITS) return res.status(400).json({ error: 'scheduledServiceIds is required' });
    const targetKind = req.query?.target;
    if (targetKind && targetKind !== 'customer' && targetKind !== 'onsite') {
      return res.status(400).json({ error: 'Invalid contact target' });
    }
    const ctx = await techLineContext(req.technicianId, { strict: true });
    if (!ctx) return res.status(409).json({ error: 'You have no tech line assigned', code: 'NO_TECH_LINE' });
    const out = targetKind === 'onsite'
      ? await lookupOnSiteReplies(req, ids, ctx.line.number)
      : await lookupCustomerReplies(req, ids, ctx.line.number);
    res.status(out.status).json(out.json);
  } catch (err) { next(sanitized(err, 'reply lookup')); }
});

// A bridge whose call_log row is not yet inserted is invisible to
// activeBridgeCall, so the row check alone is a race between two taps; the
// claim closes it for the insert's window.
const BRIDGE_CLAIM_WINDOW = '1 minute';

router.post('/call', async (req, res, next) => {
  try {
    const pre = await validateCallPrerequisites(req);
    if (pre.status) return res.status(pre.status).json(pre.json);
    const { ctx, target } = pre;

    if (await activeBridgeCall(bridgeConflictQuery(target, ctx.line.number))) {
      return res.status(409).json({ error: 'A call from your line is still ringing or connected', code: 'CALL_IN_FLIGHT' });
    }
    const claimKey = `tech-bridge:${ctx.line.number}`;
    if (!(await claimSend(claimKey, BRIDGE_CLAIM_WINDOW))) {
      return res.status(409).json({ error: callClaimError(target), code: 'CALL_IN_FLIGHT' });
    }

    let bridged;
    try {
      bridged = await placeBridgeCall(bridgeCallPayload({ req, ctx, target }));
    } catch (err) {
      // A definitive rejection placed no call: the claim goes back so the
      // tech can retry now. An AMBIGUOUS transport failure (the bridge
      // flags it) may have reached Twilio — the call can be ringing — so
      // the claim and the 'initiated' row stay (codex #4072 r16 P2).
      const ambiguous = Boolean(err.bridgeAmbiguous);
      if (!ambiguous) await releaseClaim(claimKey);
      if (err.code === 'TWILIO_NOT_CONFIGURED') return res.status(500).json({ error: 'Twilio not configured' });
      // Same deduplicated operator bell the admin bridge raises: a rejected
      // create never produces a status callback, so this is the only signal.
      void alertTwilioFailure({
        channel: 'voice', direction: 'outbound', phase: 'send_api', status: 'failed',
        errorMessage: err.message, from: ctx.line.number, to: ctx.cell, link: '/admin/communications',
      }).catch((alertErr) => logger.error(`[twilio-alerts] async notification failed: ${alertErr.message}`));
      if (ambiguous) {
        logger.warn(`[tech-line] bridge create ambiguous (${String(err.code || err.status || 'transport')}) for visit ${target.visit.id} — claim and row kept`);
        return res.status(409).json({ error: 'Twilio did not confirm the call — your phone may still ring. Wait a minute before trying again.', code: 'CALL_IN_FLIGHT', mayHaveStarted: true });
      }
      return next(sanitized(err, 'call'));
    }
    res.json({ success: true, callSid: bridged.callSid, callLogId: bridged.callLogId, from: publicLine(ctx) });
  } catch (err) { next(sanitized(err, 'call')); }
});

module.exports = router;
