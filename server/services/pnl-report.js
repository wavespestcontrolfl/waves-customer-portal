/**
 * P&L Report Builder — the single source of truth for the management P&L.
 *
 * Serves GET /api/admin/tax/pnl, GET /api/admin/tax/export/pnl, and the
 * tax-package ZIP so the on-screen P&L and every exported P&L are the SAME
 * numbers. Before this module, each of the three computed its own P&L and
 * all three disagreed — and the on-screen one was all zeros in production
 * because its queries referenced columns/tables that don't exist
 * (payments.type, payments.status='completed', revenue_daily,
 * time_entry_daily_summary.total_cost). 2026-07-20 financial-reporting audit.
 *
 * Data sources (verified against the live schema):
 *   revenue      — all recorded cash inflows for the window (payments
 *                  ledger + paid-Stripe-invoice gap rows + estimate-deposit
 *                  cash) MINUS refund/dispute balance transactions from
 *                  stripe_payout_transactions in the window they occurred.
 *                  The ledger fills via the GLOBAL balance-transaction sync
 *                  (stripe-banking syncBalanceTransactions — Stripe refuses
 *                  per-payout listing for manual payouts); coverage below
 *                  discloses when the sync hasn't yet passed the window end.
 *   labor        — NO imputed labor: the sole technician is the OWNER, and
 *                  an owner/sole-proprietor's own labor is not a deductible
 *                  expense. Real payroll/contract-labor spend flows through
 *                  expense categories like every other paid cost.
 *                  GATE_PNL_PAY_RUN_WAGES on (census M11): W-2 wages and
 *                  employer payroll taxes come from FINALIZED pay runs
 *                  (pay-run-books.js, by pay date) as the labor line, and the
 *                  bank payroll payments in the "Payroll (counted from pay
 *                  runs)" category are left out of opex so nothing counts
 *                  twice; a `payroll` block discloses the figures. Off = the
 *                  labor line is 0 and no `payroll` key, as before. The
 *                  job-costing helpers (rateAsOf/costLaborByDay) remain
 *                  exported for management surfaces and the informational
 *                  time-tracking CSV.
 *   materials    — expenses in the COGS categories.
 *   opex         — every other expense INCLUDING uncategorized ones (the old
 *                  whereNotIn(name) dropped NULL-category rows entirely — in
 *                  prod that was 137/137 expenses), PLUS synced Stripe
 *                  processing fees as their own category (revenue is gross
 *                  charges; never hand-enter Stripe fees in expenses or
 *                  they'd double-count).
 *   mileage      — mileage_log.deduction_amount in the window.
 *   depreciation — per asset: §179/bonus recognize in full in the in-service
 *                  year; MACRS uses the year-varying half-year schedule
 *                  (Pub 946) x business_use_pct; straight-line uses
 *                  annual_depreciation. All prorated by window days (same
 *                  proration everywhere, including the tax package).
 *
 * VEHICLE (Schedule C line 9) — the P&L computes the ACTUAL-EXPENSES basis
 * ONLY: it deducts every recorded cost and NEVER the standard mileage rate.
 * Standard mileage and actual expenses are mutually exclusive on line 9, and
 * computing the standard-mileage basis would require removing ALL actual
 * vehicle costs — but those are spread across shared categories (auto
 * insurance under Insurance, van upkeep under Repairs & Maintenance, tags
 * under Taxes & Licenses) that can't be isolated from non-vehicle costs
 * without per-line attribution the data model doesn't have. Counting the rate
 * beside them would double-deduct, so the P&L never does.
 *
 * The mileage figure is always EXCLUDED from the total and DISCLOSED
 * (vehicleDeduction.standardMileageComputed) for the operator/CPA to apply
 * manually IN PLACE OF the actual vehicle costs if they elect the standard
 * method. company_financials.vehicle_deduction_method and the barred flag
 * drive that DISCLOSURE only — never the computation:
 *   'actual_expenses' / NULL — actual basis, no extra note.
 *   'standard_mileage'       — actual basis + a note that the P&L reflects
 *                              actual costs and the disclosed mileage must be
 *                              applied manually instead.
 *   MACRS/§179 vehicle held  — a stronger note: standard mileage is barred
 *                              outright (Pub 463), so actual is the only option.
 * Never overstates: the dangerous direction (rate + untracked actual costs) is
 * structurally impossible because the rate is never added here.
 *
 * assemblePnl() is pure (no I/O) and unit-tested; buildPnlReport() runs the
 * queries and feeds it.
 */

const { etParts, etDateString } = require('../utils/datetime-et');
const { pnlPayRunWagesLive } = require('../config/feature-gates');
const { payRunTotals, leaveOutPayRunCategory, bankLinesLeftOut } = require('./pay-run-books');
const { applyGenuineStripeGapFilter, gapRemainingDueSql } = require('./accounting/stripe-gap-guard');

// GATE_PNL_PAY_RUN_WAGES, read at call time. Guarded so a suite that mocks
// feature-gates without this reader keeps today's behavior.
const payRunWagesOn = () => typeof pnlPayRunWagesLive === 'function' && pnlPayRunWagesLive();

const COGS_CATEGORIES = ['Supplies', 'Materials', 'Cost of Goods Sold', 'Chemicals'];
const VEHICLE_METHODS = ['standard_mileage', 'actual_expenses'];
// Depreciation methods that disqualify a vehicle from the standard mileage
// rate for the rest of its life (Pub 463).
const MILEAGE_BARRING_METHODS = ['MACRS', 'section_179', 'bonus_100'];
const DEFAULT_LOADED_LABOR_RATE = 35; // matches job-costing.js fallback

const pad2 = (n) => String(n).padStart(2, '0');
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Resolve a named period to ET calendar date strings. Ported verbatim from the
 * /pnl route so /pnl and /export/pnl resolve identical windows (the export's
 * old inline fallback ignored `period` and always exported YTD).
 * Returns { startDate, endDate } or null when a custom period is incomplete.
 */
function getPeriodRange(period, { start_date, end_date } = {}, now = new Date()) {
  const et = etParts(now);
  let startDate;
  let endDate;
  switch (period) {
    case 'monthly':
    case 'mtd':
      startDate = `${et.year}-${pad2(et.month)}-01`;
      endDate = etDateString(now);
      break;
    case 'last_month': {
      const lmMonth = et.month === 1 ? 12 : et.month - 1;
      const lmYear = et.month === 1 ? et.year - 1 : et.year;
      startDate = `${lmYear}-${pad2(lmMonth)}-01`;
      const lmEnd = new Date(Date.UTC(et.year, et.month - 1, 0, 12, 0, 0));
      const lmEndP = etParts(lmEnd);
      endDate = `${lmEndP.year}-${pad2(lmEndP.month)}-${pad2(lmEndP.day)}`;
      break;
    }
    case 'quarterly': {
      const qMonth = Math.floor((et.month - 1) / 3) * 3 + 1;
      startDate = `${et.year}-${pad2(qMonth)}-01`;
      endDate = etDateString(now);
      break;
    }
    case 'ytd':
      startDate = `${et.year}-01-01`;
      endDate = etDateString(now);
      break;
    case 'annual':
    case 'last_year':
      startDate = `${et.year - 1}-01-01`;
      endDate = `${et.year - 1}-12-31`;
      break;
    case 'custom':
      startDate = start_date;
      endDate = end_date;
      break;
    default:
      startDate = `${et.year}-${pad2(et.month)}-01`;
      endDate = etDateString(now);
  }
  if (!startDate || !endDate) return null;
  return { startDate, endDate };
}

function daysInYear(y) {
  return ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 366 : 365;
}

// MACRS depreciation percentages (200% declining balance, HALF-YEAR
// convention already baked in — that's why year 1 is 20% not 40% for 5-year).
// Keyed by IRS recovery class. Percentages are of the ORIGINAL cost basis and
// sum to 100%. Source: IRS Pub 946, Table A-1 (GDS half-year). Add a class
// here only against that authoritative table.
const MACRS_HALF_YEAR = {
  '3-year': [0.3333, 0.4445, 0.1481, 0.0741],
  '5-year': [0.20, 0.32, 0.192, 0.1152, 0.1152, 0.0576],
  '7-year': [0.1429, 0.2449, 0.1749, 0.1249, 0.0893, 0.0892, 0.0893, 0.0446],
};

// The MACRS deduction for ONE calendar year: basis x the class percentage for
// that recovery year (1-indexed). Returns 0 outside the schedule (before the
// in-service year or after the asset is fully recovered). The half-year
// convention means the in-service year gets the full year-1 percentage
// regardless of the in-service DATE within that year — never day-prorate it.
function macrsYearAmount(irsClass, basis, inServiceYear, calendarYear) {
  const table = MACRS_HALF_YEAR[String(irsClass || '').trim()];
  if (!table || !(basis > 0) || !inServiceYear) return 0;
  const idx = calendarYear - inServiceYear; // 0-indexed recovery year
  if (idx < 0 || idx >= table.length) return 0;
  return basis * table[idx];
}

// Business-use fraction (listed property like vehicles): clamp to [0,1],
// default 100% when unset. Non-vehicle MACRS assets are 100% business use.
function businessUseFraction(v) {
  if (v == null) return 1;
  const pct = parseFloat(v);
  if (!Number.isFinite(pct)) return 1;
  return Math.min(1, Math.max(0, pct / 100));
}

// Date-ish (string or node-postgres DATE cell) → UTC-midnight Date, so day
// arithmetic below is zone-independent.
function toUTCDay(v) {
  const s = dateCellStr(v);
  return s ? new Date(`${s}T00:00:00Z`) : null;
}

