'use strict';

/**
 * Second-contact requests (owner 2026-12-21, the "Customer info" card on a visit).
 *
 * A technician on their own live visit may ASK for a second contact. The ask is a row in customer_contact_requests and an
 * admin bell; the customers.service_contact* slots are written only when an admin approves. Approval runs the same preview
 * and the same save as the Intelligence Bar's contact card (intelligence-bar/service-contact-tools.js), so the field
 * checks, the duplicate checks and the "what this does" lines are that card's own. The request is marked approved, and its
 * bell closed, INSIDE that save's transaction on the locked customer row: both happen or neither does.
 *
 * Nothing here texts, emails or calls anyone. An approved EMAIL does start getting visit emails with no consent step, so
 * it is saved only when the admin ticks it. Approval never grants app sign-in: the account holder confirms that in the app.
 */
const { validate: isUuid } = require('uuid');
const { createHash } = require('crypto');
const Scope = require('./technician-visit-scope');
const Contact = require('./customer-contact');
const { contactLoginLive } = require('../config/feature-gates');
const { executeServiceContactTool, lockedPlanCheck } = require('./intelligence-bar/service-contact-tools');
const { closeAdminAlertKeys } = require('./admin-alert-episodes');
const { raiseAdminAlert, cutAtWord } = require('./admin-alert-compose');
const { recordAuditEvent } = require('./audit-log');
const { refuse, scopedVisit, visitRefusal } = require('./visit-customer-info');

const TABLE = 'customer_contact_requests';
const TOOL = 'set_customer_service_contact';
const COLUMNS = ['id', 'customer_id', 'name', 'phone', 'email', 'relationship', 'requested_by', 'created_at'];
const SLOTS = ['service_contact', 'service_contact2', 'service_contact3'];
const alertKey = (id) => `contact-request:${id}`;
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const phoneKey = (value) => text(value).replace(/\D/g, '').slice(-10);
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
const customerName = (c) => [c?.first_name, c?.last_name].map(text).filter(Boolean).join(' ') || text(c?.company_name) || 'A customer';
const CLOSED = 'This request was already handled. Reload to see what is on file.';
const FINISHED = 'This visit is finished, so a contact can no longer be added from it.';
// What a technician is told, without naming who already holds the phone or email.
const TECH_REFUSALS = {
  already_on_account: 'That phone or email is already on this account.',
  slots_full: 'This account already has three contacts. Ask the office.',
};

const openRequest = (conn, where) => conn(TABLE).where({ ...where, status: 'open' }).first(COLUMNS);
const liveCustomer = (conn, id) => conn('customers').where({ id }).whereNull('deleted_at');

/** The one way a request leaves `open`. Closes its bell in the same transaction; keeps phone and email only on approval. */
async function closeRequests(trx, where, status, { actorId = null, resolution }) {
  const rows = await trx(TABLE).where({ ...where, status: 'open' }).update({
    status, decided_by: actorId, decided_at: trx.fn.now(), updated_at: trx.fn.now(), ...(status === 'approved' ? {} : { phone: null, email: null }),
  }).returning(['id', 'customer_id']);
  if (rows.length) await closeAdminAlertKeys(trx, rows.map(({ id }) => alertKey(id)), status, { resolution });
  return rows;
}

const audit = (trx, req, action, row, extra = {}) => recordAuditEvent({
  trx,
  critical: true,
  actor_type: Scope.isTechnicianRequest(req) ? 'technician' : 'admin',
  actor_id: req.technicianId || null,
  action: `customer.contact_request.${action}`,
  resource_type: 'customer',
  resource_id: row.customer_id,
  // Ids only: never the person's name, phone or email.
  metadata: { request_id: row.id, ...extra },
  ip_address: req.ip,
  user_agent: req.get('user-agent') || null,
});

// ── On a visit (the assigned technician, or an admin) ───────────

const slotsOf = (customer) => SLOTS
  .map((s) => ({ name: text(customer[`${s}_name`]), relationship: text(customer[`${s}_role`]), phone: text(customer[`${s}_phone`]), email: text(customer[`${s}_email`]) }))
  .filter((c) => c.name || c.phone || c.email);
