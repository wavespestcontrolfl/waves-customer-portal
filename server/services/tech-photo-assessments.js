/**
 * Photo assessments for a technician (owner 2026-12-23: "I think the analyze photos need to be for the tech as well").
 *
 * A technician may analyze photos a customer texted, and read the result, for a customer they may text
 * (tech-messages.js). They may send the report too, to a customer on their own route and only to the contact on file
 * ("He can send them and customers get them right away"). On their own Waves Assessment visit they build the lawn assessment
 * from its photos, the office's own analysis, once a visit (owner 2026-12-30: "Yes, they can"). Every other route of
 * routes/admin-photo-assessments.js stays with the office: the list, the funnel, links and edits. The copy a technician reads carries no
 * report link and no edits, so the screen offers none of them.
 */
const db = require('../models/db');
const { requireAdmin } = require('../middleware/admin-auth');
const { isTechnicianRequest, technicianCurrentVisitFilter, technicianServicesCustomer } = require('./technician-visit-scope');
const { mayMessageCustomer } = require('./tech-messages');
const { TYPE_KEYS, UUID_RE, builtFromVisit, loadAssessmentVisit } = require('./photo-assessment-create');

const TECHNICIAN_ROUTE = {
  POST: new RegExp(`^/(${TYPE_KEYS.join('|')})(/[^/]+/send-report)?/?$`),
  GET: new RegExp(`^/((${TYPE_KEYS.join('|')})/[^/]+|visit/[^/]+/photos)/?$`),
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

// An admin, or a technician whose own visit it is.
async function mayUseVisit(req, visitId) {
  if (!isTechnicianRequest(req)) return true;
  return UUID_RE.test(String(visitId || ''))
    && Boolean(await technicianCurrentVisitFilter(req, db('scheduled_services').where({ id: visitId })).first('id'));
}

// Build lawn assessment on a technician's own visit. Each build is paid for, so a visit that has one is refused.
async function visitBuildFor(req) {
  const { visit_photos: photos, note, photos: sent, message_photos: texted } = req.body;
  if (req.params.type !== 'lawn') return { error: 'You can build a lawn assessment.', status: 403 };
  if (!await mayUseVisit(req, photos?.scheduled_service_id)) return { error: 'Visit not found', status: 404 };
  const loaded = await loadAssessmentVisit(photos.scheduled_service_id);
  if (loaded.error) return loaded;
  if (!['on_site', 'completed'].includes(loaded.visit.status)) return { error: 'Start the visit first.', status: 409 };
  if ((await builtFromVisit(loaded.visit)).length) return { error: 'This visit already has an assessment. Close this and open it again to review it.', status: 409 };
  return { body: { visit_photos: photos, note, photos: sent, message_photos: texted }, photoCards: true };
}

// One build of a visit at a time, whoever taps: each is paid for, and a finished one is all `builtFromVisit` can see. The lock
// is held until the build is saved or fails, so the next tap finds it.
const oneBuildAtATime = (visitId, build) => db.transaction(async (trx) => {
  const { rows } = await trx.raw('SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?::text)) AS free', ['visit-assessment-build', String(visitId).toLowerCase()]);
  return rows[0].free ? build() : { error: 'This visit is being built right now. Give it a minute, then open it again.', status: 409 };
});

// `photoCards`: the photo card analysis of a lawn (GATE_LAWN_ASSESSMENT_CARDS), for the office and for a visit's build; photos a
// technician picks from a customer's texts keep the standard one.
// What this login may ask to have analyzed: { body }, or { error, status } before a photo is read or paid for.
async function assessmentRequestFor(req) {
  const body = req.body || {};
  if (!isTechnicianRequest(req)) return { body, photoCards: true };
  if (body.visit_photos != null) return visitBuildFor(req);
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
  const canRelease = detail.assessment.can_release && await maySendAssessment(req, row);
  return { ...detail, assessment: { ...detail.assessment, can_release: canRelease, report_url: null }, lead: null, edits: null };
}

module.exports = { technicianAssessmentRoutes, mayUseVisit, oneBuildAtATime, assessmentRequestFor, mayReadAssessment, maySendAssessment, assessmentDetailFor };
