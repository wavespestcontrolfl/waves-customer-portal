const db = require('../../models/db');
const logger = require('../logger');
const { etDateString } = require('../../utils/datetime-et');
const { sendCustomerMessage } = require('../messaging/send-customer-message');
const { renderSmsTemplate } = require('../sms-template-renderer');
const PaymentLifecycleEmail = require('../payment-lifecycle-email');
const { billingChannelAllowed } = require('../billing-delivery-channels');
const { previouslySettledBillingLegs } = require('../messaging/billing-channel-routing');

function isFreshEmailDelivery(emailResult) {
  return Boolean(
    emailResult && emailResult.ok === true && !emailResult.deduped
    && !emailResult.skipped && emailResult.deliveryOutcome !== 'not_sent',
  );
}

async function deliverExpiryNotice({ card, customer, reminderStage, notificationEventKey, expLabel, emailPromise }) {
  const { isHoldSuppression } = require('../collections/collection-hold');
  const body = await renderSmsTemplate(
    'payment_method_expiry',
    {
      first_name: customer.first_name || 'there',
      card_brand: (card.card_brand || 'payment').trim(),
      last_four: card.last_four,
      exp_date: expLabel,
    },
    { workflow: 'payment_method_expiry', entity_type: 'payment_method', entity_id: card.id || card.payment_method_id },
  );

  if (!body) {
    // payment_method_expiry stays intentionally inactive (owner ruling 2026-09-26):
    // skip SMS quietly without hitting sendCustomerMessage's body-required contract error.
    logger.info(`[payment-expiry] payment_method_expiry SMS template inactive/missing; skipping SMS for card ${card.id}`);
    const emailResult = await emailPromise;
    if (isHoldSuppression(emailResult) || !isFreshEmailDelivery(emailResult)) {
      return { delivered: false, noteChannel: null };
    }
    // sendPaymentMethodExpiring wrote its own history note for this email.
    return { delivered: true, noteChannel: null };
  }

  const sendResult = await sendCustomerMessage({
    to: customer.phone,
    body,
    channel: 'sms',
    audience: 'customer',
    purpose: 'autopay',
    customerId: card.customer_id,
    entryPoint: 'payment_expiry_workflow',
    metadata: {
      original_message_type: 'payment_expiry',
      billingDeliveryCategory: 'billing',
      notificationEventKey,
      billing_mode_at_send: require('../billing-lane').resolveBillingLane(customer).mode,
      customerLocationId: customer.location_id,
      payment_method_id: card.id,
      expiry_month: String(card.exp_month),
      expiry_year: String(card.exp_year),
      expiry_stage: reminderStage,
    },
    hasEmailLeg: reminderStage !== '60_day',
  });
  if (isHoldSuppression(sendResult)) {
    // Dispute hold: the notice waits (no interaction stamped; the next sweep
    // re-tries); the email leg is gated at its own lifecycle boundary.
    await emailPromise;
    return { delivered: false, noteChannel: null };
  }
  if (sendResult.blocked || sendResult.sent === false) {
    throw new Error(`payment expiry SMS blocked: ${sendResult.code || sendResult.reason || 'unknown'}`);
  }

  const emailResult = await emailPromise;
  // The App bell (including one with no native push acceptance) may
  // have been visible before this sweep. Repairing that old event is
  // not a new interaction or notification count; an external
  // lifecycle Email accepted now remains a fresh independent reach.
  if (previouslySettledBillingLegs([sendResult, emailResult])) {
    return { delivered: false, noteChannel: null };
  }

  // A deduped text or App leg means only the lifecycle email is new, and that
  // email wrote its own history note.
  if (sendResult.deduped) return { delivered: true, noteChannel: null };
  const noteChannel = ['sms', 'email', 'push'].includes(sendResult.channel) ? sendResult.channel : 'sms';
  return { delivered: true, noteChannel };
}

