/**
 * Admin portal inbox (owner 2026-10-31, option A).
 *
 * Communications -> Portal tab: what customers asked for inside the customer
 * portal (chat hand-offs, service requests) and nobody answered. Owner-only,
 * like the Email / Calls / Triage tabs.
 *
 * Marking one item handled uses the existing routes
 * (PUT /api/ai/admin/escalations/:id, PATCH /api/admin/requests/:id).
 * "Close all older" closes the items older than 14 days and sends NOTHING to
 * a customer.
 */

const express = require('express');
const router = express.Router();
const Joi = require('joi');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const featureGates = require('../config/feature-gates');

// GATE_PORTAL_MESSAGES, read at call time; a test that mocks feature-gates without the reader reads off.
const portalMessagesLive = () => Boolean(featureGates.portalMessagesLive?.());
// GATE_PORTAL_ANSWER_TEXT, the same way: the reply form says an answer goes by text before staff press Send.
const answerByTextLive = () => Boolean(featureGates.portalAnswerTextLive?.());
const portalInbox = require('../services/portal-inbox');
const PortalMessages = require('../services/portal-messages');
const { isTechnicianRequest } = require('../services/technician-visit-scope');
const { officeMessagesAccess, bellRole, closedProfiles } = require('../services/tech-messages');
const { textForTechnician, HIDDEN_NOTE } = require('../services/tech-visit-texts');

// An admin, or a technician who may use office messages. A technician never sees an item with card or account details
// (services/portal-inbox.js), so one named by id is unknown to them.
router.use(adminAuthenticate, officeMessagesAccess);

async function officeItem(req, res, kind, id, options) {
  if (!isTechnicianRequest(req) || !(await portalInbox.isOfficeOnly(kind, id, options))) return false;
  res.status(404).json({ error: 'The office has this one.' });
  return true;
}

// An older message can carry card details: a technician reads a note in its place, without its photos.
function messageForTechnician(req, message) {
  const body = textForTechnician(message.body, req.techRole);
  return { ...message, body, ...(body === HIDDEN_NOTE ? { photos: [] } : {}) };
}

async function withClosedProfiles(req, list) {
  if (!isTechnicianRequest(req)) return list;
  const closed = await closedProfiles(req, [...list.items, ...list.olderItems].map((item) => item.customer.id));
  if (!closed.size) return list;
  const mark = (item) => (closed.has(String(item.customer.id)) ? { ...item, customer: { ...item.customer, profileClosed: true } } : item);
  return { ...list, items: list.items.map(mark), olderItems: list.olderItems.map(mark) };
}

// GET /api/admin/portal-inbox/summary -> { enabled, count } (open items, last 14 days)
router.get('/summary', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const counts = isTechnicianRequest(req) ? { count: (await portalInbox.listForTechnician()).total } : await portalInbox.summary();
    res.json({ enabled: true, replies: portalMessagesLive(), ...counts });
  } catch (err) { next(err); }
});

// GET /api/admin/portal-inbox -> { enabled, replies, answerByText, cutoff, items, olderItems, total, older: { chats, requests } }
// `items` = open, last 14 days; `olderItems` = open at or before the cutoff, listed one by one;
// `older` = their true totals.
router.get('/', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const list = isTechnicianRequest(req) ? await portalInbox.listForTechnician() : await portalInbox.list();
    res.json({ enabled: true, replies: portalMessagesLive(), answerByText: answerByTextLive(), ...await withClosedProfiles(req, list) });
  } catch (err) { next(err); }
});

// POST /api/admin/portal-inbox/close-older  { cutoff } -> { closed: { chats, requests } }
// One transaction. No email, no text. Alerts for the closed items are marked Done.
router.post('/close-older', requireAdmin, async (req, res, next) => {
  try {
    const parsed = portalInbox.parseCloseCutoff((req.body || {}).cutoff);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const closed = await portalInbox.closeOlder(parsed.cutoff, {
      technicianId: req.technicianId,
      role: req.techRole,
    });
    res.json({ closed });
  } catch (err) { next(err); }
});