const publicRequest = ({ id, name, relationship, phone, email }, { mine, full }) => ({ id, name, relationship, mine, ...(full ? { phone, email } : {}) });

/** The contacts on file and the open request. A technician sees names and relationships, and details only of their own ask. */
async function readVisitContacts(conn, req, visitId) {
  const visit = await scopedVisit(conn, req, visitId);
  if (!visit) throw visitRefusal(req);
  const isTech = Scope.isTechnicianRequest(req);
  const customer = visit.customer_id && await liveCustomer(conn, visit.customer_id)
    .first(['id', ...SLOTS.flatMap((s) => ['name', 'phone', 'email', 'role'].map((part) => `${s}_${part}`))]);
  if (!customer) return { customerId: null, contacts: [], request: null, canAsk: false, canDecide: false };
  const contacts = slotsOf(customer);
  const row = await openRequest(conn, { customer_id: customer.id });
  const mine = !!row && String(row.requested_by || '') === String(req.technicianId || '-');
  const still = await scopedVisit(conn, req, visitId);
  if (!still || String(still.customer_id) !== String(customer.id)) throw visitRefusal(req);
  return {
    customerId: customer.id,
    contacts: isTech ? contacts.map(({ name, relationship }) => ({ name, relationship })) : contacts,
    request: row ? publicRequest(row, { mine, full: mine || !isTech }) : null,
    canAsk: !row && contacts.length < SLOTS.length && !(isTech && still.status === 'completed'),
    canDecide: !isTech,
  };
}

async function previewAdd(customerId, person) {
  return executeServiceContactTool(TOOL, { customer_id: customerId, action: 'add', ...person }, { isAdmin: true });
}

function alertSpec(row, customer) {
  return {
    area: 'Customers',
    action: 'approve or reject a second contact',
    why: `${cutAtWord(customerName(customer), 45)}: a second contact was entered at a visit and is waiting for you`,
    severity: 'needs-you',
    link: `/admin/customers?customerId=${encodeURIComponent(row.customer_id)}`,
    subject: { type: 'customer', id: row.customer_id },
    doneWhen: 'contact_request_decided',
    who: 'person',
  };
}

/** Records the ask. Writes no contact slot. */
async function askForContact(db, req, visitId, body) {
  const peek = await scopedVisit(db, req, visitId);
  if (!peek || !peek.customer_id) throw visitRefusal(req);
  if (String(peek.customer_id) !== String(body?.customerId)) throw refuse(409, 'This visit now belongs to another customer. Reload it.', { code: 'customer_changed' });
  const person = Object.fromEntries(['name', 'phone', 'email', 'relationship'].map((k) => [k, text(body[k])]));
  if (!person.name || !person.phone || !person.relationship) throw refuse(400, 'Enter a name, a phone number and who they are to the customer.');
  const plan = await previewAdd(peek.customer_id, person);
  if (plan.error) throw refuse(plan.code === 'not_found' ? 409 : 400, TECH_REFUSALS[plan.code] || plan.error);
  // Stored as the save would store it: cleaned up by the customer page's own rules.
  const clean = plan._version.after.find((slot) => phoneKey(slot.phone) === phoneKey(person.phone));
  await db.transaction(async (trx) => {
    const customer = await liveCustomer(trx, peek.customer_id).forShare().first(['id', 'first_name', 'last_name', 'company_name']);
    const visit = await Scope.lockOwnedLiveVisit(trx, req, visitId, ['id', 'customer_id', 'status']);
    // Put on hold while this waited for the row.
    if (!await scopedVisit(trx, req, visitId)) throw visitRefusal(req);
    if (!customer || String(visit.customer_id) !== String(customer.id)) throw refuse(409, 'This visit now belongs to another customer. Reload it.', { code: 'customer_changed' });
    if (Scope.isTechnicianRequest(req) && visit.status === 'completed') throw refuse(403, FINISHED);
    const [row] = await trx(TABLE).insert({
      customer_id: customer.id, scheduled_service_id: visit.id, requested_by: req.technicianId || null,
      name: clean.name, phone: clean.phone, email: clean.email || null, relationship: person.relationship,
    }).onConflict(trx.raw("(customer_id) WHERE status = 'open'")).ignore().returning(['id', 'customer_id']);
    if (!row) throw refuse(409, 'A second contact is already waiting for the office on this account.', { code: 'request_open' });
    await audit(trx, req, 'created', row, { visit_id: visit.id });
    await raiseAdminAlert('customer', alertSpec(row, customer), { bell: true, dedupeKey: alertKey(row.id), metadata: { customerId: row.customer_id }, trx });
  });
  return readVisitContacts(db, req, visitId);
}

