/**
 * The history a technician reads on a customer of theirs (owner 2026-12-30: "They should see the same screens we do, but
 * for their clients"). It is the office's own list (customer-history.js) without what stays with the office: what was said
 * on a call, office notes, the account log, declined estimates, card details, and a third party's bills and payments.
 *
 * A row held back never reaches the page, a search, or the "more" flag. The route has already checked that the customer is
 * on the technician's route.
 */
const db = require('../../models/db');
const { listCustomerTimeline } = require('../customer-history');
const { loadLivePayerLinkage } = require('../payer-linkage');
const { namedToTechnicians } = require('../tech-own-estimates');
const { isTechnicianHiddenText, numberPieces } = require('../tech-visit-texts');
const { canonicalSmsAddressProjectionSql, canonicalSmsLegacyLinkSql } = require('../sms-response-policy');
const { isRecruitingMessageType } = require('../../utils/recruiting-thread-scope');

// Reads on until the page is full of rows that may be shown, or there are no more.
function showing(source, columns, keep) {
  return {
    async load(args) {
      const shown = [];
      let position = args.position;
      for (;;) {
        const rows = await source.load({ ...args, position }, columns);
        shown.push(...await keep(rows));
        if (rows.length <= args.limit || shown.length > args.limit) return shown.slice(0, args.limit + 1);
        const last = rows[rows.length - 1];
        position = { at: last.event_cursor_at, key: last.event_key };
      }
    },
  };
}

// Who a text is from, as the messages page reads it: the logged text, else the message, the conversation, the customer.
const SMS_ALIASES = { messageAlias: 'm', conversationAlias: 'conv' };
const senderSql = canonicalSmsAddressProjectionSql({ ...SMS_ALIASES, customerAlias: 'cust', legacyAlias: 'legacy' }).contactPhoneSql;
const withSender = (query) => query.leftJoin('customers as cust', 'cust.id', 'conv.customer_id')
  .joinRaw(`LEFT JOIN LATERAL (${canonicalSmsLegacyLinkSql({ ...SMS_ALIASES, columns: 'sl.id, sl.from_phone, sl.to_phone, sl.created_at' })}) legacy ON true`);

// A text from the customer whose sender cannot be told is held back: it could be a piece of a card number.
async function readableTexts(rows) {
  const pieces = await numberPieces(db, rows.map((row) => ({
    from: row.direction === 'inbound' ? row.sender : null, body: row.body, at: row.event_at, sid: row.twilio_sid,
  })));
  return rows.filter((row, i) => !pieces[i] && (row.sender || row.direction !== 'inbound') && !isRecruitingMessageType(row.message_type) && !isTechnicianHiddenText(row));
}

const plain = (source, title) => ({ search: `'${title}'`, map: (row) => ({ ...source.map(row), title, description: '' }) });
const phoneCall = (source) => ({
  search: "'Phone call'",
  map: (row) => ({ id: row.event_key, type: 'call', title: 'Phone call', description: '', date: row.event_at, metadata: { durationSeconds: row.duration_seconds ?? null } }),
});

// The technician's estimate screen opens only with "Can create estimates" (routes/tech-walkup-estimates.js).
const mayOpenEstimates = (req) => req.technician?.can_create_estimates === true
  && require('../../config/feature-gates').walkupTechEstimateLive();

// What changes in each of the office's sources. One that is not named here is not read.
function sourceRules(payer, opensEstimates) {
  const notPayers = (source) => ({
    query: (...args) => source.query(...args).whereNotIn('inv.id', [...payer.payerInvoiceIds]),
  });
  // A declined estimate is left out whole: created and sent alone would read as still open.
  // Without its id the row carries no link.
  const estimate = (source) => {
    const shown = plain(source, `Estimate ${source.key.slice('estimate_'.length)}`);
    return {
      ...shown,
      map: (row) => (opensEstimates ? shown.map(row) : { ...shown.map(row), metadata: {} }),
      query: (...args) => namedToTechnicians(source.query(...args), 'est').whereRaw("est.status IS DISTINCT FROM 'declined'"),
    };
  };
  const asIs = () => ({});
  return {
    service: asIs, scheduled: asIs, review: asIs,
    voice: phoneCall, legacy_call: phoneCall,
    invoice_created: notPayers, invoice_sent: notPayers, invoice_viewed: notPayers, invoice_paid: notPayers,
    estimate_created: estimate, estimate_sent: estimate, estimate_viewed: estimate, estimate_accepted: estimate,
    // Only the emails: a note is the office's own.
    interaction: (source) => ({
      query: (...args) => source.query(...args).where('i.interaction_type', 'email_outbound'),
      search: "'Email: ' || coalesce(i.subject, '')",
      map: (row) => ({ id: row.event_key, type: 'interaction', title: `Email: ${row.subject || 'no subject'}`, description: '', date: row.event_at, metadata: {} }),
    }),
    sms: (source) => showing({ ...source, query: (...args) => withSender(source.query(...args)) },
      ['m.message_type', 'm.metadata', 'm.twilio_sid', db.raw(`${senderSql} AS sender`)], readableTexts),
    payment: (source) => showing(source, ['p.payer_id', 'p.metadata', 'p.stripe_payment_intent_id', 'p.stripe_charge_id'],
      (rows) => rows.filter((row) => !row.payer_id && !payer.isPayerLinked(row))),
  };
}

async function techCustomerTimeline(req, customerId, query) {
  const payer = await loadLivePayerLinkage(customerId);
  if (payer.failed) throw new Error('Who pays this customer\'s invoices could not be checked');
  const rules = sourceRules(payer, mayOpenEstimates(req));
  return listCustomerTimeline(db, customerId, query, {
    narrow: (source) => (rules[source.key] ? { ...source, ...rules[source.key](source) } : null),
  });
}

module.exports = { techCustomerTimeline, mayOpenEstimates };
