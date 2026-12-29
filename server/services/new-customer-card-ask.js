// Who must be asked for a card when staff book (owner 2026-12-29, "locked"): a new customer with no card on file who pays
// their own bill. The booking window shows the ask as locked for them.
// GATE_NEW_CUSTOMER_CARD_ASK, dark by default: it texts customers. Every other card rule (price, one text ever, billing hold)
// stays in appointment-card-request.js.
const db = require('../models/db');
const logger = require('./logger');
const { newCustomerCardAskLive } = require('../config/feature-gates');

// True when this customer must be asked. No customer yet (a new one being typed) is a new customer.
// An unreadable answer is false: the office can still ask by hand, and a wrong text cannot be taken back.
async function newCustomerCardAskRequired(customerId, { database = db } = {}) {
  if (!newCustomerCardAskLive()) return false;
  if (!customerId) return true;
  try {
    const visited = await database('scheduled_services').where({ customer_id: customerId, status: 'completed' }).first('id');
    if (visited) return false;
    if ((await require('./payer').resolveForInvoice({ database, customerId, throwOnError: true })).payerId) return false;
    return !(await require('./payment-method-consents').findConsentedChargeableCard(customerId, { dbh: database }));
  } catch (err) {
    logger.warn(`[new-customer-card-ask] could not tell whether ${customerId} is new: ${err.code || err.name}`);
    return false;
  }
}

module.exports = { newCustomerCardAskRequired };
