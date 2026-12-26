/**
 * A technician corrects the name, phone, email or address of a customer on their own route (owner 2026-12-26: "He should be
 * able to add a customer, changing a name, address"). It is the office's own save (routes/admin-customers.js
 * customerUpdateHandler) given those fields and nothing else. The admins are told the old and the new value, because the
 * phone and email are also how the customer signs in.
 */
const db = require('../models/db');
const logger = require('./logger');
const { isLikelyE164, nanpNationalDigits, toE164 } = require('../utils/phone');
const { tryLockCustomerComms } = require('../utils/customer-comms-lock');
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
const MANY_HOMES = 'This customer has more than one home. Ask the office to change the phone.';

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

// More than one home: another active profile on the account (a profile without an account id is its own account, as
// customer-account-ownership.js reads it), or two active homes on this one.
async function hasMoreThanOneHome(trx, { id, account_id: accountId }) {
  if (await trx('customers').whereRaw('COALESCE(account_id, id) = ?', [accountId || id]).where({ active: true }).whereNull('deleted_at').whereNot({ id }).first('id')) return true;
  return (await trx('customer_properties').where({ customer_id: id, active: true }).limit(2).select('id')).length > 1;
}

// The phone signs in to every home on the account, so with more than one home only the office changes it. The office save runs
// this in its own transaction, on the customer row it holds, before it writes. A second home being added by phone match holds the
// comms lock, so it is either seen here or sees the new phone; that lock comes before the row, so here it is only tried.
async function refusePhoneOfManyHomes(trx, customerId, phone) {
  if (!(await tryLockCustomerComms(trx, customerId))) throw refusal('This customer is being updated. Try again in a moment.');
  const customer = await trx('customers').where({ id: customerId }).first('id', 'account_id', 'phone');
  if (!sameNumber(customer.phone, phone) && await hasMoreThanOneHome(trx, customer)) throw refusal(MANY_HOMES);
}
// `phone` is the number as the save will store it. No change = the same text, or the same full US number.
const sameNumber = (a, b) => a === b || (nanpNationalDigits(a) !== null && nanpNationalDigits(a) === nanpNationalDigits(b));
const refusal = (message) => Object.assign(new Error(message), { statusCode: 409, isOperational: true });

/** PUT /admin/customers/:id/contact. `save` and `isEmailLike` are the office's own. */
async function saveContact(req, res, next, { save, isEmailLike }) {
  if (!(await technicianServicesCustomer(req, req.params.id))) return res.status(403).json({ error: 'That customer is not on your route.' });
  const customer = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first('id');
  if (!customer) return res.status(404).json({ error: 'Customer not found' });
  const { sent, problem } = contactIn(req.body, isEmailLike);
  if (problem) return res.status(400).json({ error: problem });
  req.body = sent;
  if (sent.phone && isTechnicianRequest(req)) req.ibVerifyPlan = (trx, updates) => refusePhoneOfManyHomes(trx, customer.id, updates.phone);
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
