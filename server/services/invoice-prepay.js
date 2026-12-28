/**
 * Annual-prepay invoice enrichment.
 *
 * An annual-prepay invoice is an ordinary invoice whose annual_prepay_term_id
 * points at the annual_prepay_terms row recording the coverage window. Without
 * a dedicated indicator the only hint the customer gets that they're paying for
 * a full year is the wording baked into the title + line item, so we surface an
 * explicit coverage callout on the pay page and the invoice PDF. This module
 * loads + normalizes the term for those surfaces.
 *
 * Imported by services/invoice.js (pay page JSON + downloadable PDF) and
 * services/invoice-email.js (emailed PDF).
 */

const db = require('../models/db');

const SETUP_FEE_WAIVED_RE = /setup fee waived|setup.*waiv/i;

// coverage_* and first_visit_* columns were added after the original
// annual_prepay_terms table. Detect them once so an environment that has the
// table but not yet those migrations (rolling deploy / preview DB) still loads
// the base term instead of throwing and dropping the whole annual-prepay
// payload. first_visit_date MUST be in this list — buildCoverageVisits anchors
// the displayed schedule on it, and an unselected column reads as undefined,
// silently falling back to term_start.
let coverageColsCache = null;
async function optionalRead(conn, read, fallback, { strict = false } = {}) {
  try {
    return conn?.isTransaction && typeof conn.transaction === 'function'
      ? await conn.transaction(read)
      : await read(conn);
  } catch (err) {
    if (strict) throw err;
    return fallback;
  }
}

async function annualPrepayCoverageCols(conn = db) {
  if (coverageColsCache) return coverageColsCache;
  const cols = await optionalRead(conn, (database) => database('annual_prepay_terms').columnInfo(), null);
  if (!cols) {
    coverageColsCache = [];
  } else {
    coverageColsCache = [
      'coverage_service_type', 'coverage_visit_count', 'coverage_cadence',
      'first_visit_date', 'first_visit_window_start',
      // What decides whether a late payment moves the window (annual-prepay-renewals windowIfPaidOn).
      'installation_anchored_at', 'renewed_from_term_id', 'annual_plan_version',
    ].filter((c) => cols[c]);
  }
  return coverageColsCache;
}

function lineItemsArray(invoice) {
  const raw = invoice?.line_items;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

// Whether the invoice text tells the customer the one-time setup fee is waived.
// Derived from the invoice itself (line items + notes) rather than assumed, so a
// manually built prepay invoice that does charge setup won't claim otherwise.
function annualPrepaySetupFeeWaived(invoice) {
  // Explicit operator flag (set by the apply-credit "waive setup fee" toggle)
  // wins; otherwise fall back to detecting the waiver in line items / notes.
  if (invoice?.setup_fee_waived === true) return true;
  const texts = lineItemsArray(invoice).map((li) => li?.description || '');
  if (invoice?.notes) texts.push(invoice.notes);
  return texts.some((t) => SETUP_FEE_WAIVED_RE.test(String(t)));
}

// Date-only (YYYY-MM-DD) extraction that ignores the time component, so a
// timestamptz term boundary stored at UTC midnight doesn't slip a calendar day
// when formatted in ET.
function ymdOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
  return match ? match[1] : null;
}

// "June 2026" in ET for a date-only/timestamp value. Empty string when unparseable.
function monthYearLabel(value) {
  const ymd = ymdOnly(value);
  if (!ymd) return '';
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'America/New_York',
  });
}

// Cadence → adjective used in the coverage sentence ("4 quarterly visits").
// every_6_weeks intentionally has no single-word adjective, so it falls back to
// the plain "{count} visits" form.
const CADENCE_WORD = {
  monthly: 'monthly',
  bimonthly: 'bimonthly',
  quarterly: 'quarterly',
  triannual: 'tri-annual',
  semiannual: 'semi-annual',
  annual: 'annual',
};