// GATE_PORTAL_MESSAGES: POST /api/admin/portal-inbox/reply  { kind, id, body, requestId?, answerByText? }
//   -> { message, closed, notice } . Answers one item inside the customer's portal: the answer is saved in
// their portal thread, the item and its bells close, and the customer gets one notice (app push, else email; with
// GATE_PORTAL_ANSWER_TEXT on, one text with the answer, else email).
// `requestId` makes a retried click return the first answer instead of sending a second one. `answerByText` is the way
// the reply form showed (the list's answerByText; the form sends it only as true, and none is the push way); a new
// answer whose way changed since is refused (409 notice_way_changed), and the form shows the new way.
const replySchema = Joi.object({
  kind: Joi.string().valid('chat', 'request', 'message').required(),
  id: Joi.string().uuid().required(),
  body: Joi.string().allow('').max(PortalMessages.BODY_MAX * 2).required(),
  requestId: Joi.string().uuid().optional(),
  answerByText: Joi.boolean().strict().optional(),
});

router.post('/reply', async (req, res, next) => {
  if (!portalMessagesLive()) return res.status(404).json({ enabled: false });
  const { value, error } = replySchema.validate(req.body || {});
  if (error) return res.status(400).json({ error: error.details[0].message });
  try {
    if (await officeItem(req, res, value.kind, value.id, { answering: true })) return undefined;
    const result = await PortalMessages.staffReply({
      kind: value.kind,
      id: value.id,
      body: value.body,
      clientRequestId: value.requestId || null,
      shownByText: value.answerByText === true,
      actor: { technicianId: req.technicianId, role: bellRole(req) },
    });
    return res.json(result);
  } catch (err) {
    if (err instanceof PortalMessages.PortalMessageError) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

// GATE_PORTAL_MESSAGES: GET /api/admin/portal-inbox/messages/:id?before=ISO -> { messages, hasMore }
// The whole portal thread behind a message item (the item's text is a cut preview): the newest 50 messages,
// oldest first, every body whole. Read only.
const threadSchema = Joi.object({ before: Joi.date().iso().optional() });
router.get('/messages/:id', async (req, res, next) => {
  if (!portalMessagesLive()) return res.status(404).json({ enabled: false });
  if (Joi.string().uuid().validate(req.params.id).error) return res.status(400).json({ error: 'id must be a UUID' });
  const { value, error } = threadSchema.validate(req.query, { stripUnknown: true });
  if (error) return res.status(400).json({ error: error.details[0].message });
  try {
    res.set('Cache-Control', 'private, no-store');
    const thread = await PortalMessages.staffThread(req.params.id, { before: value.before ? value.before.toISOString() : null });
    res.json(isTechnicianRequest(req)
      ? { ...thread, messages: thread.messages.map((m) => messageForTechnician(req, m)) }
      : thread);
  } catch (err) {
    if (err instanceof PortalMessages.PortalMessageError) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

// GATE_PORTAL_MESSAGES: POST /api/admin/portal-inbox/messages/:id/handled { throughId } -> { handled, open }
// Mark handled on a customer's portal message item, through the newest customer message the screen showed (the
// item's throughId): the thread is stamped handled through it and its bells close when nothing is left open.
// Sends nothing. handled:false = an answer or another Mark handled got there first; open:true = the customer
// wrote again after throughId, so the item stays.
const handledSchema = Joi.object({ throughId: Joi.string().uuid().required() });
router.post('/messages/:id/handled', async (req, res, next) => {
  if (!portalMessagesLive()) return res.status(404).json({ enabled: false });
  if (Joi.string().uuid().validate(req.params.id).error) return res.status(400).json({ error: 'id must be a UUID' });
  const { error, value } = handledSchema.validate(req.body || {});
  if (error) return res.status(400).json({ error: error.message });
  try {
    if (await officeItem(req, res, 'message', req.params.id)) return undefined;
    const result = await portalInbox.markMessageHandled(req.params.id, value.throughId, { technicianId: req.technicianId, role: bellRole(req) });
    if (!result) return res.status(404).json({ error: 'This message is gone.' });
    return res.json(result);
  } catch (err) { next(err); }
});

module.exports = router;
