// ============================================================
// estimate-first-visit-discount.js
//
// First-Visit-Only ($ off) estimate discount (owner ruling 2026-11-29).
// Reduces ONLY the customer's first bill (accept-time first invoice,
// annual prepay Year-1 invoice, or first completed recurring visit
// invoice under pay-after-first-visit) without cutting ongoing
// recurring visit rates (visits 2+, Year 2, monthly_rate, plan ledger).
//
// Security & exactly-once invariants:
//   - Admin-only with a required non-empty internalReason on create/revise.
//   - internalReason is audit-only and NEVER emitted to public payloads.
//   - Recurring quotes only (one-time quotes use standard Dollar $ discount).
//   - One row per estimate_id in estimate_first_visit_discount_claims enforces
//     exactly-once settlement across all 4 billing paths.
//   - Voiding an unpaid invoice releases its claim so re-billing honors it.
// ============================================================

const DEFAULT_FIRST_VISIT_DISCOUNT_LABEL = 'First-Visit Intro Discount';
const FIRST_VISIT_DISCOUNT_CATEGORY = 'first_visit_discount';
const MAX_LABEL_LENGTH = 120;
const MAX_REASON_LENGTH = 500;

function roundMoney(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

function parseJsonObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function parseJsonArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeFirstVisitDiscount(raw, { requireReason = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const amount = roundMoney(raw.amount);
  if (!(amount > 0)) return null;
  const internalReason = typeof raw.internalReason === 'string'
    ? raw.internalReason.trim().slice(0, MAX_REASON_LENGTH)
    : '';
  if (requireReason && !internalReason) return null;
  const label = (typeof raw.label === 'string' ? raw.label.trim() : '')
    .slice(0, MAX_LABEL_LENGTH) || DEFAULT_FIRST_VISIT_DISCOUNT_LABEL;
  return {
    amount,
    label,
    ...(internalReason ? { internalReason } : {}),
  };
}

function publicFirstVisitDiscountView(estData) {
  const parsed = parseJsonObject(estData);
  const fvd = normalizeFirstVisitDiscount(parsed?.firstVisitDiscount);
  if (!fvd) return null;
  return { amount: fvd.amount, label: fvd.label };
}

function appliedFirstVisitDiscountAmount(estDataOrDiscount, capBase) {
  const cap = Math.max(0, roundMoney(capBase));
  if (!(cap > 0)) return 0;
  const raw = estDataOrDiscount && typeof estDataOrDiscount === 'object' && 'firstVisitDiscount' in estDataOrDiscount
    ? estDataOrDiscount.firstVisitDiscount
    : estDataOrDiscount;
  const fvd = normalizeFirstVisitDiscount(raw);
  if (!fvd) return 0;
  return Math.min(fvd.amount, cap);
}

function resultHasRecurringServices(mapped) {
  const services = mapped?.recurring?.services;
  return Array.isArray(services) && services.length > 0;
}

const FIRST_INVOICE_SETUP_SERVICES = new Set([
  'waveguard_setup',
  'rodent_bait_setup',
  'termite_bait_installation',
  'mosquito_misting_installation',
]);

function serviceFirstVisitAmount(svc) {
  if (!svc || typeof svc !== 'object') return 0;
  const visits = Number(svc.visitsPerYear ?? svc.visits ?? svc.frequency ?? 0);
  const netAnnual = Number(svc.manualFinalAnnual ?? svc.annualAfterDiscount ?? svc.annual ?? 0);
  if (Number.isFinite(netAnnual) && netAnnual > 0 && Number.isFinite(visits) && visits > 0) {
    return roundMoney(netAnnual / visits);
  }
  const perVisit = Number(svc.perTreatment ?? svc.perVisit ?? svc.perApp ?? svc.pa ?? 0);
  if (Number.isFinite(perVisit) && perVisit > 0) return roundMoney(perVisit);
  const monthly = Number(svc.monthly ?? svc.mo ?? 0);
  if (Number.isFinite(monthly) && monthly > 0) return roundMoney(monthly);
  if (Number.isFinite(netAnnual) && netAnnual > 0) return roundMoney(netAnnual);
  return 0;
}

function firstBillCapForMappedResult(mapped, year1Before) {
  const services = Array.isArray(mapped?.recurring?.services) ? mapped.recurring.services : [];
  const membershipFee = Math.max(0, roundMoney(mapped?.oneTime?.membershipFee));
  const setupItems = Array.isArray(mapped?.oneTime?.items)
    ? mapped.oneTime.items
      .filter((item) => item && (
        item.kind === 'setup'
        || FIRST_INVOICE_SETUP_SERVICES.has(String(item.service || '').toLowerCase())
      ))
      .reduce((sum, item) => sum + Math.max(0, roundMoney(item.price ?? item.amount)), 0)
    : 0;
  const recurringFirstVisitSum = roundMoney(
    services.reduce((sum, svc) => sum + serviceFirstVisitAmount(svc), 0),
  );
  const basis = roundMoney(membershipFee + setupItems + recurringFirstVisitSum);
  if (!(basis > 0)) return year1Before;
  return Math.min(year1Before, basis);
}

// Applies the First-Visit-Only discount to a mapped V1/legacy estimate result:
// leaves recurring.grandTotal, recurring.services, oneTime, and totals.year2
// completely untouched; reduces totals.year1 ONLY (capped to the applicable
// first-bill basis so preview matches pay-per-application settlement) and
// stamps result.firstVisitDiscount.
function applyFirstVisitDiscountToMappedResult(mapped, rawDiscount) {
  if (!mapped || typeof mapped !== 'object') return mapped;
  delete mapped.firstVisitDiscount;
  const fvd = normalizeFirstVisitDiscount(rawDiscount);
  if (!fvd || !resultHasRecurringServices(mapped)) return mapped;
  const recurringAnnual = roundMoney((Number(mapped.recurring?.grandTotal) || 0) * 12);
  const oneTimeTotal = roundMoney(Number(mapped.oneTime?.total) || 0);
  const year1Before = roundMoney(Number(mapped.totals?.year1) || (recurringAnnual + oneTimeTotal));
  const firstBillCap = firstBillCapForMappedResult(mapped, year1Before);
  const applied = appliedFirstVisitDiscountAmount(fvd, firstBillCap);
  if (!(applied > 0)) return mapped;
  mapped.totals = {
    ...(mapped.totals || {}),
    year1: Math.max(0, roundMoney(year1Before - applied)),
  };
  mapped.firstVisitDiscount = {
    amount: applied,
    requestedAmount: fvd.amount,
    label: fvd.label,
    capped: applied < fvd.amount,
    firstBillCap,
  };
  return mapped;
}

function sanitizeClientFirstVisitDiscount(
  trustedEstimateData,
  { storedEstimateData, technician, allowFirstVisitDiscount } = {},
) {
  if (!trustedEstimateData || typeof trustedEstimateData !== 'object') return;
  const raw = trustedEstimateData.firstVisitDiscount;
  if (!raw || typeof raw !== 'object') {
    delete trustedEstimateData.firstVisitDiscount;
    return;
  }
  const isAdmin = allowFirstVisitDiscount === true
    || String(technician?.role || '').toLowerCase() === 'admin';
  const normalizedWithReason = normalizeFirstVisitDiscount(raw, { requireReason: true });
  if (isAdmin && normalizedWithReason) {
    trustedEstimateData.firstVisitDiscount = normalizedWithReason;
    return;
  }
  const stored = normalizeFirstVisitDiscount(storedEstimateData?.firstVisitDiscount, { requireReason: true });
  const incomingPublic = normalizeFirstVisitDiscount(raw, { requireReason: false });
  if (stored && incomingPublic && stored.amount === incomingPublic.amount && stored.label === incomingPublic.label) {
    trustedEstimateData.firstVisitDiscount = stored;
    return;
  }
  delete trustedEstimateData.firstVisitDiscount;
}

function lineItemsNetSubtotal(lineItems = []) {
  let netCents = 0;
  for (const li of Array.isArray(lineItems) ? lineItems : []) {
    if (!li || String(li.category || '') === 'deposit_credit') continue;
    const qty = li.quantity != null ? Number(li.quantity) : 1;
    const raw = li.amount != null ? Number(li.amount) : Number(li.unit_price) * qty;
    if (!Number.isFinite(raw)) continue;
    netCents += Math.round(raw * 100);
  }
  return Math.max(0, netCents / 100);
}

function firstVisitDiscountLine(discount, capBase, estimateId) {
  const fvd = normalizeFirstVisitDiscount(discount);
  if (!fvd) return null;
  const applied = appliedFirstVisitDiscountAmount(fvd, capBase);
  if (!(applied > 0)) return null;
  return {
    _kind: 'discount',
    category: FIRST_VISIT_DISCOUNT_CATEGORY,
    description: fvd.label,
    quantity: 1,
    unit_price: -applied,
    amount: -applied,
    ...(estimateId ? { estimate_id: estimateId } : {}),
  };
}

// Fast-path read: inspects estimate_data FIRST so normal estimates (99.9%)
// perform zero queries against estimate_first_visit_discount_claims.
async function pendingFirstVisitDiscount(estimateId, conn, { estimateData = null } = {}) {
  if (!estimateId || !conn) return null;
  let data = parseJsonObject(estimateData);
  if (!data) {
    const row = await conn('estimates').where({ id: estimateId }).first('estimate_data');
    data = parseJsonObject(row?.estimate_data);
  }
  const fvd = publicFirstVisitDiscountView(data);
  if (!fvd) return null;
  const claimed = await conn('estimate_first_visit_discount_claims')
    .where({ estimate_id: estimateId })
    .first('estimate_id');
  if (claimed) return null;
  return { estimateId, amount: fvd.amount, label: fvd.label };
}

async function claimFirstVisitDiscount({ estimateId, invoiceId, amount, label, trx }) {
  const applied = roundMoney(amount);
  if (!estimateId || !invoiceId || !(applied > 0) || !trx) return false;
  const rows = await trx('estimate_first_visit_discount_claims')
    .insert({
      estimate_id: estimateId,
      invoice_id: invoiceId,
      amount: applied,
      label: String(label || DEFAULT_FIRST_VISIT_DISCOUNT_LABEL).trim().slice(0, MAX_LABEL_LENGTH),
    })
    .onConflict('estimate_id')
    .ignore()
    .returning(['estimate_id']);
  if (!Array.isArray(rows) || rows.length === 0) {
    const err = new Error(`First-visit discount for estimate ${estimateId} was already applied to another invoice.`);
    err.statusCode = 409;
    err.status = 409;
    err.code = 'FIRST_VISIT_DISCOUNT_ALREADY_CLAIMED';
    throw err;
  }
  return true;
}

function invoiceHasFirstVisitDiscountLine(invoice) {
  const lines = parseJsonArray(invoice?.line_items);
  return lines.some((li) => li && String(li.category || '') === FIRST_VISIT_DISCOUNT_CATEGORY);
}

// Restores an unclaimed state when an UNPAID invoice carrying the first-visit
// discount is voided. Fast-paths with zero DB queries when the invoice carries
// no first_visit_discount line item.
async function releaseFirstVisitDiscountForVoidedInvoice({ invoice, trx }) {
  if (!invoice?.id || !trx || invoice.paid_at) return false;
  if (!invoiceHasFirstVisitDiscountLine(invoice)) return false;
  const deleted = await trx('estimate_first_visit_discount_claims')
    .where({ invoice_id: invoice.id })
    .del();
  return deleted > 0;
}

module.exports = {
  DEFAULT_FIRST_VISIT_DISCOUNT_LABEL,
  FIRST_VISIT_DISCOUNT_CATEGORY,
  normalizeFirstVisitDiscount,
  publicFirstVisitDiscountView,
  appliedFirstVisitDiscountAmount,
  applyFirstVisitDiscountToMappedResult,
  sanitizeClientFirstVisitDiscount,
  lineItemsNetSubtotal,
  firstVisitDiscountLine,
  invoiceHasFirstVisitDiscountLine,
  pendingFirstVisitDiscount,
  claimFirstVisitDiscount,
  releaseFirstVisitDiscountForVoidedInvoice,
};