// Human service label for the SMS — strips the cadence/program noise words from
// the stored coverage_service_type so "Quarterly Pest Control Service" reads as
// "pest control" (the cadence is already stated separately as "4 quarterly").
function cleanServiceLabel(serviceType) {
  const cleaned = String(serviceType || '')
    .replace(/\b(quarterly|monthly|bi-?monthly|tri-?annual|semi-?annual|annual|yearly|recurring|service|services|visit|visits|plan|program)\b/gi, ' ')
    .replace(/[^a-zA-Z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.toLowerCase() : 'service';
}

// One-line coverage sentence for the annual-prepay invoice SMS, built from the
// normalized descriptor (loadInvoiceAnnualPrepay output). Returns null when the
// term has no visit count configured (display-only flag) so the caller can fall
// back to a generic phrase. Never includes a dollar amount — payment-link SMS
// bodies keep the amount on the pay page only.
function buildPrepayCoverageSummary(prepay) {
  if (!prepay) return null;
  const count = Number(prepay.coverageVisitCount);
  if (!Number.isInteger(count) || count <= 0) return null;
  const cadence = String(prepay.coverageCadence || '').toLowerCase();
  const word = CADENCE_WORD[cadence] || '';
  const visitNoun = count === 1 ? 'visit' : 'visits';
  const countPhrase = word ? `${count} ${word} ${visitNoun}` : `${count} ${visitNoun}`;
  const serviceLabel = cleanServiceLabel(prepay.coverageServiceType);
  // Coverage span is expressed as a duration, never as start/end month names:
  // the outbound SMS stale-month guard (services/sms-guard.js) blocks 'invoice'
  // sends whose body names a month >1 month from today, which a real partial-
  // term or future-dated renewal window legitimately does. The exact covered
  // dates still appear on the pay page + PDF coverage panel, which aren't
  // subject to the guard.
  const months = Number(prepay.coverageMonths);
  const fullYear = Number.isFinite(months) && months >= 11 && months <= 13;
  const spanPhrase =
    !fullYear && Number.isInteger(months) && months > 0 ? ` across ${months} months` : '';
  const coverageSummary = fullYear
    ? `your full year of ${serviceLabel}: ${countPhrase}`
    : `${countPhrase} of ${serviceLabel}${spanPhrase}`;
  return { serviceLabel, countPhrase, coverageSummary, coverageCount: count };
}

const numberOrNull = (value) => (value != null ? Number(value) : null);

// The stored end, moved by as many days as `anchorOptions` move the first visit.
function uncappedEnd(term, anchorOptions) {
  const { coverageSeriesAnchor, addDaysYmd, daysUntil } = require('./annual-prepay-renewals')._private;
  const mintAnchor = coverageSeriesAnchor(term.term_start, { firstVisitDate: anchorOptions.firstVisitDate });
  const lag = daysUntil(mintAnchor, coverageSeriesAnchor(term.term_start, anchorOptions));
  return lag > 0 ? addDaysYmd(term.term_end, lag) : term.term_end;
}

// The individual covered visit dates (canonical cadence schedule) with each
// visit's share of the prepay total. Computed from the term — not a
// scheduled_services join — so it's correct even before the invoice is paid and
// coverage rows are seeded. Empty array when coverage isn't configured.
function buildCoverageVisits(term, prepayAmount, { today = null, roundAnchor, paidWindow } = {}) {
  // A term that has not been paid yet has not seeded any visits, so its
  // displayed schedule is still a forecast; an active/decided term's visits
  // are already on the calendar.
  const paymentPending = String(term?.status || '').toLowerCase() === 'payment_pending';
  const visitCount = numberOrNull(term?.coverage_visit_count);
  if (!term?.term_start || !Number.isInteger(visitCount) || visitCount <= 0) return [];
  try {
    const { coverageScheduleDates, inferCoverageCadence, splitCoverageAmount } = require('./annual-prepay-renewals')._private;
    const { etDateString } = require('../utils/datetime-et');
    const cadence = term.coverage_cadence || inferCoverageCadence(term);
    // While payment is PENDING, mirror the payment-time seeder exactly: the
    // same today floor AND the same slid coverage window, so the customer
    // previews the schedule payment will actually create. (ensureCoverage-
    // RowsForTerm extends term_end by the anchor lag so all sold visits fit;
    // flooring without sliding here would preview a truncated list.) Once the
    // term is paid the visits exist as scheduled_services rows fixed at their
    // seeded dates — re-flooring a settled invoice or its PDF would make the
    // document drift away from the schedule a day at a time, so the floor is
    // dropped there. `paidWindow` is what payment will really use
    // (windowIfPaidToday); without it the slide is worked out uncapped.
    const anchorOptions = {
      firstVisitDate: term.first_visit_date || null,
      notBefore: paymentPending ? (today || etDateString()) : null,
      // lawn_rounds_9 only: the covered series' stored round anchor, the one
      // the payment-time seeder places the dates from.
      roundAnchor,
    };
    if (paidWindow) anchorOptions.notBefore = paidWindow.notBefore;
    const scheduleEnd = paidWindow?.end || uncappedEnd(term, anchorOptions);
    const dates = coverageScheduleDates(term.term_start, visitCount, cadence, scheduleEnd, anchorOptions) || [];
    // Split by the sold visitCount so each displayed share equals the
    // prepaid_amount actually stamped on the covered scheduled_services
    // (applyPrepaidCoverageForTerm splits the total by coverage_visit_count) and
    // reconciles with the completion-billing ledger. A truncated custom term
    // (term_end before the full cadence) renders fewer rows than visitCount, so
    // the shown shares intentionally sum to less than the prepay total — they
    // mirror what each covered visit is actually credited. For a full term
    // dates.length === visitCount, so the rows sum to the total.
    const amounts = prepayAmount > 0 ? splitCoverageAmount(prepayAmount, visitCount) : [];
    return dates.map((date, index) => ({
      date,
      amount: amounts[index] != null ? amounts[index] : null,
    }));
  } catch {
    return [];
  }
}

// Whole months between two date-only values, rounded to nearest. Null if either
// date is missing/invalid. A standard annual term resolves to 12.
function coverageMonths(termStart, termEnd) {
  if (!termStart || !termEnd) return null;
  const start = termStart instanceof Date ? termStart : new Date(termStart);
  const end = termEnd instanceof Date ? termEnd : new Date(termEnd);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  const days = (end.getTime() - start.getTime()) / 86400000;
  if (days <= 0) return null;
  return Math.max(1, Math.round(days / 30.44));
}

// A completion invoice that collects at least this fraction of the term's full
// prepay amount is treated as the annual prepayment (anchor). A covered visit's
// add-on / uncovered-balance invoice is a small fraction and stays below it, so
// it never inherits the prepay framing. See resolveInvoiceTermId.
const ANCHOR_MIN_PREPAY_FRACTION = 0.5;

// Resolves the annual-prepay term id for an invoice — off the invoice's own tag
// when present, otherwise (gated) through its scheduled visit.
//
// A completion-billed first visit mints its invoice via
// InvoiceService.createFromService, which does NOT copy the term onto the
// invoice — the link lives on the visit (scheduled_services.annual_prepay_term_id),
// and the invoice only gets tagged later (on payment/term sync). But the pay-link
// SMS goes out seconds after completion (services/invoice.js sendViaSMS), while
// the row is still untagged — so keying only off invoice.annual_prepay_term_id
// sends the generic invoice_sent copy for what is really a full year prepaid up
// front. Resolving the term through the visit fixes the SMS, the pay page and the
// PDFs (all read loadInvoiceAnnualPrepay) in one place.
//
// ANCHOR GATE: every covered visit in a term is stamped with the term id
// (annual-prepay-renewals attachScheduledServices), so a bare "visit has a term"
// check would also paint an add-on / uncovered-balance invoice on a covered visit
// as the full annual plan. Accept the visit's term ONLY when this invoice is the
// term's registered anchor (prepay_invoice_id) or it collects ~the full prepay
// amount — never a small residual. Never throws; a lookup failure resolves to
// null (standard, non-prepay copy).
// `strict`: a lookup that fails throws instead of resolving to null, for a caller that must refuse when it cannot tell
// (the Intelligence Bar's send refuses an annual-plan invoice and must not mistake "could not read" for "not a plan").
async function resolveInvoiceTermId(invoice, conn = db, { strict = false } = {}) {
  if (invoice?.annual_prepay_term_id) return invoice.annual_prepay_term_id;
  if (!invoice?.scheduled_service_id) return null;
  return optionalRead(conn, async (database) => {
    const visit = await database('scheduled_services')
      .where({ id: invoice.scheduled_service_id })
      .first('annual_prepay_term_id');
    const termId = visit?.annual_prepay_term_id;
    if (!termId) return null;
    const term = await database('annual_prepay_terms')
      .where({ id: termId })
      .first('id', 'prepay_invoice_id', 'prepay_amount');
    if (!term) return null;
    // If the term already registered a billing invoice, trust that identity
    // exactly: this invoice is the prepayment only when it IS that anchor. A
    // covered visit is stamped with the term too, so any OTHER invoice on the
    // visit — however large — is an add-on/residual and must stay generic.
    if (term.prepay_invoice_id) {
      return invoice.id && String(term.prepay_invoice_id) === String(invoice.id)
        ? termId
        : null;
    }
    // Anchor not yet registered (an untagged completion invoice at the moment its
    // pay-link SMS goes out): accept only an anchor-scale amount (~the whole
    // prepayment), never a small add-on/residual on an already-covered visit.
    const total = Number(invoice.total);
    const prepay = Number(term.prepay_amount);
    if (Number.isFinite(total) && Number.isFinite(prepay) && prepay > 0
        && total >= prepay * ANCHOR_MIN_PREPAY_FRACTION) {
      return termId;
    }
    return null;
  }, null, { strict });
}

// A rounds (lawn_rounds_9) term lists its covered visits from the covered
// series' stored round anchor, resolved the way the payment-time seeder does
// (annual-prepay-renewals seriesRoundAnchorForTerm over the term's own window).
// Returns the buildCoverageVisits options { roundAnchor }. Display only: any failure returns {} (the plain round walk) and never
// breaks the invoice load. Other cadences make no extra read.
async function roundAnchorOptionsForDisplay(term, invoice, conn) {
  try {
    const renewals = require('./annual-prepay-renewals');
    const { normalizeCoverageCadence, seriesRoundAnchorForTerm, areaRoundAnchorOptionsForTerm } = renewals._private;
    if (normalizeCoverageCadence(term.coverage_cadence) !== 'lawn_rounds_9') return {};
    const customerId = term.customer_id || invoice?.customer_id;
    if (!customerId) return {};
    const scoped = {
      ...term,
      customer_id: customerId,
      term_start: ymdOnly(term.term_start),
      term_end: ymdOnly(term.term_end),
    };
    // Inside a savepoint (optionalRead), so a failed read cannot poison a caller's transaction.
    return await optionalRead(conn, async (database) => {
      const existingRows = await renewals.coverageRowsForTerm(scoped, database);
      const roundAnchor = await seriesRoundAnchorForTerm({
        term: scoped, coverageCadence: 'lawn_rounds_9', existingRows, conn: database,
      });
      if (roundAnchor) return { roundAnchor };
      // No series yet: the new series parent is born on its area's anchor.
      return areaRoundAnchorOptionsForTerm({
        term: scoped, coverageCadence: 'lawn_rounds_9', existingRows, conn: database,
      });
    }, {});
  } catch {
    return {};
  }
}

// A voided/refunded invoice flips its term to a terminal status but keeps the
// link on the invoice, so an old pay link / PDF would otherwise still list the
// covered visits as "Included". Drop them for terminal terms so a void/refund
// never promises future visits — but NOT for a renewal lapse, which the
// billing guard (annual-prepay-renewals.js coveredTermCustomerIds) treats as
// still-active coverage: status='cancelled' WITH renewal_decision='cancel'
// stays covered through term_end (a true refund has a NULL renewal_decision).
function coverageStillActive(term) {
  const status = String(term.status || '').toLowerCase();
  const renewalDecision = String(term.renewal_decision || '').toLowerCase();
  const renewalLapseStillCovered = status === 'cancelled' && renewalDecision === 'cancel';
  return renewalLapseStillCovered
    || !['cancelled', 'canceled', 'refunded'].includes(status);
}

// The window paying an unpaid plan today would give ({ end, notBefore }), by the
// same calculation payment runs. Null when payment would not move it, for a plan
// already paid, and when it cannot be read.
async function windowIfPaidToday(term, conn) {
  if (String(term.status || '').toLowerCase() !== 'payment_pending') return null;
  const { windowIfPaidOn } = require('./annual-prepay-renewals')._private;
  const { etDateString } = require('../utils/datetime-et');
  return optionalRead(conn, (database) => windowIfPaidOn(term, database, etDateString()), null);
}

// Loads + normalizes the annual-prepay term for an invoice, or null when the
// invoice isn't an annual prepayment. Shape matches the camelCase descriptor
// returned by /api/auth/me so the client can treat them the same.
// `customerDocument` (the pay page and the invoice PDF): the coverage end and
// length of an unpaid plan are the ones paying today gives, matching the visits
// listed under them. Every other reader gets the stored window; the office's
// edit form saves it back, and a moved end saved there would move twice.
async function loadInvoiceAnnualPrepay(invoice, conn = db, { customerDocument = false } = {}) {
  const termId = await resolveInvoiceTermId(invoice, conn);
  if (!termId) return null;
  const hasTable = await optionalRead(conn, (database) => database.schema.hasTable('annual_prepay_terms'), false);
  if (!hasTable) return null;
  const coverageCols = await annualPrepayCoverageCols(conn);
  const term = await optionalRead(conn, (database) => database('annual_prepay_terms')
    .where({ id: termId }).first(
      'id', 'customer_id', 'status', 'renewal_decision', 'plan_label', 'monthly_rate', 'prepay_amount',
      'term_start', 'term_end',
      ...coverageCols,
    ), null);
  if (!term) return null;
  const prepayAmount = numberOrNull(term.prepay_amount);
  const coverageActive = coverageStillActive(term);
  const paidWindow = await windowIfPaidToday(term, conn);
  const termEnd = (customerDocument && paidWindow?.end) || term.term_end;
  return {
    id: term.id,
    status: term.status,
    renewalDecision: term.renewal_decision || null,
    coverageActive,
    planLabel: term.plan_label || null,
    monthlyRate: numberOrNull(term.monthly_rate),
    prepayAmount,
    termStart: term.term_start,
    termEnd,
    coverageMonths: coverageMonths(term.term_start, termEnd),
    coverageServiceType: term.coverage_service_type || null,
    coverageVisitCount: numberOrNull(term.coverage_visit_count),
    coverageCadence: term.coverage_cadence || null,
    coverageVisits: coverageActive
      ? buildCoverageVisits(term, prepayAmount, { ...(await roundAnchorOptionsForDisplay(term, invoice, conn)), paidWindow })
      : [],
    setupFeeWaived: annualPrepaySetupFeeWaived(invoice),
  };
}

module.exports = {
  loadInvoiceAnnualPrepay,
  resolveInvoiceTermId,
  annualPrepaySetupFeeWaived,
  coverageMonths,
  buildPrepayCoverageSummary,
  buildCoverageVisits,
  monthYearLabel,
};
