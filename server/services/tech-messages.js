/**
 * Messages for a technician (owner 2026-12-22: "Even the communications need to be mirrored by the admin
 * section. Obviously, some areas would be gated, but not many. We want to give him full autonomy.").
 *
 * A technician whose Team tab switch "Can use office messages" is on (technicians.can_use_office_messages, off for
 * everyone) works Messages the way the office does: texts with every customer and unknown number, calls and their
 * recordings, calling back from the Waves line, voicemail, the Portal tab, the Queue and every call promise. With the
 * switch off nothing here changes what a technician gets: texts with customers on their own route, and no calls.
 *
 * Closed to every technician, switch on or off: texts about bills and payments, job applicants, company email,
 * templates, automations, call routing, blocking a number, exports. Those routes keep requireAdmin or their filter.
 */
const db = require('../models/db');
const { isTechnicianRequest, technicianServicesCustomer, technicianCustomerIdsSubquery } = require('./technician-visit-scope');
const { OPEN_APPLICATION_STATUSES } = require('../utils/recruiting-thread-scope');

const readsAllMessages = (req) => isTechnicianRequest(req) && req.technician?.can_use_office_messages === true;
// A technician held to the customers on their own route.
const ownRouteOnly = (req) => isTechnicianRequest(req) && !readsAllMessages(req);

// Route guard in place of requireAdmin: an admin, or a technician with the switch on.
function officeMessagesAccess(req, res, next) {
  if (readsAllMessages(req)) return next();
  return require('../middleware/admin-auth').requireAdmin(req, res, next);
}

// The admin bells of work this technician may finish are the office's, so they close as the office closes them.
const bellRole = (req) => (readsAllMessages(req) ? 'admin' : req.techRole);

async function mayMessageCustomer(req, customerId) {
  if (!readsAllMessages(req)) return technicianServicesCustomer(req, customerId);
  return Boolean(await db('customers').where({ id: customerId }).whereNull('deleted_at').first('id'));
}

// Of these customers, the ones whose profile this login cannot open (Customer 360 stays on the technician's own
// route), so a screen shows the name without a link that would answer "not found".
async function closedProfiles(req, customerIds) {
  const ids = [...new Set((customerIds || []).filter(Boolean).map(String))];
  if (!readsAllMessages(req) || !ids.length) return new Set();
  const open = await db('customers').whereIn('id', ids).whereIn('id', technicianCustomerIdsSubquery(req, db)).select('id');
  const own = new Set(open.map((row) => String(row.id)));
  return new Set(ids.filter((id) => !own.has(id)));
}

// After this technician's reply: the texts of `target` it may mark read, and whether the thread keeps its pin because
// a recent text they are not shown may be why the office pinned it.
async function clearedByReply(dbi, target) {
  const { messageIds, peerMessageIds = [] } = target;
  const { isRecruitingMessageType } = require('../utils/recruiting-thread-scope');
  const { isTechnicianHiddenBillingMessage } = require('./tech-visit-texts');
  const { OFFICE_NEEDS_REPLY_READ_MAX_DAYS } = require('./sms-pending-conversations');
  const rows = peerMessageIds.length ? await dbi('messages').whereIn('id', peerMessageIds).select('id', 'created_at', 'body', 'message_type', 'metadata') : [];
  const hidden = rows.filter((row) => isRecruitingMessageType(row.message_type) || isTechnicianHiddenBillingMessage(row));
  const hiddenIds = new Set(hidden.map((row) => row.id));
  const since = Date.now() - OFFICE_NEEDS_REPLY_READ_MAX_DAYS * 86400000;
  return { ...target, messageIds: messageIds.filter((id) => !hiddenIds.has(id)), keepPin: hidden.some((row) => new Date(row.created_at) >= since) };
}

const LAST10_SQL = (column) => `right(regexp_replace(COALESCE(${column}, ''), '[^0-9]', '', 'g'), 10)`;

// A call with an open job applicant who is no customer is the owner's (utils/recruiting-thread-scope.js has the same
// rule for texts). `alias` is call_log's name in the query.
function hideApplicantCalls(query, req, alias = 'cl') {
  if (!isTechnicianRequest(req)) return query;
  return query.where(function customerOrNoApplicant() {
    this.whereNotNull(`${alias}.customer_id`).orWhereNotExists(function applicant() {
      this.select(1).from('job_applications as ja')
        .whereIn('ja.status', OPEN_APPLICATION_STATUSES)
        .whereRaw(`length(${LAST10_SQL("ja.contact_snapshot->>'phone'")}) = 10`)
        .whereRaw(`${LAST10_SQL("ja.contact_snapshot->>'phone'")} IN (${LAST10_SQL(`${alias}.from_phone`)}, ${LAST10_SQL(`${alias}.to_phone`)})`);
    });
  });
}

