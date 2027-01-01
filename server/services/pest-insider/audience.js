/**
 * Who a Waves Pest Insider issue may reach. The planner that chose each issue's readers was
 * removed 2026-12-31; the sender still applies these two rules to an issue it left.
 *
 * Address key: an issue carries, for each reader, a key of the address that qualified
 * (segment_filter.address_keys), and the sender mails a reader only at that address.
 *
 * Holdout: a fixed 10% of customers never get an issue, so the issues' effect on renewals and
 * add-ons can be measured against them. Membership is a hash of the customer id with a fixed
 * salt, so the same customers are held out every issue. It covers a whole mailbox: a reader is
 * held out when its own customer link, or any customer behind its mailbox (withMailboxCustomers
 * in the sender), is held out. A lead with no customer behind its mailbox never is. The sender
 * checks it right before each batch, on the links at that moment (segment_filter.holdout).
 */
'use strict';

const crypto = require('crypto');
const { addressKey, isAddressKey } = require('../newsletter-warm-audience');

const HOLDOUT_PERCENT = 10;
// Changing the salt picks a different holdout group: keep it fixed while a measurement runs.
const HOLDOUT_SALT = 'waves-pest-insider-holdout-v1';

/** True when this customer is in the fixed holdout group. A subscriber with no customer never is. */
function isHeldOut(customerId) {
  if (customerId == null || customerId === '') return false;
  const digest = crypto.createHash('sha256').update(`${HOLDOUT_SALT}:${customerId}`).digest();
  return digest.readUInt32BE(0) % 100 < HOLDOUT_PERCENT;
}

module.exports = {
  isHeldOut, addressKey, isAddressKey, HOLDOUT_PERCENT, HOLDOUT_SALT,
};