class PaymentExpiry {
  /**
   * Check for credit cards expiring this month or next month.
   * Notify customers and leave one history note per delivered notice.
   */
  async checkExpiringCards() {
    const now = new Date();
    // ET calendar month, not the server's UTC (hook P1): getMonth() on
    // Railway rolls at 8/7pm ET, so a final-evening run would scan the
    // NEXT two months and skip the current ET month entirely.
    const [thisYear, thisMonth] = etDateString(now).split('-').map(Number);

    // Next month (handle December → January rollover)
    const nextMonth = thisMonth === 12 ? 1 : thisMonth + 1;
    const nextYear = thisMonth === 12 ? thisYear + 1 : thisYear;

    // Query payment methods expiring this month or next.
    // Scope: live Stripe rows for customers we still serve — the unfiltered
    // version texted churned/deleted customers about dead cards (and legacy
    // Square rows). Former stages are excluded even when the active flag is
    // stale; a NULL pipeline_stage (legacy rows) stays included. exp_* are
    // varchar and legacy rows hold 2-digit years — compare via guarded
    // casts (CASE evaluates THEN only after the WHEN regexes pass, so a
    // non-numeric value never reaches ::integer), normalizing years < 100
    // by +2000 like the charge path does.
    const { FORMER_CUSTOMER_STAGES } = require('../customer-stages');
    const expiringCards = await db('payment_methods as pm')
      .join('customers as c', 'pm.customer_id', 'c.id')
      .where('pm.processor', 'stripe')
      // CARD rows only (hook P1): a bank/ACH row with populated legacy
      // expiry fields must never receive a "card expiring" notice. NULL
      // method_type = legacy card rows, kept.
      .whereRaw(`(pm.method_type IS NULL OR pm.method_type NOT IN ('ach', 'us_bank_account', 'bank', 'bank_account'))`)
      .where('c.active', true)
      .whereNull('c.deleted_at')
      .where(function () {
        this.whereNull('c.pipeline_stage')
          .orWhereNotIn('c.pipeline_stage', [...FORMER_CUSTOMER_STAGES, 'lost']);
      })
      // Lead-stage rows (customers.active defaults TRUE for CRM leads) only
      // get expiry notices when a real payment relationship exists — the
      // stuck-at-new_lead PAYER gap is documented in customer-stages.js,
      // but a pure lead with a saved card must not be texted about billing
      // (hook r5 P1).
      .where(function () {
        this.whereIn('c.pipeline_stage', ['active_customer', 'won', 'at_risk'])
          .orWhereExists(function () {
            this.select(db.raw('1')).from('payments as p')
              .whereRaw('p.customer_id = c.id')
              .where('p.status', 'paid');
          })
          // Booked-but-stuck-at-new_lead (the documented lead-booking reuse
          // gap in customer-stages.js): an upcoming visit is a real payment
          // relationship even before the first paid ledger row — their card
          // expiring matters (codex P2).
          .orWhereExists(function () {
            this.select(db.raw('1')).from('scheduled_services as ss')
              .whereRaw('ss.customer_id = c.id')
              .whereIn('ss.status', ['pending', 'confirmed'])
              // ET date, not the session's UTC CURRENT_DATE (hook P1):
              // Railway runs UTC, so CURRENT_DATE rolls at 8/7pm ET and
              // would drop an ET-today visit from the relationship guard.
              .whereRaw('ss.scheduled_date >= ?', [etDateString(now)]);
          });
      })
      // Only the customer's ONE current method, charge-path semantics: the
      // enrollment pointer when set; otherwise the single newest default
      // row (legacy data permits multiple defaults — without the NOT EXISTS
      // dedupe a customer gets one notice per stale default). Replaced
      // cards linger with is_default=false and never match (hook P1 ×2).
      .whereRaw(`(
        (pm.id = c.autopay_payment_method_id AND pm.autopay_enabled = true
          AND pm.stripe_payment_method_id IS NOT NULL)
        OR (
          pm.is_default = true
          AND pm.autopay_enabled = true
          AND pm.stripe_payment_method_id IS NOT NULL
          -- fallback fires when the pointer is absent OR ineligible
          -- (disabled, or a bank row) — mirroring the charge path's
          -- pointer-then-default walk; a stale pointer must not suppress
          -- the real card's warning (hook P1).
          AND NOT EXISTS (
            SELECT 1 FROM payment_methods pp
             WHERE pp.id = c.autopay_payment_method_id
               AND pp.customer_id = c.id
               AND pp.processor = 'stripe' AND pp.autopay_enabled = true
               AND pp.stripe_payment_method_id IS NOT NULL
               -- the pointer only suppresses the fallback when charge()
               -- would actually accept it (hook P1 ×2): a healthy BANK
               -- pointer counts (the customer is charged via ACH, so no
               -- card notice should fire at all); a CARD pointer counts
               -- only unexpired (guarded casts + 2-digit rule); an
               -- expired/shell/blocked pointer falls back to the default
               -- card, whose warning must fire.
               AND (
                 (
                   pp.method_type IN ('ach', 'us_bank_account', 'bank', 'bank_account')
                   AND (c.ach_status IS NULL OR c.ach_status = '' OR c.ach_status = 'active')
                   AND (pp.ach_status IS NULL
                        OR pp.ach_status NOT IN ('pending_verification', 'verification_failed'))
                 )
                 OR (
                 (pp.method_type IS NULL
                    OR pp.method_type NOT IN ('ach', 'us_bank_account', 'bank', 'bank_account'))
               AND CASE
                     WHEN NULLIF(BTRIM(pp.exp_month), '') ~ '^[0-9]{1,2}$'
                       AND NULLIF(BTRIM(pp.exp_year), '') ~ '^([0-9]{2}|[0-9]{4})$'
                     THEN (
                       -- month 1-12 guard mirrors autopayActivePredicate /
                       -- isExpiredCardMethod (codex r5 P1): exp_month='99'
                       -- passes the regex and the >= comparison, but
                       -- charge() rejects it and falls back
                       NULLIF(BTRIM(pp.exp_month), '')::integer BETWEEN 1 AND 12
                       AND (
                       (CASE WHEN NULLIF(BTRIM(pp.exp_year), '')::integer < 100
                             THEN NULLIF(BTRIM(pp.exp_year), '')::integer + 2000
                             ELSE NULLIF(BTRIM(pp.exp_year), '')::integer END) > ?
                       OR ((CASE WHEN NULLIF(BTRIM(pp.exp_year), '')::integer < 100
                                 THEN NULLIF(BTRIM(pp.exp_year), '')::integer + 2000
                                 ELSE NULLIF(BTRIM(pp.exp_year), '')::integer END) = ?
                           AND NULLIF(BTRIM(pp.exp_month), '')::integer >= ?)
                       )
                     )
                     ELSE FALSE
                   END
                 )
               )
          )
          AND NOT EXISTS (
            SELECT 1 FROM payment_methods pm2
             WHERE pm2.customer_id = pm.customer_id
               AND pm2.processor = 'stripe' AND pm2.is_default = true
               AND pm2.autopay_enabled = true
               AND pm2.stripe_payment_method_id IS NOT NULL
               -- only another CHARGEABLE default can outrank this one —
               -- "chargeable" means the FULL charge-time predicate (codex
               -- r4+r5 P1s), because charge() walks the same defaults in
               -- this same order and picks the first eligible row: a newer
               -- HEALTHY BANK default outranks (the customer is charged via
               -- ACH — the card notice is noise, same rule as the pointer
               -- branch), while a disabled/shell/blocked-bank/expired/
               -- malformed-expiry default does NOT (charge() skips it, so
               -- the older valid card's warning must fire)
               AND (
                 (
                   pm2.method_type IN ('ach', 'us_bank_account', 'bank', 'bank_account')
                   AND (c.ach_status IS NULL OR c.ach_status = '' OR c.ach_status = 'active')
                   AND (pm2.ach_status IS NULL
                        OR pm2.ach_status NOT IN ('pending_verification', 'verification_failed'))
                 )
                 OR (
                   (pm2.method_type IS NULL
                    OR pm2.method_type NOT IN ('ach', 'us_bank_account', 'bank', 'bank_account'))
                   AND CASE
                     WHEN NULLIF(BTRIM(pm2.exp_month), '') ~ '^[0-9]{1,2}$'
                       AND NULLIF(BTRIM(pm2.exp_year), '') ~ '^([0-9]{2}|[0-9]{4})$'
                     THEN (
                       NULLIF(BTRIM(pm2.exp_month), '')::integer BETWEEN 1 AND 12
                       AND (
                       (CASE WHEN NULLIF(BTRIM(pm2.exp_year), '')::integer < 100
                             THEN NULLIF(BTRIM(pm2.exp_year), '')::integer + 2000
                             ELSE NULLIF(BTRIM(pm2.exp_year), '')::integer END) > ?
                       OR ((CASE WHEN NULLIF(BTRIM(pm2.exp_year), '')::integer < 100
                                 THEN NULLIF(BTRIM(pm2.exp_year), '')::integer + 2000
                                 ELSE NULLIF(BTRIM(pm2.exp_year), '')::integer END) = ?
                           AND NULLIF(BTRIM(pm2.exp_month), '')::integer >= ?)
                       )
                     )
                     ELSE FALSE
                   END
                 )
               )
               AND (pm2.updated_at > pm.updated_at
                    OR (pm2.updated_at = pm.updated_at AND pm2.id < pm.id))
          )
        )
      )`, [thisYear, thisYear, thisMonth, thisYear, thisYear, thisMonth])
      .whereRaw(
        `CASE
           WHEN NULLIF(BTRIM(pm.exp_month), '') ~ '^[0-9]{1,2}$'
             AND NULLIF(BTRIM(pm.exp_year), '') ~ '^([0-9]{2}|[0-9]{4})$'
           THEN (
             (CASE WHEN NULLIF(BTRIM(pm.exp_year), '')::integer < 100
                   THEN NULLIF(BTRIM(pm.exp_year), '')::integer + 2000
                   ELSE NULLIF(BTRIM(pm.exp_year), '')::integer END,
              NULLIF(BTRIM(pm.exp_month), '')::integer) IN ((?, ?), (?, ?))
           )
           ELSE FALSE
         END`,
        [thisYear, thisMonth, nextYear, nextMonth],
      )
      .select('pm.id', 'pm.customer_id', 'pm.last_four', 'pm.exp_month', 'pm.exp_year', 'pm.card_brand');

    // Prepay-covered customers are exempt (same helper as the dashboard alert
    // and the Monday warning job): this window is "this month or next", so
    // the horizon is the last day of next month — coverage still active then
    // means no card charge inside the window. Covered customers with a
    // still-collectible pre-term retry stay in (the retry charges the card).
    // PER CARD (#3533 follow-up): a covered customer whose only forthcoming
    // charge rides an estimate hold's frozen card is exempt for the OTHER
    // cards — isCardExpiryExemptMethod judges each expiring row.
    const { emptyCardExpiryExemptions, isCardExpiryExemptMethod } = require('../card-expiry-exemptions');
    let exemptions = emptyCardExpiryExemptions();
    try {
      const { getCardExpiryExemptions } = require('../annual-prepay-renewals');
      const lastOfNextMonth = new Date(Date.UTC(nextYear, nextMonth, 0)).toISOString().slice(0, 10);
      exemptions = await getCardExpiryExemptions(lastOfNextMonth);
    } catch (exemptErr) {
      logger.warn(`Payment expiry: prepay exemption lookup failed, exempting nobody: ${exemptErr.message}`);
    }
    let prepayExempt = 0;

    let notified = 0;

    for (const rawCard of expiringCards) {
      if (isCardExpiryExemptMethod(exemptions, rawCard.customer_id, rawCard.id)) { prepayExempt += 1; continue; }
      // Normalize legacy 2-digit years for EVERY downstream consumer — the
      // email path's expiry-stage math runs new Date(year, ...), where a raw
      // '26' reads as 1926 and the card emails as already expired.
      const rawYear = parseInt(rawCard.exp_year, 10);
      const card = Number.isFinite(rawYear) && rawYear > 0 && rawYear < 100
        ? { ...rawCard, exp_year: rawYear + 2000 }
        : rawCard;
      try {
        const customer = await db('customers').where({ id: card.customer_id }).first();
        if (!customer) continue;
        const { daysUntil, expired } = require('../autopay-notifications')
          .cardExpiryOutlook(card.exp_year, card.exp_month, now);
        const reminderStage = expired ? 'expired' : (daysUntil <= 7 ? '7_day' : (daysUntil <= 30 ? '30_day' : '60_day'));
        const notificationEventKey = `payment-expiry:${card.id}:${card.exp_month}:${card.exp_year}:${reminderStage}`;

        const emailPromise = reminderStage === '60_day' ? Promise.resolve() : PaymentLifecycleEmail.sendPaymentMethodExpiring({
          customerId: card.customer_id,
          paymentMethodId: card.id,
          reminderStage,
          now,
        }).catch((emailErr) => {
          logger.warn(`Payment expiry email failed for card ${card.id}: ${emailErr.message}`);
        });

        if (!customer.phone) {
          const prefs = await db('notification_prefs').where({ customer_id: customer.id }).first();
          const routesEmail = reminderStage === '60_day' && billingChannelAllowed(prefs || {}, 'billing', 'email') === true;
          if (!routesEmail && billingChannelAllowed(prefs || {}, 'billing', 'push') !== true) { await emailPromise; continue; }
        }

        // Only an accepted Text for this method and stage starts its cooldown.
        // App and Email retain their provider event-key deduplication.
        const cooldownDays = reminderStage === '7_day' ? 7 : 30;
        const recentNotice = await db('sms_log')
          .where({ customer_id: card.customer_id, message_type: 'payment_expiry' })
          .whereIn('status', ['sent', 'delivered'])
          .whereRaw("metadata->>'notificationEventKey' = ?", [notificationEventKey])
          .where('created_at', '>', db.raw("NOW() - (? * INTERVAL '1 day')", [cooldownDays]))
          .first();

        if (recentNotice) { await emailPromise; continue; }

        const expLabel = `${String(card.exp_month).padStart(2, '0')}/${card.exp_year}`;

        const { delivered, noteChannel } = await deliverExpiryNotice({
          card,
          customer,
          reminderStage,
          notificationEventKey,
          expLabel,
          emailPromise,
        });
        if (!delivered) continue;

        if (noteChannel) {
          await db('customer_interactions').insert({
            customer_id: card.customer_id,
            interaction_type: `${noteChannel}_outbound`,
            channel: noteChannel,
            subject: 'Payment method expiry notice',
            body: `Card ****${card.last_four} expires ${expLabel}`,
          });
        }

        notified++;
      } catch (err) {
        logger.error(`Payment expiry check failed for card ${card.id}: ${err.message}`);
      }
    }

    logger.info(`Payment expiry: ${notified} customers notified, ${expiringCards.length} cards found, ${prepayExempt} prepay-covered exempt`);
    return { notified, totalExpiring: expiringCards.length };
  }
}

module.exports = new PaymentExpiry();