// One call by its id or recording id: may this login open it?
async function mayOpenCall(req, where) {
  if (!isTechnicianRequest(req)) return true;
  return Boolean(await hideApplicantCalls(db('call_log as cl').where(where), req).first('cl.id'));
}

// Of these calls, the ones with a job applicant.
async function closedCallIds(callIds) {
  const ids = [...new Set((callIds || []).filter(Boolean).map(String))];
  if (!ids.length) return new Set();
  const open = await hideApplicantCalls(db('call_log as cl').whereIn('cl.id', ids), { techRole: 'technician' }).pluck('cl.id');
  const shown = new Set(open.map(String));
  return new Set(ids.filter((id) => !shown.has(id)));
}

// Does one of these inbound texts still wait on the office? Unread does. A read one does while the inbox's Needs-reply
// list would hold it, so a reminder is no answer, and Done or a real reply is. The list keeps a person's newest text,
// so each is asked for on its own, as of the moment it came in.
async function anyStillWaiting(texts) {
  if (texts.some((text) => !text.is_read)) return true;
  const { loadPendingSmsConversations, openInboxRows, OFFICE_NEEDS_REPLY_READ_MAX_DAYS: maxReadAgeDays } = require('./sms-pending-conversations');
  const oldest = Date.now() - maxReadAgeDays * 86400000;
  const recent = texts.filter((text) => new Date(text.created_at) >= oldest).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  for (const text of recent) {
    const at = new Date(text.created_at).getTime(); // whole milliseconds: the stored time can be a part of one later
    const pending = await loadPendingSmsConversations({ since: new Date(at), cutoff: new Date(at + 1), includeInboxState: true, includeCustomer: false });
    if (openInboxRows(pending, { maxReadAgeDays }).some((row) => row.id === text.id)) return true;
  }
  return false;
}

// What the call list draws from a call's metadata. The rest (how staff sounded, the lead record, review marks) is not sent.
const CALL_METADATA = ['preconnect_screen', 'live_transcription', 'relay_handoff', 'bridgeCallerId', 'customerPhone', 'leadPhone',
  'lead_phone', 'customerNumber', 'customer_number', 'phone'];
function callMetadata(raw) {
  let metadata = raw;
  if (typeof raw === 'string') { try { metadata = JSON.parse(raw); } catch { metadata = null; } }
  const visit = metadata?.scheduled_service_id || metadata?.auto_booking?.scheduled_service_id;
  return {
    ...Object.fromEntries(CALL_METADATA.filter((key) => metadata?.[key] !== undefined).map((key) => [key, metadata[key]])),
    ...(visit ? { scheduled_service_id: visit } : {}),
  };
}

// The call list without what only an admin works: the routing review, the lead record, the bills of the visits it led
// to, and the provider's call id that Process and Reprocess need. Profiles this login cannot open are marked.
async function callsForLogin(req, calls) {
  if (!isTechnicianRequest(req)) return calls;
  const closed = await closedProfiles(req, calls.map((call) => call.customer_id));
  return calls.map(({ twilio_call_sid, related_lead, ...call }) => ({
    ...call, metadata: callMetadata(call.metadata), routeDecision: null, routeFeedback: null,
    ...(call.related_visits ? { related_visits: call.related_visits.map((visit) => ({ ...visit, invoices: [] })) } : {}),
    ...(closed.has(String(call.customer_id)) ? { profile_closed: true } : {}),
  }));
}

// A call's details without what was billed after it or how staff sounded on it.
function callDetailsForLogin(req, intelligence) {
  if (!isTechnicianRequest(req)) return intelligence;
  const { outcomes } = intelligence;
  return {
    ...intelligence, sound_check: null, sound_check_recovery: null,
    outcomes: outcomes && { ...outcomes, invoices: [], revenue_cents: 0 },
  };
}

// The follow-up list shows who to answer. Quoted amounts and email addresses stay with the office.
async function followUpsForLogin(req, queue) {
  if (!isTechnicianRequest(req)) return queue;
  const lists = [queue.hotClicks, queue.staleDrafts, queue.quietCallers].map((list) => list || []);
  const closed = await closedProfiles(req, lists.flat().map((row) => row.customerId));
  const [hotClicks, staleDrafts, quietCallers] = lists.map((list) => list
    .map(({ quotedAmount, email, ...row }) => ({ ...row, ...(closed.has(String(row.customerId)) ? { profileClosed: true } : {}) })));
  return { hotClicks, staleDrafts, quietCallers };
}

module.exports = {
  readsAllMessages, ownRouteOnly, officeMessagesAccess, bellRole, mayMessageCustomer, closedProfiles,
  hideApplicantCalls, mayOpenCall, closedCallIds, callsForLogin, callDetailsForLogin, followUpsForLogin, anyStillWaiting,
  clearedByReply,
};
