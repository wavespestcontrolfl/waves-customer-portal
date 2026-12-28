/**
 * The buyer-view columns of the monthly financial snapshot (owner approved 2026-11-26). Read-only: sends nothing,
 * charges nothing, writes nothing. monthly-financial-snapshot.js calls buyerColumns() inside its REPEATABLE READ
 * transaction and stores the result.
 *
 *   owner_field_hours / owner_field_allowance   the owner's completed stops x the job-costing standard minutes, x the
 *                                               owner field hourly rate in effect on the month's last day
 *   book_gross_margin_pct                       P&L basis (buildPnlReport): revenue - COGS categories - pay-run wages (when
 *                                               GATE_PNL_PAY_RUN_WAGES) - owner field allowance, over revenue
 *   sde                                         EBITDA = P&L net income + depreciation + interest. The books carry no owner
 *                                               pay, so this is the cash before any owner pay.
 *   owner_paid_profit                           sde - owner office allowance - owner field allowance
 *   recurring_revenue / recurring_mature_revenue / autopay_renewing_share
 *                                               visit revenue (service_records.revenue, job-costing's stored figure) of plan
 *                                               members, of members at least 12 months old, and its share on chargeable autopay
 *   eligible_job_revenue                        completed-visit revenue of every customer but the test accounts (the share's denominator)
 *   prepaid_owed                                annual-prepay money collected for visits not done by month end, less refunds
 *
 * Where each rule lives (CLAUDE.md rule 22): standard minutes = job-costing JOB_COST_STANDARD / standardLaborMinutesFor;
 * what a visit earns = job-costing (read from service_records.revenue, never restated); plan members = billing-lane
 * MEMBERSHIP_TIER_SQL; internal test accounts = mrr-breakdown excludeInternalTestCustomers; chargeable autopay =
 * autopay-eligibility autopayActivePredicate; paid prepay terms = annual-prepay-renewals coveredTermsAsOf; the owner and the
 * owner's stops at standard minutes = ops-buyer-metrics (resolveOwnerTechnician, ownerStopRows, standardStopMinutes); the P&L = pnl-report buildPnlReport.
 */

const { MEMBERSHIP_TIER_SQL } = require('./billing-lane');
const { excludeInternalTestCustomers } = require('./mrr-breakdown');
const { autopayActivePredicate } = require('./autopay-eligibility');
const { LABEL_ONLY_REALIGN_LANES } = require('./self-booking-plan-sync');
const { resolveOwnerTechnician, ownerStopRows, standardStopMinutes } = require('./ops-buyer-metrics');

// Booked costs that are not the business's running costs. Home Office is the owner's home rent and home bills (owner 2026-12-28).
const NOT_IN_EBITDA = ['Interest', 'Depreciation', 'Home Office'];
// Phone and internet bills the owner also uses at home: only the business share is deductible, and only it is a business cost.
const SHARED_WITH_HOME = 'Utilities';
const MATURE_PLAN_MONTHS = 12;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Hours x hourly rate in dollars, taken on integers (hundredths of an hour x cents) and rounded once to whole cents:
 * 2.50 h x $21.29 = 53.225 -> 53.23. Both inputs are exact to two decimals (numeric(6,2), numeric(8,2)). Null or 0 on
 * either one = not counted (0).
 */
function timeAllowance(hours, hourlyRate) {
  const hundredths = Math.round(num(hours) * 100);
  const rateCents = Math.round(num(hourlyRate) * 100);
  if (hundredths <= 0 || rateCents <= 0) return 0;
  return Math.round((hundredths * rateCents) / 100) / 100;
}

/**
 * The owner for the snapshot: ops-buyer-metrics.js resolveOwnerTechnician (the ONE active field technician with the admin
 * role whose phone is a known owner phone; none or several = unavailable, so null here), plus whether that row is a W-2
 * employee (onPayroll: a paycheck, not an allowance, pays for the owner's time).
 */
