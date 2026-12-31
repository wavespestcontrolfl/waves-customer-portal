/**
 * Bills that may already cover the same job, for a money card's "check before approving" lines. Read only.
 *
 * A check by visit alone misses the real case (Dec 28): a job at a customer's house was billed by hand on the property
 * manager's OWN customer record, linked to no visit, with the address only in the invoice's text. So this reads the live
 * bills of the last 60 days on
 *   - this customer;
 *   - every other customer record at the same street address;
 *   - a customer record that matches the payer (same billing email, phone or name);
 *   - and any bill addressed to that payer,
 * and keeps the ones that are this customer's, that name this address, or that sit on the payer's record with no visit.
 * It only warns. A read that fails throws, so the card is refused rather than shown without the check.
 */
const { canonicalizeStreetWords, normalizeZip, stripTrailingUnit, streetKey, STREET_SUFFIX_CANON, DIRECTIONAL_CANON } = require('../customer-property-address-keys');
const { addETDays, startOfETDay, etDateString } = require('../../utils/datetime-et');

const WINDOW_DAYS = 60;
const MAX_SHOWN = 5;
const NO_LONGER_OWED = ['void', 'canceled', 'cancelled', 'refunded'];
// A bill that was only sent, opened or went overdue since the card is not a change, so the card says one word for those.
const STATE = { draft: 'draft', sending: 'unpaid', sent: 'unpaid', viewed: 'unpaid', overdue: 'unpaid', processing: 'payment on its way', paid: 'paid', prepaid: 'paid' };
const toCents = (amount) => Math.round(Number(amount || 0) * 100);
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
// A scheduled bill with no send time, or out of tries, is parked for a person. It may have gone out already (a send that broke off), so
// the card does not say either way.
function statusWord(invoice) {
  if (invoice.status !== 'scheduled') return STATE[invoice.status] || invoice.status;
  return invoice.scheduled_send_at && Number(invoice.scheduled_send_attempts || 0) < 5 ? 'set to send' : 'on hold';
}
function stateOf(invoice) {
  const paid = toCents(invoice.amount_paid);
  const credit = toCents(invoice.credit_applied);
  return [statusWord(invoice), paid > 0 && `${dollars(paid)} paid so far`, credit > 0 && `${dollars(credit)} credit used`].filter(Boolean).join(', ');
}
const RECORD_COLUMNS = ['id', 'first_name', 'last_name', 'company_name', 'address_line1', 'zip'];

const words = (value) => ` ${canonicalizeStreetWords(String(value || '').replace(/[^a-z0-9]+/gi, ' ')).trim()} `;
const lower = (value) => String(value || '').trim().toLowerCase();

const SUFFIXES = new Set(Object.values(STREET_SUFFIX_CANON));
const DIRECTIONS = new Set(Object.values(DIRECTIONAL_CANON));

// "120 Sample Creek Dr E" -> house 120, name "sample creek", suffix drive, direction east. Null without a house number and a name.
function streetMark(line1) {
  const parts = words(stripTrailingUnit(line1)).trim().split(' ');
  if (!/^\d+[a-z]?$/.test(parts[0]) || parts.length < 2) return null;
  const drop = (from, at) => (parts.length > 2 && from.has(parts.at(at)) ? parts.splice(at, 1)[0] : null);
  const direction = drop(DIRECTIONS, 1) || drop(DIRECTIONS, -1);
  const suffix = drop(SUFFIXES, -1);
  return { house: parts[0], name: parts.slice(1).join(' '), suffix, direction };
}

// A bill typed by hand often leaves the "Drive" or the "East" out, so a missing one still matches; a different one ("Heron
// Ave", "South Heron Dr") or a longer street name ("Heron Bay Ave") does not.
function mentions(text, mark) {
  const written = new RegExp(` ${mark.house} (?:(${[...DIRECTIONS].join('|')}) )?${mark.name} (\\S*) ?(\\S*)`, 'g');
  const differs = (said, own) => Boolean(said && own && said !== own);
  return [...text.matchAll(written)].some(([, before, next, after]) => {
    const suffix = SUFFIXES.has(next) ? next : null;
    if (!suffix && SUFFIXES.has(after)) return false;
    return !differs(suffix, mark.suffix) && !differs(before || [next, after].find((word) => DIRECTIONS.has(word)), mark.direction);
  });
}