/**
 * ONE asset's depreciation prorated to the window: from
 * placed_in_service_date through disposal_date (when disposed), clamped to
 * the period, sliced per CALENDAR YEAR so each slice divides by that year's
 * actual day count — a full leap year yields exactly the annual amount
 * (a flat /365 paid 366/365ths of it). Pure. Handles three methods:
 * §179/bonus (whole cost in the in-service year), MACRS (year-varying
 * half-year schedule x business_use_pct — see below), and straight-line
 * (annual_depreciation). Disposal CAPS the window rather than excluding the
 * asset — filtering disposed assets out silently deleted their depreciation
 * from every historical P&L. MACRS specifics: depreciates only the basis
 * REMAINING after any §179/bonus (or the two double-count); FAILS CLOSED
 * (returns 0) for listed property at ≤50% business use, which requires ADS
 * straight-line + possible recapture (Pub 946) — a CPA case, not GDS; and a
 * report window ending before the in-service date contributes nothing.
 * NOT modeled: the MACRS disposal-year half-convention (a CPA adjustment on
 * sale; the sole vehicle is not disposed).
 */
function prorateAssetDepreciation(asset, startDate, endDate) {
  const periodStart = toUTCDay(startDate);
  const periodEnd = toUTCDay(endDate);
  if (!periodStart || !periodEnd) return 0;
  const inService = toUTCDay(asset?.placed_in_service_date) || toUTCDay(asset?.purchase_date);
  const disposed = toUTCDay(asset?.disposal_date);
  let total = 0;

  // Listed property (vehicles) used ≤50% for business is disqualified from
  // §179 AND GDS declining-balance MACRS (Pub 946 → ADS straight-line +
  // possible recapture). The guard is applied ONLY to those two paths below,
  // NOT globally: a CPA-entered annual_depreciation (their ADS/straight-line
  // figure) must still flow through even at low business use. business_use_pct
  // defaults 100 (unset → 1.0), so only an explicitly-lowered asset is gated.
  //
  // SCOPE — business_use_pct is a SINGLE current rate applied to every recovery
  // year (the sole service vehicle is a stable 100% business use). A vehicle
  // whose business use CHANGES mid-life needs per-year rates + ADS/recapture
  // from the year it drops ≤50% — a CPA per-year treatment this single-value
  // model doesn't track; editing the value re-states prior computed years,
  // which is why the CPA-facing figures are advisory until reviewed.
  const bizUse = businessUseFraction(asset?.business_use_pct);
  // The ≤50% → ADS rule is a LISTED-PROPERTY (vehicle) restriction (§280F).
  // A non-listed MACRS asset at low business use still depreciates its business
  // share under GDS. §179 requires >50% business use for ALL property. A VEHICLE
  // also needs its business use CONFIRMED — otherwise the 100% column default is
  // an unverified guess, so depreciation fails closed until confirmed (never
  // overstates on a default).
  // A VEHICLE is ready to depreciate only when its business use is CONFIRMED
  // AND it's confirmed EXEMPT from the §280F passenger-auto limits (heavy
  // vehicle) — otherwise the capped-auto schedule is a CPA calc, so fail closed.
  const isListed = String(asset?.asset_category || '') === 'vehicle';
  const confirmed = !isListed
    || (asset?.business_use_confirmed === true && asset?.luxury_auto_exempt === true);
  const s179Gate = confirmed && bizUse > 0.5;                 // §179: >50% (all) + confirmed (vehicles)
  const macrsGdsGate = confirmed && (!isListed || bizUse > 0.5); // GDS: listed ≤50% → ADS; vehicles need confirm

  // Business basis: cost scaled by business use. §179/bonus and MACRS both work
  // off this (can't deduct the personal-use portion).
  const cost = parseFloat(asset?.purchase_cost || 0) || 0;
  const businessBasis = cost * bizUse;

  // Immediate expensing (§179 / 100% bonus): the WHOLE deduction is recognized
  // in the placed-in-service year — never day-prorated. (annual NULL, so
  // filtering on the annual field alone silently dropped it from the P&L / CPA
  // package.) CAPPED at the business basis, so a partial-use vehicle (or the
  // purchase-cost fallback when no explicit amount is entered) can't deduct
  // more than its business share.
  const method = String(asset?.depreciation_method || '');
  // §179's >50% requirement is broad (all property); the special/bonus
  // allowance's >50% requirement is LISTED-property only, like GDS. So gate
  // bonus by the listed rule and §179 by the broad rule.
  const isImmediate = method === 'section_179' || method === 'bonus_100' || asset?.section_179_elected;
  const immediateGate = method === 'bonus_100' ? macrsGdsGate : s179Gate;
  const s179Eligible = isImmediate && immediateGate;
  const s179Elected = s179Eligible ? (parseFloat(asset?.section_179_amount ?? cost) || 0) : 0;
  // Cap at the business basis ONLY when a cost basis is known — a CPA-entered
  // amount without a recorded purchase_cost is trusted as its own basis.
  const s179Immediate = businessBasis > 0 ? Math.min(s179Elected, businessBasis) : s179Elected;
  if (s179Immediate > 0 && inService && inService >= periodStart && inService <= periodEnd) {
    total += s179Immediate;
  }

  // MACRS is handled ENTIRELY here — a MACRS asset never falls through to the
  // straight-line annual_depreciation path (a stale value must not leak in).
  // Year-varying declining balance on the BUSINESS basis remaining after §179:
  // business basis = cost × business-use%, THEN minus §179. Any ineligible or
  // unsupported case (≤50% use, unknown class, non-half-year convention) FAILS
  // CLOSED at the current `total` (just the §179, which is 0 when ineligible).
  if (method === 'MACRS') {
    if (!macrsGdsGate) return total;                                     // listed ≤50% → ADS/CPA
    if (!MACRS_HALF_YEAR[String(asset?.irs_class || '').trim()]) return total; // unknown class
    // The mid-quarter convention is mandatory when >40% of the YEAR's aggregate
    // basis is placed in service in Q4 — a cross-asset determination made in
    // buildPnlReport, which sets the convention on those assets. Only half-year
    // is computed; anything else fails closed for CPA rather than mis-computing.
    const convention = String(asset?.depreciation_convention || 'half_year');
    if (convention !== 'half_year') return total;
    const macrsBasis = Math.max(0, businessBasis - s179Immediate);
    const inSvcYear = inService ? inService.getUTCFullYear() : null;
    const disposalYear = disposed ? disposed.getUTCFullYear() : null;
    // Property placed in service AND disposed in the SAME tax year is not
    // depreciable under MACRS at all — no deduction on this path.
    if (disposalYear != null && disposalYear === inSvcYear) return total;
    if (macrsBasis > 0 && inSvcYear && inService) {
      for (let y = periodStart.getUTCFullYear(); y <= periodEnd.getUTCFullYear(); y++) {
        if (disposalYear != null && y > disposalYear) continue; // nothing after disposal
        let yearAmount = macrsYearAmount(asset.irs_class, macrsBasis, inSvcYear, y);
        // Disposal YEAR: the half-year disposition convention takes HALF the
        // year's scheduled amount (not an arbitrary day fraction). Recapture on
        // any gain is separate and remains a CPA adjustment on the sale.
        if (disposalYear != null && y === disposalYear) yearAmount *= 0.5;
        if (yearAmount <= 0) continue;
        // Attribute across the asset's coverage in year y — in-service date (or
        // Jan 1 for later years) through year-end, but CAPPED at the disposal
        // date in the disposal year so a post-disposal quarter gets nothing —
        // prorated by the report window's overlap. A full-year window keeps the
        // whole convention amount; windows before in-service or after disposal
        // get zero.
        const yStart = new Date(Date.UTC(y, 0, 1));
        const yEnd = new Date(Date.UTC(y, 11, 31));
        const covStart = inService > yStart ? inService : yStart;
        const covEnd = (disposalYear === y && disposed) ? disposed : yEnd;
        if (covStart > covEnd) continue;
        const covDays = (covEnd - covStart) / 86400000 + 1;
        const ovStart = periodStart > covStart ? periodStart : covStart;
        const ovEnd = periodEnd < covEnd ? periodEnd : covEnd;
        if (ovStart > ovEnd) continue;
        const ovDays = (ovEnd - ovStart) / 86400000 + 1;
        total += yearAmount * (ovDays / covDays);
      }
    }
    return total; // MACRS handled — don't also read annual_depreciation
  }

  const annual = parseFloat(asset?.annual_depreciation || 0);
  if (!annual) return total;
  const effStart = inService && inService > periodStart ? inService : periodStart;
  const effEnd = disposed && disposed < periodEnd ? disposed : periodEnd;
  if (effStart > effEnd) return total;
  for (let y = effStart.getUTCFullYear(); y <= effEnd.getUTCFullYear(); y++) {
    const yStart = new Date(Date.UTC(y, 0, 1));
    const yEnd = new Date(Date.UTC(y, 11, 31));
    const s = effStart > yStart ? effStart : yStart;
    const e = effEnd < yEnd ? effEnd : yEnd;
    const days = (e - s) / 86400000 + 1;
    if (days > 0) total += annual * (days / daysInYear(y));
  }
  return total;
}