async function ownerForSnapshot(db) {
  const owner = await resolveOwnerTechnician(db);
  if (!owner.id) return null;
  const row = await db('technicians').where({ id: owner.id }).first('employment_type');
  return { id: owner.id, onPayroll: !!row && row.employment_type === 'w2' };
}

/**
 * Minutes of the owner's field time in [startDate, endDate]: ops-buyer-metrics.js ownerStopRows (per physical stop, a
 * grouped visit is one stop) at the job-costing standard minutes of every service done there plus one configured drive
 * (standardStopMinutes). App tap spans are never read. Every completed stop counts, callbacks included.
 */
async function ownerFieldMinutes(db, ownerId, startDate, endDate) {
  const standard = require('./job-costing');
  // The drive is the configured Average Drive Time job-costing charges each stop, refreshed and read the way ops-buyer-metrics does.
  await standard.refreshDriveTimeSetting(db);
  const stops = await ownerStopRows(db, ownerId, startDate, endDate);
  return { minutes: standardStopMinutes(stops, standard, standard.standardDriveMinutes()), stops: stops.length };
}

/**
 * Owner field hours and allowance for a month. hours: null when the owner cannot be resolved. allowance: 0 when no rate
 * is set or a paycheck covers the time; null when a rate is set but the owner is not resolvable (unavailable).
 */
async function ownerFieldTime(db, financials, startDate, endDate) {
  const rate = num(financials && financials.owner_field_hourly_rate);
  const owner = await ownerForSnapshot(db);
  if (!owner) return { hours: null, allowance: rate > 0 ? null : 0, onPayroll: false };
  const { minutes } = await ownerFieldMinutes(db, owner.id, startDate, endDate);
  // Hundredths of an hour, the precision the column and the allowance both use.
  const hours = Math.round((minutes / 60) * 100) / 100;
  return { hours, allowance: owner.onPayroll ? 0 : timeAllowance(hours, rate), onPayroll: owner.onPayroll };
}

/** The part of a P&L category that is the owner's own: all of Home Office is in NOT_IN_EBITDA, this is his part of a shared bill. */
const homeShare = (category) => (category.name === SHARED_WITH_HOME ? num(category.nonDeductible) : 0);

/** The P&L's EBITDA: net income with depreciation (the asset schedule) and the NOT_IN_EBITDA ledger categories and the home share of shared bills added back. */
function ebitdaOf(pnl) {
  const categories = (pnl.operatingExpenses && pnl.operatingExpenses.categories) || [];
  const addedBack = categories
    .reduce((sum, c) => sum + (NOT_IN_EBITDA.includes(c.name) ? num(c.amount) : homeShare(c)), 0);
  return round2(num(pnl.netIncome) + num((pnl.deductions || {}).depreciation) + addedBack);
}

// numeric(7,2) holds up to 99999.99. A margin on a tiny revenue can be far past that: store no percent (the dollars are kept)
// instead of failing the whole snapshot write.
const MARGIN_PCT_LIMIT = 99999.99;
function bookMarginPct(profit, revenue) {
  if (!(revenue > 0)) return null;
  const pct = round2((profit / revenue) * 100);
  return Math.abs(pct) > MARGIN_PCT_LIMIT ? null : pct;
}

/** Profit figures of a month; all four are null when a paycheck covers the owner (the paycheck would have to be added back). */
function profitColumns({ pnl, officeAllowance, field, cashRevenue }) {
  const empty = { book_gross_profit: null, book_gross_margin_pct: null, owner_paid_profit: null, sde: null };
  if (field.onPayroll) return empty;
  const sde = ebitdaOf(pnl);
  if (field.allowance == null) return { ...empty, sde };
  return {
    // Dollars are stored beside the percent so a period's margin is total profit over total revenue: a month with no or
    // negative revenue has no percent but still has a profit (or loss) that belongs in the period.
    book_gross_profit: round2(num(pnl.grossProfit) - field.allowance),
    book_gross_margin_pct: bookMarginPct(num(pnl.grossProfit) - field.allowance, cashRevenue),
    owner_paid_profit: round2(sde - officeAllowance - field.allowance),
    sde,
  };
}

