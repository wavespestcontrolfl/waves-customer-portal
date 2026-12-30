/**
 * Commission ledger into pay runs (owner rulings 2026-10-29, D5 part 3b-2 of the first-technician
 * pay plan). Dark behind GATE_PAYROLL_COMMISSION_LEDGER; needs GATE_PAYROLL_PAY_LINES.
 *
 * The rulings (updated per Offer Letter v6/v7 & owner 2026-12-18 "ok do your picks"):
 *  - The technician earns a locked rate (normally 10%) on what Waves COLLECTS for the NEW service only, in its first 12
 *    months, on work the technician brings in (estimates.sold_by_technician_id, part 3b-1), for
 *    payments collected while the technician is actively employed (technician_employment_periods /
 *    employment_ended_on). Payments collected on or before the separation date still pay on the
 *    next pay run even with no hours worked; payments collected after separation (or during an
 *    inactive gap before a rehire) do not earn commission. Office-booked calls and web plans do not
 *    count. Collected = net of sales tax, the card surcharge and refunds.
 *  - A new customer pays on every eligible payment on the new plan in its first 12 months. An
 *    existing customer's add-on pays only on the add-on's own invoice lines; a payment that covers
 *    several lines is split by each line's share.
 *  - Outside the pilot, a prepaid year pays its 10% in the next payroll. A refund inside the 12 months comes off the
 *    technician's next commission, never below $0 and never from wages. A refund dated after the 12
 *    months is not taken back.
 *
 * Refunds are read from the payment row (status, refund_amount, refunded_surcharge_cents). Waves keeps no reliable
 * refund date (payments.refunded_at is never written, and refund writers do not all stamp updated_at), so a refund
 * is dated the day a pay run first sees it: one seen while the sale's 12 months still run (today's Eastern date <=
 * window_end) is taken off; one first seen after them is never taken back. A pay run syncs at every draft, recompute
 * and finalize, so only a refund made in the last days of the 12 months can be seen after them, and that errs toward
 * the technician (never from wages). Each entry stores the refunded base it has deducted so far
 * (refund_counted_cents); when the row shows less refunded than that (a refund failed, a dispute was won) the
 * money kept counts again. Every entry recomputes on every sync, so a refund inside the 12 months comes off the
 * next commission, never below $0 and never from wages; nothing is taken back when no later commission comes.
 * A refunded row with no refund amount and a disputed row count as refunded in full. A full refund of a combined
 * charge is stamped on each per-invoice row at its own share, so it reaches each invoice; a partial refund of a
 * combined charge touches no row and is not seen.
 *
 * Attribution is fixed when a payment is first counted: the entry stores the invoice the payment belongs to and that
 * invoice's share of the estimate and cash figures (share_own_cents, share_all_cents, pre_tax_cents, tax_cents) as
 * they were then. From then on the entry is computed from that snapshot and the payment's own status and refunds,
 * never from today's visits, add-on rows or invoice lines (Update Details deletes and re-inserts a visit's add-on
 * rows with new ids, and a later edit of the visits or lines must not move money already counted or paid). A line
 * not yet counted is matched to a sold add-on by its row id, or by the pair (host visit in its client_id, service key)
 * of a current add-on row of the estimate, and invoices are searched by the add-on rows' host visits too, so an invoice
 * billed before a row was replaced and paid after is still found. A sold visit's lines are its primary line and its
 * scheduled price top-up (scheduled_price_topup_<visit>, invoice.js), which brings a stale primary price up to the fee.
 * The $75 same-day fee is part of the sale and earns like the rest of it (owner 2026-12-30). Its line has no line id, so it
 * is the estimate's when the invoice bills a visit of the estimate that holds the fee.
 *
 * Discounts: an invoice line's value is its amount less its discounts as the invoice writer allocates them. The saved
 * discount lines are replayed through the writer's own engine (discount-stack.js stackDocumentDiscounts) the way
 * invoice.js replays them on every later save: each at its frozen dollars, in its frozen canonical order (fixed credits
 * before percentages), a line discount on its line, a document-wide one on the lines its scope names (key AND
 * category). The sold lines' share of the invoice is their value over all.
 *
 * Payer statements (GATE_PAYER_STATEMENTS): settleStatementPaid writes ONE payment row for a whole NET-terms statement
 * (customer_id NULL, statement_id set) and marks the statement's child invoices paid. That row pays each child invoice
 * the invoice's total over the positive totals of the statement's invoices that are not void, so a sold invoice on a
 * statement gets its own entry (statement_part_cents over statement_total_cents), fixed like the rest of the snapshot.
 *
 * One-time jobs (owner 2026-12-28): nothing counts until the job is finished (commission-visits.js readJobDoneDays). Money
 * collected before that waits. It is earned on the later of the two days, and the technician must be employed on that
 * day. The finish day is fixed on the entry when a payment is first counted (job_done_on, and payment_on is then the day it
 * was earned), so a visit reopened or added later never takes earned pay back.
 *
 * Deposits: an estimate deposit has no payments row. Each application of it, the deposit_credit an invoice carries for
 * one estimate, counts as a payment on that invoice, shared by every sale with lines on it (payment_source
 * 'estimate_deposit', payment_id = the deposit's estimate id, invoice_id = the invoice). The deposit ledger
 * (estimate_deposits) says what part of the applied money a refund or dispute reversed (depositLedgers).
 *
 * Tables (migrations 20261029200000, 20261029203000 and 20261029204000): commission_sales (one per
 * accepted estimate sold by a W-2 technician; insert-only, except a customer merge moves its
 * customer_id) and commission_entries (one per sale, payment and invoice: what counted and what it
 * earns). The pay lines are payroll_pay_lines of kind 'commission', source_type
 * 'commission_payment', source_id '<entry id>:<n>'.
 *
 * syncCommissionLines runs where syncReviewBonusLines runs (start of draft, recompute and finalize,
 * under the payroll lock, before the run is worked out). It is derived data: the open ledger lines
 * are rebuilt from the entries every time and left alone when nothing changed. Payments, invoices
 * and visits are only read, never row-locked. Money is integer cents (BigInt, half-up). Audit
 * events carry ids and counts, never an amount or a customer name.
 *
 * Not built: monthly-membership dues (payments with no invoice) are not counted; the owner adds a
 * manual commission pay line for them.
 */