// Detect MACRS mid-quarter years and mark the MACRS assets in them so
// prorateAssetDepreciation FAILS CLOSED (only half-year is computed). The
// mid-quarter convention is mandatory when >40% of a year's aggregate MACRS
// depreciable basis is placed in service in Q4 (Oct–Dec). The aggregate basis
// INCLUDES bonus (special-allowance) property — it participates in the test at
// its basis after §179 but before bonus — even though bonus is expensed
// immediately (so only MACRS-scheduled assets are marked). Returns a shallow-
// cloned list; already-set non-half_year conventions are preserved. Pure.
function annotateMidQuarter(assets) {
  const byYear = new Map(); // year → { total, q4 }
  for (const a of assets || []) {
    const m = String(a?.depreciation_method || '');
    if (m !== 'MACRS' && m !== 'bonus_100') continue; // §179 property is excluded
    const d = toUTCDay(a?.placed_in_service_date) || toUTCDay(a?.purchase_date);
    if (!d) continue;
    const y = d.getUTCFullYear();
    // Same-year in-service+disposal property is not depreciable and is excluded
    // from the mid-quarter basis test (Pub 946).
    const disp = toUTCDay(a?.disposal_date);
    if (disp && disp.getUTCFullYear() === y) continue;
    // Business-use-adjusted basis after §179, BEFORE bonus — the same basis the
    // mid-quarter test uses, so the 40%-in-Q4 fraction can't be skewed.
    const s179 = a?.section_179_elected ? (parseFloat(a?.section_179_amount ?? a?.purchase_cost) || 0) : 0;
    const basis = Math.max(0, (parseFloat(a?.purchase_cost || 0) || 0) * businessUseFraction(a?.business_use_pct) - s179);
    if (basis <= 0) continue;
    const rec = byYear.get(y) || { total: 0, q4: 0 };
    rec.total += basis;
    if (d.getUTCMonth() >= 9) rec.q4 += basis; // Oct(9)–Dec(11)
    byYear.set(y, rec);
  }
  const midQuarterYears = new Set();
  for (const [y, rec] of byYear) if (rec.total > 0 && rec.q4 > 0.4 * rec.total) midQuarterYears.add(y);
  if (!midQuarterYears.size) return assets || [];
  return (assets || []).map((a) => {
    if (String(a?.depreciation_method || '') !== 'MACRS') return a;
    const d = toUTCDay(a?.placed_in_service_date) || toUTCDay(a?.purchase_date);
    return d && midQuarterYears.has(d.getUTCFullYear())
      ? { ...a, depreciation_convention: 'mid_quarter' } // fail closed → CPA
      : a;
  });
}

// True when an asset's regular depreciation FAILS CLOSED to $0 for THIS window
// while it would otherwise contribute — covering EVERY method that can fail
// closed: MACRS (mid-quarter, unknown class, listed ≤50% use, or an unconfirmed
// vehicle) AND immediate §179/bonus (ineligible ≤50% or an unconfirmed
// vehicle). Used to decide whether the depreciation total is FINAL. Pure.
function isDepreciationUncomputed(asset, startDate, endDate) {
  const method = String(asset?.depreciation_method || '');
  const isMacrs = method === 'MACRS';
  const isImmediate = method === 'section_179' || method === 'bonus_100' || asset?.section_179_elected;
  if (!isMacrs && !isImmediate) return false;
  const periodStart = toUTCDay(startDate);
  const periodEnd = toUTCDay(endDate);
  const inService = toUTCDay(asset?.placed_in_service_date) || toUTCDay(asset?.purchase_date);
  if (!periodStart || !periodEnd || !inService) return false;
  if (inService > periodEnd) return false;                       // not yet in service
  const disposed = toUTCDay(asset?.disposal_date);
  if (disposed && disposed < periodStart) return false;          // disposed before window
  const inSvcYear = inService.getUTCFullYear();
  if (disposed && disposed.getUTCFullYear() === inSvcYear) return false; // same-year: not depreciable, computes 0 correctly
  const isListed = String(asset?.asset_category || '') === 'vehicle';
  const confirmed = !isListed
    || (asset?.business_use_confirmed === true && asset?.luxury_auto_exempt === true);
  const bizUse = businessUseFraction(asset?.business_use_pct);

  // Immediate §179/bonus is recognized ONLY in the in-service year — flag it
  // only when that year is in the window and its gate fails (mirrors the gates
  // in prorateAssetDepreciation: §179 needs >50% for all property; bonus's
  // >50% is listed-only; a vehicle also needs confirmation).
  if (isImmediate && !isMacrs) {
    if (inSvcYear < periodStart.getUTCFullYear() || inSvcYear > periodEnd.getUTCFullYear()) return false;
    const gatePasses = method === 'bonus_100'
      ? confirmed && (!isListed || bizUse > 0.5)
      : confirmed && bizUse > 0.5;
    return !gatePasses;
  }

  const cls = String(asset?.irs_class || '').trim();
  const known = !!MACRS_HALF_YEAR[cls];
  const failsClosed = String(asset?.depreciation_convention || 'half_year') !== 'half_year'
    || !known || !confirmed || (isListed && bizUse <= 0.5);
  if (!failsClosed) return false;
  // Past the recovery period a known-class asset legitimately computes 0.
  if (known && periodStart.getUTCFullYear() > inSvcYear + MACRS_HALF_YEAR[cls].length - 1) return false;
  return true;
}

/** Sum of prorateAssetDepreciation over the asset list. Pure. */
function prorateDepreciation(assets, startDate, endDate) {
  let total = 0;
  for (const a of assets || []) total += prorateAssetDepreciation(a, startDate, endDate);
  return round2(total);
}

/**
 * Pure assembly of the P&L response shape from pre-queried inputs.
 * opexRows: [{ category, irs_line, total }] where category may be null
 * (uncategorized — grouped under 'Uncategorized', never dropped).
 */
function assemblePnl({
  serviceRevenue = 0,
  otherRevenue = 0,
  salesTaxCollected = 0,
  laborCost = 0,
  materialsCost = 0,
  cogsNonDeductible = 0,
  opexRows = [],
  processingFees = 0,
  mileageDeduction = 0,
  depreciationTotal = 0,
  vehicleMethod = null,
  vehicleMileageBarred = false,
} = {}) {
  const revenue = round2(serviceRevenue);
  const other = round2(otherRevenue);
  const labor = round2(laborCost);
  const materials = round2(materialsCost);

  // ── Schedule C line 9 (vehicle): the P&L computes the ACTUAL-EXPENSES basis
  // ONLY — it deducts every recorded cost and NEVER the standard mileage rate.
  // Standard mileage would require removing all actual vehicle costs, but those
  // are spread across shared categories (auto insurance under Insurance, van
  // upkeep under Repairs & Maintenance, tags under Taxes & Licenses) that can't
  // be isolated from non-vehicle costs — so counting the rate beside them would
  // double-deduct. The mileage figure is therefore always EXCLUDED here and
  // DISCLOSED (vehicleDeduction.standardMileageComputed) for the operator/CPA
  // to apply manually IN PLACE OF the actual vehicle costs if they elect the
  // standard method. `method` and the barred flag drive that disclosure only.
  const method = VEHICLE_METHODS.includes(vehicleMethod) ? vehicleMethod : null;
  const rawMileage = round2(Number(mileageDeduction) || 0);
  const countedMileage = 0; // never auto-applied — see note above

  const byCategory = new Map();
  // book-to-tax adjustment (e.g. 50% meals) — seed with the COGS portion.
  let nonDeductibleExpenses = round2(Number(cogsNonDeductible) || 0);
  for (const row of opexRows) {
    const name = row.category || 'Uncategorized';
    const prev = byCategory.get(name) || { name, irsLine: row.irs_line || null, amount: 0 };
    prev.amount = round2(prev.amount + (parseFloat(row.total) || 0));
    byCategory.set(name, prev);
    nonDeductibleExpenses = round2(nonDeductibleExpenses + (parseFloat(row.non_deductible) || 0));
  }
  // Merchant processing fees from the synced Stripe ledger — revenue above is
  // gross charges (incl. card surcharges), so without this line netIncome
  // overstates by every synced fee. Rendered as its own opex category. NOTE:
  // if fees are ever ALSO logged manually in `expenses`, that would
  // double-count — the ledger is the source of truth; don't hand-enter them.
  const fees = round2(processingFees);
  if (fees !== 0) {
    byCategory.set('Stripe Processing Fees (synced)', {
      name: 'Stripe Processing Fees (synced)', irsLine: null, amount: fees,
    });
  }
  const opexCategories = Array.from(byCategory.values()).sort((a, b) => b.amount - a.amount);
  const opexTotal = round2(opexCategories.reduce((s, c) => s + c.amount, 0));

  const totalRevenue = round2(revenue + other);
  const cogsTotal = round2(labor + materials);
  const grossProfit = round2(totalRevenue - cogsTotal);
  // Full depreciation always flows (actual-expenses basis). Under a standard-
  // mileage election a vehicle's depreciation would be embedded in the rate
  // instead, but since the P&L never applies that rate here, keeping the
  // vehicle's actual depreciation is consistent — the mileage figure the
  // operator would use instead is disclosed below.
  const countedDepreciation = round2(Number(depreciationTotal) || 0);
  const deductionsTotal = round2(countedMileage + countedDepreciation);
  const netIncome = round2(grossProfit - opexTotal - deductionsTotal);

  return {
    // salesTaxCollected is DISCLOSURE ONLY — already excluded from
    // serviceRevenue by the caller (liability, not income).
    revenue: {
      serviceRevenue: revenue, otherRevenue: other, total: totalRevenue,
      salesTaxCollected: round2(Number(salesTaxCollected) || 0),
    },
    cogs: { labor, materials, total: cogsTotal },
    grossProfit,
    grossMargin: totalRevenue > 0 ? grossProfit / totalRevenue : 0,
    operatingExpenses: { categories: opexCategories, total: opexTotal },
    deductions: {
      mileage: countedMileage,             // always 0 — see note
      depreciation: countedDepreciation,
      total: deductionsTotal,
    },
    // The P&L is on the actual-expenses basis. Always disclose the standard
    // mileage figure that was NOT applied, so it's visible, never silently
    // missing. buildPnlReport attaches a methodConflict note when the operator
    // elected standard mileage (and, more strongly, when a MACRS/§179 vehicle
    // bars it outright).
    vehicleDeduction: {
      method,                       // null = unelected
      elected: method !== null,
      basis: 'actual_expenses',     // the only basis the P&L can compute cleanly
      barred: method === 'standard_mileage' && vehicleMileageBarred,
      countedMileage,               // 0
      standardMileageComputed: rawMileage, // disclosed for manual/CPA use
    },
    netIncome,
    netMargin: totalRevenue > 0 ? netIncome / totalRevenue : 0,
    // Book-to-tax bridge: the P&L above is BOOK (actual spend). Taxable income
    // adds back the non-deductible portion of expenses (e.g. the disallowed
    // 50% of business meals), so it's ≥ book net income. Exposed separately so
    // the accounting figures stay true to actual spend.
    taxAdjustments: {
      nonDeductibleExpenses: round2(nonDeductibleExpenses),
      taxableNetIncome: round2(netIncome + nonDeductibleExpenses),
    },
  };
}