/**
 * Is this visit plan revenue, as of the visit's own date? Needs service_records `sr`, customers `c`, and LEFT JOINs of
 * scheduled_services `ss` and the services catalog `sv` (planVisitJoins). In order:
 *  1. the visit is its own recurring series (is_recurring) or belongs to an annual-prepay term: plan revenue;
 *  2. an identifiable one-time job is not plan revenue, whatever else is true of it (ONE_TIME_VISIT_SQL: its catalog service is
 *     billed one_time, or with no catalog link its service type names a one-time job or an inspection). That covers a tiered
 *     customer's standalone WDO inspection and a paid one-time booster that only hangs off a series (recurring_parent_id);
 *  3. a child visit of a recurring series (recurring_parent_id) is plan revenue;
 *  4. otherwise membership on the visit date: the tier FROZEN on the service record at completion (service_tier) where it was
 *     recorded, and only with VERIFIED provenance: completion-tier-snapshot writes NULL when it could not verify, and 'auto'
 *     for a label, so neither counts (a NULL needs the independent evidence above); else the customer's tier now
 *     (billing-lane MEMBERSHIP_TIER_SQL, not an auto-derived label), counted only after the plan started (PLAN_START_SQL) and
 *     before churned_at.
 * Offboarding clears the tier, so the markers, the frozen tier and the churn date keep a departed customer's earlier plan
 * visits counted. No cancel date exists for a customer whose tier was cleared without churned_at, so those are kept only
 * through the markers or the frozen tier.
 */
// When the customer's plan began: the earliest plan evidence (the first scheduled visit of a recurring series or annual-prepay
// term, or an annual-prepay term's start), else, for a customer with a tier and no such evidence, member_since (customer
// tenure), else created. Evidence wins because a customer can be a customer for years before the plan.
const PLAN_START_SQL = `COALESCE(
  LEAST(
    (SELECT MIN(pv.scheduled_date) FROM scheduled_services pv
      WHERE pv.customer_id = c.id AND (pv.is_recurring IS TRUE OR pv.recurring_parent_id IS NOT NULL OR pv.annual_prepay_term_id IS NOT NULL)),
    (SELECT MIN(pt.term_start) FROM annual_prepay_terms pt WHERE pt.customer_id = c.id)),
  c.member_since,
  (c.created_at AT TIME ZONE 'America/New_York')::date)`;
// The day a customer took their plan: the day they became a customer, unless they were one already and then accepted a plan
// estimate with no plan visit or prepaid term before it. The first visit alone is no proof of a sale: a plan older than the
// portal has its first visit here years after it was sold.
const PLAN_SOLD_SQL = `(SELECT CASE
    WHEN sold.accepted > sold.joined AND (sold.first_visit IS NULL OR sold.first_visit >= sold.accepted) THEN sold.accepted
    ELSE sold.joined END
  FROM (SELECT COALESCE(c.member_since, (c.created_at AT TIME ZONE 'America/New_York')::date) AS joined,
    (SELECT MIN((e.accepted_at AT TIME ZONE 'America/New_York')::date) FROM estimates e
      WHERE e.customer_id = c.id AND e.status = 'accepted' AND e.monthly_total > 0) AS accepted,
    LEAST(
      (SELECT MIN(pv.scheduled_date) FROM scheduled_services pv
        WHERE pv.customer_id = c.id AND (pv.is_recurring IS TRUE OR pv.recurring_parent_id IS NOT NULL OR pv.annual_prepay_term_id IS NOT NULL)),
      (SELECT MIN(pt.term_start) FROM annual_prepay_terms pt WHERE pt.customer_id = c.id)) AS first_visit) sold)`;
