'use strict';

const addressparser = require('nodemailer/lib/addressparser');
const { normalizeIrrigationEmailContacts } = require('../irrigation-email-contacts');
const CUSTOMER_EMAIL_COLS = Object.freeze(['email', 'service_contact_email', 'service_contact2_email', 'service_contact3_email']);

// Shared customer-linkage helper for a Gmail SENT row (a person's reply, not
// an automated send — email-sync.js never classifies or links these at sync
// time; see upsertEmail's outbound branch). Used by BOTH email-operational-
// actions.js (intake: is this SENT row a staff promise, and to whom?) and
// sms-commitment-fulfillment.js's evidence loader (is this SENT row a
// person's reply to THIS customer's ask?) so the linkage rule has exactly
// one definition (coordinator correction #2, 2026-09-29).
//
// A SENT row belongs to a customer when EITHER:
//   (a) its gmail_thread_id has an inbound row already linked to that
//       customer (the sync's own from_address match, run at insert time for
//       every INBOUND row) — the normal case, since both real send paths
//       (admin Email tab, the Intelligence Bar's approved sendEmailReply)
//       reply into the SAME Gmail thread as the customer's own message; or
//   (b) its recipients (To + Cc + Bcc) equal — case/trim-insensitive —
//       exactly one active customer's own email (customers.email is UNIQUE, so this can only
//       be ambiguous if a thread mixes customers, never from the email
//       column itself).
// Either branch returning more than one distinct customer is ambiguous and
// resolves to NO customer — never a guess.
//
// SEO outreach (server/services/seo/link-prospect-outreach.js) also sends
// SENT rows, but to prospects' own domains, which are neither threaded with
// a customer's inbound mail nor equal to any active customer's email — this
// linkage rule excludes them by construction, with no separate marker
// needed (design note §1, and coordinator correction #1).
function personSentFilter(alias) {
  // label_ids is stored as a JSON array of Gmail label strings (email-
  // sync.js upsertEmail). SENT + INBOX is a self-addressed control message,
  // which the sync itself keeps classified as ordinary inbound mail — this
  // filter matches that same carve-out (email-sync.js:395-403) so a self-
  // addressed row is never read as a person's reply here either.
  // jsonb_exists(), not the `?` operator: knex's own raw-query placeholder
  // syntax also uses `?`, so a literal `?` in whereRaw collides with it.
  return `jsonb_exists(${alias}.label_ids::jsonb, 'SENT') AND NOT jsonb_exists(${alias}.label_ids::jsonb, 'INBOX')`;
}

// Gmail's own to_address column is the raw header VALUE, never a bare
// address — "Jamie Fixture <jamie@example.invalid>", or a comma-separated
// list for multiple recipients (owner diagnostic, 2026-09-29: 23 SENT rows
// to gmail.com resolved to no one because of this — the raw value was
// compared directly against customers.email). Parse it as an RFC 5322
// address list (nodemailer's parser: display names, quoted commas, groups)
// and keep only the mailbox addresses — never an email-shaped display name
// ('"customer@example.invalid" <office@wavespestcontrol.com>' is a send to
// the office, not to that customer; pre-push audit, 2026-09-30).
function extractEmailAddresses(raw) {
  const flat = (list) => list.flatMap((entry) => (entry.group ? flat(entry.group) : [entry.address]));
  const addresses = flat(addressparser(String(raw || '')))
    .map((a) => String(a || '').trim().toLowerCase())
    .filter((a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a));
  return [...new Set(addresses)];
}

// All normalized mailbox addresses on a customers row (primary, service
// contacts 1–3, and JSONB irrigation_email_contacts array).
function customerContactEmails(row) {
  if (!row || typeof row !== 'object') return [];
  const scalar = CUSTOMER_EMAIL_COLS.flatMap((col) => extractEmailAddresses(row[col]));
  const irrigation = normalizeIrrigationEmailContacts(row.irrigation_email_contacts);
  return [...new Set([...scalar, ...irrigation])];
}

// The same addresses in SQL, each compared whole: narrows a customers query to who has `address` anywhere on file.
const ADDRESSES_SQL = `regexp_split_to_array(LOWER(CONCAT_WS(' ', ${CUSTOMER_EMAIL_COLS.join(', ')}, irrigation_email_contacts::text)), '[][[:space:],;:<>(){}"]+')`;
const whereCustomerAddress = (customers, address) => customers.whereRaw(`? = ANY(${ADDRESSES_SQL})`, [String(address).trim().toLowerCase()]);