/** The person who asked takes it back, from any visit of theirs with that customer. */
async function withdrawRequest(db, req, visitId, body) {
  if (!isUuid(body?.requestId)) throw refuse(400, 'Which request? Reload this visit.');
  const visit = await scopedVisit(db, req, visitId);
  if (!visit) throw visitRefusal(req);
  await db.transaction(async (trx) => {
    // Still their visit, with the same customer, once the rows are held: the customer first, then the visit.
    await liveCustomer(trx, visit.customer_id).forShare().first('id');
    const held = await Scope.lockOwnedLiveVisit(trx, req, visitId, ['id', 'customer_id'], { allowCompleted: true });
    if (!await scopedVisit(trx, req, visitId)) throw visitRefusal(req);
    if (String(held.customer_id) !== String(visit.customer_id)) throw refuse(409, 'This visit now belongs to another customer. Reload it.', { code: 'customer_changed' });
    const [row] = await closeRequests(trx, { id: body?.requestId, customer_id: visit.customer_id, requested_by: req.technicianId }, 'withdrawn', {
      actorId: req.technicianId, resolution: 'Closed: the person who asked took it back',
    });
    if (!row) throw refuse(409, CLOSED, { code: 'request_closed' });
    await audit(trx, req, 'withdrawn', row);
  });
  return readVisitContacts(db, req, visitId);
}

// ── Deciding (admin only; the route checks it) ──────────────────

const personOf = (row, includeEmail) => ({ name: row.name, phone: row.phone, relationship: row.relationship, ...(includeEmail && row.email ? { email: row.email } : {}) });

async function planFor(db, requestId, includeEmail) {
  const row = await openRequest(db, { id: requestId });
  if (!row) throw refuse(409, CLOSED, { code: 'request_closed' });
  const plan = await previewAdd(row.customer_id, personOf(row, includeEmail));
  const customer = plan.error ? null : await liveCustomer(db, row.customer_id).first();
  if (!plan.error && !customer) throw changedSince();
  return { row, plan, losses: customer ? lossLines(customer) : [] };
}
// What an approval was shown: the contacts and what they would become, and who loses texts or sign-in.
const versionOf = ({ plan, losses }) => digest([plan._version, losses]);

// Who on file loses what when the save clears the consent stamp, by the senders' and the sign-in check's own rules: a
// contact the office verified keeps app sign-in, and one who had no texts or sign-in loses neither.
function lossLines(customer) {
  const cleared = { ...customer, service_contacts_consent_at: null };
  const textsStop = Contact.serviceContactsConsented(customer) && !Contact.serviceContactsConsented(cleared);
  const signIn = (row, phone) => contactLoginLive() && Contact.contactSlotMayLogIn(row, phone);
  const unconsented = Contact.unconsentedSlotPhoneKeys(customer);
  return slotsOf(customer).filter((slot) => slot.phone).map((slot) => {
    const losses = [
      textsStop && !unconsented.has(phoneKey(slot.phone)) && 'stop getting texts',
      signIn(customer, slot.phone) && !signIn(cleared, slot.phone) && 'lose app sign-in',
    ].filter(Boolean);
    return losses.length ? `${slot.name || slot.phone} will ${losses.join(' and ')} until the account holder confirms the contact list again in the app.` : null;
  }).filter(Boolean);
}

function effectLines(plan, losses) {
  const lines = plan.effects.map((line) => line.text);
  const clears = lines.findIndex((line) => line.startsWith('Clears the consent'));
  if (clears >= 0) lines.splice(clears, 1, ...losses);
  // The list after the change and the bar's own undo hint say nothing the panel does not already show.
  return [...lines.filter((line) => !/^(To undo|Contacts on )/.test(line)), 'This does not give the new contact app sign-in. The account holder confirms that in the app.'];
}