const { readSalesPilotStart, OFFER_V11_EFFECTIVE_ON } = require('./dynamic-sales-ladder');
const { lockLadderStartShared } = require('./payroll-lock');
const { loadMilestonePlanEvents, syncMilestoneAutoRefunds, buildMilestoneEntries } = require('./payroll-commission-milestones');
const { SOLD_RECURRING_SQL, readFollowUps, readJobDoneDays } = require('./commission-visits');
const { recordAuditEvent } = require('./audit-log');
const { stackDocumentDiscounts } = require('./discount-stack');
const { isSameDayFeeLine } = require('./same-day-fee');
const { roundDiv } = require('./payroll-calc');
const { payrollPayLinesLive, payrollCommissionLedgerLive } = require('../config/feature-gates');
const { payrollUnits } = require('../utils/payroll-units');
const {
  AUTO_MINT_RE, namedIn, COLLECTED_DEPOSITS, VOIDED_INVOICE, depositApplications, depositReversal, showsFullRefund,
} = require('./payment-refund-facts');
const { etDateString } = require('../utils/datetime-et');
const { STAFF_TIME_ZONE, staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');
const { loadEmploymentStateByTech, isEmployedOnDate } = require('./technician-employment-periods');

const SOURCE_TYPE = 'commission_payment';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// The acceptance mint's own stamp (estimate-public.js, estimate-converter.js): every line of that invoice is the estimate's.
// Any invoice that names the estimate in its notes, as acceptedEstimateIdFromNotes (setup-fee-alert-reconcile.js) reads
// it (the office bills a missed setup fee or first application that way), kept here so payroll does not load the
// notification stack.
const NAMED_ESTIMATE_RE = /accepted estimate #([0-9a-f-]{8,})/gi;
// The lines the office or the completion mint bills for an accepted estimate with no line id: its one-time setup fees
// and its first application (invoice.js lineIsBaseApplication).
const SETUP_FEE_RE = /one-time setup fee/i;
const FIRST_APPLICATION_RE = /^first (service )?application$/i;
const INVOICE_NUMBER_RE = /^[A-Za-z0-9-]+$/;
const DESCRIPTION_RE = /^Invoice ([A-Za-z0-9-]+) — /;
const ADDON_CLIENT_RE = /^scheduled_([0-9a-f-]+)_addon_(.+)$/i;
const PRIMARY_CLIENT_RE = /^scheduled_([0-9a-f-]+)_primary$/i;
// invoice.js buildScheduledServiceInvoiceLines: the line that tops a visit's stale primary price up to its fee.
const TOPUP_CLIENT_RE = /^scheduled_price_topup_([0-9a-f-]+)$/i;

// The typeof guards keep a test mock of feature-gates that lacks a reader working (off).
const payLinesOn = () => typeof payrollPayLinesLive === 'function' && payrollPayLinesLive();
const ledgerOn = () => typeof payrollCommissionLedgerLive === 'function' && payrollCommissionLedgerLive();
// Date.now (not new Date()) so a test can set the day.
const todayEt = () => etDateString(new Date(Date.now()));
const rowsOf = (result) => (result && result.rows) || [];

// ---- 1. Sales

/**
 * Inserts a sale for every accepted estimate sold by a W-2 technician (accepted by weekEnd)
 * and every self-booked website quote-wizard estimate credited to a W-2 print slot (first
 * non-cancelled booked visit by weekEnd) that has none.
 */
function salesRateTermsSql(date) {
  // A scanned Quote QR sale (owner 2026-12-21) or a one-time sale (owner 2026-12-28) never pays until an admin verified
  // this very sale. Recurring 2-half milestone plans and every other unverified sale from 2027 stay out.
  return `
      LEFT JOIN commission_plan_events p ON p.estimate_id = e.id
      CROSS JOIN LATERAL (SELECT CASE
        WHEN (e.sold_by_source = 'scan' OR NOT p.is_recurring OR (p.id IS NULL AND NOT ${SOLD_RECURRING_SQL}))
             AND (p.technician_id, p.customer_id, p.accepted_on) IS DISTINCT FROM (t.id, e.customer_id, ${date}) THEN NULL
        WHEN p.id IS NOT NULL AND p.is_recurring
             AND (COALESCE(p.first_year_value_cents, 0) > 0
                  OR ${date} >= ?::date
                  OR (?::date IS NOT NULL AND ${date} >= ?::date AND p.is_annual_prepay)) THEN NULL
        WHEN ?::date IS NOT NULL AND ${date} >= ?::date THEN
          CASE WHEN p.accepted_on = ${date} AND p.customer_id = e.customer_id
                 AND p.technician_id = t.id
                 AND p.locked_rate_bps IN (500, 750, 1000, 1250, 1300, 1500, 1600, 2000)
                 AND (p.locked_rate_bps = 500 OR
                      (p.is_recurring AND NOT p.quality_floor_applied AND
                        (p.service_category IN ('pest', 'mosquito', 'termite', 'rodent') AND p.locked_rate_bps <= 1500)) OR
                      (${date} < ?::date AND p.locked_rate_bps IN (1000, 1300, 1600, 2000) AND
                        (p.locked_rate_bps = 1000 OR (p.is_recurring AND NOT p.quality_floor_applied AND
                          (p.service_category IN ('pest', 'mosquito') OR (p.service_category = 'lawn' AND p.locked_rate_bps <= 1300))))))
               THEN p.locked_rate_bps END
        WHEN ${date} >= ?::date THEN
          CASE WHEN NOT p.is_recurring AND p.locked_rate_bps = 500 THEN 500 END
        WHEN coalesce(p.locked_rate_bps, 1000) = 1000 THEN 1000
      END AS bps) rate`;
}

async function addSales(trx, weekEnd) {
  await lockLadderStartShared(trx);
  const start = await readSalesPilotStart(trx);
  const terms = salesRateTermsSql;
  const accepted = await trx.raw(`
    INSERT INTO commission_sales (estimate_id, technician_id, customer_id, accepted_on, window_end, rate_bps)
    SELECT e.id, e.sold_by_technician_id, e.customer_id, d.accepted_on,
           (d.accepted_on + interval '12 months' - interval '1 day')::date, rate.bps
      FROM estimates e
      JOIN technicians t ON t.id = e.sold_by_technician_id
      CROSS JOIN LATERAL (SELECT (e.accepted_at AT TIME ZONE ?)::date AS accepted_on) d
      ${terms('d.accepted_on')}
     WHERE rate.bps IS NOT NULL AND e.accepted_at IS NOT NULL AND t.employment_type = 'w2' AND d.accepted_on <= ?::date
       AND NOT EXISTS (SELECT 1 FROM commission_sales s WHERE s.estimate_id = e.id)
    ON CONFLICT (estimate_id) DO NOTHING
    RETURNING id`, [STAFF_TIME_ZONE, OFFER_V11_EFFECTIVE_ON, start, start, start, start, OFFER_V11_EFFECTIVE_ON, OFFER_V11_EFFECTIVE_ON, weekEnd]);

  // Lock uncredited self-booked quote_wizard estimates before reading sold_by_technician_id
  // so an overlapping admin Sold by edit (setEstimateSoldBy also locks estimates FOR UPDATE)
  // fully serializes with sale creation and never races a stale technician into commission_sales.
  const lockedWizard = await trx.raw(`
    SELECT e.id
      FROM estimates e
     WHERE e.accepted_at IS NULL
       AND e.source = 'quote_wizard'
       AND e.customer_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM scheduled_services ss
          WHERE ss.source_estimate_id = e.id
            AND ss.status <> 'cancelled'
            AND (ss.created_at AT TIME ZONE ?)::date <= ?::date
       )
       AND NOT EXISTS (SELECT 1 FROM commission_sales s WHERE s.estimate_id = e.id)
     ORDER BY e.id
     FOR UPDATE OF e`, [STAFF_TIME_ZONE, weekEnd]);

  // Self-booked quote_wizard drafts (booking.js archives them and stamps scheduled_services.source_estimate_id
  // without setting accepted_at): credit when the estimate carries a W-2 seller (print slot or office-set)
  // and at least one non-cancelled visit was booked from it.
  const lockedIds = rowsOf(lockedWizard).map((r) => r.id);
  const selfBooked = lockedIds.length === 0 ? { rows: [] } : await trx.raw(`
    INSERT INTO commission_sales (estimate_id, technician_id, customer_id, accepted_on, window_end, rate_bps)
    SELECT e.id, e.sold_by_technician_id, e.customer_id, d.booked_on,
           (d.booked_on + interval '12 months' - interval '1 day')::date, rate.bps
      FROM estimates e
      JOIN technicians t ON t.id = e.sold_by_technician_id
      JOIN LATERAL (
        SELECT (MIN(ss.created_at) AT TIME ZONE ?)::date AS booked_on
          FROM scheduled_services ss
         WHERE ss.source_estimate_id = e.id
           AND ss.status <> 'cancelled'
      ) d ON d.booked_on IS NOT NULL
      ${terms('d.booked_on')}
     WHERE rate.bps IS NOT NULL AND e.id = ANY(?::uuid[])
       AND e.accepted_at IS NULL
       AND e.source = 'quote_wizard'
       AND e.sold_by_technician_id IS NOT NULL
       AND e.customer_id IS NOT NULL
       AND t.employment_type = 'w2'
       AND d.booked_on <= ?::date
       AND NOT EXISTS (SELECT 1 FROM commission_sales s WHERE s.estimate_id = e.id)
    ON CONFLICT (estimate_id) DO NOTHING
    RETURNING id`, [STAFF_TIME_ZONE, OFFER_V11_EFFECTIVE_ON, start, start, start, start, OFFER_V11_EFFECTIVE_ON, OFFER_V11_EFFECTIVE_ON, lockedIds, weekEnd]);

  const ids = [...rowsOf(accepted), ...rowsOf(selfBooked)].map((s) => s.id);
  if (ids.length) await trx.raw(`
    UPDATE commission_plan_events p SET sale_id = s.id, updated_at = now()
    FROM commission_sales s WHERE s.id = ANY(?::uuid[]) AND p.sale_id IS NULL
      AND p.estimate_id = s.estimate_id AND p.technician_id = s.technician_id
      AND p.customer_id = s.customer_id AND p.accepted_on = s.accepted_on
      AND p.locked_rate_bps = s.rate_bps`, [ids]);
  return ids.length;
}

const loadSales = (trx, weekEnd) => trx('commission_sales as s')
  .leftJoin('customers as c', 'c.id', 's.customer_id')
  .leftJoin('commission_plan_events as p', 'p.estimate_id', 's.estimate_id')
  .leftJoin('estimates as e', 'e.id', 's.estimate_id')
  .where('s.accepted_on', '<=', weekEnd)
  .orderBy([{ column: 's.accepted_on' }, { column: 's.id' }])
  .select('s.id', 's.estimate_id', 's.technician_id', 's.customer_id', 's.rate_bps',
    trx.raw("to_char(s.accepted_on, 'YYYY-MM-DD') as accepted_on"),
    trx.raw("to_char(s.window_end, 'YYYY-MM-DD') as window_end"),
    // As in salesRateTermsSql: a sale the office has not checked, and the records do not show to be a plan, may be one-time.
    trx.raw(`COALESCE(NOT p.is_recurring, NOT ${SOLD_RECURRING_SQL}) as one_time`), trx.raw('p.id IS NOT NULL as checked'),
    'c.first_name', 'c.last_name');

// ---- 2. Lineage of an estimate: its visits, its add-ons, the invoices that carry them

async function lineageOf(trx, sale) {
  const estimateId = String(sale.estimate_id);
  const booked = await trx('scheduled_services')
    .where(function ofEstimate() {
      this.where('source_estimate_id', estimateId).orWhereRaw("area_addon_scope->>'sourceEstimateId' = ?", [estimateId]);
    }).pluck('id');
  // The second visit of a one-time job can carry its own bill and no estimate: completion-followup-booking.js links it to the first.
  const followUps = sale.one_time && booked.length ? await readFollowUps(trx, booked) : [];
  const visits = await trx('scheduled_services').whereIn('id', [...booked, ...followUps])
    .select('id', 'customer_id', 'first_application_invoice_id', 'same_day_fee');
  const addons = await trx('scheduled_service_addons')
    .whereRaw("area_addon_scope->>'sourceEstimateId' = ?", [estimateId])
    .select('id', 'scheduled_service_id', 'service_key_snapshot');
  return {
    visitIds: new Set(visits.map((v) => v.id)),
    sameDayFeeLineIds: new Set(visits.filter((v) => Number(v.same_day_fee) > 0).map((v) => `scheduled_${v.id}_primary`)),
    addonIds: new Set(addons.map((a) => a.id)),
    // Update Details deletes and re-inserts a visit's add-on rows with new ids, keeping the scope, the host visit and the
    // service key, while an invoice keeps the old row id in its line's client_id: the (host visit, service key) pair
    // is the stable identity of a sold add-on.
    addonHosts: [...new Set(addons.map((a) => a.scheduled_service_id))],
    addonPairs: new Set(addons.filter((a) => a.service_key_snapshot).map((a) => `${a.scheduled_service_id}|${a.service_key_snapshot}`)),
    customerIds: [...new Set([sale.customer_id, ...visits.map((v) => v.customer_id)].filter(Boolean))],
    firstApplicationInvoiceIds: visits.map((v) => v.first_application_invoice_id).filter(Boolean),
  };
}

/** Invoice ids that may carry the estimate's lines. Narrowed to the customer's invoices by the caller. */
async function candidateInvoiceIds(trx, sale, lineage) {
  const estimateId = String(sale.estimate_id);
  const visitIds = [...lineage.visitIds];
  const clientIds = [
    ...visitIds.flatMap((v) => [`scheduled_${v}_primary`, `scheduled_price_topup_${v}`]),
    ...[...lineage.addonIds].map((a) => `scheduled_%_addon_${a}`),
    ...lineage.addonHosts.map((host) => `scheduled_${host}_addon_%`),
  ];
  const exact = clientIds.filter((id) => !id.includes('%'));
  const addonLike = clientIds.filter((id) => id.includes('%'));
  const found = new Set(lineage.firstApplicationInvoiceIds);
  const add = (rows) => rows.forEach((row) => { if (row && row.id) found.add(row.id); });
  const mine = (query) => query.whereIn('i.customer_id', lineage.customerIds);
  add(await mine(trx('invoices as i')).where('i.notes', 'ilike', `%accepted estimate #${estimateId}%`).select('i.id'));
  add(await trx('setup_fee_claims').where({ estimate_id: estimateId }).select('invoice_id as id'));
  add(await trx('annual_prepay_terms').where({ source_estimate_id: estimateId }).whereNotNull('prepay_invoice_id').select('prepay_invoice_id as id'));
  if (visitIds.length) {
    add(await mine(trx('invoices as i')).whereIn('i.scheduled_service_id', visitIds).select('i.id'));
    add(await trx('visit_completion_packet_items').whereIn('scheduled_service_id', visitIds).whereNotNull('invoice_id').select('invoice_id as id'));
  }
  if (exact.length || addonLike.length) {
    add(await mine(trx('invoices as i')).whereRaw(
      `EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(i.line_items) = 'array' THEN i.line_items ELSE '[]'::jsonb END) li
         WHERE li->>'client_id' = ANY(?::text[]) OR li->>'client_id' LIKE ANY(?::text[]))`,
      [exact, addonLike],
    ).select('i.id'));
  }
  return [...found];
}

/**
 * True when the invoice line is one of the estimate's: its visit's primary line or price top-up, or its add-on's line
 * (by row id or by host visit and service key).
 */
function lineBelongs(net, lineage) {
  const visitLine = PRIMARY_CLIENT_RE.exec(net.clientId) || TOPUP_CLIENT_RE.exec(net.clientId);
  if (visitLine) return lineage.visitIds.has(visitLine[1]);
  const addon = ADDON_CLIENT_RE.exec(net.clientId);
  if (!addon) return false;
  // The row id of today, or the pair a replaced row still carries (host visit from the client id, the line's service key).
  return lineage.addonIds.has(addon[2]) || Boolean(net.serviceKey && lineage.addonPairs.has(`${addon[1]}|${net.serviceKey}`));
}

/**
 * The estimate's share of one invoice as { own, all } cents (share = own / all), from what `proof` shows about it:
 *  - proof.mint (the acceptance mint, stamped "Auto-generated from accepted estimate #<id>"): every line is the
 *    estimate's, share 1.
 *  - Otherwise the value (after discounts, see lineNets) of the estimate's lines over all lines. A line with a line id is
 *    the estimate's when lineBelongs. A line with no line id is the estimate's when no line of the invoice has an id and
 *    the invoice is the estimate's own (proof.own: its prepay term or first application invoice) or bills only its
 *    visits; or when it is a setup fee or first application line (net.named) and the invoice carries the estimate's
 *    setup fee claim or names the estimate in its notes (proof.named); or when it is the same-day fee of a sold visit the
 *    invoice bills. A completion invoice that carries a setup fee
 *    can also carry another estimate's add-on, so it is never counted whole.
 */
function shareOf(invoice, proof, lineage, linkedVisitIds) {
  if (proof.mint) return { own: 1n, all: 1n };
  const lines = Array.isArray(invoice.line_items) ? invoice.line_items.filter(Boolean) : [];
  const nets = lineNets(lines);
  const unnamedMine = proof.own || (linkedVisitIds.length > 0 && linkedVisitIds.every((id) => lineage.visitIds.has(id)));
  if (!nets.length) return unnamedMine ? { own: 1n, all: 1n } : { own: 0n, all: 1n };
  const identified = nets.some((net) => net.clientId);
  const billsFeeVisit = lines.some((line) => lineage.sameDayFeeLineIds.has(line.client_id));
  const mine = (net) => (net.clientId ? lineBelongs(net, lineage)
    : (!identified && unnamedMine) || (proof.named && net.named) || (net.sameDayFee && billsFeeVisit));
  const sum = (list) => list.reduce((total, net) => total + net.net, 0n);
  return { own: sum(nets.filter(mine)), all: sum(nets) };
}

// The frozen dollars and the canonical sort key a saved discount line replays with: invoice.js storedDiscountDollars
// and frozenSortKeyFields.
const hasNumber = (value) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
const storedDollars = (item) => Math.max(0, Math.round((hasNumber(item.discount_dollars)
  ? Number(item.discount_dollars) : Math.abs(Number(item.amount) || 0)) * 100) / 100);
const sortKeyOf = (item) => (item.stack_sort_kind == null ? {}
  : { sortKind: item.stack_sort_kind, sortValue: item.stack_sort_value, sortCap: item.stack_sort_cap });

/**
 * The lines a saved document-wide discount reaches, as invoice.js stackInvoiceDocumentDiscounts resolves a stored stamp:
 * null (every line) when it names no scope; else the lines matching EVERY scope it names (service key AND category).
 * A stamp the writer once resolved strictly (document_scope_strict) stays strict; any other scoped stamp reaches every
 * line of an invoice that carries no service key at all (a pre-scope invoice).
 */
function scopedLines(item, positives) {
  const key = item.document_scope_service_key;
  const category = item.document_scope_service_category;
  if (!key && !category) return null;
  const keyed = positives.some((line) => line.service_key != null && String(line.service_key) !== '');
  if (item.document_scope_strict !== true && !keyed) return null;
  return positives.map((line, i) => ((!key || String(line.service_key || '') === String(key))
    && (!category || String(line.service_category || '') === String(category)) ? i : -1)).filter((i) => i >= 0);
}

/**
 * What each positive line of an invoice is worth after its discounts, in cents, as the invoice writer allocates them:
 * the saved discount lines are replayed through stackDocumentDiscounts (discount-stack.js), the engine invoice.js prices
 * with, the way the writer itself replays them on every later save (each as a fixed amount of its frozen dollars, in its
 * frozen canonical order). A discount that names a line comes off that line; one whose line is gone is $0 (the writer
 * resolves it to $0); any other discount line is document-wide (scopedLines). A deposit_credit line is a prior payment,
 * not a discount (its application counts as a payment, see applicationPayment), and is left out. An invoice-level discount that never
 * became a line (a create-time discountIds pick, in discount_amount only) changes no line's share of the invoice.
 */
function lineNets(lines) {
  const positives = lines.filter((line) => Number(line.amount) > 0);
  const indexById = new Map();
  positives.forEach((line, i) => { if (line.client_id) indexById.set(String(line.client_id), i); });
  const feeAt = new Set(positives.map((line, i) => (isSameDayFeeLine(line) ? i : -1)).filter((i) => i >= 0));
  const lineTerms = positives.map(() => []);
  const documentTerms = [];
  for (const item of lines) {
    if (!(Number(item.amount) < 0) || item.category === 'deposit_credit') continue;
    const term = { discountType: 'fixed_amount', amount: storedDollars(item), ...sortKeyOf(item) };
    if (item.discount_for) {
      const at = indexById.get(String(item.discount_for));
      if (at !== undefined) lineTerms[at].push(term);
      continue;
    }
    // The same-day fee takes no discount (invoice.js), so a document-wide one leaves it out.
    const reached = scopedLines(item, positives) || (feeAt.size ? positives.map((_line, i) => i) : null);
    const eligibleLines = reached && reached.filter((i) => !feeAt.has(i));
    documentTerms.push({ ...term, ...(eligibleLines ? { eligibleLines } : {}), id: item.discount_id });
  }
  const stacked = stackDocumentDiscounts({
    lines: positives.map((line, i) => ({ gross: Math.max(0, Number(line.amount) || 0), terms: lineTerms[i] })),
    documentTerms,
  });
  return positives.map((line, i) => {
    const clientId = typeof line.client_id === 'string' && line.client_id ? line.client_id : null;
    const description = String(line.description || '').trim();
    return {
      clientId,
      serviceKey: line.service_key || null,
      sameDayFee: !clientId && isSameDayFeeLine(line),
      named: !clientId && (line.category === 'Setup fee' || SETUP_FEE_RE.test(description) || FIRST_APPLICATION_RE.test(description)),
      net: payrollUnits(stacked.lines[i].net),
    };
  });
}

/** The customer's invoices that carry part of the estimate: Map invoice id -> invoice row plus its share and cash figures. */
async function estimateInvoices(trx, sale, lineage) {
  const ids = await candidateInvoiceIds(trx, sale, lineage);
  if (!ids.length || !lineage.customerIds.length) return new Map();
  const invoices = await trx('invoices').whereIn('id', ids).whereIn('customer_id', lineage.customerIds)
    .select('id', 'customer_id', 'invoice_number', 'notes', 'line_items', 'scheduled_service_id', 'subtotal', 'discount_amount', 'tax_amount',
      'total', 'status', 'payer_statement_id', 'created_at', 'updated_at');
  const packetRows = await trx('visit_completion_packet_items').whereIn('invoice_id', invoices.map((i) => i.id)).select('invoice_id', 'scheduled_service_id');
  const [claims, terms] = await Promise.all([
    trx('setup_fee_claims').where({ estimate_id: String(sale.estimate_id) }).select('invoice_id'),
    trx('annual_prepay_terms').where({ source_estimate_id: String(sale.estimate_id) }).select('prepay_invoice_id'),
  ]);
  const claimIds = new Set(claims.map((c) => c.invoice_id));
  const ownIds = new Set([...terms.map((t) => t.prepay_invoice_id), ...lineage.firstApplicationInvoiceIds]);
  const estimateId = String(sale.estimate_id).toLowerCase();
  const result = new Map();
  for (const invoice of invoices) {
    const preTax = payrollUnits(invoice.subtotal) - payrollUnits(invoice.discount_amount);
    if (preTax <= 0n) continue;
    const proof = {
      mint: namedIn(invoice.notes, AUTO_MINT_RE).includes(estimateId),
      own: ownIds.has(invoice.id),
      named: claimIds.has(invoice.id) || namedIn(invoice.notes, NAMED_ESTIMATE_RE).includes(estimateId),
    };
    const linked = [invoice.scheduled_service_id, ...packetRows.filter((p) => p.invoice_id === invoice.id).map((p) => p.scheduled_service_id)].filter(Boolean);
    const share = shareOf(invoice, proof, lineage, linked);
    if (share.own <= 0n || share.all <= 0n) continue;
    result.set(invoice.id, {
      ...invoice, preTax, tax: payrollUnits(invoice.tax_amount), totalCents: payrollUnits(invoice.total), share,
    });
  }
  return result;
}

const laterDay = (a, b) => (b && b > a ? b : a);
// Money for a one-time job is earned once the job is finished too (sale.jobDoneOn), so employment is judged on that day.
const employedWhenEarned = (techState, day, sale) => isEmployedOnDate(techState, laterDay(day, sale?.jobDoneOn));

const etDateOf = (value) => etDateString(value instanceof Date ? value : new Date(value));

// ---- 2b. Deposits

const depositKey = (estimateId, invoiceId) => `${String(estimateId).toLowerCase()}|${invoiceId}`;

// An estimate deposit has no payments row: depositApplications (payment-refund-facts.js) reads the deposit credit an invoice carries for one
// estimate, and each application, the pair (the deposit's estimate, the invoice), is a payment on that invoice, shared by every sale
// with lines on it like any payment: payment_source 'estimate_deposit', payment_id = the estimate id, invoice_id = the invoice id.

function allocateLegacyDeposits(ledger, invoiceNeeds) {
  const { reconstructLegacyDepositAllocations } = require('./estimate-deposit-allocations');
  const recordedByInv = new Map();
  for (const [invoiceId, slices] of ledger.recordedByInvoice) {
    recordedByInv.set(invoiceId, slices.map((s) => ({ depositId: s.deposit.id, sliceCents: s.sliceCents })));
  }
  const rawMap = reconstructLegacyDepositAllocations(
    ledger.rows.map((r) => ({ id: r.id, appliedCents: r.applied, creditedInvoiceId: r.creditedInvoiceId })),
    invoiceNeeds,
    recordedByInv,
  );
  const byInvoice = new Map();
  for (const [invoiceId, slices] of rawMap) {
    const resolved = slices
      .map((s) => ({ deposit: ledger.byDepositId.get(s.depositId), sliceCents: s.sliceCents }))
      .filter((x) => x.deposit);
    if (resolved.length) byInvoice.set(invoiceId, resolved);
  }
  return byInvoice;
}

async function attachLegacyFifoAllocations(trx, ledgers, estimateIds) {
  const activeEstIds = estimateIds.filter((id) => ledgers.get(id)?.rows.length > 0);
  if (!activeEstIds.length) return;
  const estRows = await trx('estimates').whereIn('id', activeEstIds).select('id', 'customer_id');
  const customerIds = [...new Set([
    ...activeEstIds.flatMap((id) => ledgers.get(id).rows.map((r) => r.customerId)),
    ...estRows.map((e) => e.customer_id),
  ].filter(Boolean))];
  const stampedInvIds = [...new Set(activeEstIds.flatMap((id) => ledgers.get(id).rows.map((r) => r.creditedInvoiceId)).filter(Boolean))];
  if (!customerIds.length && !stampedInvIds.length) return;
  const invRows = await trx('invoices')
    .where(function matchCustomerOrStamped() {
      if (customerIds.length) this.whereIn('customer_id', customerIds);
      if (stampedInvIds.length) {
        if (customerIds.length) this.orWhereIn('id', stampedInvIds);
        else this.whereIn('id', stampedInvIds);
      }
    })
    .whereNotIn('status', VOIDED_INVOICE)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .select('id', 'status', 'notes', 'line_items', 'created_at');
  const needsByEst = new Map(activeEstIds.map((id) => [id, []]));
  for (const inv of invRows) {
    for (const [estId, cents] of depositApplications(inv)) {
      if (needsByEst.has(estId) && cents > 0n) needsByEst.get(estId).push({ invoiceId: inv.id, cents });
    }
  }
  for (const estId of activeEstIds) {
    const ledger = ledgers.get(estId);
    ledger.fifoByInvoice = allocateLegacyDeposits(ledger, needsByEst.get(estId) || []);
  }
}

/**
 * What the deposit ledger says about an estimate's applied deposit money, per estimate and per invoice:
 * reads estimate_deposits (oldest-first) plus exact estimate_deposit_allocations rows recorded by
 * consumeDepositCredit, falling back to deterministic oldest-first FIFO across non-void invoices for
 * pre-migration rows so separate invoices never pool unrelated deposits' employment eligibility.
 */
async function depositLedgers(trx, estimateIds) {
  const ids = [...new Set(estimateIds)];
  const ledgers = new Map(ids.map((id) => [id, {
    applied: 0n, reversed: 0n, rows: [], byDepositId: new Map(), recordedByInvoice: new Map(), fifoByInvoice: new Map(),
  }]));
  if (!ids.length) return ledgers;
  const rows = await trx('estimate_deposits').whereIn('estimate_id', ids).whereIn('status', COLLECTED_DEPOSITS)
    .orderBy('created_at', 'asc').orderBy('id', 'asc')
    .select('id', 'estimate_id', 'customer_id', 'status', 'amount', 'credited_amount', 'refunded_amount', 'credited_invoice_id', 'received_at', 'created_at');
  for (const row of rows) {
    const ledger = ledgers.get(String(row.estimate_id).toLowerCase());
    const { applied, reversed } = depositReversal(row);
    const rawTs = row.received_at || row.created_at || null;
    const item = {
      id: row.id, customerId: row.customer_id, applied, reversed,
      creditedInvoiceId: row.credited_invoice_id || null,
      receivedOn: rawTs ? etDateOf(rawTs) : null,
    };
    ledger.applied += applied;
    ledger.reversed += reversed;
    ledger.rows.push(item);
    if (row.id) ledger.byDepositId.set(row.id, item);
  }
  const allocs = await trx('estimate_deposit_allocations').whereIn('estimate_id', ids)
    .orderBy('created_at', 'asc').orderBy('id', 'asc')
    .select('deposit_id', 'estimate_id', 'invoice_id', 'allocated_cents');
  for (const a of allocs) {
    const ledger = ledgers.get(String(a.estimate_id).toLowerCase());
    const deposit = ledger?.byDepositId.get(a.deposit_id);
    if (!ledger || !deposit) continue;
    const sliceCents = BigInt(a.allocated_cents || 0);
    if (sliceCents <= 0n) continue;
    if (!ledger.recordedByInvoice.has(a.invoice_id)) ledger.recordedByInvoice.set(a.invoice_id, []);
    ledger.recordedByInvoice.get(a.invoice_id).push({ deposit, sliceCents });
  }
  await attachLegacyFifoAllocations(trx, ledgers, ids);
  return ledgers;
}

const dollarsOf = (cents) => (Number(cents) / 100).toFixed(2);

function slicesForInvoice(ledger, invoiceId, cents) {
  if (!ledger || cents <= 0n) return [];
  const raw = [
    ...(ledger.recordedByInvoice.get(invoiceId) || []),
    ...(ledger.fifoByInvoice.get(invoiceId) || []),
  ];
  const out = [];
  let remaining = cents;
  for (const slice of raw) {
    if (remaining <= 0n) break;
    const take = slice.sliceCents < remaining ? slice.sliceCents : remaining;
    if (take > 0n) {
      out.push({ deposit: slice.deposit, sliceCents: take });
      remaining -= take;
    }
  }
  return out;
}

/**
 * One deposit application as a payment row (refundedNow, countedRefund and commissionOf read it):
 * evaluates each exact deposit slice funding this invoice against the technician's employment intervals
 * on that deposit's own received_at ET date. Ineligible slices are excluded from base_cents (separate from
 * customer refunds, so the 12-month refund cutoff never preserves post-exit deposits). Dated on the day
 * the invoice applied the deposit, never before the sale.
 */
function sumEligibleDepositSlices(slices, made, techState, sale) {
  let eligibleBase = 0n;
  let eligibleRefund = 0n;
  let allocatedTotal = 0n;
  let latestReceivedOn = null;
  for (const { deposit, sliceCents } of slices) {
    allocatedTotal += sliceCents;
    const receivedOn = deposit.receivedOn || made;
    if (sale?.window_end && receivedOn > sale.window_end) continue;
    if (techState && !employedWhenEarned(techState, receivedOn, sale)) continue;
    const sliceRefund = deposit.applied > 0n ? roundDiv(sliceCents * deposit.reversed, deposit.applied) : sliceCents;
    eligibleBase += sliceCents;
    eligibleRefund += sliceRefund;
    if (!latestReceivedOn || receivedOn > latestReceivedOn) latestReceivedOn = receivedOn;
  }
  return { eligibleBase, eligibleRefund, allocatedTotal, latestReceivedOn };
}

function hasEmployedDeposit(ledger, made, techState, sale) {
  if (!techState) return true;
  const rows = ledger?.rows || [];
  if (!rows.length) return employedWhenEarned(techState, made, sale);
  return rows.some((r) => {
    const receivedOn = r.receivedOn || made;
    return (!sale?.window_end || receivedOn <= sale.window_end) && employedWhenEarned(techState, receivedOn, sale);
  });
}

function applicationPayment(estimateId, invoice, cents, ledger, sale, techState = null) {
  const made = etDateOf(invoice.created_at);
  const basePayDate = made > sale.accepted_on ? made : sale.accepted_on;
  const safeCents = cents > 0n ? cents : 0n;
  const backed = Boolean(ledger && ledger.applied > 0n && !VOIDED_INVOICE.includes(invoice.status));
  // Voided invoice or lost deposit backing stays a refund on full cents so the 12-month countedRefund cutoff
  // continues to protect already-earned commissions against late voids; only employment ineligibility shrinks base_cents.
  if (!backed || safeCents === 0n) {
    return {
      id: estimateId, status: 'paid', refund_amount: dollarsOf(safeCents), refunded_surcharge_cents: 0,
      base_cents: safeCents.toString(), payment_on: basePayDate, deposit_eligible: false,
      deposit_unbacked: true, deposit_eligible_any: hasEmployedDeposit(ledger, made, techState, sale),
    };
  }
  const { eligibleBase, eligibleRefund, allocatedTotal, latestReceivedOn } = sumEligibleDepositSlices(
    slicesForInvoice(ledger, invoice.id, safeCents), made, techState, sale,
  );
  const payDate = latestReceivedOn && latestReceivedOn > basePayDate ? latestReceivedOn : basePayDate;
  const unbacked = safeCents > allocatedTotal ? safeCents - allocatedTotal : 0n;
  const baseCents = eligibleBase + unbacked;
  const refundCents = eligibleRefund + unbacked;
  return {
    id: estimateId,
    status: 'paid',
    refund_amount: dollarsOf(refundCents < baseCents ? refundCents : baseCents),
    refunded_surcharge_cents: 0,
    base_cents: baseCents.toString(),
    payment_on: payDate,
    deposit_eligible: eligibleBase > 0n,
  };
}

/**
 * Per payer statement, what its one settlement payment is spread over: the sum of the positive totals of its child
 * invoices that are not void, in cents. Map statement id (text) -> cents.
 */
async function statementTotals(trx, statementIds) {
  const totals = new Map();
  if (!statementIds.length) return totals;
  const rows = await trx('invoices').whereIn('payer_statement_id', statementIds).whereNot('status', 'void').where('total', '>', 0)
    .select('payer_statement_id', 'total');
  for (const row of rows) {
    const id = String(row.payer_statement_id);
    totals.set(id, (totals.get(id) || 0n) + payrollUnits(row.total));
  }
  return totals;
}

// ---- 3. Payments to invoices (one invoice per payment row) and what counts

/**
 * The invoice a payment row belongs to, in the order loadPaymentForInvoice (receipt-payment.js) reads them: the
 * invoice id in metadata; only without it, an invoice with the same Stripe PaymentIntent; only without either, the
 * invoice named in the manual description `Invoice <number> — <method>`. A match on more than one invoice is no match.
 */
function invoiceOfPayment(payment, customerInvoices) {
  const sameCustomer = customerInvoices.filter((invoice) => invoice.customer_id === payment.customer_id);
  if (payment.metadata_invoice_id) {
    return sameCustomer.find((invoice) => invoice.id === payment.metadata_invoice_id) || null;
  }
  const byIntent = payment.stripe_payment_intent_id
    ? sameCustomer.filter((invoice) => invoice.stripe_payment_intent_id === payment.stripe_payment_intent_id) : [];
  if (byIntent.length) return byIntent.length === 1 ? byIntent[0] : null;
  const described = DESCRIPTION_RE.exec(String(payment.description || ''));
  if (!described || !INVOICE_NUMBER_RE.test(described[1])) return null;
  const byNumber = sameCustomer.filter((invoice) => invoice.invoice_number === described[1]);
  return byNumber.length === 1 ? byNumber[0] : null;
}

/**
 * The estimate's invoices one payment row pays, each as { invoice, part, of }: the invoice gets part / of of the
 * payment. A payer statement's settlement row (statement_id set) pays each of the statement's child invoices that is not
 * void its total over the statement's total (statementTotals); a part above its total is no match. Any other row pays
 * the one invoice invoiceOfPayment names, whole (part and of null).
 */
function paidInvoices(payment, invoices, customerInvoices, totals) {
  if (payment.statement_id) {
    const of = totals.get(String(payment.statement_id)) || 0n;
    return [...invoices.values()]
      .filter((invoice) => String(invoice.payer_statement_id) === String(payment.statement_id) && invoice.status !== 'void'
        && invoice.totalCents > 0n && invoice.totalCents <= of)
      .map((invoice) => ({ invoice, part: invoice.totalCents, of }));
  }
  const linked = invoiceOfPayment(payment, customerInvoices);
  const invoice = linked && invoices.get(linked.id);
  return invoice ? [{ invoice, part: null, of: null }] : [];
}

// Payment statuses that are cash Waves collected (a disputed row counts as refunded in full until the dispute is won,
// when the row returns to 'paid'). Every other status counts 0 and is not loaded.
const COUNTED_STATUSES = ['paid', 'refunded', 'disputed'];
// A payment the visit's prepaid stamp records (admin-schedule.js POST /:id/prepaid, then completion): cash or Zelle the
// technician assigned to the visit can mark on their own, with no processor settlement and no independent approval, so
// the selling technician could earn on money only they attest. It is not counted; the owner adds a manual commission
// pay line once the cash is confirmed. Office-recorded payments (record-payment, admin only) and processor payments count.
const SELF_ATTESTED_SOURCE = 'scheduled_service_prepaid';
// A payer statement's settlement row is the one settleStatementPaid writes, "Payer statement S-<id> settlement (<method>)",
// for the card webhook and the office's offline reconcile alike (it takes over a marker row on the same PaymentIntent).
// Any other row on a statement is a webhook marker written before a validated settlement (a refund or a dispute that
// arrived first, stripe-webhook.js) and holds no collected money.
const STATEMENT_SETTLEMENT_LIKE = "'Payer statement S-' || p.statement_id::text || ' settlement (%'";
const settledStatementRow = (payment) => !payment.statement_id
  || String(payment.description || '').startsWith(`Payer statement S-${payment.statement_id} settlement (`);

/**
 * The card surcharge part of a refund, in cents: what the row records (refunded_surcharge_cents; an in-app partial
 * refund records what it actually sent, which can be 0). A payer statement row's refund writer (stripe-webhook.js
 * charge.refunded) records none, so there it is at least the surcharge's proportional share of the refund, the share the
 * webhook gives a dashboard refund (round(refund x surcharge / charged), at most the surcharge).
 */
function surchargeShare(payment, refundedTotal) {
  const recorded = BigInt(payment.refunded_surcharge_cents || 0);
  const surcharge = BigInt(payment.surcharge_cents || 0);
  const charged = BigInt(payment.charged_cents || 0);
  if (!payment.statement_id || surcharge <= 0n || charged <= 0n) return recorded;
  const share = roundDiv(refundedTotal * surcharge, charged);
  const proportional = share < surcharge ? share : surcharge;
  return proportional > recorded ? proportional : recorded;
}

/**
 * The base of a payment (the card surcharge is not in base) the row shows as refunded, in cents: the refunded cash
 * (refund_amount) without the surcharge share of it (surchargeShare), at most the base. A 'refunded' row with no refund
 * amount and a 'disputed' row show the whole base.
 */
function refundedNow(payment) {
  const base = BigInt(payment.base_cents);
  const refundedTotal = payrollUnits(payment.refund_amount);
  if (showsFullRefund(payment.status, refundedTotal)) return base;
  const refunded = refundedTotal - surchargeShare(payment, refundedTotal);
  if (refunded <= 0n) return 0n;
  return refunded < base ? refunded : base;
}

/**
 * The refunded base this entry deducts: what the row shows now when that is no more than the entry deducted so far (money
 * kept counts again); a larger refund only when a pay run sees it while the 12 months still run (no reliable refund
 * date exists, see the header), never after them.
 */
function countedRefund(payment, previous, sale, today) {
  const now = refundedNow(payment);
  if (now <= previous) return now;
  return today <= sale.window_end ? now : previous;
}

/**
 * counted = (base - counted refund) x statement part x cash factor x share, half-up in one division; commission = counted
 * x rate, half-up. `snap` is the invoice's cash and share figures { preTax, tax, own, all } and its part of a statement
 * payment { part, of } (null for a payment of one invoice) as they were when the payment was first counted.
 */
function commissionOf(payment, refund, snap, rateBps) {
  const net = BigInt(payment.base_cents) - refund;
  const part = snap.part == null ? 1n : snap.part;
  const of = snap.of == null ? 1n : snap.of;
  const denominator = (snap.preTax + snap.tax) * snap.all * of;
  const counted = denominator > 0n && net > 0n ? roundDiv(net * part * snap.preTax * snap.own, denominator) : 0n;
  return { counted, commission: roundDiv(counted * BigInt(rateBps), 10000n) };
}

const paymentColumns = (trx) => ['p.id', 'p.customer_id', 'p.statement_id', 'p.status', 'p.description', 'p.refund_amount', 'p.stripe_payment_intent_id',
  trx.raw('COALESCE(p.refunded_surcharge_cents, 0) as refunded_surcharge_cents'),
  trx.raw('COALESCE(p.surcharge_amount_cents, 0) as surcharge_cents'),
  trx.raw('ROUND(p.amount * 100)::bigint as charged_cents'),
  trx.raw("NULLIF(p.metadata->>'invoice_id', '') as metadata_invoice_id"),
  trx.raw("NULLIF(p.metadata->>'settled_event_at', '') as settled_event_at"),
  trx.raw("to_char(p.payment_date, 'YYYY-MM-DD') as payment_on"),
  trx.raw('COALESCE(p.base_amount_cents, ROUND(p.amount * 100))::bigint as base_cents')];

function settledPaymentDateOf(payment) {
  const raw = payment?.settled_event_at;
  if (raw) {
    const ms = Number.isFinite(Number(raw)) ? Number(raw) * (Number(raw) < 1e12 ? 1000 : 1) : Date.parse(raw);
    if (Number.isFinite(ms)) return etDateOf(new Date(ms));
  }
  return payment?.payment_on || null;
}

// The day a payment counts as made: the day it was recorded, but for a one-time job (doneOn) the day the money cleared.
const clearedOn = (payment, recordedOn, doneOn) => (doneOn && settledPaymentDateOf(payment)) || recordedOn;
// The day it is earned. For a one-time job, not before the job was done.
const earnedOn = (payment, recordedOn, doneOn) => laterDay(clearedOn(payment, recordedOn, doneOn), doneOn);

/**
 * The payments inside the sale's window (up to the run's week) that have no entry yet: the sale's customers' payments,
 * and the settlement rows of the payer statements that carry its invoices (those rows have no customer).
 */
async function loadNewPayments(trx, { customerIds, statementIds }, sale, weekEnd, skipIds) {
  const to = sale.window_end < weekEnd ? sale.window_end : weekEnd;
  if (sale.accepted_on > to) return [];
  const payments = await trx('payments as p')
    .where(function paidForSale() {
      this.whereIn('p.customer_id', customerIds);
      if (statementIds.length) {
        this.orWhere(function settledStatement() {
          this.whereIn('p.statement_id', statementIds).whereRaw(`p.description LIKE ${STATEMENT_SETTLEMENT_LIKE}`);
        });
      }
    })
    .where('p.payment_date', '>=', sale.accepted_on)
    .modify((query) => { if (!sale.jobDoneOn) query.where('p.payment_date', '<=', to); })
    .whereIn('p.status', COUNTED_STATUSES)
    .whereRaw("COALESCE(p.metadata->>'source', '') <> ?", [SELF_ATTESTED_SOURCE])
    .whereNotIn('p.id', skipIds)
    .select(paymentColumns(trx));
  return payments.filter((payment) => {
    const cleared = clearedOn(payment, payment.payment_on, sale.jobDoneOn);
    return cleared >= sale.accepted_on && cleared <= to;
  });
}

/**
 * The entries to write for money seen for the first time, one figure per payment and invoice, with the invoice, its
 * share, its cash figures and its part of the payment as they are NOW: every deposit application on one of the
 * estimate's live invoices (depositApplications, any estimate's deposit), and every payment inside the sale's window that
 * pays one of the estimate's invoices (a statement payment can pay several). `skip` holds the payment ids and the
 * deposit keys (depositKey) already counted.
 */
async function newFigures(trx, sale, weekEnd, skip, techState = null) {
  const lineage = await lineageOf(trx, sale);
  const invoices = await estimateInvoices(trx, sale, lineage);
  if (!invoices.size) return [];
  const figures = [];
  // The first sight of a payment always counts it net of what is refunded then: the 12-month rule only keeps a refund
  // seen later from taking back what was already counted (countedRefund).
  const add = (payment, source, { invoice, part, of }) => {
    const snap = { preTax: invoice.preTax, tax: invoice.tax, own: invoice.share.own, all: invoice.share.all, part, of };
    const refund = refundedNow(payment);
    figures.push({ source, paymentId: payment.id, paymentOn: earnedOn(payment, payment.payment_on, sale.jobDoneOn), invoiceId: invoice.id, snap, refund, ...commissionOf(payment, refund, snap, sale.rate_bps) });
  };
  const to = sale.window_end < weekEnd ? sale.window_end : weekEnd;
  const applications = [...invoices.values()].filter((invoice) => !VOIDED_INVOICE.includes(invoice.status))
    .flatMap((invoice) => [...depositApplications(invoice)].map(([estimateId, cents]) => ({ estimateId, invoice, cents })))
    .filter(({ estimateId, invoice }) => !skip.deposits.has(depositKey(estimateId, invoice.id)));
  const ledgers = await depositLedgers(trx, applications.map((application) => application.estimateId));
  for (const { estimateId, invoice, cents } of applications) {
    const paid = applicationPayment(estimateId, invoice, cents, ledgers.get(estimateId), sale, techState);
    if (paid.deposit_eligible && paid.payment_on <= to) add(paid, 'estimate_deposit', { invoice, part: null, of: null });
  }
  const statementIds = [...new Set([...invoices.values()].map((invoice) => invoice.payer_statement_id).filter(Boolean).map(String))];
  const payments = await loadNewPayments(trx, { customerIds: lineage.customerIds, statementIds }, sale, weekEnd, [...skip.payments]);
  if (!payments.length) return figures;
  const customerInvoices = await trx('invoices').whereIn('customer_id', lineage.customerIds)
    .select('id', 'customer_id', 'invoice_number', 'stripe_payment_intent_id');
  const totals = await statementTotals(trx, statementIds);
  for (const payment of payments) {
    const settledOn = settledPaymentDateOf(payment) || payment.payment_on;
    if (techState && !employedWhenEarned(techState, settledOn, sale)) continue;
    for (const paid of paidInvoices(payment, invoices, customerInvoices, totals)) add(payment, 'payment', paid);
  }
  return figures;
}

const bigOrNull = (value) => (value == null ? null : BigInt(value));
const moneyKey = (entry) => (entry.payment_source === 'estimate_deposit'
  ? `estimate_deposit:${depositKey(entry.payment_id, entry.invoice_id)}` : `payment:${entry.payment_id}`);

/**
 * The payment rows and the deposit applications (applicationPayment) the entries follow now. Map moneyKey -> payment-like
 * row. An application whose invoice is gone backs nothing and is missing here, so it counts 0.
 */
async function moneyOf(trx, sale, entries, techState = null) {
  const paymentIds = [...new Set(entries.filter((entry) => entry.payment_source === 'payment').map((entry) => entry.payment_id))];
  const applied = entries.filter((entry) => entry.payment_source === 'estimate_deposit');
  const payments = paymentIds.length ? await trx('payments as p').whereIn('p.id', paymentIds).select(paymentColumns(trx)) : [];
  const invoices = applied.length ? await trx('invoices').whereIn('id', [...new Set(applied.map((entry) => entry.invoice_id))])
    .select('id', 'status', 'notes', 'line_items', 'created_at', 'updated_at') : [];
  const ledgers = await depositLedgers(trx, applied.map((entry) => String(entry.payment_id).toLowerCase()));
  const money = new Map(payments.map((payment) => [moneyKey({ payment_source: 'payment', payment_id: payment.id }), payment]));
  const byId = new Map(invoices.map((invoice) => [invoice.id, invoice]));
  for (const entry of applied) {
    const invoice = byId.get(entry.invoice_id);
    const estimateId = String(entry.payment_id).toLowerCase();
    if (invoice) money.set(moneyKey(entry), applicationPayment(estimateId, invoice, depositApplications(invoice).get(estimateId) || 0n, ledgers.get(estimateId), { ...sale, jobDoneOn: entry.job_done_on }, techState));
  }
  return money;
}

/**
 * The new figures of the entries a sale already has, from the snapshot each stored when its payment was first counted,
 * never from the current visits, add-on rows, invoice lines or statements. Only the payment's own status, refunds,
 * and employment-period eligibility move them. A payment that is gone, has an uncounted status, or falls outside the
 * technician's employment periods counts 0 with the refund it deducted left as it was.
 */
function snapOf(entry) {
  return {
    preTax: BigInt(entry.pre_tax_cents), tax: BigInt(entry.tax_cents),
    own: BigInt(entry.share_own_cents), all: BigInt(entry.share_all_cents),
    part: bigOrNull(entry.statement_part_cents), of: bigOrNull(entry.statement_total_cents),
  };
}

function evaluateDepositEntry(entry, payment, sale, today) {
  const previous = BigInt(entry.refund_counted_cents);
  if (!payment || (!payment.deposit_unbacked && BigInt(payment.base_cents) === 0n)) {
    return { entry, counted: 0n, commission: 0n, refund: previous, paymentOn: entry.payment_on };
  }
  // Voided or unbacked deposit application: employment ineligibility always takes effect immediately;
  // otherwise within 12 months it zeroes out, and after 12 months preserves the earned base unchanged.
  if (payment.deposit_unbacked) {
    if (payment.deposit_eligible_any === false) {
      return { entry, counted: 0n, commission: 0n, refund: previous, paymentOn: entry.payment_on };
    }
    if (today > sale.window_end) {
      return { entry, counted: BigInt(entry.counted_cents), commission: BigInt(entry.commission_cents), refund: previous, paymentOn: entry.payment_on };
    }
    return { entry, counted: 0n, commission: 0n, refund: BigInt(payment.base_cents), paymentOn: entry.payment_on };
  }
  const refund = countedRefund(payment, previous, sale, today);
  return { entry, refund, paymentOn: entry.payment_on, ...commissionOf(payment, refund, snapOf(entry), sale.rate_bps) };
}

function evaluatePaymentEntry(entry, payment, sale, today, techState) {
  const previous = BigInt(entry.refund_counted_cents);
  const liveDate = payment?.payment_on || entry.payment_on;
  const settledOn = settledPaymentDateOf(payment) || liveDate;
  const cleared = clearedOn(payment, liveDate, entry.job_done_on);
  const outOfWindow = Boolean(cleared < sale.accepted_on || cleared > sale.window_end);
  const paymentOn = earnedOn(payment, liveDate, entry.job_done_on);
  const ineligible = Boolean(techState && !isEmployedOnDate(techState, laterDay(settledOn, entry.job_done_on)));
  if (ineligible || outOfWindow || !payment || !COUNTED_STATUSES.includes(payment.status) || !settledStatementRow(payment)) {
    return { entry, counted: 0n, commission: 0n, refund: previous, paymentOn };
  }
  const refund = countedRefund(payment, previous, sale, today);
  return { entry, refund, paymentOn, ...commissionOf(payment, refund, snapOf(entry), sale.rate_bps) };
}

async function entryFigures(trx, sale, entries, weekEnd, today, techState = null) {
  const due = entries.filter((entry) => entry.payment_on <= weekEnd);
  const money = due.length ? await moneyOf(trx, sale, due, techState) : new Map();
  return due.map((entry) => (entry.payment_source === 'estimate_deposit'
    ? evaluateDepositEntry(entry, money.get(moneyKey(entry)), sale, today)
    : evaluatePaymentEntry(entry, money.get(moneyKey(entry)), sale, today, techState)));
}

// ---- 4. Entries

const textOrNull = (value) => (value == null ? null : value.toString());

const entryRow = (sale, figure) => ({
  sale_id: sale.id, payment_id: figure.paymentId, payment_source: figure.source, technician_id: sale.technician_id, payment_on: figure.paymentOn,
  counted_cents: figure.counted.toString(), commission_cents: figure.commission.toString(), refund_counted_cents: figure.refund.toString(),
  invoice_id: figure.invoiceId, share_own_cents: figure.snap.own.toString(), share_all_cents: figure.snap.all.toString(),
  pre_tax_cents: figure.snap.preTax.toString(), tax_cents: figure.snap.tax.toString(),
  statement_part_cents: textOrNull(figure.snap.part), statement_total_cents: textOrNull(figure.snap.of),
  job_done_on: sale.jobDoneOn || null,
});

/**
 * The figures of the entries a sale already has. An entry of a one-time sale with no finish day was written before that day
 * was needed. Until the job qualifies it is worth no more than was already paid on it. Then it is dated like new money, but
 * what was already paid on it is never taken back for that. Refunds are followed all along.
 */
async function countedFigures(trx, { sale, existing, waiting, paidByEntry }, weekEnd, today, techState) {
  if (waiting) {
    return (await entryFigures(trx, sale, existing, weekEnd, today, techState)).map((figure) => {
      const paid = paidByEntry.get(figure.entry.id) || 0n;
      if (figure.entry.job_done_on || figure.commission <= paid) return figure;
      return { ...figure, commission: paid, counted: paid ? figure.counted : 0n };
    });
  }
  const isOld = (entry) => sale.one_time && !entry.job_done_on;
  const old = existing.filter(isOld);
  const [figures, asWritten, dated] = await Promise.all([existing.filter((entry) => !isOld(entry)), old, old.map((entry) => ({
    ...entry, job_done_on: sale.jobDoneOn, payment_on: laterDay(entry.payment_on, sale.jobDoneOn), requalified: true,
  }))].map((entries) => entryFigures(trx, sale, entries, weekEnd, today, techState)));
  const kept = new Map(asWritten.map((figure) => {
    const paid = paidByEntry.get(figure.entry.id) || 0n;
    return [figure.entry.id, figure.commission < paid ? figure : { ...figure, commission: paid }];
  }));
  return [...figures, ...dated.map((figure) => (kept.get(figure.entry.id)?.commission > figure.commission ? kept.get(figure.entry.id) : figure))];
}

/**
 * Writes the entries of one sale. A payment seen late still gets its entries, with the invoices and shares it has then;
 * that attribution is fixed from then on. An entry follows its payment row (see countedRefund for which refunds count),
 * so a refund inside the 12 months comes off the next commission. `doneOn` is the day a one-time job was finished, if it is.
 */
async function syncEntries(trx, sold, weekEnd, today, { techState, doneOn, paidByEntry }) {
  const existing = await trx('commission_entries').where({ sale_id: sold.id })
    .select('id', 'payment_id', 'payment_source', 'invoice_id', 'counted_cents', 'commission_cents', 'refund_counted_cents', 'share_own_cents', 'share_all_cents',
      'pre_tax_cents', 'tax_cents', 'statement_part_cents', 'statement_total_cents', trx.raw("to_char(payment_on, 'YYYY-MM-DD') as payment_on"),
      trx.raw("to_char(job_done_on, 'YYYY-MM-DD') as job_done_on"));
  // One finish day per sale: the one its first counted payment fixed. Only a one-time sale has one.
  const fixedDoneOn = existing.find((entry) => entry.job_done_on)?.job_done_on;
  const sale = { ...sold, jobDoneOn: fixedDoneOn || doneOn };
  // No finish day (the job is not done, or the office has not checked the sale) compares false, so the sale waits.
  const waiting = sold.one_time && !(sale.jobDoneOn <= weekEnd);
  const ofSource = (source) => existing.filter((entry) => entry.payment_source === source);
  const figures = waiting ? [] : await newFigures(trx, sale, weekEnd, {
    payments: new Set(ofSource('payment').map((entry) => entry.payment_id)),
    deposits: new Set(ofSource('estimate_deposit').map((entry) => depositKey(entry.payment_id, entry.invoice_id))),
  }, techState);
  // A payment counted 0 (refunded in full when first seen) is written too, with its refund, so a later sync never takes
  // it for new money; if the refund is later reversed, the money kept counts again.
  const inserts = figures.map((figure) => entryRow(sale, figure));
  if (inserts.length) await trx('commission_entries').insert(inserts);
  let updated = 0;
  for (const { entry, counted, commission, refund, paymentOn } of await countedFigures(trx, { sale, existing, waiting, paidByEntry }, weekEnd, today, techState)) {
    const nextDate = paymentOn || entry.payment_on;
    if (BigInt(entry.counted_cents) === counted && BigInt(entry.commission_cents) === commission
      && BigInt(entry.refund_counted_cents) === refund && entry.payment_on === nextDate && !entry.requalified) continue;
    await trx('commission_entries').where({ id: entry.id }).update({
      counted_cents: counted.toString(), commission_cents: commission.toString(), refund_counted_cents: refund.toString(),
      payment_on: nextDate, job_done_on: entry.job_done_on, updated_at: trx.fn.now(),
    });
    updated += 1;
  }
  return { added: inserts.length, updated };
}

// ---- 5. Lines

const monthDay = (ymd) => `${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${Number(ymd.slice(8, 10))}`;

/** The note on a line: which customer's payment, never an amount. */
function noteOf(entry) {
  const first = String(entry.first_name || '').trim().slice(0, 60);
  const last = String(entry.last_name || '').trim().slice(0, 1).toUpperCase();
  const who = first ? `${first}${last ? ` ${last}.` : ''}` : 'customer';
  return `Commission: ${who}, ${entry.job_done_on === entry.payment_on ? 'job done' : 'payment'} ${monthDay(entry.payment_on)}`;
}

/**
 * The lines a technician is owed now: what the entries up to weekEnd earn, less what paid lines already paid
 * (a refund shrinks an entry, so the difference comes off this commission), newest payment first. Nothing when
 * that is not above 0: a refund owed back carries to the next commission, never below $0, never from wages.
 */
function desiredLines(entries, paidByEntry, sourceIds, weekEnd) {
  const earned = entries.filter((e) => e.payment_on <= weekEnd);
  const paidTotal = [...paidByEntry.values()].reduce((a, b) => a + b, 0n);
  let due = earned.reduce((total, e) => total + BigInt(e.commission_cents), 0n) - paidTotal;
  const lines = [];
  const newestFirst = [...earned].sort((a, b) => (a.payment_on === b.payment_on ? (a.id < b.id ? -1 : 1) : (a.payment_on < b.payment_on ? 1 : -1)));
  for (const entry of newestFirst) {
    if (due <= 0n) break;
    const remaining = BigInt(entry.commission_cents) - (paidByEntry.get(entry.id) || 0n);
    if (remaining <= 0n) continue;
    const amount = remaining < due ? remaining : due;
    due -= amount;
    lines.push({
      kind: 'commission',
      amount_cents: Number(amount),
      earned_week_start: staffWeekStartForWorkDate(entry.payment_on),
      covers_from: entry.covers_from || staffWeekStartForWorkDate(entry.accepted_on),
      covers_to: entry.covers_to || entry.payment_on,
      source_type: SOURCE_TYPE,
      source_id: sourceIds.get(entry.id) || `${entry.id}:1`,
      note: entry.custom_note || noteOf(entry),
      created_by: null,
    });
  }
  return lines;
}

const lineKey = (line) => [line.source_id, line.amount_cents, line.earned_week_start, line.covers_from, line.covers_to, line.note].join('|');
const entryIdOf = (sourceId) => String(sourceId).split(':')[0];
const suffixOf = (sourceId) => Number(String(sourceId).split(':')[1]) || 0;

/**
 * The source_id each entry's next line takes (source_id is unique across every status). An entry that already has an
 * open line keeps that line's id, so a line a void reopened is kept as it is; any other entry takes the highest suffix
 * among its paid or voided lines + 1, never the count of them (a void can reopen :1 while :2 stays paid).
 */
function sourceIdsOf(openLines, highest) {
  const ids = new Map();
  for (const line of [...openLines].sort((a, b) => (a.source_id < b.source_id ? -1 : 1))) {
    const id = entryIdOf(line.source_id);
    if (!ids.has(id)) ids.set(id, line.source_id);
  }
  for (const [id, top] of highest) if (!ids.has(id)) ids.set(id, `${id}:${top + 1}`);
  return ids;
}

const lineColumns = (trx) => ['id', 'technician_id', 'status', 'amount_cents', 'source_id', 'note',
  trx.raw("to_char(earned_week_start, 'YYYY-MM-DD') as earned_week_start"),
  trx.raw("to_char(covers_from, 'YYYY-MM-DD') as covers_from"),
  trx.raw("to_char(covers_to, 'YYYY-MM-DD') as covers_to")];

const group = (rows, keyOf) => {
  const map = new Map();
  for (const row of rows) map.set(keyOf(row), [...(map.get(keyOf(row)) || []), row]);
  return map;
};

async function loadLedgerLines(trx, lock) {
  const openQuery = trx('payroll_pay_lines').where({ source_type: SOURCE_TYPE, status: 'open' }).select(lineColumns(trx));
  if (lock) openQuery.forUpdate();
  const open = await openQuery;
  const closed = await trx('payroll_pay_lines').where({ source_type: SOURCE_TYPE }).whereNot({ status: 'open' }).select(lineColumns(trx));
  return { open, closed };
}

const loadEntries = (trx) => trx('commission_entries as n')
  .join('commission_sales as s', 's.id', 'n.sale_id')
  .leftJoin('customers as c', 'c.id', 's.customer_id')
  .join('technicians as t', 't.id', 'n.technician_id')
  .where('t.employment_type', 'w2')
  .select('n.id', 'n.technician_id', 'n.commission_cents', 'c.first_name', 'c.last_name',
    trx.raw("to_char(n.job_done_on, 'YYYY-MM-DD') as job_done_on"),
    trx.raw("to_char(n.payment_on, 'YYYY-MM-DD') as payment_on"),
    trx.raw("to_char(s.accepted_on, 'YYYY-MM-DD') as accepted_on"));

/** Makes the open ledger lines match the entries. Returns the ids of the lines removed and the source ids of the lines added. */
async function syncLines(trx, weekEnd, lock, milestoneEntries = []) {
  const [entries, { open, closed }] = await Promise.all([loadEntries(trx), loadLedgerLines(trx, lock)]);
  const entriesByTech = group([...entries, ...milestoneEntries], (e) => e.technician_id);
  const openByTech = group(open, (l) => l.technician_id);
  const closedByTech = group(closed, (l) => l.technician_id);
  const removed = [];
  const added = [];
  const techIds = new Set([...entriesByTech.keys(), ...openByTech.keys()]);
  for (const technicianId of techIds) {
    const techClosed = closedByTech.get(technicianId) || [];
    const paidByEntry = new Map();
    const highest = new Map();
    for (const line of techClosed) {
      const id = entryIdOf(line.source_id);
      highest.set(id, Math.max(highest.get(id) || 0, suffixOf(line.source_id)));
      if (line.status === 'paid') paidByEntry.set(id, (paidByEntry.get(id) || 0n) + BigInt(line.amount_cents));
    }
    const current = openByTech.get(technicianId) || [];
    const wanted = desiredLines(entriesByTech.get(technicianId) || [], paidByEntry, sourceIdsOf(current, highest), weekEnd);
    const keep = new Set(wanted.map(lineKey));
    const have = new Set(current.map(lineKey));
    const stale = current.filter((line) => !keep.has(lineKey(line)));
    const fresh = wanted.filter((line) => !have.has(lineKey(line)));
    if (stale.length) await trx('payroll_pay_lines').whereIn('id', stale.map((l) => l.id)).del();
    if (fresh.length) await trx('payroll_pay_lines').insert(fresh.map((line) => ({ ...line, technician_id: technicianId })));
    removed.push(...stale.map((l) => l.id));
    added.push(...fresh.map((l) => l.source_id));
  }
  return { removed, added };
}

/** Ledger gate off: every open ledger line comes off. Paid lines stay. Returns the ids removed. */
async function dropOpenLines(trx, lock) {
  const query = trx('payroll_pay_lines').where({ source_type: SOURCE_TYPE, status: 'open' }).select('id');
  if (lock) query.forUpdate();
  const ids = (await query).map((row) => row.id);
  if (ids.length) await trx('payroll_pay_lines').whereIn('id', ids).del();
  return ids;
}

async function audit(trx, actorId, weekEnd, metadata) {
  await recordAuditEvent({
    trx, critical: true, actor_type: 'admin', actor_id: actorId,
    action: 'payroll.commission_lines_synced', resource_type: 'payroll_pay_lines', resource_id: null,
    metadata: { week_end: weekEnd, ...metadata },
  });
}

async function attributedDepositRefundCents(trx, invoices, sale, to) {
  const applications = [...invoices.values()].filter((inv) => !VOIDED_INVOICE.includes(inv.status))
    .flatMap((invoice) => [...depositApplications(invoice)].map(([estimateId, cents]) => ({ estimateId, invoice, cents })));
  if (!applications.length) return 0n;
  const ledgers = await depositLedgers(trx, applications.map((a) => a.estimateId));
  let total = 0n;
  for (const { estimateId, invoice, cents } of applications) {
    const paid = applicationPayment(estimateId, invoice, cents, ledgers.get(estimateId), sale, null);
    if (paid.deposit_unbacked || paid.payment_on > to) continue;
    const ref = refundedNow(paid);
    const denom = (invoice.preTax + invoice.tax) * invoice.share.all;
    if (ref > 0n && denom > 0n) total += roundDiv(ref * invoice.preTax * invoice.share.own, denom);
  }
  return total;
}

async function attributedRefundCentsForEstimate(trx, ev, weekEnd) {
  const sale = { estimate_id: ev.estimate_id, customer_id: ev.customer_id, accepted_on: ev.accepted_on, window_end: ev.window_end };
  const lineage = await lineageOf(trx, sale);
  const invoices = await estimateInvoices(trx, sale, lineage);
  if (!invoices.size) return 0;
  const to = sale.window_end < weekEnd ? sale.window_end : weekEnd;
  let total = await attributedDepositRefundCents(trx, invoices, sale, to);
  const statementIds = [...new Set([...invoices.values()].map((i) => i.payer_statement_id).filter(Boolean).map(String))];
  const payments = await loadNewPayments(trx, { customerIds: lineage.customerIds, statementIds }, sale, weekEnd, []);
  if (!payments.length) return Number(total);
  const customerInvoices = await trx('invoices').whereIn('customer_id', lineage.customerIds)
    .select('id', 'customer_id', 'invoice_number', 'stripe_payment_intent_id');
  const totals = await statementTotals(trx, statementIds);
  for (const p of payments) {
    const ref = refundedNow(p);
    if (ref <= 0n) continue;
    for (const { invoice, part, of } of paidInvoices(p, invoices, customerInvoices, totals)) {
      const denom = (invoice.preTax + invoice.tax) * invoice.share.all * (of == null ? 1n : of);
      if (denom > 0n) total += roundDiv(ref * (part == null ? 1n : part) * invoice.preTax * invoice.share.own, denom);
    }
  }
  return Number(total);
}

/**
 * Makes the commission ledger and its open pay lines match the payments, for the pay run of the week ending
 * `weekEnd`. Take it inside the pay run's transaction, after the payroll lock and before the run is worked out.
 * With pay lines off it does nothing. With the ledger gate off it only removes the open ledger lines. With lock,
 * the technician's open ledger lines are read FOR UPDATE. Returns { removed, added } (line counts).
 */
async function syncCommissionLines(trx, { weekEnd, lock = false, actorId = null } = {}) {
  if (!payLinesOn()) return { removed: 0, added: 0 };
  if (!ledgerOn()) {
    const dropped = await dropOpenLines(trx, lock);
    if (dropped.length) await audit(trx, actorId, weekEnd, { ledger: 'off', removed_count: dropped.length, removed_line_ids: dropped });
    return { removed: dropped.length, added: 0 };
  }
  const today = todayEt();
  const salesAdded = await addSales(trx, weekEnd);
  const loadedSales = await loadSales(trx, weekEnd);
  const milestoneEvents = await loadMilestonePlanEvents(trx, weekEnd);
  await syncMilestoneAutoRefunds(trx, milestoneEvents, weekEnd, today, attributedRefundCentsForEstimate);
  const techIds = [...new Set([...loadedSales.map((s) => s.technician_id), ...milestoneEvents.map((e) => e.technician_id)])];
  const employmentByTech = await loadEmploymentStateByTech(trx, techIds);
  const jobsDone = await readJobDoneDays(trx, loadedSales.filter((s) => s.one_time && s.checked).map((s) => s.estimate_id));
  let entriesAdded = 0;
  let entriesUpdated = 0;
  const paidLines = await trx('payroll_pay_lines').where({ source_type: SOURCE_TYPE, status: 'paid' }).select('source_id', 'amount_cents');
  const paidByEntry = new Map();
  for (const line of paidLines) {
    const id = entryIdOf(line.source_id);
    paidByEntry.set(id, (paidByEntry.get(id) || 0n) + BigInt(line.amount_cents));
  }
  for (const sale of loadedSales) {
    const done = await syncEntries(trx, sale, weekEnd, today, {
      techState: employmentByTech.get(sale.technician_id) || null, doneOn: jobsDone.get(sale.estimate_id), paidByEntry,
    });
    entriesAdded += done.added;
    entriesUpdated += done.updated;
  }
  const milestoneEntries = buildMilestoneEntries(milestoneEvents, employmentByTech, weekEnd);
  const { removed, added } = await syncLines(trx, weekEnd, lock, milestoneEntries);
  if (removed.length || added.length) {
    await audit(trx, actorId, weekEnd, {
      removed_count: removed.length, added_count: added.length, removed_line_ids: removed, added_entry_line_ids: added,
      sales_added: salesAdded, entries_added: entriesAdded, entries_updated: entriesUpdated,
    });
  }
  return { removed: removed.length, added: added.length };
}

module.exports = { SOURCE_TYPE, syncCommissionLines };