const namesStreet = (value, marks) => {
  const text = words(typeof value === 'string' ? value : JSON.stringify(value ?? ''));
  return marks.some((mark) => mentions(text, mark));
};

async function recordsAtAddress(conn, addresses) {
  const found = [];
  for (const { line1, zip } of addresses) {
    const mark = streetMark(line1);
    if (!mark || !normalizeZip(zip)) continue;
    const rows = await conn('customers').whereNull('deleted_at')
      .where('address_line1', 'ilike', `${mark.house} %`).where('zip', 'like', `${normalizeZip(zip)}%`).select(RECORD_COLUMNS);
    found.push(...rows.filter((row) => streetKey(row.address_line1) === streetKey(line1)));
  }
  return found;
}

// The payer's own customer record(s). Names compare whole: a shared surname is not the payer.
async function recordsOfPayer(conn, payerId) {
  if (!payerId) return [];
  const payer = await conn('payers').where({ id: payerId }).first('display_name', 'company_name', 'ap_email', 'ap_phone');
  if (!payer) return [];
  const names = [payer.display_name, payer.company_name].map(lower).filter(Boolean);
  const email = lower(payer.ap_email);
  const phone = String(payer.ap_phone || '').replace(/\D/g, '').slice(-10);
  return conn('customers').whereNull('deleted_at').where((same) => {
    same.whereRaw('false');
    if (email) {
      same.orWhereRaw('LOWER(TRIM(email)) = ?', [email])
        .orWhereIn('id', conn('notification_prefs').whereRaw('LOWER(TRIM(billing_email)) = ?', [email]).select('customer_id'));
    }
    if (phone.length === 10) same.orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phone]);
    for (const name of names) {
      same.orWhereRaw("LOWER(TRIM(CONCAT_WS(' ', first_name, last_name))) = ?", [name]).orWhereRaw('LOWER(TRIM(company_name)) = ?', [name]);
    }
  }).select(RECORD_COLUMNS);
}

// Why a bill may be for this job, in the card's words, or null when nothing ties it to the job.
function tieOf(invoice, { customerId, payerRecordIds, neighborIds, marks }) {
  if (String(invoice.customer_id) === String(customerId)) return 'is already on this customer’s account';
  const onPayer = payerRecordIds.has(String(invoice.customer_id));
  const place = onPayer ? 'is on a customer record that matches the payer' : 'is on another customer record';
  if ([invoice.title, invoice.notes, invoice.line_items, invoice.customer_address_snapshot, invoice.visit_line1, invoice.property_line1].some((part) => namesStreet(part, marks))) return `${place} and seems to name this address`;
  if (neighborIds.has(String(invoice.customer_id))) return 'is on another customer record at this address';
  return onPayer && !invoice.scheduled_service_id && !invoice.service_record_id ? `${place} and is linked to no visit` : null;
}

/**
 * @param customer the customers row (id, address_line1, zip); their saved properties are read here
 * @param scheduledServiceId the visit being billed, if any: its own address counts too (it can be a former property)
 * @returns [{ id, number, state, cents, date, tie }], newest first, the bills tied only by the payer last
 */
