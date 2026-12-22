const { KNOWN_CALLER_PHONE_COLS, canonPhoneExprSql } = require('../utils/known-caller-phone');

/**
 * Who called, for an inbound call whose dialed line proves no source
 * (owner 2026-12-21). It says nothing about how the caller found Waves.
 *
 * The rules live in SQL only, first match wins, so a row's label, the source
 * sort and the month totals can never disagree. `when` reads the joins that
 * addCallerTypeJoins adds: caller_customer (the call's linked customer),
 * known_customer and known_lead (the earliest live record holding the caller's
 * number). A record made by or after the call does not make the caller an
 * existing customer.
 */
const NATURE_SQL = "(CASE WHEN cl.v2_extraction_status = 'valid' THEN cl.ai_extraction_enriched->>'call_nature' END)";

const CALLER_TYPES = [
  {
    key: 'existing_customer',
    label: 'Existing customer',
    basis: 'A customer record for this caller existed before the call.',
    when: `(caller_customer.deleted_at IS NULL AND caller_customer.created_at < cl.created_at)
      OR known_customer.first_at < cl.created_at`,
  },
  {
    key: 'spam_vendor',
    label: 'Spam or vendor',
    basis: 'The call was marked as spam, a sales pitch or a vendor.',
    when: `cl.invalid_reason IN ('spam', 'solicitor') OR cl.processing_status = 'spam'
      OR cl.disposition = 'spam_discarded'
      OR ${NATURE_SQL} IN ('spam_solicitation', 'robocall', 'vendor_or_partner')`,
  },
  {
    key: 'new_lead',
    label: 'New lead',
    basis: 'The caller was not a customer yet and has a lead on file, or asked about new service on the call.',
    when: `known_lead.first_at < cl.created_at + interval '1 day' OR ${NATURE_SQL} = 'new_lead'`,
  },
  {
    key: 'short_call',
    label: 'Short call, no details',
    basis: 'The call was silent, or ended in under a minute with nothing recorded to read.',
    when: `cl.invalid_reason = 'silent' OR ${NATURE_SQL} = 'silent_or_noise'
      OR (cl.processing_status IS NULL AND cl.duration_seconds < 60)`,
  },
  {
    key: 'other',
    label: 'Other call',
    basis: 'The call does not show a customer, a new lead, spam or a vendor.',
    when: 'TRUE',
  },
];

const CALLER_TYPE_BY_KEY = new Map(CALLER_TYPES.map((type) => [type.key, type]));

function callerTypeCaseSql(field) {
  return `(CASE ${CALLER_TYPES.map((type) => `WHEN ${type.when} THEN '${type[field]}'`).join('\n    ')} END)`;
}

const phoneKeySql = (column) => `NULLIF(${canonPhoneExprSql(column)}, '')`;

// The earliest live record per phone number: one row per number, so the join
// never repeats a call.
function earliestByPhone(conn, table, columns) {
  return conn
    .select(conn.raw(`${phoneKeySql('numbers.phone')} as phone_key`))
    .min({ first_at: `${table}.created_at` })
    .from(table)
    .joinRaw(`CROSS JOIN LATERAL (VALUES ${columns.map((column) => `(${table}.${column})`).join(', ')}) AS numbers(phone)`)
    .whereNull(`${table}.deleted_at`)
    .groupBy('phone_key');
}

function addCallerTypeJoins(query, conn) {
  const callerKey = conn.raw(phoneKeySql('cl.from_phone'));
  return query
    .leftJoin('customers as caller_customer', 'caller_customer.id', 'cl.customer_id')
    .leftJoin(earliestByPhone(conn, 'customers', KNOWN_CALLER_PHONE_COLS).as('known_customer'), 'known_customer.phone_key', callerKey)
    .leftJoin(earliestByPhone(conn, 'leads', ['phone']).as('known_lead'), 'known_lead.phone_key', callerKey);
}

module.exports = { CALLER_TYPE_BY_KEY, addCallerTypeJoins, callerTypeCaseSql };