// The same one-time words the plan resolvers refuse (self-booking-plan-sync ONE_TIME_CATALOG_IDENTITY_RE), written without a
// question mark because knex reads one as a binding.
const ONE_TIME_VISIT_SQL = `COALESCE(sv.billing_type = 'one_time' OR (sv.id IS NULL
  AND COALESCE(ss.service_type, sr.service_type) ~* '(^|[^a-z0-9])(one[-_ ]time|onetime|clean[-_ ]out|cleanout|initial[-_ ]only|inspection)($|[^a-z0-9])'), false)`;
// MEMBERSHIP_TIER_SQL (billing-lane) pointed at the tier frozen on the service record instead of the customer's tier now.
const FROZEN_MEMBERSHIP_SQL = MEMBERSHIP_TIER_SQL.replaceAll('waveguard_tier', 'sr.service_tier');
// The customer's tier now is an auto-derived label, not a paying membership: SQL form of self-booking-plan-sync
// isAutoDerivedTierLabelRow (provenance 'auto', no positive monthly rate, a label-only billing lane).
const AUTO_LABEL_SQL = `COALESCE(c.waveguard_tier_source = 'auto' AND COALESCE(c.monthly_rate, 0) <= 0
  AND (c.billing_mode IS NULL OR c.billing_mode IN (${LABEL_ONLY_REALIGN_LANES.map((lane) => `'${lane}'`).join(', ')})), false)`;
const PLAN_VISIT_SQL = `(
  ss.is_recurring IS TRUE OR ss.annual_prepay_term_id IS NOT NULL
  OR (NOT ${ONE_TIME_VISIT_SQL}
      AND (ss.recurring_parent_id IS NOT NULL
        OR (CASE WHEN sr.service_tier IS NOT NULL
              THEN ${FROZEN_MEMBERSHIP_SQL} AND sr.service_tier_source IS NOT NULL AND sr.service_tier_source <> 'auto'
              ELSE ${MEMBERSHIP_TIER_SQL} AND NOT ${AUTO_LABEL_SQL}
                AND ${PLAN_START_SQL} <= sr.service_date
                AND (c.churned_at IS NULL OR sr.service_date <= c.churned_at)
            END))))`;

/** Joins the plan-visit rule needs onto a service_records `sr` query that already joins customers `c`. */
function planVisitJoins(query) {
  return query
    .leftJoin('scheduled_services as ss', 'ss.id', 'sr.scheduled_service_id')
    .leftJoin('services as sv', 'sv.id', 'sr.service_id');
}

/**
 * Visit revenue of plan members in the window (PLAN_VISIT_SQL), with the part from members at least 12 months old at the window start
 * (plan age by PLAN_START_SQL: plan evidence where it exists, member_since only for a tier-only customer)
 * and the part from customers on chargeable autopay (as of now: no history of a customer's payment method is kept).
 * Same revenue basis as the snapshot's completed_job_revenue, so recurring_revenue is a slice of it.
 */
async function recurringRevenue(db, startDate, endDate, now) {
  const autopay = autopayActivePredicate(now);
  const row = await planVisitJoins(db('service_records as sr').join('customers as c', 'c.id', 'sr.customer_id'))
    .whereBetween('sr.service_date', [startDate, endDate])
    .whereNotNull('sr.revenue')
    .whereRaw(PLAN_VISIT_SQL)
    .modify(excludeInternalTestCustomers(db))
    .select(
      db.raw('COALESCE(SUM(sr.revenue), 0)::text AS recurring'),
      db.raw(
        `COALESCE(SUM(sr.revenue) FILTER (WHERE ${PLAN_START_SQL} <= (?::date - make_interval(months => ?))), 0)::text AS mature`,
        [startDate, MATURE_PLAN_MONTHS],
      ),
      db.raw(`COALESCE(SUM(sr.revenue) FILTER (WHERE ${autopay.sql}), 0)::text AS autopay`, [autopay.binding]),
    )
    .first();
  const recurring = round2(row && row.recurring);
  return {
    recurring_revenue: recurring,
    recurring_mature_revenue: round2(row && row.mature),
    autopay_renewing_share: recurring > 0 ? Math.round((num(row.autopay) / recurring) * 10000) / 10000 : null,
  };
}

