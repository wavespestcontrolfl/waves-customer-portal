// Who pays for a visit being booked (owner 2026-12-29: the bill goes to the payer, the tenant gets only the confirmation).
// A payer may be saved with just a name. Until it has an invoice email it is "not confirmed": the visit still bills to it,
// so nobody asks the tenant for a card or money, the office has a bell and the technician's brief says so.
const db = require('../models/db');
const { fitAction } = require('./admin-alert-names');
const { etDateString } = require('../utils/datetime-et');

const refuse = (status, message) => { throw Object.assign(new Error(message), { statusCode: status, status, isOperational: true }); };

// The account's own payer, for the form to start on. Office only: a technician never sees who pays.
async function accountPayer(req) {
  const { customerId } = req.query;
  if (!customerId || req.techRole !== 'admin') return {};
  const payer = await db('payers as p').join('customers as c', 'c.payer_id', 'p.id').where({ 'c.id': customerId, 'p.active': true })
    .first('p.id', 'p.display_name', 'p.company_name', 'p.ap_email', 'p.ap_phone');
  return payer ? { payer } : {};
}

// The columns every visit of this booking carries: {} leaves it to the account. selfPayOverride: the customer pays for this
// one although the account bills someone else.
async function bookingPayerStamp({ payerId, selfPayOverride, prepaid, billingTerm } = {}) {
  if (payerId === undefined || payerId === null || payerId === '') return selfPayOverride === true ? { payer_id: null, self_pay_override: true } : {};
  if (prepaid || billingTerm === 'prepay_annual') refuse(422, 'Someone else pays for this visit, so turn prepay off.');
  const id = Number(payerId);
  const payer = Number.isInteger(id) && id > 0 && await db('payers').where({ id, active: true }).first('id');
  if (!payer) refuse(400, 'That payer is no longer active. Choose who pays again.');
  return { payer_id: payer.id };
}

// The SQL the schedule feeds select, over their `bill_to_payer` join.
const PAYER_UNCONFIRMED_SQL = "(bill_to_payer.id IS NOT NULL AND COALESCE(TRIM(bill_to_payer.ap_email), '') = '') as payer_unconfirmed";

// Every payer with no invoice email that an upcoming open visit bills to.
async function loadUnconfirmedPayers() {
  const rows = await db('scheduled_services as v').join('customers as c', 'c.id', 'v.customer_id')
    .joinRaw('JOIN payers AS p ON p.active AND p.id = COALESCE(v.payer_id, CASE WHEN v.self_pay_override THEN NULL ELSE c.payer_id END)')
    .whereRaw("COALESCE(TRIM(p.ap_email), '') = ''")
    .whereIn('v.status', ['pending', 'confirmed', 'en_route', 'on_site']).where('v.scheduled_date', '>=', etDateString())
    .groupBy('p.id', 'p.display_name').select('p.id', 'p.display_name').count('v.id as visits');
  return rows.map((row) => ({
    id: String(row.id),
    metadata: { payerId: String(row.id) },
    spec: {
      area: 'Billing', severity: 'needs-you', who: 'person', link: '/admin/payers', doneWhen: 'payer_email_added',
      action: fitAction('Billing', row.display_name, [(who) => `get an invoice email for ${who}`, () => 'get an invoice email for a payer']),
      why: `${Number(row.visits) === 1 ? 'A booked visit bills' : `${row.visits} booked visits bill`} to them, and no invoice can be sent yet.`,
      subject: { type: 'check', id: `payer-${row.id}` },
    },
  }));
}

const PAYER_UNCONFIRMED_KIND = {
  prefix: 'payer-unconfirmed:', category: 'billing', load: loadUnconfirmedPayers, backlog: true,
  done: 'Invoice email was added, or no booked visit bills to them',
  group: { area: 'Billing', action: (n) => `${n === 1 ? '1 more payer needs' : `${n} more payers need`} an invoice email`, link: '/admin/payers' },
};

module.exports = { accountPayer, bookingPayerStamp, PAYER_UNCONFIRMED_SQL, PAYER_UNCONFIRMED_KIND };
