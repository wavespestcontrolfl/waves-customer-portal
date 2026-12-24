/**
 * Photo assessments for a technician (owner 2026-12-23: "I think the analyze photos need to be for the tech as well").
 *
 * A technician may analyze photos a customer texted, and read the result, for a customer they may text
 * (tech-messages.js). They may send the report too, to a customer on their own route and only to the contact on file
 * ("He can send them and customers get them right away"). Every other route of routes/admin-photo-assessments.js stays
 * with the office: the list, the funnel, a visit's photos, links and edits. The copy a technician reads carries no
 * report link and no edits, so the screen offers none of them.
 */
const db = require('../models/db');
const { requireAdmin } = require('../middleware/admin-auth');
const { isTechnicianRequest, technicianServicesCustomer } = require('./technician-visit-scope');
const { mayMessageCustomer } = require('./tech-messages');
const { TYPE_KEYS, UUID_RE } = require('./photo-assessment-create');

const TECHNICIAN_ROUTE = {
  POST: new RegExp(`^/(${TYPE_KEYS.join('|')})(/[^/]+/send-report)?/?$`),
  GET: new RegExp(`^/(${TYPE_KEYS.join('|')})/[^/]+/?$`),
};

// Router guard, after requireTechOrAdmin: a technician reaches the routes above, everyone else needs an admin.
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

// Narrower than reading: a technician who may text every customer still sends reports only on their own route.
const maySendAssessment = async (req, row) => Boolean(row) && (!isTechnicianRequest(req)
  || (UUID_RE.test(String(row.customer_id || '')) && technicianServicesCustomer(req, row.customer_id)));

async function assessmentDetailFor(req, row, detail) {
  if (!isTechnicianRequest(req)) return detail;
  // A quote link opens the customer's estimate, so a technician's preview carries none.
  const { quote, ...preview } = detail.customer_preview || {};
  const canRelease = detail.assessment.can_release && await maySendAssessment(req, row);
  return { ...detail, customer_preview: detail.customer_preview && preview, assessment: { ...detail.assessment, can_release: canRelease, report_url: null }, lead: null, edits: null };
}

module.exports = { technicianAssessmentRoutes, assessmentRequestFor, mayReadAssessment, maySendAssessment, assessmentDetailFor };
