const db = require('../../models/db');
const { excludeNeverAttemptedHoldDeferrals } = require('../collections/collection-hold');
const logger = require('../logger');
const { excludeUnresolvedSendReservations } = require('../messaging/review-ask-reservation');

const SIGNAL_TYPES = {
  PAYMENT_FAILED: { weight: -15, severity: 'warning' },
  PAYMENT_FAILED_TWICE: { weight: -25, severity: 'critical' },
  SERVICE_SKIPPED: { weight: -15, severity: 'warning' },
  SERVICE_NO_SHOW: { weight: -20, severity: 'warning' },
  RESCHEDULE_MULTIPLE: { weight: -10, severity: 'warning' },
  NO_RESPONSE_MULTIPLE: { weight: -15, severity: 'warning' },
  BALANCE_OVERDUE_30: { weight: -15, severity: 'warning' },
  BALANCE_OVERDUE_60: { weight: -25, severity: 'critical' },
  DOWNGRADE_REQUEST: { weight: -20, severity: 'critical' },
  COMPETITOR_MENTIONED: { weight: -25, severity: 'critical' },
  PRICE_COMPLAINT: { weight: -15, severity: 'warning' },
  PAYMENT_ON_TIME: { weight: +5, severity: 'info' },
  SERVICE_COMPLETED: { weight: +5, severity: 'info' },
  POSITIVE_REVIEW: { weight: +15, severity: 'info' },
  REFERRAL_GIVEN: { weight: +20, severity: 'info' },
  UPSELL_ACCEPTED: { weight: +15, severity: 'info' },
  SMS_ENGAGED: { weight: +5, severity: 'info' },
  CALLBACK_SINGLE: { weight: -5, severity: 'info' },
  CALLBACK_MULTIPLE: { weight: -15, severity: 'warning' },
  CALLBACK_PATTERN: { weight: -25, severity: 'critical' },
  CONSECUTIVE_VISIT_HOLDS: { weight: -25, severity: 'critical' },
};

const DAY_MS = 24 * 60 * 60 * 1000;
const daysBack = (days) => new Date(Date.now() - days * DAY_MS);
const countOf = async (query) => parseInt((await query.count('* as count').first())?.count || 0);
const mark = (type, value) => ({ signal_type: type, signal_value: value, severity: SIGNAL_TYPES[type].severity });

async function failedPayments(customerId) {
  const count = await countOf(excludeNeverAttemptedHoldDeferrals(db('payments')
    .where('customer_id', customerId)
    .where('status', 'failed')
    .whereNull('superseded_by_payment_id')
    .where('payment_date', '>', daysBack(60))));
  if (count >= 2) return [mark('PAYMENT_FAILED_TWICE', `${count} failed payments in 60 days`)];
  return count === 1 ? [mark('PAYMENT_FAILED', 'Payment failed')] : [];
}

async function skippedVisits(customerId) {
  const count = await countOf(db('scheduled_services')
    .where('customer_id', customerId)
    .whereIn('status', ['skipped', 'cancelled'])
    .where('scheduled_date', '>', daysBack(90)));
  return count >= 2 ? [mark('SERVICE_SKIPPED', `${count} skipped in 90 days`)] : [];
}

async function reschedules(customerId) {
  const recent = () => db('scheduled_services').where('customer_id', customerId).where('scheduled_date', '>', daysBack(30));
  const byStatus = await countOf(recent().where('status', 'rescheduled'));
  const byNotes = await countOf(recent()
    .whereNot('status', 'rescheduled') // avoid double-counting
    .where(function() {
      this.where('notes', 'ilike', '%reschedule%')
        .orWhere('notes', 'ilike', '%rain%')
        .orWhere('notes', 'ilike', '%pushed%');
    }));
  const count = byStatus + byNotes;
  return count >= 2 ? [mark('RESCHEDULE_MULTIPLE', `${count} reschedules in 30 days`)] : [];
}

async function unansweredTexts(customerId) {
  const outbound = await countOf(excludeUnresolvedSendReservations(
    db('sms_log')
      .where('customer_id', customerId)
      .where('direction', 'outbound')
      .where('created_at', '>', daysBack(30)),
  ));
  const inbound = await db('sms_log')
    .where('customer_id', customerId)
    .where('direction', 'inbound')
    .where('created_at', '>', daysBack(30))
    .count('* as count').first();
  return outbound > 3 && parseInt(inbound?.count || 0) === 0
    ? [mark('NO_RESPONSE_MULTIPLE', `${outbound} outbound, 0 replies in 30 days`)] : [];
}

// An explicit SMS opt-out (STOP/UNSUBSCRIBE/QUIT/CANCEL) is logged with
// message_type 'opt_out' regardless of the exact keyword the body matched.
// Treat it as the same cancellation-intent signal as the keyword rule, so
// a bare "STOP" is caught (not just "cancel"/"stop service") — but EXCLUDE
// "wrong number" reports, which are also logged as opt_out (opt_out_reason
// in metadata) and are not churn intent.
function isOptOut(message) {
  if (message.message_type !== 'opt_out') return false;
  let meta = message.metadata;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
  return (meta?.opt_out_reason || '') !== 'wrong_number';
}

const WORDS = {
  DOWNGRADE_REQUEST: ['cancel', 'stop service', 'not renew'],
  PRICE_COMPLAINT: ['too expensive', 'too much', 'cheaper', "can't afford"],
  COMPETITOR_MENTIONED: ['orkin', 'terminix', 'turner', 'other company'],
};