// Every recipient of a send: To, Cc AND Bcc, parsed the same way. A staff
// send with customer A in To and customer B in Cc/Bcc reached both, so every
// linkage check below runs against this full set (Codex, 2026-09-30).
function recipientAddresses(row) {
  return [...new Set([row.to_address, row.cc_address, row.bcc_address].flatMap(extractEmailAddresses))];
}

// `asOf` (optional): judge the thread as it stood then. Only mail stored
// before that time counts, so a customer who joined the thread later does
// not change who an older send belonged to (the auto-dispatch proofreader
// replay, Codex #6258 r7). Without it the thread is read as it stands now.
const storedBefore = (asOf) => (q) => { if (asOf) q.where('created_at', '<', asOf); };

// A send in the customer's thread counts as reaching THAT customer only
// when its own recipients prove it: some recipient (To/Cc/Bcc) is the
// customer's email or an address the customer wrote to us from in this
// thread, and none is another active customer's email. Forwarding the
// thread internally, or replying to someone else on it, never closes the
// customer's ask (pre-push audit, 2026-09-30).
async function threadSendReachesCustomer(conn, row, customerId, asOf) {
  const recipients = recipientAddresses(row);
  if (!recipients.length) return false;
  const customer = await conn('customers').where({ id: customerId }).whereNull('deleted_at').first('email');
  if (!customer) return false;
  const inboundFrom = await conn('emails')
    .where({ gmail_thread_id: row.gmail_thread_id, customer_id: customerId })
    .modify(storedBefore(asOf))
    .whereNotNull('from_address').pluck('from_address');
  const customerAddresses = new Set([customer.email, ...inboundFrom].flatMap(extractEmailAddresses));
  if (!recipients.some((a) => customerAddresses.has(a))) return false;
  const others = await conn('customers').whereNull('deleted_at').whereNotNull('email')
    .whereNot('id', customerId)
    .whereIn(conn.raw('LOWER(TRIM(email))'), recipients).first('id');
  return !others;
}

// The recipients of a send, only when they are all known: null for a row with nothing to link on, or
// with Cc/Bcc never captured. Shared by emailCustomerLink and every batched reader of the same
// rule, so the guard has one definition.
function capturedRecipients(row) {
  // A send may name its customer only in Cc or Bcc (an empty To).
  if (!row?.gmail_thread_id && !row?.to_address && !row?.cc_address && !row?.bcc_address) return null;
  // Cc/Bcc never captured (a row synced before capture existed, or a caller
  // that did not select them): who else the send reached is unknown, so it
  // never links to a customer. A captured "no Cc/Bcc" is '', not NULL.
  if (row.cc_address == null || row.bcc_address == null) return null;
  return recipientAddresses(row);
}

// The linkage with its reason: { customerId, namesNoCustomer }. customerId is
// the one customer the send links to, else null. namesNoCustomer is true only
// when the send provably names no customer: its Cc and Bcc were captured, no
// customer wrote in its thread, and no recipient is an active customer's
// email. Every other null is a send the linkage cannot settle (Cc or Bcc never
// captured, a mixed thread, a thread customer the send does not provably
// reach, recipients naming two customers), never "nobody's".
async function emailCustomerLink(conn, row, { asOf } = {}) {
  const unsettled = { customerId: null, namesNoCustomer: false };
  if (!capturedRecipients(row)) return unsettled;
  if (row.gmail_thread_id) {
    const threadCustomers = await conn('emails')
      .where({ gmail_thread_id: row.gmail_thread_id })
      .whereNotNull('customer_id')
      .modify(storedBefore(asOf))
      .modify((q) => { if (row.id) q.whereNot('id', row.id); })
      .distinct('customer_id').pluck('customer_id');
    if (threadCustomers.length > 1) return unsettled; // a mixed thread never guesses
    if (threadCustomers.length === 1) {
      return (await threadSendReachesCustomer(conn, row, threadCustomers[0], asOf))
        ? { customerId: threadCustomers[0], namesNoCustomer: false } : unsettled;
    }
  }
  const recipients = recipientAddresses(row);
  if (!recipients.length) return unsettled;
  // Multiple recipients: resolve only when the addresses collectively name
  // exactly one distinct active customer — never "the first one," and
  // never guess between two different customers on the same send.
  const matches = await conn('customers').whereNull('deleted_at').whereNotNull('email')
    .whereIn(conn.raw('LOWER(TRIM(email))'), recipients).pluck('id');
  const distinct = [...new Set(matches)];
  if (distinct.length === 1) return { customerId: distinct[0], namesNoCustomer: false };
  return { customerId: null, namesNoCustomer: distinct.length === 0 };
}

module.exports = {
  personSentFilter, emailCustomerLink, extractEmailAddresses, capturedRecipients,
  CUSTOMER_EMAIL_COLS, customerContactEmails, whereCustomerAddress,
};
