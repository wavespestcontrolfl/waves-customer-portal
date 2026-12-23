/**
 * Photo assessments for a technician (owner 2026-12-23: "I think the analyze photos need to be for the tech as well").
 *
 * A technician may analyze photos a customer texted, and read the result, for a customer they may text
 * (tech-messages.js). Every other route of routes/admin-photo-assessments.js stays with the office: the list, the
 * funnel, a visit's photos, links, edits, and sending the report. The copy a technician reads carries no report link
 * and no edits, so the screen offers none of them.
 */
const db = require('../models/db');
const { requireAdmin } = require('../middleware/admin-auth');
const { isTechnicianRequest } = require('./technician-visit-scope');
const { mayMessageCustomer } = require('./tech-messages');
const { TYPE_KEYS, UUID_RE } = require('./photo-assessment-create');

const TECHNICIAN_ROUTE = {
  POST: new RegExp(`^/(${TYPE_KEYS.join('|')})/?$`),
  GET: new RegExp(`^/(${TYPE_KEYS.join('|')})/[^/]+/?$`),
};

// Router guard, after requireTechOrAdmin: a technician reaches the two routes above, everyone else needs an admin.
function technicianAssessmentRoutes(req, res, next) {
  if (isTechnicianRequest(req) && TECHNICIAN_ROUTE[req.method]?.test(req.path)) return next();
  return requireAdmin(req, res, next);
}

async function mayUseCustomer(req, customerId) {
  return UUID_RE.test(String(customerId || '')) && mayMessageCustomer(req, customerId);
}

// The customers of the picked texts' own conversations, null for a text on no customer's record.
async function messageCustomerIds(messageIds) {
  const rows = await db('messages').leftJoin('conversations', 'conversations.id', 'messages.conversation_id')
    .whereIn('messages.id', messageIds).select('messages.id', 'conversations.customer_id');
  const byId = new Map(rows.map((row) => [String(row.id), row.customer_id]));
  return [...new Set(messageIds.map((id) => byId.get(String(id)) || null))];
}

// What this login may ask to have analyzed: { body }, or { error, status } before a photo is read or paid for.
async function assessmentRequestFor(req) {
  const body = req.body || {};
  if (!isTechnicianRequest(req)) return { body };
  const { message_photos: photos, customer_id: customerId, note } = body;
  const ids = Array.isArray(photos) ? photos.map((photo) => String(photo?.message_id || '')) : [];
  if (!ids.length || !ids.every((id) => UUID_RE.test(id))) return { error: 'You can analyze photos a customer texted.', status: 403 };
  const owners = await messageCustomerIds(ids);
  for (const id of customerId ? [customerId, ...owners] : owners) {
    if (!(await mayUseCustomer(req, id))) return { error: 'Customer not found', status: 404 };
  }
  return { body: { message_photos: photos, customer_id: customerId, note } };
}

// `row` is undefined for an assessment that does not exist.
const mayReadAssessment = async (req, row) => Boolean(row) && (!isTechnicianRequest(req) || mayUseCustomer(req, row.customer_id));

function assessmentDetailFor(req, detail) {
  if (!isTechnicianRequest(req)) return detail;
  return { ...detail, assessment: { ...detail.assessment, can_release: false, can_text_report: false, report_url: null }, lead: null, edits: null };
}

module.exports = { technicianAssessmentRoutes, assessmentRequestFor, mayReadAssessment, assessmentDetailFor };
