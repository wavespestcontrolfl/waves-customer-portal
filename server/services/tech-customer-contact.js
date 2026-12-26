/**
 * A technician corrects the phone or email of a customer on their own route (owner 2026-12-26). It is the office's own save
 * (routes/admin-customers.js customerUpdateHandler) given those two fields and nothing else. The admins are told the old
 * and the new value, because the phone and email are also how the customer signs in.
 */
const db = require('../models/db');
const logger = require('./logger');
const { isLikelyE164, toE164 } = require('../utils/phone');
const { isTechnicianRequest, technicianServicesCustomer } = require('./technician-visit-scope');

const FIELDS = ['phone', 'email'];
const OTHER_CUSTOMER = 'contact_exists_on_another_account';

// The phone and email in the request, or why they cannot be saved.
function contactIn(body, isEmailLike) {
  const sent = {};
  for (const field of FIELDS) {
    if (body?.[field] === undefined) continue;
    const value = typeof body[field] === 'string' ? body[field].trim() : '';
    if (!value) return { problem: `Enter the ${field}. Only the office can remove one.` };
    sent[field] = value;
  }
  if (!Object.keys(sent).length) return { problem: 'Enter a phone or an email.' };
  if (sent.phone && !isLikelyE164(toE164(sent.phone))) return { problem: 'Enter a full phone number.' };
  if (sent.email && !isEmailLike(sent.email)) return { problem: 'Enter a valid email address.' };
  return { sent };
}

// `before` and `after` are the save's own locked rows: another save landing at the same moment is not in them.
async function tellAdmins(req, { before, after }) {
  const customerId = req.params.id;
  try {
    const changed = FIELDS.filter((field) => (before[field] || '') !== (after[field] || ''));
    if (!changed.length) return;
    const { fitAction } = require('./admin-alert-names');
    const name = [after.first_name, after.last_name].filter(Boolean).join(' ') || 'a customer';
    const what = changed.join(' and ');
    await require('./admin-alert-compose').raiseAdminAlert('customer', {
      area: 'Customers',
      action: fitAction('Customers', name, [(who) => `check ${who}'s new ${what}`, (who) => `check ${who}'s contact`]),
      why: `${req.technician?.name || 'A technician'} changed the ${what} on the record.`,
      severity: 'needs-you',
      link: `/admin/customers?customerId=${customerId}`,
      subject: { type: 'customer', id: String(customerId) },
      doneWhen: 'admin_reviewed',
      who: 'person',
    }, {
      bell: true,
      detail: changed.map((field) => `${field === 'phone' ? 'Phone' : 'Email'}: ${before[field] || 'none'} to ${after[field]}.`).join(' '),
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