/**
 * The month's completed-visit revenue of every customer except the internal test accounts (visits with a revenue figure):
 * the population recurring_revenue is a slice of, stored in the same snapshot so the recurring share has one source.
 */
async function eligibleJobRevenue(db, startDate, endDate) {
  const row = await db('service_records as sr')
    .join('customers as c', 'c.id', 'sr.customer_id')
    .whereBetween('sr.service_date', [startDate, endDate])
    .whereNotNull('sr.revenue')
    .modify(excludeInternalTestCustomers(db))
    .select(db.raw('COALESCE(SUM(sr.revenue), 0)::text AS total'))
    .first();
  return round2(row && row.total);
}

/**
 * Money refunded against one prepay term's invoice by `endDate`, in dollars, or null when a refund exists that cannot be
 * placed. Refunds are the Stripe ledger's outflow rows (pnl-report outflowTransactionsQuery: refund, dispute and the like,
 * dated by when they happened).
 *  - A ledger row that names an invoice belongs to THAT invoice only: a sibling invoice paid on the same PaymentIntent or
 *    charge never charges its refund to this term.
 *  - A row with no invoice is attributed through the processor identifiers (the payment's PaymentIntent or charge) only when
 *    they map to exactly one invoice. When several invoices share them, such a row cannot be allocated: NULL.
 *  - A term with no invoice and no identifiers has nothing to match: 0 (never "every unlinked refund").
 * payments.refund_amount is a cumulative stamp with no date: when it is more than the ledger holds in total for the payment,
 * part of a refund has no date, so the month cannot be allocated: NULL.
 */
async function termRefunds(db, term, endDate) {
  const { outflowTransactionsQuery } = require('./pnl-report');
  const ids = { pi: term.payment_intent_id || null, charge: term.charge_id || null };
  if (!term.invoice_id && !ids.pi && !ids.charge) return 0;
  const ofPayment = (query) => query.where(function paymentIds() {
    this.whereRaw('false');
    if (ids.pi) this.orWhere('lp.stripe_payment_intent_id', ids.pi);
    if (ids.charge) this.orWhere('lp.stripe_charge_id', ids.charge);
  });
  const sum = (query) => query.select(db.raw('COALESCE(SUM(-spt.amount), 0)::text AS total')).first();
  const upTo = (date) => outflowTransactionsQuery(db, '1900-01-01', date);

  const named = term.invoice_id
    ? num((await sum(upTo(endDate).where('spt.invoice_id', term.invoice_id))).total)
    : 0;
  let unnamed = 0;
  if (ids.pi || ids.charge) {
    const sharing = await db('invoices').where(function invoicesOnPayment() {
      this.whereRaw('false');
      if (ids.pi) this.orWhere('stripe_payment_intent_id', ids.pi);
      if (ids.charge) this.orWhere('stripe_charge_id', ids.charge);
    }).count({ n: '*' }).first();
    const unnamedTotal = num((await sum(ofPayment(upTo(endDate)).whereNull('spt.invoice_id'))).total);
    if (num(sharing.n) > 1 && unnamedTotal !== 0) return null;
    unnamed = num(sharing.n) > 1 ? 0 : unnamedTotal;
  }
  const stamped = ids.pi || ids.charge
    ? await db('payments')
      .whereRaw("COALESCE(metadata->>'source', '') <> 'invoice_refund'")
      .where(function paymentOfTermInvoice() {
        this.whereRaw('false');
        if (ids.pi) this.orWhere('stripe_payment_intent_id', ids.pi);
        if (ids.charge) this.orWhere('stripe_charge_id', ids.charge);
      })
      .select(db.raw('COALESCE(SUM(refund_amount), 0)::text AS total'))
      .first()
    : { total: 0 };
  // Everything the ledger holds for the payment, whichever invoice it names, to compare with the payment's own stamp.
  const ledgerForPayment = ids.pi || ids.charge ? num((await sum(ofPayment(upTo('2999-12-31')))).total) : 0;
  return num(stamped.total) > ledgerForPayment + 0.005 ? null : named + unnamed;
}

