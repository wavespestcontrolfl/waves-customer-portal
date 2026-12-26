/**
 * A technician corrects the name, phone, email or address of a customer on their own route (owner 2026-12-26: "He should be
 * able to add a customer, changing a name, address"). It is the office's own save (routes/admin-customers.js
 * customerUpdateHandler) given those fields and nothing else. The admins are told the old and the new value, because the
 * phone and email are also how the customer signs in.
 */
const db = require('../models/db');
const logger = require('./logger');
const { isLikelyE164, toE164 } = require('../utils/phone');
const { isTechnicianRequest, technicianServicesCustomer } = require('./technician-visit-scope');

// What the request calls each field, its column, and how a message names it.
const FIELDS = {
  firstName: ['first_name', 'first name'], lastName: ['last_name', 'last name'], phone: ['phone', 'phone'], email: ['email', 'email'],
  addressLine1: ['address_line1', 'address'], addressLine2: ['address_line2', 'unit'], city: ['city', 'city'], zip: ['zip', 'ZIP code'],
};
const MAX_TEXT = 200;
// The bell's headline says "name" or "address" for all of its parts.
const PART = { first_name: 'name', last_name: 'name', address_line1: 'address', address_line2: 'address', city: 'address', zip: 'address' };
const OTHER_CUSTOMER = 'contact_exists_on_another_account';

// The fields in the request, or why they cannot be saved. Only the unit may be cleared.
function contactIn(body, isEmailLike) {
  const sent = {};
  for (const [field, [, label]] of Object.entries(FIELDS).filter(([name]) => body?.[name] !== undefined)) {
    const value = typeof body[field] === 'string' ? body[field].trim() : '';
    if (!value && !(field === 'addressLine2' && body[field] === '')) return { problem: `Enter the ${label}. Only the office can remove one.` };
    if (value.length > MAX_TEXT) return { problem: `That ${label} is too long.` };
    sent[field] = value;
  }
  if (!Object.keys(sent).length) return { problem: 'Change something first.' };
  if (sent.zip && !/^\d{5}(-\d{4})?$/.test(sent.zip)) return { problem: 'Enter a five-digit ZIP code.' };
  if (sent.phone && !isLikelyE164(toE164(sent.phone))) return { problem: 'Enter a full phone number.' };
  if (sent.email && !isEmailLike(sent.email)) return { problem: 'Enter a valid email address.' };
  return { sent };
}

// `before` and `after` are the save's own locked rows: another save landing at the same moment is not in them.
async function tellAdmins(req, { before, after }) {
  const customerId = req.params.id;
  try {
    const changed = Object.values(FIELDS).filter(([column]) => (before[column] || '') !== (after[column] || ''));
    if (!changed.length) return;
    const { fitAction } = require('./admin-alert-names');
    const name = [after.first_name, after.last_name].filter(Boolean).join(' ') || 'a customer';
    const parts = [...new Set(changed.map(([column]) => PART[column] || column))];
    const what = [parts.slice(0, -1).join(', '), parts.at(-1)].filter(Boolean).join(' and ');
    await require('./admin-alert-compose').raiseAdminAlert('customer', {
      area: 'Customers',
      action: fitAction('Customers', name, [(who) => `check ${who}'s new ${what}`, (who) => `check ${who}'s details`]),
      why: `${req.technician?.name || 'A technician'} changed the ${what} on the record.`,
      severity: 'needs-you',
      link: `/admin/customers?customerId=${customerId}`,
      subject: { type: 'customer', id: String(customerId) },
      doneWhen: 'admin_reviewed',
      who: 'person',
    }, {
      bell: true,
      detail: changed.map(([column, label]) => `${label[0].toUpperCase()}${label.slice(1)}: ${before[column] || 'none'} to ${after[column] || 'none'}.`).join(' '),
      dedupeKey: `tech-contact:${customerId}:${Date.now()}`, // one notice per change
      metadata: { technicianId: req.technicianId, customerId },
    });
  } catch (err) {
    logger.error(`[tech-customer-contact] admin bell failed for customer ${customerId}: ${err.message}`);
  }
}

/** PUT /admin/customers/:id/contact. `save` and `isEmailLike` are the office's own. */
async function saveContact(req, res, next, { save, isEmailLike }) {
  if (!(await technicianServicesCustomer(req, req.params.id))) return res.status(403).json({ error: 'That customer is not on your route.' });
  const customer = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first('id');
  if (!customer) return res.status(404).json({ error: 'Customer not found' });
  const { sent, problem } = contactIn(req.body, isEmailLike);
  if (problem) return res.status(400).json({ error: problem });
  req.body = sent;
  const answer = res.json.bind(res);
  res.json = (body) => {
    // The office is told whose number it is; a technician may not see that customer.
    if (body?.error === OTHER_CUSTOMER) return answer({ error: `Another customer has that ${body.field}. Ask the office.` });
    if (body?.success && isTechnicianRequest(req) && req.committedSave) void tellAdmins(req, req.committedSave);
    return answer(body);
  };
  return save(req, res, next);
}

module.exports = { saveContact };
