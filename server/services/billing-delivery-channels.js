const BILLING_DELIVERY_FIELDS = Object.freeze({
  invoiceChannels: 'invoice_channels',
  paymentIssueChannels: 'payment_issue_channels',
  billingReminderChannels: 'billing_channels',
  paymentConfirmationChannels: 'payment_receipt_channels',
});

const CATEGORY_FIELDS = Object.freeze({
  invoice: 'invoiceChannels',
  payment_issue: 'paymentIssueChannels',
  billing: 'billingReminderChannels',
  payment_receipt: 'paymentConfirmationChannels',
});

const LEGACY_FIELDS = Object.freeze({
  invoice: 'invoice_channel',
  payment_issue: 'payment_issue_channel',
  billing: 'billing_channel',
  payment_receipt: 'payment_receipt_channel',
});

const CHANNEL_ORDER = Object.freeze(['email', 'sms', 'push']);

function canonicalChannels(channels = []) {
  return CHANNEL_ORDER.filter((channel) => channels.includes(channel));
}

function explicitBillingChannels(prefs = {}, category) {
  const apiField = CATEGORY_FIELDS[category];
  if (!apiField) return null;
  const value = prefs?.[BILLING_DELIVERY_FIELDS[apiField]];
  return Array.isArray(value) ? canonicalChannels(value) : null;
}

function billingChannelAllowed(prefs = {}, category, channel) {
  const explicit = explicitBillingChannels(prefs, category);
  return explicit === null ? null : explicit.includes(channel);
}

function legacyChannels(prefs = {}, category, emailAvailable) {
  const legacy = category === 'payment_issue' && prefs.payment_issue_channel == null
    ? prefs.billing_channel : prefs[LEGACY_FIELDS[category]];
  // Only a missing address takes billing email away. The portal-wide email
  // switch never does (owner ruling 2026-09-26: payment emails cannot be
  // turned off).
  if (category === 'billing') {
    if (legacy === 'push') return ['push'];
    if (!emailAvailable) return ['sms'];
    // Untouched is Both: these notices already send their own email when no array was picked (owner 2027-01-01).
    return legacy === 'email' ? ['email'] : ['email', 'sms'];
  }

  if (category === 'payment_receipt') {
    if (legacy === 'email') return emailAvailable ? ['email'] : ['sms'];
    if (legacy === 'both') return emailAvailable ? ['email', 'sms'] : ['sms'];
  }

  const channels = [legacy === 'push' ? 'push' : 'sms'];
  if (emailAvailable) channels.push('email');
  return canonicalChannels(channels);
}

function billingChannelsPayload(prefs = {}, { emailAvailable = true } = {}) {
  prefs = prefs || {};
  const payload = { billingChannelsAvailable: true };
  for (const [category, apiField] of Object.entries(CATEGORY_FIELDS)) {
    payload[apiField] = explicitBillingChannels(prefs, category)
      || legacyChannels(prefs, category, emailAvailable);
  }
  return payload;
}

// Explicit choices outrank untouched legacy defaults. Known Email/App
// restrictions still participate so a profile merge cannot resume Text.
function mergeLegacyChannels(prefs, category) {
  const direct = prefs?.[LEGACY_FIELDS[category]];
  const legacy = category === 'payment_issue' && direct == null ? prefs?.billing_channel : direct;
  if (direct === 'email' && ['billing', 'payment_receipt'].includes(category)) return ['email'];
  const intentional = ['email', 'both', 'push'].includes(legacy)
    || (category === 'payment_issue' && direct === 'sms');
  return intentional ? legacyChannels(prefs, category, true) : null;
}

function channelEnabledAfterMerge(winner, loser, category, channel) {
  const enabled = (field) => [winner, loser].every((row) => row?.[field] !== false);
  // No payment_receipt check: customers cannot turn payment receipts off
  // (owner ruling 2026-09-26), so a legacy false never narrows a merge.
  // Billing email is not governed by the portal-wide email switch.
  if (channel === 'email') return true;
  if (channel === 'push') return enabled('push_enabled');
  return enabled('sms_enabled')
    && (category !== 'payment_receipt' || enabled('payment_confirmation_sms'));
}

function mergedBillingChannelUpdates(winner = {}, loser = {}) {
  const updates = {};
  for (const [category, apiField] of Object.entries(CATEGORY_FIELDS)) {
    const column = BILLING_DELIVERY_FIELDS[apiField];
    if (![winner, loser].some((row) => Array.isArray(row?.[column]))) continue;
    const choices = [winner, loser].map((row) => explicitBillingChannels(row, category)
      || mergeLegacyChannels(row, category));
    const [left, right] = choices;
    const channels = left && right ? left.filter((channel) => right.includes(channel)) : left || right;
    if (!channels.length
      || !channels.some((channel) => channelEnabledAfterMerge(winner, loser, category, channel))) {
      throw Object.assign(new Error('Billing notification choices conflict. Choose a common delivery method before merging these profiles.'), {
        mergeConflictCode: 'billing_delivery_channels_conflict', statusCode: 409,
      });
    }
    if (channels.join() !== (winner?.[column] || []).join()) updates[column] = channels;
  }
  return updates;
}

module.exports = {
  BILLING_DELIVERY_FIELDS,
  explicitBillingChannels,
  billingChannelAllowed,
  billingChannelsPayload,
  mergedBillingChannelUpdates,
};