/**
 * Degrade to a fallback ONLY when the source table doesn't exist (Postgres
 * 42P01 undefined_table — dev environments behind on migrations). Every other
 * failure (connection, permission, bad column, syntax) PROPAGATES: the old
 * blanket catches turned exactly those errors into a plausible all-zero
 * report for months, which is the failure mode this module exists to kill.
 */
function missingTableOnly(fallback) {
  return (err) => {
    if (err && err.code === '42P01') return fallback;
    throw err;
  };
}

/**
 * Run the P&L queries for [startDate, endDate] (inclusive ET calendar dates)
 * and assemble the report. Every source column verified against the live
 * schema 2026-07-20. Individual sources still degrade to zero on a missing
 * TABLE (dev environments), but every other error propagates to the caller.
 */
/**
 * Cash received in the window minus cash refunded in the window.
 *
 * Received — every cash inflow the portal records, so the refund side below
 * can never subtract money that was never counted:
 *   1. payments rows (payment_date, an ET-stamped DATE), at FULL amount and
 *      including rows later flipped to status='refunded' — the cash really
 *      arrived in that period; a status='paid'-only filter made
 *      fully-refunded payments vanish retroactively from their month.
 *   2. Paid-Stripe-invoice GAP rows — invoices paid via Stripe whose
 *      stripe_payment_intent_id has no matching payments row. Same query
 *      shape and credit_applied netting as the dashboard's
 *      paidRevenueTotal (admin-dashboard.js), so the two surfaces agree.
 *   3. Estimate-deposit cash (estimate_deposits.received_at) — deposits
 *      deliberately have NO payments row (estimate-deposits.js); cash in
 *      is face amount + card surcharge.
 * - Refunded: per-refund balance transactions from
 *   stripe_payout_transactions (type='refund'), each with its own Stripe
 *   occurrence timestamp bucketed to an ET calendar day. This is the only
 *   durable PER-REFUND ledger in the DB: payments.refund_amount is a
 *   cumulative stamp (one number can't allocate multiple partial refunds
 *   across periods) and payments.refunded_at is never written by the
 *   Stripe refund paths. It covers deposit refunds too — consistent,
 *   because deposit receipts are on the received side. Refund amounts are
 *   negative in balance transactions, hence SUM(-amount).
 *   Coverage caveat: rows exist once the payout containing the refund has
 *   been synced (POST /api/admin/banking/sync); an unsynced tail lags until
 *   the next sync, exactly like the Banking fees/payout views built on the
 *   same table.
 * Exported so /revenue/reconcile reports the same revenue basis.
 */
/**
 * Outflow classification is Stripe's canonical reporting_category — never
 * bare `type` ('adjustment' is an umbrella; 'refund' also covers
 * partial-capture reversals, whose receipt already reflects only the
 * captured amount and must not be re-subtracted).
 *   refund            — cash returned for a counted receipt (subtract)
 *   refund_failure    — bounced refund returning to the merchant (positive
 *                       amount; SUM(-amount) nets it back)
 *   dispute           — chargeback withdrawal on open (subtract)
 *   dispute_reversal  — dispute won, funds reinstated (adds back; lost =
 *                       no further row, stays subtracted)
 * Post-settlement ACH bank returns are matched separately by
 * type='payment_reversal' — that value is a balance-transaction TYPE with
 * no reporting_category of its own, so a category-only filter would miss
 * clawed-back ACH funds entirely. Explicitly NOT netted:
 * partial_capture_reversal, charge_failure, fee, payout, and every other
 * category or type.
 *
 * Failed-payment reversals never net, via TWO layers in
 * outflowTransactionsQuery: type='payment_failure_refund' is excluded
 * outright (non-card failure refunds aren't source-linked, so a
 * link-status guard alone can't catch them), and any outflow whose LINKED
 * payments row is status='failed' is excluded — its receipt was never
 * counted on the revenue side, so subtracting it would remove money that
 * was never added.
 */
const OUTFLOW_REPORTING_CATEGORIES = ['refund', 'refund_failure', 'dispute', 'dispute_reversal'];

/**
 * The outflow rows netted against revenue for [startDate, endDate] (ET
 * days). One query definition shared by the P&L netting and the tax
 * package's refunds.csv, so the export always reconciles to the report.
 */
function outflowTransactionsQuery(db, startDate, endDate) {
  return db('stripe_payout_transactions as spt')
    .leftJoin('payments as lp', 'spt.payment_id', 'lp.id')
    .where(function outflowClass() {
      this.whereIn('spt.reporting_category', OUTFLOW_REPORTING_CATEGORIES)
        // Post-settlement ACH bank returns: a TYPE with no canonical
        // reporting_category — see the classification contract above.
        .orWhere('spt.type', 'payment_reversal');
    })
    // A payment_failure_refund reverses a FAILED payment whose receipt was
    // never counted — categorically excluded by TYPE, because non-card
    // failure refunds aren't source-linked (payment_id null) and would slip
    // past the linked-status guard below.
    .whereNot('spt.type', 'payment_failure_refund')
    .where(function receiptWasCounted() {
      this.whereNull('lp.id').orWhereNot('lp.status', 'failed');
    })
    .whereRaw(
      "DATE(spt.created_at_stripe AT TIME ZONE 'America/New_York') BETWEEN ?::date AND ?::date",
      [startDate, endDate],
    );
}

async function paidRevenueForWindow(db, startDate, endDate) {
  const etWindow = (qb, column) => qb
    .whereRaw(`${column} >= ?::timestamp AT TIME ZONE 'America/New_York'`, [`${startDate}T00:00:00`])
    .whereRaw(`${column} < (?::timestamp + INTERVAL '1 day') AT TIME ZONE 'America/New_York'`, [`${endDate}T00:00:00`]);

  const [ledger, invoiceGaps, refundedGapReceipts, deposits, refunded] = await Promise.all([
    // Genuine receipts only: the full-refund webhook inserts a MARKER row
    // (metadata.source='invoice_refund', payment_date = the REFUND day) for
    // gap invoices so receipt PDFs/emails have something to read — that row
    // is not cash-in on its stamped date and is re-dated below instead.
    // 'disputed' stays a receipt: the cash arrived in this period; the
    // chargeback withdrawal is a dispute balance transaction netted in ITS
    // period (DISPUTE_TXN_TYPES) — excluding disputed rows here would erase
    // the original receipt retroactively.
    // Processor-aware refund accounting: Stripe-ledgered rows (processor
    // 'stripe' with a charge/PI id) stay GROSS — their refunds arrive as
    // balance transactions, netted in the refund's own period below. Rows
    // OUTSIDE Stripe's ledger (legacy imports, cash/check) have no balance
    // transaction ever, so their locally recorded refund_amount nets here,
    // in the receipt period. KNOWN LIMITATION: those rows carry no durable
    // refund date (refunded_at is never written), so refund-period
    // recognition is impossible without a cash-refund ledger that doesn't
    // exist — receipt-period netting is the only computable treatment and
    // can shift income across periods for a cross-period cash refund.
    // Zero such refund rows exist in prod at ship time.
    db('payments')
      .whereIn('status', ['paid', 'refunded', 'disputed'])
      .whereRaw("COALESCE(metadata->>'source', '') <> 'invoice_refund'")
      .whereBetween('payment_date', [startDate, endDate])
      .select(db.raw(`COALESCE(SUM(
        CASE WHEN processor = 'stripe' AND (stripe_charge_id IS NOT NULL OR stripe_payment_intent_id IS NOT NULL)
          THEN amount
          ELSE amount - COALESCE(refund_amount, 0)
        END
      )::text, '0') as total`))
      .first()
      .catch(missingTableOnly({ total: '0' })),
    // Paid-Stripe-invoice gap rows (no payments row for the PI) — same shape
    // and credit netting as the dashboard's paidRevenueTotal. Uses the shared
    // stripe-gap-guard so off-Stripe check/Zelle settlements with abandoned
    // PaymentIntent ids can never double-count revenue.
    etWindow(
      applyGenuineStripeGapFilter(db('invoices as i'), db, { alias: 'i', hasPayments: true }),
      'i.paid_at',
    )
      .select(db.raw(`COALESCE(SUM(${gapRemainingDueSql('i', { hasPayments: true })}), 0)::text as total`))
      .first()
      .catch(missingTableOnly({ total: '0' })),
    // FULLY refunded gap invoices: the invoice flips to 'refunded' (and its
    // credit_applied is zeroed), so the gap query above no longer sees the
    // original receipt. The marker's amount IS the cash actually charged —
    // recognize it in the period the invoice was PAID (falling back to the
    // marker's own date for pre-settlement refunds, where the refund ledger
    // nets it to zero in the same window — correct: no net cash moved).
    db('payments as m')
      .whereRaw("m.metadata->>'source' = 'invoice_refund'")
      .leftJoin('invoices as gi', 'gi.stripe_payment_intent_id', 'm.stripe_payment_intent_id')
      .whereRaw(
        "DATE(COALESCE(gi.paid_at AT TIME ZONE 'America/New_York', m.payment_date::timestamp)) BETWEEN ?::date AND ?::date",
        [startDate, endDate],
      )
      .select(db.raw("COALESCE(SUM(m.amount)::text, '0') as total"))
      .first()
      .catch(missingTableOnly({ total: '0' })),
    etWindow(
      db('estimate_deposits').whereNotNull('received_at'),
      'received_at',
    )
      .select(db.raw("COALESCE(SUM(amount + COALESCE(card_surcharge, 0))::text, '0') as total"))
      .first()
      .catch(missingTableOnly({ total: '0' })),
    // Every outflow against counted cash, in the period it occurred — see
    // OUTFLOW_REPORTING_CATEGORIES for the classification contract.
    outflowTransactionsQuery(db, startDate, endDate)
      .select(db.raw("COALESCE(SUM(-spt.amount)::text, '0') as total"))
      .first()
      .catch(missingTableOnly({ total: '0' })),
  ]);

  return round2(
    parseFloat(ledger?.total || 0)
    + parseFloat(invoiceGaps?.total || 0)
    + parseFloat(refundedGapReceipts?.total || 0)
    + parseFloat(deposits?.total || 0)
    - parseFloat(refunded?.total || 0),
  );
}