async function wordsInTexts(customerId) {
  const recentMessages = await db('sms_log')
    .where('customer_id', customerId)
    .where('direction', 'inbound')
    .where('created_at', '>', daysBack(30))
    .select('message_body', 'message_type', 'metadata');
  const allText = recentMessages.map(m => (m.message_body || '').toLowerCase()).join(' ');
  const says = (type) => WORDS[type].some((words) => allText.includes(words));

  const found = [];
  if (recentMessages.some(isOptOut)) found.push(mark('DOWNGRADE_REQUEST', 'SMS opt-out — cancellation intent'));
  else if (says('DOWNGRADE_REQUEST')) found.push(mark('DOWNGRADE_REQUEST', 'Cancellation language detected'));
  if (says('PRICE_COMPLAINT')) found.push(mark('PRICE_COMPLAINT', 'Price sensitivity detected'));
  if (says('COMPETITOR_MENTIONED')) found.push(mark('COMPETITOR_MENTIONED', 'Competitor mentioned'));
  return found;
}

async function callbacks(customerId) {
  const count = await countOf(db('service_records')
    .where('customer_id', customerId)
    .where('service_date', '>', daysBack(180))
    .where(function() {
      this.where('is_callback', true)
        .orWhere('service_type', 'ilike', '%callback%')
        .orWhere('service_type', 'ilike', '%re-service%');
    }));
  if (count >= 3) return [mark('CALLBACK_PATTERN', `${count} callbacks in 6 months — pattern detected`)];
  if (count === 2) return [mark('CALLBACK_MULTIPLE', '2 callbacks in 6 months')];
  return count === 1 ? [mark('CALLBACK_SINGLE', '1 callback in 6 months')] : [];
}

// 2+ holds in a row = likely to cancel. Null while visit holds are switched off: nothing was checked.
async function visitHolds(customerId) {
  const { visitHoldLive, hasConsecutiveHoldCancelRisk } = require('../visit-hold');
  if (!visitHoldLive()) return null;
  const risk = await hasConsecutiveHoldCancelRisk(customerId);
  return risk?.likelyToCancel
    ? [mark('CONSECUTIVE_VISIT_HOLDS', `${risk.consecutiveHolds} consecutive visits placed on hold (likely to cancel)`)] : [];
}

async function recentVisit(customerId) {
  const count = await countOf(db('service_records')
    .where('customer_id', customerId)
    .where('status', 'completed')
    .where('service_date', '>', daysBack(14)));
  return count > 0 ? [mark('SERVICE_COMPLETED', 'Service completed recently')] : [];
}

// Each rule with the marks (customer_signals rows) it owns. detectSignals opens what a rule finds now and clears its
// other open marks, so a mark counts only while it is still true. How long ago the last visit was is not a mark:
// customer-health.js checks that against the plan's own rhythm (`service_gap`).
const RULES = [
  [failedPayments, ['PAYMENT_FAILED', 'PAYMENT_FAILED_TWICE']],
  [skippedVisits, ['SERVICE_SKIPPED']],
  [reschedules, ['RESCHEDULE_MULTIPLE']],
  [unansweredTexts, ['NO_RESPONSE_MULTIPLE']],
  [wordsInTexts, ['DOWNGRADE_REQUEST', 'PRICE_COMPLAINT', 'COMPETITOR_MENTIONED']],
  [callbacks, ['CALLBACK_SINGLE', 'CALLBACK_MULTIPLE', 'CALLBACK_PATTERN']],
  [visitHolds, ['CONSECUTIVE_VISIT_HOLDS']],
  [recentVisit, ['SERVICE_COMPLETED']],
];

class SignalDetector {
  async detectAllSignals() {
    const customers = await db('customers').where('active', true).whereNull('deleted_at').select('id');
    logger.info(`Signal detection: scanning ${customers.length} customers`);

    let totalNew = 0;
    for (const customer of customers) {
      const signals = await this.detectSignals(customer.id);
      totalNew += signals.length;
    }

    logger.info(`Signal detection complete: ${totalNew} new signals`);
    return { customersScanned: customers.length, newSignals: totalNew };
  }

  async detectSignals(customerId) {
    const openRows = await db('customer_signals')
      .where('customer_id', customerId)
      .where('resolved', false)
      .select('signal_type');
    const open = new Set(openRows.map(s => s.signal_type));

    const newSignals = [];
    const over = [];
    for (const [find, types] of RULES) {
      const found = await find(customerId).catch(() => null);
      if (!found) continue; // Could not be read, or switched off: its marks stay as they are.
      const current = new Set(found.map((signal) => signal.signal_type));
      newSignals.push(...found.filter((signal) => !open.has(signal.signal_type)));
      over.push(...types.filter((type) => open.has(type) && !current.has(type)));
    }

    if (over.length) {
      await db('customer_signals').where({ customer_id: customerId, resolved: false }).whereIn('signal_type', over)
        .update({ resolved: true, resolved_at: new Date() });
    }

    // Save new signals. Idempotent under concurrency: the partial unique index
    // customer_signals_unresolved_uniq (customer_id, signal_type) WHERE
    // resolved = false means two inbound-SMS webhooks racing to detect the same
    // signal for one customer can't both insert it — the loser hits 23505 and
    // is ignored, so the duplicate weight is never folded into the score.
    for (const signal of newSignals) {
      try {
        await db('customer_signals').insert({
          customer_id: customerId,
          ...signal,
          detected_at: new Date(),
        });
      } catch (err) {
        if (err.code !== '23505') throw err;
      }
    }

    return newSignals;
  }
}

// Export both the class instance and SIGNAL_TYPES for use by health scorer
module.exports = new SignalDetector();
module.exports.SIGNAL_TYPES = SIGNAL_TYPES;