async function findEarlierBills(conn, { customer, payerId = null, scheduledServiceId = null, exceptInvoiceIds = [] }) {
  const customerId = customer.id;
  const properties = await conn('customer_properties').where({ customer_id: customerId }).select('address_line1', 'zip');
  const visit = scheduledServiceId ? await conn('scheduled_services').where({ id: scheduledServiceId })
    .first('service_address_line1 as address_line1', 'service_address_zip as zip') : null;
  const addresses = [customer, ...properties, visit].filter(Boolean).map((place) => ({ line1: place.address_line1, zip: place.zip }));
  const [neighbors, payerRecords] = [await recordsAtAddress(conn, addresses), await recordsOfPayer(conn, payerId)];
  const customerIds = [...new Set([customerId, ...neighbors.map((r) => r.id), ...payerRecords.map((r) => r.id)].map(String))];
  const places = addresses.map(({ line1, zip }) => ({ house: streetMark(line1)?.house, zip: normalizeZip(zip) })).filter((place) => place.house && place.zip);
  const since = startOfETDay(addETDays(new Date(), -WINDOW_DAYS));
  // The linked visit's own address, stamped or from its saved property: a payer's bill can be for a home that is not that
  // customer record's main address.
  const invoices = await conn('invoices')
    .leftJoin('service_records as record', 'record.id', 'invoices.service_record_id')
    .joinRaw('LEFT JOIN scheduled_services AS visit ON visit.id = COALESCE(invoices.scheduled_service_id, record.scheduled_service_id)')
    .leftJoin('customer_properties as property', 'property.id', 'visit.property_id')
    .where((bill) => {
      bill.whereIn('invoices.customer_id', customerIds);
      if (payerId) bill.orWhere({ 'invoices.payer_id': payerId });
      // A visit at one of these addresses, whoever's account it is on; tieOf then compares the whole street.
      for (const { house, zip } of places) {
        bill.orWhere((at) => at.where('visit.service_address_line1', 'ilike', `${house} %`).where('visit.service_address_zip', 'like', `${zip}%`))
          .orWhere((at) => at.where('property.address_line1', 'ilike', `${house} %`).where('property.zip', 'like', `${zip}%`));
      }
    })
    .whereNotIn('invoices.status', NO_LONGER_OWED).where('invoices.created_at', '>=', since).orderBy('invoices.created_at', 'desc').orderBy('invoices.id')
    .select('visit.service_address_line1 as visit_line1', 'property.address_line1 as property_line1', ...['id', 'customer_id', 'invoice_number', 'status', 'total',
      'amount_paid', 'credit_applied', 'scheduled_send_at', 'scheduled_send_attempts', 'created_at', 'title', 'notes', 'line_items', 'customer_address_snapshot', 'scheduled_service_id', 'service_record_id'].map((column) => `invoices.${column}`));
  const context = {
    customerId, payerRecordIds: new Set(payerRecords.map((r) => String(r.id))), neighborIds: new Set(neighbors.map((r) => String(r.id))),
    marks: addresses.map(({ line1 }) => streetMark(line1)).filter(Boolean),
  };
  const except = new Set(exceptInvoiceIds.map(String));
  return invoices.filter((row) => !except.has(String(row.id))).map((row) => ({
    id: String(row.id), number: row.invoice_number || 'an invoice with no number', state: stateOf(row),
    cents: toCents(row.total), date: etDateString(row.created_at), tie: tieOf(row, context),
  })).filter((bill) => bill.tie).sort((a, b) => /no visit$/.test(a.tie) - /no visit$/.test(b.tie));
}

// The card's lines: one per bill, at most five, then how many more there are.
function earlierBillLines(bills) {
  const shown = bills.slice(0, MAX_SHOWN).map((bill) => ({
    kind: 'billing', text: `Check it is not billed twice: ${bill.number} (${dollars(bill.cents)}, ${bill.state}, made ${bill.date}) ${bill.tie}.`,
  }));
  const more = bills.length - shown.length;
  return more > 0 ? [...shown, { kind: 'billing', text: `Check it is not billed twice: ${more} more bill${more === 1 ? '' : 's'} from the last ${WINDOW_DAYS} days also match${more === 1 ? 'es' : ''}.` }] : shown;
}

// What a card pins: which bills it named, for how much, whether they are paid, and why they match.
const earlierBillsPin = (bills) => bills.map((bill) => `${bill.id}:${bill.cents}:${bill.state}:${bill.tie}`).sort();

module.exports = { findEarlierBills, earlierBillLines, earlierBillsPin };