// The sums every sales-tax leg below selects: the tax, the taxable base it was
// charged on (subtotal less discount, as InvoiceService.create taxes it; a card
// surcharge sits in the total untaxed, so neither tax / rate nor total - tax is
// the base) and the county surtax part of the tax (the rate above Florida's 6%
// state rate). The DR-15 worksheet reads all three; the P&L reads the tax only.
const FL_STATE_SALES_TAX_RATE = 0.06;
const TAX_BASE_SQL = 'GREATEST(COALESCE(i.subtotal, 0) - COALESCE(i.discount_amount, 0), 0)';
const NO_TAX_LEG = { total: '0', base: '0', surtax: '0' };
function taxLegSums(db) {
  return [
    db.raw("COALESCE(SUM(i.tax_amount)::text, '0') as total"),
    db.raw(`COALESCE(SUM(${TAX_BASE_SQL})::text, '0') as base`),
    db.raw(`COALESCE(SUM(${TAX_BASE_SQL} * GREATEST(COALESCE(i.tax_rate, 0) - ${FL_STATE_SALES_TAX_RATE}, 0))::text, '0') as surtax`),
  ];
}

/**
 * NET sales tax liability recognized in [startDate, endDate] (ET days), as
 * { tax, taxable, surtax } (see taxLegSums), with the gross legs apart in
 * `collected` and `reversed`:
 * tax collected on invoices PAID in the window (by paid_at — receipt
 * period, stable across later refunds) MINUS tax reversed by invoices
 * FULLY refunded in the window (refund period — where the tax-inclusive
 * outflow nets revenue). Commercial invoices carry invoices.tax_amount
 * (TaxCalculator in invoice.js); the customer pays subtotal + tax, so every
 * receipt-based revenue figure includes it. It is a pass-through LIABILITY
 * (remitted on the DR-15), not income — callers subtract this from
 * paidRevenueForWindow and disclose it separately.
 *
 * KNOWN LIMITATION: PARTIAL refunds leave the invoice 'paid', so the full
 * tax_amount stays excluded from income even if part of the refunded cash
 * was tax (income slightly understated, never overstated) — invoices carry
 * no per-refund tax split, so refund-event proration isn't computable.
 *
 * KNOWN LIMITATION — SCOPE RULING (owner, 2026-08-24): attribution here is
 * derived from CURRENT invoice/payment state plus the durable dispute and
 * statement linkages below, NOT from an event-sourced tax ledger. Multi-hop
 * settlement cycles therefore mis-attribute across periods in rare shapes:
 * an invoice refunded and later RE-PAID (or a dispute later WON) returns to
 * 'paid', so the earlier reversal leg stops matching it and the replacement
 * receipt gets no fresh tax allocation; and the reversal date leans on
 * refund markers / refunded_at / updated_at rather than one immutable
 * refund clock. Every such cycle requires the payer-statements machinery or
 * a dispute-then-resettle sequence — the statements feature is DARK in prod
 * (GATE_PAYER_STATEMENTS off), and single-hop dispute/refund flows ARE
 * handled by the legs below. Building true event-sourced tax-period
 * attribution (per-receipt/per-outflow movements) is deliberately DEFERRED
 * to the payer-statements activation lane, where it is a flip
 * prerequisite; bolting it on here was ruled out as a redesign of money
 * code outside this PR's scope. YTD totals converge once a cycle settles —
 * only the intra-cycle month split is affected.
 */
async function salesTaxLegsForWindow(db, startDate, endDate) {
  const [collected, reversed, statementReversed] = await Promise.all([
    // Tax collected in the RECEIPT period. status IN ('paid','refunded') so a
    // later full refund can't retroactively rewrite the original period —
    // mirror of paidRevenueForWindow keeping the gross receipt there. NULL
    // paid_at falls back to the linked payment's ORIGINAL receipt date
    // (codex r4 P1): the combined-charge full-refund webhook CLEARS each
    // linked invoice's paid_at, so an updated_at fallback moved the tax
    // collection into the refund period — cancelling the reversal there and
    // leaving the original-period P&L to classify the tax as service
    // revenue. Refund-marker rows are excluded so their (refund-time)
    // payment_date can never be the stamp; updated_at remains the last
    // resort for legacy manual rows with no payment linkage, so a paid,
    // taxed invoice is never silently counted as income.
    db('invoices as i')
      .where('i.tax_amount', '>', 0)
      .where(function collectedStatus() {
        // Status OR a real receipt in the payment ledger (r6-push P1): the
        // payer-statement dispute cascade reopens child invoices to 'draft'
        // and clears paid_at, but the original receipt payment rows remain —
        // without this leg the original period would reclassify that tax as
        // service income. The linkage is DURABLE (codex r5 P1): the
        // charge.dispute.created handler CLEARS the invoice's PI (keeping
        // metadata.dispute_invoice_id on the payment), and statement
        // children never carry the settlement PI at all (it lives on the
        // payments row's statement_id) — so PI equality alone would lose
        // both. (The refund-period add-back deliberately keys on
        // status='refunded' only: for a cascade-reopened invoice the
        // tax-inclusive outflow nets income DOWN in the refund period, so
        // omitting its add-back UNDERSTATES income there — the safe
        // direction — and no durable statement-refund stamp exists on the
        // invoice to key a precise add-back.)
        this.whereIn('i.status', ['paid', 'refunded'])
          .orWhereExists(function receiptExists() {
            this.select(db.raw('1')).from('payments as pr')
              .whereRaw(`(
               (i.stripe_payment_intent_id IS NOT NULL AND pr.stripe_payment_intent_id = i.stripe_payment_intent_id)
               OR pr.metadata->>'dispute_invoice_id' = i.id::text
               OR (i.payer_statement_id IS NOT NULL AND pr.statement_id = i.payer_statement_id)
             )
             AND COALESCE(pr.metadata->>'source', '') <> 'invoice_refund'
             AND pr.status IN ('paid', 'refunded', 'disputed')`);
          });
      })
      // The LEDGER receipt date buckets first (codex r5 P1): paid_at is
      // stamped at webhook-HANDLER time, so a success event delivered or
      // retried across an ET month boundary would put the gross revenue
      // (payment_date, Stripe-event-derived) in one month and this tax
      // exclusion in the next. Same durable linkage as the existence leg.
      .whereRaw(
        `DATE(COALESCE(
          (SELECT MIN(pr.payment_date)::timestamp FROM payments pr
             WHERE (
               (i.stripe_payment_intent_id IS NOT NULL AND pr.stripe_payment_intent_id = i.stripe_payment_intent_id)
               OR pr.metadata->>'dispute_invoice_id' = i.id::text
               OR (i.payer_statement_id IS NOT NULL AND pr.statement_id = i.payer_statement_id)
             )
             AND COALESCE(pr.metadata->>'source', '') <> 'invoice_refund'
             AND pr.status IN ('paid', 'refunded', 'disputed')),
          i.paid_at AT TIME ZONE 'America/New_York',
          i.updated_at AT TIME ZONE 'America/New_York'
        )) BETWEEN ?::date AND ?::date`,
        [startDate, endDate],
      )
      .select(taxLegSums(db))
      .first()
      .catch(missingTableOnly(NO_TAX_LEG)),
    // Tax REVERSED in the refund period. A fully refunded invoice's outflow
    // (tax-inclusive) is netted from revenue in the refund's period by
    // outflowTransactionsQuery, so the tax excluded at receipt must be added
    // back there or cumulative income understates by tax_amount. Refund date:
    // the full-refund MARKER row's payment_date (webhook-stamped, gap
    // invoices), else the linked refunded payment's refunded_at, else the
    // invoice's own updated_at (the flip to 'refunded' IS the refund event;
    // later writes to a refunded invoice are rare).
    db('invoices as i')
      .where('i.status', 'refunded')
      .where('i.tax_amount', '>', 0)
      .whereRaw(
        `DATE(COALESCE(
          (SELECT MAX(m.payment_date)::timestamp FROM payments m
             WHERE m.stripe_payment_intent_id = i.stripe_payment_intent_id
               AND m.metadata->>'source' = 'invoice_refund'),
          (SELECT MAX(p.refunded_at AT TIME ZONE 'America/New_York') FROM payments p
             WHERE p.stripe_payment_intent_id = i.stripe_payment_intent_id
               AND p.status = 'refunded'),
          i.updated_at AT TIME ZONE 'America/New_York'
        )) BETWEEN ?::date AND ?::date`,
        [startDate, endDate],
      )
      .select(taxLegSums(db))
      .first()
      .catch(missingTableOnly(NO_TAX_LEG)),
    // Tax REVERSED for dispute/cascade-REOPENED invoices (codex r5-push
    // P0 ×2): an ordinary charge dispute reopens its invoice to 'overdue'
    // (payment marked 'disputed', PI cleared but metadata.dispute_invoice_id
    // kept), and reverseStatementCascadeForDispute reopens statement
    // children to 'draft' — neither ever reads status 'refunded', yet the
    // collection leg keeps their receipt-period tax via the durable
    // payment linkage. Without this leg a fully reversed $107 receipt
    // carrying $7 tax nets the YTD revenue basis to -$7 instead of $0.
    // Reversal period = the linked payment's dispute/refund outflow in
    // stripe_payout_transactions — the SAME rows outflowTransactionsQuery
    // nets revenue with, so the add-back always lands in the outflow's
    // period; no outflow row yet = no reversal counted, matching the
    // revenue side exactly. Linkage mirrors the collection leg's.
    db('invoices as i')
      .where('i.tax_amount', '>', 0)
      .whereNotIn('i.status', ['paid', 'refunded'])
      .whereRaw(
        `EXISTS (
          SELECT 1 FROM payments pr
           WHERE (
               (i.stripe_payment_intent_id IS NOT NULL AND pr.stripe_payment_intent_id = i.stripe_payment_intent_id)
               OR pr.metadata->>'dispute_invoice_id' = i.id::text
               OR (i.payer_statement_id IS NOT NULL AND pr.statement_id = i.payer_statement_id)
             )
             AND COALESCE(pr.metadata->>'source', '') <> 'invoice_refund'
             AND pr.status IN ('paid', 'refunded', 'disputed'))`,
      )
      .whereRaw(
        `DATE((
          SELECT MAX(spt.created_at_stripe) FROM stripe_payout_transactions spt
            JOIN payments pd ON spt.payment_id = pd.id
           WHERE (
               (i.stripe_payment_intent_id IS NOT NULL AND pd.stripe_payment_intent_id = i.stripe_payment_intent_id)
               OR pd.metadata->>'dispute_invoice_id' = i.id::text
               OR (i.payer_statement_id IS NOT NULL AND pd.statement_id = i.payer_statement_id)
             )
             AND (spt.reporting_category IN ('refund', 'refund_failure', 'dispute', 'dispute_reversal')
                  OR spt.type = 'payment_reversal')
        ) AT TIME ZONE 'America/New_York') BETWEEN ?::date AND ?::date`,
        [startDate, endDate],
      )
      .select(taxLegSums(db))
      .first()
      .catch(missingTableOnly(NO_TAX_LEG)),
  ]);
  const leg = (key) => ({
    in: parseFloat(collected?.[key] || 0),
    out: parseFloat(reversed?.[key] || 0) + parseFloat(statementReversed?.[key] || 0),
  });
  const [tax, base, surtax] = ['total', 'base', 'surtax'].map(leg);
  return {
    tax: round2(tax.in - tax.out), taxable: round2(base.in - base.out), surtax: round2(surtax.in - surtax.out),
    // the gross legs: the DR-15 reports tax collected and refunded tax (line 6) apart
    collected: { tax: round2(tax.in), taxable: round2(base.in), surtax: round2(surtax.in) },
    reversed: { tax: round2(tax.out), taxable: round2(base.out), surtax: round2(surtax.out) },
  };
}