/** What approving would do. `version` pins it: approval refuses if anything it was built from has changed. */
async function previewApproval(db, requestId, { includeEmail = false } = {}) {
  const planned = await planFor(db, requestId, includeEmail);
  const { row, plan, losses } = planned;
  const request = { id: row.id, customerId: row.customer_id, name: row.name, phone: row.phone, email: row.email, relationship: row.relationship };
  if (plan.error) return { request, problem: plan.error };
  return { request, effects: effectLines(plan, losses), version: versionOf(planned) };
}

const changedSince = () => refuse(409, 'Something on this account changed, so nothing was saved. Check it again.', { code: 'preview_changed' });

// The save's own form of the same refusal: it rolls the save back.
const previewChanged = () => Object.assign(new Error(CLOSED), { statusCode: 409, isOperational: true, code: 'preview_changed' });

// Runs inside the save's transaction, on the locked customer row: the plan is re-derived there, then the request is closed.
function approveInSave(req, { row, plan, losses, person, emailSaved }) {
  const recheck = lockedPlanCheck({ customer_id: row.customer_id, action: 'add', ...person }, plan._version);
  return async (trx) => {
    await recheck(trx);
    const customer = await liveCustomer(trx, row.customer_id).first();
    if (digest(lossLines(customer)) !== digest(losses)) throw previewChanged();
    const [closed] = await closeRequests(trx, { id: row.id, customer_id: row.customer_id }, 'approved', { actorId: req.technicianId, resolution: 'Done: the contact was approved and saved' });
    if (!closed) throw previewChanged();
    await audit(trx, req, 'approved', closed, { email_saved: emailSaved });
  };
}

async function approveRequest(db, req, requestId, { version, includeEmail = false } = {}) {
  const planned = await planFor(db, requestId, includeEmail);
  const { row, plan, losses } = planned;
  if (plan.error) throw refuse(409, plan.error);
  if (versionOf(planned) !== version) throw changedSince();
  const person = personOf(row, includeEmail);
  try {
    const reply = await require('../routes/admin-customers').setServiceContactsFromBar({
      customerId: row.customer_id,
      slots: plan._version.body,
      roles: plan._version.roles,
      actor: { technicianId: req.technicianId },
      verifyPlan: approveInSave(req, { row, plan, losses, person, emailSaved: Boolean(person.email) }),
    });
    if (reply.status !== 200) throw refuse(409, String(reply.json?.message || reply.json?.error || 'The contact could not be saved.'));
  } catch (err) {
    if (err?.code === 'preview_changed') throw changedSince();
    // The save and the approval commit together: an error after that commit is not a failed approval.
    const now = await db(TABLE).where({ id: row.id }).first('status');
    if (now?.status !== 'approved') throw err;
  }
  return { approved: true, customerId: row.customer_id };
}

async function rejectRequest(db, req, requestId) {
  return db.transaction(async (trx) => {
    const [row] = await closeRequests(trx, { id: requestId }, 'rejected', { actorId: req.technicianId, resolution: 'Done: the contact was rejected' });
    if (!row) throw refuse(409, CLOSED, { code: 'request_closed' });
    await audit(trx, req, 'rejected', row);
    return { rejected: true, customerId: row.customer_id };
  });
}

async function openRequestFor(db, customerId) {
  const row = await openRequest(db, { customer_id: customerId });
  return row ? { id: row.id, name: row.name, phone: row.phone, email: row.email, relationship: row.relationship } : null;
}

/** The customer was merged into another account or archived: the open request goes with them, not to the survivor. */
const supersedeForCustomer = (trx, customerId, why) => closeRequests(trx, { customer_id: customerId }, 'superseded', { resolution: `Closed: the customer was ${why}` });

module.exports = {
  readVisitContacts, askForContact, withdrawRequest, previewApproval, approveRequest, rejectRequest, openRequestFor, supersedeForCustomer,
};