/**
 * Annual-prepay money collected and not yet earned at month end: for each term with paid coverage (coveredTermsAsOf with
 * no date: a paid status, an invoice not void or refunded, a payment not fully refunded) that was paid by the month's last
 * day (the collection date, so an October payment for a term that starts in November is owed at October's end) and has not
 * ended by then, the prepay amount less the revenue of its visits completed by then and less refunds against its invoice
 * recorded by then (termRefunds). A visit's revenue is its prepay share (job-costing rule 1), so the difference is the share
 * of visits still to do. NULL (never a wrong figure) when a refund cannot be placed in time.
 * This is NOT the dashboard's "Deposits on Hand" (the retired estimate-deposit ledger, a different pool of money).
 * Coverage status is read as of today: a term that was later cancelled or refunded is not counted for older months.
 */
async function prepaidOwed(db, endDate) {
  const { coveredTermsAsOf } = require('./annual-prepay-renewals');
  const terms = await coveredTermsAsOf(db, null)
    .where('t.prepay_amount', '>', 0)
    .where('t.term_end', '>=', endDate)
    .whereRaw("COALESCE((i.paid_at AT TIME ZONE 'America/New_York')::date, (t.created_at AT TIME ZONE 'America/New_York')::date) <= ?::date", [endDate])
    .select(
      't.id',
      't.prepay_amount',
      'i.id as invoice_id',
      'i.stripe_payment_intent_id as payment_intent_id',
      'i.stripe_charge_id as charge_id',
      db.raw(
        `COALESCE((
           SELECT SUM(sr.revenue) FROM scheduled_services ss
             JOIN service_records sr ON sr.scheduled_service_id = ss.id
            WHERE ss.annual_prepay_term_id = t.id AND sr.status = 'completed'
              AND sr.service_date <= ?::date AND sr.revenue IS NOT NULL), 0)::text AS recognized`,
        [endDate],
      ),
    );
  let owed = 0;
  for (const term of terms) {
    const refunded = await termRefunds(db, term, endDate);
    if (refunded === null) return null;
    owed += Math.max(0, num(term.prepay_amount) - num(term.recognized) - refunded);
  }
  return round2(owed);
}

/** Every buyer-view column of one month. `pnl` is the month's buildPnlReport result; pure reads on `db`. */
async function buyerColumns(db, { startDate, endDate, financials, pnl, officeAllowance, cashRevenue, now = new Date() }) {
  const [field, recurring, eligible, owed] = await Promise.all([
    ownerFieldTime(db, financials, startDate, endDate),
    recurringRevenue(db, startDate, endDate, now),
    eligibleJobRevenue(db, startDate, endDate),
    prepaidOwed(db, endDate),
  ]);
  return {
    owner_field_hours: field.hours,
    owner_field_allowance: field.allowance,
    ...profitColumns({ pnl, officeAllowance, field, cashRevenue }),
    ...recurring,
    eligible_job_revenue: eligible,
    prepaid_owed: owed,
  };
}

module.exports = {
  PLAN_VISIT_SQL,
  PLAN_START_SQL,
  PLAN_SOLD_SQL,
  timeAllowance,
  ownerForSnapshot,
  ownerFieldMinutes,
  ownerFieldTime,
  ebitdaOf,
  profitColumns,
  recurringRevenue,
  eligibleJobRevenue,
  termRefunds,
  prepaidOwed,
  planVisitJoins,
  buyerColumns,
  NOT_IN_EBITDA,
  SHARED_WITH_HOME,
  homeShare,
};