// The net sales tax alone (salesTaxLegsForWindow): what the P&L backs out of
// receipts and the quarterly estimate subtracts.
async function salesTaxCollectedForWindow(db, startDate, endDate) {
  return (await salesTaxLegsForWindow(db, startDate, endDate)).tax;
}

/**
 * 1040-ES quarterly payment from YTD figures. Pure.
 *
 * YTD net income is ANNUALIZED (÷ months elapsed at the quarter's end × 12)
 * before the annual liability is computed — the old code taxed the YTD
 * figure as if it were the full year, then took a quarter of it, so Q1 came
 * out ~4× low. The required cumulative payment through quarter N is N/4 of
 * the annual liability, less 1040-ES payments already made this year.
 * Owner-approved assumptions: flat 22% federal bracket, SE tax 15.3% on
 * 92.35% of net earnings, half of SE tax deducted before income tax; no
 * standard deduction or QBI. This is a calendar-quarter projection, NOT the
 * IRS Form 2210 annualized-income worksheet (periods ending Mar/May/Aug/Dec
 * with factors 4/2.4/1.5/1 and 22.5/45/67.5/90% required percentages) —
 * the response note says so, and the CPA applies the worksheet if elected.
 */
function buildQuarterlyEstimate({
  qNum, ytdRevenue = 0, ytdExpenses = 0, ytdDepreciation = 0, yearDepreciation = 0, priorPayments = 0, monthsElapsed: monthsIn,
} = {}) {
  const q = Math.min(4, Math.max(1, parseInt(qNum, 10) || 1));
  // Months of the year actually ELAPSED in the data window — for a finished
  // quarter that's q*3, but for the CURRENT quarter the caller passes the
  // as-of fraction (e.g. 7.8 in late August), because dividing August data
  // by 9 months would treat September as a zero-income month and understate
  // the annualized figure. Floored at 1 so a Jan-2nd view can't explode.
  const monthsElapsed = round2(Math.min(12, Math.max(1, Number(monthsIn) || q * 3)));
  const revenue = round2(Number(ytdRevenue) || 0);
  const expenses = round2((Number(ytdExpenses) || 0) + ytdDepreciation);
  const estimatedNetIncome = round2(Math.max(0, revenue - expenses));
  // Depreciation is a figure for the whole year (a §179 purchase is all of it at once), so it comes off after the months
  // are annualized: multiplied by 12/months, one purchase in January would wipe out the year's tax.
  const annualizedNet = round2(Math.max(0, ((revenue - (Number(ytdExpenses) || 0)) / monthsElapsed) * 12 - yearDepreciation));

  const seBase = annualizedNet * 0.9235;
  const seTax = round2(seBase * 0.153);
  const incomeTaxBase = Math.max(0, annualizedNet - (seTax * 0.5));
  const incomeTax = round2(incomeTaxBase * 0.22);
  const annualLiability = round2(seTax + incomeTax);
  const requiredCumulative = round2(annualLiability * (q / 4));
  const prior = round2(Math.max(0, Number(priorPayments) || 0));
  const quarterlyPayment = round2(Math.max(0, requiredCumulative - prior));

  return {
    ytdRevenue: revenue,
    ytdExpenses: expenses,
    estimatedNetIncome,
    monthsElapsed,
    annualizedNet,
    seTax,
    incomeTax,
    annualLiability,
    requiredCumulative,
    priorPaymentsCredited: prior,
    quarterlyPayment,
  };
}

// Synced Stripe fees for the window (ET days). All balance-transaction
// types: charge fees positive, refund fee-reversals negative — the sum
// is the net merchant cost. Same source the Banking cash-flow uses.
async function stripeFeesForWindow(db, startDate, endDate) {
  const row = await db('stripe_payout_transactions')
    .whereRaw(
      "DATE(created_at_stripe AT TIME ZONE 'America/New_York') BETWEEN ?::date AND ?::date",
      [startDate, endDate],
    )
    .select(db.raw("COALESCE(SUM(fee)::text, '0') as total"))
    .first()
    .catch(missingTableOnly({ total: '0' }));
  return parseFloat(row?.total || 0);
}

// Active assets, PLUS disposed ones — disposal caps the proration window
// (see prorateDepreciation) instead of deleting the asset's history.
// Rows merely deactivated (active=false, never disposed — archived /
// non-business) stay excluded, matching every other tax surface.
// Includes immediate-expensing assets (§179 / bonus — annual NULL):
// their whole deduction recognizes in the placed-in-service year. ALSO
// includes MACRS assets (annual NULL) — their year-varying schedule is
// computed in prorateAssetDepreciation; without this they showed $0.
function depreciableAssetRows(db) {
  return db('equipment_register')
    .where(function hasDeduction() {
      this.whereNotNull('annual_depreciation')
        .orWhere('section_179_elected', true)
        .orWhereIn('depreciation_method', ['section_179', 'bonus_100', 'MACRS']);
    })
    .where(function activeOrDisposed() {
      this.where('active', true)
        .orWhere('disposed', true)
        .orWhereNotNull('disposal_date');
    })
    .select(
      'name',
      'annual_depreciation', 'placed_in_service_date', 'purchase_date', 'disposal_date',
      'depreciation_method', 'section_179_elected', 'section_179_amount', 'purchase_cost',
      // Needed to split VEHICLE depreciation out under a standard-mileage
      // election — the rate already embeds a depreciation component, so
      // deducting a vehicle's MACRS/§179 beside it double-counts.
      'asset_category',
      // MACRS computation inputs: recovery class + listed-property business
      // use (vehicles) + confirmation flag + averaging convention. Schema
      // defaults: 100 / false / half_year.
      'irs_class', 'business_use_pct', 'business_use_confirmed',
      'luxury_auto_exempt', 'depreciation_convention',
    )
    .catch(missingTableOnly([]));
}

/**
 * Shared 1040-ES quarterly-estimate assembly — ONE implementation for the
 * Tax page route and the Intelligence Bar tax tool, so they can never
 * recommend different payments. YTD revenue = paidRevenueForWindow minus
 * net sales tax (same basis as the P&L); expenses = deductible amounts
 * (clamped), Stripe's synced fees and depreciation, as on the P&L; prior filed/paid 1040-ES rows credit the cumulative. `today`
 * (ET 'YYYY-MM-DD') caps the data window for an unfinished quarter and
 * drives the elapsed-months annualization.
 */
