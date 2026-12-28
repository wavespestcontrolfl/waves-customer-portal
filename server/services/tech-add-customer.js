/**
 * A technician adds a customer (owner 2026-12-26: "He should be able to add a customer", with an admin notification each time).
 * It is the office's own New customer save with a short list of fields: name, phone, email, address and a note. No plan, price,
 * tag or stage, and no message to the customer. The new customer is theirs to see, correct and book for 7 days without a visit
 * (technician-visit-scope.js addedByTechnicianFilter). A phone number that is already on a record stays with the office.
 */
const db = require('../models/db');
const logger = require('./logger');
const { requireAdmin } = require('../middleware/admin-auth');
const { isTechnicianRequest } = require('./technician-visit-scope');

const REQUIRED = [['firstName', 'first name'], ['phone', 'phone number'], ['addressLine1', 'address'], ['city', 'city'], ['zip', 'ZIP code']];
const MAX = { firstName: 100, lastName: 100, phone: 30, email: 200, addressLine1: 200, addressLine2: 50, city: 100, state: 2, zip: 10, notes: 2000 };
const TAKEN = new Set(['DUPLICATE_PROFILE', 'PHONE_MATCH_CONFIRM']);

function detailsIn(body) {
  const sent = {};
  for (const [field, max] of Object.entries(MAX)) {
    const value = typeof body?.[field] === 'string' ? body[field].trim() : '';
    if (value.length > max) return { problem: 'One of the boxes has too much text.' };
    if (value) sent[field] = value;
  }
  const missing = REQUIRED.find(([field]) => !sent[field]);
  return missing ? { problem: `Enter the ${missing[1]}.` } : { sent };
}

async function tellAdmins(req, customerId) {
  try {
    const customer = await db('customers').where({ id: customerId }).first('first_name', 'last_name', 'phone', 'address_line1', 'address_line2', 'city');
    const { fitAction, fullName } = require('./admin-alert-names');
    await require('./admin-alert-compose').raiseAdminAlert('customer', {
      area: 'Customers',
      action: fitAction('Customers', fullName(customer), [(who) => `check ${who}, a new customer`, () => 'check a new customer']),
      why: `${req.technician?.name || 'A technician'} added this customer.`,
      severity: 'needs-you',
      link: `/admin/customers?customerId=${customerId}`,
      subject: { type: 'customer', id: String(customerId) },
      doneWhen: 'admin_reviewed',
      who: 'person',
    }, {
      bell: true,
      detail: `${customer.phone}. ${[customer.address_line1, customer.address_line2, customer.city].filter(Boolean).join(', ')}.`,
      dedupeKey: `tech-add-customer:${customerId}`,
      metadata: { technicianId: req.technicianId, customerId },
    });
  } catch (err) {
    logger.error(`[tech-add-customer] admin bell failed for customer ${customerId}: ${err.message}`);
  }
}

/** Before POST /admin/customers: an administrator goes on as before; a technician goes on with the fields above alone. */
function adminOrTechnician(req, res, next) {
  if (!isTechnicianRequest(req)) return requireAdmin(req, res, next);
  const { sent, problem } = detailsIn(req.body);
  if (problem) return res.status(400).json({ error: problem });
  req.body = { ...sent, profileLabel: 'Primary', leadSource: 'manual_entry', pipelineStage: 'new_lead' };
  const answer = res.json.bind(res);
  res.json = (body) => {
    // The office is told whose number it is; a technician may not see that customer.
    if (TAKEN.has(body?.code)) return answer({ error: 'That phone number is already on a customer\'s record. Ask the office.' });
    if (!body?.id) return answer(body);
    void tellAdmins(req, body.id);
    return answer({ id: body.id });
  };
  return next();
}

module.exports = { adminOrTechnician, detailsIn };