async function computeQuarterlyEstimate(db, { year, qNum, today }) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const startMonth = (qNum - 1) * 3;
  const startDate = `${year}-${pad2(startMonth + 1)}-01`;
  const qEndDay = new Date(Date.UTC(year, startMonth + 3, 0)).getUTCDate();
  const quarterEnd = `${year}-${pad2(startMonth + 3)}-${qEndDay}`;
  const ytdStart = `${year}-01-01`;

  // A wholly-future period has no data window at all (r6-push P1): capping
  // its end at "today" built an inverted future-Jan-1 → today range that
  // returned a plausible-looking $0 estimate. Refuse instead.
  if (today && today < startDate) {
    const err = new Error(`Q${qNum} ${year} has not started — an estimate for a future period would be $0 by construction. Select the current or a past quarter.`);
    err.statusCode = 400;
    err.status = 400;
    err.isOperational = true;
    throw err;
  }
  // Effective window end: never beyond "today" — querying into the future
  // adds nothing, and the elapsed-months figure must match the data window.
  const endDate = today && today < quarterEnd ? today : quarterEnd;
  let monthsElapsed = qNum * 3;
  if (endDate !== quarterEnd && endDate.startsWith(`${year}-`)) {
    const m = parseInt(endDate.slice(5, 7), 10);
    const d = parseInt(endDate.slice(8, 10), 10);
    const daysInMonth = new Date(Date.UTC(year, m, 0)).getUTCDate();
    monthsElapsed = (m - 1) + (d / daysInMonth);
  }

  // GATE_PNL_PAY_RUN_WAGES on: rows in the "Payroll (counted from pay runs)"
  // category are left out (uncategorized rows stay) and the year-to-date wages and
  // employer payroll taxes from finalized pay runs are added below.
  const payRunWages = payRunWagesOn();
  const [paidRevenue, salesTaxCollected, expensesRow, priorRows, processingFees, assetRows] = await Promise.all([
    paidRevenueForWindow(db, ytdStart, endDate),
    salesTaxCollectedForWindow(db, ytdStart, endDate),
    (payRunWages ? leaveOutPayRunCategory : (q) => q)(
      db('expenses').where('tax_year', String(year)).whereBetween('expense_date', [ytdStart, endDate]),
    )
      .select(db.raw("COALESCE(SUM(LEAST(amount, GREATEST(0, COALESCE(tax_deductible_amount, amount))))::text, '0') as total"))
      // Missing table tolerated in dev ONLY — any real DB failure must
      // propagate. Swallowing it to $0 would inflate taxable income silently.
      .first().catch(missingTableOnly({ total: '0' })),
    db('tax_filing_calendar')
        .where('filing_type', '1040es_quarterly')
        // PAID rows only (codex r4-push P1): 'filed' is a distinct calendar
        // state — crediting a filed-but-unpaid row would understate the
        // installment actually still owed. THROUGH the selected quarter
        // (r5-push P1): once the operator marks this quarter paid, its own
        // credit must zero the recommendation instead of re-billing it.
        .whereIn('status', ['paid'])
        .whereIn('period_label', Array.from({ length: qNum }, (_, i) => `Q${i + 1} ${year}`))
        .select(db.raw("COALESCE(SUM(amount_paid)::text, '0') as total"))
        // Same: a swallowed filing-calendar failure would zero the credit
        // and tell the operator to pay an already-paid installment again.
        .first().catch(missingTableOnly({ total: '0' })),
    stripeFeesForWindow(db, ytdStart, endDate),
    depreciableAssetRows(db),
  ]);

  let ytdExpenses = round2(parseFloat(expensesRow?.total || 0) + processingFees);
  // What is on the books by the end of the window; a later purchase belongs to a later quarter's estimate.
  const assets = annotateMidQuarter((assetRows || []).filter((asset) => dateCellStr(asset.placed_in_service_date || asset.purchase_date) <= endDate));
  if (payRunWages) {
    const payRun = await payRunTotals(db, ytdStart, endDate);
    ytdExpenses = round2(ytdExpenses + payRun.total);
  }

  const est = buildQuarterlyEstimate({
    qNum,
    monthsElapsed,
    ytdRevenue: paidRevenue - salesTaxCollected,
    ytdExpenses,
    ytdDepreciation: prorateDepreciation(assets, ytdStart, endDate),
    yearDepreciation: prorateDepreciation(assets, ytdStart, `${year}-12-31`),
    priorPayments: parseFloat(priorRows?.total || 0),
  });
  return { startDate, endDate, salesTaxCollected, ...est };
}

/**
 * DATE cell → 'YYYY-MM-DD' via LOCAL getters. node-postgres parses DATE
 * columns to local-midnight Date objects, so etDateString/toISOString would
 * shift them a day depending on the server zone (same trap and fix as
 * admin-revenue.js effectiveDateStr). Strings pass through by prefix.
 */
function dateCellStr(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.slice(0, 10);
  const d = new Date(v);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Rate effective on a given ET calendar day: the newest company_financials
 * row whose effective_date is on/before that day. rateRows must be sorted
 * ascending by effective_date. Pure.
 */
function rateAsOf(rateRows, dateStr) {
  let rate = DEFAULT_LOADED_LABOR_RATE;
  for (const r of rateRows || []) {
    const eff = dateCellStr(r.effective_date);
    if (eff && eff <= dateStr) {
      const v = Number(r.loaded_labor_rate);
      if (Number.isFinite(v) && v > 0) rate = v;
    } else if (eff) break;
  }
  return rate;
}

/**
 * Cost daily job minutes at the rate effective ON EACH DAY. Applying one
 * rate to a whole window retroactively re-priced historical work every time
 * the loaded rate changed. Pure.
 */
function costLaborByDay(summaryRows, rateRows) {
  let minutes = 0;
  let cost = 0;
  for (const row of summaryRows || []) {
    const day = dateCellStr(row.work_date);
    const mins = parseFloat(row.total_job_minutes) || 0;
    minutes += mins;
    cost += (mins / 60) * rateAsOf(rateRows, day);
  }
  return { laborMinutes: minutes, laborCost: round2(cost) };
}

async function buildPnlReport(db, startDate, endDate) {
  // GATE_PNL_PAY_RUN_WAGES, read once per report.
  const payRunWages = payRunWagesOn();
  const [paidRevenue, salesTaxCollected, matRow, opexRows, processingFees, mileageRow, assets,
    financialsRow, barredVehicles] = await Promise.all([
    paidRevenueForWindow(db, startDate, endDate),
    // Pass-through sales tax inside those receipts — backed out of revenue
    // below and disclosed on its own line (see salesTaxCollectedForWindow).
    salesTaxCollectedForWindow(db, startDate, endDate),
    // The P&L is BOOK accounting — actual spend (expenses.amount) drives opex,
    // net income, and margins. The deductible amount (lower for partial
    // categories like meals 50%) is tracked SEPARATELY as a book-to-tax
    // adjustment (deductions.nonDeductibleExpenses / taxableNetIncome below);
    // folding it into opex would understate expenses and inflate net income.
    db('expenses')
      .leftJoin('expense_categories', 'expenses.category_id', 'expense_categories.id')
      .whereBetween('expenses.expense_date', [startDate, endDate])
      .whereIn('expense_categories.name', COGS_CATEGORIES)
      .select(
        db.raw("COALESCE(SUM(expenses.amount)::text, '0') as total"),
        // COGS carries a non-deductible portion too (an operator can set a
        // partial deductibleAmount on Supplies/Materials/Chemicals) — it must
        // reach the book-to-tax add-back, same clamp as the opex query.
        db.raw("COALESCE(SUM(expenses.amount - LEAST(expenses.amount, GREATEST(0, COALESCE(expenses.tax_deductible_amount, expenses.amount))))::text, '0') as non_deductible"),
      )
      .first()
      .catch(missingTableOnly({ total: '0', non_deductible: '0' })),
    // Gate on: also leave out the counted_from_pay_runs category (NOT EXISTS, so
    // uncategorized rows stay — see leaveOutPayRunCategory).
    (payRunWages ? leaveOutPayRunCategory : (q) => q)(
      db('expenses')
        .leftJoin('expense_categories', 'expenses.category_id', 'expense_categories.id')
        .whereBetween('expenses.expense_date', [startDate, endDate])
        // Uncategorized (NULL name) rows are opex too — a bare whereNotIn drops
        // them (SQL NOT IN + NULL), which zeroed the whole opex section in prod.
        .where(function cogsOrNull() {
          this.whereNull('expense_categories.name')
            .orWhereNotIn('expense_categories.name', COGS_CATEGORIES);
        }),
    )
      .select(
        'expense_categories.name as category',
        'expense_categories.irs_line',
        db.raw('SUM(expenses.amount) as total'),
        // Non-deductible portion of this category (e.g. the disallowed 50% of
        // meals). The deductible amount is CLAMPED to [0, amount] here too, so
        // a bad historical row (deductible > amount, or negative) can't produce
        // a negative add-back that understates taxable income — belt-and-braces
        // with the write-time validation.
        db.raw('SUM(expenses.amount - LEAST(expenses.amount, GREATEST(0, COALESCE(expenses.tax_deductible_amount, expenses.amount)))) as non_deductible'),
      )
      .groupBy('expense_categories.name', 'expense_categories.irs_line')
      .catch(missingTableOnly([])),
    stripeFeesForWindow(db, startDate, endDate),
    db('mileage_log')
      .whereBetween('trip_date', [startDate, endDate])
      .select(db.raw("COALESCE(SUM(deduction_amount)::text, '0') as total"))
      .first()
      .catch(missingTableOnly({ total: '0' })),
    depreciableAssetRows(db),
    // The vehicle-method election (newest financials row, same accessor every
    // other company_financials consumer uses) and any register vehicle whose
    // depreciation method bars the standard mileage rate.
    //
    // SCOPE — the election is COMPANY-WIDE (one vehicle_deduction_method), and
    // the business operates a single service vehicle. Mileage and vehicle
    // depreciation are therefore aggregated, not split per vehicle: if ANY
    // held vehicle is barred, the standard-mileage election fails closed for
    // the whole company. With one vehicle that is exact; the conservative
    // direction (never over-claiming) is deliberate if a second vehicle is
    // ever added — per-vehicle elections would be the enhancement then, and
    // mileage_log has no FK into equipment_register to attribute miles today.
    // GLOBAL preference (newest row), not period-effective. The election is
    // now INFORMATIONAL — it never changes the P&L computation (always the
    // actual-expenses basis), only the disclosure note — so reading the newest
    // row is correct and, unlike a ≤endDate filter, doesn't silently discard a
    // selection saved (stamped today) while viewing a historical period.
    db('company_financials')
      .orderBy('effective_date', 'desc')
      .select('vehicle_deduction_method')
      .first()
      .catch(missingTableOnly(null)),
    db('equipment_register')
      .where('asset_category', 'vehicle')
      .where(function barred() {
        this.whereIn('depreciation_method', MILEAGE_BARRING_METHODS)
          .orWhere('section_179_elected', true);
      })
      // A vehicle bars the rate for a window it was HELD DURING, by its
      // in-service/disposal INTERVAL — not current state. Current-state gating
      // was wrong both ways: a since-disposed MACRS vehicle must still bar a
      // historical P&L it was held in, and a vehicle placed in service after
      // the window must not bar it. In service by window end AND not disposed
      // before window start = interval overlaps [startDate, endDate]. (NULL
      // in-service/disposal = open-ended, treated as still applicable.)
      .where(function inServiceByWindowEnd() {
        this.whereNull('placed_in_service_date')
          .orWhere('placed_in_service_date', '<=', endDate);
      })
      .where(function notDisposedBeforeWindow() {
        this.whereNull('disposal_date')
          .orWhere('disposal_date', '>=', startDate);
      })
      .select('name', 'depreciation_method', 'section_179_elected')
      .catch(missingTableOnly([])),
  ]);

  const vehicleMethod = VEHICLE_METHODS.includes(financialsRow?.vehicle_deduction_method)
    ? financialsRow.vehicle_deduction_method
    : null;

  // Flag MACRS mid-quarter years (fail closed → CPA) before depreciating.
  const depreciableAssets = annotateMidQuarter(assets);

  // Gate on: W-2 wages + employer payroll taxes from finalized pay runs (by pay date).
  let payRun = null;
  let leftOut = null;
  if (payRunWages) {
    payRun = await payRunTotals(db, startDate, endDate);
    leftOut = await bankLinesLeftOut(db, startDate, endDate);
  }

  const report = assemblePnl({
    serviceRevenue: round2(paidRevenue - salesTaxCollected),
    otherRevenue: 0,
    salesTaxCollected,
    // No imputed labor: the sole technician IS the owner, and an
    // owner/sole-proprietor's own labor is not a deductible expense —
    // costing job minutes at the loaded job-costing rate deducted
    // fictitious payroll. Real payroll/contract-labor spend, when it
    // exists, flows through expense categories (opex) like every other
    // paid cost. costLaborByDay stays exported for job-costing surfaces
    // and the informational time-tracking CSV.
    // GATE_PNL_PAY_RUN_WAGES OFF: 0, as above. ON: the W-2 wages plus the
    // employer payroll taxes from finalized pay runs (a real W-2 hire is not the
    // owner), and the bank payroll payments are left out of opex above.
    laborCost: payRun ? payRun.total : 0,
    materialsCost: parseFloat(matRow?.total || 0),
    cogsNonDeductible: parseFloat(matRow?.non_deductible || 0),
    opexRows,
    processingFees,
    mileageDeduction: parseFloat(mileageRow?.total || 0),
    depreciationTotal: prorateDepreciation(depreciableAssets, startDate, endDate),
    vehicleMethod,
    // A held vehicle on MACRS/§179 is barred from the standard mileage rate
    // (Pub 463). The P&L never applies the rate regardless; this only sharpens
    // the disclosure below.
    vehicleMileageBarred: (barredVehicles || []).length > 0,
  });

  if (payRun) {
    report.payroll = {
      source: 'finalized pay runs',
      checks: payRun.checks,
      wages: payRun.wages,
      employerTaxes: payRun.employerTaxes,
      employeeBenefits: payRun.employeeBenefits,
      retirementContributions: payRun.retirementContributions,
      total: payRun.total,
      bankLinesLeftOut: leftOut,
      note: 'Wages, employer payroll taxes, employer HSA (Line 14), and SIMPLE IRA employer match (Line 19) come from finalized pay runs, by pay date. '
        + 'Bank payroll payments in the "Payroll (counted from pay runs)" category are left out '
        + 'so nothing counts twice. A deposit paid in January for December wages stays in December.',
    };
  }

  // Disclosure when standard mileage is elected — the P&L is on the actual-
  // expenses basis (the disclosed mileage figure is NOT in the total), because
  // actual vehicle costs can't be isolated from shared categories to compute a
  // clean standard-mileage basis. A held MACRS/§179 vehicle makes it stronger:
  // standard mileage is barred outright (Pub 463).
  if (vehicleMethod === 'standard_mileage') {
    const barred = (barredVehicles || []).length > 0;
    report.vehicleDeduction.methodConflict = {
      reason: barred ? 'depreciation_bars_standard_mileage' : 'standard_mileage_not_auto_computed',
      vehicles: (barredVehicles || []).map((v) => ({
        name: v.name,
        method: v.section_179_elected ? 'section_179' : v.depreciation_method,
      })),
      note: barred
        ? 'Standard mileage is elected, but a held vehicle was depreciated under '
          + 'MACRS/§179 — IRS Pub 463 bars the standard mileage rate for that '
          + 'vehicle for the rest of its life. This P&L deducts ACTUAL vehicle '
          + 'costs; keep the actual-expenses method with your CPA.'
        : 'Standard mileage is elected, but this P&L deducts ACTUAL vehicle '
          + 'costs — the system can\'t separate actual vehicle expenses (auto '
          + 'insurance, van repairs, registration) from shared categories to '
          + 'compute a clean standard-mileage figure. Your standard mileage '
          + 'amount is disclosed separately; apply it with your CPA IN PLACE OF '
          + 'the actual vehicle costs if you use that method.',
    };
  }

  // Depreciation completeness — any MACRS asset whose regular depreciation
  // FAILS CLOSED to $0 for THIS window (mid-quarter, unknown recovery class, or
  // a ≤50%-use vehicle) is surfaced explicitly, so the depreciation total is
  // never presented as final when it's understated. Scoped to the window so an
  // out-of-period asset raises no false warning.
  const uncomputedDepreciation = depreciableAssets.filter(
    (a) => isDepreciationUncomputed(a, startDate, endDate),
  );
  if (uncomputedDepreciation.length) {
    report.deductions.depreciationComplete = false;
    report.depreciationDisclosure = {
      reason: 'uncomputed_macrs',
      assets: uncomputedDepreciation.map((a) => a.name).filter(Boolean),
      note: `${uncomputedDepreciation.length} MACRS asset(s) could not be auto-`
        + 'computed for this period (mid-quarter convention, an unsupported '
        + 'recovery class, a vehicle at ≤50% business use, or a vehicle whose '
        + 'business use / §280F passenger-auto exemption is unconfirmed). Their '
        + 'regular depreciation reads $0 here, so the depreciation total is NOT '
        + 'final and needs review.',
    };
  } else {
    report.deductions.depreciationComplete = true;
  }

  // Coverage disclosure — refunds/disputes/fees come exclusively from the
  // globally synced balance-transaction ledger (syncBalanceTransactions).
  // The window is proven complete only when a successful global sync ran
  // AFTER the window ended: that sync captured every balance transaction
  // created on or before the cutoff, so nothing in-window can still be
  // missing. Anything weaker labels incomplete figures final.
  let lastBalanceSyncAt = null;
  try {
    const syncState = await db('stripe_sync_state')
      .where('sync_type', 'balance_transactions')
      .first();
    if (syncState?.last_sync_at) lastBalanceSyncAt = new Date(syncState.last_sync_at);
  } catch (e) {
    if (e?.code !== '42P01') throw e; /* missing table in dev only */
  }
  // "After the window ended" at ET-day granularity: the sync's ET calendar
  // day must be strictly later than the window's last day, which guarantees
  // the sync ran after every in-window transaction already existed.
  const syncedPastWindow = !!(lastBalanceSyncAt
    && etDateString(lastBalanceSyncAt) > endDate);
  let coverageNote = null;
  if (!lastBalanceSyncAt) {
    coverageNote = 'Refund/dispute/fee ledger has never been synced — outflows and processing fees are NOT reflected in these figures. Run Banking → Sync, then regenerate.';
  } else if (!syncedPastWindow) {
    coverageNote = `Refund/dispute/fee ledger last synced ${etDateString(lastBalanceSyncAt)} (ET) — a sync after ${endDate} is needed before outflow and fee figures for this window are final. Run Banking → Sync, then regenerate.`;
  }
  report.coverage = {
    lastBalanceSyncAt: lastBalanceSyncAt ? lastBalanceSyncAt.toISOString() : null,
    complete: !coverageNote,
    note: coverageNote,
  };
  return report;
}

module.exports = {
  buildPnlReport,
  paidRevenueForWindow,
  salesTaxCollectedForWindow,
  salesTaxLegsForWindow,
  buildQuarterlyEstimate,
  computeQuarterlyEstimate,
  assemblePnl,
  getPeriodRange,
  prorateDepreciation,
  prorateAssetDepreciation,
  macrsYearAmount,
  annotateMidQuarter,
  isDepreciationUncomputed,
  rateAsOf,
  costLaborByDay,
  dateCellStr,
  missingTableOnly,
  COGS_CATEGORIES,
  VEHICLE_METHODS,
  MILEAGE_BARRING_METHODS,
  DEFAULT_LOADED_LABOR_RATE,
  OUTFLOW_REPORTING_CATEGORIES,
  outflowTransactionsQuery,
};
